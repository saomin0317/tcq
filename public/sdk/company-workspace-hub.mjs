#!/usr/bin/env node
/**
 * @license MIT
 * Copyright (c) 2026 Satsuma Creative (薩摩創意) · https://tcq.tw
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files to use, copy, modify,
 * merge, publish, distribute, sublicense, and/or sell copies of the Software.
 */

/**
 * TCQ — 公司自架 Slack 式多頻道工作區節點套件（Company Workspace Hub, Hardened v2）
 *
 * 架構與資安強化：
 * 1. 零外部 npm 相依：採用 Node.js v22.5+ 原生內建 `node:sqlite`（DatabaseSync）與 `TcqBot` 端對端加密核心。
 * 2. 官方平台零儲存負擔：頻道結構、成員名單與共用歷史對話保存於公司自家主機本地 SQLite（檔案權限 0600），
 *    網路同步全程對每位成員以各自 X25519 公鑰點對點密封加密，TCQ 官方中繼伺服器零留存。
 * 3. 可靠節流重送佇列（Fix Audit #3）：內建滑動視窗發送速率控制與 `relay-ack` 檢查，遇 `rate_limited` 自動指數退避重送，多人高頻群播零掉包。
 * 4. 離職封鎖與通行碼作廢（Fix Audit #4 & #5）：移除成員自動寫入 `revoked_members` 阻絕持舊通行碼回鍋；支援 `/token revoke`、誠實檢查 owner 移除保護與 `/transfer-owner`。
 * 5. 防暱稱冒充（Fix Audit #15）：禁止成員暱稱夾帶 `#`、冒用創始人／管理員頭銜或與他人重名，且不再隨來訊封包自報暱稱靜默覆寫。
 */

import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { mkdir, chmod } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { TcqBot } from "./tcq-bot-sdk.mjs";
import { randomId, classifyPeerId } from "./crypto.mjs";

const CHANNEL_NAME_RE = /^[a-z0-9\u4e00-\u9fff][a-z0-9\u4e00-\u9fff_-]{0,23}$/i;
// 子字串保留頭銜（一般成員自助取名不可包含）
const SUBSTR_OWNER_WORDS_RE =
  /(創始人|創辦人|老闆|老板|官方|系統公告|負責人|執行長|總經理|董事長|owner|founder|official)/i;
const SUBSTR_ADMIN_WORDS_RE = /(管理員|版主|巡管|admin|moderator|sysop)/i;
// 完整等值才攔截之短縮寫與通用職稱（避免誤殺 Victor、Hector、Cooper、Cook、「客服小美」、「王主管」等正常姓名）
const EXACT_OWNER_WORDS_RE = /^(ceo|cto|cfo|coo|boss|tcq|系統|客服|support|system)$/i;
const EXACT_ADMIN_WORDS_RE = /^(管理|主管|manager|mod)$/i;

const HOMOGLYPH_MAP = {
  "о": "o",
  "а": "a",
  "е": "e",
  "і": "i",
  "с": "c",
  "р": "p",
  "м": "m",
  "н": "h",
  "к": "k",
  "т": "t",
  "в": "b",
  "х": "x",
  "у": "y",
  "ο": "o",
  "α": "a",
  "ε": "e",
  "ι": "i",
  "κ": "k",
  "τ": "t"
};

const OUTBOUND_WINDOW_MS = 1000;
const OUTBOUND_MAX_PER_WINDOW = 55;
const MAX_SEND_RETRIES = 4;
const NON_MEMBER_REPLY_COOLDOWN_MS = 30 * 1000;
const WORKSPACE_MAX_FILE_BYTES = 512 * 1024;
const WORKSPACE_MAX_FILE_B64_CHARS = Math.ceil(WORKSPACE_MAX_FILE_BYTES / 3) * 4 + 64;
const WORKSPACE_INLINE_HISTORY_B64_BUDGET = 450 * 1024;
const BASE64_CLEAN_RE = /^[A-Za-z0-9+/=_-]+$/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseIncomingWorkspaceFile(rawBody) {
  if (!rawBody || typeof rawBody !== "object") {
    return { ok: false, error: "附件格式無效，請重新選擇照片或檔案。" };
  }
  const rawB64 = String(rawBody.dataB64 || "").replace(/\s+/g, "");
  if (!rawB64) {
    return { ok: false, error: "附件內容為空，請重新選擇照片或檔案。" };
  }
  const pad = rawB64.endsWith("==") ? 2 : rawB64.endsWith("=") ? 1 : 0;
  const byteLen = Math.floor((rawB64.length * 3) / 4) - pad;
  if (rawB64.length > WORKSPACE_MAX_FILE_B64_CHARS || byteLen > WORKSPACE_MAX_FILE_BYTES) {
    return {
      ok: false,
      error:
        "工作區頻道單檔上限為 512 KB（手機大照片於網頁端會自動壓縮後送出）；超過 512 KB 的大型原檔請改用同事間一對一 P2P 直連傳送（上限 25 MB）。"
    };
  }
  if (!BASE64_CLEAN_RE.test(rawB64) || byteLen <= 0) {
    return { ok: false, error: "附件編碼格式無效，無法同步至工作區頻道。" };
  }
  const name =
    String(rawBody.name || "attachment")
      .replace(/[\p{C}]/gu, "")
      .trim()
      .slice(0, 120) || "attachment";
  const mime =
    String(rawBody.mime || "application/octet-stream")
      .replace(/[\p{C}]/gu, "")
      .trim()
      .slice(0, 80) || "application/octet-stream";
  return {
    ok: true,
    file: {
      name,
      mime,
      size: byteLen,
      dataB64: rawB64
    }
  };
}

function foldNickForAntiSpoof(raw) {
  const nfkc = String(raw || "").normalize("NFKC").toLowerCase();
  let mapped = "";
  for (const ch of nfkc) {
    mapped += HOMOGLYPH_MAP[ch] || ch;
  }
  return mapped.replace(/[\s\p{C}\p{P}\p{S}_-]+/gu, "");
}

function foldLeetSpeak(folded) {
  return String(folded || "")
    .replace(/0/g, "o")
    .replace(/1/g, "i")
    .replace(/3/g, "e")
    .replace(/4/g, "a")
    .replace(/5/g, "s")
    .replace(/@/g, "a")
    .replace(/\$/g, "s")
    .replace(/!/g, "i");
}

export function isNickReservedForRole(rawNick, role = "member") {
  const folded = foldNickForAntiSpoof(rawNick);
  if (!folded) return false;
  const leet = foldLeetSpeak(folded);
  if (
    role !== "owner" &&
    (SUBSTR_OWNER_WORDS_RE.test(folded) ||
      SUBSTR_OWNER_WORDS_RE.test(leet) ||
      EXACT_OWNER_WORDS_RE.test(folded) ||
      EXACT_OWNER_WORDS_RE.test(leet))
  ) {
    return true;
  }
  if (
    role === "member" &&
    (SUBSTR_ADMIN_WORDS_RE.test(folded) ||
      SUBSTR_ADMIN_WORDS_RE.test(leet) ||
      EXACT_ADMIN_WORDS_RE.test(folded) ||
      EXACT_ADMIN_WORDS_RE.test(leet))
  ) {
    return true;
  }
  return false;
}

