/**
 * @license MIT
 * Copyright (c) 2026 Satsuma Creative (薩摩創意) · https://tcq.tw
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files to use, copy, modify,
 * merge, publish, distribute, sublicense, and/or sell copies of the Software.
 */

/**
 * TCQ — 零依賴自架加密 AI Bot SDK (Node.js v22+, Hardened v2)
 *
 * 完全採用 Node.js 內建標準 API（WebSocket、fetch、crypto.subtle、node:fs/promises），
 * 無任何外部套件依賴，並直接共用 ../public/crypto.mjs 的 v2 強化加密核心。
 *
 * 安全強化項目：
 * - 嚴格以門牌格式分類身分（citizen vs guest），絕不信任寄件人自報旗標。
 * - 收件門牌綁定之 v2 密封信封（防轉發偽造）與訪客公鑰雜湊綁定（防訪客劫持）。
 * - 公民公鑰強制查表驗證＋404 負快取（60s），訪客採嚴格 TOFU 鎖定，並設 LRU 容量上限。
 * - 離線信箱自動回覆 mailbox-ack、重放封包去重（seenPacketIds LRU）。
 * - 註冊支援 SHA-256 PoW（/api/reg-challenge）與 v3 簽章格式；/api/profile 納入 isBot 簽章。
 * - 原子化 0600 金鑰檔寫入、半開連線偵測、未捕獲 error 防當機與 O(N) 加密串流落定保障。
 */

import { EventEmitter } from "node:events";
import { readFile, writeFile, mkdir, chmod, rename } from "node:fs/promises";
import path from "node:path";
import {
  generateIdentityBundle,
  signText,
  sealEnvelope,
  openEnvelope,
  randomId,
  classifyPeerId,
  deriveGuestIdFromSignPub,
  solvePow,
  verifyRotationChain,
  pruneRetiredEncKeys
} from "./crypto.mjs";

const FATAL_WS_CLOSE_CODES = new Set([4001, 4002, 4004]);
const ADMIN_MINT_UIN = "404";

const MAX_PEERS_CACHE = 500;
const MAX_NEGATIVE_LOOKUP_CACHE = 500;
const NEGATIVE_LOOKUP_TTL_MS = 60 * 1000;
const MAX_SEEN_PACKET_IDS = 2000;

const DEFAULT_PING_INTERVAL_MS = 25000;
const AUTH_TIMEOUT_MS = 15000;
const HTTP_TIMEOUT_MS = 15000;

function normalizeServerUrl(url) {
  const cleaned = String(url || "https://tcq.tw").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(cleaned)) {
    throw new Error(`無效的伺服器網址：${cleaned}（需以 http:// 或 https:// 開頭）`);
  }
  return cleaned;
}

function deriveWsUrl(httpUrl) {
  return httpUrl.replace(/^http/i, "ws") + "/ws";
}

async function readJsonResponse(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`伺服器回傳非 JSON 回應 (HTTP ${res.status}): ${text.slice(0, 160)}`);
  }
}

