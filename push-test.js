import { createHash, randomUUID } from "node:crypto";
import webpush from "web-push";
import { json, cors, getValidatedOrigin } from "./_shared.js";
import { readPushState, writePushState } from "./_push.js";

function endpointKey(endpoint) {
  return createHash("sha256").update(String(endpoint)).digest("hex");
}

export async function onRequest({ request, env }) {
  const respond = (response) => cors(request, response, env);
  if (request.method === "OPTIONS") return respond(new Response(null, { status: 204 }));
  if (request.method !== "POST") return respond(json({ ok: false, error: "Gunakan POST" }, 405));
  if (!getValidatedOrigin(request, env)) return respond(json({ ok: false, error: "Origin ditolak." }, 403));

  try {
    const body = await request.json().catch(() => ({}));
    const supplied = body?.subscription;
    const endpoint = String(supplied?.endpoint || "");
    const p256dh = String(supplied?.keys?.p256dh || "");
    const auth = String(supplied?.keys?.auth || "");
    if (!endpoint.startsWith("https://") || !p256dh || !auth) {
      return respond(json({ ok: false, error: "Langganan perangkat tidak valid." }, 400));
    }

    const state = await readPushState();
    const key = endpointKey(endpoint);
    const saved = state.subscriptions?.[key];
    const stored = saved?.subscription;
    if (!saved?.deviceEnabled || stored?.endpoint !== endpoint || stored?.keys?.p256dh !== p256dh || stored?.keys?.auth !== auth) {
      return respond(json({ ok: false, error: "Perangkat belum terdaftar di server. Sambungkan Push terlebih dahulu." }, 404));
    }
    if (!state.vapidKeys?.publicKey || !state.vapidKeys?.privateKey) {
      return respond(json({ ok: false, error: "Kunci VAPID server belum siap." }, 503));
    }

    const now = Date.now();
    const lastTestAt = Date.parse(String(saved.lastTestAt || ""));
    if (Number.isFinite(lastTestAt) && now - lastTestAt < 60000) {
      return respond(json({ ok: false, error: "Tes Push dibatasi satu kali per 60 detik untuk perangkat ini." }, 429));
    }
    saved.lastTestAt = new Date(now).toISOString();
    state.subscriptions[key] = saved;
    await writePushState(state);

    webpush.setVapidDetails(state.vapidKeys.subject || "https://pages.edgeone.ai/", state.vapidKeys.publicKey, state.vapidKeys.privateKey);
    const payload = {
      kind: "test", testId: randomUUID(), status: "test", updatedAt: new Date(now).toISOString(),
      title: "Agen Suatu • Tes Web Push Server",
      body: "Web Push dari server EdgeOne berhasil diterima perangkat ini.",
      tag: `agen-push-test-${now}`, url: "/", priority: "high"
    };

    try {
      await webpush.sendNotification(stored, JSON.stringify(payload), { TTL: 60, urgency: "high" });
    } catch (error) {
      const statusCode = Number(error?.statusCode || error?.status || 0);
      if (statusCode === 404 || statusCode === 410) {
        delete state.subscriptions[key];
        await writePushState(state);
        return respond(json({ ok: false, error: "Langganan perangkat sudah kedaluwarsa. Sambungkan ulang Push." }, 410));
      }
      throw error;
    }
    return respond(json({ ok: true, sent: true, message: "Web Push uji dikirim oleh server EdgeOne." }));
  } catch (error) {
    console.error("Push test failed:", String(error?.message || error).slice(0, 180));
    return respond(json({ ok: false, error: String(error?.message || "Gagal mengirim Web Push uji.").slice(0, 180) }, 503));
  }
}
