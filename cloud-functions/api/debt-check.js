import { json, cors, getValidatedOrigin } from './_shared.js';

const DEFAULT_ACCOUNT_CODE = '085182819967';
const DEFAULT_THRESHOLD = 100000;
const MAX_DEBT_ROWS = 1000;
const REQUEST_TIMEOUT_MS = 8000;

function configFrom(env = {}) {
  const supabaseUrl = String(env?.CATAT_HUTANG_SUPABASE_URL || env?.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseKey = String(
    env?.CATAT_HUTANG_SUPABASE_SECRET_KEY ||
    env?.CATAT_HUTANG_SUPABASE_SERVICE_ROLE_KEY ||
    env?.SUPABASE_SECRET_KEY ||
    env?.SUPABASE_SERVICE_ROLE_KEY || ''
  ).trim();
  const accountCode = String(env?.CATAT_HUTANG_ACCOUNT_CODE || env?.CATATAN_BOOTSTRAP_ACCOUNT_ID || DEFAULT_ACCOUNT_CODE).trim();
  const thresholdRaw = Number(env?.CATAT_HUTANG_THRESHOLD ?? DEFAULT_THRESHOLD);
  const threshold = Number.isSafeInteger(thresholdRaw) && thresholdRaw >= 0 ? thresholdRaw : DEFAULT_THRESHOLD;
  return { supabaseUrl, supabaseKey, accountCode, threshold };
}

function normalizePhone(value) {
  let digits = String(value || '').replace(/[^0-9]/g, '').slice(0, 18);
  if (digits.startsWith('62')) digits = `0${digits.slice(2)}`;
  else if (digits.startsWith('8')) digits = `0${digits}`;
  if (!/^08[0-9]{8,12}$/.test(digits)) return '';
  return digits;
}

function parseMoney(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  const digits = value.trim().replace(/[^0-9]/g, '');
  if (!digits) return null;
  const amount = Number(digits);
  return Number.isSafeInteger(amount) && amount >= 0 ? amount : null;
}

function parseRecordRemaining(row) {
  let data = row?.data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); }
    catch (_) { throw new Error('Data JSON catatan hutang tidak valid.'); }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Struktur data catatan hutang tidak valid.');
  }

  let total = null;
  if (Array.isArray(data.items) && data.items.length > 0) {
    const itemAmounts = data.items.map(item => parseMoney(item?.amount));
    if (itemAmounts.some(amount => amount === null)) {
      throw new Error('Ada nilai item hutang yang kosong atau rusak.');
    }
    total = itemAmounts.reduce((sum, amount) => sum + amount, 0);
  } else {
    total = parseMoney(data.total);
  }

  const paid = parseMoney(data.paid);
  if (total === null || paid === null) {
    throw new Error('Nilai total atau pembayaran pada catatan hutang tidak valid.');
  }

  let paymentsTotal = 0;
  if (data.payments !== undefined && data.payments !== null) {
    if (!Array.isArray(data.payments)) throw new Error('Riwayat pembayaran catatan hutang tidak valid.');
    const paymentAmounts = data.payments.map(payment => parseMoney(payment?.amount));
    if (paymentAmounts.some(amount => amount === null)) {
      throw new Error('Ada nilai pada riwayat pembayaran yang kosong atau rusak.');
    }
    paymentsTotal = paymentAmounts.reduce((sum, amount) => sum + amount, 0);
  }

  const credited = Math.min(total, Math.max(paid, paymentsTotal));
  return Math.max(total - credited, 0);
}

function supabaseHeaders(key) {
  const headers = {
    apikey: key,
    accept: 'application/json'
  };
  // Secret keys baru (sb_secret_...) dikirim sebagai apikey. Legacy JWT service-role
  // juga mendapat Authorization agar kompatibel dengan project lama.
  if (!key.startsWith('sb_secret_')) headers.authorization = `Bearer ${key}`;
  return headers;
}

async function supabaseGet(baseUrl, key, table, query, signal) {
  const url = new URL(`/rest/v1/${table}`, baseUrl);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, String(value));
  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: supabaseHeaders(key),
    signal,
    cache: 'no-store'
  });
  let payload;
  try { payload = await response.json(); }
  catch (_) { throw new Error(`Supabase ${table} memberi respons bukan JSON (HTTP ${response.status}).`); }
  if (!response.ok || !Array.isArray(payload)) {
    const message = payload?.message || payload?.hint || payload?.details || `Supabase ${table} HTTP ${response.status}`;
    throw new Error(String(message).slice(0, 180));
  }
  return payload;
}

