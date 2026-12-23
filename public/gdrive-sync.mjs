/**
 * TCQ — Optional Client-Side E2EE Google Drive Auto-Sync (BYOC)
 *
 * Security & Privacy Guarantees:
 * 1. Uses ONLY `https://www.googleapis.com/auth/drive.appdata` (isolated hidden app folder;
 *    TCQ cannot view or touch any other files/photos in the user's Google Drive).
 * 2. Zero server involvement: encrypted snapshots go directly from the user's browser
 *    to `www.googleapis.com` using 600,000-iteration PBKDF2-HMAC-SHA256 + AES-256-GCM.
 * 3. Plaintext passphrase is NEVER stored; IndexedDB stores only a non-extractable
 *    Web Crypto `CryptoKey` (`extractable: false`) plus the KDF salt.
 * 4. File names in `appDataFolder` use domain-separated SHA-256 hashes so plaintext UINs
 *    do not appear in Google Drive file metadata.
 */

import { toBase64Url, fromBase64Url, randomId } from "./crypto.mjs";

export const GDRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
export const GDRIVE_VAULT_FORMAT = "tcq-gdrive-vault-v1";
export const GDRIVE_KDF_ITERATIONS = 600000;
export const MIN_GDRIVE_KDF_ITERATIONS = 600000;
export const MAX_GDRIVE_KDF_ITERATIONS = 2000000;
export const MIN_SYNC_PASSPHRASE_LEN = 12;

export const LS_OAUTH_STATE_KEY = "tcq_gdrive_oauth_state_v1";
export const LS_CUSTOM_CLIENT_ID_KEY = "tcq_gdrive_client_id_v1";
export const SS_OAUTH_TOKEN_KEY = "tcq_gdrive_token_v1";
export const OAUTH_BROADCAST_CHANNEL = "tcq_gdrive_oauth_v1";

const enc = new TextEncoder();
const dec = new TextDecoder();

let memoryToken = null; // { accessToken, expiresAt }

/* ==========================================================================
   1. Client-Side Key Derivation & Authenticated Encryption
   ========================================================================== */

export async function deriveNonExtractableSyncKey(
  passphrase,
  saltBytes = null,
  iterations = GDRIVE_KDF_ITERATIONS
) {
  if (typeof passphrase !== "string" || passphrase.length < MIN_SYNC_PASSPHRASE_LEN) {
    throw new Error(`雲端備份加密密碼長度至少需 ${MIN_SYNC_PASSPHRASE_LEN} 個字元`);
  }
  const iters = Number(iterations);
  if (!Number.isInteger(iters) || iters < MIN_GDRIVE_KDF_ITERATIONS || iters > MAX_GDRIVE_KDF_ITERATIONS) {
    throw new Error("不安全的金鑰衍生迭代參數，已拒絕處理");
  }

  const salt =
    saltBytes instanceof Uint8Array && saltBytes.byteLength >= 16
      ? saltBytes
      : crypto.getRandomValues(new Uint8Array(16));

  const baseKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"]
  );

  const syncKey = await crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt,
      iterations: iters,
      hash: "SHA-256"
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false, // Strictly non-extractable
    ["encrypt", "decrypt"]
  );

  return {
    syncKey,
    saltB64: toBase64Url(salt),
    iterations: iters
  };
}

export async function encryptDriveSyncSnapshot(
  snapshotObj,
  syncKey,
  saltB64,
  iterations = GDRIVE_KDF_ITERATIONS
) {
  if (!syncKey || typeof saltB64 !== "string" || saltB64.length < 16) {
    throw new Error("缺少有效的雲端加密金鑰或鹽值");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = enc.encode(`${GDRIVE_VAULT_FORMAT}:${saltB64}:${iterations}`);
  const plaintext = enc.encode(JSON.stringify(snapshotObj));

  const ctBuf = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad
    },
    syncKey,
    plaintext
  );

  return {
    format: GDRIVE_VAULT_FORMAT,
    kdf: "PBKDF2-SHA256",
    iterations: Number(iterations) || GDRIVE_KDF_ITERATIONS,
    salt: saltB64,
    iv: toBase64Url(new Uint8Array(iv)),
    ct: toBase64Url(new Uint8Array(ctBuf)),
    updatedAt: Date.now()
  };
}

