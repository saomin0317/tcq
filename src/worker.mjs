import { DurableObject } from "cloudflare:workers";
import {
  signText,
  verifyText,
  randomId,
  validatePublicKeyPair,
  deriveGuestIdFromSignPub,
  verifyPow,
  classifyPeerId,
  toBase64Url
} from "../public/crypto.mjs";
import {
  BuiltinConciergeBot,
  BUILTIN_BOT_UIN,
  CONCIERGE_TWIN,
  createHouseBots
} from "./builtin-bot.mjs";
import { PERSONAS, SIDE_PERSONAS } from "./personas.mjs";
import { ChannelDesk } from "./channels.mjs";
import {
  ensureVapidKeys,
  validatePushEndpointUrl,
  sendEmptyWakePush,
  MAX_PUSH_SUBS_PER_UIN,
  PUSH_WAKE_COOLDOWN_MS
} from "./webpush.mjs";
import {
  isValidEmailAddress,
  validateEncryptedRescueVault,
  sha256B64Url,
  isServerEmailDeliveryConfigured,
  dispatchEncryptedVaultEmail
} from "./email-vault.mjs";

const enc = new TextEncoder();

const VALID_STATUSES = new Set(["online", "away", "dnd", "chat", "invisible"]);
const ADMIN_UIN = "404";
const ADMIN_UINS = new Set([ADMIN_UIN]);
// 官方保留門牌：#100 官方客服、#101 薩摩創意、#404 管理者、#680 客服分身（宣傳片示範號）、官方 AI 角色。只能憑綁定該號的保留邀請碼領取，且不參與閒置回收。
const OFFICIAL_UINS = new Set(["100", "101", CONCIERGE_TWIN.uin, ADMIN_UIN, ...[...PERSONAS, ...SIDE_PERSONAS].map((p) => p.uin)]);

const RESERVED_MIN_UIN = 0;
const RESERVED_MAX_UIN = 99;
const MIN_THREE_DIGIT_UIN = 100;
const MAX_THREE_DIGIT_UIN = 999;

const MAX_MAILBOX_PER_UIN = 50;
const MAX_MAILBOX_PER_SENDER_IN_BOX = 10;
const MAX_OFFLINE_PER_SENDER_PER_HOUR = 10;
const MAILBOX_TTL_MS = 24 * 60 * 60 * 1000;

// 小群組：收件人簽給特定寄件人的通行證（groupPass），離線時可多寄一些純文字訊息。
// 額度與一對一分開算，群組再熱鬧也不會擠掉一對一的離線信。伺服器不知道是哪個群組。
const GROUP_TAG = "g:";
const MAX_GROUP_PER_SENDER = 100; // 每小時與信箱內相同，隱身與真離線的回應才會一致
const MAX_GROUP_MAILBOX_PER_UIN = 500;
const MAX_GROUP_SEAL_CHARS = 32000;
const MAX_GROUP_MAILBOX_CHARS = 4 * 1024 * 1024;
const MAX_MAILBOX_CHARS_PER_SENDER = 4 * 1024 * 1024; // 一對一：同一個人留給你的總大小（約 5 張照片）
const MAX_MAILBOX_CHARS_PER_UIN = 8 * 1024 * 1024; // 一對一：所有人留給你的總大小
const GROUP_PASS_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000 + 10 * 60 * 1000;
const INACTIVE_RECLAIM_MS = 90 * 24 * 60 * 60 * 1000; // 90 days idle reclaim threshold
const INVITE_MATURITY_MS = 7 * 24 * 60 * 60 * 1000;   // 7 days maturity before claiming 3 invites
const INVITE_ACTIVITY_SPAN_MS = 24 * 60 * 60 * 1000;  // Must have reconnected >=24h after creation
const GLOBAL_OPEN_REG_HOURLY_CAP = 150;
const GLOBAL_INVITE_REG_HOURLY_CAP = 150;
const MAX_GUEST_SESSIONS_PER_IP_PUBLIC_10M = 80;
const MAX_GUEST_SESSIONS_PER_IP_PRIVATE_10M = 15;
const MAX_GUEST_SESSIONS_PER_CITIZEN_1M = 60;

const MAX_SEAL_CHARS = 960000;
const MAX_API_BODY_BYTES = 1024 * 1024; // /api/* 最大的是 Email 備份附件（240KB），1MB 以上一律不收

// 多裝置同步：同一門牌的每台瀏覽器有自己的隨機代號，對「當下不在線的那台」暫存加密副本（與離線信箱同為 24 小時）
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{16}$/;
const DEVICE_STALE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_DEVICES_PER_UIN = 5;
const MAX_COPIES_PER_DEVICE = 200;
const MAX_COPIES_PER_SENDER = 60;
const MAX_COPY_CHARS_PER_DEVICE = 8 * 1024 * 1024;

// 掃碼加裝置：中繼只轉送密文，不落地
const LINK_ROOM_RE = /^[A-Za-z0-9_-]{43}$/;
const LINK_JOIN_TTL_MS = 3 * 60 * 1000;
const LINK_SESSION_TTL_MS = 15 * 60 * 1000;
const MAX_LINK_FRAME_CHARS = 400000;
const POW_DIFFICULTY_BITS = 18;
const POW_TTL_MS = 5 * 60 * 1000;
const UNAUTHED_WS_TIMEOUT_MS = 10 * 1000;
const IDLE_ALARM_MS = 60 * 1000;

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(self), geolocation=()",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "connect-src 'self' wss://tcq.tw https://challenges.cloudflare.com https://www.googleapis.com https://www.google-analytics.com",
    "form-action 'self'",
    "frame-src https://challenges.cloudflare.com",
    "font-src 'self' data:",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'"
  ].join("; ")
};

// 允許被指定網站嵌入的客服小視窗：/embed/<門牌>。其他頁面一律禁止嵌入
const EMBED_HOSTS = {
  "101": ["https://satsumacreative.tw"]
};

function withEmbedHeaders(response, ancestors) {
  const res = withSecurityHeaders(response);
  res.headers.delete("X-Frame-Options");
  res.headers.set(
    "Content-Security-Policy",
    SECURITY_HEADERS["Content-Security-Policy"].replace("frame-ancestors 'none'", `frame-ancestors ${ancestors.join(" ")}`)
  );
  return res;
}

/** 號碼頁是個人的門牌，不存在的路徑只是首頁分身；都不給搜尋引擎收錄 */
function notIndexed(html) {
  return withSecurityHeaders(
    new Response(html.replace(/\s*<link rel="canonical"[^>]*>/, ""), {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex" }
    })
  );
}

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

function jsonResp(data, status = 200) {
  return withSecurityHeaders(
    new Response(JSON.stringify(data), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      }
    })
  );
}

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isValidThreeDigitUin(uinStr) {
  if (!/^[1-9]\d{2}$/.test(String(uinStr || ""))) return false;
  const n = Number(uinStr);
  return Number.isInteger(n) && n >= MIN_THREE_DIGIT_UIN && n <= MAX_THREE_DIGIT_UIN;
}

function isReservedLowUin(uinStr) {
  if (!/^(0|[1-9]\d?)$/.test(String(uinStr || ""))) return false;
  const n = Number(uinStr);
  return Number.isInteger(n) && n >= RESERVED_MIN_UIN && n <= RESERVED_MAX_UIN;
}

function generateInviteCode(prefix = "TCQ") {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let p1 = "";
  let p2 = "";
  for (let i = 0; i < 4; i++) p1 += alphabet[bytes[i] % alphabet.length];
  for (let i = 4; i < 8; i++) p2 += alphabet[bytes[i] % alphabet.length];
  return `${prefix}-${p1}-${p2}`;
}

function sanitizeProfile(raw) {
  if (!raw || typeof raw !== "object") return null;
  const nick = String(raw.nick || "").trim().slice(0, 32);
  if (!nick) return null;
  const bio = String(raw.bio || "").trim().slice(0, 140);
  const tags = Array.isArray(raw.tags)
    ? raw.tags.map((t) => String(t || "").trim().slice(0, 16)).filter(Boolean).slice(0, 5)
    : [];
  return { nick, bio, tags };
}

function parseWatchCsv(csv) {
  if (!csv || typeof csv !== "string") return [];
  return csv.split(",").filter(Boolean);
}

function packWatchCsv(arr) {
  if (!Array.isArray(arr)) return "";
  const clean = [];
  const seen = new Set();
  for (const item of arr) {
    const s = String(item || "").trim();
    if (/^(0|[1-9]\d{0,8})$/.test(s) && !seen.has(s)) {
      seen.add(s);
      clean.push(s);
      if (clean.length >= 120) break;
    }
  }
  return clean.join(",");
}

function getRawClientIp(request) {
  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp && cfIp !== "127.0.0.1" && cfIp !== "::1") {
    return cfIp;
  }
  if (request.headers.get("x-test-enforce-ratelimit") === "1") {
    const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (xff) return xff;
  }
  return cfIp || "local";
}

/**
 * Normalize IPv4 to exact address and IPv6 to canonical /64 prefix (first 4 hextets)
 * so rotating addresses inside a home/datacenter /64 subnet cannot bypass rate limits!
 */
function normalizeIpSubnetBucket(rawIp) {
  const ip = String(rawIp || "local").trim().toLowerCase();
  if (!ip || ip === "local" || ip === "127.0.0.1" || ip === "::1") {
    return "local";
  }
  // IPv4-mapped IPv6 (e.g. ::ffff:1.2.3.4)
  if (ip.startsWith("::ffff:") && ip.includes(".")) {
    return ip.slice(7);
  }
  if (!ip.includes(":")) {
    return ip; // standard IPv4
  }
  // Expand IPv6 `::` shorthand into full 8 hextets, then take first 4 hextets (/64)
  const zoneStripped = ip.split("%")[0];
  const halves = zoneStripped.split("::");
  let left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  let right = halves.length > 1 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  // Handle embedded IPv4 in last group if any
  if (right.length > 0 && right[right.length - 1].includes(".")) {
    right = [...right.slice(0, -1), "0", "0"];
  } else if (left.length > 0 && left[left.length - 1].includes(".")) {
    left = [...left.slice(0, -1), "0", "0"];
  }
  const missing = Math.max(0, 8 - (left.length + right.length));
  const full = [...left, ...Array(missing).fill("0"), ...right]
    .slice(0, 8)
    .map((h) => h.padStart(4, "0"));
  return `v6:${full.slice(0, 4).join(":")}/64`;
}

async function sha256Tag(input) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return toBase64Url(new Uint8Array(digest).slice(0, 16));
}

