/**
 * TCQ — Email 即寄即忘前端加密救援包派發模組（Fire-and-Forget Encrypted Vault Delivery）
 *
 * 隱私與資安保證：
 * 1. 前端已加密驗證：僅接受標準 `tcq-rescue-vault-v2`（PBKDF2 600,000 次 + AES-256-GCM）密文結構，
 *    拒絕任何明文私鑰、任意文字或過大 payload（防範被濫用為垃圾信跳板）。
 * 2. 零綁定、即寄即忘：收件 Email 僅存於本次 HTTP 請求記憶體中用於呼叫郵件閘道 API，
 *    絕不寫入 SQLite `accounts` 或任何日誌表（連 Email 雜湊亦不留存）。
 * 3. 多供應商相容：原生支援 Resend (`RESEND_API_KEY`)、Brevo (`BREVO_API_KEY`)、SendGrid (`SENDGRID_API_KEY`)
 *    與自訂郵件閘道 Webhook (`EMAIL_WEBHOOK_URL`，亦可供自動化測試進行本地攔截驗證)。
 */

import { toBase64Url } from "../public/crypto.mjs";

const enc = new TextEncoder();

const EMAIL_RE = /^[^\s@<>,"';:\\]{1,64}@[A-Za-z0-9.-]{3,190}\.[A-Za-z]{2,24}$/;
const B64URL_SAFE_RE = /^[A-Za-z0-9_-]{16,}$/;
const MAX_VAULT_JSON_BYTES = 240 * 1024; // 240 KB

export function isValidEmailAddress(email) {
  const s = String(email || "").trim();
  if (s.length < 5 || s.length > 254) return false;
  if (s.includes("..")) return false;
  return EMAIL_RE.test(s);
}

/**
 * 嚴格驗證傳入物件確實為前端已加密的 `tcq-rescue-vault-v2` 密文結構，絕非任意內容或明文私鑰
 */
export function validateEncryptedRescueVault(vaultObj) {
  if (!vaultObj || typeof vaultObj !== "object" || Array.isArray(vaultObj)) {
    return { ok: false, error: "救援包格式無效" };
  }
  const keys = Object.keys(vaultObj);
  const allowed = new Set(["format", "kdf", "iterations", "salt", "iv", "ct"]);
  if (keys.some((k) => !allowed.has(k))) {
    return { ok: false, error: "救援包外層不可包含明文門牌或額外欄位" };
  }
  if (vaultObj.format !== "tcq-rescue-vault-v2" || vaultObj.kdf !== "PBKDF2-HMAC-SHA256") {
    return { ok: false, error: "僅支援 tcq-rescue-vault-v2 強加密格式" };
  }
  const iter = Number(vaultObj.iterations);
  if (!Number.isInteger(iter) || iter < 600000 || iter > 2000000) {
    return { ok: false, error: "救援包 PBKDF2 迭代次數不符合安全要求（需 >= 600,000 次）" };
  }
  if (
    !B64URL_SAFE_RE.test(String(vaultObj.salt || "")) ||
    !/^[A-Za-z0-9_-]{16}$/.test(String(vaultObj.iv || "")) ||
    !B64URL_SAFE_RE.test(String(vaultObj.ct || ""))
  ) {
    return { ok: false, error: "救援包鹽值、IV 或密文編碼不合法" };
  }

  const canonicalJson = JSON.stringify({
    format: vaultObj.format,
    kdf: vaultObj.kdf,
    iterations: iter,
    salt: String(vaultObj.salt),
    iv: String(vaultObj.iv),
    ct: String(vaultObj.ct)
  });

  const byteLen = enc.encode(canonicalJson).byteLength;
  if (byteLen > MAX_VAULT_JSON_BYTES) {
    return { ok: false, error: "救援包超過郵件寄送大小上限（240 KB）" };
  }

  return { ok: true, canonicalJson };
}

export async function sha256B64Url(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(text || "")));
  return toBase64Url(new Uint8Array(digest));
}

