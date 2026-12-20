import {
  json,
  cors,
  getAdminId,
  getValidatedOrigin,
  readState,
  writeState
} from './_shared.js';
import { checkCustomerAccess, DEBT_CHECK_PHONE_PROVIDERS, normalizeDebtPhone } from './_debt-gate.js';

const ORDER_ID_RE = /^AS[A-Z0-9]{5,40}$/;
const TOPUP_ID_RE = /^TP[A-Z0-9]{5,40}$/;
const SEND_IN_PROGRESS_TTL_MS = 120000;
const MAX_SEND_AGE_MS = 30 * 60 * 1000;

function cleanText(value, max = 180) {
  return String(value ?? '').trim().slice(0, max);
}

function getRecord(state, kind, id) {
  if (kind === 'order') return state.orderStatuses?.[id] || null;
  return state.topups?.[id] || null;
}

function setRecord(state, kind, id, record) {
  if (kind === 'order') {
    state.orderStatuses ||= {};
    state.orderStatuses[id] = record;
  } else {
    state.topups ||= {};
    state.topups[id] = record;
  }
}

function sendStatusResponse(record, duplicate = false) {
  const messageId = Number(record?.telegramMessageId || 0);
  if (record?.sendStatus === 'sent' && messageId > 0) {
    return json({
      ok: true,
      deduplicated: true,
      ...(duplicate ? { duplicateRequest: true } : {}),
      result: { message_id: messageId, chat: { id: String(record.telegramChatId || '') } }
    }, 200);
  }
  return json({
    ok: true,
    pending: true,
    status: String(record?.sendStatus || 'sending'),
    message: record?.sendStatus === 'uncertain'
      ? 'Telegram belum dapat dipastikan menerima pesan. Server tidak akan mengirim ulang otomatis.'
      : 'Pengiriman sedang diproses server.'
  }, 202);
}

/**
 * POST: mengirim foto ke Telegram dengan idempotency key order_id/request_id.
 * GET : pemeriksaan kesiapan tanpa membuka token atau ID admin.
 */