export class TcqHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.wsRateBuckets = new WeakMap();
    this.guestRateBuckets = new Map();
    this.builtinBot = new BuiltinConciergeBot(this);
    // 官方雲端 AI：#100 客服與AI 角色
    this.houseBots = new Map([[BUILTIN_BOT_UIN, this.builtinBot], ...createHouseBots(this)]);
    this.channels = new ChannelDesk(this);
    this.vapidKeys = null;

    if (typeof WebSocketRequestResponsePair === "function") {
      try {
        this.ctx.setWebSocketAutoResponse(
          new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}')
        );
      } catch {
        // Ignore
      }
    }

    this.ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
      this.channels.initSchema();
      for (const bot of this.houseBots.values()) await bot.ensureInitialized();
      this.vapidKeys = await ensureVapidKeys(this.sql, this.env);
    });
  }

  initSchema() {
    // Purge legacy v0.3.0 ephemeral tables if they still have the old plaintext `ip` column
    for (const tbl of ["pow_challenges", "ip_reg_log"]) {
      try {
        const cols = this.sql.exec(`PRAGMA table_info(${tbl})`).toArray();
        if (cols.some((c) => c.name === "ip")) {
          this.sql.exec(`DROP TABLE IF EXISTS ${tbl}`);
        }
      } catch {
        // Ignore if table doesn't exist yet
      }
    }

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        uin TEXT PRIMARY KEY,
        sign_pub TEXT NOT NULL,
        enc_pub TEXT NOT NULL,
        is_bot INTEGER NOT NULL DEFAULT 0,
        public_profile TEXT,
        rotation_chain TEXT,
        invites_claimed INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS invites (
        code TEXT PRIMARY KEY,
        reserved_uin TEXT,
        max_uses INTEGER NOT NULL DEFAULT 1,
        used_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sealed_mailbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        to_uin TEXT NOT NULL,
        pair_tag TEXT NOT NULL DEFAULT '',
        seal_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mailbox_to ON sealed_mailbox(to_uin);
      CREATE TABLE IF NOT EXISTS mailbox_hourly_quota (
        pair_tag TEXT NOT NULL,
        hour_bucket INTEGER NOT NULL,
        cnt INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (pair_tag, hour_bucket)
      );
      -- 對方不公開在線時，每寄一則就佔一格，留滿 24 小時；真離線和隱身用同一份帳
      CREATE TABLE IF NOT EXISTS mailbox_slots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        to_uin TEXT NOT NULL,
        pair_tag TEXT NOT NULL,
        chars INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        answered INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_slots_to ON mailbox_slots(to_uin, pair_tag);
      CREATE TABLE IF NOT EXISTS used_http_sigs (
        sig_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pow_challenges (
        challenge TEXT PRIMARY KEY,
        ip_hash TEXT NOT NULL,
        difficulty INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ip_reg_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip_hash TEXT NOT NULL,
        used_invite INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS guest_conn_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip_hash TEXT NOT NULL,
        target_uin TEXT NOT NULL,
        guest_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_guest_conn_target ON guest_conn_log(target_uin, created_at);
      CREATE TABLE IF NOT EXISTS ai_ip_log (
        ip_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ai_ip ON ai_ip_log(ip_hash, created_at);
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uin TEXT NOT NULL,
        endpoint_hash TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        allow_guest_wake INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_pushed_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(uin, endpoint_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_push_uin ON push_subscriptions(uin);
      CREATE TABLE IF NOT EXISTS email_rate_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uin TEXT NOT NULL,
        ip_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_email_rate_uin ON email_rate_log(uin, created_at);
    `);

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        uin TEXT NOT NULL,
        device TEXT NOT NULL,
        last_seen INTEGER NOT NULL,
        PRIMARY KEY (uin, device)
      );
    `);

    // Safe column migrations BEFORE secondary indexes on migrated columns
    for (const stmt of [
      `ALTER TABLE accounts ADD COLUMN last_seen INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE accounts ADD COLUMN rotation_chain TEXT`,
      `ALTER TABLE accounts ADD COLUMN invites_claimed INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE sealed_mailbox ADD COLUMN pair_tag TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE sealed_mailbox ADD COLUMN device TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE sealed_mailbox ADD COLUMN is_copy INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE pow_challenges ADD COLUMN ip_hash TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE ip_reg_log ADD COLUMN ip_hash TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE ip_reg_log ADD COLUMN used_invite INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE push_subscriptions ADD COLUMN allow_guest_wake INTEGER NOT NULL DEFAULT 0`
    ]) {
      try {
        this.sql.exec(stmt);
      } catch {
        // Column already exists
      }
    }

    this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_ip_reg_hash ON ip_reg_log(ip_hash, created_at)`);

    let saltRow = this.sql.exec(`SELECT v FROM meta WHERE k = 'privacy_hash_salt'`).toArray()[0];
    if (!saltRow) {
      const salt = randomId(24);
      this.sql.exec(`INSERT INTO meta (k, v) VALUES ('privacy_hash_salt', ?)`, salt);
      saltRow = { v: salt };
    }
    this.privacySalt = saltRow.v;

    const mig = this.sql.exec(`SELECT v FROM meta WHERE k = 'v3_uin_migrated'`).toArray()[0];
    if (!mig) {
      const pairs = [
        ["80001", "100"],
        ["10001", "101"],
        ["10002", "102"]
      ];
      for (const [oldUin, newUin] of pairs) {
        const hasOld = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, oldUin).toArray()[0];
        const hasNew = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, newUin).toArray()[0];
        if (hasOld && !hasNew) {
          this.sql.exec(`UPDATE accounts SET uin = ? WHERE uin = ?`, newUin, oldUin);
          this.sql.exec(`UPDATE sealed_mailbox SET to_uin = ? WHERE to_uin = ?`, newUin, oldUin);
        }
      }
      this.sql.exec(`INSERT INTO meta (k, v) VALUES ('v3_uin_migrated', '1')`);
    }

    this.purgeExpiredRecords(Date.now());
  }

  purgeExpiredRecords(now = Date.now()) {
    const curHour = Math.floor(now / (60 * 60 * 1000));
    this.sql.exec(`DELETE FROM sealed_mailbox WHERE created_at < ?`, now - MAILBOX_TTL_MS);
    this.sql.exec(`DELETE FROM mailbox_slots WHERE created_at < ?`, now - MAILBOX_TTL_MS);
    this.sql.exec(`DELETE FROM mailbox_hourly_quota WHERE hour_bucket < ?`, curHour - 1);
    this.sql.exec(`DELETE FROM pow_challenges WHERE expires_at < ?`, now);
    this.sql.exec(`DELETE FROM ip_reg_log WHERE created_at < ?`, now - 24 * 60 * 60 * 1000);
    this.sql.exec(`DELETE FROM guest_conn_log WHERE created_at < ?`, now - 60 * 60 * 1000);
    this.sql.exec(`DELETE FROM ai_ip_log WHERE created_at < ?`, now - 24 * 60 * 60 * 1000);
    this.sql.exec(`DELETE FROM used_http_sigs WHERE expires_at < ?`, now);
    this.sql.exec(`DELETE FROM email_rate_log WHERE created_at < ?`, now - 24 * 60 * 60 * 1000);
    this.sql.exec(`DELETE FROM devices WHERE last_seen < ?`, now - DEVICE_STALE_MS);
  }

  /**
   * 寄給不公開在線的人之前先問：回傳拒絕原因，可以寄就回傳 null。
   * 真離線和隱身都只看這裡。不能只數信箱裡的信：隱身的人會馬上收走，一比就知道他在線。
   */
  offlineMailRefusal(to, pairTag, chars, now) {
    const cutoff = now - MAILBOX_TTL_MS;
    const isGroup = pairTag.startsWith(GROUP_TAG);
    const perSender = isGroup ? MAX_GROUP_PER_SENDER : MAX_MAILBOX_PER_SENDER_IN_BOX;
    const perHour = isGroup ? MAX_GROUP_PER_SENDER : MAX_OFFLINE_PER_SENDER_PER_HOUR;
    const first = (query, ...args) => this.sql.exec(query, ...args).toArray()[0] || {};
    const larger = (a, b, key) => Math.max(Number(a[key] || 0), Number(b[key] || 0));

    const fromSender = larger(
      first(`SELECT COUNT(*) AS c FROM mailbox_slots WHERE to_uin = ? AND pair_tag = ? AND answered = 0 AND created_at >= ?`, to, pairTag, cutoff),
      first(`SELECT COUNT(*) AS c FROM sealed_mailbox WHERE to_uin = ? AND pair_tag = ? AND is_copy = 0 AND created_at >= ?`, to, pairTag, cutoff),
      "c"
    );
    const thisHour = Number(
      first(`SELECT cnt FROM mailbox_hourly_quota WHERE pair_tag = ? AND hour_bucket = ?`, pairTag, Math.floor(now / (60 * 60 * 1000))).cnt || 0
    );
    if (fromSender >= perSender || thisHour >= perHour) return "quota_exceeded";
    if (!isGroup) {
      const senderChars = larger(
        first(`SELECT SUM(chars) AS c FROM mailbox_slots WHERE to_uin = ? AND pair_tag = ? AND answered = 0 AND created_at >= ?`, to, pairTag, cutoff),
        first(`SELECT SUM(LENGTH(seal_json)) AS c FROM sealed_mailbox WHERE to_uin = ? AND pair_tag = ? AND is_copy = 0 AND created_at >= ?`, to, pairTag, cutoff),
        "c"
      );
      if (senderChars + chars > MAX_MAILBOX_CHARS_PER_SENDER) return "quota_exceeded";
    }

    // 群組與一對一各算各的。群組裡回過話的人大家都知道他在，回過的就不再佔總數
    const sameKind = `(substr(pair_tag, 1, ${GROUP_TAG.length}) = '${GROUP_TAG}') = ${isGroup ? 1 : 0}`;
    const slots = first(
      `SELECT SUM(MIN(n, ${perSender})) AS c, SUM(size) AS chars FROM
         (SELECT COUNT(*) AS n, SUM(chars) AS size FROM mailbox_slots
          WHERE to_uin = ? AND created_at >= ? AND ${sameKind}${isGroup ? " AND answered = 0" : ""} GROUP BY pair_tag)`,
      to,
      cutoff
    );
    const box = first(
      `SELECT COUNT(*) AS c, SUM(LENGTH(seal_json)) AS chars FROM sealed_mailbox
       WHERE to_uin = ? AND is_copy = 0 AND created_at >= ? AND ${sameKind}`,
      to,
      cutoff
    );
    const full = isGroup
      ? larger(slots, box, "c") >= MAX_GROUP_MAILBOX_PER_UIN || larger(slots, box, "chars") + chars > MAX_GROUP_MAILBOX_CHARS
      : larger(slots, box, "c") >= MAX_MAILBOX_PER_UIN || larger(slots, box, "chars") + chars > MAX_MAILBOX_CHARS_PER_UIN;
    return full ? "mailbox_full" : null;
  }

  chargeOfflineMail(to, pairTag, chars, now) {
    this.sql.exec(
      `INSERT INTO mailbox_hourly_quota (pair_tag, hour_bucket, cnt) VALUES (?, ?, 1)
       ON CONFLICT(pair_tag, hour_bucket) DO UPDATE SET cnt = cnt + 1`,
      pairTag,
      Math.floor(now / (60 * 60 * 1000))
    );
    this.sql.exec(`INSERT INTO mailbox_slots (to_uin, pair_tag, chars, created_at) VALUES (?, ?, ?, ?)`, to, pairTag, chars, now);
  }

  /** from 傳了訊息給 to：to 已經知道他在，之前寄給 from 的不再佔 to 的額度（總數照算，免得第三人看出來） */
  async releaseAnsweredSlots(from, to) {
    const tag = await this.hashSenderRecipientPair(to, from);
    this.sql.exec(`UPDATE mailbox_slots SET answered = 1 WHERE to_uin = ? AND pair_tag IN (?, ?) AND answered = 0`, from, tag, `${GROUP_TAG}${tag}`);
  }

  /** 登記這台裝置並回傳此門牌的有效裝置數；新裝置會補上尚未被任何裝置取走的離線信 */
  registerDevice(uin, device, now = Date.now()) {
    const known = this.sql.exec(`SELECT 1 FROM devices WHERE uin = ? AND device = ?`, uin, device).toArray()[0];
    this.sql.exec(
      `INSERT INTO devices (uin, device, last_seen) VALUES (?, ?, ?)
       ON CONFLICT(uin, device) DO UPDATE SET last_seen = excluded.last_seen`,
      uin,
      device,
      now
    );
    this.sql.exec(`DELETE FROM devices WHERE uin = ? AND last_seen < ?`, uin, now - DEVICE_STALE_MS);
    this.sql.exec(
      `DELETE FROM devices WHERE uin = ? AND device NOT IN
         (SELECT device FROM devices WHERE uin = ? ORDER BY last_seen DESC LIMIT ${MAX_DEVICES_PER_UIN})`,
      uin,
      uin
    );
    if (!known) {
      this.sql.exec(
        `INSERT INTO sealed_mailbox (to_uin, pair_tag, seal_json, created_at, device, is_copy)
         SELECT to_uin, pair_tag, seal_json, created_at, ?, 1 FROM sealed_mailbox
         WHERE to_uin = ? AND is_copy = 0 AND device != '' ORDER BY id ASC`,
        device,
        uin
      );
    }
    return this.getDeviceIds(uin).length;
  }

  getDeviceIds(uin) {
    return this.sql
      .exec(`SELECT device FROM devices WHERE uin = ? ORDER BY last_seen DESC`, uin)
      .toArray()
      .map((r) => String(r.device));
  }

  getLiveDeviceIds(uin) {
    const live = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (typeof ws.readyState === "number" && ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment();
      if (att?.authed && att.mode === "citizen" && att.id === uin && att.device) live.add(att.device);
    }
    return live;
  }

  /** 替不在線的裝置暫存加密副本；上限獨立計算，不佔寄件人的離線信箱配額 */
  queueCopiesForAbsentDevices(uin, sealStr, pairTag, { skip = [], perSenderCap = MAX_COPIES_PER_SENDER } = {}) {
    const devices = this.getDeviceIds(uin);
    if (devices.length < 2) return 0;
    const live = this.getLiveDeviceIds(uin);
    const now = Date.now();
    const isGroup = pairTag.startsWith(GROUP_TAG);
    let queued = 0;
    for (const device of devices) {
      if (live.has(device) || skip.includes(device)) continue;
      const usage = this.sql.exec(
        `SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(seal_json)), 0) AS n,
                COALESCE(SUM(CASE WHEN pair_tag = ? THEN 1 ELSE 0 END), 0) AS p
         FROM sealed_mailbox WHERE to_uin = ? AND device = ? AND is_copy = 1 AND (substr(pair_tag, 1, 2) = '${GROUP_TAG}') = ?`,
        pairTag,
        uin,
        device,
        isGroup ? 1 : 0
      ).toArray()[0];
      if (
        Number(usage.c) >= MAX_COPIES_PER_DEVICE ||
        Number(usage.p) >= perSenderCap ||
        Number(usage.n) + sealStr.length > MAX_COPY_CHARS_PER_DEVICE
      ) {
        continue;
      }
      this.sql.exec(
        `INSERT INTO sealed_mailbox (to_uin, pair_tag, seal_json, created_at, device, is_copy) VALUES (?, ?, ?, ?, ?, 1)`,
        uin,
        pairTag,
        sealStr,
        now,
        device
      );
      queued += 1;
    }
    return queued;
  }

  findLinkSocket(mode, room) {
    for (const ws of this.ctx.getWebSockets()) {
      if (typeof ws.readyState === "number" && ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment();
      if (att?.authed && att.mode === mode && att.room === room) return ws;
    }
    return null;
  }

  closeLinkSocket(ws, code, reason) {
    try {
      ws.send(JSON.stringify({ type: "link-closed", reason }));
      ws.close(code, reason);
    } catch {
      // Already closed
    }
  }

  async handleLinkAuth(ws, msg, att) {
    const room = String(msg.room || "");
    const now = Date.now();
    if (!LINK_ROOM_RE.test(room)) {
      this.closeLinkSocket(ws, 4002, "bad_room");
      return;
    }
    if (msg.mode === "link-host") {
      const uin = String(msg.id || "").trim();
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc || !(await verifyText(`ws-auth:link-host:${uin}:${room}:${att.nonce}`, String(msg.sig || ""), acc.sign_pub))) {
        this.closeLinkSocket(ws, 4001, "bad_sig");
        return;
      }
      // 一個門牌同時只能有一組有效的 QR code
      for (const other of this.ctx.getWebSockets()) {
        const o = other.deserializeAttachment();
        if (other !== ws && o?.authed && o.mode === "link-host" && o.linkUin === uin) {
          this.closeLinkSocket(other, 4041, "replaced");
        }
      }
      ws.serializeAttachment({ authed: true, mode: "link-host", linkUin: uin, room, ipHash: att.ipHash || "local", linkAt: now });
      ws.send(JSON.stringify({ type: "link-ready", expiresAt: now + LINK_JOIN_TTL_MS }));
      return;
    }
    const host = this.findLinkSocket("link-host", room);
    if (!host || now - Number(host.deserializeAttachment().linkAt || 0) > LINK_JOIN_TTL_MS) {
      this.closeLinkSocket(ws, 4040, "not_found");
      return;
    }
    if (host.deserializeAttachment().joined) {
      this.closeLinkSocket(ws, 4041, "in_use");
      return;
    }
    host.serializeAttachment({ ...host.deserializeAttachment(), joined: true });
    ws.serializeAttachment({ authed: true, mode: "link-join", room, ipHash: att.ipHash || "local", linkAt: now });
    ws.send(JSON.stringify({ type: "link-ready", expiresAt: now + LINK_SESSION_TTL_MS }));
  }

  handleLinkFrame(ws, msg, att, rawLength) {
    if (msg.type !== "link" || rawLength > MAX_LINK_FRAME_CHARS || Date.now() - Number(att.linkAt || 0) > LINK_SESSION_TTL_MS) {
      this.closeLinkSocket(ws, 4002, "bad_frame");
      return;
    }
    const peer = this.findLinkSocket(att.mode === "link-host" ? "link-join" : "link-host", att.room);
    if (!peer) return;
    try {
      peer.send(JSON.stringify({ type: "link", data: msg.data }));
    } catch {
      // Peer closed
    }
  }

  handleLinkDisconnect(ws) {
    const att = ws.deserializeAttachment();
    if (!att?.authed || (att.mode !== "link-host" && att.mode !== "link-join")) return;
    ws.serializeAttachment({ ...att, authed: false });
    const peer = this.findLinkSocket(att.mode === "link-host" ? "link-join" : "link-host", att.room);
    if (peer) this.closeLinkSocket(peer, 4042, "peer_left");
  }

  async scheduleCleanupAlarm(delayMs = IDLE_ALARM_MS) {
    try {
      const now = Date.now();
      const target = now + delayMs;
      const current = await this.ctx.storage.getAlarm();
      if (!current || current <= now || target < current) {
        await this.ctx.storage.setAlarm(target);
      }
    } catch {
      // Ignore
    }
  }

  /** 只由本 Worker 的 cron 以 RPC 呼叫，外部網址進不來 */
  async runChannels() {
    const posted = await this.channels.run();
    const chatted = await this.channels.banter.run();
    return { posted, chatted };
  }

  sweepExpiredUnauthedSockets(now = Date.now()) {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att || !att.authed) {
        const age = now - Number(att?.connectedAt || 0);
        if (age >= UNAUTHED_WS_TIMEOUT_MS - 50) {
          try {
            ws.close(4008, "auth_timeout");
          } catch {
            // Ignore
          }
        }
      }
    }
  }

  async alarm() {
    const now = Date.now();
    let hasUnauthed = false;
    let earliestNext = Infinity;

    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment();
      if (!att || !att.authed) {
        const age = now - Number(att?.connectedAt || 0);
        if (age >= UNAUTHED_WS_TIMEOUT_MS - 600) {
          try {
            ws.close(4008, "auth_timeout");
          } catch {
            // Ignore
          }
        } else {
          hasUnauthed = true;
          earliestNext = Math.min(earliestNext, UNAUTHED_WS_TIMEOUT_MS - age + 250);
        }
      }
    }

    this.purgeExpiredRecords(now);

    const hasPendingRows =
      Number(this.sql.exec(`SELECT COUNT(*) AS c FROM ip_reg_log`).toArray()[0]?.c || 0) > 0 ||
      Number(this.sql.exec(`SELECT COUNT(*) AS c FROM guest_conn_log`).toArray()[0]?.c || 0) > 0 ||
      Number(this.sql.exec(`SELECT COUNT(*) AS c FROM ai_ip_log`).toArray()[0]?.c || 0) > 0 ||
      Number(this.sql.exec(`SELECT COUNT(*) AS c FROM sealed_mailbox`).toArray()[0]?.c || 0) > 0 ||
      Number(this.sql.exec(`SELECT COUNT(*) AS c FROM pow_challenges`).toArray()[0]?.c || 0) > 0 ||
      Number(this.sql.exec(`SELECT COUNT(*) AS c FROM email_rate_log`).toArray()[0]?.c || 0) > 0;

    if (hasUnauthed) {
      await this.ctx.storage.setAlarm(now + Math.max(500, earliestNext));
    } else if (hasPendingRows) {
      // Keep periodic cleanup alarm running until ephemeral tables are completely empty (no indefinite IP hash retention!)
      await this.ctx.storage.setAlarm(now + 15 * 60 * 1000);
    }
  }

  async hashIpBucket(rawIp) {
    const bucket = normalizeIpSubnetBucket(rawIp);
    if (bucket === "local") return "local";
    return sha256Tag(`ip:${this.privacySalt}:${bucket}`);
  }

  async hashSenderRecipientPair(fromUin, toUin) {
    return sha256Tag(`pair:${this.privacySalt}:${fromUin}->${toUin}`);
  }

  /** 收件人有沒有簽通行證給這位寄件人（綁雙方號碼與期限，不能轉給別人用） */
  async hasValidGroupPass(att, to, msg, sealChars) {
    const pass = msg.groupPass;
    if (att.mode !== "citizen" || msg.ephemeral || !pass || typeof pass !== "object" || typeof pass.sig !== "string") return false;
    if (sealChars > MAX_GROUP_SEAL_CHARS || classifyPeerId(to) !== "citizen") return false;
    const exp = Number(pass.exp || 0);
    const now = Date.now();
    if (!Number.isInteger(exp) || exp <= now || exp > now + GROUP_PASS_MAX_TTL_MS) return false;
    const row = this.sql.exec(`SELECT sign_pub, rotation_chain FROM accounts WHERE uin = ?`, to).toArray()[0];
    if (!row?.sign_pub) return false;
    // 換鑰前簽的還算數：隱身的人換了鑰匙不會馬上重發，不該因此收不到群組訊息
    let retired = [];
    try {
      retired = JSON.parse(row.rotation_chain || "[]").filter((l) => exp <= Number(l?.ts) + GROUP_PASS_MAX_TTL_MS).map((l) => l.oldSignPub);
    } catch {
      // 沒有換鑰紀錄
    }
    for (const signPub of [row.sign_pub, ...retired]) {
      if (await verifyText(`group-relay:${to}:${att.id}:${exp}`, pass.sig, signPub).catch(() => false)) return true;
    }
    return false;
  }

  isRequireInviteEnabled() {
    if (this.env.REQUIRE_INVITE === "1" || this.env.REQUIRE_INVITE === "true") return true;
    const row = this.sql.exec(`SELECT v FROM meta WHERE k = 'require_invite'`).toArray()[0];
    return row?.v === "1";
  }

  /**
   * Hibernation-safe SQLite HTTP signature replay guard!
   * Survives Durable Object hibernation and restarts.
   */
  async consumeHttpSigOnce(sig) {
    const now = Date.now();
    this.sql.exec(`DELETE FROM used_http_sigs WHERE expires_at < ?`, now);
    const sigHash = await sha256Tag(`sig:${sig}`);
    const exists = this.sql.exec(`SELECT 1 FROM used_http_sigs WHERE sig_hash = ?`, sigHash).toArray()[0];
    if (exists) return false;
    this.sql.exec(
      `INSERT INTO used_http_sigs (sig_hash, expires_at) VALUES (?, ?)`,
      sigHash,
      now + 10 * 60 * 1000
    );
    return true;
  }

  checkRegistrationQuotas(ipHash, isLocal, enforceStrict = false, hasInvite = false) {
    const now = Date.now();
    this.sql.exec(`DELETE FROM ip_reg_log WHERE created_at < ?`, now - 24 * 60 * 60 * 1000);

    // 1. Global hourly circuit breakers (both open AND invite registrations capped to stop Sybil sweeps!)
    if (!isLocal || enforceStrict) {
      if (!hasInvite) {
        const globalOpenHour =
          this.sql.exec(
            `SELECT COUNT(*) AS c FROM ip_reg_log WHERE used_invite = 0 AND created_at > ?`,
            now - 60 * 60 * 1000
          ).toArray()[0]?.c || 0;
        if (Number(globalOpenHour) >= GLOBAL_OPEN_REG_HOURLY_CAP) {
          return { ok: false, error: "本小時全站自由領號名額已滿，請稍後再試或使用邀請碼入籍" };
        }
      } else {
        const globalInviteHour =
          this.sql.exec(
            `SELECT COUNT(*) AS c FROM ip_reg_log WHERE used_invite = 1 AND created_at > ?`,
            now - 60 * 60 * 1000
          ).toArray()[0]?.c || 0;
        if (Number(globalInviteHour) >= GLOBAL_INVITE_REG_HOURLY_CAP) {
          return { ok: false, error: "本小時全站邀請碼入籍次數已達安全上限，請下個整點再試" };
        }
      }
    }

    // 2. Per-IPv4 / Per-IPv6-/64-subnet rate limits (relaxed to 6/hr, 15/day when Turnstile human check is active!)
    const hasTurnstile = Boolean(this.env.TURNSTILE_SECRET_KEY);
    const hourlyCap = isLocal && !enforceStrict ? 40 : hasTurnstile ? 6 : 2;
    const dailyCap = isLocal && !enforceStrict ? 80 : hasTurnstile ? 15 : 3;

    const hourCount =
      this.sql.exec(
        `SELECT COUNT(*) AS c FROM ip_reg_log WHERE ip_hash = ? AND created_at > ?`,
        ipHash,
        now - 60 * 60 * 1000
      ).toArray()[0]?.c || 0;
    if (Number(hourCount) >= hourlyCap) {
      return { ok: false, error: "此網路網段短時間內領號次數已達上限，請稍後再試" };
    }

    const dayCount =
      this.sql.exec(
        `SELECT COUNT(*) AS c FROM ip_reg_log WHERE ip_hash = ? AND created_at > ?`,
        ipHash,
        now - 24 * 60 * 60 * 1000
      ).toArray()[0]?.c || 0;
    if (Number(dayCount) >= dailyCap) {
      return { ok: false, error: "此網路網段今日領號次數已達上限（每日最多 3 組）" };
    }
    return { ok: true };
  }

  reclaimStaleAccountsIfLow() {
    const now = Date.now();
    const cutoff = now - INACTIVE_RECLAIM_MS;
    // 空號少於 100 組時，回收閒置超過 90 天的號碼。自稱 Bot 的也照收（is_bot 是自己填的，不能拿來佔號），只有官方號不收
    const count3 =
      this.sql.exec(
        `SELECT COUNT(*) AS c FROM accounts WHERE CAST(uin AS INTEGER) BETWEEN 100 AND 999`
      ).toArray()[0]?.c || 0;
    if (Number(count3) > 800) {
      this.sql.exec(
        `DELETE FROM accounts WHERE CAST(uin AS INTEGER) BETWEEN 100 AND 999 AND uin NOT IN (${[...OFFICIAL_UINS].map(() => "?").join(",")}) AND last_seen > 0 AND last_seen < ?`,
        ...OFFICIAL_UINS,
        cutoff
      );
      this.sql.exec(`DELETE FROM push_subscriptions WHERE uin NOT IN (SELECT uin FROM accounts)`);
      this.sql.exec(`DELETE FROM devices WHERE uin NOT IN (SELECT uin FROM accounts)`);
    }
  }

  async triggerWakePushForUin(toUin, { source = "citizen", allowLocalLoopback = false } = {}) {
    const cleanUin = String(toUin || "").trim();
    if (!cleanUin || !this.vapidKeys) return { sent: 0, skippedCooldown: false };

    const isGuestSource = source === "guest";
    const isTestSource = source === "test";
    const cooldownMs = isTestSource
      ? 15 * 1000
      : isGuestSource
        ? 10 * 60 * 1000
        : PUSH_WAKE_COOLDOWN_MS;

    // 同步原子讀取與預扣冷卻時間戳（在發起任何 await fetch 之前寫入 SQLite，100% 阻絕併發連發與閘道 500 重試風暴！）
    const allSubs = this.sql
      .exec(
        `SELECT id, endpoint, allow_guest_wake, last_pushed_at FROM push_subscriptions WHERE uin = ?`,
        cleanUin
      )
      .toArray();
    const subs = isGuestSource
      ? allSubs.filter((r) => Number(r.allow_guest_wake) === 1)
      : allSubs;
    if (subs.length === 0) return { sent: 0, skippedCooldown: false };

    const now = Date.now();
    const latestPush = allSubs.reduce((m, r) => Math.max(m, Number(r.last_pushed_at || 0)), 0);
    if (latestPush > 0 && now - latestPush < cooldownMs) {
      return { sent: 0, skippedCooldown: true };
    }

    // 立即原子更新該門牌所有訂閱的 last_pushed_at 鎖定冷卻視窗
    this.sql.exec(`UPDATE push_subscriptions SET last_pushed_at = ? WHERE uin = ?`, now, cleanUin);

    let sent = 0;
    const results = [];
    for (const sub of subs) {
      const res = await sendEmptyWakePush(sub.endpoint, this.vapidKeys, { allowLocalLoopback });
      let host = "";
      try {
        host = new URL(sub.endpoint).hostname;
      } catch {
        // Ignore
      }
      results.push({ host, status: res.status, reason: res.reason || res.error || "" });
      if (!res.ok) console.log(`[push] ${source} ${host} -> ${res.status} ${res.reason || res.error || ""}`);
      if (res.gone) {
        this.sql.exec(`DELETE FROM push_subscriptions WHERE id = ?`, sub.id);
      } else if (res.ok) {
        sent += 1;
      }
    }
    return { sent, skippedCooldown: false, results };
  }

  pickRandomAvailableUin() {
    this.reclaimStaleAccountsIfLow();
    const rows = this.sql.exec(`SELECT uin FROM accounts`).toArray();
    const taken = new Set([...OFFICIAL_UINS, ...rows.map((r) => String(r.uin))]);
    const available = [];
    for (let n = MIN_THREE_DIGIT_UIN; n <= MAX_THREE_DIGIT_UIN; n++) {
      const s = String(n);
      if (!taken.has(s)) available.push(s);
    }
    if (available.length === 0) {
      return { uin: null, availableCount: 0 };
    }
    const rand = new Uint32Array(1);
    crypto.getRandomValues(rand);
    const picked = available[rand[0] % available.length];
    return { uin: picked, availableCount: available.length };
  }

  mintInviteCodes(count, reservedUin = null) {
    const now = Date.now();
    const out = [];
    for (let i = 0; i < count; i++) {
      let code = generateInviteCode("TCQ");
      while (this.sql.exec(`SELECT 1 FROM invites WHERE code = ?`, code).toArray()[0]) {
        code = generateInviteCode("TCQ");
      }
      const resUin = i === 0 && reservedUin !== null && reservedUin !== "" ? String(reservedUin) : null;
      this.sql.exec(
        `INSERT INTO invites (code, reserved_uin, max_uses, used_count, created_at) VALUES (?, ?, 1, 0, ?)`,
        code,
        resUin,
        now
      );
      out.push(code);
    }
    return out;
  }

  getLivePresenceMap(excludeWs = null) {
    const byUin = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      if (typeof ws.readyState === "number" && ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment();
      if (!att || !att.authed || att.mode !== "citizen" || !att.id) continue;

      let agg = byUin.get(att.id);
      if (!agg) {
        agg = { hasInvisible: false, chosen: null };
        byUin.set(att.id, agg);
      }
      if (att.status === "invisible") {
        agg.hasInvisible = true;
      }
      if (!agg.chosen || att.status === "chat") {
        agg.chosen = att;
      }
    }

    const map = new Map();
    for (const [uin, agg] of byUin.entries()) {
      const att = agg.chosen;
      if (agg.hasInvisible) {
        map.set(uin, {
          status: "offline",
          statusText: "",
          rawStatus: "invisible",
          plazaVisible: false,
          plazaNick: "",
          plazaTags: []
        });
      } else {
        const st = att.status || "online";
        map.set(uin, {
          status: st,
          statusText: att.statusText || "",
          rawStatus: st,
          plazaVisible: Boolean(att.plazaVisible && st === "chat"),
          plazaNick: att.plazaNick || "",
          plazaTags: Array.isArray(att.plazaTags) ? att.plazaTags : []
        });
      }
    }
    for (const bot of this.houseBots.values()) {
      if (map.has(bot.uin) || !bot.isActiveFallback(excludeWs)) continue;
      map.set(bot.uin, {
        status: "online",
        statusText: bot.spec.statusText,
        rawStatus: "online",
        plazaVisible: false,
        plazaNick: "",
        plazaTags: []
      });
    }
    return map;
  }

  getPublicAccountRecord(uin, presenceMap = null, includePrivatePresence = false) {
    const row = this.sql.exec(
      `SELECT uin, sign_pub, enc_pub, is_bot, public_profile, rotation_chain, created_at FROM accounts WHERE uin = ?`,
      String(uin)
    ).toArray()[0];
    if (!row) return null;
    const prof = row.public_profile ? JSON.parse(row.public_profile) : null;
    let rotationChain = [];
    if (row.rotation_chain) {
      try {
        const parsed = JSON.parse(row.rotation_chain);
        if (Array.isArray(parsed)) rotationChain = parsed;
      } catch {
        rotationChain = [];
      }
    }
    const isPublicNode = Boolean(row.is_bot || prof);

    let status = "offline";
    let statusText = "";
    if (includePrivatePresence || isPublicNode) {
      const pMap = presenceMap || this.getLivePresenceMap();
      const live = pMap.get(row.uin);
      status = live ? live.status : "offline";
      statusText = live ? live.statusText : "";
    }

    return {
      uin: row.uin,
      signPub: row.sign_pub,
      encPub: row.enc_pub,
      isBot: Boolean(row.is_bot),
      publicProfile: prof,
      rotationChain,
      status,
      statusText
    };
  }

  /**
   * Compute a Citizen's effective public presence strictly from WebSocket attachments
   * (zero JS memory dependency — 100% immune to Cloudflare Durable Object Hibernation!).
   */
  computePublicPresenceForUin(uin, { excludeWs = null, includeClosingAtt = null } = {}) {
    let hasInvisible = false;
    let chosen = null;

    const consider = (att) => {
      if (!att || !att.authed || att.mode !== "citizen" || att.id !== uin) return;
      if (att.status === "invisible") {
        hasInvisible = true;
      }
      if (!chosen || att.status === "chat") {
        chosen = att;
      }
    };

    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      if (typeof ws.readyState === "number" && ws.readyState !== 1) continue;
      consider(ws.deserializeAttachment());
    }
    if (includeClosingAtt) {
      consider(includeClosingAtt);
    }

    if (!chosen || hasInvisible) {
      const houseBot = this.houseBots.get(uin);
      if (houseBot && !hasInvisible && houseBot.isActiveFallback(excludeWs)) {
        const statusText = houseBot.spec.statusText;
        return {
          status: "online",
          statusText,
          key: `online::${statusText}`
        };
      }
      return { status: "offline", statusText: "", key: "offline::" };
    }
    const st = chosen.status || "online";
    const txt = chosen.statusText || "";
    return { status: st, statusText: txt, key: `${st}::${txt}` };
  }

  /**
   * Hibernation-safe Presence Diff Broadcast:
   * Compares the Citizen's attachment-derived public state BEFORE vs AFTER a transition
   * (connect, status change, or tab close). Requires zero in-memory Map and zero stale DB state,
   * guaranteeing offline/invisible notifications always fire after hibernation while invisible
   * sessions emit zero side-channel events.
   */
  broadcastPresenceDiff(uin, prevPublic, nextPublic, excludeWs = null) {
    if (!prevPublic || !nextPublic || prevPublic.key === nextPublic.key) {
      return;
    }
    // 公開上線了，大家都看得到，佔的格子才歸還
    if (nextPublic.status !== "offline") this.sql.exec(`DELETE FROM mailbox_slots WHERE to_uin = ?`, uin);

    const payload = JSON.stringify({
      type: "presence-update",
      uin,
      status: nextPublic.status,
      statusText: nextPublic.statusText
    });

    const accRow = this.sql.exec(
      `SELECT is_bot, public_profile FROM accounts WHERE uin = ?`,
      uin
    ).toArray()[0];
    const isPublicNode = Boolean(accRow && (accRow.is_bot || accRow.public_profile));

    for (const ws of this.ctx.getWebSockets()) {
      if (ws === excludeWs) continue;
      if (typeof ws.readyState === "number" && ws.readyState !== 1) continue;
      const att = ws.deserializeAttachment();
      if (!att || !att.authed) continue;
      if (att.mode === "citizen" && att.watchCsv) {
        const list = parseWatchCsv(att.watchCsv);
        if (list.includes(uin)) {
          try {
            ws.send(payload);
          } catch {
            // Ignore
          }
        }
      } else if (att.mode === "guest" && att.targetUin === uin && isPublicNode) {
        try {
          ws.send(payload);
        } catch {
          // Ignore
        }
      }
    }
  }

  checkWsRelayRate(ws, att) {
    const now = Date.now();
    const isGuest = att?.mode === "guest";
    const isBotNode = Boolean(att?.isBot);
    const windowMs = isGuest ? 60 * 1000 : 1000;
    const maxCount = isGuest ? 24 : isBotNode ? 90 : 35;
    let b = this.wsRateBuckets.get(ws);
    if (!b || now - b.windowStart > windowMs) {
      b = { windowStart: now, count: 0 };
      this.wsRateBuckets.set(ws, b);
    }
    b.count += 1;
    if (b.count > maxCount) return false;
    if (!isGuest) return true;
    // 訪客另外照「訪客代號」和「網路」各算一次，斷線重連不會重新計算
    const hit = (key, max) => {
      let g = this.guestRateBuckets.get(key);
      this.guestRateBuckets.delete(key);
      if (!g || now - g.windowStart > windowMs) g = { windowStart: now, count: 0 };
      g.count += 1;
      this.guestRateBuckets.set(key, g);
      while (this.guestRateBuckets.size > 4000) this.guestRateBuckets.delete(this.guestRateBuckets.keys().next().value);
      return g.count <= max;
    };
    const idOk = hit(`id:${att.id}`, maxCount);
    const ipHash = att.ipHash || "local";
    const ipOk = ipHash === "local" || hit(`ip:${ipHash}:${att.targetUin}`, maxCount * 4);
    return idOk && ipOk;
  }

  async verifyTurnstileToken(token, rawIp) {
    const secret = this.env.TURNSTILE_SECRET_KEY;
    if (!secret) return true;
    if (!token) return false;
    try {
      const form = new URLSearchParams();
      form.set("secret", secret);
      form.set("response", token);
      if (rawIp && rawIp !== "local") form.set("remoteip", rawIp);
      const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        body: form
      });
      const data = await res.json();
      return Boolean(data.success);
    } catch {
      return false;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const rawIp = getRawClientIp(request);
    const ipBucket = normalizeIpSubnetBucket(rawIp);
    const isLocalIp = ipBucket === "local";
    const ipHash = await this.hashIpBucket(rawIp);

    if (path === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return jsonResp({ ok: false, error: "需要 WebSocket 連線升級" }, 426);
      }

      if (!isLocalIp) {
        let sameIpCount = 0;
        for (const s of this.ctx.getWebSockets()) {
          const a = s.deserializeAttachment();
          if (a?.ipHash === ipHash) sameIpCount++;
        }
        if (sameIpCount >= 16) {
          return jsonResp({ ok: false, error: "同一網路位址同時連線數已達上限" }, 429);
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const nonce = randomId(16);
      const connectedAt = Date.now();
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        authed: false,
        nonce,
        ipHash,
        connectedAt
      });
      // Schedule ~10.3s Durable Object alarm so unauthenticated sockets are kicked on first alarm wakeup (~10-14s instead of 70s)
      await this.scheduleCleanupAlarm(UNAUTHED_WS_TIMEOUT_MS + 350);
      server.send(JSON.stringify({ type: "challenge", nonce }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (path === "/api/info" && request.method === "GET") {
      const accCount = this.sql.exec(`SELECT COUNT(*) AS c FROM accounts`).toArray()[0]?.c || 0;
      const pMap = this.getLivePresenceMap();
      let onlineCount = 0;
      for (const v of pMap.values()) {
        if (v.status !== "offline") onlineCount++;
      }
      const { availableCount } = this.pickRandomAvailableUin();
      const requireInvite = this.isRequireInviteEnabled();
      return jsonResp({
        ok: true,
        service: "TCQ Encrypted Relay",
        version: "0.21.8",
        registeredCount: Number(accCount),
        onlineCount,
        openRegistration: !requireInvite,
        requireInvite,
        uinRange: [MIN_THREE_DIGIT_UIN, MAX_THREE_DIGIT_UIN],
        availableUinCount: availableCount,
        turnstileSiteKey: String(this.env.TURNSTILE_SITE_KEY || ""),
        googleDriveClientId: String(this.env.GOOGLE_DRIVE_CLIENT_ID || ""),
        vapidPublicKey: String(this.vapidKeys?.publicKey || ""),
        emailVaultEnabled: isServerEmailDeliveryConfigured(this.env),
        builtinBot100Active: this.builtinBot.isActiveFallback(),
        bootstrapAvailable: false
      });
    }

    if (path === "/api/reg-challenge" && request.method === "GET") {
      const enforceStrict = request.headers.get("x-test-enforce-ratelimit") === "1";
      const hasInviteHint = url.searchParams.get("invite") === "1";
      const quota = this.checkRegistrationQuotas(ipHash, isLocalIp, enforceStrict, hasInviteHint);
      if (!quota.ok) {
        return jsonResp({ ok: false, error: quota.error }, 429);
      }

      const now = Date.now();
      this.sql.exec(`DELETE FROM pow_challenges WHERE expires_at < ?`, now);
      const challenge = randomId(18);
      const expiresAt = now + POW_TTL_MS;
      this.sql.exec(
        `INSERT INTO pow_challenges (challenge, ip_hash, difficulty, expires_at) VALUES (?, ?, ?, ?)`,
        challenge,
        ipHash,
        POW_DIFFICULTY_BITS,
        expiresAt
      );
      await this.scheduleCleanupAlarm(POW_TTL_MS + 1000);

      return jsonResp({
        ok: true,
        challenge,
        difficulty: POW_DIFFICULTY_BITS,
        expiresAt,
        requireInvite: this.isRequireInviteEnabled(),
        turnstileSiteKey: String(this.env.TURNSTILE_SITE_KEY || "")
      });
    }

    if (path === "/api/suggest-uin" && request.method === "GET") {
      const { uin, availableCount } = this.pickRandomAvailableUin();
      if (!uin) {
        return jsonResp({ ok: false, error: "100 至 999 號門牌已全數額滿" }, 409);
      }
      return jsonResp({
        ok: true,
        uin,
        availableCount,
        minUin: MIN_THREE_DIGIT_UIN,
        maxUin: MAX_THREE_DIGIT_UIN
      });
    }

    if (path.startsWith("/api/check-uin/") && request.method === "GET") {
      const decoded = safeDecode(path.slice("/api/check-uin/".length));
      if (decoded === null) {
        return jsonResp({ ok: false, error: "無效的網址編碼" }, 400);
      }
      const raw = decoded.replace(/^#/, "").trim();
      const normalized = /^\d+$/.test(raw) ? String(Number(raw)) : raw;
      if (isReservedLowUin(normalized)) {
        const taken = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, normalized).toArray()[0];
        return jsonResp({
          ok: true,
          uin: normalized,
          valid: false,
          reserved: true,
          available: false,
          reason: taken
            ? `保留門牌 #${normalized} 已配發`
            : `門牌 0–99 為保留號段（需憑專屬保留邀請碼領取），自由選號請填 100–999`
        });
      }
      if (!isValidThreeDigitUin(raw)) {
        return jsonResp({
          ok: true,
          uin: raw,
          valid: false,
          available: false,
          reason: "自由選號限定在 100 至 999 之間（0–99 為保留號段）"
        });
      }
      const taken = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, raw).toArray()[0];
      if (!taken && OFFICIAL_UINS.has(raw)) {
        return jsonResp({
          ok: true,
          uin: raw,
          valid: false,
          reserved: true,
          available: false,
          reason: `門牌 #${raw} 為官方保留號，請換一組號碼`
        });
      }
      return jsonResp({
        ok: true,
        uin: raw,
        valid: true,
        available: !taken,
        reason: taken ? `門牌 #${raw} 已被領取，請換一組號碼` : `門牌 #${raw} 尚無人使用，可立即領取`
      });
    }

    if (path === "/api/bootstrap" && request.method === "POST") {
      const adminToken = String(this.env.ADMIN_BOOTSTRAP_TOKEN || "").trim();
      const reqToken = String(request.headers.get("x-admin-token") || "").trim();
      if (!adminToken || reqToken !== adminToken) {
        return jsonResp({ ok: false, error: "此端點需管理員啟動權杖（ADMIN_BOOTSTRAP_TOKEN）授權" }, 403);
      }

      const specs = [
        { reservedUin: ADMIN_UIN, label: "創始管理門牌" },
        { reservedUin: "101", label: "薩摩創意門牌" },
        { reservedUin: "100", label: "示範 AI 店長號" },
        { reservedUin: null, label: "一般公民邀請碼" }
      ];
      const genesisInvites = [];
      for (const sp of specs) {
        if (sp.reservedUin) {
          const exists = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, sp.reservedUin).toArray()[0];
          if (exists) continue;
        }
        const [code] = this.mintInviteCodes(1, sp.reservedUin);
        genesisInvites.push({ code, reservedUin: sp.reservedUin, label: sp.label });
      }
      return jsonResp({ ok: true, genesisInvites });
    }

    // 站長維運：釋出指定門牌（刪除帳號、離線信箱與推播訂閱並中斷連線）。未設定 ADMIN_BOOTSTRAP_TOKEN 時一律 403。
    if (path === "/api/admin/release-uins" && request.method === "POST") {
      const adminToken = String(this.env.ADMIN_BOOTSTRAP_TOKEN || "").trim();
      const reqToken = String(request.headers.get("x-admin-token") || "").trim();
      if (!adminToken || reqToken !== adminToken) {
        return jsonResp({ ok: false, error: "此端點需管理員啟動權杖（ADMIN_BOOTSTRAP_TOKEN）授權" }, 403);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uins = Array.isArray(body?.uins) ? [...new Set(body.uins.map((u) => String(u)))] : [];
      if (!uins.length || uins.length > 20 || uins.some((u) => !/^(0|[1-9]\d{0,8})$/.test(u))) {
        return jsonResp({ ok: false, error: "uins 須為 1 至 20 組門牌號碼" }, 400);
      }
      if (uins.some((u) => this.houseBots.has(u) || u === ADMIN_UIN)) {
        return jsonResp({ ok: false, error: `官方 AI 門牌與管理門牌 #${ADMIN_UIN} 不可釋出` }, 400);
      }
      const released = uins.filter(
        (u) => this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, u).toArray()[0]
      );
      for (const u of released) {
        this.sql.exec(`DELETE FROM accounts WHERE uin = ?`, u);
        this.sql.exec(`DELETE FROM sealed_mailbox WHERE to_uin = ?`, u);
        this.sql.exec(`DELETE FROM mailbox_slots WHERE to_uin = ?`, u);
        this.sql.exec(`DELETE FROM push_subscriptions WHERE uin = ?`, u);
        this.sql.exec(`DELETE FROM devices WHERE uin = ?`, u);
      }
      for (const ws of this.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment();
        if (att?.mode === "citizen" && released.includes(String(att.id))) {
          try {
            ws.close(4004, "unknown_uin");
          } catch {
            // Already closed
          }
        }
      }
      return jsonResp({ ok: true, released });
    }

    if (path === "/api/register" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }

      const desiredUin = String(body.desiredUin || "").replace(/^#/, "").trim();
      const inviteCode = String(body.inviteCode || "").trim().toUpperCase();
      const signPub = String(body.signPub || "").trim();
      const encPub = String(body.encPub || "").trim();
      const proofSig = String(body.proofSig || "").trim();
      const powChallenge = String(body.powChallenge || "").trim();
      const powNonce = String(body.powNonce || "").trim();
      const turnstileToken = String(body.turnstileToken || "").trim();
      const isBot = body.isBot ? 1 : 0;
      const publicProfile = sanitizeProfile(body.publicProfile);

      const enforceStrict = request.headers.get("x-test-enforce-ratelimit") === "1";
      const quota = this.checkRegistrationQuotas(ipHash, isLocalIp, enforceStrict, Boolean(inviteCode));
      if (!quota.ok) {
        return jsonResp({ ok: false, error: quota.error }, 429);
      }

      if (!proofSig) {
        return jsonResp({ ok: false, error: "缺少金鑰簽章證明" }, 400);
      }

      if (!(await validatePublicKeyPair(signPub, encPub))) {
        return jsonResp({ ok: false, error: "公鑰格式無效（須為標準 32-byte Ed25519 / X25519 公鑰）" }, 400);
      }

      const requireInvite = this.isRequireInviteEnabled();
      if (requireInvite && !inviteCode) {
        return jsonResp({ ok: false, error: "目前採邀請制入籍，請輸入有效的邀請碼" }, 403);
      }

      const now = Date.now();
      const chRow = this.sql.exec(
        `SELECT challenge, ip_hash, difficulty, expires_at FROM pow_challenges WHERE challenge = ?`,
        powChallenge
      ).toArray()[0];
      if (!chRow || Number(chRow.expires_at) < now) {
        return jsonResp({ ok: false, error: "註冊安全挑戰已過期或無效，請重新送出" }, 400);
      }
      this.sql.exec(`DELETE FROM pow_challenges WHERE challenge = ?`, powChallenge);

      if (!(await verifyPow(powChallenge, powNonce, Number(chRow.difficulty)))) {
        return jsonResp({ ok: false, error: "工作量證明（PoW）驗證未通過" }, 400);
      }

      if (this.env.TURNSTILE_SECRET_KEY && !isLocalIp && !inviteCode) {
        const tsOk = await this.verifyTurnstileToken(turnstileToken, rawIp);
        if (!tsOk) {
          return jsonResp(
            {
              ok: false,
              error:
                "真人安全驗證未通過（網頁端請先完成驗證勾選；若為自架 AI Bot 程式註冊，請先於網頁領號並勾選匯出 Bot 金鑰檔，或填入邀請碼 inviteCode）"
            },
            403
          );
        }
      }

      const validV3 = await verifyText(
        `register:${desiredUin}:${inviteCode}:${powChallenge}:${signPub}:${encPub}`,
        proofSig,
        signPub
      );
      const validV2 = validV3
        ? true
        : await verifyText(`register:${desiredUin}:${inviteCode}:${signPub}:${encPub}`, proofSig, signPub);
      if (!validV2) {
        return jsonResp({ ok: false, error: "Ed25519 金鑰簽章驗證失敗" }, 401);
      }

      // Synchronous atomic commit
      const reQuota = this.checkRegistrationQuotas(ipHash, isLocalIp, enforceStrict, Boolean(inviteCode));
      if (!reQuota.ok) {
        return jsonResp({ ok: false, error: reQuota.error }, 429);
      }

      const dupKey = this.sql.exec(`SELECT uin FROM accounts WHERE sign_pub = ?`, signPub).toArray()[0];
      if (dupKey) {
        return jsonResp({ ok: false, error: `此金鑰已綁定號碼 #${dupKey.uin}` }, 409);
      }

      let inv = null;
      if (inviteCode) {
        inv = this.sql.exec(
          `SELECT code, reserved_uin, max_uses, used_count FROM invites WHERE code = ?`,
          inviteCode
        ).toArray()[0];
        if (!inv) {
          return jsonResp({ ok: false, error: "填寫的邀請碼不存在" }, 404);
        }
        if (Number(inv.used_count) >= Number(inv.max_uses)) {
          return jsonResp({ ok: false, error: "此邀請碼已被兌換完畢" }, 409);
        }
      }

      let assignedUin = null;
      if (inv?.reserved_uin !== null && inv?.reserved_uin !== undefined && inv?.reserved_uin !== "") {
        const resUin = String(inv.reserved_uin);
        const taken = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, resUin).toArray()[0];
        if (taken) {
          return jsonResp({ ok: false, error: `此邀請碼綁定的保留門牌 #${resUin} 已被領取` }, 409);
        }
        assignedUin = resUin;
      } else if (desiredUin) {
        const normDesired = /^\d+$/.test(desiredUin) ? String(Number(desiredUin)) : desiredUin;
        if (isReservedLowUin(normDesired)) {
          return jsonResp(
            { ok: false, error: `門牌 #${normDesired}（0–99）為保留號段，自由加入請選擇 100–999，或填入專屬保留邀請碼` },
            403
          );
        }
        if (OFFICIAL_UINS.has(normDesired)) {
          return jsonResp({ ok: false, error: `門牌 #${normDesired} 為官方保留號，請換一組號碼` }, 403);
        }
        if (!isValidThreeDigitUin(desiredUin)) {
          return jsonResp({ ok: false, error: "自由選號限定在 100 至 999 之間（0–99 為保留號段）" }, 400);
        }
        const taken = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, desiredUin).toArray()[0];
        if (taken) {
          return jsonResp({ ok: false, error: `門牌 #${desiredUin} 已被領取，請換一組號碼或點選隨機挑號` }, 409);
        }
        assignedUin = desiredUin;
      }

      if (!assignedUin) {
        const picked = this.pickRandomAvailableUin();
        if (!picked.uin) {
          return jsonResp({ ok: false, error: "100 至 999 號門牌已全數額滿" }, 409);
        }
        assignedUin = picked.uin;
      }

      if (inv) {
        this.sql.exec(`UPDATE invites SET used_count = used_count + 1 WHERE code = ?`, inviteCode);
      }
      const commitTs = Date.now();
      this.sql.exec(
        `INSERT INTO accounts (uin, sign_pub, enc_pub, is_bot, public_profile, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        assignedUin,
        signPub,
        encPub,
        isBot,
        publicProfile ? JSON.stringify(publicProfile) : null,
        commitTs,
        commitTs
      );
      this.sql.exec(
        `INSERT INTO ip_reg_log (ip_hash, used_invite, created_at) VALUES (?, ?, ?)`,
        ipHash,
        inv ? 1 : 0,
        commitTs
      );
      await this.scheduleCleanupAlarm(15 * 60 * 1000);

      // Fix R3 High #3: Never mint self-multiplying day-0 invite codes on registration (stops 1->3->9 pool drain)!
      // Citizens can claim 3 invites via POST /api/claim-invites after 7 days + cross-day activity (founder #404 uses /api/mint-invites).
      return jsonResp({
        ok: true,
        uin: assignedUin,
        newInvites: [],
        inviteClaimEligibleAt: commitTs + INVITE_MATURITY_MS
      });
    }

    /**
     * Mature Invite Claim Endpoint (`POST /api/claim-invites`):
     * Awards 3 invite codes once an account is >= 7 days old and has cross-day connection activity.
     */
    if (path === "/api/claim-invites" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      const now = Date.now();

      if (!uin || !sig || Math.abs(now - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const acc = this.sql.exec(
        `SELECT sign_pub, created_at, last_seen, invites_claimed FROM accounts WHERE uin = ?`,
        uin
      ).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無此門牌號碼" }, 404);

      const ok = await verifyText(`claim-invites:${uin}:${ts}`, sig, acc.sign_pub);
      if (!ok) return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);

      if (Number(acc.invites_claimed) >= 1) {
        return jsonResp({ ok: false, error: "此門牌已領取過專屬邀請碼配額" }, 409);
      }

      const ageMs = now - Number(acc.created_at || 0);
      const activitySpanMs = Number(acc.last_seen || 0) - Number(acc.created_at || 0);
      if (ageMs < INVITE_MATURITY_MS || activitySpanMs < INVITE_ACTIVITY_SPAN_MS) {
        const remainDays = Math.max(1, Math.ceil((INVITE_MATURITY_MS - ageMs) / (24 * 60 * 60 * 1000)));
        return jsonResp(
          {
            ok: false,
            error:
              ageMs < INVITE_MATURITY_MS
                ? `新門牌需滿 7 天且具跨日上線紀錄方可領取邀請碼（約剩 ${remainDays} 天）`
                : "請於不同日期重新連線互動一次後，即可領取 3 張專屬邀請碼"
          },
          403
        );
      }

      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      this.sql.exec(`UPDATE accounts SET invites_claimed = 1 WHERE uin = ?`, uin);
      const invites = this.mintInviteCodes(3, null);
      return jsonResp({ ok: true, invites });
    }

    /**
     * Key Rotation Endpoint (`POST /api/rotate-keys`):
     * Allows any existing Citizen (including #101 / #102 whose browser already converted keys to
     * non-extractable `CryptoKey`!) to sign a key rotation using their active `CryptoKey`,
     * atomically updating the directory to a fresh keypair and immediately downloading a new `.tcqkey` Rescue Vault!
     */
    if (path === "/api/rotate-keys" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }

      const uin = String(body.uin || "").trim();
      const newSignPub = String(body.newSignPub || "").trim();
      const newEncPub = String(body.newEncPub || "").trim();
      const ts = Number(body.ts || 0);
      const oldSig = String(body.oldSig || "").trim();
      const newSig = String(body.newSig || "").trim();

      if (!uin || !oldSig || !newSig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "金鑰輪換簽章過期或參數不完整" }, 400);
      }

      if (!(await validatePublicKeyPair(newSignPub, newEncPub))) {
        return jsonResp({ ok: false, error: "新公鑰格式無效" }, 400);
      }

      const acc = this.sql.exec(
        `SELECT sign_pub, rotation_chain FROM accounts WHERE uin = ?`,
        uin
      ).toArray()[0];
      if (!acc) {
        return jsonResp({ ok: false, error: "查無此門牌號碼" }, 404);
      }
      if (newSignPub === acc.sign_pub) {
        return jsonResp({ ok: false, error: "換發的新簽章公鑰不可與現有公鑰相同" }, 400);
      }

      const msgText = `rotate-keys:${uin}:${newSignPub}:${newEncPub}:${ts}`;
      const okOld = await verifyText(msgText, oldSig, acc.sign_pub);
      if (!okOld) {
        return jsonResp({ ok: false, error: "現有門牌私鑰簽章驗證失敗" }, 401);
      }
      const okNew = await verifyText(msgText, newSig, newSignPub);
      if (!okNew) {
        return jsonResp({ ok: false, error: "新金鑰持有證明簽章驗證失敗" }, 401);
      }

      if (!(await this.consumeHttpSigOnce(oldSig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的金鑰輪換請求" }, 409);
      }

      const dup = this.sql.exec(
        `SELECT uin FROM accounts WHERE sign_pub = ? AND uin != ?`,
        newSignPub,
        uin
      ).toArray()[0];
      if (dup) {
        return jsonResp({ ok: false, error: "新公鑰已與其他門牌衝突" }, 409);
      }

      let chain = [];
      if (acc.rotation_chain) {
        try {
          const parsed = JSON.parse(acc.rotation_chain);
          if (Array.isArray(parsed)) chain = parsed;
        } catch {
          chain = [];
        }
      }
      chain.push({
        oldSignPub: acc.sign_pub,
        newSignPub,
        newEncPub,
        ts,
        oldSig,
        newSig
      });
      if (chain.length > 5) {
        chain = chain.slice(chain.length - 5);
      }

      this.sql.exec(
        `UPDATE accounts SET sign_pub = ?, enc_pub = ?, rotation_chain = ?, last_seen = ? WHERE uin = ?`,
        newSignPub,
        newEncPub,
        JSON.stringify(chain),
        Date.now(),
        uin
      );
      // 換鑰後立即登出仍持舊鑰的瀏覽器（手機遺失時，在電腦換鑰即可登出那台）。Bot 連線沒有裝置代號，不受影響。
      for (const s of this.ctx.getWebSockets()) {
        const a = s.deserializeAttachment();
        if (a?.authed && a.mode === "citizen" && a.id === uin && a.device && a.signPub !== newSignPub) {
          try {
            s.close(4010, "key_rotated");
          } catch {
            // Already closed
          }
        }
      }
      return jsonResp({ ok: true, uin, signPub: newSignPub, encPub: newEncPub, rotationChain: chain });
    }

    if (path.startsWith("/api/lookup/") && request.method === "GET") {
      const decoded = safeDecode(path.slice("/api/lookup/".length));
      if (decoded === null) {
        return jsonResp({ ok: false, error: "無效的網址編碼" }, 400);
      }
      const uin = decoded.trim();
      const acc = this.getPublicAccountRecord(uin, null, false);
      if (!acc) {
        return jsonResp({ ok: false, error: `查無號碼 #${uin}` }, 404);
      }
      return jsonResp({ ok: true, account: acc });
    }

    if (path === "/api/lookup-batch" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uins = Array.isArray(body.uins)
        ? body.uins.map((u) => String(u || "").trim()).filter(Boolean).slice(0, 120)
        : [];
      const pMap = this.getLivePresenceMap();
      const accounts = {};
      for (const u of uins) {
        const rec = this.getPublicAccountRecord(u, pMap, false);
        if (rec) accounts[u] = rec;
      }
      return jsonResp({ ok: true, accounts });
    }

    if (path === "/api/profile" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const ts = Number(body.ts || 0);
      const isBotFlag = body.isBot ? 1 : 0;
      const sig = String(body.sig || "").trim();
      if (!uin || !sig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無此號碼" }, 404);

      const rawProfileJson = JSON.stringify(body.publicProfile ?? null);
      const okNew = await verifyText(`profile:${uin}:${ts}:${isBotFlag}:${rawProfileJson}`, sig, acc.sign_pub);
      if (!okNew) return jsonResp({ ok: false, error: "簽章驗證失敗（須將 isBot 納入簽章）" }, 401);

      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      const cleanProfile = sanitizeProfile(body.publicProfile);
      this.sql.exec(
        `UPDATE accounts SET is_bot = ?, public_profile = ? WHERE uin = ?`,
        isBotFlag,
        cleanProfile ? JSON.stringify(cleanProfile) : null,
        uin
      );
      return jsonResp({ ok: true, publicProfile: cleanProfile, isBot: Boolean(isBotFlag) });
    }

    if (path === "/api/mint-invites" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const count = Math.min(Math.max(Number(body.count || 1), 1), 20);
      const reservedUin =
        body.reservedUin !== null && body.reservedUin !== undefined && String(body.reservedUin).trim() !== ""
          ? String(body.reservedUin).trim()
          : null;
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();

      if (!ADMIN_UINS.has(uin) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "僅創始管理門牌 #404 可簽發邀請碼" }, 403);
      }
      const normReserved = reservedUin && /^\d+$/.test(reservedUin) ? String(Number(reservedUin)) : reservedUin;
      if (normReserved !== null && !/^(0|[1-9]\d{0,2})$/.test(normReserved)) {
        return jsonResp({ ok: false, error: "保留號碼必須為 0 至 999 之純數字" }, 400);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無管理門牌" }, 404);

      const ok = await verifyText(
        `mint:${uin}:${count}:${reservedUin || ""}:${ts}`,
        sig,
        acc.sign_pub
      );
      if (!ok) return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);

      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      const invites = this.mintInviteCodes(count, normReserved);
      return jsonResp({ ok: true, invites });
    }

    if (path === "/api/admin/settings" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const requireInvite = Boolean(body.requireInvite);
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();

      if (!ADMIN_UINS.has(uin) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "僅創始管理門牌 #404 可調整全站設定" }, 403);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無管理門牌" }, 404);

      const ok = await verifyText(
        `admin-settings:${uin}:${requireInvite ? 1 : 0}:${ts}`,
        sig,
        acc.sign_pub
      );
      if (!ok) return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);
      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      this.sql.exec(
        `INSERT INTO meta (k, v) VALUES ('require_invite', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
        requireInvite ? "1" : "0"
      );
      return jsonResp({ ok: true, requireInvite });
    }

    if (path === "/api/channels" && request.method === "GET") {
      const before = Number(url.searchParams.get("before") || 0);
      const uin = String(url.searchParams.get("uin") || "");
      return jsonResp({ ok: true, ...this.channels.list({ uin, before: Number.isSafeInteger(before) && before > 0 ? before : 0 }) });
    }

    if (path === "/api/admin/channel-delete" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const postId = Number(body.id || 0);
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      // 貼文、整串留言、單則留言；種類要包進簽章
      const kinds = { post: "channel-delete", thread: "channel-thread-delete", reply: "channel-reply-delete" };
      const kind = Object.hasOwn(kinds, body.kind) ? body.kind : "post";
      if (!ADMIN_UINS.has(uin) || !Number.isSafeInteger(postId) || !(Math.abs(Date.now() - ts) <= 5 * 60 * 1000)) {
        return jsonResp({ ok: false, error: `僅管理門牌 #${ADMIN_UIN} 可刪除貼文` }, 403);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc || !(await verifyText(`${kinds[kind]}:${uin}:${postId}:${ts}`, sig, acc.sign_pub))) {
        return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);
      }
      if (!(await this.consumeHttpSigOnce(sig))) return jsonResp({ ok: false, error: "請勿重複送出" }, 409);
      const removed =
        kind === "reply" ? this.channels.banter.removeReply(postId) : kind === "thread" ? this.channels.banter.removeThread(postId) : this.channels.remove(postId);
      return removed ? jsonResp({ ok: true }) : jsonResp({ ok: false, error: "找不到，可能已經刪了" }, 404);
    }

    if (path === "/api/plaza" && request.method === "GET") {
      const pMap = this.getLivePresenceMap();
      const seekers = [];
      for (const [uin, live] of pMap.entries()) {
        if (live.rawStatus === "chat" && live.plazaVisible) {
          const acc = this.sql.exec(
            `SELECT uin, sign_pub, enc_pub, is_bot, public_profile FROM accounts WHERE uin = ?`,
            uin
          ).toArray()[0];
          if (acc && !acc.is_bot) {
            const prof = acc.public_profile ? JSON.parse(acc.public_profile) : null;
            seekers.push({
              uin: acc.uin,
              nick: live.plazaNick || prof?.nick || `公民 #${acc.uin}`,
              statusText: live.statusText || "想找人聊聊",
              tags: live.plazaTags.length ? live.plazaTags : (prof?.tags || []),
              signPub: acc.sign_pub,
              encPub: acc.enc_pub
            });
          }
        }
      }

      const directoryRows = this.sql.exec(
        `SELECT uin, sign_pub, enc_pub, is_bot, public_profile FROM accounts WHERE public_profile IS NOT NULL ORDER BY CAST(uin AS INTEGER) ASC LIMIT 100`
      ).toArray();

      const hidden = new Set([CONCIERGE_TWIN.uin, ...SIDE_PERSONAS.map((p) => p.uin)]);
      const bots = directoryRows.filter((row) => !hidden.has(row.uin)).map((row) => {
        const live = pMap.get(row.uin);
        return {
          uin: row.uin,
          isBot: Boolean(row.is_bot),
          publicProfile: JSON.parse(row.public_profile),
          status: live ? live.status : "offline",
          statusText: live ? live.statusText : "",
          signPub: row.sign_pub,
          encPub: row.enc_pub
        };
      });

      return jsonResp({ ok: true, seekers, bots });
    }

    /**
     * 內建雲端 #100 常駐引擎雙簽章交接端點（保留完整 rotationChain，零 TOFU 破壞）
     */
    if (path === "/api/builtin-100/prepare" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      if (!sig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = '100'`).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無 #100 門牌" }, 404);
      const ok = await verifyText(`builtin-100-prepare:${ts}`, sig, acc.sign_pub);
      if (!ok) return jsonResp({ ok: false, error: "現有 #100 私鑰簽章驗證失敗" }, 401);
      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }
      const bKeys = await this.builtinBot.ensureInitialized();
      return jsonResp({
        ok: true,
        alreadyActive: acc.sign_pub === bKeys.signPub,
        newSignPub: bKeys.signPub,
        newEncPub: bKeys.encPub
      });
    }

    if (path === "/api/builtin-100/activate" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const ts = Number(body.ts || 0);
      const oldSig = String(body.oldSig || "").trim();
      if (!oldSig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const acc = this.sql
        .exec(`SELECT sign_pub, rotation_chain FROM accounts WHERE uin = '100'`)
        .toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無 #100 門牌" }, 404);
      const bKeys = await this.builtinBot.ensureInitialized();
      if (acc.sign_pub === bKeys.signPub) {
        return jsonResp({ ok: true, alreadyActive: true });
      }
      const msgText = `rotate-keys:100:${bKeys.signPub}:${bKeys.encPub}:${ts}`;
      const okOld = await verifyText(msgText, oldSig, acc.sign_pub);
      if (!okOld) return jsonResp({ ok: false, error: "現有 #100 私鑰輪換簽章驗證失敗" }, 401);
      if (!(await this.consumeHttpSigOnce(oldSig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }
      const newSig = await signText(msgText, bKeys.signPrivJwk);
      let chain = [];
      if (acc.rotation_chain) {
        try {
          const parsed = JSON.parse(acc.rotation_chain);
          if (Array.isArray(parsed)) chain = parsed;
        } catch {
          chain = [];
        }
      }
      chain.push({
        oldSignPub: acc.sign_pub,
        newSignPub: bKeys.signPub,
        newEncPub: bKeys.encPub,
        ts,
        oldSig,
        newSig
      });
      if (chain.length > 5) chain = chain.slice(chain.length - 5);
      this.sql.exec(
        `UPDATE accounts SET sign_pub = ?, enc_pub = ?, is_bot = 1, rotation_chain = ?, last_seen = ? WHERE uin = '100'`,
        bKeys.signPub,
        bKeys.encPub,
        JSON.stringify(chain),
        Date.now()
      );
      return jsonResp({ ok: true, uin: "100", signPub: bKeys.signPub, encPub: bKeys.encPub });
    }

    /**
     * Web Push 空訊號推播訂閱與管理端點（零明文、零寄件人資訊）
     */
    if (path === "/api/push/status" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const endpoint = String(body.endpoint || "").trim();
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      if (!uin || !sig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無此門牌號碼" }, 404);
      const ok = await verifyText(`push-status:${uin}:${ts}`, sig, acc.sign_pub);
      if (!ok) return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);

      const rows = this.sql
        .exec(`SELECT endpoint_hash, allow_guest_wake FROM push_subscriptions WHERE uin = ?`, uin)
        .toArray();
      let subscribedCurrent = false;
      let allowGuestWake = false;
      if (endpoint) {
        const epHash = await sha256Tag(`push-ep:${endpoint}`);
        const cur = rows.find((r) => r.endpoint_hash === epHash);
        if (cur) {
          subscribedCurrent = true;
          allowGuestWake = Number(cur.allow_guest_wake) === 1;
        }
      }
      return jsonResp({
        ok: true,
        vapidPublicKey: String(this.vapidKeys?.publicKey || ""),
        subscriptionCount: rows.length,
        subscribedCurrent,
        allowGuestWake
      });
    }

    if (path === "/api/push/subscribe" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const endpoint = String(body.endpoint || "").trim();
      const allowGuestFlag = body.allowGuestWake ? 1 : 0;
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      if (!uin || !endpoint || !sig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const checkEp = validatePushEndpointUrl(endpoint, { allowLocalLoopback: isLocalIp });
      if (!checkEp.ok) {
        return jsonResp({ ok: false, error: checkEp.error }, 400);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無此門牌號碼" }, 404);
      const okV2 = await verifyText(
        `push-sub:${uin}:${endpoint}:${allowGuestFlag}:${ts}`,
        sig,
        acc.sign_pub
      );
      const okLegacy =
        okV2 ||
        (body.allowGuestWake === undefined &&
          (await verifyText(`push-sub:${uin}:${endpoint}:${ts}`, sig, acc.sign_pub)));
      if (!okLegacy) return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);
      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      const epHash = await sha256Tag(`push-ep:${checkEp.url}`);
      const now = Date.now();
      this.sql.exec(
        `INSERT INTO push_subscriptions (uin, endpoint_hash, endpoint, allow_guest_wake, created_at, last_pushed_at)
         VALUES (?, ?, ?, ?, ?, 0)
         ON CONFLICT(uin, endpoint_hash) DO UPDATE SET
           endpoint = excluded.endpoint,
           allow_guest_wake = excluded.allow_guest_wake,
           created_at = excluded.created_at`,
        uin,
        epHash,
        checkEp.url,
        allowGuestFlag,
        now
      );

      // 每個門牌最多保留 5 台推播裝置，超出時移除最舊裝置
      const allRows = this.sql
        .exec(`SELECT id FROM push_subscriptions WHERE uin = ? ORDER BY created_at DESC`, uin)
        .toArray();
      if (allRows.length > MAX_PUSH_SUBS_PER_UIN) {
        for (const old of allRows.slice(MAX_PUSH_SUBS_PER_UIN)) {
          this.sql.exec(`DELETE FROM push_subscriptions WHERE id = ?`, old.id);
        }
      }

      const finalCount = Math.min(allRows.length, MAX_PUSH_SUBS_PER_UIN);
      return jsonResp({ ok: true, subscriptionCount: finalCount });
    }

    if (path === "/api/push/unsubscribe" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const endpoint = String(body.endpoint || "").trim();
      const targetToken = endpoint || "ALL";
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      if (!uin || !sig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無此門牌號碼" }, 404);
      const ok = await verifyText(`push-unsub:${uin}:${targetToken}:${ts}`, sig, acc.sign_pub);
      if (!ok) return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);
      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      if (endpoint) {
        const epHash = await sha256Tag(`push-ep:${endpoint}`);
        this.sql.exec(`DELETE FROM push_subscriptions WHERE uin = ? AND endpoint_hash = ?`, uin, epHash);
      } else {
        this.sql.exec(`DELETE FROM push_subscriptions WHERE uin = ?`, uin);
      }

      const remain =
        this.sql.exec(`SELECT COUNT(*) AS c FROM push_subscriptions WHERE uin = ?`, uin).toArray()[0]?.c || 0;
      return jsonResp({ ok: true, subscriptionCount: Number(remain) });
    }

    if (path === "/api/push/test" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }
      const uin = String(body.uin || "").trim();
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      if (!uin || !sig || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無此門牌號碼" }, 404);
      const ok = await verifyText(`push-test:${uin}:${ts}`, sig, acc.sign_pub);
      if (!ok) return jsonResp({ ok: false, error: "簽章驗證失敗" }, 401);
      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      const result = await this.triggerWakePushForUin(uin, {
        source: "test",
        allowLocalLoopback: isLocalIp
      });
      if (result.skippedCooldown) {
        return jsonResp({ ok: false, error: "測試推播發送過於頻繁，請間隔 15 秒後再試" }, 429);
      }
      return jsonResp({ ok: true, sent: result.sent, results: result.results || [] });
    }

    /**
     * Email 即寄即忘前端加密救援包派發端點（零信箱留存、零帳號綁定）
     */
    if (path === "/api/email-vault" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResp({ ok: false, error: "無效的 JSON 格式" }, 400);
      }

      const uin = String(body.uin || "").trim();
      const email = String(body.email || "").trim();
      const ts = Number(body.ts || 0);
      const sig = String(body.sig || "").trim();
      const now = Date.now();

      if (!uin || !sig || Math.abs(now - ts) > 5 * 60 * 1000) {
        return jsonResp({ ok: false, error: "簽章請求過期或參數不完整" }, 400);
      }
      if (!isValidEmailAddress(email)) {
        return jsonResp({ ok: false, error: "請輸入有效的 Email 信箱格式" }, 400);
      }

      const vaultCheck = validateEncryptedRescueVault(body.encryptedVault);
      if (!vaultCheck.ok) {
        return jsonResp({ ok: false, error: vaultCheck.error }, 400);
      }

      const acc = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, uin).toArray()[0];
      if (!acc) return jsonResp({ ok: false, error: "查無此門牌號碼" }, 404);

      const vaultHash = await sha256B64Url(vaultCheck.canonicalJson);
      const normEmail = email.toLowerCase();
      // 強制將收件信箱納入 Ed25519 簽章範圍，阻絕請求途中遭替換收件人（資料庫仍完全不寫入任何信箱資訊）
      const ok = await verifyText(`email-vault:${uin}:${normEmail}:${ts}:${vaultHash}`, sig, acc.sign_pub);
      if (!ok) {
        return jsonResp({ ok: false, error: "門牌簽章驗證失敗（收件信箱與密文須同時納入簽章）" }, 401);
      }

      if (!(await this.consumeHttpSigOnce(sig))) {
        return jsonResp({ ok: false, error: "請勿重複送出相同的簽章請求" }, 409);
      }

      // 原子預先扣額（在呼叫外部發信 API await 之前同步檢查並寫入 email_rate_log，徹底阻絕併發請求繞過配額！）
      // 僅記錄門牌與網段雜湊，絕不將收件 Email 寫入資料庫
      this.sql.exec(`DELETE FROM email_rate_log WHERE created_at < ?`, now - 24 * 60 * 60 * 1000);
      const sentAt = this.sql
        .exec(`SELECT created_at AS t FROM email_rate_log WHERE uin = ? ORDER BY created_at DESC LIMIT 4`, uin)
        .toArray()
        .map((r) => Number(r.t));
      const retryAt = Math.max((sentAt[1] || 0) + 60 * 60 * 1000, (sentAt[3] || 0) + 24 * 60 * 60 * 1000);
      if (retryAt > now) {
        const mins = Math.ceil((retryAt - now) / 60000);
        const wait = mins > 90 ? `${Math.ceil(mins / 60)} 小時` : `${mins} 分鐘`;
        return jsonResp({ ok: false, error: `寄太多次了，請 ${wait}後再試（每小時最多 2 封、每天 4 封）` }, 429);
      }

      if (!isLocalIp) {
        const ipHour =
          this.sql.exec(
            `SELECT COUNT(*) AS c FROM email_rate_log WHERE ip_hash = ? AND created_at > ?`,
            ipHash,
            now - 60 * 60 * 1000
          ).toArray()[0]?.c || 0;
        if (Number(ipHour) >= 4) {
          return jsonResp({ ok: false, error: "這個網路寄太多次了，請一小時後再試" }, 429);
        }
      }

      // 全站一天的寄信總量也有上限，免得被拿來把寄信額度用完
      const sentToday = Number(this.sql.exec(`SELECT COUNT(*) AS c FROM email_rate_log WHERE created_at > ?`, now - 24 * 60 * 60 * 1000).toArray()[0]?.c || 0);
      if (sentToday >= Math.max(1, Number(this.env.TCQ_EMAIL_DAILY_TOTAL) || 200)) {
        return jsonResp({ ok: false, error: "今天寄出的備份信已達上限，請先改用下載檔案或 Google Drive 備份" }, 429);
      }

      const preClaimRow = this.sql
        .exec(
          `INSERT INTO email_rate_log (uin, ip_hash, created_at) VALUES (?, ?, ?) RETURNING id`,
          uin,
          ipHash,
          now
        )
        .toArray()[0];
      await this.scheduleCleanupAlarm(15 * 60 * 1000);

      try {
        const sendRes = await dispatchEncryptedVaultEmail(this.env, {
          toEmail: email,
          canonicalVaultJson: vaultCheck.canonicalJson
        });
        if (!sendRes.ok) {
          if (sendRes.unconfigured && preClaimRow?.id) {
            this.sql.exec(`DELETE FROM email_rate_log WHERE id = ?`, preClaimRow.id);
          }
          return jsonResp(
            {
              ok: false,
              unconfigured: Boolean(sendRes.unconfigured),
              error: sendRes.error || "郵件寄送服務暫時無法使用"
            },
            sendRes.unconfigured ? 503 : 502
          );
        }

        return jsonResp({ ok: true, provider: sendRes.provider });
      } catch (err) {
        return jsonResp({ ok: false, error: err?.message || "寄送郵件時發生網路錯誤" }, 502);
      }
    }

    return jsonResp({ ok: false, error: "找不到此 API 路徑" }, 404);
  }

  async webSocketMessage(ws, rawMessage) {
    let msg;
    try {
      const text = typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);
      if (text.length > MAX_SEAL_CHARS + 4096) {
        ws.send(JSON.stringify({ type: "error", error: "封包超過允許長度上限" }));
        return;
      }
      msg = JSON.parse(text);
    } catch {
      ws.send(JSON.stringify({ type: "error", error: "JSON 格式錯誤" }));
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      ws.send(JSON.stringify({ type: "error", error: "JSON 格式錯誤" }));
      return;
    }

    if (msg.type === "ping") {
      ws.send(JSON.stringify({ type: "pong" }));
      return;
    }

    const att = ws.deserializeAttachment() || {};

    if (!att.authed) {
      if (msg.type !== "auth") {
        ws.send(JSON.stringify({ type: "error", error: "請先完成連線身分驗證" }));
        return;
      }

      if (msg.mode === "link-host" || msg.mode === "link-join") {
        await this.handleLinkAuth(ws, msg, att);
        return;
      }

      if (msg.mode === "citizen") {
        const uin = String(msg.id || "").trim();
        if (classifyPeerId(uin) !== "citizen") {
          ws.send(JSON.stringify({ type: "error", error: "無效的門牌號碼格式" }));
          ws.close(4002, "bad_uin");
          return;
        }
        const acc = this.sql.exec(
          `SELECT uin, sign_pub, enc_pub, is_bot FROM accounts WHERE uin = ?`,
          uin
        ).toArray()[0];
        if (!acc) {
          ws.send(JSON.stringify({ type: "error", error: `號碼 #${uin} 尚未註冊` }));
          ws.close(4004, "unknown_uin");
          return;
        }
        const ok = await verifyText(`ws-auth:citizen:${uin}:${att.nonce}`, String(msg.sig || ""), acc.sign_pub);
        if (!ok) {
          ws.send(JSON.stringify({ type: "error", error: "連線簽章驗證失敗" }));
          ws.close(4001, "bad_sig");
          return;
        }

        const now = Date.now();
        this.sql.exec(`UPDATE accounts SET last_seen = ? WHERE uin = ?`, now, uin);

        const status = VALID_STATUSES.has(msg.status) ? msg.status : "online";
        const watchCsv = packWatchCsv(msg.watch);
        const watchList = parseWatchCsv(watchCsv);

        const device = DEVICE_ID_RE.test(String(msg.device || "")) ? String(msg.device) : "";
        const deviceCount = device ? this.registerDevice(uin, device, now) : 0;

        const prevPublic = this.computePublicPresenceForUin(uin, { excludeWs: ws });
        const newAtt = {
          authed: true,
          mode: "citizen",
          id: uin,
          signPub: acc.sign_pub,
          isBot: Boolean(acc.is_bot),
          device,
          ipHash: att.ipHash || "local",
          status,
          statusText: String(msg.statusText || "").slice(0, 60),
          plazaVisible: Boolean(msg.plazaVisible),
          plazaNick: String(msg.plazaNick || "").trim().slice(0, 24),
          plazaTags: Array.isArray(msg.plazaTags)
            ? msg.plazaTags.map((t) => String(t || "").trim().slice(0, 14)).filter(Boolean).slice(0, 4)
            : [],
          watchCsv
        };
        ws.serializeAttachment(newAtt);
        const nextPublic = this.computePublicPresenceForUin(uin);

        const pMap = this.getLivePresenceMap();
        const watchedPresence = {};
        for (const w of watchList) {
          const live = pMap.get(w);
          watchedPresence[w] = {
            status: live ? live.status : "offline",
            statusText: live ? live.statusText : ""
          };
        }

        ws.send(
          JSON.stringify({
            type: "auth-ok",
            id: uin,
            mode: "citizen",
            devices: deviceCount,
            watchedPresence
          })
        );
        if (deviceCount > 1) {
          for (const s of this.ctx.getWebSockets()) {
            const a = s.deserializeAttachment();
            if (s !== ws && a?.authed && a.mode === "citizen" && a.id === uin && a.device && a.device !== device) {
              try {
                s.send(JSON.stringify({ type: "devices", count: deviceCount }));
              } catch {
                // Ignore
              }
            }
          }
        }

        const cutoff = now - MAILBOX_TTL_MS;
        this.sql.exec(`DELETE FROM sealed_mailbox WHERE created_at < ?`, cutoff);
        const queued = this.sql.exec(
          `SELECT id, seal_json, created_at FROM sealed_mailbox WHERE to_uin = ? AND (device = '' OR device = ?) ORDER BY id ASC`,
          uin,
          device
        ).toArray();
        if (queued.length > 0) {
          for (const row of queued) {
            try {
              ws.send(
                JSON.stringify({
                  type: "sealed",
                  mailboxId: row.id,
                  seal: JSON.parse(row.seal_json),
                  queuedAt: row.created_at
                })
              );
            } catch {
              break;
            }
          }
        }

        this.broadcastPresenceDiff(uin, prevPublic, nextPublic);
        return;
      }

      if (msg.mode === "guest") {
        const guestId = String(msg.id || "").trim();
        const signPub = String(msg.signPub || "").trim();
        const encPub = String(msg.encPub || "").trim();
        const targetUin = String(msg.targetUin || "").trim();

        if (classifyPeerId(guestId) !== "guest" || !(await validatePublicKeyPair(signPub, encPub))) {
          ws.send(JSON.stringify({ type: "error", error: "臨時訪客編號或公鑰格式無效" }));
          ws.close(4002, "bad_guest");
          return;
        }

        const expectedGuestId = await deriveGuestIdFromSignPub(signPub);
        if (guestId !== expectedGuestId) {
          ws.send(JSON.stringify({ type: "error", error: "訪客編號與公鑰雜湊不符" }));
          ws.close(4002, "guest_id_mismatch");
          return;
        }

        // Only reveal public presence to guests if target is a public node/bot; never leak invisible citizen presence!
        const targetAcc = this.getPublicAccountRecord(targetUin, null, false);
        if (!targetAcc) {
          ws.send(JSON.stringify({ type: "error", error: `目標門牌 #${targetUin} 不存在` }));
          ws.close(4004, "unknown_target");
          return;
        }

        const ok = await verifyText(`ws-auth:guest:${guestId}:${att.nonce}`, String(msg.sig || ""), signPub);
        if (!ok) {
          ws.send(JSON.stringify({ type: "error", error: "訪客簽章驗證失敗" }));
          ws.close(4001, "bad_sig");
          return;
        }

        // Anti-guest-flood protection (R3 Medium #6): prevent spawning dozens of fake guest IDs to drown a user's roster
        const now = Date.now();
        this.sql.exec(`DELETE FROM guest_conn_log WHERE created_at < ?`, now - 60 * 60 * 1000);
        const guestIpHash = att.ipHash || "local";
        const alreadyKnownGuest = this.sql.exec(
          `SELECT 1 FROM guest_conn_log WHERE guest_id = ? AND target_uin = ? AND created_at > ? LIMIT 1`,
          guestId,
          targetUin,
          now - 60 * 60 * 1000
        ).toArray()[0];

        if (!alreadyKnownGuest) {
          const isPublicTarget = Boolean(targetAcc.isBot || targetAcc.publicProfile);
          const perIpCap = isPublicTarget
            ? MAX_GUEST_SESSIONS_PER_IP_PUBLIC_10M
            : MAX_GUEST_SESSIONS_PER_IP_PRIVATE_10M;

          if (guestIpHash !== "local") {
            const perIpRecent =
              this.sql.exec(
                `SELECT COUNT(DISTINCT guest_id) AS c FROM guest_conn_log WHERE ip_hash = ? AND target_uin = ? AND created_at > ?`,
                guestIpHash,
                targetUin,
                now - 10 * 60 * 1000
              ).toArray()[0]?.c || 0;
            if (Number(perIpRecent) >= perIpCap) {
              ws.send(JSON.stringify({ type: "error", error: "此網路短時間內建立的臨時訪客數已達上限，請稍候再試或免費領取正式門牌" }));
              ws.close(4029, "guest_rate_limit");
              return;
            }
          }
          if (!isPublicTarget) {
            const perTargetMinute =
              this.sql.exec(
                `SELECT COUNT(DISTINCT guest_id) AS c FROM guest_conn_log WHERE target_uin = ? AND created_at > ?`,
                targetUin,
                now - 60 * 1000
              ).toArray()[0]?.c || 0;
            if (Number(perTargetMinute) >= MAX_GUEST_SESSIONS_PER_CITIZEN_1M) {
              ws.send(JSON.stringify({ type: "error", error: "此門牌目前同時湧入較多臨時訪客，請稍候一分鐘再試" }));
              ws.close(4029, "target_guest_busy");
              return;
            }
          }
          this.sql.exec(
            `INSERT INTO guest_conn_log (ip_hash, target_uin, guest_id, created_at) VALUES (?, ?, ?, ?)`,
            guestIpHash,
            targetUin,
            guestId,
            now
          );
          await this.scheduleCleanupAlarm(15 * 60 * 1000);
        }

        ws.serializeAttachment({
          authed: true,
          mode: "guest",
          id: guestId,
          ipHash: att.ipHash || "local",
          signPub,
          encPub,
          targetUin
        });

        ws.send(
          JSON.stringify({
            type: "auth-ok",
            id: guestId,
            mode: "guest",
            targetAccount: targetAcc,
            watchedPresence: {
              [targetUin]: { status: targetAcc.status, statusText: targetAcc.statusText }
            }
          })
        );
        return;
      }

      ws.send(JSON.stringify({ type: "error", error: "不支援的驗證模式" }));
      return;
    }

    if (att.mode === "link-host" || att.mode === "link-join") {
      this.handleLinkFrame(ws, msg, att, typeof rawMessage === "string" ? rawMessage.length : rawMessage.byteLength);
      return;
    }

    // Authenticated operations
    if (msg.type === "mailbox-ack" && att.mode === "citizen") {
      const ids = Array.isArray(msg.ids)
        ? msg.ids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100)
        : [];
      for (const id of ids) {
        this.sql.exec(`DELETE FROM sealed_mailbox WHERE to_uin = ? AND id = ?`, att.id, id);
      }
      return;
    }

    if (msg.type === "presence" && att.mode === "citizen") {
      const prevPublic = this.computePublicPresenceForUin(att.id);
      if (VALID_STATUSES.has(msg.status)) att.status = msg.status;
      if (typeof msg.statusText === "string") att.statusText = msg.statusText.slice(0, 60);
      if (typeof msg.plazaVisible === "boolean") att.plazaVisible = msg.plazaVisible;
      if (typeof msg.plazaNick === "string") att.plazaNick = msg.plazaNick.trim().slice(0, 24);
      if (Array.isArray(msg.plazaTags)) {
        att.plazaTags = msg.plazaTags.map((t) => String(t || "").trim().slice(0, 14)).filter(Boolean).slice(0, 4);
      }
      ws.serializeAttachment(att);
      const nextPublic = this.computePublicPresenceForUin(att.id);
      this.broadcastPresenceDiff(att.id, prevPublic, nextPublic);
      return;
    }

    // 畫面有沒有在看（分頁在背景、手機鎖屏都算沒在看）。只用來決定要不要補發推播，不對外公開
    if (msg.type === "visibility" && att.mode === "citizen") {
      att.hidden = Boolean(msg.hidden);
      ws.serializeAttachment(att);
      return;
    }

    if (msg.type === "watch" && att.mode === "citizen") {
      att.watchCsv = packWatchCsv(msg.uins);
      ws.serializeAttachment(att);
      const watchList = parseWatchCsv(att.watchCsv);
      const pMap = this.getLivePresenceMap();
      const watchedPresence = {};
      for (const w of watchList) {
        const live = pMap.get(w);
        watchedPresence[w] = {
          status: live ? live.status : "offline",
          statusText: live ? live.statusText : ""
        };
      }
      ws.send(JSON.stringify({ type: "watch-sync", watchedPresence }));
      return;
    }

    if (msg.type === "relay") {
      if (!this.checkWsRelayRate(ws, att)) {
        ws.send(JSON.stringify({ type: "error", error: "訊息傳送頻率過高，請放慢速度" }));
        if (msg.reqId) {
          ws.send(JSON.stringify({ type: "relay-ack", reqId: msg.reqId, to: String(msg.to || ""), delivered: "rate_limited" }));
        }
        return;
      }

      const to = String(msg.to || "").trim();
      const seal = msg.seal;
      if (
        !classifyPeerId(to) ||
        !seal ||
        !/^[A-Za-z0-9_-]{43}$/.test(String(seal.eph || "")) ||
        typeof seal.iv !== "string" ||
        typeof seal.ct !== "string"
      ) {
        ws.send(JSON.stringify({ type: "error", error: "加密信封格式不完整" }));
        return;
      }

      if (att.mode === "guest" && to !== att.targetUin) {
        ws.send(JSON.stringify({ type: "error", error: "臨時訪客僅能與指定門牌號碼對話，請先領取正式門牌號碼" }));
        return;
      }

      const sealStr = JSON.stringify({ eph: seal.eph, iv: seal.iv, ct: seal.ct });
      if (sealStr.length > MAX_SEAL_CHARS) {
        ws.send(JSON.stringify({ type: "error", error: "加密封包超過中繼上限（512KB），較大檔案請於熟人分層透過 P2P 直連傳送（最高 25MB）" }));
        if (msg.reqId) {
          ws.send(JSON.stringify({ type: "relay-ack", reqId: msg.reqId, to, delivered: "too_large" }));
        }
        return;
      }

      // 同一門牌的裝置互相同步：只送給自己的其他裝置，不在線的那台暫存加密副本
      if (att.mode === "citizen" && att.device && to === att.id) {
        const selfFrame = JSON.stringify({ type: "sealed", seal: { eph: seal.eph, iv: seal.iv, ct: seal.ct } });
        for (const s of this.ctx.getWebSockets()) {
          if (typeof s.readyState === "number" && s.readyState !== 1) continue;
          const a = s.deserializeAttachment();
          if (a?.authed && a.mode === "citizen" && a.id === to && a.device && a.device !== att.device) {
            try {
              s.send(selfFrame);
            } catch {
              // Ignore
            }
          }
        }
        if (!msg.ephemeral) {
          const selfTag = await this.hashSenderRecipientPair(to, to);
          const n = this.queueCopiesForAbsentDevices(to, sealStr, selfTag, {
            skip: [att.device],
            perSenderCap: MAX_COPIES_PER_DEVICE
          });
          if (n > 0) await this.scheduleCleanupAlarm(15 * 60 * 1000);
        }
        return;
      }

      // Check recipient's PUBLIC visibility BEFORE deciding ACK & quota (prevents invisible-presence oracle Fix R2 High #2 + R3 Low #7 + R4 Medium #2!)
      const pMap = this.getLivePresenceMap();
      const targetLive = pMap.get(to);
      const isTargetInvisible = targetLive?.rawStatus === "invisible";

      // R4 Medium #2: Verify optional Ed25519-signed `vipPass` capability token granted by an invisible user
      // inside encrypted `presence-direct` specifically to an online Close Friend (zero stored friend list on server!).
      let hasValidVipPass = false;
      if (
        att.mode === "citizen" &&
        isTargetInvisible &&
        msg.vipPass &&
        typeof msg.vipPass === "object" &&
        typeof msg.vipPass.sig === "string"
      ) {
        const exp = Number(msg.vipPass.exp || 0);
        const now = Date.now();
        if (exp > now && exp <= now + 24 * 60 * 60 * 1000) {
          const targetRow = this.sql.exec(`SELECT sign_pub FROM accounts WHERE uin = ?`, to).toArray()[0];
          if (targetRow?.sign_pub) {
            hasValidVipPass = await verifyText(
              `vip-relay:${to}:${att.id}:${exp}`,
              msg.vipPass.sig,
              targetRow.sign_pub
            );
          }
        }
      }

      const viaGroup = await this.hasValidGroupPass(att, to, msg, sealStr.length);
      const mailTag = async () => `${viaGroup ? GROUP_TAG : ""}${await this.hashSenderRecipientPair(att.id, to)}`;
      const refuse = (reason) => {
        if (msg.reqId) ws.send(JSON.stringify({ type: "relay-ack", reqId: msg.reqId, to, delivered: reason }));
      };
      // 隱身的人雖然馬上收得到，額度照離線信箱算，寄件人看到的回應才會跟真離線一樣
      let charged = false;
      if (
        att.mode === "citizen" &&
        isTargetInvisible &&
        !hasValidVipPass &&
        !msg.ephemeral &&
        classifyPeerId(to) === "citizen"
      ) {
        const now = Date.now();
        const pairTag = await mailTag();
        const refusal = this.offlineMailRefusal(to, pairTag, sealStr.length, now);
        if (refusal) return refuse(refusal);
        this.chargeOfflineMail(to, pairTag, sealStr.length, now);
        charged = true;
        await this.scheduleCleanupAlarm(15 * 60 * 1000);
      }

      let deliveredLive = false;
      let deliveredVisible = false;
      const outFrame = JSON.stringify({
        type: "sealed",
        seal: { eph: seal.eph, iv: seal.iv, ct: seal.ct }
      });

      for (const peerWs of this.ctx.getWebSockets()) {
        if (typeof peerWs.readyState === "number" && peerWs.readyState !== 1) continue;
        const peerAtt = peerWs.deserializeAttachment();
        if (peerAtt && peerAtt.authed && peerAtt.id === to) {
          if (peerAtt.mode === "guest" && att.id !== peerAtt.targetUin) {
            continue;
          }
          try {
            peerWs.send(outFrame);
            deliveredLive = true;
            if (!peerAtt.hidden) deliveredVisible = true;
          } catch {
            // Ignore
          }
        }
      }

      // 官方雲端 AI（#100 客服與 AI 角色）自動應答；#100 有外部 WebSocket 連線時由外部接手
      const houseBot = this.houseBots.get(to);
      if (!deliveredLive && houseBot?.isActiveFallback()) {
        deliveredLive = true;
        this.ctx.waitUntil(
          houseBot.handleIncomingSeal({ eph: seal.eph, iv: seal.iv, ct: seal.ct }, { id: att.id, ipHash: att.ipHash || "local" })
        );
      }

      // Anti-Oracle ACK Rules (Re-Audit High #2):
      // 1. Temporary Guests ALWAYS receive identical `delivered: "accepted"` whether target is online, invisible, or offline!
      // 2. When target is INVISIBLE, Citizens receive the EXACT SAME ack as if target were offline (`"queued"` for non-ephemeral, `"dropped"` for ephemeral) while message still delivers silently in background!
      if (deliveredLive) {
        // 連著線但沒有任何一台正在看畫面（手機滑到背景、分頁沒在前景）：訊息照送，另外補一則推播
        if (!deliveredVisible && !msg.ephemeral && classifyPeerId(to) === "citizen" && !houseBot) {
          this.ctx.waitUntil(
            this.triggerWakePushForUin(to, {
              source: att.mode === "guest" ? "guest" : "citizen",
              allowLocalLoopback: (att.ipHash || "local") === "local"
            })
          );
        }
        if (att.mode === "citizen" && classifyPeerId(to) === "citizen") await this.releaseAnsweredSlots(att.id, to);
        if (!msg.ephemeral && att.mode === "citizen" && classifyPeerId(to) === "citizen" && this.getDeviceIds(to).length > 1) {
          const copyTag = await mailTag();
          if (this.queueCopiesForAbsentDevices(to, sealStr, copyTag, viaGroup ? { perSenderCap: MAX_GROUP_PER_SENDER } : {}) > 0) {
            await this.scheduleCleanupAlarm(15 * 60 * 1000);
          }
        }
        if (msg.reqId) {
          let ackStatus = "live";
          if (att.mode === "guest") {
            ackStatus = "accepted";
          } else if (isTargetInvisible && !hasValidVipPass) {
            ackStatus = msg.ephemeral ? "dropped" : "queued";
          }
          ws.send(JSON.stringify({ type: "relay-ack", reqId: msg.reqId, to, delivered: ackStatus }));
        }
        return;
      }

      // Recipient is truly offline:
      const isLoopbackWs = (att.ipHash || "local") === "local";
      if (att.mode === "guest") {
        // Guests never write to offline mailbox AND receive indistinguishable `"accepted"` so they cannot probe presence!
        // Only trigger guest wake push if recipient explicitly opted in (`allow_guest_wake = 1`) with 10-min atomic cooldown.
        if (!msg.ephemeral && classifyPeerId(to) === "citizen") {
          this.ctx.waitUntil(
            this.triggerWakePushForUin(to, { source: "guest", allowLocalLoopback: isLoopbackWs })
          );
        }
        if (msg.reqId) {
          ws.send(JSON.stringify({ type: "relay-ack", reqId: msg.reqId, to, delivered: "accepted" }));
        }
        return;
      }

      // Hibernation-safe SQLite Offline Mailbox & Per-Sender Quota (Re-Audit Medium #3):
      if (!msg.ephemeral && att.mode === "citizen" && classifyPeerId(to) === "citizen") {
        const exists = this.sql.exec(`SELECT 1 FROM accounts WHERE uin = ?`, to).toArray()[0];
        if (exists) {
          const now = Date.now();
          const pairTag = await mailTag();
          if (!charged) {
            const refusal = this.offlineMailRefusal(to, pairTag, sealStr.length, now);
            if (refusal) return refuse(refusal);
            this.chargeOfflineMail(to, pairTag, sealStr.length, now);
          }
          // 多裝置時正本指定給最近上線的那台，其餘裝置各存一份副本；單一裝置維持不指定
          const toDevices = this.getDeviceIds(to);
          const primaryDevice = toDevices.length > 1 ? toDevices[0] : "";
          this.sql.exec(
            `INSERT INTO sealed_mailbox (to_uin, pair_tag, seal_json, created_at, device, is_copy) VALUES (?, ?, ?, ?, ?, 0)`,
            to,
            pairTag,
            sealStr,
            now,
            primaryDevice
          );
          if (primaryDevice) {
            this.queueCopiesForAbsentDevices(to, sealStr, pairTag, {
              skip: [primaryDevice],
              ...(viaGroup ? { perSenderCap: MAX_GROUP_PER_SENDER } : {})
            });
          }
          await this.releaseAnsweredSlots(att.id, to);
          await this.scheduleCleanupAlarm(15 * 60 * 1000);
          this.ctx.waitUntil(
            this.triggerWakePushForUin(to, { source: "citizen", allowLocalLoopback: isLoopbackWs })
          );

          if (msg.reqId) {
            ws.send(JSON.stringify({ type: "relay-ack", reqId: msg.reqId, to, delivered: "queued" }));
          }
          return;
        }
      }

      if (msg.reqId) {
        ws.send(JSON.stringify({ type: "relay-ack", reqId: msg.reqId, to, delivered: "dropped" }));
      }
    }
  }

  handleCitizenDisconnect(ws) {
    const att = ws.deserializeAttachment();
    if (att && att.authed && att.mode === "citizen" && att.id) {
      const closingSnapshot = { ...att };
      try {
        ws.serializeAttachment({ ...att, authed: false });
      } catch {
        // Ignore if attachment is frozen after close
      }
      const prevPublic = this.computePublicPresenceForUin(closingSnapshot.id, {
        excludeWs: ws,
        includeClosingAtt: closingSnapshot
      });
      const nextPublic = this.computePublicPresenceForUin(closingSnapshot.id, {
        excludeWs: ws
      });
      this.broadcastPresenceDiff(closingSnapshot.id, prevPublic, nextPublic, ws);
    }
  }

  async webSocketClose(ws, code, reason) {
    this.handleLinkDisconnect(ws);
    this.handleCitizenDisconnect(ws);
    try {
      ws.close(code, reason || "closed");
    } catch {
      // Ignore
    }
  }

  async webSocketError(ws) {
    this.handleLinkDisconnect(ws);
    this.handleCitizenDisconnect(ws);
    try {
      ws.close(1011, "ws_error");
    } catch {
      // Ignore
    }
  }
}

