/**
 * @license MIT
 * Copyright (c) 2026 Satsuma Creative (薩摩創意) · https://tcq.tw
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files to use, copy, modify,
 * merge, publish, distribute, sublicense, and/or sell copies of the Software.
 */

/**
 * TCQ Hardened WebCrypto Core (v2)
 * Isomorphic ES Module — runs identically in Browsers, Cloudflare Workers, and Node.js v22+
 * Zero external dependencies.
 *
 * Security Guarantees (v2 Audit Hardened):
 * - Identity classification strictly derived from ID format (never sender-asserted flags).
 * - Guest IDs deterministically bound to Ed25519 public key SHA-256 (`G-<12 base64url chars>`).
 * - Strict 43-char base64url 32-byte key validation + WebCrypto import verification.
 * - Recipient-bound inner Ed25519 signatures (`to` + `toEncPub`) preventing surreptitious forwarding.
 * - Mandatory expectedSignPubX / resolver check & timestamp skew window in `openEnvelope`.
 * - 256-byte bucketed payload padding to reduce ciphertext length side-channels.
 * - Non-extractable `CryptoKey` support for browser IndexedDB private key storage.
 * - Rescue Vault (.tcqkey): 600,000-iteration PBKDF2-HMAC-SHA256 + AES-256-GCM, >=8-char letter+digit passphrase, no plaintext UIN metadata.
 * - Built-in SHA-256 Proof-of-Work (`solvePow` / `verifyPow`) for Sybil-resistant registration.
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

const KEY_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;
const CITIZEN_ID_RE = /^(0|[1-9]\d{0,8})$/;
const GUEST_ID_RE = /^G-[A-Za-z0-9_-]{12}$/;
export const RETIRED_ENC_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_RETIRED_ENC_KEYS = 5;

export function pruneRetiredEncKeys(prevEncKeys, now = Date.now()) {
  if (!Array.isArray(prevEncKeys)) return [];
  const valid = prevEncKeys.filter((item) => {
    if (!item || !KEY_B64URL_RE.test(String(item.encPub || ""))) return false;
    if (!item.encPrivKey && !item.encPrivJwk) return false;
    const retiredAt = Number(item.retiredAt || 0);
    if (retiredAt > 0 && now - retiredAt > RETIRED_ENC_KEY_TTL_MS) return false;
    return true;
  });
  return valid.slice(-MAX_RETIRED_ENC_KEYS);
}

export function toBase64Url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  const b64 = typeof btoa === "function"
    ? btoa(bin)
    : globalThis.Buffer.from(u8).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function fromBase64Url(str) {
  const s = String(str || "");
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  if (typeof atob === "function") {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(globalThis.Buffer.from(b64, "base64"));
}

export function randomId(bytesLen = 10) {
  const b = new Uint8Array(bytesLen);
  crypto.getRandomValues(b);
  return toBase64Url(b);
}

/**
 * Strictly classify an ID strictly by canonical format (never trust sender boolean flags).
 * Returns "citizen" | "guest" | null.
 */
export function classifyPeerId(id) {
  const s = String(id ?? "");
  if (CITIZEN_ID_RE.test(s)) return "citizen";
  if (GUEST_ID_RE.test(s)) return "guest";
  return null;
}

export function isCryptoKey(obj) {
  return Boolean(
    obj &&
    typeof obj === "object" &&
    typeof obj.type === "string" &&
    typeof obj.extractable === "boolean" &&
    obj.algorithm
  );
}

/**
 * Deterministically derive a Guest ID (`G-<12 chars>`, 72 bits) from an Ed25519 public key `x`.
 * Prevents guest ID hijacking / key-overwrite attacks.
 */
export async function deriveGuestIdFromSignPub(signPubX) {
  if (!KEY_B64URL_RE.test(String(signPubX || ""))) {
    throw new Error("無效的簽章公鑰格式");
  }
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(`tcq-guest-v2:${signPubX}`));
  const prefix = toBase64Url(new Uint8Array(digest).slice(0, 9)); // 9 bytes = exact 12 base64url chars
  return `G-${prefix}`;
}

/**
 * Validate both Ed25519 signing and X25519 encryption public keys (exact 43-char base64url 32-byte keys + WebCrypto import).
 */