function toStandardBase64(utf8Str) {
  const bytes = enc.encode(utf8Str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return typeof btoa === "function" ? btoa(bin) : globalThis.Buffer.from(bytes).toString("base64");
}

export function isServerEmailDeliveryConfigured(env = {}) {
  return Boolean(
    String(env.RESEND_API_KEY || "").trim() ||
    String(env.BREVO_API_KEY || "").trim() ||
    String(env.SENDGRID_API_KEY || "").trim() ||
    String(env.EMAIL_WEBHOOK_URL || "").trim()
  );
}

/**
 * 即寄即忘寄出前端已加密之 .tcqkey 救援包附件（不傳入亦不在信件外層揭露明文門牌號碼，除非使用者自選備註）
 */
export async function dispatchEncryptedVaultEmail(env, { toEmail, canonicalVaultJson }) {
  const fromEmail = String(env.VAULT_FROM_EMAIL || "TCQ Vault <vault@tcq.tw>").trim();
  const dateTag = new Date().toISOString().slice(0, 10);
  const attachmentName = `tcq-rescue-vault-${dateTag}.tcqkey`;
  const attachmentBase64 = toStandardBase64(canonicalVaultJson + "\n");

  const subject = "TCQ 端對端加密救援包備份（.tcqkey）";
  const textBody = [
    "你好，",
    "",
    "這封信附帶了你在 TCQ.tw 裝置端加密產生的帳號救援包檔案（.tcqkey）。",
    "",
    "【重要隱私與還原說明】",
    "1. 即寄即忘：TCQ 伺服器在轉交此郵件後不會留存你的 Email 信箱，也不會將此信箱與你的門牌號碼綁定。",
    "2. 零知識加密：附件已在你的瀏覽器內以 600,000 次 PBKDF2-HMAC-SHA256 + AES-256-GCM 鎖定，外層不含明文門牌，平台無法解密。",
    "3. 如何還原：更換手機或清除瀏覽器後，前往 https://tcq.tw 點選「匯入救援包」，選擇本信附件並輸入你設定的救援密碼（至少 12 字元）即可完整還原。",
    "",
    "若你並未在 TCQ 執行寄送備份，請直接忽略並刪除此郵件。",
    "",
    "— TCQ.tw 端對端加密通訊"
  ].join("\n");

  // 1. 自訂郵件閘道或本地測試攔截端點 (EMAIL_WEBHOOK_URL)
  const webhookUrl = String(env.EMAIL_WEBHOOK_URL || "").trim();
  if (webhookUrl) {
    const headers = { "content-type": "application/json" };
    if (env.EMAIL_WEBHOOK_TOKEN) {
      headers.authorization = `Bearer ${String(env.EMAIL_WEBHOOK_TOKEN).trim()}`;
    }
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        to: toEmail,
        from: fromEmail,
        subject,
        text: textBody,
        attachment: {
          filename: attachmentName,
          contentType: "application/json",
          contentBase64: attachmentBase64
        }
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      throw new Error(`郵件閘道回應錯誤 (HTTP ${res.status})`);
    }
    return { ok: true, provider: "webhook" };
  }

  // 2. Resend REST API (最推薦用於 Cloudflare Workers)
  const resendKey = String(env.RESEND_API_KEY || "").trim();
  if (resendKey) {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${resendKey}`
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [toEmail],
        subject,
        text: textBody,
        attachments: [
          {
            filename: attachmentName,
            content: attachmentBase64
          }
        ]
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      throw new Error(`Resend 發信失敗 (HTTP ${res.status})`);
    }
    return { ok: true, provider: "resend" };
  }

  // 3. Brevo (Sendinblue) REST API
  const brevoKey = String(env.BREVO_API_KEY || "").trim();
  if (brevoKey) {
    const senderMatch = fromEmail.match(/^(.*?)<([^>]+)>$/);
    const sender = senderMatch
      ? { name: senderMatch[1].trim() || "TCQ Vault", email: senderMatch[2].trim() }
      : { name: "TCQ Vault", email: fromEmail };

    const res = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "api-key": brevoKey
      },
      body: JSON.stringify({
        sender,
        to: [{ email: toEmail }],
        subject,
        textContent: textBody,
        attachment: [
          {
            name: attachmentName,
            content: attachmentBase64
          }
        ]
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      throw new Error(`Brevo 發信失敗 (HTTP ${res.status})`);
    }
    return { ok: true, provider: "brevo" };
  }

  // 4. SendGrid REST API
  const sendgridKey = String(env.SENDGRID_API_KEY || "").trim();
  if (sendgridKey) {
    const senderMatch = fromEmail.match(/^(.*?)<([^>]+)>$/);
    const fromObj = senderMatch
      ? { name: senderMatch[1].trim() || "TCQ Vault", email: senderMatch[2].trim() }
      : { email: fromEmail };

    const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${sendgridKey}`
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: toEmail }] }],
        from: fromObj,
        subject,
        content: [{ type: "text/plain", value: textBody }],
        attachments: [
          {
            content: attachmentBase64,
            filename: attachmentName,
            type: "application/json",
            disposition: "attachment"
          }
        ]
      }),
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) {
      throw new Error(`SendGrid 發信失敗 (HTTP ${res.status})`);
    }
    return { ok: true, provider: "sendgrid" };
  }

  return { ok: false, unconfigured: true, error: "伺服器尚未設定發信金鑰（RESEND_API_KEY）" };
}