export default {
  async scheduled(_event, env) {
    const { posted, chatted } = await env.TCQ_HUB.get(env.TCQ_HUB.idFromName("TCQ_GLOBAL_V1")).runChannels();
    if (posted.length) console.log("[channels] 已發文", posted.join(","));
    if (chatted) console.log("[banter] 新的一串，貼文", chatted);
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    // 明文 http 進來的一律轉到 https。本機測試站也自稱 tcq.tw，靠來源位址分辨，不轉
    const visitorIp = request.headers.get("cf-connecting-ip")?.trim() || "";
    const plainHttp = url.protocol === "http:" && visitorIp !== "" && visitorIp !== "127.0.0.1" && visitorIp !== "::1";
    if (url.hostname === "www.tcq.tw" || plainHttp) {
      url.hostname = "tcq.tw";
      url.protocol = "https:";
      return Response.redirect(url.toString(), 301);
    }
    const path = url.pathname;

    if (path.startsWith("/api/") && Number(request.headers.get("content-length") || 0) > MAX_API_BODY_BYTES) {
      return withSecurityHeaders(Response.json({ ok: false, error: "請求內容太大" }, { status: 413 }));
    }
    if (path === "/ws" || path.startsWith("/api/")) {
      const id = env.TCQ_HUB.idFromName("TCQ_GLOBAL_V1");
      const stub = env.TCQ_HUB.get(id);
      return stub.fetch(request);
    }

    const embedMatch = path.match(/^\/embed\/(\d{1,9})$/);
    if (embedMatch && request.method === "GET") {
      const hosts = Object.hasOwn(EMBED_HOSTS, embedMatch[1]) ? EMBED_HOSTS[embedMatch[1]] : null;
      if (!hosts) return withSecurityHeaders(new Response("Not found", { status: 404 }));
      // EMBED_TEST_ORIGIN 只在本機測試用 --var 帶入，正式站不設
      const ancestors = env.EMBED_TEST_ORIGIN ? [...hosts, env.EMBED_TEST_ORIGIN] : hosts;
      const page = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url)));
      const html = (await page.text())
        .replace("<body>", '<body class="is-embed">')
        .replace(/\s*<link rel="canonical"[^>]*>/, "")
        .replace("</head>", `<meta name="robots" content="noindex"><meta name="tcq-embed-hosts" content="${ancestors.join(" ")}"></head>`);
      return withEmbedHeaders(
        new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } }),
        ancestors
      );
    }

    const uinMatch = path.match(/^\/(\d{1,9})\/?$/);
    if (uinMatch && request.method === "GET") {
      const targetUin = uinMatch[1];
      const assetRes = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url)));
      let html = await assetRes.text();

      try {
        const id = env.TCQ_HUB.idFromName("TCQ_GLOBAL_V1");
        const stub = env.TCQ_HUB.get(id);
        const lookupRes = await stub.fetch(new Request(new URL(`/api/lookup/${targetUin}`, request.url)));
        if (lookupRes.ok) {
          const data = await lookupRes.json();
          const nick = data.account?.publicProfile?.nick;
          const bio = data.account?.publicProfile?.bio || "點開網址免註冊，直接建立端對端加密對話";
          const title = nick ? `TCQ #${targetUin} · ${nick}` : `TCQ #${targetUin} — 端對端加密直連`;
          const safeTitle = escapeHtml(title);
          const safeBio = escapeHtml(bio);
          html = html
            .replace(/<title>.*?<\/title>/, () => `<title>${safeTitle}</title>`)
            .replace(
              /<meta property="og:title" content="[^"]*">/,
              () => `<meta property="og:title" content="${safeTitle}">`
            )
            .replace(
              /<meta property="og:description" content="[^"]*">/,
              () => `<meta property="og:description" content="${safeBio}">`
            );
        }
      } catch {
        // Fallback
      }

      return notIndexed(html);
    }

    const res = await env.ASSETS.fetch(request);
    if (res.status === 404 && request.method === "GET" && !path.includes(".")) {
      const spaRes = await env.ASSETS.fetch(new Request(new URL("/index.html", request.url)));
      return notIndexed(await spaRes.text());
    }
    return withSecurityHeaders(res);
  }
};