export async function validatePublicKeyPair(signPubX, encPubX) {
  if (!KEY_B64URL_RE.test(String(signPubX || "")) || !KEY_B64URL_RE.test(String(encPubX || ""))) {
    return false;
  }
  try {
    const sBytes = fromBase64Url(signPubX);
    const eBytes = fromBase64Url(encPubX);
    if (sBytes.byteLength !== 32 || eBytes.byteLength !== 32) return false;
    await importEd25519Public(signPubX);
    await importX25519Public(encPubX);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate full identity bundle (Ed25519 signing + X25519 encryption).
 * Returns extractable JWKs for initial rescue vault backup, plus helper compatibility.
 */
export async function generateIdentityBundle() {
  const signKp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const encKp = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);

  const signPrivJwk = await crypto.subtle.exportKey("jwk", signKp.privateKey);
  const encPrivJwk = await crypto.subtle.exportKey("jwk", encKp.privateKey);

  return {
    signPub: signPrivJwk.x,
    encPub: encPrivJwk.x,
    signPrivJwk,
    encPrivJwk
  };
}

/**
 * Convert JWK private keys into NON-EXTRACTABLE WebCrypto `CryptoKey` objects
 * for hardened browser IndexedDB storage (`extractable: false`).
 */
export async function importNonExtractableIdentity(signPrivJwk, encPrivJwk) {
  const signPrivKey = await crypto.subtle.importKey(
    "jwk",
    signPrivJwk,
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  const encPrivKey = await crypto.subtle.importKey(
    "jwk",
    encPrivJwk,
    { name: "X25519" },
    false,
    ["deriveBits"]
  );
  if (keepX25519Material) {
    x25519Material.set(encPrivKey, { kty: "OKP", crv: "X25519", d: encPrivJwk.d, x: encPrivJwk.x });
  }
  return { signPrivKey, encPrivKey };
}

/*
 * Safari 讀不回含 X25519 金鑰的 IndexedDB 資料（整筆變 null，WebKit bug 328001），
 * 重新載入就像沒登入過。受影響的瀏覽器改把這把私鑰用「本機專用、匯不出去的 AES 金鑰」加密後再存。
 * 其他瀏覽器不走這條路，私鑰照舊是匯不出去的 CryptoKey。
 */
const x25519Material = new WeakMap();
let keepX25519Material = false;

export function setKeepX25519Material(on) {
  keepX25519Material = Boolean(on);
}

/** 回傳可以存進 IndexedDB 的密文；這把金鑰不是在本次載入後匯入的就回 null */
export async function sealX25519ForDisk(key, aesKey) {
  const jwk = x25519Material.get(key);
  if (!jwk) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, new TextEncoder().encode(JSON.stringify(jwk)));
  return { iv, ct: new Uint8Array(ct) };
}

export async function openX25519FromDisk(blob, aesKey) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.iv }, aesKey, blob.ct);
  const jwk = JSON.parse(new TextDecoder().decode(pt));
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "X25519" }, false, ["deriveBits"]);
  x25519Material.set(key, jwk);
  return key;
}

export async function importEd25519Public(x) {
  if (!KEY_B64URL_RE.test(String(x || ""))) {
    throw new Error("Invalid Ed25519 public key length");
  }
  return crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "Ed25519", x, ext: true },
    { name: "Ed25519" },
    true,
    ["verify"]
  );
}

export async function importEd25519Private(keyOrJwk) {
  if (isCryptoKey(keyOrJwk)) return keyOrJwk;
  return crypto.subtle.importKey(
    "jwk",
    keyOrJwk,
    { name: "Ed25519" },
    false,
    ["sign"]
  );
}

export async function importX25519Public(x) {
  if (!KEY_B64URL_RE.test(String(x || ""))) {
    throw new Error("Invalid X25519 public key length");
  }
  return crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "X25519", x, ext: true },
    { name: "X25519" },
    true,
    []
  );
}

export async function importX25519Private(keyOrJwk) {
  if (isCryptoKey(keyOrJwk)) return keyOrJwk;
  return crypto.subtle.importKey(
    "jwk",
    keyOrJwk,
    { name: "X25519" },
    false,
    ["deriveBits"]
  );
}

/**
 * Sign text with Ed25519 (accepts either a non-extractable CryptoKey or JWK)
 */