export class TcqBot extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} [options.serverUrl="https://tcq.tw"] TCQ 伺服器網址
   * @param {string|null} [options.keyFile=".tcq-bot-identity.json"] 身分金鑰持久化檔案路徑（設為 null 則僅存記憶體）
   * @param {string} [options.desiredUin] 首次註冊希望指定之 3 位數門牌（100-999）
   * @param {string} [options.inviteCode] 首次註冊使用的邀請碼
   * @param {boolean} [options.autoBootstrap=false] 若伺服器尚未初始化且提供管理權杖，自動呼叫 /api/bootstrap
   * @param {string} [options.adminBootstrapToken] 呼叫 /api/bootstrap 時使用的 X-Admin-Token
   * @param {boolean} [options.isBot=true] 是否標記為 AI Bot 節點
   * @param {object|null} [options.profile] 公開門牌資料 { nick, bio, tags }
   * @param {string} [options.status="online"] 初始在線狀態
   * @param {string} [options.statusText="端對端加密待命中"] 初始狀態文字
   * @param {boolean} [options.autoReconnect=true] 斷線是否自動重連
   * @param {number} [options.pingIntervalMs=25000] WebSocket 心跳間隔毫秒
   * @param {number} [options.keepaliveMs=25000] pingIntervalMs 的別名
   * @param {number} [options.reconnectBaseMs=1500] 斷線重連初始延遲毫秒
   * @param {string[]} [options.watch=[]] 監看在線狀態的門牌清單
   * @param {boolean} [options.syncProfileOnStart=true] 載入既有身分檔後是否自動同步最新 profile 到伺服器
   */
  constructor(options = {}) {
    super();
    this.serverUrl = normalizeServerUrl(options.serverUrl || "https://tcq.tw");
    this.wsUrl = deriveWsUrl(this.serverUrl);
    this.keyFile = options.keyFile === undefined ? ".tcq-bot-identity.json" : options.keyFile;
    this.desiredUin = options.desiredUin ? String(options.desiredUin).replace(/^#/, "").trim() : "";
    this.inviteCode = options.inviteCode ? String(options.inviteCode).trim().toUpperCase() : "";
    this.autoBootstrap = Boolean(options.autoBootstrap);
    this.adminBootstrapToken = options.adminBootstrapToken ? String(options.adminBootstrapToken).trim() : "";
    this.isBot = options.isBot !== undefined ? Boolean(options.isBot) : true;
    this._explicitProfile = options.profile !== undefined;
    this.profile = options.profile !== undefined
      ? options.profile
      : {
          nick: "TCQ 加密 AI 節點",
          bio: "端對端加密直連 AI 助手",
          tags: ["AI"]
        };
    this.status = options.status || "online";
    this.statusText = options.statusText !== undefined ? String(options.statusText) : "端對端加密待命中";
    this.autoReconnect = options.autoReconnect !== undefined ? Boolean(options.autoReconnect) : true;
    const rawPing = Number(options.pingIntervalMs ?? options.keepaliveMs);
    this.pingIntervalMs = rawPing > 0 ? rawPing : DEFAULT_PING_INTERVAL_MS;
    this.keepaliveMs = this.pingIntervalMs;
    this.reconnectBaseMs = Number(options.reconnectBaseMs) > 0 ? Number(options.reconnectBaseMs) : 1500;
    this.watch = Array.isArray(options.watch) ? [...options.watch] : [];
    this.syncProfileOnStart = options.syncProfileOnStart !== undefined ? Boolean(options.syncProfileOnStart) : true;

    this.uin = null;
    this.keys = null; // { signPub, encPub, signPrivJwk, encPrivJwk }
    this.prevEncKeys = []; // 保留 <= 30 天之退休 X25519 解密私鑰 [{ encPub, encPrivJwk, retiredAt }]
    this.pendingRotation = null; // 兩階段金鑰輪換暫存，防止呼叫伺服器期間斷線報廢
    this.unusedInvites = [];
    this.genesisInvites = [];

    /** @type {Map<string, { id: string, encPub: string, signPub: string, nick: string, isGuest: boolean, updatedAt: number }>} */
    this.peers = new Map();
    /** @type {Map<string, number>} uin -> expiresAt (60s negative lookup cache, max 500) */
    this._negativeLookups = new Map();
    /** @type {Set<string>} `${from}:${packetId}` replay deduplication LRU (max 2000) */
    this.seenPacketIds = new Set();

    this._ws = null;
    this._connected = false;
    this._stopped = false;
    this._loadedFromDisk = false;
    this._reconnectAttempt = 0;
    this._reconnectTimer = null;
    this._keepaliveTimer = null;
    this._authTimer = null;
    this._messageHandlers = [];
    this._pendingAcks = new Map();
    this._saveChain = Promise.resolve();
    this.lastPongAt = 0;
  }

  get connected() {
    return this._connected;
  }

  /**
   * 安全的錯誤事件發射器：永遠先發射 "bot-error"，僅在有註冊 "error" 監聽器時才發射 "error"，
   * 避免 Node.js EventEmitter 因未處理的 "error" 事件直接崩潰。
   */
  _emitSafeError(err, context = "unknown") {
    const errorObj = err instanceof Error ? err : new Error(String(err || "未知錯誤"));
    this.emit("bot-error", { err: errorObj, context });
    if (this.listenerCount("error") > 0) {
      this.emit("error", errorObj);
    }
  }

  _lruGet(map, key) {
    if (!map.has(key)) return undefined;
    const val = map.get(key);
    map.delete(key);
    map.set(key, val);
    return val;
  }

  _lruSet(map, key, val, maxSize) {
    if (map.has(key)) map.delete(key);
    map.set(key, val);
    while (map.size > maxSize) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  _lruSetAdd(set, key, maxSize) {
    if (set.has(key)) set.delete(key);
    set.add(key);
    while (set.size > maxSize) {
      const oldest = set.values().next().value;
      set.delete(oldest);
    }
  }

  /**
   * 取得傳給 public/crypto.mjs 的標準身分物件
   */
  getIdentity() {
    if (!this.uin || !this.keys) {
      throw new Error("Bot 尚未初始化身分金鑰，請先呼叫 ensureIdentity() 或 start()");
    }
    return {
      id: this.uin,
      uin: this.uin,
      signPub: this.keys.signPub,
      encPub: this.keys.encPub,
      signPrivJwk: this.keys.signPrivJwk,
      encPrivJwk: this.keys.encPrivJwk,
      prevEncKeys: this.prevEncKeys,
      nick: this.profile?.nick || `節點 #${this.uin}`,
      isGuest: false
    };
  }

  /**
   * 檢查目前是否可贈送邀請碼：
   * - 一般節點（含公開示範機器人 #100）僅能使用自身 unusedInvites 庫存
   * - 僅創始管理門牌 #404 可呼叫 /api/mint-invites 補發
   */
  canGiftInvite() {
    return this.unusedInvites.length > 0 || this.uin === ADMIN_MINT_UIN;
  }

  /**
   * 載入既有金鑰檔，或執行 PoW 挑戰並註冊新門牌後寫入本地金鑰檔
   */
  async ensureRegistered() {
    return this.ensureIdentity();
  }

  async ensureIdentity() {
    if (this.uin && this.keys) {
      return this.getIdentity();
    }

    // 1. 嘗試讀取既有本地身分檔（若檔案存在但損毀或缺欄位，嚴格拋錯絕不靜默覆寫）
    if (this.keyFile) {
      let raw = null;
      try {
        raw = await readFile(this.keyFile, "utf8");
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw new Error(`無法讀取身分檔 ${this.keyFile}：${err.message}`);
        }
      }

      if (raw !== null) {
        let saved;
        try {
          saved = JSON.parse(raw);
        } catch (err) {
          throw new Error(
            `身分檔 ${this.keyFile} JSON 解析失敗，已中止啟動以防覆寫原有私鑰：${err.message}`
          );
        }
        if (
          !saved ||
          !saved.uin ||
          !saved.signPub ||
          !saved.encPub ||
          !saved.signPrivJwk ||
          !saved.encPrivJwk
        ) {
          throw new Error(
            `身分檔 ${this.keyFile} 缺少必要金鑰欄位（uin / signPub / encPub / signPrivJwk / encPrivJwk），已中止啟動以防覆寫原有門牌`
          );
        }
        const savedUin = String(saved.uin).trim();
        if (classifyPeerId(savedUin) !== "citizen") {
          throw new Error(`身分檔 ${this.keyFile} 中的門牌編號格式無效：${savedUin}`);
        }
        this.uin = savedUin;
        this.keys = {
          signPub: String(saved.signPub),
          encPub: String(saved.encPub),
          signPrivJwk: saved.signPrivJwk,
          encPrivJwk: saved.encPrivJwk
        };
        this.prevEncKeys = pruneRetiredEncKeys(saved.prevEncKeys);
        this.pendingRotation =
          saved.pendingRotation &&
          saved.pendingRotation.signPub &&
          saved.pendingRotation.encPub &&
          saved.pendingRotation.signPrivJwk &&
          saved.pendingRotation.encPrivJwk
            ? {
                signPub: String(saved.pendingRotation.signPub),
                encPub: String(saved.pendingRotation.encPub),
                signPrivJwk: saved.pendingRotation.signPrivJwk,
                encPrivJwk: saved.pendingRotation.encPrivJwk,
                ts: Number(saved.pendingRotation.ts) || Date.now()
              }
            : null;
        this.unusedInvites = Array.isArray(saved.unusedInvites) ? [...saved.unusedInvites] : [];
        this._loadedFromDisk = true;

        // 若前次金鑰輪換於網路階段中斷，自動向目錄對帳復原
        if (this.pendingRotation) {
          await this._reconcilePendingRotation();
        }

        return this.getIdentity();
      }
    }

    // 2. 若未提供邀請碼且啟用 autoBootstrap，嘗試呼叫 /api/bootstrap（需管理員啟動權杖或開放初始化）
    let code = this.inviteCode;
    if (!code && this.autoBootstrap) {
      const infoRes = await fetch(`${this.serverUrl}/api/info`, {
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
      const info = await readJsonResponse(infoRes);
      if (info.ok && (info.bootstrapAvailable || this.adminBootstrapToken)) {
        const headers = { "content-type": "application/json" };
        if (this.adminBootstrapToken) {
          headers["x-admin-token"] = this.adminBootstrapToken;
        }
        const bootRes = await fetch(`${this.serverUrl}/api/bootstrap`, {
          method: "POST",
          headers,
          body: "{}",
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
        });
        const boot = await readJsonResponse(bootRes);
        if (!bootRes.ok || !boot.ok) {
          throw new Error(`創世初始化失敗：${boot.error || bootRes.status}`);
        }
        this.genesisInvites = Array.isArray(boot.genesisInvites) ? boot.genesisInvites : [];
        const botSpec =
          this.genesisInvites.find((item) => item.reservedUin === "100") ||
          this.genesisInvites[0];
        if (botSpec?.code) {
          code = String(botSpec.code).trim().toUpperCase();
        }
        this.emit("bootstrap", this.genesisInvites);
      }
    }

    // 3. 取得一次性註冊 PoW 挑戰並完成工作量證明（若有邀請碼附帶 ?invite=1）
    const desiredUin = String(this.desiredUin || "").replace(/^#/, "").trim();
    const cleanCode = String(code || "").trim().toUpperCase();
    const challengeUrl = cleanCode
      ? `${this.serverUrl}/api/reg-challenge?invite=1`
      : `${this.serverUrl}/api/reg-challenge`;
    const chRes = await fetch(challengeUrl, {
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    const chData = await readJsonResponse(chRes);
    if (!chRes.ok || !chData.ok || !chData.challenge) {
      throw new Error(`取得註冊安全挑戰失敗：${chData.error || `HTTP ${chRes.status}`}`);
    }
    const challenge = String(chData.challenge);
    const difficulty = Number(chData.difficulty) || 16;
    const powNonce = await solvePow(challenge, difficulty);

    // 4. 產生 Ed25519 + X25519 金鑰對，並依 v3 契約簽章註冊
    const bundle = await generateIdentityBundle();
    const proofSig = await signText(
      `register:${desiredUin}:${cleanCode}:${challenge}:${bundle.signPub}:${bundle.encPub}`,
      bundle.signPrivJwk
    );

    const regRes = await fetch(`${this.serverUrl}/api/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        desiredUin,
        inviteCode: cleanCode,
        signPub: bundle.signPub,
        encPub: bundle.encPub,
        proofSig,
        powChallenge: challenge,
        powNonce,
        isBot: this.isBot,
        publicProfile: this.profile
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    const reg = await readJsonResponse(regRes);
    if (!regRes.ok || !reg.ok) {
      if (regRes.status === 403 && !cleanCode && String(reg.error || "").includes("真人")) {
        const humanErr = new Error(
          `此伺服器需先於網頁完成真人驗證領號：請前往 ${this.serverUrl}/#get 免費領號，再到「備份與裝置」備份，展開「要給自己的 AI 用」勾選下載 tcq-bot-<號碼>.json，再以 TCQ_KEY_FILE=./tcq-bot-<號碼>.json 啟動（或傳入邀請碼 TCQ_INVITE）。`
        );
        humanErr.code = "TURNSTILE_REQUIRED";
        throw humanErr;
      }
      throw new Error(`註冊門牌失敗：${reg.error || `HTTP ${regRes.status}`}`);
    }

    this.uin = String(reg.uin);
    this.keys = bundle;
    this.unusedInvites = Array.isArray(reg.newInvites) ? [...reg.newInvites] : [];
    this._loadedFromDisk = false;

    await this.saveIdentity();
    this.emit("registered", {
      uin: this.uin,
      newInvites: [...this.unusedInvites]
    });
    return this.getIdentity();
  }

  /**
   * 以原子化寫入方式將身分與未用邀請碼保存回本地 keyFile（強制 0600 權限）
   */
  async saveIdentity() {
    if (!this.keyFile || !this.uin || !this.keys) return;
    const run = async () => {
      const payload = {
        uin: this.uin,
        signPub: this.keys.signPub,
        encPub: this.keys.encPub,
        signPrivJwk: this.keys.signPrivJwk,
        encPrivJwk: this.keys.encPrivJwk,
        prevEncKeys: pruneRetiredEncKeys(this.prevEncKeys),
        pendingRotation: this.pendingRotation || null,
        unusedInvites: this.unusedInvites,
        serverUrl: this.serverUrl,
        updatedAt: new Date().toISOString()
      };
      const targetPath = path.resolve(this.keyFile);
      const dir = path.dirname(targetPath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${targetPath}.tmp.${process.pid}`;
      await writeFile(tmpPath, JSON.stringify(payload, null, 2) + "\n", {
        encoding: "utf8",
        mode: 0o600
      });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, targetPath);
    };
    const next = this._saveChain.then(run, run);
    this._saveChain = next.catch(() => {});
    return next;
  }

  /**
   * 更新公開門牌資訊（會出現在探索廣場 GET /api/plaza 與 OpenGraph 預覽頁 /<uin>）
   * 簽章格式：profile:${uin}:${ts}:${isBot ? 1 : 0}:${rawProfileJson}
   * @param {{ nick: string, bio?: string, tags?: string[] } | null} profile
   * @param {boolean} [isBot=this.isBot]
   */
  async updateProfile(profile, isBot = this.isBot) {
    await this.ensureIdentity();
    const payloadProfile = profile ?? null;
    const isBotBool = Boolean(isBot);
    const isBotFlag = isBotBool ? 1 : 0;
    const ts = Date.now();
    const rawProfileJson = JSON.stringify(payloadProfile);
    const sig = await signText(
      `profile:${this.uin}:${ts}:${isBotFlag}:${rawProfileJson}`,
      this.keys.signPrivJwk
    );

    const res = await fetch(`${this.serverUrl}/api/profile`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: this.uin,
        ts,
        isBot: isBotBool,
        publicProfile: payloadProfile,
        sig
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    const data = await readJsonResponse(res);
    if (!res.ok || !data.ok) {
      throw new Error(`更新門牌資料失敗：${data.error || `HTTP ${res.status}`}`);
    }
    this.profile = data.publicProfile;
    this.isBot = Boolean(data.isBot);
    return data;
  }

  /**
   * 批次簽發新邀請碼（僅創始管理門牌 #404 具權限）
   */
  async mintInvites(count = 5, reservedUin = null) {
    await this.ensureIdentity();
    if (this.uin !== ADMIN_MINT_UIN) {
      throw new Error(`門牌 #${this.uin} 無權呼叫 /api/mint-invites（僅創始管理門牌 #${ADMIN_MINT_UIN} 具簽發權限）`);
    }
    const safeCount = Math.min(Math.max(Number(count) || 1, 1), 20);
    const resUin = reservedUin ? String(reservedUin).trim() : null;
    const ts = Date.now();
    const sig = await signText(
      `mint:${this.uin}:${safeCount}:${resUin || ""}:${ts}`,
      this.keys.signPrivJwk
    );

    const res = await fetch(`${this.serverUrl}/api/mint-invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: this.uin,
        count: safeCount,
        reservedUin: resUin,
        ts,
        sig
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    const data = await readJsonResponse(res);
    if (!res.ok || !data.ok) {
      throw new Error(`簽發邀請碼失敗：${data.error || `HTTP ${res.status}`}`);
    }
    const minted = Array.isArray(data.invites) ? data.invites : [];
    this.unusedInvites.push(...minted);
    await this.saveIdentity();
    return minted;
  }

  /**
   * 領取滿 7 天且具跨日上線紀錄之專屬邀請碼（POST /api/claim-invites），並存入 unusedInvites
   */
  async claimInvites() {
    await this.ensureIdentity();
    const ts = Date.now();
    const sig = await signText(`claim-invites:${this.uin}:${ts}`, this.keys.signPrivJwk);

    const res = await fetch(`${this.serverUrl}/api/claim-invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: this.uin,
        ts,
        sig
      }),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    const data = await readJsonResponse(res);
    if (!res.ok || !data.ok) {
      throw new Error(`領取邀請碼失敗：${data.error || `HTTP ${res.status}`}`);
    }
    const claimed = Array.isArray(data.invites) ? data.invites : [];
    this.unusedInvites.push(...claimed);
    await this.saveIdentity();
    return claimed;
  }

  /**
   * 對帳磁碟上未完成之兩階段金鑰輪換（pendingRotation）：
   * - 若目錄公鑰已等於 pendingRotation：將舊 X25519 私鑰移入 prevEncKeys（保留 30 天）並升格新金鑰。
   * - 若目錄仍為舊公鑰：以舊鑰與 pendingRotation 新鑰重簽最新 ts 完成 /api/rotate-keys 後升格存檔。
   */
  async _reconcilePendingRotation() {
    if (!this.pendingRotation || !this.uin || !this.keys) return;
    const pending = this.pendingRotation;

    const res = await fetch(`${this.serverUrl}/api/lookup/${encodeURIComponent(this.uin)}`, {
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
    const data = await readJsonResponse(res);
    if (!res.ok || !data.ok || !data.account) {
      throw new Error(
        `無法對帳未完成的金鑰輪換（查詢門牌 #${this.uin} 失敗：${data.error || `HTTP ${res.status}`}）`
      );
    }

    const dirAcc = data.account;
    if (dirAcc.signPub === pending.signPub && dirAcc.encPub === pending.encPub) {
      this.prevEncKeys = pruneRetiredEncKeys([
        ...this.prevEncKeys,
        {
          encPub: this.keys.encPub,
          encPrivJwk: this.keys.encPrivJwk,
          retiredAt: Date.now()
        }
      ]);
      this.keys = {
        signPub: pending.signPub,
        encPub: pending.encPub,
        signPrivJwk: pending.signPrivJwk,
        encPrivJwk: pending.encPrivJwk
      };
      this.pendingRotation = null;
      await this.saveIdentity();
      this.emit("keys-rotated", {
        ok: true,
        uin: this.uin,
        signPub: this.keys.signPub,
        encPub: this.keys.encPub,
        rotationChain: Array.isArray(dirAcc.rotationChain) ? dirAcc.rotationChain : [],
        recovered: true
      });
      return;
    }

    if (dirAcc.signPub === this.keys.signPub) {
      const ts = Date.now();
      const msgText = `rotate-keys:${this.uin}:${pending.signPub}:${pending.encPub}:${ts}`;
      const oldSig = await signText(msgText, this.keys.signPrivJwk);
      const newSig = await signText(msgText, pending.signPrivJwk);

      const rotRes = await fetch(`${this.serverUrl}/api/rotate-keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uin: this.uin,
          newSignPub: pending.signPub,
          newEncPub: pending.encPub,
          ts,
          oldSig,
          newSig
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
      const rotData = await readJsonResponse(rotRes);
      if (rotRes.ok && rotData.ok) {
        this.prevEncKeys = pruneRetiredEncKeys([
          ...this.prevEncKeys,
          {
            encPub: this.keys.encPub,
            encPrivJwk: this.keys.encPrivJwk,
            retiredAt: Date.now()
          }
        ]);
        this.keys = {
          signPub: pending.signPub,
          encPub: pending.encPub,
          signPrivJwk: pending.signPrivJwk,
          encPrivJwk: pending.encPrivJwk
        };
        this.pendingRotation = null;
        await this.saveIdentity();
        this.emit("keys-rotated", {
          ok: true,
          uin: this.uin,
          signPub: this.keys.signPub,
          encPub: this.keys.encPub,
          rotationChain: Array.isArray(rotData.rotationChain) ? rotData.rotationChain : [],
          recovered: true
        });
        return;
      }

      if (rotRes.status >= 400 && rotRes.status < 500 && rotRes.status !== 429) {
        this.pendingRotation = null;
        await this.saveIdentity();
        return;
      }
      throw new Error(`續傳未完成的金鑰輪換失敗（HTTP ${rotRes.status}）：${rotData.error || "暫時性錯誤"}`);
    }

    throw new Error(`門牌 #${this.uin} 目錄公鑰與本機舊鑰及 pendingRotation 皆不符，請檢查金鑰檔`);
  }

  /**
   * 兩階段安全輪換 Bot 自身之 Ed25519 + X25519 金鑰對（POST /api/rotate-keys）：
   * 1. 呼叫伺服器前先將 pendingRotation 原子寫入 0600 keyFile（防網路中斷導致新私鑰遺失報廢）
   * 2. 成功後將舊 X25519 私鑰移入 prevEncKeys（保留 30 天供解密離線舊信）、升格新金鑰並重連
   * 3. 明確 HTTP 4xx 永久拒絕則清除 pendingRotation；網路／逾時／5xx 則保留待下次啟動對帳復原
   */
  async rotateKeys() {
    await this.ensureIdentity();
    if (this.pendingRotation && this.pendingRotation.signPub) {
      // R4 Medium #1(b): Never overwrite an un-reconciled pendingRotation; resume reconciliation first!
      await this._reconcilePendingRotation();
      if (!this.pendingRotation) {
        return {
          ok: true,
          uin: this.uin,
          signPub: this.keys.signPub,
          encPub: this.keys.encPub,
          recovered: true
        };
      }
    }
    const oldKeys = this.keys;
    const newBundle = await generateIdentityBundle();
    const ts = Date.now();
    const msgText = `rotate-keys:${this.uin}:${newBundle.signPub}:${newBundle.encPub}:${ts}`;
    const oldSig = await signText(msgText, oldKeys.signPrivJwk);
    const newSig = await signText(msgText, newBundle.signPrivJwk);

    // 階段 1：先持久化 pendingRotation 至磁碟（若無 keyFile 則暫存於記憶體）
    this.pendingRotation = {
      signPub: newBundle.signPub,
      encPub: newBundle.encPub,
      signPrivJwk: newBundle.signPrivJwk,
      encPrivJwk: newBundle.encPrivJwk,
      ts
    };
    await this.saveIdentity();

    // 階段 2：送出雙簽章輪換請求
    let res;
    try {
      res = await fetch(`${this.serverUrl}/api/rotate-keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uin: this.uin,
          newSignPub: newBundle.signPub,
          newEncPub: newBundle.encPub,
          ts,
          oldSig,
          newSig
        }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
    } catch (fetchErr) {
      const err = new Error(
        `金鑰輪換因網路中斷或逾時無法確認結果，已保留 pendingRotation 供下次啟動自動與目錄對帳復原：${fetchErr?.message || fetchErr}`
      );
      err.transient = true;
      throw err;
    }

    if (res.status >= 500 || res.status === 429) {
      const err = new Error(
        `金鑰輪換遭遇暫時性伺服器錯誤 (HTTP ${res.status})，已保留 pendingRotation 供下次啟動自動與目錄對帳復原`
      );
      err.transient = true;
      throw err;
    }

    let data;
    try {
      data = await readJsonResponse(res);
    } catch (parseErr) {
      const err = new Error(
        `金鑰輪換回應解析失敗，已保留 pendingRotation 供下次啟動自動與目錄對帳復原：${parseErr?.message || parseErr}`
      );
      err.transient = true;
      throw err;
    }

    if (!res.ok || !data.ok) {
      // R4 Medium #1: Only clear pendingRotation if directory lookup confirms server STILL holds oldKeys.signPub!
      try {
        const chkRes = await fetch(`${this.serverUrl}/api/lookup/${encodeURIComponent(this.uin)}`, {
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
        });
        const chkData = await readJsonResponse(chkRes);
        if (chkRes.ok && chkData?.account?.signPub === newBundle.signPub) {
          this.prevEncKeys = pruneRetiredEncKeys([
            ...this.prevEncKeys,
            { encPub: oldKeys.encPub, encPrivJwk: oldKeys.encPrivJwk, retiredAt: Date.now() }
          ]);
          this.keys = newBundle;
          this.pendingRotation = null;
          await this.saveIdentity();
          return { ok: true, uin: this.uin, signPub: newBundle.signPub, encPub: newBundle.encPub, recovered: true };
        }
        if (chkRes.ok && chkData?.account?.signPub === oldKeys.signPub) {
          this.pendingRotation = null;
          await this.saveIdentity();
        }
      } catch {
        // Ambiguous — keep pendingRotation intact!
      }
      throw new Error(`金鑰輪換失敗：${data.error || `HTTP ${res.status}`}`);
    }

    this.prevEncKeys = pruneRetiredEncKeys([
      ...this.prevEncKeys,
      {
        encPub: oldKeys.encPub,
        encPrivJwk: oldKeys.encPrivJwk,
        retiredAt: Date.now()
      }
    ]);
    this.keys = newBundle;
    this.pendingRotation = null;
    await this.saveIdentity();

    const rotationChain = Array.isArray(data.rotationChain) ? data.rotationChain : [];
    const result = {
      ok: true,
      uin: this.uin,
      signPub: newBundle.signPub,
      encPub: newBundle.encPub,
      rotationChain
    };
    this.emit("keys-rotated", result);

    if (
      this._ws &&
      (this._ws.readyState === WebSocket.OPEN || this._ws.readyState === WebSocket.CONNECTING)
    ) {
      try {
        this._ws.close(4010, "keys_rotated");
      } catch {
        // 忽略已關閉連線
      }
    }

    return result;
  }

  /**
   * 查詢正式公民的公開金鑰與狀態，並快取於有界 LRU peers（404 負快取 60 秒）
   * - 若遇網路／逾時／HTTP 429／HTTP 5xx 等暫時性錯誤，於拋出的 Error 標記 `err.transient = true`
   * - 若已鎖定之公民公鑰發生變更，必須通過 `verifyRotationChain` 端對端簽章鏈驗證才允許更新快取
   */
  async lookupAccount(uin, { bypassNegativeCache = false } = {}) {
    const clean = String(uin || "").trim();
    if (classifyPeerId(clean) !== "citizen") {
      return null;
    }

    const now = Date.now();
    if (!bypassNegativeCache) {
      const negExp = this._negativeLookups.get(clean);
      if (negExp && negExp > now) {
        return null;
      }
      if (negExp) {
        this._negativeLookups.delete(clean);
      }
    }

    let res;
    try {
      res = await fetch(`${this.serverUrl}/api/lookup/${encodeURIComponent(clean)}`, {
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
    } catch (fetchErr) {
      const err = new Error(`查詢門牌 #${clean} 網路或逾時異常：${fetchErr?.message || fetchErr}`);
      err.transient = true;
      throw err;
    }

    if (res.status === 404) {
      this._lruSet(this._negativeLookups, clean, now + NEGATIVE_LOOKUP_TTL_MS, MAX_NEGATIVE_LOOKUP_CACHE);
      return null;
    }

    if (res.status >= 500 || res.status === 429) {
      const err = new Error(`查詢門牌 #${clean} 暫時不可用 (HTTP ${res.status})`);
      err.transient = true;
      throw err;
    }

    let data;
    try {
      data = await readJsonResponse(res);
    } catch (parseErr) {
      const err = new Error(parseErr?.message || `查詢門牌 #${clean} 回應解析失敗`);
      err.transient = true;
      throw err;
    }

    if (!res.ok || !data.ok || !data.account) {
      throw new Error(`查詢門牌 #${clean} 失敗：${data.error || `HTTP ${res.status}`}`);
    }

    const acc = data.account;
    this._negativeLookups.delete(clean);

    const existing = this._lruGet(this.peers, acc.uin);
    if (existing && !existing.isGuest && (existing.signPub !== acc.signPub || existing.encPub !== acc.encPub)) {
      const rotatedOk = await verifyRotationChain(
        acc.uin,
        existing.signPub,
        existing.encPub,
        acc.signPub,
        acc.encPub,
        acc.rotationChain
      );
      if (!rotatedOk) {
        throw new Error(`門牌 #${acc.uin} 目錄公鑰與既鎖定紀錄不符且未通過輪換證明鏈驗證，拒絕覆寫`);
      }
    }

    this._lruSet(
      this.peers,
      acc.uin,
      {
        id: acc.uin,
        encPub: acc.encPub,
        signPub: acc.signPub,
        nick: acc.publicProfile?.nick || existing?.nick || "",
        isGuest: false,
        updatedAt: now
      },
      MAX_PEERS_CACHE
    );
    return acc;
  }

  /**
   * 解析對象的 X25519 加密公鑰（優先讀取已驗證快取；永久門牌則向目錄查詢）
   */
  async resolvePeerEncPub(targetId) {
    const clean = String(targetId || "").trim();
    const cached = this._lruGet(this.peers, clean);
    if (cached?.encPub) return cached.encPub;

    if (classifyPeerId(clean) === "citizen") {
      const acc = await this.lookupAccount(clean);
      if (acc?.encPub) return acc.encPub;
    }

    throw new Error(`找不到對象 ${clean} 的 X25519 加密公鑰`);
  }

  /**
   * 註冊訊息處理器（收到 note 或 knock 解密封包時觸發）
   * @param {(ctx: object) => Promise<void> | void} handler
   */
  onMessage(handler) {
    if (typeof handler !== "function") {
      throw new TypeError("onMessage 需要傳入函式");
    }
    this._messageHandlers.push(handler);
    return this;
  }

  /**
   * 啟動 Bot：載入或註冊身分、同步公開門牌、建立 WebSocket 加密連線
   */
  async start() {
    this._stopped = false;
    await this.ensureIdentity();

    if (this.syncProfileOnStart && this._loadedFromDisk && this._explicitProfile) {
      await this.updateProfile(this.profile, this.isBot);
    }

    await this._openSocket();
    return this;
  }

  async connect() {
    return this.start();
  }

  /**
   * 停止 Bot 並關閉 WebSocket 與重連排程
   */
  async stop() {
    this._stopped = true;
    this._clearTimers();
    this._rejectAllPendingAcks(new Error("Bot 已停止連線"));
    if (this._ws) {
      const ws = this._ws;
      this._ws = null;
      this._connected = false;
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, "bot_stop");
        }
      } catch {
        // 忽略已關閉狀態
      }
    }
  }

  async close() {
    return this.stop();
  }

  /**
   * 更新在線狀態與狀態文字
   */
  setPresence({ status, statusText, plazaVisible, plazaNick, plazaTags } = {}) {
    if (status) this.status = status;
    if (statusText !== undefined) this.statusText = String(statusText);
    if (!this._connected) return;
    this._sendJson({
      type: "presence",
      status: this.status,
      statusText: this.statusText,
      ...(typeof plazaVisible === "boolean" ? { plazaVisible } : {}),
      ...(typeof plazaNick === "string" ? { plazaNick } : {}),
      ...(Array.isArray(plazaTags) ? { plazaTags } : {})
    });
  }

  /**
   * 封裝並傳送收件門牌綁定之 v2 Sealed Envelope 加密封包
   */
  async sendPacket(to, packet, options = {}) {
    if (!this._ws || !this._connected || this._ws.readyState !== WebSocket.OPEN) {
      throw new Error("WebSocket 尚未完成連線驗證，無法傳送密封封包");
    }

    const toId = String(to || "").trim();
    if (!classifyPeerId(toId)) {
      throw new Error(`無效的收件人編號格式：${toId}`);
    }

    const recipientEncPub = options.recipientEncPub || (await this.resolvePeerEncPub(toId));
    const packetWithId = {
      id: packet.id || randomId(10),
      ts: packet.ts || Date.now(),
      kind: packet.kind,
      body: packet.body ?? {}
    };

    const seal = await sealEnvelope({
      senderIdentity: this.getIdentity(),
      recipientId: toId,
      recipientEncPubX: recipientEncPub,
      packet: packetWithId
    });

    const ephemeral = Boolean(options.ephemeral);
    const frame = {
      type: "relay",
      to: toId,
      ephemeral,
      seal
    };

    if (options.awaitAck) {
      const reqId = randomId(8);
      frame.reqId = reqId;
      const ackPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this._pendingAcks.delete(reqId);
          reject(new Error(`等待 ${toId} 的 relay-ack 逾時`));
        }, options.ackTimeoutMs || 10000);
        this._pendingAcks.set(reqId, { resolve, reject, timer });
      });
      this._sendJson(frame);
      const ack = await ackPromise;
      return { ...ack, packetId: packetWithId.id };
    }

    this._sendJson(frame);
    return { to: toId, packetId: packetWithId.id };
  }

  /**
   * 傳送無聲紙條（kind: "note"）
   */
  async sendNote(to, text, actions = [], options = {}) {
    return this.sendPacket(
      to,
      {
        kind: "note",
        body: {
          text: String(text ?? ""),
          replyTo: options.replyTo ?? null,
          actions: Array.isArray(actions) ? actions : []
        }
      },
      { ...options, ephemeral: false }
    );
  }

  /**
   * 傳送有聲敲門（kind: "knock"）
   */
  async sendKnock(to, text, options = {}) {
    return this.sendPacket(
      to,
      {
        kind: "knock",
        body: {
          text: String(text ?? "")
        }
      },
      { ...options, ephemeral: false }
    );
  }

  /**
   * 即時加密串流回覆（O(N) 增量頻寬＋異常必送 stream-done 落定保障）：
   * - 逐段僅傳送 kind: "stream-chunk"（{ msgId, delta }，ephemeral: true）
   * - 無論正常完成或中途拋錯，皆確保以 kind: "stream-done"（ephemeral: false）落定，
   *   避免前端停留在永久閃爍游標狀態。
   *
   * 支援兩種傳入形式：
   * 1. AsyncIterable / AsyncGenerator（yield 文字片段）
   * 2. async callback: async (pushChunk) => { await pushChunk("片段"); }
   */
  async sendStream(to, asyncGeneratorOrCallback, actions = [], options = {}) {
    const msgId = options.msgId || `msg_${randomId(8)}`;
    let fullText = "";
    let finalActions = Array.isArray(actions) ? actions : [];
    let sentAnyChunk = false;
    let streamErr = null;
    let streamFinalized = false;

    const minIntervalMs = Math.max(0, Number(options.minChunkIntervalMs ?? 80));
    let pendingDelta = "";
    let lastSentAt = 0;

    const flushPendingChunks = async () => {
      if (!pendingDelta) return;
      const deltaToSend = pendingDelta;
      pendingDelta = "";
      lastSentAt = Date.now();
      sentAnyChunk = true;
      await this.sendPacket(
        to,
        {
          kind: "stream-chunk",
          body: { msgId, delta: deltaToSend }
        },
        { ...options, ephemeral: true, awaitAck: false }
      );
    };

    const pushChunk = async (chunk) => {
      const delta = typeof chunk === "string" ? chunk : chunk?.delta;
      if (!delta) return;
      fullText += delta;
      pendingDelta += delta;
      if (minIntervalMs === 0 || Date.now() - lastSentAt >= minIntervalMs) {
        await flushPendingChunks();
      }
    };

    const consumeIterable = async (iterable) => {
      for await (const chunk of iterable) {
        if (chunk && typeof chunk === "object" && Array.isArray(chunk.actions)) {
          finalActions = chunk.actions;
        }
        await pushChunk(chunk);
      }
      await flushPendingChunks();
    };

    try {
      if (typeof asyncGeneratorOrCallback === "function") {
        const result = await asyncGeneratorOrCallback(pushChunk);
        if (result && typeof result[Symbol.asyncIterator] === "function") {
          await consumeIterable(result);
        } else if (typeof result === "string" && result.length > 0 && fullText.length === 0) {
          await pushChunk(result);
        } else if (result && typeof result === "object") {
          if (typeof result.text === "string" && result.text.length > 0 && fullText.length === 0) {
            await pushChunk(result.text);
          }
          if (Array.isArray(result.actions)) {
            finalActions = result.actions;
          }
        }
      } else if (asyncGeneratorOrCallback && typeof asyncGeneratorOrCallback[Symbol.asyncIterator] === "function") {
        await consumeIterable(asyncGeneratorOrCallback);
      } else if (typeof asyncGeneratorOrCallback === "string") {
        await pushChunk(asyncGeneratorOrCallback);
      } else {
        throw new TypeError("sendStream 第二個參數須為 AsyncGenerator、AsyncIterable、回呼函式或字串");
      }
      await flushPendingChunks();
    } catch (err) {
      streamErr = err instanceof Error ? err : new Error(String(err || "串流生成失敗"));
    } finally {
      const shouldSendDone = !streamErr || sentAnyChunk || !options.allowEmptyFallback;
      if (shouldSendDone) {
        let finalizedText = fullText;
        if (streamErr) {
          const notice = "（回覆生成途中發生異常，已結束本次串流，請稍後再試）";
          finalizedText = fullText ? `${fullText}\n\n${notice}` : notice;
        }

        if (!streamErr && typeof actions === "function") {
          try {
            const computed = await actions(finalizedText);
            if (Array.isArray(computed)) finalActions = computed;
          } catch (actErr) {
            this._emitSafeError(actErr, "sendStream:actions");
          }
        }

        if (this._connected && this._ws && this._ws.readyState === WebSocket.OPEN) {
          try {
            await this.sendPacket(
              to,
              {
                kind: "stream-done",
                body: {
                  msgId,
                  text: finalizedText,
                  actions: finalActions
                }
              },
              { ...options, ephemeral: false }
            );
            streamFinalized = true;
          } catch (doneErr) {
            this._emitSafeError(doneErr, "sendStream:stream-done");
          }
        }
      }
    }

    if (streamErr) {
      streamErr.streamFinalized = streamFinalized;
      throw streamErr;
    }

    return { msgId, text: fullText, actions: finalActions };
  }

  /**
   * 贈送一張正式公民邀請碼（kind: "invite-gift"）：
   * - 自動從 unusedInvites 取用一張並原子寫回 keyFile
   * - 僅創始管理門牌 #404 在庫存為空時可自動呼叫 POST /api/mint-invites 補發
   */
  async giftInviteTo(to, note = "感謝體驗，送你一張正式公民門牌邀請碼", options = {}) {
    await this.ensureIdentity();
    if (this.unusedInvites.length === 0) {
      if (this.uin === ADMIN_MINT_UIN) {
        await this.mintInvites(5);
      } else {
        const err = new Error("目前沒有可用的邀請碼庫存");
        err.code = "NO_INVITES";
        throw err;
      }
    }

    const inviteCode = this.unusedInvites.shift();
    await this.saveIdentity();

    try {
      await this.sendPacket(
        to,
        {
          kind: "invite-gift",
          body: {
            inviteCode,
            note: String(note || "感謝體驗，送你一張正式公民門牌邀請碼")
          }
        },
        { ...options, ephemeral: false }
      );
    } catch (err) {
      // 傳送失敗則退回庫存避免浪費邀請碼
      this.unusedInvites.unshift(inviteCode);
      await this.saveIdentity();
      throw err;
    }

    return { inviteCode, note };
  }

  _sendJson(obj) {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify(obj));
    }
  }

  _clearTimers() {
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = null;
    }
    if (this._authTimer) {
      clearTimeout(this._authTimer);
      this._authTimer = null;
    }
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _rejectAllPendingAcks(err) {
    for (const [reqId, pending] of this._pendingAcks.entries()) {
      clearTimeout(pending.timer);
      pending.reject(err);
      this._pendingAcks.delete(reqId);
    }
  }

  _openSocket() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settleResolve = (val) => {
        if (!settled) {
          settled = true;
          resolve(val);
        }
      };
      const settleReject = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const ws = new WebSocket(this.wsUrl);
      this._ws = ws;

      ws.addEventListener("open", () => {
        if (this._ws !== ws) return;
        if (this._authTimer) clearTimeout(this._authTimer);
        this._authTimer = setTimeout(() => {
          if (this._ws === ws && !this._connected) {
            const timeoutErr = new Error("WebSocket 身分驗證逾時（15 秒內未收到 auth-ok）");
            this.emit("ws-error", timeoutErr);
            settleReject(timeoutErr);
            try {
              ws.close(4008, "auth_timeout");
            } catch {
              // 忽略
            }
          }
        }, AUTH_TIMEOUT_MS);
      });

      ws.addEventListener("message", (event) => {
        this._handleRawWsMessage(ws, event.data, settleResolve, settleReject).catch((err) => {
          this._emitSafeError(err, "ws-message");
        });
      });

      ws.addEventListener("error", (event) => {
        const err = event?.error || new Error("WebSocket 連線發生錯誤");
        if (!settled) {
          settleReject(err);
        } else {
          this.emit("ws-error", err);
        }
      });

      ws.addEventListener("close", (event) => {
        const code = event?.code ?? 1000;
        const reason = event?.reason || "";
        const wasCurrent = this._ws === ws;
        if (wasCurrent) {
          this._ws = null;
          this._connected = false;
          if (this._keepaliveTimer) {
            clearInterval(this._keepaliveTimer);
            this._keepaliveTimer = null;
          }
          if (this._authTimer) {
            clearTimeout(this._authTimer);
            this._authTimer = null;
          }
          this._rejectAllPendingAcks(new Error(`WebSocket 已斷線 (${code} ${reason})`));
        }

        if (!settled) {
          settleReject(new Error(`WebSocket 在驗證完成前關閉 (${code} ${reason})`));
        }

        if (wasCurrent && FATAL_WS_CLOSE_CODES.has(code)) {
          this._stopped = true;
          this._clearTimers();
          this.emit("auth-rejected", { code, reason });
        }

        this.emit("disconnect", { code, reason });

        if (wasCurrent && !this._stopped && this.autoReconnect && !FATAL_WS_CLOSE_CODES.has(code)) {
          this._scheduleReconnect();
        }
      });
    });
  }

  _scheduleReconnect() {
    if (this._reconnectTimer || this._stopped) return;
    const delay = Math.min(
      this.reconnectBaseMs * Math.pow(2, this._reconnectAttempt),
      30000
    );
    const jitter = Math.floor(Math.random() * 400);
    this._reconnectAttempt += 1;
    this.emit("reconnecting", { attempt: this._reconnectAttempt, delayMs: delay + jitter });

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._stopped) return;
      this._openSocket().catch((err) => {
        this.emit("ws-error", err);
        if (!this._stopped && this.autoReconnect) {
          this._scheduleReconnect();
        }
      });
    }, delay + jitter);
  }

  async _handleRawWsMessage(ws, rawData, settleResolve, settleReject) {
    if (this._ws === ws) {
      this.lastPongAt = Date.now();
    }

    let msg;
    try {
      const text = typeof rawData === "string"
        ? rawData
        : new TextDecoder().decode(rawData);
      msg = JSON.parse(text);
    } catch {
      return;
    }

    if (msg.type === "challenge" && msg.nonce) {
      const sig = await signText(`ws-auth:citizen:${this.uin}:${msg.nonce}`, this.keys.signPrivJwk);
      this._sendJson({
        type: "auth",
        mode: "citizen",
        id: this.uin,
        sig,
        status: this.status,
        statusText: this.statusText,
        plazaVisible: false,
        plazaNick: this.profile?.nick || "",
        plazaTags: Array.isArray(this.profile?.tags) ? this.profile.tags : [],
        watch: this.watch
      });
      return;
    }

    if (msg.type === "auth-ok") {
      if (this._authTimer) {
        clearTimeout(this._authTimer);
        this._authTimer = null;
      }
      this._connected = true;
      this._reconnectAttempt = 0;
      this.lastPongAt = Date.now();

      if (this._keepaliveTimer) clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = setInterval(() => {
        if (this._ws !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastPongAt > this.pingIntervalMs * 2.5) {
          this.emit("ws-error", new Error("WebSocket 半開連線逾時（未收到心跳回應），強制關閉以重連"));
          try {
            ws.close(4009, "pong_timeout");
          } catch {
            // 忽略
          }
          return;
        }
        try {
          // 精確送出 '{"type":"ping"}' 字串，匹配 Durable Object Hibernation 自動回應
          ws.send('{"type":"ping"}');
        } catch {
          try {
            ws.close(4009, "ping_failed");
          } catch {
            // 忽略
          }
        }
      }, this.pingIntervalMs);

      const readyInfo = {
        uin: this.uin,
        mode: msg.mode,
        watchedPresence: msg.watchedPresence || {}
      };
      this.emit("ready", readyInfo);
      settleResolve(readyInfo);
      return;
    }

    if (msg.type === "pong") {
      this.lastPongAt = Date.now();
      return;
    }

    if (msg.type === "relay-ack" && msg.reqId) {
      const pending = this._pendingAcks.get(msg.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this._pendingAcks.delete(msg.reqId);
        pending.resolve(msg);
      }
      this.emit("relay-ack", msg);
      return;
    }

    if (msg.type === "presence-update") {
      this.emit("presence", msg);
      return;
    }

    if (msg.type === "error") {
      const err = new Error(msg.error || "伺服器回報錯誤");
      if (!this._connected) {
        settleReject(err);
      }
      this.emit("server-error", msg);
      return;
    }

    if (msg.type === "sealed" && msg.seal) {
      await this._handleSealedFrame(ws, msg);
    }
  }

  async _handleSealedFrame(ws, frame) {
    const sendMailboxAck = () => {
      if (frame.mailboxId !== undefined && frame.mailboxId !== null) {
        const mId = Number(frame.mailboxId);
        if (Number.isInteger(mId) && mId > 0 && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "mailbox-ack", ids: [mId] }));
          } catch {
            // 忽略已關閉連線
          }
        }
      }
    };

    // 1. 嚴格解封並驗證內層簽章、收件門牌綁定、訪客雜湊綁定與權威公鑰（支援聯絡人金鑰輪換鏈）
    let inner;
    try {
      inner = await openEnvelope({
        seal: frame.seal,
        recipientIdentity: this.getIdentity(),
        referenceNow: frame.queuedAt || Date.now(),
        resolveExpectedSignPub: async (candidateInner, senderType) => {
          const fromId = String(candidateInner.from || "").trim();

          if (senderType === "citizen") {
            const cached = this._lruGet(this.peers, fromId);
            if (cached && !cached.isGuest) {
              if (cached.signPub === candidateInner.fromSignPub && cached.encPub === candidateInner.fromEncPub) {
                return cached.signPub;
              }
              // 快取簽章或加密公鑰任一不符時，主動查目錄並以 6 參數 verifyRotationChain 驗證合法輪換
              let refreshed;
              try {
                refreshed = await this.lookupAccount(fromId, { bypassNegativeCache: true });
              } catch (lookupErr) {
                const err = new Error(`無法驗證公民 #${fromId} 公鑰輪換狀態：${lookupErr.message}`);
                err.transient = Boolean(lookupErr?.transient);
                throw err;
              }
              if (
                refreshed &&
                refreshed.signPub === candidateInner.fromSignPub &&
                refreshed.encPub === candidateInner.fromEncPub
              ) {
                return refreshed.signPub;
              }
              throw new Error(`公民 #${fromId} 公鑰與已鎖定快取及目錄不符，已拒絕封包`);
            }

            let acc;
            try {
              acc = await this.lookupAccount(fromId);
            } catch (lookupErr) {
              const err = new Error(`無法查詢公民 #${fromId} 公開目錄：${lookupErr.message}`);
              err.transient = Boolean(lookupErr?.transient);
              throw err;
            }
            if (!acc || !acc.signPub) {
              throw new Error(`公民 #${fromId} 不存在於公開目錄，已拒絕未驗證封包`);
            }
            if (acc.signPub !== candidateInner.fromSignPub || acc.encPub !== candidateInner.fromEncPub) {
              throw new Error(`公民 #${fromId} 公鑰與目錄紀錄不符，已拒絕封包`);
            }
            return acc.signPub;
          }

          if (senderType === "guest") {
            const expectedGuestId = await deriveGuestIdFromSignPub(candidateInner.fromSignPub);
            if (fromId !== expectedGuestId) {
              throw new Error(`訪客編號 ${fromId} 與 Ed25519 公鑰雜湊不符`);
            }
            const cached = this._lruGet(this.peers, fromId);
            if (cached) {
              if (!cached.isGuest || cached.signPub !== candidateInner.fromSignPub) {
                throw new Error(`訪客 ${fromId} 簽章公鑰與 TOFU 鎖定紀錄不符，拒絕覆寫`);
              }
              return cached.signPub;
            }
            return candidateInner.fromSignPub;
          }

          throw new Error(`不支援的寄件人身分型別：${senderType}`);
        }
      });
    } catch (err) {
      this.emit("decrypt-error", err);
      // 暫時性錯誤（網路／逾時／5xx／429）絕不送 mailbox-ack，保留離線信供下次重連重送
      if (err?.transient === true) {
        return;
      }
      // 永久性無效封包（404、簽章不符、公鑰不符、收件綁定不符、過期或損毀）清除離線壞信
      sendMailboxAck();
      return;
    }

    const fromId = String(inner.from || "").trim();
    const senderType = classifyPeerId(fromId);
    if (!senderType || !inner.fromEncPub || !inner.fromSignPub) {
      sendMailboxAck();
      return;
    }
    const isGuest = senderType === "guest";

    // 2. 完整驗章通過後才更新 peers LRU（絕不覆寫未經輪換驗證之公民金鑰或訪客 TOFU 金鑰）
    const existingPeer = this._lruGet(this.peers, fromId);
    if (isGuest) {
      if (!existingPeer) {
        this._lruSet(
          this.peers,
          fromId,
          {
            id: fromId,
            encPub: inner.fromEncPub,
            signPub: inner.fromSignPub,
            nick: inner.fromNick || "",
            isGuest: true,
            updatedAt: Date.now()
          },
          MAX_PEERS_CACHE
        );
      } else {
        if (existingPeer.signPub !== inner.fromSignPub) {
          this.emit("decrypt-error", new Error(`訪客 ${fromId} 簽章公鑰與既鎖定紀錄不符`));
          sendMailboxAck();
          return;
        }
        this._lruSet(
          this.peers,
          fromId,
          {
            ...existingPeer,
            nick: inner.fromNick || existingPeer.nick || "",
            updatedAt: Date.now()
          },
          MAX_PEERS_CACHE
        );
      }
    } else if (existingPeer && !existingPeer.isGuest) {
      this._lruSet(
        this.peers,
        fromId,
        {
          ...existingPeer,
          nick: inner.fromNick || existingPeer.nick || "",
          updatedAt: Date.now()
        },
        MAX_PEERS_CACHE
      );
    }

    // 3. 重放封包去重（bounded LRU Set max 2000）；確認去重狀態後送出 mailbox-ack
    const packetId = String(inner.id || "").trim();
    const replayKey = `${fromId}:${packetId}`;
    if (!packetId || this.seenPacketIds.has(replayKey)) {
      sendMailboxAck();
      this.emit("duplicate-packet", { from: fromId, id: packetId, kind: inner.kind });
      return;
    }
    this._lruSetAdd(this.seenPacketIds, replayKey, MAX_SEEN_PACKET_IDS);

    // 4. 驗章、更新 peers 與去重皆完成，進入使用者處理器前正式確認焚毀離線信箱
    sendMailboxAck();

    const queuedAt = frame.queuedAt ?? null;
    this.emit("packet", { packet: inner, queuedAt });

    // 若收到公民無聲金鑰輪換通知（kind: "key-rotated"），已於前述驗章流程刷新公鑰快取，直接結束不觸發 onMessage
    if (inner.kind === "key-rotated") {
      this.emit("peer-key-rotated", {
        from: fromId,
        signPub: inner.fromSignPub,
        encPub: inner.fromEncPub
      });
      return;
    }

    // 若解開公民來訊時發現對方仍使用舊版退休 X25519 公鑰加密，自動回送無聲 key-rotated 協助刷新公鑰
    if (
      !isGuest &&
      inner.usedRetiredEncPub === true &&
      this._connected &&
      this._ws &&
      this._ws.readyState === WebSocket.OPEN
    ) {
      const replyEncPub = this._lruGet(this.peers, fromId)?.encPub || inner.fromEncPub;
      this.sendPacket(
        fromId,
        {
          kind: "key-rotated",
          body: { ts: Date.now() }
        },
        { recipientEncPub: replyEncPub, ephemeral: false }
      ).catch(() => {});
    }

    if (inner.kind === "note" || inner.kind === "knock") {
      // 回訊優先採用已鎖定快取之目錄／TOFU 加密公鑰
      const replyEncPub = this._lruGet(this.peers, fromId)?.encPub || inner.fromEncPub;
      const ctx = {
        from: fromId,
        isGuest,
        senderType,
        nick: inner.fromNick || (isGuest ? `訪客 ${fromId}` : `公民 #${fromId}`),
        kind: inner.kind,
        text: typeof inner.body?.text === "string" ? inner.body.text : "",
        packet: inner,
        queuedAt,
        bot: this,
        replyNote: (text, actions = [], opts = {}) =>
          this.sendNote(fromId, text, actions, { ...opts, recipientEncPub: replyEncPub }),
        replyKnock: (text, opts = {}) =>
          this.sendKnock(fromId, text, { ...opts, recipientEncPub: replyEncPub }),
        replyStream: (genOrCb, actions = [], opts = {}) =>
          this.sendStream(fromId, genOrCb, actions, { ...opts, recipientEncPub: replyEncPub }),
        giftInvite: (note = "感謝體驗，送你一張正式公民門牌邀請碼", opts = {}) =>
          this.giftInviteTo(fromId, note, { ...opts, recipientEncPub: replyEncPub })
      };

      this.emit("message", ctx);
      for (const handler of this._messageHandlers) {
        try {
          await handler(ctx);
        } catch (err) {
          this.emit("handler-error", { err, ctx });
        }
      }
    }
  }
}

export default TcqBot;