function safeError(error) {
  return String(error?.name === 'AbortError'
    ? 'Pemeriksaan Catatan Hutang melewati batas waktu 8 detik.'
    : (error?.message || error)).slice(0, 200);
}

export async function onRequest({ request, env }) {
  const respond = response => cors(request, response, env);
  if (request.method === 'OPTIONS') return respond(new Response(null, { status: 204 }));
  if (!['GET', 'POST'].includes(request.method)) return respond(json({ ok: false, error: 'Gunakan GET atau POST.' }, 405));

  const origin = request.headers.get('origin');
  if (origin && !getValidatedOrigin(request, env)) return respond(json({ ok: false, error: 'Origin ditolak.' }, 403));

  const config = configFrom(env);
  const configured = Boolean(config.supabaseUrl && config.supabaseKey && /^\d{8,16}$/.test(config.accountCode));
  if (request.method === 'GET') {
    return respond(json({
      ok: true,
      endpoint: 'debt-check',
      configured,
      threshold: config.threshold,
      source: 'Catat Hutang Cloud v3 / Supabase'
    }));
  }

  let body;
  try { body = await request.json(); }
  catch (_) { return respond(json({ ok: false, error: 'Body JSON tidak valid.' }, 400)); }

  const rawPhone = String(body?.phone || '').trim();
  if (!rawPhone) return respond(json({ ok: true, configured, checked: false, skipped: true, matched: false, blocked: false, reason: 'no-phone' }));
  const phone = normalizePhone(rawPhone);
  if (!phone) {
    return respond(json({ ok: false, configured, checked: false, error: 'Nomor HP tidak valid.' }, 400));
  }

  // Jika integrasi belum diatur, jangan mengunci semua pelanggan. Health endpoint
  // menandai Debt Gate belum siap; setelah variabel benar, pemeriksaan aktif otomatis.
  if (!configured) {
    return respond(json({ ok: true, configured: false, checked: false, skipped: true, matched: false, blocked: false, warning: 'Debt Gate belum dikonfigurasi.' }));
  }

  let supabase;
  try {
    supabase = new URL(config.supabaseUrl);
    if (supabase.protocol !== 'https:' || supabase.username || supabase.password || supabase.search || supabase.hash) {
      throw new Error('URL Supabase harus HTTPS tanpa kredensial, query, atau fragment.');
    }
  } catch (error) {
    return respond(json({ ok: true, configured: true, checked: false, matched: false, blocked: false, warning: safeError(error) }));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const accounts = await supabaseGet(config.supabaseUrl, config.supabaseKey, 'ledger_accounts', {
      select: 'id',
      account_code: `eq.${config.accountCode}`,
      limit: 2
    }, controller.signal);

    if (accounts.length === 0) {
      throw new Error('Kode akun Catat Hutang tidak ditemukan. Periksa CATAT_HUTANG_ACCOUNT_CODE.');
    }
    if (accounts.length !== 1 || !accounts[0]?.id) {
      throw new Error('Kode akun Catat Hutang tidak menunjuk ke satu akun unik.');
    }

    const phone62 = `62${phone.slice(1)}`;
    const phoneKeys = [...new Set([phone62, phone])];
    const records = await supabaseGet(config.supabaseUrl, config.supabaseKey, 'debt_records', {
      select: 'phone_key,data',
      account_id: `eq.${accounts[0].id}`,
      phone_key: `in.(${phoneKeys.join(',')})`,
      limit: MAX_DEBT_ROWS + 1
    }, controller.signal);

    if (records.length >= MAX_DEBT_ROWS) {
      throw new Error('Catatan cocok melebihi 1.000 baris. Pemeriksaan otomatis dihentikan untuk mencegah hasil yang tidak lengkap.');
    }

    const matched = records.length > 0;
    const remainingDebt = records.reduce((sum, row) => sum + parseRecordRemaining(row), 0);
    return respond(json({
      ok: true,
      configured: true,
      checked: true,
      matched,
      blocked: matched && remainingDebt > config.threshold,
      checkedAt: new Date().toISOString()
    }));
  } catch (error) {
    // Gangguan Supabase tidak boleh memblokir seluruh pengguna. Hasil ditandai
    // warning, bukan dianggap bukti bahwa pelanggan tidak memiliki hutang.
    return respond(json({
      ok: true,
      configured: true,
      checked: false,
      matched: false,
      blocked: false,
      warning: safeError(error),
      checkedAt: new Date().toISOString()
    }));
  } finally {
    clearTimeout(timer);
  }
}
