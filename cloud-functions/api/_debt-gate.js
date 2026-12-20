const DEFAULT_ACCOUNT_CODE = '085182819967';
const DEFAULT_THRESHOLD = 100000;
const MAX_DEBT_ROWS = 1000;
const REQUEST_TIMEOUT_MS = 8000;

export const DEBT_CHECK_PHONE_PROVIDERS = Object.freeze([
  'telkomsel', 'indosat', 'xl', 'axis', 'three', 'byu', 'ewallet', 'sfren'
]);

function normalizeDigits(value) {
  let digits = String(value || '').replace(/[^0-9]/g, '').slice(0, 18);
  if (digits.startsWith('62')) digits = `0${digits.slice(2)}`;
  else if (digits.startsWith('8')) digits = `0${digits}`;
  return digits;
}

export function normalizeDebtPhone(value) {
  const digits = normalizeDigits(value);
  return /^08[0-9]{8,12}$/.test(digits) ? digits : '';
}

function normalizeName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toLocaleLowerCase('id-ID')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

function splitEntries(value) {
  return String(value || '')
    .split(/[,;|\n\r]+/)
    .map(part => part.trim())
    .filter(Boolean)
    .slice(0, 500);
}

function parseIdentifiers(value, target) {
  for (const entry of splitEntries(value)) {
    const compact = entry.replace(/[\s().+\-/]/g, '');
    if (/^\d+$/.test(compact)) {
      const digits = normalizeDigits(compact);
      if (digits) target.phones.add(digits);
    } else {
      const name = normalizeName(entry);
      if (name) target.names.add(name);
    }
  }
}

function getBlocklist(env = {}) {
  const entries = { phones: new Set(), names: new Set() };
  // Blokir_Pelanggan menerima nomor. Untuk kompatibilitas, nilai berbentuk nama
  // juga dikenali sebagai nama tepat; nama dapat pula ditaruh di nama_blokir.
  parseIdentifiers(env?.Blokir_Pelanggan ?? env?.BLOCKIR_PELANGGAN, entries);
  parseIdentifiers(env?.nama_blokir ?? env?.NAMA_BLOKIR, entries);
  return entries;
}

