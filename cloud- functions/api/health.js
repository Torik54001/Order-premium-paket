import { json, readState, getAdminId, getTelegramBotToken, getTelegramWebhookUrl, getTelegramWebhookSecret, tg } from "./_shared.js";
import { readPushState } from "./_push.js";

export async function onRequest({ request, env }) {
  if (request.method !== "GET") {
    return json({ ok: false, error: "Gunakan GET" }, 405);
  }

  const telegramAdminIdConfigured = (() => {
    try { return Boolean(getAdminId(env)); }
    catch (_) { return false; }
  })();
  const telegramWebhookConfigured = (() => {
    try { return Boolean(getTelegramWebhookUrl(env)); }
    catch (_) { return false; }
  })();
  const telegramWebhookSecretReady = (() => {
    try { return Boolean(getTelegramWebhookSecret(env)); }
    catch (_) { return false; }
  })();
  const debtGateUrl = String(env?.CATAT_HUTANG_SUPABASE_URL || env?.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  let debtGateSecret = String(env?.CATAT_HUTANG_SUPABASE_SECRET_KEY || env?.CATAT_HUTANG_SUPABASE_SERVICE_ROLE_KEY || env?.SUPABASE_SECRET_KEY || env?.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!debtGateSecret) {
    for (const keyName of ['CATAT_HUTANG_SUPABASE_SECRET_KEYS', 'SUPABASE_SECRET_KEYS']) {
      const rawKeys = env?.[keyName];
      if (rawKeys && typeof rawKeys === 'object' && !Array.isArray(rawKeys)) {
        debtGateSecret = String(rawKeys.default || Object.values(rawKeys)[0] || '').trim();
      } else if (typeof rawKeys === 'string' && rawKeys.trim()) {
        try {
          const parsedKeys = JSON.parse(rawKeys);
          if (parsedKeys && typeof parsedKeys === 'object' && !Array.isArray(parsedKeys)) {
            debtGateSecret = String(parsedKeys.default || Object.values(parsedKeys)[0] || '').trim();
          }
        } catch (_) {}
      }
      if (debtGateSecret) break;
    }
  }
  const debtGateAccountCode = String(env?.CATAT_HUTANG_ACCOUNT_CODE || env?.CATATAN_BOOTSTRAP_ACCOUNT_ID || '').replace(/\D/g, '');
  const debtGateThreshold = Number(env?.CATAT_HUTANG_THRESHOLD || 100000);
  const debtGateConfigured = /^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(debtGateUrl)
    && /^(sb_secret_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_.-]+)$/.test(debtGateSecret)
    && /^\d{8,16}$/.test(debtGateAccountCode)
    && Number.isSafeInteger(debtGateThreshold) && debtGateThreshold > 0;

  let state = null;
  let telegramWebhookActive = false;
  let telegramWebhookPendingUpdates = null;
  let telegramWebhookLastError = null;
  let telegramApiReachable = false;
  try {
    // Membaca state untuk memastikan Cloud Function dapat mengakses Blob.
    state = await readState();
    const pushState = await readPushState();
    try {
      const token = getTelegramBotToken(env);
      const expectedUrl = getTelegramWebhookUrl(env);
      const remote = await tg(token, "getWebhookInfo", {}, 5000);
      const info = remote?.result || {};
      telegramApiReachable = true;
      telegramWebhookActive = String(info.url || "") === expectedUrl;
      telegramWebhookPendingUpdates = Number(info.pending_update_count || 0);
      telegramWebhookLastError = info.last_error_message || null;
    } catch (telegramError) {
      telegramWebhookLastError = String(telegramError?.message || telegramError).slice(0, 180);
    }
    return json({
      ok: true,
      backend: "online",
      storage: "ready",
      telegramTokenConfigured: Boolean(String(env?.TELEGRAM_BOT_TOKEN || "").trim()),
      telegramAdminIdConfigured,
      telegramAdminIdSource: telegramAdminIdConfigured ? "environment" : "missing",
      telegramWebhookConfigured,
      telegramWebhookSecretReady,
      telegramApiReachable,
      telegramWebhookActive,
      telegramWebhookPendingUpdates,
      telegramWebhookLastError,
      lastWebhookAt: String(state.lastWebhookAt || ""),
      lastWebhookUpdateId: Number(state.lastWebhookUpdateId || 0),
      lastWebhookAction: String(state.lastWebhookAction || ""),
      debtGateConfigured,
      debtGateThreshold: Number.isSafeInteger(debtGateThreshold) && debtGateThreshold > 0 ? debtGateThreshold : 100000,
      webPushReady: Boolean(pushState?.vapidKeys?.publicKey && pushState?.vapidKeys?.privateKey),
      pushSubscribers: Object.keys(pushState?.subscriptions || {}).length,
      checkedAt: new Date().toISOString()
    });
  } catch (error) {
    return json({
      ok: false,
      backend: "online",
      storage: "error",
      telegramTokenConfigured: Boolean(String(env?.TELEGRAM_BOT_TOKEN || "").trim()),
      telegramAdminIdConfigured,
      telegramAdminIdSource: telegramAdminIdConfigured ? "environment" : "missing",
      telegramWebhookConfigured,
      telegramWebhookSecretReady,
      telegramApiReachable,
      telegramWebhookActive,
      telegramWebhookPendingUpdates,
      telegramWebhookLastError,
      lastWebhookAt: String(state?.lastWebhookAt || ""),
      lastWebhookUpdateId: Number(state?.lastWebhookUpdateId || 0),
      lastWebhookAction: String(state?.lastWebhookAction || ""),
      debtGateConfigured,
      debtGateThreshold: Number.isSafeInteger(debtGateThreshold) && debtGateThreshold > 0 ? debtGateThreshold : 100000,
      webPushReady: false,
      error: String(error?.message || error).slice(0, 180)
    }, 503);
  }
}