function normalizeChannelName(raw) {
  const s = String(raw || "")
    .trim()
    .replace(/^#+/, "")
    .toLowerCase();
  if (!CHANNEL_NAME_RE.test(s)) return null;
  return s;
}

function generateJoinToken(prefix = "JOIN") {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let p1 = "";
  let p2 = "";
  for (let i = 0; i < 4; i++) p1 += alphabet[bytes[i] % alphabet.length];
  for (let i = 4; i < 8; i++) p2 += alphabet[bytes[i] % alphabet.length];
  return `${prefix}-${p1}-${p2}`;
}

export function sanitizeMemberNick(
  rawNick,
  uin,
  role = "member",
  existingMembers = [],
  { skipReservedCheck = false } = {}
) {
  // 剝除所有 #、控制字元與零寬／隱形格式字元，並以 NFKC＋去空白＋Leet／同形字折疊阻絕「創 始 人」、「創\u200b始人」、「Ｏwner」、「0wner」等繞過
  let cleaned = String(rawNick || "")
    .normalize("NFKC")
    .replace(/[#\p{C}\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 20);

  if (!skipReservedCheck && isNickReservedForRole(cleaned, role)) {
    cleaned = "";
  }
  if (!cleaned) {
    cleaned = role === "owner" ? `負責人-${uin}` : `成員-${uin}`;
  }

  // 防止與其他不同門牌之既有成員重名（以去空白與同形字折疊後比對，阻絕「小 芸」冒充「小芸」）
  const targetFolded = foldNickForAntiSpoof(cleaned);
  const conflict = existingMembers.some(
    (m) =>
      String(m.uin) !== String(uin) &&
      (String(m.nick).toLowerCase() === cleaned.toLowerCase() ||
        (targetFolded && foldNickForAntiSpoof(m.nick) === targetFolded))
  );
  if (conflict) {
    cleaned = `${cleaned.slice(0, 14)}(${uin})`;
  }
  return cleaned;
}

export class CompanyWorkspaceHub {
  constructor(options = {}) {
    this.workspaceName = String(options.workspaceName || "公司私密工作區").trim().slice(0, 32);
    this.dbPath = options.dbPath || ".tcq-workspace.sqlite";
    this.initialOwnerUin = options.ownerUin ? String(options.ownerUin).replace(/^#/, "").trim() : "";
    this.publicListing = Boolean(options.publicListing);

    this.db = null;
    this.bootstrapOwnerToken = null;
    this._stopped = false;

    // 節流重送佇列狀態與外人防洗版冷卻
    this._outboundQueue = [];
    this._drainingQueue = false;
    this._sentTimestamps = [];
    this._nonMemberReplyCooldown = new Map();

    this.bot = new TcqBot({
      serverUrl: options.serverUrl || "https://tcq.tw",
      keyFile: options.keyFile === undefined ? ".tcq-workspace-identity.json" : options.keyFile,
      desiredUin: options.desiredUin || "",
      inviteCode: options.inviteCode || "",
      isBot: true,
      profile: this.publicListing
        ? {
            nick: this.workspaceName,
            bio: "自架端對端加密多頻道工作區節點（需成員通行碼）",
            tags: ["工作區", "多頻道"]
          }
        : null,
      status: "online",
      statusText: `${this.workspaceName} · 多頻道同步在線`,
      autoReconnect: options.autoReconnect !== undefined ? options.autoReconnect : true
    });

    this._bindBotEvents();
  }

  get uin() {
    return this.bot.uin;
  }

  async _initDatabase() {
    if (this.db) return;
    if (this.dbPath !== ":memory:") {
      const abs = path.resolve(this.dbPath);
      await mkdir(path.dirname(abs), { recursive: true });
      this.db = new DatabaseSync(abs);
      try {
        await chmod(abs, 0o600);
      } catch {
        // ignore on Windows
      }
    } else {
      this.db = new DatabaseSync(":memory:");
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        name TEXT PRIMARY KEY,
        topic TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL DEFAULT 'system',
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS members (
        uin TEXT PRIMARY KEY,
        nick TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'member',
        active_channel TEXT NOT NULL DEFAULT 'general',
        joined_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revoked_members (
        uin TEXT PRIMARY KEY,
        revoked_by TEXT NOT NULL DEFAULT 'system',
        revoked_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        sender_uin TEXT NOT NULL,
        sender_nick TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'text',
        text TEXT NOT NULL,
        file_json TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ws_msg_ch ON messages(channel, created_at);
      CREATE TABLE IF NOT EXISTS join_tokens (
        token TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'member',
        max_uses INTEGER NOT NULL DEFAULT 1,
        used_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT 'system',
        expires_at INTEGER NOT NULL
      );
    `);

    try {
      this.db.exec(`ALTER TABLE messages ADD COLUMN file_json TEXT`);
    } catch {
      // Column already exists
    }

    const now = Date.now();
    const chCount = this.db.prepare(`SELECT COUNT(*) AS c FROM channels`).get()?.c || 0;
    if (Number(chCount) === 0) {
      const insCh = this.db.prepare(
        `INSERT INTO channels (name, topic, created_by, archived, created_at) VALUES (?, ?, 'system', 0, ?)`
      );
      insCh.run("general", "全公司公告與日常同步", now);
      insCh.run("engineering", "產品研發與技術討論", now);
      insCh.run("random", "茶水間與輕鬆閒聊", now);

      this._insertMessage({
        channel: "general",
        senderUin: "system",
        senderNick: "系統公告",
        kind: "system",
        text: `歡迎來到「${this.workspaceName}」！頻道歷史儲存於公司自家主機本地資料庫（權限 0600，官方平台零留存），網路同步全程經各成員公鑰端對端密封加密。`,
        pinned: 1,
        ts: now
      });
    }

    if (this.initialOwnerUin && classifyPeerId(this.initialOwnerUin) === "citizen") {
      const existing = this.getMember(this.initialOwnerUin);
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO members (uin, nick, role, active_channel, joined_at) VALUES (?, ?, 'owner', 'general', ?)`
          )
          .run(this.initialOwnerUin, `負責人-${this.initialOwnerUin}`, now);
      }
    }

    const ownerCount =
      this.db.prepare(`SELECT COUNT(*) AS c FROM members WHERE role = 'owner'`).get()?.c || 0;
    if (Number(ownerCount) === 0) {
      const existingTok = this.db
        .prepare(
          `SELECT token FROM join_tokens WHERE role = 'owner' AND used_count < max_uses AND expires_at > ? LIMIT 1`
        )
        .get(now);
      if (existingTok?.token) {
        this.bootstrapOwnerToken = existingTok.token;
      } else {
        this.bootstrapOwnerToken = this.mintJoinToken({
          role: "owner",
          maxUses: 1,
          ttlMs: 7 * 24 * 60 * 60 * 1000,
          prefix: "OWNER"
        });
      }
    }
  }

  /**
   * 可靠節流重送佇列：確保多人廣播絕不撞爆每秒速率上限，若遇 rate_limited 自動指數退避重試
   */
  _enqueueSendPacket(toUin, packet, options = {}) {
    if (this._stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const job = {
        toUin,
        packet: {
          ...packet,
          id: packet.id || randomId(10),
          ts: packet.ts || Date.now()
        },
        options,
        lowPriority: Boolean(options.lowPriority),
        attempt: 0,
        resolve
      };
      if (!job.lowPriority) {
        const firstLowIdx = this._outboundQueue.findIndex((q) => q.lowPriority);
        if (firstLowIdx !== -1) {
          this._outboundQueue.splice(firstLowIdx, 0, job);
        } else {
          this._outboundQueue.push(job);
        }
      } else {
        this._outboundQueue.push(job);
      }
      this._drainOutboundQueue();
    });
  }

  async _drainOutboundQueue() {
    if (this._drainingQueue) return;
    this._drainingQueue = true;

    try {
      while (this._outboundQueue.length > 0 && !this._stopped) {
        const now = Date.now();
        this._sentTimestamps = this._sentTimestamps.filter((t) => now - t < OUTBOUND_WINDOW_MS);
        if (this._sentTimestamps.length >= OUTBOUND_MAX_PER_WINDOW) {
          const oldest = this._sentTimestamps[0];
          const waitMs = Math.max(25, OUTBOUND_WINDOW_MS - (now - oldest) + 20);
          await sleep(waitMs);
          continue;
        }

        const job = this._outboundQueue.shift();
        if (!job) break;

        this._sentTimestamps.push(Date.now());
        try {
          const ack = await this.bot.sendPacket(job.toUin, job.packet, {
            ...job.options,
            ephemeral: false,
            awaitAck: true,
            ackTimeoutMs: 6000
          });
          if (ack?.delivered === "rate_limited" && job.attempt < MAX_SEND_RETRIES && !this._stopped) {
            job.attempt += 1;
            await sleep(450 * job.attempt);
            this._outboundQueue.unshift(job);
            continue;
          }
          job.resolve(true);
        } catch (err) {
          if (job.attempt < 2 && !this._stopped && /逾時|rate|連線/.test(String(err?.message || ""))) {
            job.attempt += 1;
            await sleep(400 * job.attempt);
            this._outboundQueue.unshift(job);
            continue;
          }
          job.resolve(false);
        }
      }
    } finally {
      this._drainingQueue = false;
    }
  }

  async _sendNoteQueued(toUin, text, options = {}) {
    return this._enqueueSendPacket(
      toUin,
      {
        kind: "note",
        body: { text: String(text || ""), replyTo: null, actions: [] }
      },
      options
    );
  }

  _canReplyToNonMember(peerId) {
    const now = Date.now();
    const last = this._nonMemberReplyCooldown.get(peerId) || 0;
    if (now - last < NON_MEMBER_REPLY_COOLDOWN_MS) return false;
    this._nonMemberReplyCooldown.set(peerId, now);
    while (this._nonMemberReplyCooldown.size > 500) {
      this._nonMemberReplyCooldown.delete(this._nonMemberReplyCooldown.keys().next().value);
    }
    return true;
  }

  mintJoinToken({
    role = "member",
    maxUses = 5,
    ttlMs = 48 * 60 * 60 * 1000,
    createdBy = "system",
    prefix = "JOIN"
  } = {}) {
    const token = generateJoinToken(prefix);
    const expiresAt = Date.now() + ttlMs;
    this.db
      .prepare(
        `INSERT INTO join_tokens (token, role, max_uses, used_count, created_by, expires_at) VALUES (?, ?, ?, 0, ?, ?)`
      )
      .run(token, role, Math.max(1, Number(maxUses) || 1), createdBy, expiresAt);
    return token;
  }

  isMemberRevoked(uin) {
    const row = this.db
      .prepare(`SELECT 1 FROM revoked_members WHERE uin = ?`)
      .get(String(uin || ""));
    return Boolean(row);
  }

  getMember(uin) {
    return this.db
      .prepare(`SELECT uin, nick, role, active_channel, joined_at FROM members WHERE uin = ?`)
      .get(String(uin || "")) || null;
  }

  listMembers() {
    return this.db
      .prepare(`SELECT uin, nick, role, active_channel, joined_at FROM members ORDER BY joined_at ASC`)
      .all();
  }

  listChannels() {
    return this.db
      .prepare(
        `SELECT c.name, c.topic, c.created_by, c.created_at,
                (SELECT COUNT(*) FROM messages m WHERE m.channel = c.name) AS messageCount
         FROM channels c
         WHERE c.archived = 0
         ORDER BY CASE c.name WHEN 'general' THEN 0 WHEN 'engineering' THEN 1 ELSE 2 END, c.created_at ASC`
      )
      .all();
  }

  getChannelHistory(channelName, limit = 40) {
    const rows = this.db
      .prepare(
        `SELECT id, channel, sender_uin, sender_nick, kind, text, file_json, pinned, created_at
         FROM messages
         WHERE channel = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(channelName, Math.min(Math.max(1, limit), 100));
    return rows.reverse().map((r) => {
      let file = null;
      if (r.file_json) {
        try {
          file = JSON.parse(r.file_json);
        } catch {
          file = null;
        }
      }
      return {
        id: r.id,
        channel: r.channel,
        senderUin: r.sender_uin,
        senderNick: r.sender_nick,
        kind: r.kind,
        text: r.text,
        ...(file ? { file } : {}),
        pinned: Boolean(r.pinned),
        ts: r.created_at
      };
    });
  }

  _insertMessage({
    id = randomId(10),
    channel,
    senderUin,
    senderNick,
    kind = "text",
    text,
    file = null,
    pinned = 0,
    ts = Date.now()
  }) {
    const fileJson = file ? JSON.stringify(file) : null;
    this.db
      .prepare(
        `INSERT INTO messages (id, channel, sender_uin, sender_nick, kind, text, file_json, pinned, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, channel, senderUin, senderNick, kind, text, fileJson, pinned ? 1 : 0, ts);
    return {
      id,
      channel,
      senderUin,
      senderNick,
      kind,
      text,
      ...(file ? { file } : {}),
      pinned: Boolean(pinned),
      ts
    };
  }

  _buildStatePayload(member, channelOverride = null) {
    const channels = this.listChannels();
    const targetCh =
      channelOverride && channels.some((c) => c.name === channelOverride)
        ? channelOverride
        : member.active_channel || "general";
    const members = this.listMembers().map((m) => ({
      uin: m.uin,
      nick: m.nick,
      role: m.role
    }));
    const history = this.getChannelHistory(targetCh, 40);
    return {
      workspaceName: this.workspaceName,
      hubUin: this.bot.uin,
      role: member.role,
      activeChannel: targetCh,
      channels,
      members,
      history
    };
  }

  async _sendWorkspaceState(
    toUin,
    channelOverride = null,
    { knownIds = null, includeHistory = true, includeFiles = true } = {}
  ) {
    const member = this.getMember(toUin);
    if (!member) return;
    const payload = this._buildStatePayload(member, channelOverride);

    if (!includeHistory) {
      await this._enqueueSendPacket(toUin, {
        kind: "workspace-state",
        body: { ...payload, history: [] }
      });
      return;
    }

    const knownSet = new Set(
      Array.isArray(knownIds)
        ? knownIds
            .slice(0, 200)
            .map((x) => String(x || "").trim())
            .filter(Boolean)
        : []
    );

    const missingHistory = payload.history.filter(
      (item) => !knownSet.has(String(item.id)) && (includeFiles || item.kind !== "file")
    );

    // 控制單一 workspace-state 封包內嵌之檔案 Base64 總量，確保絕不超過中繼伺服器 MAX_SEAL_CHARS 上限；
    // 僅回補收件端尚未持有的訊息與照片（knownIds 去重），超出單包預算之檔案再以獨立 workspace-msg (isHistorySync: true) 逐筆補齊。
    let usedB64Chars = 0;
    const keptIds = new Set();
    const deferredFiles = [];
    for (let i = missingHistory.length - 1; i >= 0; i--) {
      const item = missingHistory[i];
      if (item.kind === "file" && item.file?.dataB64) {
        const len = item.file.dataB64.length;
        if (usedB64Chars + len <= WORKSPACE_INLINE_HISTORY_B64_BUDGET) {
          usedB64Chars += len;
          keptIds.add(item.id);
        } else {
          deferredFiles.unshift(item);
        }
      } else {
        keptIds.add(item.id);
      }
    }

    const safePayload = {
      ...payload,
      history:
        deferredFiles.length > 0
          ? missingHistory.filter((h) => keptIds.has(h.id))
          : missingHistory
    };

    await this._enqueueSendPacket(toUin, {
      kind: "workspace-state",
      body: safePayload
    });

    for (const fileItem of deferredFiles) {
      await this._enqueueSendPacket(toUin, {
        kind: "workspace-msg",
        body: {
          ...fileItem,
          isHistorySync: true
        }
      });
    }
  }

  async _broadcastChannelMessage(record) {
    const members = this.listMembers();
    const tasks = members.map((m) =>
      this._enqueueSendPacket(m.uin, {
        kind: "workspace-msg",
        body: record
      })
    );
    await Promise.all(tasks);
  }

  _bindBotEvents() {
    this.bot.on("bot-error", ({ err, context }) => {
      console.error(`[WorkspaceHub:${context}] ${err.message}`);
    });

    this.bot.on("packet", async ({ packet }) => {
      try {
        await this._handlePacket(packet);
      } catch (err) {
        console.error(`[WorkspaceHub:packet] ${err?.message || err}`);
      }
    });
  }

  async _tryRedeemJoinToken(fromUin, nick, rawToken) {
    if (this.isMemberRevoked(fromUin)) {
      return {
        ok: false,
        error: "此門牌先前已被管理員移出工作區，無法憑通行碼自行重新加入；請聯繫管理員執行 /member add 重新授權"
      };
    }

    const code = String(rawToken || "").trim().toUpperCase();
    if (!code) return { ok: false, error: "請提供團隊通行碼" };
    const now = Date.now();
    const row = this.db
      .prepare(`SELECT token, role, max_uses, used_count, expires_at FROM join_tokens WHERE token = ?`)
      .get(code);
    if (!row) return { ok: false, error: "通行碼無效或已作廢" };
    if (Number(row.expires_at) < now) return { ok: false, error: "此通行碼已過期" };
    if (Number(row.used_count) >= Number(row.max_uses)) return { ok: false, error: "此通行碼已達使用上限" };

    this.db.prepare(`UPDATE join_tokens SET used_count = used_count + 1 WHERE token = ?`).run(code);
    const trimmedInput = String(nick || "")
      .normalize("NFKC")
      .replace(/[#\p{C}\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/gu, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 20);
    const wasBlockedByReserved = Boolean(trimmedInput) && isNickReservedForRole(trimmedInput, row.role);
    const existingList = this.listMembers();
    const cleanNick = sanitizeMemberNick(nick, fromUin, row.role, existingList);
    const wasRenamedByConflict =
      Boolean(trimmedInput) && !wasBlockedByReserved && cleanNick !== trimmedInput;

    this.db
      .prepare(
        `INSERT INTO members (uin, nick, role, active_channel, joined_at)
         VALUES (?, ?, ?, 'general', ?)
         ON CONFLICT(uin) DO UPDATE SET role = excluded.role, nick = excluded.nick`
      )
      .run(fromUin, cleanNick, row.role, now);

    return {
      ok: true,
      role: row.role,
      nick: cleanNick,
      originalNick: trimmedInput,
      nickAdjustReason: wasBlockedByReserved ? "reserved" : wasRenamedByConflict ? "conflict" : null
    };
  }

  async _handlePacket(inner) {
    const fromId = String(inner.from || "").trim();
    const isGuest = inner.isGuest || classifyPeerId(fromId) === "guest";
    const rawSenderNick = String(inner.fromNick || "").trim();

    // 1. 嚴格攔截未註冊臨時訪客
    if (isGuest) {
      if (
        (inner.kind === "note" || inner.kind === "knock" || inner.kind === "file") &&
        this._canReplyToNonMember(fromId)
      ) {
        await this._sendNoteQueued(
          fromId,
          `🔒 這裡是「${this.workspaceName}」私有工作區節點。\n臨時訪客無法存取內部頻道，請先免費領取正式門牌號碼，並向管理員索取團隊通行碼（/join-workspace JOIN-XXXX-YYYY）。`,
          { lowPriority: true }
        );
      }
      return;
    }

    let member = this.getMember(fromId);

    // Fix Audit #15: 絕不根據封包自報 inner.fromNick 自動覆寫已入群成員名稱（防止改成「創始人 #101」冒充老闆詐騙）！

    if (inner.kind === "contact-hello") {
      if (member) {
        if (inner.body?.trustedWorkspace === false) {
          await this._sendWorkspaceState(fromId, null, {
            includeHistory: false,
            includeFiles: false
          });
        } else {
          await this._sendWorkspaceState(fromId, null, {
            knownIds: inner.body?.knownIds
          });
        }
      }
      return;
    }

    // 處理前端原生結構化工作區操作封包 `workspace-cmd`
    if (inner.kind === "workspace-cmd") {
      const action = String(inner.body?.action || "").trim();
      if (action === "redeem-token" && !member) {
        const res = await this._tryRedeemJoinToken(fromId, rawSenderNick, inner.body?.token);
        if (!res.ok) {
          await this._sendNoteQueued(fromId, `❌ 加入工作區失敗：${res.error}`);
          return;
        }
        member = this.getMember(fromId);
        if (res.nickAdjustReason === "reserved") {
          await this._sendNoteQueued(
            fromId,
            `ℹ️ 你原本的名稱「${res.originalNick}」包含工作區保留頭銜，已先自動設為「${member.nick}」；可輸入 /nick <新名稱> 更換，或請管理員以 /member nick 協助設定職稱。`
          );
        } else if (res.nickAdjustReason === "conflict") {
          await this._sendNoteQueued(
            fromId,
            `ℹ️ 因與現有成員重名，你的工作區名稱已自動區隔為「${member.nick}」。`
          );
        }
        const sysMsg = this._insertMessage({
          channel: "general",
          senderUin: "system",
          senderNick: "系統公告",
          kind: "system",
          text: `${member.nick} (#${fromId}) 已加入工作區！`
        });
        await this._sendWorkspaceState(fromId, "general");
        await this._broadcastChannelMessage(sysMsg);
        return;
      }

      if (!member) {
        if (this._canReplyToNonMember(fromId)) {
          await this._sendNoteQueued(
            fromId,
            `🔒 你尚未加入「${this.workspaceName}」。請輸入團隊通行碼：\n/join-workspace JOIN-XXXX-YYYY`,
            { lowPriority: true }
          );
        }
        return;
      }

      if (action === "sync" || action === "switch-channel") {
        const ch = normalizeChannelName(inner.body?.channel || member.active_channel);
        if (ch && this.listChannels().some((c) => c.name === ch)) {
          this.db.prepare(`UPDATE members SET active_channel = ? WHERE uin = ?`).run(ch, fromId);
          member.active_channel = ch;
        }
        await this._sendWorkspaceState(fromId, member.active_channel, {
          knownIds: inner.body?.knownIds
        });
        return;
      }

      if (action === "create-channel") {
        const ch = normalizeChannelName(inner.body?.channel);
        const topic = String(inner.body?.topic || "").trim().slice(0, 80);
        if (!ch) {
          await this._sendNoteQueued(fromId, "❌ 頻道名稱格式無效（限中英數、底線或連字號，最長 24 字）。");
          return;
        }
        const exists = this.db.prepare(`SELECT 1 FROM channels WHERE name = ?`).get(ch);
        if (!exists) {
          this.db
            .prepare(
              `INSERT INTO channels (name, topic, created_by, archived, created_at) VALUES (?, ?, ?, 0, ?)`
            )
            .run(ch, topic || `由 ${member.nick} 建立`, fromId, Date.now());
        }
        this.db.prepare(`UPDATE members SET active_channel = ? WHERE uin = ?`).run(ch, fromId);
        await Promise.all(
          this.listMembers().map((m) =>
            this._sendWorkspaceState(m.uin, m.uin === fromId ? ch : null, {
              includeHistory: m.uin === fromId,
              includeFiles: false
            })
          )
        );
        return;
      }

      if (action === "post") {
        const ch = normalizeChannelName(inner.body?.channel) || member.active_channel || "general";
        const text = String(inner.body?.text || "").trim().slice(0, 4000);
        if (!text) return;
        const chExists = this.db.prepare(`SELECT 1 FROM channels WHERE name = ? AND archived = 0`).get(ch);
        const finalCh = chExists ? ch : "general";
        if (finalCh !== member.active_channel) {
          this.db.prepare(`UPDATE members SET active_channel = ? WHERE uin = ?`).run(finalCh, fromId);
        }
        const rec = this._insertMessage({
          channel: finalCh,
          senderUin: fromId,
          senderNick: member.nick,
          kind: inner.body?.isKnock ? "knock" : "text",
          text,
          pinned: Boolean(inner.body?.pinned)
        });
        await this._broadcastChannelMessage(rec);
        return;
      }
      return;
    }

    // 處理頻道照片與檔案上傳（單檔上限 512 KB，手機大照片於前端自動壓縮後送達）
    if (inner.kind === "file") {
      if (!member) {
        if (this._canReplyToNonMember(fromId)) {
          await this._sendNoteQueued(
            fromId,
            `🔒 這裡是「${this.workspaceName}」私有工作區節點。\n請先輸入團隊通行碼完成入群驗證後再傳送照片或檔案：\n/join-workspace JOIN-XXXX-YYYY`,
            { lowPriority: true }
          );
        }
        return;
      }

      const parsed = parseIncomingWorkspaceFile(inner.body);
      if (!parsed.ok) {
        await this._sendNoteQueued(fromId, `❌ ${parsed.error}`);
        return;
      }

      const requestedCh = normalizeChannelName(inner.body?.channel);
      const targetCh =
        requestedCh && this.db.prepare(`SELECT 1 FROM channels WHERE name = ? AND archived = 0`).get(requestedCh)
          ? requestedCh
          : member.active_channel &&
              this.db.prepare(`SELECT 1 FROM channels WHERE name = ? AND archived = 0`).get(member.active_channel)
            ? member.active_channel
            : "general";
      if (targetCh !== member.active_channel) {
        this.db.prepare(`UPDATE members SET active_channel = ? WHERE uin = ?`).run(targetCh, fromId);
        member.active_channel = targetCh;
      }

      const record = this._insertMessage({
        channel: targetCh,
        senderUin: fromId,
        senderNick: member.nick,
        kind: "file",
        text: `[附件] ${parsed.file.name}`,
        file: parsed.file
      });
      await this._broadcastChannelMessage(record);
      return;
    }

    if (inner.kind !== "note" && inner.kind !== "knock") {
      return;
    }

    const rawText = String(inner.body?.text || "").trim().slice(0, 4000);

    // 2. 尚未加入成員：僅允許兌換團隊通行碼
    if (!member) {
      const tokenMatch =
        rawText.match(/^\/(?:join-workspace|auth|redeem)\s+([A-Z0-9-]{8,24})$/i) ||
        rawText.match(/^((?:OWNER|JOIN)-[A-Z0-9]{4}-[A-Z0-9]{4})$/i);
      if (tokenMatch) {
        const res = await this._tryRedeemJoinToken(fromId, rawSenderNick, tokenMatch[1]);
        if (!res.ok) {
          await this._sendNoteQueued(fromId, `❌ 通行碼驗證失敗：${res.error}`);
          return;
        }
        member = this.getMember(fromId);
        const adjustNotice =
          res.nickAdjustReason === "reserved"
            ? `\n（註：原名稱「${res.originalNick}」含工作區保留頭銜，已先設為「${member.nick}」；可輸入 /nick <新名稱> 更換，或由管理員以 /member nick 設定職稱。）`
            : res.nickAdjustReason === "conflict"
              ? `\n（註：因與現有成員重名，顯示名稱已自動區隔為「${member.nick}」。）`
              : "";
        await this._sendNoteQueued(
          fromId,
          `✅ 歡迎加入「${this.workspaceName}」（角色：${res.role}，顯示名稱：${member.nick}）！${adjustNotice}\n目前已進入 #general 頻道；輸入 /help 可查看完整管理指令。`
        );
        await this._sendWorkspaceState(fromId, "general");
        const sysMsg = this._insertMessage({
          channel: "general",
          senderUin: "system",
          senderNick: "系統公告",
          kind: "system",
          text: `${member.nick} (#${fromId}) 加入了工作區`
        });
        await this._broadcastChannelMessage(sysMsg);
        return;
      }

      if (this._canReplyToNonMember(fromId)) {
        await this._sendNoteQueued(
          fromId,
          `🔒 這裡是「${this.workspaceName}」私有工作區節點。\n請輸入團隊通行碼完成入群驗證：\n/join-workspace JOIN-XXXX-YYYY`,
          { lowPriority: true }
        );
      }
      return;
    }

    // 3. 已授權成員的斜線管理與查詢指令
    if (rawText.startsWith("/")) {
      await this._handleSlashCommand(member, rawText);
      return;
    }

    // 4. 一般頻道發言（強制採用資料庫綁定之 member.nick，絕不採用封包自報 fromNick！）
    let targetCh = member.active_channel || "general";
    let bodyText = rawText || (inner.kind === "knock" ? "在頻道發起了有聲敲門提醒" : "");
    const prefixMatch = bodyText.match(/^\[#([^\]]+)\]\s*([\s\S]+)$/);
    if (prefixMatch) {
      const parsedCh = normalizeChannelName(prefixMatch[1]);
      if (parsedCh && this.db.prepare(`SELECT 1 FROM channels WHERE name = ? AND archived = 0`).get(parsedCh)) {
        targetCh = parsedCh;
        bodyText = prefixMatch[2].trim();
      }
    }
    if (!bodyText) return;

    const record = this._insertMessage({
      channel: targetCh,
      senderUin: fromId,
      senderNick: member.nick,
      kind: inner.kind === "knock" ? "knock" : "text",
      text: bodyText
    });
    await this._broadcastChannelMessage(record);
  }

  async _handleSlashCommand(member, rawText) {
    const [cmdRaw, ...rest] = rawText.split(/\s+/);
    const cmd = cmdRaw.toLowerCase();
    const argStr = rest.join(" ").trim();
    const isOwner = member.role === "owner";
    const isAdmin = isOwner || member.role === "admin";

    if (cmd === "/help" || cmd === "/start") {
      await this._sendWorkspaceState(member.uin, null, {
        includeHistory: false,
        includeFiles: false
      });
      await this._sendNoteQueued(
        member.uin,
        [
          `🏢 ${this.workspaceName} 指令一覽（你目前在 #${member.active_channel}，名稱：${member.nick}，身分：${member.role}）：`,
          "• /channels — 列出所有頻道與訊息數",
          "• /join #頻道 — 切換目前頻道並回補歷史紀錄",
          "• /channel create #名稱 [主題] — 建立新頻道",
          "• /search <關鍵字> — 跨頻道搜尋歷史訊息",
          "• /pin <重要公告> / /pins — 新增或檢視本頻道置頂事項",
          "• /members — 檢視團隊成員名單",
          "• /nick <新名稱> — 修改個人成員名稱（禁含 # 或冒用管理頭銜）",
          ...(isAdmin
            ? [
                "• /token [可用次數] — 產生新員工入群通行碼（48h 有效）",
                "• /token list — 列出目前未過期的有效通行碼",
                "• /token revoke <通行碼|ALL> — 立即作廢指定或全部通行碼",
                "• /member add #門牌 [名稱] — 直接核准成員入群（同時解除離職封鎖）",
                "• /member nick #門牌 <名稱> — 由管理員設定成員顯示名稱",
                "• /member remove #門牌 — 移除成員、列入封鎖並自動作廢所有未用完的舊通行碼"
              ]
            : []),
          ...(isOwner
            ? [
                "• /member role #門牌 <admin|member> — 調整成員管理權限",
                "• /transfer-owner #門牌 — 移交創始管理員（owner）身分"
              ]
            : [])
        ].join("\n")
      );
      return;
    }

    if (cmd === "/nick") {
      if (!argStr) {
        await this._sendNoteQueued(member.uin, "用法：/nick <新顯示名稱>");
        return;
      }
      if (isNickReservedForRole(argStr, member.role)) {
        await this._sendNoteQueued(
          member.uin,
          "❌ 此名稱包含保留管理頭銜（如創始人、老闆、執行長、管理員、官方等），無法使用，請換一個名稱。"
        );
        return;
      }
      const nextNick = sanitizeMemberNick(argStr, member.uin, member.role, this.listMembers());
      this.db.prepare(`UPDATE members SET nick = ? WHERE uin = ?`).run(nextNick, member.uin);
      await this._sendNoteQueued(member.uin, `✅ 你的工作區顯示名稱已更新為：${nextNick}`);
      return;
    }

    if (cmd === "/channels") {
      const list = this.listChannels()
        .map(
          (c) =>
            `${c.name === member.active_channel ? "👉 " : "   "}#${c.name} (${c.messageCount} 則)${c.topic ? ` — ${c.topic}` : ""}`
        )
        .join("\n");
      await this._sendWorkspaceState(member.uin, null, {
        includeHistory: false,
        includeFiles: false
      });
      await this._sendNoteQueued(member.uin, `📂 工作區頻道列表：\n${list}`);
      return;
    }

    if (cmd === "/join" || cmd === "/c") {
      const ch = normalizeChannelName(argStr);
      if (!ch || !this.db.prepare(`SELECT 1 FROM channels WHERE name = ? AND archived = 0`).get(ch)) {
        await this._sendNoteQueued(member.uin, `❌ 找不到頻道 #${argStr.replace(/^#+/, "")}，可先用 /channel create #${argStr.replace(/^#+/, "")} 建立。`);
        return;
      }
      this.db.prepare(`UPDATE members SET active_channel = ? WHERE uin = ?`).run(ch, member.uin);
      await this._sendWorkspaceState(member.uin, ch);
      return;
    }

    if (cmd === "/channel") {
      const [sub, rawCh, ...topicParts] = rest;
      if (String(sub || "").toLowerCase() === "create") {
        const ch = normalizeChannelName(rawCh);
        if (!ch) {
          await this._sendNoteQueued(member.uin, "❌ 請輸入合法頻道名稱，例如：/channel create #marketing 行銷企劃");
          return;
        }
        const topic = topicParts.join(" ").trim().slice(0, 80);
        const exists = this.db.prepare(`SELECT 1 FROM channels WHERE name = ?`).get(ch);
        if (!exists) {
          this.db
            .prepare(`INSERT INTO channels (name, topic, created_by, archived, created_at) VALUES (?, ?, ?, 0, ?)`)
            .run(ch, topic, member.uin, Date.now());
        }
        this.db.prepare(`UPDATE members SET active_channel = ? WHERE uin = ?`).run(ch, member.uin);
        await Promise.all(
          this.listMembers().map((m) =>
            this._sendWorkspaceState(m.uin, m.uin === member.uin ? ch : null, {
              includeHistory: m.uin === member.uin,
              includeFiles: false
            })
          )
        );
        await this._sendNoteQueued(member.uin, `✅ 已建立並切換至頻道 #${ch}`);
        return;
      }
    }

    if (cmd === "/history") {
      const ch = normalizeChannelName(argStr) || member.active_channel;
      const hist = this.getChannelHistory(ch, 25);
      await this._sendWorkspaceState(member.uin, ch);
      const formatted = hist.length
        ? hist.map((m) => `[#${m.channel}] ${m.senderNick} (#${m.senderUin}): ${m.text}`).join("\n")
        : "（尚無對話紀錄）";
      await this._sendNoteQueued(member.uin, `📜 #${ch} 最近 ${hist.length} 則紀錄：\n${formatted}`);
      return;
    }

    if (cmd === "/search") {
      if (!argStr) {
        await this._sendNoteQueued(member.uin, "用法：/search <關鍵字>");
        return;
      }
      const rows = this.db
        .prepare(
          `SELECT channel, sender_uin, sender_nick, text, created_at
           FROM messages
           WHERE text LIKE ?
           ORDER BY created_at DESC
           LIMIT 15`
        )
        .all(`%${argStr}%`);
      if (rows.length === 0) {
        await this._sendNoteQueued(member.uin, `🔍 找不到包含「${argStr}」的歷史訊息。`);
        return;
      }
      const lines = rows.map(
        (r) => `• [#${r.channel}] ${r.sender_nick} (#${r.sender_uin})：${String(r.text).slice(0, 90)}`
      );
      await this._sendNoteQueued(member.uin, `🔍 搜尋「${argStr}」找到 ${rows.length} 筆結果：\n${lines.join("\n")}`);
      return;
    }

    if (cmd === "/pin") {
      if (!argStr) {
        await this._sendNoteQueued(member.uin, "用法：/pin <要置頂於目前頻道的公告內容>");
        return;
      }
      const rec = this._insertMessage({
        channel: member.active_channel,
        senderUin: member.uin,
        senderNick: member.nick,
        kind: "pin",
        text: `📌 [置頂] ${argStr}`,
        pinned: 1
      });
      await this._broadcastChannelMessage(rec);
      return;
    }

    if (cmd === "/pins") {
      const rows = this.db
        .prepare(`SELECT sender_nick, text FROM messages WHERE channel = ? AND pinned = 1 ORDER BY created_at DESC LIMIT 10`)
        .all(member.active_channel);
      const txt = rows.length
        ? rows.map((r) => `• ${r.text}（由 ${r.sender_nick}）`).join("\n")
        : `目前 #${member.active_channel} 尚無置頂事項。`;
      await this._sendNoteQueued(member.uin, `📌 #${member.active_channel} 置頂公告：\n${txt}`);
      return;
    }

    if (cmd === "/members") {
      const lines = this.listMembers().map(
        (m) => `• ${m.nick} (#${m.uin}) — ${m.role} [目前在 #${m.active_channel}]`
      );
      await this._sendNoteQueued(member.uin, `👥 團隊成員（共 ${lines.length} 人）：\n${lines.join("\n")}`);
      return;
    }

    if (cmd === "/token") {
      if (!isAdmin) {
        await this._sendNoteQueued(member.uin, "❌ 僅管理員（owner / admin）可管理入群通行碼。");
        return;
      }
      const subCmd = String(rest[0] || "").toLowerCase();
      if (subCmd === "list") {
        const rows = this.db
          .prepare(
            `SELECT token, role, used_count, max_uses, expires_at
             FROM join_tokens
             WHERE used_count < max_uses AND expires_at > ?
             ORDER BY expires_at ASC`
          )
          .all(Date.now());
        if (rows.length === 0) {
          await this._sendNoteQueued(member.uin, "目前沒有尚可使用的有效通行碼。");
          return;
        }
        const list = rows
          .map((r) => `• ${r.token} (${r.role}, 已用 ${r.used_count}/${r.max_uses})`)
          .join("\n");
        await this._sendNoteQueued(member.uin, `🔑 目前有效通行碼：\n${list}`);
        return;
      }

      if (subCmd === "revoke") {
        const targetTok = String(rest[1] || "").trim().toUpperCase();
        if (!targetTok) {
          await this._sendNoteQueued(member.uin, "用法：/token revoke <通行碼> 或 /token revoke ALL");
          return;
        }
        if (targetTok === "ALL") {
          const info = this.db.prepare(`DELETE FROM join_tokens`).run();
          await this._sendNoteQueued(member.uin, `✅ 已立即作廢全部通行碼（共清除 ${info.changes} 組）。`);
          return;
        }
        const info = this.db.prepare(`DELETE FROM join_tokens WHERE token = ?`).run(targetTok);
        if (!info.changes) {
          await this._sendNoteQueued(member.uin, `❌ 找不到通行碼 ${targetTok}。`);
          return;
        }
        await this._sendNoteQueued(member.uin, `✅ 已立即作廢通行碼 ${targetTok}。`);
        return;
      }

      const uses = Math.min(Math.max(1, Number(rest[0]) || 5), 50);
      const tok = this.mintJoinToken({ role: "member", maxUses: uses, createdBy: member.uin });
      await this._sendWorkspaceState(member.uin, null, {
        includeHistory: false,
        includeFiles: false
      });
      await this._sendNoteQueued(
        member.uin,
        `🔑 已產生團隊入群通行碼（48 小時內有效，可使用 ${uses} 次）：\n${tok}\n\n請同事在對話視窗輸入：\n/join-workspace ${tok}`
      );
      return;
    }

    if (cmd === "/transfer-owner") {
      if (!isOwner) {
        await this._sendNoteQueued(member.uin, "❌ 僅現任創始管理員（owner）可移交負責人權限。");
        return;
      }
      const targetUin = String(rest[0] || "").replace(/^#/, "").trim();
      const targetMember = this.getMember(targetUin);
      if (!targetMember || targetUin === member.uin) {
        await this._sendNoteQueued(member.uin, "❌ 請指定一位既有的其他團隊成員門牌，例如：/transfer-owner #205");
        return;
      }
      this.db.prepare(`UPDATE members SET role = 'admin' WHERE uin = ?`).run(member.uin);
      this.db.prepare(`UPDATE members SET role = 'owner' WHERE uin = ?`).run(targetUin);
      await this._sendNoteQueued(member.uin, `✅ 已將創始管理員（owner）身分移交給 ${targetMember.nick} (#${targetUin})，你已轉為 admin。`);
      await this._sendNoteQueued(targetUin, `👑 ${member.nick} (#${member.uin}) 已將工作區創始管理員（owner）權限移交給你。`);
      return;
    }

    if (cmd === "/member") {
      if (!isAdmin) {
        await this._sendNoteQueued(member.uin, "❌ 僅管理員可管理團隊成員。");
        return;
      }
      const [subRaw, rawTarget, ...extraParts] = rest;
      const sub = String(subRaw || "").toLowerCase();
      const targetUin = String(rawTarget || "").replace(/^#/, "").trim();
      if (classifyPeerId(targetUin) !== "citizen") {
        await this._sendNoteQueued(member.uin, "❌ 請指定有效的正式門牌號碼，例如：/member add #205 小芸");
        return;
      }

      if (sub === "add") {
        // 管理員主動新增成員時豁免保留頭銜限制（可自由設定如「客服小美」、「王主管」、「CTO Victor」）
        const cleanNick = sanitizeMemberNick(
          extraParts.join(" ").trim(),
          targetUin,
          "member",
          this.listMembers(),
          { skipReservedCheck: true }
        );
        // 管理員明確核准時，同步解除離職封鎖紀錄
        this.db.prepare(`DELETE FROM revoked_members WHERE uin = ?`).run(targetUin);
        this.db
          .prepare(
            `INSERT INTO members (uin, nick, role, active_channel, joined_at)
             VALUES (?, ?, 'member', 'general', ?)
             ON CONFLICT(uin) DO UPDATE SET nick = excluded.nick`
          )
          .run(targetUin, cleanNick, Date.now());
        await this._sendNoteQueued(member.uin, `✅ 已將 ${cleanNick} (#${targetUin}) 加入工作區成員名單！`);
        await this._sendWorkspaceState(targetUin, "general");
        return;
      }

      if (sub === "nick") {
        const targetMember = this.getMember(targetUin);
        if (!targetMember) {
          await this._sendNoteQueued(member.uin, `❌ 門牌 #${targetUin} 不在成員名單中。`);
          return;
        }
        // 管理員使用 /member nick 幫成員設定職稱或名稱時豁免頭銜過濾
        const nextNick = sanitizeMemberNick(
          extraParts.join(" ").trim(),
          targetUin,
          targetMember.role,
          this.listMembers(),
          { skipReservedCheck: true }
        );
        this.db.prepare(`UPDATE members SET nick = ? WHERE uin = ?`).run(nextNick, targetUin);
        await this._sendNoteQueued(member.uin, `✅ 已將 #${targetUin} 的工作區名稱更新為：${nextNick}`);
        return;
      }

      if (sub === "role") {
        if (!isOwner) {
          await this._sendNoteQueued(member.uin, "❌ 僅創始管理員（owner）可調整成員管理角色。");
          return;
        }
        const newRole = String(extraParts[0] || "").toLowerCase();
        if (newRole !== "admin" && newRole !== "member") {
          await this._sendNoteQueued(member.uin, "用法：/member role #門牌 <admin|member>");
          return;
        }
        if (targetUin === member.uin) {
          await this._sendNoteQueued(member.uin, "❌ 請先使用 /transfer-owner 移交負責人身分後再調整自身角色。");
          return;
        }
        const info = this.db.prepare(`UPDATE members SET role = ? WHERE uin = ?`).run(newRole, targetUin);
        if (!info.changes) {
          await this._sendNoteQueued(member.uin, `❌ 找不到成員 #${targetUin}。`);
          return;
        }
        await this._sendNoteQueued(member.uin, `✅ 已將成員 #${targetUin} 角色調整為 ${newRole}。`);
        return;
      }

      if (sub === "remove") {
        if (targetUin === member.uin) {
          await this._sendNoteQueued(member.uin, "❌ 無法移除自己。");
          return;
        }
        const targetMember = this.getMember(targetUin);
        if (!targetMember) {
          await this._sendNoteQueued(member.uin, `❌ 門牌 #${targetUin} 目前不在工作區成員名單中。`);
          return;
        }
        // Fix Audit #5: 誠實檢查 owner 角色並回報實際結果，絕不假報「已移除」！
        if (targetMember.role === "owner") {
          await this._sendNoteQueued(
            member.uin,
            `❌ 無法直接移除創始管理員（owner）#${targetUin}。若要移除其他 owner，請先執行 /member role #${targetUin} member 降級後再移除。`
          );
          return;
        }
        if (targetMember.role === "admin" && !isOwner) {
          await this._sendNoteQueued(member.uin, "❌ 僅創始管理員（owner）可移除其他 admin 管理員。");
          return;
        }

        const delInfo = this.db
          .prepare(`DELETE FROM members WHERE uin = ? AND role != 'owner'`)
          .run(targetUin);
        if (!delInfo.changes) {
          await this._sendNoteQueued(member.uin, `❌ 移除門牌 #${targetUin} 失敗（未變更任何紀錄）。`);
          return;
        }

        // Fix Audit #4 + Re-audit #4:
        // 1. 寫入離職封鎖表阻絕原門牌回鍋；
        // 2. 同步自動作廢目前所有尚未用完的舊通行碼（join_tokens），徹底阻絕離職人員另領一組新門牌持舊通行碼重新溜進工作區！
        this.db
          .prepare(
            `INSERT INTO revoked_members (uin, revoked_by, revoked_at)
             VALUES (?, ?, ?)
             ON CONFLICT(uin) DO UPDATE SET revoked_by = excluded.revoked_by, revoked_at = excluded.revoked_at`
          )
          .run(targetUin, member.uin, Date.now());

        const tokRevokeInfo = this.db.prepare(`DELETE FROM join_tokens`).run();
        const revokedTokCount = Number(tokRevokeInfo.changes || 0);
        const tokNote =
          revokedTokCount > 0
            ? `，並已同步作廢全部 ${revokedTokCount} 組未用完的舊通行碼（防範換新門牌持舊碼進入；若仍有新同事待入群，請輸入 /token 重新簽發）`
            : "";

        await this._sendNoteQueued(
          member.uin,
          `✅ 已移除門牌 #${targetUin}（${targetMember.nick}）的工作區權限、封鎖該門牌回鍋${tokNote}。`
        );
        return;
      }
    }

    await this._sendNoteQueued(member.uin, `未知指令「${cmd}」，輸入 /help 查看完整說明。`);
  }

  async start() {
    this._stopped = false;
    await this._initDatabase();
    await this.bot.start();
    return this;
  }

  async stop() {
    this._stopped = true;
    for (const pending of this._outboundQueue.splice(0)) {
      pending.resolve(false);
    }
    await this.bot.stop();
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore
      }
      this.db = null;
    }
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const hub = new CompanyWorkspaceHub({
    serverUrl: process.env.TCQ_URL || "https://tcq.tw",
    workspaceName: process.env.WORKSPACE_NAME || "公司私密工作區",
    dbPath: process.env.WORKSPACE_DB || ".tcq-workspace.sqlite",
    keyFile: process.env.TCQ_KEY_FILE || ".tcq-workspace-identity.json",
    desiredUin: process.env.TCQ_DESIRED_UIN || "",
    inviteCode: process.env.TCQ_INVITE || "",
    ownerUin: process.env.WORKSPACE_OWNER_UIN || "",
    publicListing: process.env.WORKSPACE_PUBLIC === "1"
  });

  hub.bot.on("ready", ({ uin }) => {
    console.log("==================================================");
    console.log(`🏢 TCQ 公司自架多頻道工作區已啟動：${hub.workspaceName}`);
    console.log(`🔢 工作區專屬門牌：#${uin} (${hub.bot.serverUrl}/${uin})`);
    console.log(`💾 本機私有資料庫：${hub.dbPath} (權限 0600，存於公司自家主機)`);
    if (hub.bootstrapOwnerToken) {
      console.log(`🔑 創始管理員一次性認領通行碼：${hub.bootstrapOwnerToken}`);
      console.log(`   （請用你的個人門牌加 #${uin} 為「工作」分層，傳送 /join-workspace ${hub.bootstrapOwnerToken}）`);
    }
    console.log("==================================================");
  });

  const shutdown = async () => {
    await hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  hub.start().catch((err) => {
    console.error(`[WorkspaceHub] 啟動失敗：${err.message}`);
    process.exit(1);
  });
}
