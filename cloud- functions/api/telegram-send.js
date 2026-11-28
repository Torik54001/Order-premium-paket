import { randomUUID } from 'node:crypto';
import { getStore } from '@edgeone/pages-blob';
import {
  json,
  cors,
  getAdminId,
  getValidatedOrigin
} from './_shared.js';

/**
 * Endpoint pengiriman pesanan Agen Suatu.
 * GET  : pemeriksaan endpoint dan Environment Variables (tanpa membocorkan token).
 * POST : kirim foto + caption pesanan ke chat admin melalui Telegram sendPhoto.
 * Kiriman wajib memiliki ID transaksi dan caption yang terbaca; ID yang sudah terkirim tidak dikirim ulang.
 *
 * Environment Variables wajib:
 *   TELEGRAM_BOT_TOKEN
 *   TELEGRAM_ADMIN_ID
 * TELEGRAM_WEBHOOK_URL tidak diperlukan untuk pengiriman pesan keluar.
 */
export async function onRequest({ request, env }) {
  const respond = (response) => cors(request, response, env);
  const method = String(request.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    return respond(new Response(null, { status: 204 }));
  }

  const origin = request.headers.get('origin');
  if (origin && !getValidatedOrigin(request, env)) {
    return respond(json({
      ok: false,
      error: 'Origin ditolak: alamat halaman tidak cocok dengan host API ini.'
    }, 403));
  }

  const token = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  let adminId = '';
  let adminError = '';
  try {
    adminId = getAdminId(env);
  } catch (error) {
    adminError = String(error?.message || error);
  }

  // Pemeriksaan GET aman: hanya memberikan status konfigurasi, tidak mengirim pesan
  // dan tidak pernah mengembalikan token maupun ID chat lengkap.
  if (method === 'GET') {
    const ready = Boolean(token && adminId);
    return respond(json({
      ok: true,
      endpoint: 'telegram-send',
      method: 'POST',
      accepts: 'multipart/form-data',
      telegramTokenConfigured: Boolean(token),
      telegramAdminIdConfigured: Boolean(adminId),
      ready,
      message: ready
        ? 'Endpoint Telegram siap menerima pesanan.'
        : (!token
            ? 'Environment Variable TELEGRAM_BOT_TOKEN belum diisi.'
            : (adminError || 'TELEGRAM_ADMIN_ID belum valid.'))
    }));
  }

  if (method !== 'POST') {
    return respond(json({
      ok: false,
      error: 'Gunakan POST untuk mengirim pesanan atau GET untuk memeriksa konfigurasi.'
    }, 405));
  }

  if (!token) {
    return respond(json({
      ok: false,
      error: 'TELEGRAM_BOT_TOKEN belum diatur pada Environment Variables proyek EdgeOne ini.'
    }, 503));
  }

  if (!adminId) {
    return respond(json({
      ok: false,
      error: adminError || 'TELEGRAM_ADMIN_ID belum diatur dengan benar.'
    }, 503));
  }

  let form;
  try {
    form = await request.formData();
  } catch (error) {
    return respond(json({
      ok: false,
      error: 'Data pesanan bukan multipart/form-data yang valid.'
    }, 400));
  }

  const photo = form.get('photo');
  if (!photo || typeof photo.arrayBuffer !== 'function' || Number(photo.size || 0) < 1) {
    return respond(json({
      ok: false,
      error: 'Foto bukti pesanan tidak ditemukan atau kosong.'
    }, 400));
  }

  const caption = String(form.get('caption') || '').trim();
  const visibleCaption = caption
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/&#(?:x[0-9a-f]+|[0-9]+);/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
  if (!visibleCaption) {
    return respond(json({
      ok: false,
      error: 'Caption transaksi kosong. Foto tanpa keterangan tidak dikirim ke Telegram.'
    }, 400));
  }

  const orderIdMatch = caption.match(/<b>\s*ID TRANSAKSI:\s*<\/b>\s*<code>(AS[A-Z0-9_-]{5,64})<\/code>/i);
  const orderId = String(orderIdMatch?.[1] || '').toUpperCase();
  if (!orderId) {
    return respond(json({
      ok: false,
      error: 'ID transaksi tidak ditemukan pada caption. Pesan ditolak agar tidak mengirim notifikasi kosong.'
    }, 400));
  }

  // Idempotensi server-side untuk menghindari foto/order yang sama dikirim ulang
  // ketika tab, worker, atau jaringan mencoba mengulang POST yang hasilnya ambigu.
  let outboundStore;
  let outboundKey;
  const attemptId = randomUUID();
  try {
    outboundStore = getStore({ name: 'agen-suatu-telegram-outbound', consistency: 'strong' });
    outboundKey = `order-send-${orderId}`;
    const existing = await outboundStore.get(outboundKey, { type: 'json', consistency: 'strong' });
    if (existing?.state === 'sent' && Number(existing.messageId) > 0) {
      return respond(json({ ok: true, duplicate: true, result: { message_id: Number(existing.messageId) } }));
    }
    if (existing?.state === 'sending') {
      return respond(json({ ok: true, duplicate: true, pending: true, message: 'Pengiriman transaksi ini sedang/ pernah berjalan. Periksa chat admin sebelum mengulang.' }, 202));
    }
    await outboundStore.setJSON(outboundKey, {
      state: 'sending', attemptId, startedAt: new Date().toISOString()
    });
    const claim = await outboundStore.get(outboundKey, { type: 'json', consistency: 'strong' });
    if (claim?.attemptId !== attemptId) {
      return respond(json({ ok: true, duplicate: true, pending: true, message: 'Pengiriman sedang dikunci oleh proses lain.' }, 202));
    }
  } catch (error) {
    return respond(json({ ok: false, error: 'Kunci anti-duplikat Telegram belum dapat disimpan. Pesan tidak dikirim.' }, 503));
  }

  // Chat tujuan dikunci dari Environment Variable server, bukan input browser.
  form.set('chat_id', adminId);

  let telegramResponse;
  try {
    telegramResponse = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: 'POST',
      body: form
    });
  } catch (error) {
    const cause = error?.cause || {};
    const detail = [cause.code, cause.name, error?.message]
      .filter(Boolean).map(String).join(' / ').slice(0, 180);
    return respond(json({
      ok: false,
      error: `EdgeOne gagal terhubung ke api.telegram.org. ${detail || 'Periksa koneksi keluar server.'}`
    }, 502));
  }

  let telegramData;
  try {
    telegramData = await telegramResponse.json();
  } catch (_) {
    return respond(json({
      ok: false,
      error: `Telegram mengirim respons tidak valid (HTTP ${telegramResponse.status}).`
    }, 502));
  }

  if (!telegramResponse.ok || telegramData?.ok !== true) {
    const telegramErrorCode = Number(telegramData?.error_code || telegramResponse.status || 0);
    // HTTP 4xx adalah penolakan eksplisit dari Telegram, sehingga request diketahui
    // tidak diterima dan status boleh dibuka untuk percobaan manual setelah koreksi.
    // HTTP 5xx tetap ambigu: pesan mungkin sudah diproses sebelum respons gagal.
    if ((telegramResponse.status >= 400 && telegramResponse.status < 500) || telegramErrorCode === 429) {
      await outboundStore.setJSON(outboundKey, {
        state: 'rejected', rejectedAt: new Date().toISOString(), errorCode: telegramErrorCode
      }).catch(() => {});
    }
    return respond(json({
      ok: false,
      error: String(telegramData?.description || `Telegram HTTP ${telegramResponse.status}`).slice(0, 220),
      error_code: telegramData?.error_code || telegramResponse.status
    }, 502));
  }

  const sentMessageId = Number(telegramData?.result?.message_id || 0);
  if (!sentMessageId) {
    // Respons sukses tanpa message_id bersifat ambigu. State tetap 'sending',
    // sehingga pengulangan tidak otomatis mengirim foto yang sama lagi.
    return respond(json({ ok: true, pending: true, message: 'Telegram belum mengembalikan ID pesan. Periksa chat admin sebelum mengulang.' }, 202));
  }
  try {
    await outboundStore.setJSON(outboundKey, {
      state: 'sent', messageId: sentMessageId, sentAt: new Date().toISOString()
    });
  } catch (_) {
    // Pengiriman mungkin sudah diterima Telegram; jangan biarkan browser mengulang POST.
    return respond(json({ ok: true, pending: true, message: 'Telegram menerima pesanan, tetapi catatan anti-duplikat belum tersimpan. Periksa chat admin.' }, 202));
  }

  return respond(json(telegramData, 200));
}
