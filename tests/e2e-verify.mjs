#!/usr/bin/env node
/**
 * TCQ — 端對端自動化整合驗證腳本 (Node.js v22+ 零外部依賴)
 *
 * 執行方式：
 *   TCQ_URL=http://127.0.0.1:8787 node tests/e2e-verify.mjs
 *
 * 若目標伺服器已完成初始化，可提供兩張未用邀請碼：
 *   TCQ_URL=http://127.0.0.1:8787 TCQ_INVITE_1=TCQ-... TCQ_INVITE_2=TCQ-... node tests/e2e-verify.mjs
 */

import assert from "node:assert/strict";
import {
  generateIdentityBundle,
  signText,
  sealEnvelope,
  openEnvelope,
  deriveGuestIdFromSignPub,
  solvePow,
  randomId
} from "../public/crypto.mjs";
import { TcqBot } from "../bot/tcq-bot-sdk.mjs";

const SERVER_URL = (process.env.TCQ_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const WS_URL = SERVER_URL.replace(/^http/i, "ws") + "/ws";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(pathname, init = {}) {
  const res = await fetch(`${SERVER_URL}${pathname}`, init);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`預期 JSON 回應，但 ${pathname} 回傳 HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  return { status: res.status, ok: res.ok, data };
}

/**
 * 輕量級 WebSocket 測試用戶端（內建事件佇列，避免 auth-ok 後立即沖出的離線信箱訊息漏接）
 */
class TestWsClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onErr = (ev) => {
        cleanup();
        reject(ev?.error || new Error("WebSocket 連線失敗"));
      };
      const cleanup = () => {
        this.ws.removeEventListener("open", onOpen);
        this.ws.removeEventListener("error", onErr);
      };
      this.ws.addEventListener("open", onOpen);
      this.ws.addEventListener("error", onErr);
    });

    this.ws.addEventListener("message", (event) => {
      let msg;
      try {
        const text = typeof event.data === "string"
          ? event.data
          : new TextDecoder().decode(event.data);
        msg = JSON.parse(text);
      } catch {
        return;
      }
      this._pushMessage(msg);
    });

    this.ws.addEventListener("close", () => {
      this.closed = true;
    });
  }

  _pushMessage(msg) {
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i];
      if (w.predicate(msg)) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
        return;
      }
    }
    this.queue.push(msg);
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  waitFor(predicate, label = "message", timeoutMs = 8000) {
    const idx = this.queue.findIndex(predicate);
    if (idx !== -1) {
      const [found] = this.queue.splice(idx, 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const wIdx = this.waiters.findIndex((w) => w.timer === timer);
        if (wIdx !== -1) this.waiters.splice(wIdx, 1);
        reject(new Error(`等待 ${label} 逾時 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  drainMatching(predicate) {
    const matched = [];
    this.queue = this.queue.filter((m) => {
      if (predicate(m)) {
        matched.push(m);
        return false;
      }
      return true;
    });
    return matched;
  }

  async close() {
    if (!this.ws) return;
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        this.ws.addEventListener(
          "close",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
        try {
          this.ws.close(1000, "test_done");
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }
  }
}

async function connectCitizenWs(citizen) {
  const client = new TestWsClient(WS_URL);
  await client.connect();
  const challenge = await client.waitFor((m) => m.type === "challenge", "challenge");
  assert.ok(challenge.nonce, "伺服器應回傳 challenge nonce");

  const sig = await signText(`ws-auth:citizen:${citizen.uin}:${challenge.nonce}`, citizen.signPrivJwk);
  client.send({
    type: "auth",
    mode: "citizen",
    id: citizen.uin,
    sig,
    status: "online",
    statusText: "E2E 測試在線",
    plazaVisible: false,
    watch: []
  });

  const authOk = await client.waitFor((m) => m.type === "auth-ok", "citizen auth-ok");
  assert.equal(authOk.mode, "citizen");
  assert.equal(authOk.id, citizen.uin);
  return { client, authOk };
}

async function connectGuestWs(guest, targetUin) {
  const client = new TestWsClient(WS_URL);
  await client.connect();
  const challenge = await client.waitFor((m) => m.type === "challenge", "guest challenge");
  assert.ok(challenge.nonce, "訪客應收到 challenge nonce");

  const sig = await signText(`ws-auth:guest:${guest.id}:${challenge.nonce}`, guest.signPrivJwk);
  client.send({
    type: "auth",
    mode: "guest",
    id: guest.id,
    signPub: guest.signPub,
    encPub: guest.encPub,
    targetUin,
    sig
  });

  const authOk = await client.waitFor((m) => m.type === "auth-ok", "guest auth-ok");
  assert.equal(authOk.mode, "guest");
  assert.equal(authOk.id, guest.id);
  assert.equal(authOk.targetAccount?.uin, targetUin);
  return { client, authOk };
}

async function registerCitizenDirect(inviteCode = "", bundle = null, desiredUin = "") {
  const keys = bundle || (await generateIdentityBundle());
  const code = String(inviteCode || "").trim().toUpperCase();
  const cleanDesired = String(desiredUin || "").trim();
  const chRes = await fetchJson("/api/reg-challenge");
  assert.equal(chRes.status, 200, `取得 PoW 挑戰失敗: ${chRes.data?.error}`);
  const powChallenge = chRes.data.challenge;
  const powNonce = await solvePow(powChallenge, chRes.data.difficulty);
  const proofSig = await signText(
    `register:${cleanDesired}:${code}:${powChallenge}:${keys.signPub}:${keys.encPub}`,
    keys.signPrivJwk
  );
  const res = await fetchJson("/api/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      desiredUin: cleanDesired,
      inviteCode: code,
      powChallenge,
      powNonce,
      signPub: keys.signPub,
      encPub: keys.encPub,
      proofSig,
      isBot: false,
      publicProfile: null
    })
  });
  assert.equal(res.status, 200, `註冊公民失敗：${res.data?.error || res.status}`);
  assert.equal(res.data.ok, true);
  assert.match(String(res.data.uin), /^\d{1,9}$/, "註冊後應分配合法數字門牌");
  assert.ok(Array.isArray(res.data.newInvites) && res.data.newInvites.length === 0, "首日新註冊不應立即核發可倍增邀請碼");

  return {
    id: res.data.uin,
    uin: res.data.uin,
    ...keys,
    nick: `公民 #${res.data.uin}`,
    isGuest: false,
    newInvites: res.data.newInvites
  };
}

