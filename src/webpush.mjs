/**
 * TCQ — 零明文「空訊號喚醒推播」引擎（RFC 8292 VAPID ES256, Pure Web Crypto）
 *
 * 隱私與資安保證：
 * 1. 零明文、零關係鏈外洩：推播請求 Content-Length 永遠為 0（不含寄件人門牌、不含密文、不含字數），
 *    Apple APNs / Google FCM / Mozilla Autopush 僅得知「此裝置有待收訊號」，無法窺探誰傳給誰。
 * 2. 原生 Web Crypto 零相依：使用 P-256 ECDSA (ES256) 簽署 VAPID JWT，若環境未提供金鑰則自動生成並持久化於 Durable Object SQLite。
 * 3. 嚴格 SSRF 防護：僅允許官方標準 Web Push 閘道網域（HTTPS），僅在本地迴路測試時開放 http://127.0.0.1。
 * 4. 推播冷卻與自動清理：同一門牌每 30 秒最多發送一次喚醒訊號；收到 HTTP 404 / 410 自動移除失效訂閱。
 */

import { toBase64Url, fromBase64Url } from "../public/crypto.mjs";

const enc = new TextEncoder();

export const MAX_PUSH_SUBS_PER_UIN = 5;
export const PUSH_WAKE_COOLDOWN_MS = 30 * 1000;

const ALLOWED_PUSH_HOST_SUFFIXES = [
  ".push.apple.com",
  "fcm.googleapis.com",
  ".fcm.googleapis.com",
  "android.googleapis.com",
  ".push.services.mozilla.com",
  "updates.push.services.mozilla.com",
  ".notify.windows.com",
  ".push.samsungosp.com"
];

/**
 * 嚴格驗證 Web Push Endpoint URL，阻擋 SSRF 攻擊
 */
export function validatePushEndpointUrl(rawEndpoint, { allowLocalLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(rawEndpoint || "").trim());
  } catch {
    return { ok: false, error: "無效的推播端點網址格式" };
  }

  if (u.username || u.password) {
    return { ok: false, error: "推播端點不可包含認證資訊" };
  }

  const host = u.hostname.toLowerCase();

  if (allowLocalLoopback && u.protocol === "http:" && host === "127.0.0.1") {
    return { ok: true, url: u.toString(), origin: u.origin };
  }

  if (u.protocol !== "https:") {
    return { ok: false, error: "推播端點必須使用 HTTPS 加密連線" };
  }

  const matched = ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) =>
    suffix.startsWith(".") ? host.endsWith(suffix) : host === suffix
  );

  if (!matched) {
    return { ok: false, error: `不支援或未受信任的瀏覽器推播閘道網域 (${host})` };
  }

  return { ok: true, url: u.toString(), origin: u.origin };
}

/**
 * 載入或於 SQLite 自動產生持久化 VAPID P-256 金鑰對
 */
