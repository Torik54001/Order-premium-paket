import { json, cors } from "./_shared.js";

const MAX_MATCHING_ROWS = 1000;
const REQUEST_TIMEOUT_MS = 9000;

function value(env, name) {
  return String(env?.[name] ?? "").trim();
}

function mappedSecret(env) {
  const direct = value(env, "CATAT_HUTANG_SUPABASE_SECRET_KEY")
    || value(env, "CATAT_HUTANG_SUPABASE_SERVICE_ROLE_KEY")
    || value(env, "SUPABASE_SECRET_KEY")
    || value(env, "SUPABASE_SERVICE_ROLE_KEY");
  if (direct) return direct;

  for (const name of ["SUPABASE_SECRET_KEYS", "CATAT_HUTANG_SUPABASE_SECRET_KEYS"]) {
    const raw = env?.[name];
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const candidate = String(raw.default || Object.values(raw)[0] || "").trim();
      if (candidate) return candidate;
    }
    if (typeof raw === "string" && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const candidate = String(parsed.default || Object.values(parsed)[0] || "").trim();
          if (candidate) return candidate;
        }
      } catch (_) {}
    }
  }
  return "";
}

function normalizePhone(input) {
  let digits = String(input || "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "62" + digits.slice(1);
  else if (digits.startsWith("8")) digits = "62" + digits;
  return digits;
}

function phoneVariants(normalized) {
  const variants = new Set([normalized]);
  if (normalized.startsWith("62")) variants.add("0" + normalized.slice(2));
  return [...variants].filter(Boolean);
}

// Menerima angka database dan format Rupiah yang mungkin berasal dari data impor.
function parseRupiahAmount(input) {
  if (typeof input === "number") {
    return Number.isFinite(input) && input >= 0 && input <= Number.MAX_SAFE_INTEGER
      ? Math.round(input)
      : NaN;
  }

  let raw = String(input ?? "").trim().replace(/^rp\s*/i, "").replace(/[\s\u00a0]/g, "");
  if (!raw) return NaN;
  raw = raw.replace(/^(?:IDR|Rp)/i, "");
  if (/^\d+$/.test(raw)) return Number(raw);

  // Format Indonesia: 1.234.567 atau 1.234.567,50.
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(raw)) {
    raw = raw.replace(/\./g, "").replace(",", ".");
  // Format internasional: 1,234,567.50.
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(raw)) {
    raw = raw.replace(/,/g, "");
  // Satu pemisah dengan tiga angka di belakang dianggap pemisah ribuan.
  } else if (/^\d{1,3}[.,]\d{3}$/.test(raw)) {
    raw = raw.replace(/[.,]/g, "");
  } else if (/^\d+[,.]\d{1,2}$/.test(raw)) {
    raw = raw.replace(",", ".");
  } else {
    return NaN;
  }

  const amount = Number(raw);
  return Number.isFinite(amount) && amount >= 0 && amount <= Number.MAX_SAFE_INTEGER
    ? Math.round(amount)
    : NaN;
}

function sumItemAmounts(items) {
  if (!Array.isArray(items)) return null;
  let total = 0;
  for (const item of items) {
    const amount = parseRupiahAmount(item?.amount);
    // Sama dengan Catat Hutang: nilai item yang tidak valid diperlakukan 0.
    if (Number.isFinite(amount)) total += amount;
    if (!Number.isSafeInteger(total)) return NaN;
  }
  return total;
}

function sumPaymentAmounts(payments) {
  if (!Array.isArray(payments)) return 0;
  let total = 0;
  for (const payment of payments) {
    const amount = parseRupiahAmount(payment?.amount);
    if (Number.isFinite(amount) && amount > 0) total += amount;
    if (!Number.isSafeInteger(total)) return NaN;
  }
  return total;
}

function accountConfiguration(env) {
  const supabaseUrl = (
    value(env, "CATAT_HUTANG_SUPABASE_URL") || value(env, "SUPABASE_URL")
  ).replace(/\/+$/, "");
  const secretKey = mappedSecret(env);
  const accountCode = (
    value(env, "CATAT_HUTANG_ACCOUNT_CODE") || value(env, "CATATAN_BOOTSTRAP_ACCOUNT_ID")
  ).replace(/\D/g, "");
  const rawThreshold = value(env, "CATAT_HUTANG_THRESHOLD");
  const threshold = rawThreshold ? Number(rawThreshold) : 100000;
  const validUrl = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(supabaseUrl);
  const validSecret = /^(sb_secret_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]+)$/.test(secretKey);
  const validAccount = /^\d{8,16}$/.test(accountCode);
  const validThreshold = Number.isSafeInteger(threshold) && threshold > 0;
  return {
    supabaseUrl,
    secretKey,
    accountCode,
    threshold: validThreshold ? threshold : 100000,
    ready: validUrl && validSecret && validAccount && validThreshold,
    validUrl,
    validSecret,
    validAccount,
    validThreshold
  };
}

function supabaseHeaders(secretKey) {
  const headers = new Headers({ apikey: secretKey, Accept: "application/json" });
  // JWT service_role lama memerlukan Authorization; sb_secret_ cukup melalui apikey.
  if (secretKey.startsWith("eyJ")) headers.set("Authorization", `Bearer ${secretKey}`);
  return headers;
}