export async function signText(text, signPrivKeyOrJwk) {
  const key = await importEd25519Private(signPrivKeyOrJwk);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key, enc.encode(text));
  return toBase64Url(sig);
}

/**
 * Verify an Ed25519 signature over text
 */
export async function verifyText(text, sigB64Url, signPubX) {
  try {
    if (!KEY_B64URL_RE.test(String(signPubX || ""))) return false;
    const key = await importEd25519Public(signPubX);
    const sig = fromBase64Url(sigB64Url);
    if (sig.byteLength !== 64) return false;
    return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, enc.encode(text));
  } catch {
    return false;
  }
}

async function deriveSealedAesKey(sharedBits, ephPubX, recipientEncPubX) {
  const hkdfKey = await crypto.subtle.importKey("raw", sharedBits, "HKDF", false, ["deriveKey"]);
  const info = enc.encode(`tcq-seal-v2:${ephPubX}:${recipientEncPubX}`);
  const salt = new Uint8Array(32);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

function padInnerPayload(innerObj, bucketBytes = 256) {
  const draft = { ...innerObj, _p: "" };
  const baseLen = enc.encode(JSON.stringify(draft)).byteLength;
  const rem = baseLen % bucketBytes;
  const padLen = rem === 0 ? 0 : bucketBytes - rem;
  if (padLen > 0) {
    draft._p = "0".repeat(padLen);
  }
  return JSON.stringify(draft);
}

/**
 * Hardened Sealed Envelope Encryption (v2):
 * - Binds `to` (recipient ID) AND `toEncPub` inside the Ed25519-signed payload to prevent forwarding/replay to third parties.
 * - Never embeds a sender-controlled `isGuest` flag.
 * - Pads inner plaintext to 256-byte buckets.
 */
export async function sealEnvelope({ senderIdentity, recipientId, recipientEncPubX, packet }) {
  const fromId = String(senderIdentity?.id || "");
  const toId = String(recipientId || "");
  if (!classifyPeerId(fromId)) {
    throw new Error(`無效的寄件人編號格式: ${fromId}`);
  }
  if (!classifyPeerId(toId)) {
    throw new Error(`無效的收件人編號格式: ${toId}`);
  }
  if (!KEY_B64URL_RE.test(String(recipientEncPubX || ""))) {
    throw new Error("無效的收件人加密公鑰");
  }

  const signingMaterial = senderIdentity.signPrivKey || senderIdentity.signPrivJwk;
  if (!signingMaterial) {
    throw new Error("缺少本機簽章私鑰");
  }

  const inner = {
    v: 2,
    from: fromId,
    to: toId,
    toEncPub: recipientEncPubX,
    fromSignPub: senderIdentity.signPub,
    fromEncPub: senderIdentity.encPub,
    fromNick: String(senderIdentity.nick || "").trim().slice(0, 24),
    id: packet.id || randomId(10),
    ts: packet.ts || Date.now(),
    kind: packet.kind,
    body: packet.body ?? {}
  };

  const payloadJson = padInnerPayload(inner, 256);
  const sig = await signText(payloadJson, signingMaterial);

  const ephKp = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const ephPubJwk = await crypto.subtle.exportKey("jwk", ephKp.publicKey);
  const recipientPub = await importX25519Public(recipientEncPubX);

  const sharedBits = await crypto.subtle.deriveBits(
    { name: "X25519", public: recipientPub },
    ephKp.privateKey,
    256
  );
  const aesKey = await deriveSealedAesKey(sharedBits, ephPubJwk.x, recipientEncPubX);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plainBytes = enc.encode(JSON.stringify({ p: payloadJson, s: sig }));
  const ctBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, plainBytes);

  return {
    eph: ephPubJwk.x,
    iv: toBase64Url(iv),
    ct: toBase64Url(ctBuf)
  };
}

/**
 * Open and strictly verify a v2 Sealed Envelope:
 * 1. Decrypts using recipient's X25519 private key (`encPrivKey` or `encPrivJwk`).
 * 2. Classifies `inner.from` strictly by format ("citizen" vs "guest").
 * 3. Verifies `inner.to === recipientIdentity.id` and `inner.toEncPub === recipientIdentity.encPub`.
 * 4. For guests, verifies `inner.from === deriveGuestIdFromSignPub(inner.fromSignPub)`.
 * 5. MANDATORY sender public key verification via `expectedSignPubX` or async `resolveExpectedSignPub(inner)`.
 * 6. Enforces timestamp freshness window (`maxSkewMs`, default ±10 minutes).
 */