export async function onRequest({ request, env }) {
  const respond = (response) => cors(request, response, env);
  const method = String(request.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') return respond(new Response(null, { status: 204 }));

  const origin = request.headers.get('origin');
  if (origin && !getValidatedOrigin(request, env)) {
    return respond(json({ ok: false, error: 'Origin ditolak: alamat halaman tidak cocok dengan host API ini.' }, 403));
  }

  const token = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  let adminId = '';
  let adminError = '';
  try { adminId = getAdminId(env); }
  catch (error) { adminError = String(error?.message || error); }

  if (method === 'GET') {
    const ready = Boolean(token && adminId);
    return respond(json({
      ok: true,
      endpoint: 'telegram-send',
      method: 'POST',
      accepts: 'multipart/form-data',
      telegramTokenConfigured: Boolean(token),
      telegramAdminIdConfigured: Boolean(adminId),
      idempotencyEnabled: true,
      ready,
      message: ready ? 'Endpoint Telegram siap menerima pesanan.' : (!token ? 'Environment Variable TELEGRAM_BOT_TOKEN belum diisi.' : (adminError || 'TELEGRAM_ADMIN_ID belum valid.'))
    }));
  }

  if (method !== 'POST') {
    return respond(json({ ok: false, error: 'Gunakan POST untuk mengirim pesanan atau GET untuk memeriksa konfigurasi.' }, 405));
  }
  if (!token) return respond(json({ ok: false, error: 'TELEGRAM_BOT_TOKEN belum diatur pada Environment Variables proyek EdgeOne ini.' }, 503));
  if (!adminId) return respond(json({ ok: false, error: adminError || 'TELEGRAM_ADMIN_ID belum diatur dengan benar.' }, 503));

  let form;
  try { form = await request.formData(); }
  catch (_) { return respond(json({ ok: false, error: 'Data bukan multipart/form-data yang valid.' }, 400)); }

  const orderId = cleanText(form.get('order_id'), 80).toUpperCase();
  const requestId = cleanText(form.get('request_id'), 80).toUpperCase();
  const isOrder = Boolean(orderId && ORDER_ID_RE.test(orderId));
  const isTopup = Boolean(requestId && TOPUP_ID_RE.test(requestId));
  if ((isOrder && isTopup) || (!isOrder && !isTopup)) {
    return respond(json({ ok: false, error: 'ID transaksi tidak valid. Pengiriman wajib memiliki order_id atau request_id yang sah.' }, 400));
  }

  const photo = form.get('photo');
  if (!photo || typeof photo.arrayBuffer !== 'function' || Number(photo.size || 0) < 1000) {
    return respond(json({ ok: false, error: 'Foto bukti pesanan tidak ditemukan atau kosong.' }, 400));
  }
  if (Number(photo.size || 0) > 950 * 1024) {
    return respond(json({ ok: false, error: 'Foto melebihi batas aman 950 KB. Kompres atau pilih foto yang lebih kecil.' }, 413));
  }

  let state;
  let record;
  let recordId;
  const kind = isOrder ? 'order' : 'topup';
  try {
    state = await readState();
    recordId = isOrder ? orderId : requestId;
    record = getRecord(state, kind, recordId);

    // Untuk order, browser mendaftarkan status terlebih dahulu. Metadata multipart
    // menjadi jalur pemulihan bila request registrasi sebelumnya sempat terputus.
    if (!record && isOrder) {
      const customerPhone = cleanText(form.get('customer_phone'), 24).replace(/[^0-9+]/g, '');
      const customerName = cleanText(form.get('customer_name'), 120);
      const customerProvider = cleanText(form.get('customer_provider'), 30).toLowerCase();
      const createdAt = cleanText(form.get('created_at'), 40);
      if (!customerPhone || !createdAt || !Number.isFinite(Date.parse(createdAt))) {
        return respond(json({ ok: false, error: 'Pesanan belum terdaftar dan metadata pemulihan tidak lengkap. Buka ulang transaksi lalu sinkronkan.' }, 409));
      }
      record = {
        status: 'pending',
        paymentMode: cleanText(form.get('payment_mode'), 20).toLowerCase(),
        customerPhone,
        ...(customerName ? { customerName } : {}),
        ...(customerProvider ? { customerProvider } : {}),
        createdAt,
        updatedAt: new Date().toISOString()
      };
    }
    if (!record) {
      return respond(json({ ok: false, error: 'ID transaksi belum tercatat di server. Sinkronkan data transaksi terlebih dahulu.' }, 409));
    }

    if (record.sendStatus === 'sent' && Number(record.telegramMessageId || 0) > 0) {
      return respond(sendStatusResponse(record, true));
    }
    if (record.sendStatus === 'sending') {
      const startedAt = Date.parse(record.sendStartedAt || record.sendUpdatedAt || '') || 0;
      if (startedAt && Date.now() - startedAt > SEND_IN_PROGRESS_TTL_MS) {
        record = {
          ...record,
          sendStatus: 'uncertain',
          sendUpdatedAt: new Date().toISOString(),
          sendError: 'Request sebelumnya berhenti tanpa konfirmasi. Perlu pemeriksaan admin; pengiriman ulang otomatis dihentikan.'
        };
        setRecord(state, kind, recordId, record);
        await writeState(state);
        return respond(sendStatusResponse(record, true));
      }
      return respond(sendStatusResponse(record, true));
    }
    if (record.sendStatus === 'uncertain') {
      return respond(sendStatusResponse(record, true));
    }
    if (record.sendStatus === 'expired') {
      return respond(json({ ok: false, status: 'expired', error: 'Antrean transaksi sudah kedaluwarsa dan tidak akan dikirim.' }, 410));
    }

    const createdAtRaw = cleanText(form.get('created_at') || record.createdAt, 40);
    const createdAtMs = Date.parse(createdAtRaw);
    if (!Number.isFinite(createdAtMs) || createdAtMs <= 0 || Date.now() - createdAtMs > MAX_SEND_AGE_MS) {
      record = {
        ...record,
        sendStatus: 'expired',
        sendUpdatedAt: new Date().toISOString(),
        sendError: 'Antrean lebih dari 30 menit atau waktu pembuatan tidak tercatat. Pengiriman otomatis dihentikan.'
      };
      setRecord(state, kind, recordId, record);
      await writeState(state);
      return respond(json({ ok: false, status: 'expired', error: record.sendError }, 410));
    }

    // Pemeriksaan akses server-side sebelum Telegram menerima order. Ini melindungi
    // jalur antrean/Service Worker dan request API langsung, bukan hanya tombol UI.
    if (kind === 'order') {
      const customerProvider = cleanText(form.get('customer_provider') || record.customerProvider, 30).toLowerCase();
      const providerUsesPhone = !customerProvider || DEBT_CHECK_PHONE_PROVIDERS.includes(customerProvider);
      const customerName = cleanText(form.get('customer_name') || record.customerName, 120);
      const rawCustomerPhone = providerUsesPhone
        ? cleanText(form.get('customer_phone') || record.customerPhone, 24)
        : '';
      const customerPhone = normalizeDebtPhone(rawCustomerPhone);
      try {
        const access = await checkCustomerAccess({ env, name: customerName, phone: customerPhone });
        if (access?.blocked === true) {
          return respond(json({
            ok: false,
            blocked: true,
            code: 'CUSTOMER_ACCESS_BLOCKED',
            error: 'Akses transaksi pelanggan ini diblokir oleh kebijakan Agen Suatu.'
          }, 403));
        }
      } catch (accessError) {
        // Pertahankan kebijakan fail-open untuk gangguan koneksi Supabase; daftar
        // blokir manual tetap diperiksa terlebih dahulu oleh helper tersebut.
        console.warn('Pemeriksaan akses pelanggan saat pengiriman:', accessError?.message || accessError);
      }
    }

    // Simpan klaim pengiriman sebelum memanggil Telegram. Request berulang dengan
    // ID yang sama akan melihat status sending/sent dan tidak membuat pesan baru.
    const now = new Date().toISOString();
    record = {
      ...record,
      sendStatus: 'sending',
      sendStartedAt: now,
      sendUpdatedAt: now,
      sendAttempts: (Number(record.sendAttempts) || 0) + 1,
      sendError: ''
    };
    setRecord(state, kind, recordId, record);
    await writeState(state);
  } catch (error) {
    return respond(json({ ok: false, error: 'Status pengiriman tidak dapat dikunci di penyimpanan EdgeOne.', detail: cleanText(error?.message || error, 180) }, 503));
  }

  // Field internal idempotency tidak boleh diteruskan sebagai parameter Telegram Bot API.
  for (const key of ['order_id', 'request_id', 'customer_phone', 'customer_name', 'customer_provider', 'payment_mode', 'created_at']) form.delete(key);
  form.set('chat_id', adminId);

  let telegramResponse;
  let telegramData;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 18000) : null;
  try {
    telegramResponse = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: 'POST',
      body: form,
      ...(controller ? { signal: controller.signal } : {})
    });
    try { telegramData = await telegramResponse.json(); }
    catch (_) {
      telegramData = null;
      throw new Error(`Telegram memberi respons bukan JSON (HTTP ${telegramResponse.status}).`);
    }
  } catch (error) {
    const nextState = await readState().catch(() => state);
    const latest = getRecord(nextState, kind, recordId) || record;
    const uncertain = {
      ...latest,
      sendStatus: 'uncertain',
      sendUpdatedAt: new Date().toISOString(),
      sendError: cleanText(error?.name === 'AbortError' ? 'Timeout menunggu Telegram. Hasil penerimaan belum dapat dipastikan.' : (error?.message || error), 180)
    };
    setRecord(nextState, kind, recordId, uncertain);
    await writeState(nextState).catch(() => {});
    return respond(json({ ok: true, pending: true, status: 'uncertain', message: 'Koneksi Telegram terputus. Periksa status transaksi; server tidak mengirim ulang otomatis.' }, 202));
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!telegramResponse.ok || telegramData?.ok !== true) {
    const errorCode = Number(telegramData?.error_code || telegramResponse.status || 0);
    const nextState = await readState().catch(() => state);
    const latest = getRecord(nextState, kind, recordId) || record;
    const isRateLimited = errorCode === 429 || telegramResponse.status === 429;
    const failed = {
      ...latest,
      sendStatus: isRateLimited ? 'queued' : 'failed',
      sendUpdatedAt: new Date().toISOString(),
      sendRetryAfter: isRateLimited ? Number(telegramData?.parameters?.retry_after || 5) : 0,
      sendError: cleanText(telegramData?.description || `Telegram HTTP ${telegramResponse.status}`, 180)
    };
    setRecord(nextState, kind, recordId, failed);
    await writeState(nextState).catch(() => {});
    return respond(json({
      ok: false,
      error: failed.sendError,
      error_code: errorCode,
      ...(isRateLimited ? { parameters: { retry_after: failed.sendRetryAfter } } : {})
    }, isRateLimited ? 429 : 422));
  }

  const messageId = Number(telegramData?.result?.message_id || 0);
  if (!messageId) {
    const nextState = await readState().catch(() => state);
    const latest = getRecord(nextState, kind, recordId) || record;
    const uncertain = {
      ...latest,
      sendStatus: 'uncertain',
      sendUpdatedAt: new Date().toISOString(),
      sendError: 'Telegram tidak mengembalikan message_id. Verifikasi manual diperlukan.'
    };
    setRecord(nextState, kind, recordId, uncertain);
    await writeState(nextState).catch(() => {});
    return respond(json({ ok: true, pending: true, status: 'uncertain', message: uncertain.sendError }, 202));
  }

  try {
    const nextState = await readState();
    const latest = getRecord(nextState, kind, recordId) || record;
    const sent = {
      ...latest,
      sendStatus: 'sent',
      sendUpdatedAt: new Date().toISOString(),
      sendSentAt: new Date().toISOString(),
      telegramMessageId: messageId,
      telegramChatId: String(telegramData?.result?.chat?.id || adminId),
      sendError: ''
    };
    setRecord(nextState, kind, recordId, sent);
    await writeState(nextState);
  } catch (error) {
    // Klaim sending tetap tersimpan dari sebelum pemanggilan Telegram. Karena pesan
    // mungkin sudah diterima, jangan kirim ulang hanya karena penulisan akhir gagal.
    return respond(json({ ok: true, pending: true, status: 'uncertain', message: 'Telegram kemungkinan menerima pesan, tetapi konfirmasi status belum tersimpan. Periksa riwayat server.' }, 202));
  }

  return respond(json(telegramData, 200));
}