async function fetchSupabaseArray(url, secretKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: supabaseHeaders(secretKey),
      cache: "no-store",
      signal: controller.signal
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!response.ok) {
      const detail = String(data?.message || data?.hint || data?.details || "").slice(0, 160);
      const error = new Error(`Supabase HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
      error.status = response.status;
      error.code = String(data?.code || "");
      throw error;
    }
    if (!Array.isArray(data)) throw new Error("Supabase mengembalikan format data yang tidak sesuai.");
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function recordRemaining(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return { valid: false };

  // UI Catat Hutang menghitung total dari items; gunakan cara yang sama bila tersedia.
  const itemTotal = sumItemAmounts(record.items);
  const storedTotal = parseRupiahAmount(record.total);
  const total = Array.isArray(record.items)
    ? itemTotal
    : (Number.isFinite(storedTotal) ? storedTotal : NaN);
  if (!Number.isSafeInteger(total) || total < 0) return { valid: false };

  const storedPaid = parseRupiahAmount(record.paid);
  const paymentTotal = sumPaymentAmounts(record.payments);
  if (!Number.isSafeInteger(paymentTotal)) return { valid: false };
  const paid = Math.min(total, Math.max(Number.isFinite(storedPaid) ? storedPaid : 0, paymentTotal));
  return { valid: true, remaining: Math.max(0, total - paid) };
}

function reply(request, response, env) {
  return cors(request, response, env);
}

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") {
    return reply(request, new Response(null, { status: 204 }), env);
  }

  const cfg = accountConfiguration(env || {});
  if (request.method === "GET") {
    return reply(request, json({
      ok: true,
      endpoint: "debt-check",
      configured: cfg.ready,
      threshold: cfg.threshold,
      schema: "catat-hutang-cloud-v3"
    }), env);
  }
  if (request.method !== "POST") {
    return reply(request, json({ ok: false, error: "Gunakan POST." }, 405), env);
  }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 4096) return reply(request, json({ ok: false, error: "Permintaan terlalu besar." }, 413), env);
    body = JSON.parse(raw || "{}");
  } catch (_) {
    return reply(request, json({ ok: false, error: "Permintaan tidak valid." }, 400), env);
  }

  const phoneKey = normalizePhone(body?.phone);
  if (!phoneKey) {
    return reply(request, json({
      ok: true, checked: false, blocked: false, matched: false,
      skipped: "no-phone", threshold: cfg.threshold
    }), env);
  }
  if (!/^62\d{8,13}$/.test(phoneKey)) {
    return reply(request, json({ ok: false, error: "Nomor HP tidak valid." }, 400), env);
  }

  if (!cfg.ready) {
    return reply(request, json({
      ok: false,
      code: "DEBT_GATE_NOT_CONFIGURED",
      error: "Integrasi Catat Hutang belum terkonfigurasi lengkap di Environment Variables."
    }, 503), env);
  }

  try {
    const accountUrl = new URL(`${cfg.supabaseUrl}/rest/v1/ledger_accounts`);
    accountUrl.searchParams.set("select", "id,account_code");
    accountUrl.searchParams.set("account_code", `eq.${cfg.accountCode}`);
    accountUrl.searchParams.set("limit", "2");
    const accounts = await fetchSupabaseArray(accountUrl.toString(), cfg.secretKey);
    if (accounts.length !== 1 || !/^[0-9a-f-]{36}$/i.test(String(accounts[0]?.id || ""))) {
      console.error("Debt gate: Catat Hutang account mapping missing or ambiguous.");
      return reply(request, json({
        ok: false, code: "DEBT_ACCOUNT_MAPPING",
        error: "Pemetaan akun Catat Hutang tidak ditemukan atau tidak tunggal."
      }, 503), env);
    }

    const variants = phoneVariants(phoneKey);
    const debtUrl = new URL(`${cfg.supabaseUrl}/rest/v1/debt_records`);
    debtUrl.searchParams.set("select", "phone_key,data");
    debtUrl.searchParams.set("account_id", `eq.${accounts[0].id}`);
    debtUrl.searchParams.set("phone_key", `in.(${variants.join(",")})`);
    debtUrl.searchParams.set("limit", String(MAX_MATCHING_ROWS));
    const rows = await fetchSupabaseArray(debtUrl.toString(), cfg.secretKey);
    if (rows.length >= MAX_MATCHING_ROWS) {
      console.error("Debt gate: matching record query reached the safety cap.");
      return reply(request, json({
        ok: false, code: "DEBT_MATCH_LIMIT",
        error: "Jumlah catatan yang cocok melebihi batas pemeriksaan otomatis."
      }, 503), env);
    }

    let remainingTotal = 0;
    let matched = false;
    for (const row of rows) {
      const rowPhone = normalizePhone(row?.phone_key || row?.data?.phoneKey || row?.data?.phone || "");
      if (rowPhone !== phoneKey) continue;
      matched = true;
      const calculated = recordRemaining(row?.data);
      if (!calculated.valid) {
        console.error("Debt gate: matched Catat Hutang row has an invalid amount structure.");
        return reply(request, json({
          ok: false, code: "DEBT_RECORD_UNVERIFIABLE",
          error: "Nominal catatan yang cocok tidak dapat dihitung dengan aman."
        }, 503), env);
      }
      remainingTotal += calculated.remaining;
      if (!Number.isSafeInteger(remainingTotal)) {
        return reply(request, json({
          ok: false, code: "DEBT_TOTAL_UNSAFE",
          error: "Total sisa catatan tidak dapat dihitung dengan aman."
        }, 503), env);
      }
    }

    const blocked = matched && remainingTotal >= cfg.threshold;
    return reply(request, json({
      ok: true,
      checked: true,
      matched,
      blocked,
      threshold: cfg.threshold,
      rule: "remaining-total-gte-threshold"
    }), env);
  } catch (error) {
    console.error("Debt gate lookup failed:", String(error?.message || error).slice(0, 220));
    return reply(request, json({
      ok: false,
      code: "DEBT_LOOKUP_UNAVAILABLE",
      error: "Pemeriksaan Catat Hutang sedang tidak tersedia."
    }, 503), env);
  }
}