export async function openEnvelope({
  seal,
  recipientIdentity,
  expectedSignPubX = null,
  resolveExpectedSignPub = null,
  maxSkewMs = 10 * 60 * 1000,
  referenceNow = Date.now(),
  skipTimeCheck = false
}) {
  if (!seal || !KEY_B64URL_RE.test(String(seal.eph || ""))) {
    throw new Error("無效的封包臨時公鑰");
  }
  const primaryEncMaterial = recipientIdentity?.encPrivKey || recipientIdentity?.encPrivJwk;
  if (!primaryEncMaterial || !recipientIdentity?.id || !recipientIdentity?.encPub) {
    throw new Error("收件人本機身分金鑰不完整");
  }

  const iv = fromBase64Url(seal.iv);
  if (iv.byteLength !== 12) throw new Error("無效的 IV 長度");
  const ct = fromBase64Url(seal.ct);
  const ephPub = await importX25519Public(seal.eph);

  // Build candidate X25519 decryption keys: current active key first, followed by <=30-day retired keys (prevEncKeys)
  const candidates = [
    {
      encPub: String(recipientIdentity.encPub),
      encMaterial: primaryEncMaterial,
      retired: false
    },
    ...pruneRetiredEncKeys(recipientIdentity.prevEncKeys, referenceNow).map((item) => ({
      encPub: String(item.encPub),
      encMaterial: item.encPrivKey || item.encPrivJwk,
      retired: true
    }))
  ];

  let plainBuf = null;
  let matchedEncPub = null;
  let usedRetiredEncPub = false;
  let lastDecryptErr = null;

  for (const cand of candidates) {
    try {
      const priv = await importX25519Private(cand.encMaterial);
      const sharedBits = await crypto.subtle.deriveBits(
        { name: "X25519", public: ephPub },
        priv,
        256
      );
      const aesKey = await deriveSealedAesKey(sharedBits, seal.eph, cand.encPub);
      plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ct);
      matchedEncPub = cand.encPub;
      usedRetiredEncPub = cand.retired;
      break;
    } catch (err) {
      lastDecryptErr = err;
    }
  }

  if (!plainBuf || !matchedEncPub) {
    throw lastDecryptErr || new Error("無法解密密封封包");
  }

  const { p: payloadJson, s: sig } = JSON.parse(dec.decode(plainBuf));
  const inner = JSON.parse(payloadJson);

  if (inner.v !== 2) {
    throw new Error("不支援的封包協定版本");
  }

  const senderType = classifyPeerId(inner.from);
  if (!senderType) {
    throw new Error("無效的寄件人編號格式");
  }

  if (String(inner.to || "") !== String(recipientIdentity.id) || String(inner.toEncPub || "") !== matchedEncPub) {
    throw new Error("封包收件人綁定不符（已攔截轉發頂替攻擊）");
  }

  if (!KEY_B64URL_RE.test(String(inner.fromSignPub || "")) || !KEY_B64URL_RE.test(String(inner.fromEncPub || ""))) {
    throw new Error("寄件人公鑰格式無效");
  }

  if (senderType === "guest") {
    const expectedGuestId = await deriveGuestIdFromSignPub(inner.fromSignPub);
    if (inner.from !== expectedGuestId) {
      throw new Error("訪客編號與公鑰雜湊不符（已攔截偽造訪客）");
    }
  }

  const authoritativeSignPub =
    expectedSignPubX || (typeof resolveExpectedSignPub === "function" ? await resolveExpectedSignPub(inner, senderType) : null);

  if (!authoritativeSignPub || !KEY_B64URL_RE.test(String(authoritativeSignPub))) {
    throw new Error("缺少寄件人權威簽章公鑰，拒絕解封未驗證來源");
  }

  if (inner.fromSignPub !== authoritativeSignPub) {
    throw new Error("寄件人簽章公鑰與目錄／綁定紀錄不符");
  }

  if (!(await verifyText(payloadJson, sig, authoritativeSignPub))) {
    throw new Error("封包內層 Ed25519 簽章驗證失敗");
  }

  if (!skipTimeCheck) {
    const ts = Number(inner.ts);
    if (!Number.isFinite(ts) || Math.abs(referenceNow - ts) > maxSkewMs) {
      throw new Error("封包時間戳超出允許範圍（已攔截過期重放封包）");
    }
  }

  delete inner._p;
  inner.senderType = senderType;
  inner.isGuest = senderType === "guest";
  inner.fromNick = String(inner.fromNick || "").trim().slice(0, 24);
  inner.usedRetiredEncPub = usedRetiredEncPub;
  return inner;
}

