import { json, cors, getValidatedOrigin } from './_shared.js';
import { checkCustomerAccess, debtGateDiagnostics, normalizeDebtPhone } from './_debt-gate.js';

export async function onRequest({ request, env }) {
  const respond = response => cors(request, response, env);
  if (request.method === 'OPTIONS') return respond(new Response(null, { status: 204 }));
  if (!['GET', 'POST'].includes(request.method)) return respond(json({ ok: false, error: 'Gunakan GET atau POST.' }, 405));

  const origin = request.headers.get('origin');
  if (origin && !getValidatedOrigin(request, env)) return respond(json({ ok: false, error: 'Origin ditolak.' }, 403));

  const config = debtGateDiagnostics(env);
  if (request.method === 'GET') {
    return respond(json({
      ok: true,
      endpoint: 'debt-check',
      configured: config.debtConfigured,
      debtNameLookupEnabled: config.debtConfigured,
      customerBlocklistConfigured: config.blocklistConfigured,
      blockedPhoneEntries: config.blockedPhoneEntries,
      blockedNameEntries: config.blockedNameEntries,
      threshold: config.threshold,
      source: 'Catat Hutang Cloud v3 / Supabase'
    }));
  }

  let body;
  try { body = await request.json(); }
  catch (_) { return respond(json({ ok: false, error: 'Body JSON tidak valid.' }, 400)); }

  const name = String(body?.name || '').trim().slice(0, 120);
  const rawPhone = String(body?.phone || '').trim();
  const phone = rawPhone ? normalizeDebtPhone(rawPhone) : '';
  if (rawPhone && !phone) {
    return respond(json({ ok: false, configured: config.debtConfigured, checked: false, error: 'Nomor HP tidak valid. Gunakan nomor Indonesia 08xx atau +62xx.' }, 400));
  }
  if (!name && !phone) {
    return respond(json({ ok: true, configured: config.debtConfigured, checked: false, skipped: true, matched: false, blocked: false, reason: 'no-identity' }));
  }

  try {
    const result = await checkCustomerAccess({ env, name, phone });
    return respond(json({ ok: true, ...result }));
  } catch (error) {
    // Koneksi Catatan Hutang yang gagal tidak dianggap bukti hutang nol.
    // Daftar blokir manual tetap aktif, tetapi gangguan database tidak mengunci semua pelanggan.
    return respond(json({
      ok: true,
      configured: config.debtConfigured,
      checked: false,
      matched: false,
      blocked: false,
      blocklistChecked: true,
      warning: String(error?.message || error).slice(0, 200),
      checkedAt: new Date().toISOString()
    }));
  }
}