const results = [];
async function runStep(name, fn) {
  const start = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - start;
    results.push({ name, ok: true, ms, detail: detail || "" });
    console.log(`[PASS] ${name} (${ms}ms)${detail ? ` — ${detail}` : ""}`);
  } catch (err) {
    const ms = Date.now() - start;
    results.push({ name, ok: false, ms, detail: err.message });
    console.error(`[FAIL] ${name} (${ms}ms) — ${err.message}`);
    throw err;
  }
}

async function main() {
  console.log(`=== TCQ 端對端自動化驗證開始 (${SERVER_URL}) ===\n`);

  let citizenInvite = process.env.TCQ_INVITE_1 || "";
  let botInvite = process.env.TCQ_INVITE_2 || "";
  let citizen = null;
  let bot = null;
  let guest = null;
  let guestWs = null;
  let upgradedUin = null;
  let citizenWs1 = null;
  let citizenWs2 = null;

  try {
    // 1. 檢查伺服器資訊、100-999 隨機挑號與 0-99 保留號段防護
    let suggestedUin = "";
    await runStep("1. 伺服器狀態查詢 (/api/info)、隨機挑號與 0-99 保留段檢查", async () => {
      const infoRes = await fetchJson("/api/info");
      assert.equal(infoRes.status, 200);
      assert.equal(infoRes.data.ok, true);

      const sugRes = await fetchJson("/api/suggest-uin");
      assert.equal(sugRes.status, 200);
      assert.match(String(sugRes.data.uin), /^[1-9]\d{2}$/, "隨機挑號應介於 100-999");
      suggestedUin = String(sugRes.data.uin);

      const resCheck = await fetchJson("/api/check-uin/88");
      assert.equal(resCheck.status, 200);
      assert.equal(resCheck.data.reserved, true, "0-99 應標示為保留號段");
      assert.equal(resCheck.data.available, false);

      return `開放自由加入正常，隨機挑出空號 #${suggestedUin}，且 #88 保留段阻擋驗證通過`;
    });

    // 2. 自選號碼註冊正式公民（並驗證重覆撞號攔截）與啟動 AI Bot
    const botProfile = {
      nick: "薩摩 AI 店長",
      bio: "端對端加密直連示範節點 · E2E 自動驗證中",
      tags: ["AI", "官方示範", "加密客服"]
    };

    await runStep("2. 自選 100-999 註冊公民、防重覆撞號攔截與啟動 TcqBot", async () => {
      citizen = await registerCitizenDirect(citizenInvite, null, suggestedUin);
      assert.equal(citizen.uin, suggestedUin, "應成功領取指定的自選號碼");

      // 官方保留號（#101、#404）不可自由領取，只能用啟動權杖核發的保留邀請碼入籍
      let mintedForBot = [];
      const adminToken = process.env.TCQ_TEST_ADMIN_TOKEN || "";
      if (adminToken) {
        const adminPost = (p, body, token) =>
          fetchJson(p, {
            method: "POST",
            headers: { "content-type": "application/json", ...(token ? { "x-admin-token": token } : {}) },
            body: JSON.stringify(body)
          });
        for (const n of ["101", "404", "520", "680"]) {
          const chk = await fetchJson(`/api/check-uin/${n}`);
          assert.equal(chk.data.available, false, `官方保留號 #${n} 不應顯示可領取`);
          await assert.rejects(registerCitizenDirect("", null, n), /官方保留號/, `#${n} 不得自由領取`);
        }
        const boot = await adminPost("/api/bootstrap", {}, adminToken);
        assert.equal(boot.status, 200, "啟動權杖應可核發創世邀請碼");
        const codeFor = (n) => boot.data.genesisInvites.find((g) => g.reservedUin === n)?.code;
        const admin404 = await registerCitizenDirect(codeFor("404"));
        assert.equal(admin404.uin, "404");
        const satsuma = await registerCitizenDirect(codeFor("101"));
        assert.equal(satsuma.uin, "101");

        const mintAs = async (acc) => {
          const ts = Date.now();
          const sig = await signText(`mint:${acc.uin}:2::${ts}`, acc.signPrivJwk);
          return adminPost("/api/mint-invites", { uin: acc.uin, count: 2, reservedUin: null, ts, sig });
        };
        assert.equal((await mintAs(satsuma)).status, 403, "#101 不再具管理權限");
        const mintRes = await mintAs(admin404);
        assert.equal(mintRes.status, 200, "創始管理門牌 #404 簽發邀請碼應成功");
        mintedForBot = mintRes.data.invites || [];

        // 釋出門牌：權杖錯誤 403、#100/#404 拒絕、釋出後 #101 仍為保留號
        const rel = "/api/admin/release-uins";
        assert.equal((await adminPost(rel, { uins: ["101"] })).status, 403);
        assert.equal((await adminPost(rel, { uins: ["101"] }, "wrong")).status, 403);
        assert.equal((await adminPost(rel, { uins: ["101", "404"] }, adminToken)).status, 400);
        assert.equal((await adminPost(rel, { uins: ["100"] }, adminToken)).status, 400);
        const done = await adminPost(rel, { uins: ["101", "998"] }, adminToken);
        assert.deepEqual(done.data.released, ["101"]);
        assert.equal((await fetchJson("/api/lookup/101")).status, 404);
        await assert.rejects(registerCitizenDirect("", null, "101"), /官方保留號/);
      }

      // 驗證重覆搶同一個號碼必須回傳 409
      const dupKeys = await generateIdentityBundle();
      const dupCh = await fetchJson("/api/reg-challenge");
      const dupNonce = await solvePow(dupCh.data.challenge, dupCh.data.difficulty);
      const dupSig = await signText(
        `register:${suggestedUin}::${dupCh.data.challenge}:${dupKeys.signPub}:${dupKeys.encPub}`,
        dupKeys.signPrivJwk
      );
      const dupRes = await fetchJson("/api/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          desiredUin: suggestedUin,
          inviteCode: "",
          powChallenge: dupCh.data.challenge,
          powNonce: dupNonce,
          signPub: dupKeys.signPub,
          encPub: dupKeys.encPub,
          proofSig: dupSig
        })
      });
      assert.equal(dupRes.status, 409, "重覆領取相同門牌應回傳 HTTP 409");

      bot = new TcqBot({
        serverUrl: SERVER_URL,
        keyFile: null, // 測試模式不汙染磁碟
        inviteCode: botInvite,
        isBot: true,
        profile: botProfile,
        status: "online",
        statusText: "E2E 串流測試待命中",
        autoReconnect: false
      });

      bot.onMessage(async (ctx) => {
        if (ctx.text.trim() === "/invite") {
          await ctx.giftInvite("恭喜完成測試，送你一張正式公民門牌邀請碼");
          return;
        }
        await ctx.replyStream(
          async function* () {
            const chunks = ["哈囉！", "已收到你的端對端加密訊息：", `「${ctx.text}」`];
            for (const c of chunks) {
              yield c;
              await sleep(20);
            }
          },
          [{ label: "領取正式公民邀請碼", prompt: "/invite" }]
        );
      });

      await bot.start();
      if (mintedForBot.length > 0) {
        bot.unusedInvites.push(...mintedForBot);
      }
      assert.equal(bot.connected, true);
      assert.ok(bot.uin, "Bot 應成功取得門牌號碼");
      return `公民=#${citizen.uin}, AI Bot=#${bot.uin}`;
    });

    // 3. 驗證探索廣場 (/api/plaza) 與動態 OpenGraph HTML (/<botUin>)
    await runStep("3. 驗證探索廣場 (/api/plaza) 與動態 OpenGraph 門牌頁", async () => {
      const plazaRes = await fetchJson("/api/plaza");
      assert.equal(plazaRes.status, 200);
      assert.equal(plazaRes.data.ok, true);
      const foundBot = plazaRes.data.bots.find((b) => b.uin === bot.uin);
      assert.ok(foundBot, `GET /api/plaza 應列出已上架的 Bot #${bot.uin}`);
      assert.equal(foundBot.isBot, true);
      assert.equal(foundBot.status, "online");
      assert.equal(foundBot.publicProfile?.nick, botProfile.nick);

      const ogRes = await fetch(`${SERVER_URL}/${bot.uin}`);
      assert.equal(ogRes.status, 200, `GET /${bot.uin} 應回傳 HTTP 200`);
      const html = await ogRes.text();
      assert.ok(
        html.includes(`<title>TCQ #${bot.uin} · ${botProfile.nick}</title>`),
        `HTML <title> 未包含動態門牌標題 (bot=#${bot.uin})`
      );
      assert.ok(
        html.includes(`property="og:title" content="TCQ #${bot.uin} · ${botProfile.nick}"`),
        "HTML og:title 未動態套用 Bot 店名"
      );
      return `廣場已收錄 #${bot.uin}，且 /${bot.uin} 正確輸出動態 OpenGraph 標題`;
    });

    // 4. 臨時訪客免邀請碼連線、越權轉發攔截、端對端加密串流驗證
    await runStep("4. 臨時訪客安全邊界檢查與 E2EE 即時串流對話", async () => {
      const guestKeys = await generateIdentityBundle();
      const guestId = await deriveGuestIdFromSignPub(guestKeys.signPub);
      guest = {
        id: guestId,
        ...guestKeys,
        nick: "免註冊測試訪客",
        isGuest: true
      };

      const connected = await connectGuestWs(guest, bot.uin);
      guestWs = connected.client;

      // 4a. 嘗試違規傳送密封信封給非綁定目標 citizen.uin，必須被伺服器拒絕
      const illegalSeal = await sealEnvelope({
        senderIdentity: guest,
        recipientId: citizen.uin,
        recipientEncPubX: citizen.encPub,
        packet: { kind: "note", body: { text: "越權測試" } }
      });
      guestWs.send({
        type: "relay",
        to: citizen.uin,
        ephemeral: false,
        seal: illegalSeal
      });
      const errFrame = await guestWs.waitFor((m) => m.type === "error", "guest boundary error");
      assert.ok(errFrame.error, "訪客傳給非綁定門牌應收到錯誤訊息");

      // 4b. 傳送合法 E2EE 密封訊息給綁定的 Bot，接收 stream-chunk 與 stream-done
      const testPrompt = "測試端對端加密即時串流";
      const sealToBot = await sealEnvelope({
        senderIdentity: guest,
        recipientId: bot.uin,
        recipientEncPubX: bot.keys.encPub,
        packet: { kind: "note", body: { text: testPrompt } }
      });
      guestWs.send({
        type: "relay",
        to: bot.uin,
        ephemeral: false,
        seal: sealToBot
      });

      const chunks = [];
      let donePacket = null;
      const deadline = Date.now() + 8000;
      while (!donePacket && Date.now() < deadline) {
        const frame = await guestWs.waitFor((m) => m.type === "sealed", "bot stream frame", 5000);
        const inner = await openEnvelope({
          seal: frame.seal,
          recipientIdentity: guest,
          expectedSignPubX: bot.keys.signPub
        });
        assert.equal(inner.from, bot.uin);
        if (inner.kind === "stream-chunk") {
          chunks.push(inner.body);
        } else if (inner.kind === "stream-done") {
          donePacket = inner;
        }
      }

      assert.ok(chunks.length >= 2, `應收到多段 stream-chunk，實際收到 ${chunks.length} 段`);
      assert.ok(donePacket, "應收到最終 stream-done 封包");
      assert.equal(donePacket.body.msgId, chunks[0].msgId, "stream-chunk 與 stream-done 的 msgId 須一致");
      assert.ok(donePacket.body.text.includes(testPrompt), "串流最終內容應包含回顯文字");
      assert.ok(Array.isArray(donePacket.body.actions) && donePacket.body.actions.length > 0, "應附帶快捷按鈕 actions");

      return `訪客 ${guest.id} 越權攔截通過，並完成 ${chunks.length} 段加密串流 + stream-done 驗章`;
    });

    // 5. Bot 贈送 invite-gift 邀請碼卡片，訪客原地升級為正式公民
    await runStep("5. Bot 贈送 invite-gift 卡片與訪客原地保留金鑰轉正", async () => {
      const sealInviteReq = await sealEnvelope({
        senderIdentity: guest,
        recipientId: bot.uin,
        recipientEncPubX: bot.keys.encPub,
        packet: { kind: "note", body: { text: "/invite" } }
      });
      guestWs.send({
        type: "relay",
        to: bot.uin,
        ephemeral: false,
        seal: sealInviteReq
      });

      const giftFrame = await guestWs.waitFor((m) => m.type === "sealed", "invite-gift frame");
      const giftInner = await openEnvelope({
        seal: giftFrame.seal,
        recipientIdentity: guest,
        expectedSignPubX: bot.keys.signPub
      });
      assert.equal(giftInner.kind, "invite-gift", "應收到 kind=invite-gift 封包");
      const giftedCode = giftInner.body?.inviteCode;
      assert.match(String(giftedCode), /^TCQ-[A-Z0-9]{4}-[A-Z0-9]{4}$/, "邀請碼格式不正確");

      // 使用訪客既有的 Ed25519/X25519 金鑰原地註冊升級
      const upgraded = await registerCitizenDirect(giftedCode, {
        signPub: guest.signPub,
        encPub: guest.encPub,
        signPrivJwk: guest.signPrivJwk,
        encPrivJwk: guest.encPrivJwk
      });
      upgradedUin = upgraded.uin;

      const lookupRes = await fetchJson(`/api/lookup/${encodeURIComponent(upgradedUin)}`);
      assert.equal(lookupRes.status, 200);
      assert.equal(lookupRes.data.account.signPub, guest.signPub, "轉正後應保留原 Ed25519 公鑰");
      assert.equal(lookupRes.data.account.encPub, guest.encPub, "轉正後應保留原 X25519 公鑰");

      await guestWs.close();
      guestWs = null;
      return `收到邀請碼 ${giftedCode}，原訪客 ${guest.id} 已無縫升級為正式門牌 #${upgradedUin}`;
    });

    // 6. 離線密封信箱投遞與取件即焚毀保證
    await runStep("6. 離線密封信箱 (Sealed Mailbox) 暫存與取件即焚毀驗證", async () => {
      const secretOfflineNote = `離線加密紙條驗證碼-${randomId(6)}`;

      // 6a. 確認 citizen 離線時，ephemeral: true 會被直接丟棄 (dropped)
      const dropAck = await bot.sendPacket(
        citizen.uin,
        { kind: "typing", body: { preview: "離線不應暫存", active: true } },
        { ephemeral: true, awaitAck: true }
      );
      assert.equal(dropAck.delivered, "dropped", "ephemeral 封包對離線對象應回傳 delivered=dropped");

      // 6b. 傳送非暫時性密封紙條 (ephemeral: false)，應進入離線信箱 (queued)
      const queueAck = await bot.sendNote(citizen.uin, secretOfflineNote, [], { awaitAck: true });
      assert.equal(queueAck.delivered, "queued", "非暫時性封包對離線公民應回傳 delivered=queued");

      // 6c. 第一次重連公民帳號：應立刻收到離線密封信封並驗章解密
      const conn1 = await connectCitizenWs(citizen);
      citizenWs1 = conn1.client;
      const queuedFrame = await citizenWs1.waitFor((m) => m.type === "sealed", "queued offline note");
      assert.ok(queuedFrame.queuedAt, "離線信箱取件封包應附帶 queuedAt 時間戳");
      assert.ok(queuedFrame.mailboxId, "離線信箱取件封包應附帶 mailboxId");
      const opened = await openEnvelope({
        seal: queuedFrame.seal,
        recipientIdentity: citizen,
        expectedSignPubX: bot.keys.signPub,
        referenceNow: queuedFrame.queuedAt
      });
      assert.equal(opened.kind, "note");
      assert.equal(opened.from, bot.uin);
      assert.equal(opened.body?.text, secretOfflineNote, "離線解密封包內文須完全相符");

      citizenWs1.send({ type: "mailbox-ack", ids: [queuedFrame.mailboxId] });
      await sleep(150);
      await citizenWs1.close();
      citizenWs1 = null;

      // 6d. 第二次重連公民帳號：等待 600ms，確認伺服器已焚毀密文、不再重複投遞
      const conn2 = await connectCitizenWs(citizen);
      citizenWs2 = conn2.client;
      await sleep(600);
      const duplicates = citizenWs2.drainMatching((m) => m.type === "sealed");
      assert.equal(duplicates.length, 0, `離線信箱取件後應立即焚毀，但二次連線收到 ${duplicates.length} 則重複封包`);

      await citizenWs2.close();
      citizenWs2 = null;

      return `ephemeral=dropped、offline note=queued、重連即時送達且二次重連 0 重複（已焚毀）`;
    });

    console.log("\n==================================================");
    console.log(`所有 ${results.length}/${results.length} 項端對端驗證全數通過！`);
    console.log("==================================================");
  } finally {
    if (guestWs) await guestWs.close().catch(() => {});
    if (citizenWs1) await citizenWs1.close().catch(() => {});
    if (citizenWs2) await citizenWs2.close().catch(() => {});
    if (bot) await bot.stop().catch(() => {});
  }
}

main().catch((err) => {
  console.error("\n端對端驗證失敗：", err?.stack || err);
  process.exit(1);
});