const COMMON_PASSWORD_WORDS =
  /^(a+|qaz|qazwsx|wsx|pass|password|passwd|passw|admin|administrator|root|test|testing|user|guest|login|welcome|letmein|iloveyou|love|hello|taiwan|taipei|tcq|monkey|dragon|master|shadow|superman|batman|football|baseball|soccer|princess|sunshine|secret|freedom|whatever|trustno|iphone|apple|google|samsung|android|computer|internet|michael|jordan|charlie|daniel|jessica|ashley|killer|ninja|pokemon|starwars|changeme|default|backup|mypassword|qwertyuiop|asdfghjkl|zxcvbnm)+$/;
const KEYBOARD_RUNS = ["qwertyuiop", "asdfghjkl", "zxcvbnm", "abcdefghijklmnopqrstuvwxyz", "qazwsxedcrfvtgbyhnujmikolp"];

/** 把數字和符號拿掉後，剩下的英文字是不是常見字、常見字重複，或鍵盤上連著的一排 */
function isCommonPassword(pwd) {
  const core = pwd.toLowerCase().replace(/^[^a-z]+|[^a-z]+$/g, "");
  const leet = core.replace(/0/g, "o").replace(/3/g, "e").replace(/4|@/g, "a").replace(/\$|5/g, "s").replace(/1|!/g, "i");
  for (const letters of new Set([core.replace(/[^a-z]/g, ""), leet.replace(/[^a-z]/g, "")])) {
    if (!letters) continue;
    if (COMMON_PASSWORD_WORDS.test(letters)) return true;
    if (letters.length >= 3 && KEYBOARD_RUNS.some((run) => run.includes(letters) || [...run].reverse().join("").includes(letters))) return true;
  }
  return false;
}

/**
 * 備份檔可以離線一直猜，所以擋掉太短、只有數字和太常見的密碼。
 * 回傳錯誤說明；空字串代表可以用。
 */
export function checkBackupPassword(passphrase) {
  const pwd = String(passphrase || "");
  if (pwd.length < 8) return "密碼至少要 8 個字，要有英文和數字。";
  if (new Set(pwd).size < 4) return "這組密碼太好猜了，請換一組。";
  const common = isCommonPassword(pwd) ? "這組密碼太常見，很容易被猜到，請換一組。" : "";
  if (pwd.length >= 12 && /\D/.test(pwd)) return common;
  if (!/[A-Za-z]/.test(pwd) || !/\d/.test(pwd)) return "密碼要同時有英文和數字。";
  return common;
}

/**
 * Encrypt local Rescue Vault (.tcqkey) with a user-chosen passphrase (see checkBackupPassword)
 * Uses 600,000 PBKDF2-HMAC-SHA256 iterations + AES-256-GCM.
 * Strips plaintext UIN from outer wrapper to prevent file-level identity correlation.
 */
export async function encryptRescueVault(vaultObject, passphrase) {
  const pwd = String(passphrase || "");
  const weak = checkBackupPassword(pwd);
  if (weak) throw new Error(weak);
  const iterations = 600000;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(pwd), "PBKDF2", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"]
  );
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    enc.encode(JSON.stringify(vaultObject))
  );
  return {
    format: "tcq-rescue-vault-v2",
    kdf: "PBKDF2-HMAC-SHA256",
    iterations,
    salt: toBase64Url(salt),
    iv: toBase64Url(iv),
    ct: toBase64Url(ct)
  };
}