export async function decryptDriveSyncSnapshotWithKey(envelope, syncKey) {
  if (!envelope || envelope.format !== GDRIVE_VAULT_FORMAT) {
    throw new Error("不支援的雲端加密備份格式");
  }
  const iters = Number(envelope.iterations);
  if (!Number.isInteger(iters) || iters < MIN_GDRIVE_KDF_ITERATIONS || iters > MAX_GDRIVE_KDF_ITERATIONS) {
    throw new Error("雲端備份檔的金鑰衍生參數異常，已拒絕載入");
  }
  const saltB64 = String(envelope.salt || "");
  const iv = fromBase64Url(String(envelope.iv || ""));
  const ct = fromBase64Url(String(envelope.ct || ""));
  if (iv.byteLength !== 12 || ct.byteLength < 17) {
    throw new Error("雲端備份檔密文結構損毀");
  }

  const aad = enc.encode(`${GDRIVE_VAULT_FORMAT}:${saltB64}:${iters}`);
  try {
    const ptBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: aad
      },
      syncKey,
      ct
    );
    return JSON.parse(dec.decode(ptBuf));
  } catch {
    throw new Error("雲端備份解密失敗：密碼不正確或檔案內容已被竄改");
  }
}

export async function unlockDriveSyncSnapshotWithPassphrase(envelope, passphrase) {
  if (!envelope || envelope.format !== GDRIVE_VAULT_FORMAT) {
    throw new Error("不支援的雲端加密備份格式");
  }
  const iters = Number(envelope.iterations);
  if (!Number.isInteger(iters) || iters < MIN_GDRIVE_KDF_ITERATIONS || iters > MAX_GDRIVE_KDF_ITERATIONS) {
    throw new Error("雲端備份檔的金鑰衍生參數異常，已拒絕載入");
  }
  const saltBytes = fromBase64Url(String(envelope.salt || ""));
  if (saltBytes.byteLength < 16) {
    throw new Error("雲端備份檔鹽值長度無效");
  }

  const { syncKey, saltB64 } = await deriveNonExtractableSyncKey(passphrase, saltBytes, iters);
  const snapshot = await decryptDriveSyncSnapshotWithKey(envelope, syncKey);
  return {
    snapshot,
    syncKey,
    saltB64,
    iterations: iters
  };
}

export async function computeDriveDataFileName(uin) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    enc.encode(`tcq-gdrive-appdata-slot-v1:${String(uin).trim()}`)
  );
  const tag = toBase64Url(new Uint8Array(digest)).slice(0, 22);
  return `tcq-sync-${tag}.json`;
}

export async function computeDriveIdVaultFileName(uin) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    enc.encode(`tcq-gdrive-idvault-slot-v1:${String(uin).trim()}`)
  );
  const tag = toBase64Url(new Uint8Array(digest)).slice(0, 22);
  return `tcq-idvault-${tag}.tcqkey.json`;
}

/* ==========================================================================
   2. OAuth 2.0 Token Management (Zero External Google Script Injection)
   ========================================================================== */

export function getCachedDriveAccessToken() {
  const now = Date.now();
  if (memoryToken && memoryToken.accessToken && memoryToken.expiresAt - now > 30000) {
    return memoryToken.accessToken;
  }
  try {
    const raw = sessionStorage.getItem(SS_OAUTH_TOKEN_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.accessToken && Number(parsed.expiresAt) - now > 30000) {
        memoryToken = {
          accessToken: String(parsed.accessToken),
          expiresAt: Number(parsed.expiresAt)
        };
        return memoryToken.accessToken;
      }
      sessionStorage.removeItem(SS_OAUTH_TOKEN_KEY);
    }
  } catch {
    // Ignore sessionStorage errors
  }
  memoryToken = null;
  return "";
}

export function clearCachedDriveAccessToken() {
  memoryToken = null;
  try {
    sessionStorage.removeItem(SS_OAUTH_TOKEN_KEY);
  } catch {
    // Ignore
  }
}

