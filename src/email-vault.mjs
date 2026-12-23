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
    /^re_[\w-]+$/.test(String(env.RESEND_API_KEY || "").trim()) || // 存錯內容時不要讓使用者看到寄信選項
    String(env.BREVO_API_KEY || "").trim() ||
    String(env.SENDGRID_API_KEY || "").trim() ||
    String(env.EMAIL_WEBHOOK_URL || "").trim()
  );
}

/**
 * 即寄即忘寄出前端已加密之 .tcqkey 救援包附件（不傳入亦不在信件外層揭露明文門牌號碼，除非使用者自選備註）
 */
export async function dispatchEncryptedVaultEmail(env, { toEmail, canonicalVaultJson }) {
  const fromEmail = String(env.VAULT_FROM_EMAIL || "TCQ <backup@tcq.tw>").trim();
  const dateTag = new Date().toISOString().slice(0, 10);
  const attachmentName = `tcq-rescue-vault-${dateTag}.tcqkey`;
  const attachmentBase64 = toStandardBase64(canonicalVaultJson + "\n");

  const subject = "你的 TCQ 備份檔";
  const textBody = [
    "你好，",
    "",
    "附件是你剛才在 TCQ.tw 做的備份。換手機或換電腦時這樣用：",
    "",
    "1. 把附件（.tcqkey）存到要登入的裝置。",
    "2. 打開 https://tcq.tw/#login ，選「有備份檔」，選這個檔案。",
    "3. 輸入備份時設的密碼。",
    "",
    "附件是用你的密碼鎖住的，我們打不開。密碼忘了，我們也救不回來。",
    "附件不含照片和檔案；如果對話太多，只會有你的號碼和好友。",
    "之後重新備份或加新裝置，這份可能就不能用了，請留最新的那封。",
    "",
    "寄出後我們不會留下你的信箱。不是你寄的話，刪掉這封信就好。",
    "",
    "TCQ.tw"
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
      const reason = String((await res.json().catch(() => null))?.message || "");
      console.error(`resend rejected: HTTP ${res.status} ${reason}`);
      // 我們這邊或寄信商的問題，不扣使用者的次數
      if (/api key/i.test(reason) || res.status === 429 || res.status >= 500) {
        return { ok: false, unconfigured: true, error: "寄信功能暫時有問題，請先用其他方式備份" };
      }
      throw new Error("信件沒有寄出，請檢查 Email 是否正確，或先用其他方式備份");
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
