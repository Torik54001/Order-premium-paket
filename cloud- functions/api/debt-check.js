import { createHash } from "node:crypto";
import { getStore } from "@edgeone/pages-blob";
import { json, cors } from "./_shared.js";

const RATE_STORE_NAME = "agen-suatu-debt-gate-security";
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT = 24;

function value(env, name) { return String(env?.[name] ?? "").trim(); }
function normalizePhone(input) {
  let digits = String(input || "").replace(/\D/g, "");
  if (digits.startsWith("0")) digits = "62" + digits.slice(1);
  else if (digits.startsWith("8")) digits = "62" + digits;
  return digits;
}

// Nilai pada JSON biasanya angka. Parser ini juga menerima format Rupiah seperti
// "Rp100.000" dan "100.000,00" tanpa salah membaca titik ribuan sebagai desimal.
function parseRupiahAmount(input) {
  if (typeof input === "number") return Number.isFinite(input) ? input : NaN;
  const raw = String(input ?? "").trim().replace(/^rp\s*/i, "").replace(/\s+/g, "");
  if (!raw) return NaN;
  if (/^-?\d+$/.test(raw)) return Number(raw);

  let normalized = raw;
  if (/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(normalized)) {
    normalized = normalized.replace(/\./g, "").replace(",", ".");
  } else if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(normalized)) {
    normalized = normalized.replace(/,/g, "");
  } else if (/^-?\d+[,.]\d+$/.test(normalized)) {
    normalized = normalized.replace(",", ".");
  } else {
    return NaN;
  }
  const amount = Number(normalized);
  return Number.isFinite(amount) ? amount : NaN;
}
function configuration(env) {
  const supabaseUrl = value(env, "CATAT_HUTANG_SUPABASE_URL").replace(/\/+$/, "");
  const secretKey = value(env, "CATAT_HUTANG_SUPABASE_SECRET_KEY") || value(env, "CATAT_HUTANG_SUPABASE_SERVICE_ROLE_KEY");
  const accountCode = value(env, "CATAT_HUTANG_ACCOUNT_CODE").replace(/\D/g, "");
  const rawThreshold = value(env, "CATAT_HUTANG_THRESHOLD");
  const threshold = rawThreshold ? Number(rawThreshold) : 100000;
  const ready = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(supabaseUrl)
    && /^(sb_secret_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]+)$/.test(secretKey)
    && /^\d{8,16}$/.test(accountCode)
    && Number.isSafeInteger(threshold) && threshold > 0;
  return { supabaseUrl, secretKey, accountCode, threshold, ready };
}
function reply(request, response, env) { return cors(request, response, env); }
function supabaseHeaders(secretKey) {
  const headers = new Headers({ apikey: secretKey, Accept: "application/json" });
  // Legacy service_role keys are JWTs and need Authorization; new sb_secret_ keys
  // are accepted as apikey by the Supabase API gateway.
  if (secretKey.startsWith("eyJ")) headers.set("Authorization", `Bearer ${secretKey}`);
  return headers;
}
async function fetchSupabase(url, secretKey) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 9000);
  try {
    const response = await fetch(url, {
      method: "GET", headers: supabaseHeaders(secretKey), cache: "no-store", signal: controller.signal
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!response.ok || !Array.isArray(data)) {
      throw new Error(`Supabase request failed (${response.status})`);
    }
    return data;
  } finally { clearTimeout(timer); }
}
function getClientIp(request) {
  const forwarded = String(request.headers.get("x-forwarded-for") || "").split(",")[0].trim();
  return forwarded || String(request.headers.get("x-real-ip") || request.headers.get("true-client-ip") || "").trim();
}
async function checkRateLimit(request) {
  const ip = getClientIp(request);
  if (!ip) return; // Edge runtime may omit client IP; no personal data is stored as a fallback.
  const userAgent = String(request.headers.get("user-agent") || "").slice(0, 180);
  const digest = createHash("sha256").update(`${ip}\n${userAgent}`).digest("hex").slice(0, 40);
  const store = getStore({ name: RATE_STORE_NAME, consistency: "strong" });
  const key = `debt-check-rate-${digest}`;
  const now = Date.now();
  const current = await store.get(key, { type: "json", consistency: "strong" });
  const sameWindow = Number(current?.windowStart || 0) + RATE_WINDOW_MS > now;
  const count = sameWindow ? Number(current?.count || 0) : 0;
  if (count >= RATE_LIMIT) return false;
  await store.setJSON(key, { windowStart: sameWindow ? Number(current.windowStart) : now, count: count + 1 });
  return true;
}

