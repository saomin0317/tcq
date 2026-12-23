/**
 * TCQ — 掃碼加裝置（Device Link）加密原語
 *
 * 信任模型：
 * - QR code 只放原裝置的一次性 X25519 公鑰，寫在網址 # 之後，瀏覽器不會送給伺服器；伺服器只認得它的雜湊（房號）。
 * - 新裝置產生自己的一次性金鑰與 6 位數字，把「數字的 HMAC」交給原裝置；HMAC 金鑰來自兩邊的 ECDH。
 * - 使用者把新裝置畫面上的 6 位數字輸入原裝置，相符才傳資料。偷拍 QR 或竄改連線的人猜不到這組數字。
 */

import { toBase64Url, fromBase64Url, importX25519Public } from "./crypto.mjs";

const enc = new TextEncoder();
const dec = new TextDecoder();
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;

export const LINK_TTL_MS = 3 * 60 * 1000;
export const LINK_CHUNK_BYTES = 240 * 1024;
export const LINK_MAX_BYTES = 48 * 1024 * 1024;

export function isLinkPublicKey(v) {
  return typeof v === "string" && KEY_RE.test(v);
}

/** 從網址或貼上的文字取出原裝置公鑰；格式不符回傳 null */
export function parseLinkText(text) {
  const m = String(text || "").trim().match(/(?:\/link\/?(?:\?[^#]*)?#|^#?)([A-Za-z0-9_-]{43})$/);
  return m ? m[1] : null;
}

export async function generateLinkKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
  const raw = await crypto.subtle.exportKey("raw", kp.publicKey);
  return { pub: toBase64Url(new Uint8Array(raw)), privateKey: kp.privateKey };
}

export async function linkRoomId(hostPub) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(`tcq-link-room-v1:${hostPub}`));
  return toBase64Url(new Uint8Array(digest));
}

export async function deriveLinkKeys({ privateKey, peerPub, hostPub, joinPub }) {
  if (!isLinkPublicKey(peerPub)) throw new Error("配對公鑰格式無效");
  const shared = await crypto.subtle.deriveBits(
    { name: "X25519", public: await importX25519Public(peerPub) },
    privateKey,
    256
  );
  const base = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const hkdf = (purpose) => ({
    name: "HKDF",
    hash: "SHA-256",
    salt: enc.encode("tcq-link-v1"),
    info: enc.encode(`${purpose}:${hostPub}:${joinPub}`)
  });
  return {
    macKey: await crypto.subtle.deriveKey(hkdf("mac"), base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]),
    aesKey: await crypto.subtle.deriveKey(hkdf("aes"), base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"])
  };
}

export function randomLinkCode() {
  const limit = 4294000000; // 1,000,000 的整數倍，避免取餘數偏差
  const buf = new Uint32Array(1);
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= limit);
  return String(buf[0] % 1000000).padStart(6, "0");
}

export async function linkMac(macKey, text) {
  return toBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", macKey, enc.encode(text))));
}

export async function verifyLinkMac(macKey, text, mac) {
  if (!isLinkPublicKey(mac)) return false; // HMAC-SHA256 同為 32 bytes = 43 字元
  return crypto.subtle.verify("HMAC", macKey, fromBase64Url(mac), enc.encode(text));
}

const aad = (seq, total) => enc.encode(`tcq-link-data:${seq}/${total}`);

/** 將物件切塊加密；seq/total 納入驗證，順序或數量被動過就解不開 */
export async function* encryptLinkPayload(aesKey, obj) {
  const bytes = enc.encode(JSON.stringify(obj));
  if (bytes.length > LINK_MAX_BYTES) throw new Error("對話資料過大，無法一次傳完");
  const total = Math.max(1, Math.ceil(bytes.length / LINK_CHUNK_BYTES));
  for (let seq = 0; seq < total; seq++) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad(seq, total) },
      aesKey,
      bytes.subarray(seq * LINK_CHUNK_BYTES, (seq + 1) * LINK_CHUNK_BYTES)
    );
    yield { t: "data", seq, total, iv: toBase64Url(iv), ct: toBase64Url(new Uint8Array(ct)) };
  }
}

export async function decryptLinkChunk(aesKey, frame) {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64Url(frame.iv), additionalData: aad(frame.seq, frame.total) },
    aesKey,
    fromBase64Url(frame.ct)
  );
  return new Uint8Array(plain);
}

export function joinLinkChunks(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return JSON.parse(dec.decode(out));
}