export function debtGateDiagnostics(env = {}) {
  const blocklist = getBlocklist(env);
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
  const debtConfigured = Boolean(supabaseUrl && supabaseKey && /^\d{8,16}$/.test(accountCode));
  return {
    supabaseUrl,
    supabaseKey,
    accountCode,
    threshold,
    debtConfigured,
    blocklistConfigured: blocklist.phones.size > 0 || blocklist.names.size > 0,
    blockedPhoneEntries: blocklist.phones.size,
    blockedNameEntries: blocklist.names.size
  };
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
  const headers = { apikey: key, accept: 'application/json' };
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

function recordData(row) {
  if (row?.data && typeof row.data === 'object' && !Array.isArray(row.data)) return row.data;
  if (typeof row?.data === 'string') {
    try {
      const parsed = JSON.parse(row.data);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (_) { return {}; }
  }
  return {};
}

function recordName(row) {
  const data = recordData(row);
  return normalizeName(data.name || data.nama || data.customerName || data.namaPelanggan || '');
}

function recordPhone(row) {
  const data = recordData(row);
  const raw = row?.phone_key || data.phoneKey || data.phone || '';
  const digits = normalizeDigits(raw);
  return digits;
}

function sumRemaining(rows) {
  return rows.reduce((sum, row) => sum + parseRecordRemaining(row), 0);
}

function safeError(error) {
  return String(error?.name === 'AbortError'
    ? 'Pemeriksaan Catatan Hutang melewati batas waktu 8 detik.'
    : (error?.message || error)).slice(0, 200);
}

/**
 * Memeriksa daftar blokir manual lebih dahulu, kemudian catatan hutang Cloud v3.
 * Pencocokan nama bersifat tepat setelah normalisasi; tidak menggunakan substring.
 */
export async function checkCustomerAccess({ env = {}, name = '', phone = '' } = {}) {
  const config = debtGateDiagnostics(env);
  const blocklist = getBlocklist(env);
  const safeName = String(name || '').trim().slice(0, 120);
  const normalizedName = normalizeName(safeName);
  const normalizedPhone = normalizeDebtPhone(phone);
  const phoneDigits = normalizeDigits(phone);

  const manuallyBlockedByPhone = Boolean(phoneDigits && blocklist.phones.has(phoneDigits));
  const manuallyBlockedByName = Boolean(normalizedName && blocklist.names.has(normalizedName));
  if (manuallyBlockedByPhone || manuallyBlockedByName) {
    return {
      blocked: true,
      matched: true,
      checked: true,
      configured: config.debtConfigured,
      blocklistChecked: true,
      blockReason: 'customer-blocklist',
      matchType: manuallyBlockedByPhone && manuallyBlockedByName ? 'phone-and-name' : (manuallyBlockedByPhone ? 'phone' : 'name')
    };
  }

  if (!normalizedName && !phoneDigits) {
    return { blocked: false, matched: false, checked: false, skipped: true, configured: config.debtConfigured, blocklistChecked: true };
  }
  if (!config.debtConfigured) {
    return { blocked: false, matched: false, checked: false, configured: false, blocklistChecked: true, warning: 'Debt Gate Catatan Hutang belum dikonfigurasi.' };
  }

  let supabase;
  try {
    supabase = new URL(config.supabaseUrl);
    if (supabase.protocol !== 'https:' || supabase.username || supabase.password || supabase.search || supabase.hash) {
      throw new Error('URL Supabase harus HTTPS tanpa kredensial, query, atau fragment.');
    }
  } catch (error) {
    throw new Error(safeError(error));
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const accounts = await supabaseGet(config.supabaseUrl, config.supabaseKey, 'ledger_accounts', {
      select: 'id',
      account_code: `eq.${config.accountCode}`,
      limit: 2
    }, controller.signal);

    if (accounts.length === 0) throw new Error('Kode akun Catat Hutang tidak ditemukan. Periksa CATAT_HUTANG_ACCOUNT_CODE.');
    if (accounts.length !== 1 || !accounts[0]?.id) throw new Error('Kode akun Catat Hutang tidak menunjuk ke satu akun unik.');

    // Ambil daftar terbatas akun ini agar nama (data.name) dapat dicocokkan,
    // termasuk ketika pelanggan memasukkan nomor baru atau memakai provider non-HP.
    const records = await supabaseGet(config.supabaseUrl, config.supabaseKey, 'debt_records', {
      select: 'phone_key,data',
      account_id: `eq.${accounts[0].id}`,
      limit: MAX_DEBT_ROWS + 1
    }, controller.signal);

    if (records.length >= MAX_DEBT_ROWS) {
      throw new Error(`Catatan akun mencapai ${MAX_DEBT_ROWS} baris atau lebih. Pemeriksaan otomatis dihentikan untuk mencegah hasil yang tidak lengkap.`);
    }

    const phoneRows = normalizedPhone
      ? records.filter(row => recordPhone(row) === normalizedPhone)
      : [];
    const nameRows = normalizedName
      ? records.filter(row => recordName(row) === normalizedName)
      : [];

    // Hitung per identitas secara terpisah supaya satu record yang cocok dengan
    // nama dan nomor tidak dihitung dua kali. Salah satu identitas dapat memblokir.
    const phoneRemaining = phoneRows.length ? sumRemaining(phoneRows) : 0;
    const nameRemaining = nameRows.length ? sumRemaining(nameRows) : 0;
    const blockedByPhone = phoneRows.length > 0 && phoneRemaining > config.threshold;
    const blockedByName = nameRows.length > 0 && nameRemaining > config.threshold;
    const matched = phoneRows.length > 0 || nameRows.length > 0;

    return {
      blocked: blockedByPhone || blockedByName,
      matched,
      checked: true,
      configured: true,
      blocklistChecked: true,
      blockReason: (blockedByPhone || blockedByName) ? 'debt-threshold' : '',
      matchType: blockedByPhone && blockedByName ? 'phone-and-name' : (blockedByPhone ? 'phone' : (blockedByName ? 'name' : '')),
      checkedAt: new Date().toISOString()
    };
  } finally {
    clearTimeout(timer);
  }
}