export async function onRequest({ request, env }) {
  if (request.method === "OPTIONS") return reply(request, new Response(null, { status: 204 }), env);
  if (request.method === "GET") {
    const cfg = configuration(env || {});
    return reply(request, json({ ok: true, endpoint: "debt-check", configured: cfg.ready, threshold: cfg.threshold }), env);
  }
  if (request.method !== "POST") return reply(request, json({ ok: false, error: "Gunakan POST." }, 405), env);

  const cfg = configuration(env || {});
  if (!cfg.ready) {
    return reply(request, json({ ok: false, error: "Integrasi Catat Hutang belum dikonfigurasi di Environment Variables." }, 503), env);
  }

  let body;
  try { body = await request.json(); }
  catch { return reply(request, json({ ok: false, error: "Permintaan tidak valid." }, 400), env); }
  const rawPhone = String(body?.phone ?? "").trim();
  const phoneKey = normalizePhone(rawPhone);
  // Nomor tujuan yang belum diisi tidak punya pasangan untuk dicari di Catat Hutang.
  // Izin melanjutkan ke tahap PIN; pengiriman order tetap mewajibkan nomor/ID tujuan.
  if (!phoneKey) {
    return reply(request, json({ ok: true, blocked: false, matched: false, skipped: "no-phone", threshold: cfg.threshold }), env);
  }
  if (!/^62\d{8,13}$/.test(phoneKey)) {
    return reply(request, json({ ok: false, error: "Nomor HP tidak valid." }, 400), env);
  }

  try {
    const allowed = await checkRateLimit(request);
    if (allowed === false) return reply(request, json({ ok: false, error: "Terlalu banyak pemeriksaan. Coba beberapa menit lagi." }, 429), env);

    const accountUrl = new URL(`${cfg.supabaseUrl}/rest/v1/ledger_accounts`);
    accountUrl.searchParams.set("select", "id");
    accountUrl.searchParams.set("account_code", `eq.${cfg.accountCode}`);
    accountUrl.searchParams.set("limit", "1");
    const accounts = await fetchSupabase(accountUrl.toString(), cfg.secretKey);
    const accountId = String(accounts?.[0]?.id || "");
    if (!/^[0-9a-f-]{36}$/i.test(accountId)) {
      console.error("Debt gate: account code not found in Catat Hutang ledger.");
      return reply(request, json({ ok: false, error: "Akun Catat Hutang tidak ditemukan." }, 503), env);
    }

    const debtUrl = new URL(`${cfg.supabaseUrl}/rest/v1/debt_records`);
    debtUrl.searchParams.set("select", "phone_key,data");
    debtUrl.searchParams.set("account_id", `eq.${accountId}`);
    debtUrl.searchParams.set("phone_key", `eq.${phoneKey}`);
    debtUrl.searchParams.set("limit", "1000");
    const rows = await fetchSupabase(debtUrl.toString(), cfg.secretKey);
    // PostgREST biasanya membatasi satu respons menjadi 1000 baris. Jika batas
    // tercapai, data mungkin terpotong; jangan pernah menganggap potongan data aman.
    if (rows.length >= 1000) {
      console.error("Debt gate: matching record query reached the 1000-row safety cap.");
      return reply(request, json({ ok: false, error: "Terlalu banyak catatan untuk diverifikasi otomatis. Hubungi admin." }, 503), env);
    }
    if (!rows.length) {
      return reply(request, json({ ok: true, blocked: false, matched: false, threshold: cfg.threshold }), env);
    }

    // Baca seluruh catatan untuk akun + nomor yang sama. Jika satu nomor mempunyai
    // lebih dari satu catatan hutang, sisa setiap catatan dijumlahkan agar tidak lolos
    // hanya karena baris pertama kebetulan bernominal kecil.
    let remaining = 0;
    for (const row of rows) {
      if (String(row?.phone_key || "") !== phoneKey) continue;
      const record = row?.data;
      const total = parseRupiahAmount(record?.total);
      const paid = parseRupiahAmount(record?.paid);
      if (!Number.isFinite(total) || !Number.isFinite(paid) || total < 0 || paid < 0) {
        console.error("Debt gate: invalid total/paid values in matching Catat Hutang row.");
        return reply(request, json({ ok: false, error: "Data hutang tidak dapat diverifikasi." }, 503), env);
      }
      remaining += Math.max(0, total - paid);
      if (!Number.isFinite(remaining) || remaining > Number.MAX_SAFE_INTEGER) {
        console.error("Debt gate: matching debt total is outside the safe numeric range.");
        return reply(request, json({ ok: false, error: "Nominal catatan hutang tidak dapat diverifikasi." }, 503), env);
      }
    }
    // Hanya boolean dan status kecocokan dikirim ke browser; nominal rinci tetap server-side.
    return reply(request, json({ ok: true, blocked: remaining >= cfg.threshold, matched: true, threshold: cfg.threshold }), env);
  } catch (error) {
    console.error("Debt gate lookup failed:", String(error?.message || error).slice(0, 180));
    return reply(request, json({ ok: false, error: "Pemeriksaan hutang gagal. Akses order ditangguhkan." }, 503), env);
  }
}