function saveDriveAccessToken(accessToken, expiresInSec) {
  const ttlMs = Math.max(60, Number(expiresInSec) || 3599) * 1000;
  const record = {
    accessToken: String(accessToken),
    expiresAt: Date.now() + ttlMs
  };
  memoryToken = record;
  try {
    sessionStorage.setItem(SS_OAUTH_TOKEN_KEY, JSON.stringify(record));
  } catch {
    // Ignore
  }
  return record.accessToken;
}

export function getStoredCustomClientId() {
  try {
    return String(localStorage.getItem(LS_CUSTOM_CLIENT_ID_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function setStoredCustomClientId(clientId) {
  const clean = String(clientId || "").trim();
  try {
    if (clean) {
      localStorage.setItem(LS_CUSTOM_CLIENT_ID_KEY, clean);
    } else {
      localStorage.removeItem(LS_CUSTOM_CLIENT_ID_KEY);
    }
  } catch {
    // Ignore
  }
  return clean;
}

export function authorizeGoogleDrivePopup({ clientId, prompt = "select_account" } = {}) {
  const cleanClientId = String(clientId || "").trim();
  if (!cleanClientId) {
    return Promise.reject(
      new Error("尚未設定 Google OAuth Client ID，請先填入網頁應用程式 Client ID")
    );
  }

  const existing = prompt === "none" ? getCachedDriveAccessToken() : "";
  if (existing) return Promise.resolve(existing);

  const stateNonce = randomId(24);
  try {
    localStorage.setItem(
      LS_OAUTH_STATE_KEY,
      JSON.stringify({ state: stateNonce, createdAt: Date.now() })
    );
  } catch {
    return Promise.reject(new Error("瀏覽器禁止存取本機儲存空間，無法建立 OAuth 安全驗證狀態"));
  }

  const redirectUri = `${window.location.origin}/oauth/gdrive-callback`;
  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", cleanClientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "token");
  authUrl.searchParams.set("scope", GDRIVE_SCOPE);
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("state", stateNonce);
  if (prompt) {
    authUrl.searchParams.set("prompt", prompt);
  }

  const width = 520;
  const height = 640;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
  const popup = window.open(
    authUrl.toString(),
    "tcq_gdrive_oauth",
    `width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`
  );

  if (!popup) {
    return Promise.reject(new Error("授權視窗被瀏覽器攔截，請允許此網站開啟彈出視窗後再試一次"));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let bc = null;

    const cleanup = () => {
      window.removeEventListener("message", onWindowMessage);
      if (bc) {
        try {
          bc.close();
        } catch {
          // Ignore
        }
      }
      clearInterval(closeWatchTimer);
      clearTimeout(timeoutTimer);
    };

    const handlePayload = (data) => {
      if (!data || data.type !== "tcq-gdrive-oauth-result" || settled) return;
      if (data.state !== stateNonce) return;
      settled = true;
      cleanup();
      if (!data.ok || !data.accessToken) {
        reject(new Error(data.error || "Google Drive 授權未完成"));
        return;
      }
      const token = saveDriveAccessToken(data.accessToken, data.expiresIn);
      resolve(token);
    };

    const onWindowMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      handlePayload(event.data);
    };

    window.addEventListener("message", onWindowMessage);
    if (typeof BroadcastChannel === "function") {
      bc = new BroadcastChannel(OAUTH_BROADCAST_CHANNEL);
      bc.onmessage = (ev) => handlePayload(ev.data);
    }

    const closeWatchTimer = setInterval(() => {
      if (!settled && popup.closed) {
        // Give postMessage / BroadcastChannel 450ms grace period before declaring cancelled
        setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            reject(new Error("Google 授權視窗已關閉，尚未完成連接"));
          }
        }, 450);
      }
    }, 500);

    const timeoutTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cleanup();
        try {
          popup.close();
        } catch {
          // Ignore
        }
        reject(new Error("Google 授權等待逾時，請再試一次"));
      }
    }, 120000);
  });
}

/* ==========================================================================
   3. Direct Google Drive REST API v3 (`spaces=appDataFolder` Only)
   ========================================================================== */