export async function ensureVapidKeys(sql, env = {}) {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_JWK) {
    try {
      const privJwk =
        typeof env.VAPID_PRIVATE_JWK === "string"
          ? JSON.parse(env.VAPID_PRIVATE_JWK)
          : env.VAPID_PRIVATE_JWK;
      return {
        publicKey: String(env.VAPID_PUBLIC_KEY).trim(),
        privateJwk: privJwk,
        subject: String(env.VAPID_SUBJECT || "mailto:push@tcq.tw").trim()
      };
    } catch {
      // Fall back to SQLite managed VAPID keypair
    }
  }

  const row = sql.exec(`SELECT v FROM meta WHERE k = 'vapid_p256_keys'`).toArray()[0];
  if (row?.v) {
    try {
      const parsed = JSON.parse(row.v);
      if (parsed?.publicKey && parsed?.privateJwk) {
        return {
          publicKey: parsed.publicKey,
          privateJwk: parsed.privateJwk,
          subject: String(env.VAPID_SUBJECT || "mailto:push@tcq.tw").trim()
        };
      }
    } catch {
      // Regenerate below
    }
  }

  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const rawPub = await crypto.subtle.exportKey("raw", kp.publicKey); // 65-byte uncompressed 0x04||X||Y
  const privateJwk = await crypto.subtle.exportKey("jwk", kp.privateKey);
  const publicKey = toBase64Url(new Uint8Array(rawPub));

  sql.exec(
    `INSERT INTO meta (k, v) VALUES ('vapid_p256_keys', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    JSON.stringify({ publicKey, privateJwk })
  );

  return {
    publicKey,
    privateJwk,
    subject: String(env.VAPID_SUBJECT || "mailto:push@tcq.tw").trim()
  };
}

/**
 * 簽署 RFC 8292 VAPID ES256 JWT
 */
export async function buildVapidAuthHeader({ origin, vapidKeys, ttlSeconds = 12 * 3600 }) {
  const headerJson = JSON.stringify({ typ: "JWT", alg: "ES256" });
  const nowSec = Math.floor(Date.now() / 1000);
  const payloadJson = JSON.stringify({
    aud: origin,
    exp: nowSec + ttlSeconds,
    sub: vapidKeys.subject || "mailto:push@tcq.tw"
  });

  const unsignedToken = `${toBase64Url(enc.encode(headerJson))}.${toBase64Url(enc.encode(payloadJson))}`;
  const privKey = await crypto.subtle.importKey(
    "jwk",
    vapidKeys.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privKey,
    enc.encode(unsignedToken)
  );
  const jwt = `${unsignedToken}.${toBase64Url(new Uint8Array(sigBuf))}`;
  return `vapid t=${jwt}, k=${vapidKeys.publicKey}`;
}

/**
 * 驗證 VAPID JWT（供單元／整合測試驗證伺服器送出的空訊號簽章合法性）
 */
export async function verifyVapidAuthHeader(authHeader, expectedOrigin) {
  const m = String(authHeader || "").match(/^vapid\s+t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+),\s*k=([A-Za-z0-9_-]+)$/i);
  if (!m) return false;
  const [, jwt, pubB64] = m;
  const parts = jwt.split(".");
  if (parts.length !== 3) return false;
  try {
    const rawPub = fromBase64Url(pubB64);
    if (rawPub.byteLength !== 65 || rawPub[0] !== 0x04) return false;
    const pubKey = await crypto.subtle.importKey(
      "raw",
      rawPub,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["verify"]
    );
    const unsigned = `${parts[0]}.${parts[1]}`;
    const sig = fromBase64Url(parts[2]);
    if (sig.byteLength !== 64) return false;
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pubKey,
      sig,
      enc.encode(unsigned)
    );
    if (!valid) return false;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
    if (expectedOrigin && payload.aud !== expectedOrigin) return false;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * 對單一訂閱端點發送 Content-Length: 0 的空訊號喚醒推播
 */
export async function sendEmptyWakePush(endpoint, vapidKeys, { allowLocalLoopback = false } = {}) {
  const check = validatePushEndpointUrl(endpoint, { allowLocalLoopback });
  if (!check.ok) {
    return { ok: false, gone: true, status: 0, error: check.error };
  }

  const authorization = await buildVapidAuthHeader({
    origin: check.origin,
    vapidKeys
  });

  try {
    const res = await fetch(check.url, {
      method: "POST",
      headers: {
        authorization,
        ttl: "86400",
        urgency: "high",
        topic: "tcq-wake",
        "content-length": "0"
      },
      body: null,
      signal: AbortSignal.timeout(8000)
    });

    const gone = res.status === 404 || res.status === 410;
    const ok = res.status >= 200 && res.status < 300;
    // 失敗時留下推播服務給的原因（例如 Apple 的 {"reason":"BadJwtToken"}），不含任何使用者資料
    const reason = ok ? "" : (await res.text().catch(() => "")).replace(/[^\w .:{}",-]/g, "").slice(0, 80);
    return { ok, gone, status: res.status, reason };
  } catch (err) {
    return {
      ok: false,
      gone: false,
      status: 0,
      error: err?.message || "push_network_error"
    };
  }
}