export async function decryptRescueVault(encryptedVault, passphrase) {
  if (
    !encryptedVault ||
    (encryptedVault.format !== "tcq-rescue-vault-v2" && encryptedVault.format !== "tcq-rescue-vault-v1")
  ) {
    throw new Error("救援檔格式不正確");
  }
  const iterations = Number(encryptedVault.iterations) || 210000;
  if (iterations < 100000 || iterations > 2000000) {
    throw new Error("救援檔 KDF 參數異常");
  }
  const salt = fromBase64Url(encryptedVault.salt);
  const iv = fromBase64Url(encryptedVault.iv);
  const ct = fromBase64Url(encryptedVault.ct);
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(String(passphrase || "")), "PBKDF2", false, ["deriveKey"]);
  const aesKey = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );
  try {
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, aesKey, ct);
    return JSON.parse(dec.decode(plain));
  } catch {
    throw new Error("救援密碼錯誤或檔案已損毀");
  }
}

function hasLeadingZeroBits(bytes, bits) {
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = 0xff << (8 - remBits);
    if ((bytes[fullBytes] & mask) !== 0) return false;
  }
  return true;
}

/**
 * Solve a SHA-256 Proof-of-Work challenge (`SHA256("tcq-pow:" + challenge + ":" + nonce)` has `difficultyBits` leading zero bits).
 */
export async function solvePow(challenge, difficultyBits = 17) {
  let counter = 0;
  while (true) {
    const nonce = counter.toString(36);
    const digest = await crypto.subtle.digest("SHA-256", enc.encode(`tcq-pow:${challenge}:${nonce}`));
    if (hasLeadingZeroBits(new Uint8Array(digest), difficultyBits)) {
      return nonce;
    }
    counter += 1;
  }
}

export async function verifyPow(challenge, nonce, difficultyBits = 17) {
  if (!challenge || typeof nonce !== "string" || nonce.length > 32) return false;
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(`tcq-pow:${challenge}:${nonce}`));
  return hasLeadingZeroBits(new Uint8Array(digest), difficultyBits);
}

/**
 * Cryptographically verify an end-to-end signed key rotation chain (`POST /api/rotate-keys`)
 * from a locally pinned (`pinnedSignPub`, `pinnedEncPub`) pair to a directory (`targetSignPub`, `targetEncPub`) pair.
 * Strictly binds BOTH signing and encryption public keys so a rogue server can NEVER silently swap `encPub` (MITM)
 * while keeping `signPub` unchanged!
 */
export async function verifyRotationChain(
  uin,
  pinnedSignPub,
  pinnedEncPub,
  targetSignPub,
  targetEncPub,
  rotationChain
) {
  const cleanUin = String(uin || "").trim();
  if (
    !cleanUin ||
    !KEY_B64URL_RE.test(String(pinnedSignPub || "")) ||
    !KEY_B64URL_RE.test(String(pinnedEncPub || ""))
  ) {
    return false;
  }
  if (!(await validatePublicKeyPair(targetSignPub, targetEncPub))) return false;
  if (pinnedSignPub === targetSignPub) {
    // When signing key is unchanged, encryption key MUST also be identical!
    return pinnedEncPub === targetEncPub;
  }
  if (!Array.isArray(rotationChain) || rotationChain.length === 0) return false;

  let curSign = pinnedSignPub;
  let curEnc = pinnedEncPub;
  const visited = new Set([curSign]);

  for (let step = 0; step < Math.min(rotationChain.length, 6); step++) {
    const link = rotationChain.find((item) => item && item.oldSignPub === curSign && !visited.has(item.newSignPub));
    if (!link) break;
    const newSign = String(link.newSignPub || "");
    const newEnc = String(link.newEncPub || "");
    const ts = Number(link.ts || 0);
    if (!Number.isFinite(ts) || ts <= 0) return false;
    if (!(await validatePublicKeyPair(newSign, newEnc))) return false;

    const msgText = `rotate-keys:${cleanUin}:${newSign}:${newEnc}:${ts}`;
    const okOld = await verifyText(msgText, String(link.oldSig || ""), curSign);
    if (!okOld) return false;
    const okNew = await verifyText(msgText, String(link.newSig || ""), newSign);
    if (!okNew) return false;

    visited.add(newSign);
    curSign = newSign;
    curEnc = newEnc;
    if (curSign === targetSignPub && curEnc === targetEncPub) {
      return true;
    }
  }
  return false;
}