async function driveFetch(accessToken, url, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", `Bearer ${accessToken}`);
  const res = await fetch(url, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(25000)
  });

  if (res.status === 401 || res.status === 403) {
    let detail = "";
    try {
      const errJson = await res.json();
      detail = errJson?.error?.message || "";
    } catch {
      // Ignore
    }
    if (res.status === 401) {
      clearCachedDriveAccessToken();
      const err = new Error("Google Drive 連線授權已逾時，請點選重新連接");
      err.authExpired = true;
      throw err;
    }
    throw new Error(`Google Drive 拒絕存取（請確認已勾選專屬應用程式資料權限）：${detail || "HTTP 403"}`);
  }

  return res;
}

export async function listAppDataFiles(accessToken) {
  const url = new URL("https://www.googleapis.com/drive/v3/files");
  url.searchParams.set("spaces", "appDataFolder");
  url.searchParams.set("pageSize", "100");
  url.searchParams.set("orderBy", "modifiedTime desc");
  url.searchParams.set("fields", "files(id,name,modifiedTime,size,appProperties)");

  const res = await driveFetch(accessToken, url.toString());
  if (!res.ok) {
    throw new Error(`讀取 Google Drive 備份清單失敗（HTTP ${res.status}）`);
  }
  const data = await res.json();
  return Array.isArray(data.files) ? data.files : [];
}

export async function findAppDataFileByName(accessToken, fileName) {
  const files = await listAppDataFiles(accessToken);
  return files.find((f) => f.name === fileName) || null;
}

export async function listAppDataIdentityVaultFiles(accessToken) {
  const files = await listAppDataFiles(accessToken);
  return files.filter(
    (f) =>
      f.appProperties?.tcqType === "idvault-v1" ||
      (typeof f.name === "string" && f.name.startsWith("tcq-idvault-"))
  );
}

export async function downloadAppDataJson(accessToken, fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const res = await driveFetch(accessToken, url);
  if (res.status === 404) {
    const err = new Error("找不到指定的雲端備份檔");
    err.notFound = true;
    throw err;
  }
  if (!res.ok) {
    throw new Error(`下載雲端備份檔失敗（HTTP ${res.status}）`);
  }
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("雲端備份檔 JSON 解析失敗");
  }
}

export async function upsertAppDataJson(
  accessToken,
  { existingFileId = "", fileName, jsonObj, appProperties = {} }
) {
  const bodyStr = JSON.stringify(jsonObj);

  // Fast path: update existing file by fileId via media PATCH
  if (existingFileId) {
    const patchUrl =
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingFileId)}` +
      `?uploadType=media&fields=id,name,modifiedTime`;
    const patchRes = await driveFetch(accessToken, patchUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: bodyStr
    });
    if (patchRes.ok) {
      return patchRes.json();
    }
    if (patchRes.status !== 404) {
      throw new Error(`更新 Google Drive 備份檔失敗（HTTP ${patchRes.status}）`);
    }
  }

  // Check if file already exists by name (avoid duplicate files in appDataFolder)
  const found = await findAppDataFileByName(accessToken, fileName);
  if (found?.id) {
    const patchUrl =
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(found.id)}` +
      `?uploadType=media&fields=id,name,modifiedTime`;
    const patchRes = await driveFetch(accessToken, patchUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: bodyStr
    });
    if (!patchRes.ok) {
      throw new Error(`覆寫 Google Drive 備份檔失敗（HTTP ${patchRes.status}）`);
    }
    return patchRes.json();
  }

  // Create new file inside hidden `appDataFolder` via multipart/related
  const boundary = `tcq_mp_${randomId(16)}`;
  const metadata = {
    name: fileName,
    parents: ["appDataFolder"],
    mimeType: "application/json",
    appProperties
  };
  const multipartBody =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${bodyStr}\r\n` +
    `--${boundary}--`;

  const createUrl =
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,modifiedTime";
  const createRes = await driveFetch(accessToken, createUrl, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body: multipartBody
  });
  if (!createRes.ok) {
    throw new Error(`建立 Google Drive 備份檔失敗（HTTP ${createRes.status}）`);
  }
  return createRes.json();
}

export async function deleteAppDataFile(accessToken, fileId) {
  if (!fileId) return;
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;
  const res = await driveFetch(accessToken, url, { method: "DELETE" });
  if (!res.ok && res.status !== 404) {
    throw new Error(`刪除雲端備份檔失敗（HTTP ${res.status}）`);
  }
}
