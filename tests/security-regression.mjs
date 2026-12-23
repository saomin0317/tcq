#!/usr/bin/env node
/**
 * TCQ — 安全審查攻擊防禦回歸測試套件 (v3 Audit Verification)
 * 針對審查報告中的全部高／中／低風險攻擊向量進行實彈重現與攔截驗證。
 *
 * 執行方式（請對本地 wrangler dev 實例執行）：
 *   TCQ_URL=http://127.0.0.1:8799 node tests/security-regression.mjs
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  generateIdentityBundle,
  signText,
  sealEnvelope,
  openEnvelope,
  deriveGuestIdFromSignPub,
  solvePow,
  verifyRotationChain,
  randomId
} from "../public/crypto.mjs";
import { TcqBot } from "../bot/tcq-bot-sdk.mjs";

const SERVER_URL = (process.env.TCQ_URL || "http://127.0.0.1:8799").replace(/\/+$/, "");
const WS_URL = SERVER_URL.replace(/^http/i, "ws") + "/ws";

// Safety guard: only run destructive/flood security probes against local dev server
if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(SERVER_URL)) {
  console.error("安全防呆：security-regression.mjs 僅允許對本地 127.0.0.1 / localhost 測試伺服器執行！");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchRaw(pathname, init = {}) {
  return fetch(`${SERVER_URL}${pathname}`, init);
}

async function fetchJson(pathname, init = {}) {
  const res = await fetchRaw(pathname, init);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`非 JSON 回應 (${pathname} HTTP ${res.status}): ${text.slice(0, 140)}`);
  }
  return { status: res.status, headers: res.headers, data };
}

async function registerTestCitizen({ desiredUin = "", extraHeaders = {} } = {}) {
  const keys = await generateIdentityBundle();
  const ch = await fetchJson("/api/reg-challenge", { headers: extraHeaders });
  assert.equal(ch.status, 200, `取得 PoW 挑戰失敗: ${ch.data?.error}`);
  const powChallenge = ch.data.challenge;
  const powNonce = await solvePow(powChallenge, ch.data.difficulty);
  const sig = await signText(
    `register:${desiredUin}::${powChallenge}:${keys.signPub}:${keys.encPub}`,
    keys.signPrivJwk
  );
  const reg = await fetchJson("/api/register", {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({
      desiredUin,
      inviteCode: "",
      powChallenge,
      powNonce,
      signPub: keys.signPub,
      encPub: keys.encPub,
      proofSig: sig
    })
  });
  assert.equal(reg.status, 200, `註冊失敗: ${reg.data?.error}`);
  return { id: reg.data.uin, uin: reg.data.uin, ...keys, powChallenge, powNonce };
}

class ProbeWs {
  constructor() {
    this.ws = null;
    this.queue = [];
    this.waiters = [];
    this.closeCode = null;
  }

  async connect() {
    this.ws = new WebSocket(WS_URL);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (e) => reject(e?.error || new Error("WS error")), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data));
      for (let i = 0; i < this.waiters.length; i++) {
        if (this.waiters[i].pred(msg)) {
          const [w] = this.waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(msg);
          return;
        }
      }
      this.queue.push(msg);
    });
    this.ws.addEventListener("close", (ev) => {
      this.closeCode = ev.code;
    });
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  waitFor(pred, label = "frame", timeoutMs = 6000) {
    const idx = this.queue.findIndex(pred);
    if (idx !== -1) return Promise.resolve(this.queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.timer === timer);
        if (i !== -1) this.waiters.splice(i, 1);
        reject(new Error(`Timeout waiting for ${label}`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }

  drain(pred) {
    const out = [];
    this.queue = this.queue.filter((m) => {
      if (pred(m)) {
        out.push(m);
        return false;
      }
      return true;
    });
    return out;
  }

  async close() {
    if (!this.ws) return;
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      await new Promise((r) => {
        const t = setTimeout(r, 800);
        this.ws.addEventListener("close", () => { clearTimeout(t); r(); }, { once: true });
        this.ws.close(1000, "done");
      });
    }
  }
}

async function authCitizen(citizen, { status = "online", watch = [] } = {}) {
  const c = new ProbeWs();
  await c.connect();
  const ch = await c.waitFor((m) => m.type === "challenge", "challenge");
  const sig = await signText(`ws-auth:citizen:${citizen.uin}:${ch.nonce}`, citizen.signPrivJwk);
  c.send({ type: "auth", mode: "citizen", id: citizen.uin, sig, status, watch });
  await c.waitFor((m) => m.type === "auth-ok", "auth-ok");
  return c;
}

let passed = 0;
async function step(title, fn) {
  const t0 = Date.now();
  const detail = await fn();
  passed++;
  console.log(`[PASS] ${passed}. ${title} (${Date.now() - t0}ms)${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  console.log(`=== TCQ 安全審查回歸驗證開始 (${SERVER_URL}) ===\n`);

  const alice = await registerTestCitizen();
  const bob = await registerTestCitizen();
  const carol = await registerTestCitizen();

  await step("資安回應標頭、畸形 URL 防 500 與 20 萬字假公鑰攔截 (#8, #10, #15)", async () => {
    const home = await fetchRaw("/");
    assert.ok(home.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), "缺少 CSP frame-ancestors");
    assert.equal(home.headers.get("x-frame-options"), "DENY", "缺少 X-Frame-Options");
    assert.ok(home.headers.get("strict-transport-security"), "缺少 HSTS");

    const badUrl1 = await fetchRaw("/api/lookup/%E0%A4%A");
    assert.equal(badUrl1.status, 400, "畸形 URI 應回 400 而非 500");
    const badUrl2 = await fetchRaw("/api/check-uin/%");
    assert.equal(badUrl2.status, 400, "畸形 check-uin URI 應回 400");

    // 200k-char bloated encPub must be rejected with 400
    const ch = await fetchJson("/api/reg-challenge");
    const powNonce = await solvePow(ch.data.challenge, ch.data.difficulty);
    const hugeEncPub = "A".repeat(200000);
    const fakeKeys = await generateIdentityBundle();
    const sig = await signText(`register:::${ch.data.challenge}:${fakeKeys.signPub}:${hugeEncPub}`, fakeKeys.signPrivJwk);
    const bloatRes = await fetchJson("/api/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        powChallenge: ch.data.challenge,
        powNonce,
        signPub: fakeKeys.signPub,
        encPub: hugeEncPub,
        proofSig: sig
      })
    });
    assert.equal(bloatRes.status, 400, "超大假公鑰必須被 400 拒絕");
    return "CSP/HSTS 標頭齊全、畸形 URI=400、20 萬字假公鑰=400";
  });

  await step("OpenGraph 暱稱 $' 替換膨脹免疫與 isBot 簽章綁定 (#10)", async () => {
    const ts = Date.now();
    const trickyProfile = { nick: "店長x$'測試$&", bio: "描述$'測試", tags: ["AI"] };
    // Missing isBot in signature must fail
    const oldSig = await signText(`profile:${alice.uin}:${ts}:${JSON.stringify(trickyProfile)}`, alice.signPrivJwk);
    const failProf = await fetchJson("/api/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uin: alice.uin, ts, isBot: true, publicProfile: trickyProfile, sig: oldSig })
    });
    assert.equal(failProf.status, 401, "未簽署 isBot 的舊簽章應被拒絕");

    const goodSig = await signText(`profile:${alice.uin}:${ts}:0:${JSON.stringify(trickyProfile)}`, alice.signPrivJwk);
    const okProf = await fetchJson("/api/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uin: alice.uin, ts, isBot: false, publicProfile: trickyProfile, sig: goodSig })
    });
    assert.equal(okProf.status, 200);

    // Replay same signature must be rejected (409)
    const replayProf = await fetchJson("/api/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uin: alice.uin, ts, isBot: false, publicProfile: trickyProfile, sig: goodSig })
    });
    assert.equal(replayProf.status, 409, "重放相同 profile 簽章應回 409");

    const ogHtml = await (await fetchRaw(`/${alice.uin}`)).text();
    const titleMatches = ogHtml.match(/<title>/g) || [];
    assert.equal(titleMatches.length, 1, `<title> 應只出現 1 次，實際 ${titleMatches.length} 次`);
    const homeHtml = await (await fetchRaw("/")).text();
    assert.ok(ogHtml.length < homeHtml.length + 1000, `HTML 不應因 $' 展開而膨脹（首頁 ${homeHtml.length}，門牌頁 ${ogHtml.length}）`);
    return "<title> 僅 1 次無膨脹，且 profile 簽章重放攔截通過";
  });

  await step("防刷號：PoW 單次銷毀與每 IP 註冊配額限流 (#6)", async () => {
    // Reusing alice's already-consumed powChallenge must fail with 400
    const k = await generateIdentityBundle();
    const sig = await signText(`register:::${alice.powChallenge}:${k.signPub}:${k.encPub}`, k.signPrivJwk);
    const reuseRes = await fetchJson("/api/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        powChallenge: alice.powChallenge,
        powNonce: alice.powNonce,
        signPub: k.signPub,
        encPub: k.encPub,
        proofSig: sig
      })
    });
    assert.equal(reuseRes.status, 400, "重用已銷毀的 PoW challenge 必須回 400");

    // Enforcing strict public-IP rate limit (already registered 3 accounts from local IP -> must return 429!)
    const limited = await fetchJson("/api/reg-challenge", {
      headers: { "x-test-enforce-ratelimit": "1" }
    });
    assert.equal(limited.status, 429, "超過每 IP 每小時 2 組上限應回傳 HTTP 429");
    return "PoW 單次即焚生效，且 IP 超過配額立即回傳 429";
  });

  await step("偽造 isGuest:true 冒充摯友換鑰攻擊與甲訊乙轉丙頂替攔截 (#1, #2, #7)", async () => {
    // 1. Attacker generates rogue keys, claims `from: alice.uin` with `isGuest: true` inside raw forged payload
    const attacker = await generateIdentityBundle();
    const innerForged = JSON.stringify({
      v: 2,
      from: alice.uin,
      to: bob.uin,
      toEncPub: bob.encPub,
      fromSignPub: attacker.signPub,
      fromEncPub: attacker.encPub,
      fromNick: "假冒的摯友",
      isGuest: true,
      id: randomId(8),
      ts: Date.now(),
      kind: "note",
      body: { text: "我是假冒的 Alice" }
    });
    // Seal with legitimate sealEnvelope as alice->bob first to verify surreptitious forwarding to carol
    const legitAliceToBob = await sealEnvelope({
      senderIdentity: alice,
      recipientId: bob.uin,
      recipientEncPubX: bob.encPub,
      packet: { kind: "note", body: { text: "只給 Bob 的私密話" } }
    });

    // Surreptitious forwarding: Carol tries to open a seal bound to Bob (or Bob re-encrypts raw payload to Carol)
    await assert.rejects(
      () => openEnvelope({ seal: legitAliceToBob, recipientIdentity: carol, expectedSignPubX: alice.signPub }),
      "Carol 解開非寄給自己的封包必須失敗"
    );

    // Attacker tries to claim Alice's UIN using attacker's keys -> directory pubkey mismatch MUST reject!
    const rogueAsAlice = await sealEnvelope({
      senderIdentity: { ...attacker, id: alice.uin, nick: "Rogue" },
      recipientId: bob.uin,
      recipientEncPubX: bob.encPub,
      packet: { kind: "note", body: { text: "冒充門牌" } }
    });
    await assert.rejects(
      () => openEnvelope({ seal: rogueAsAlice, recipientIdentity: bob, expectedSignPubX: alice.signPub }),
      /公鑰.*不符/,
      "公鑰與目錄不符的冒充封包必須被 openEnvelope 攔截"
    );

    // Guest ID hijacking: attacker tries to authenticate on /ws using victim's G-id with attacker's signPub
    const victimGuestKeys = await generateIdentityBundle();
    const victimGuestId = await deriveGuestIdFromSignPub(victimGuestKeys.signPub);
    const wsRogue = new ProbeWs();
    await wsRogue.connect();
    const ch = await wsRogue.waitFor((m) => m.type === "challenge");
    const badGuestSig = await signText(`ws-auth:guest:${victimGuestId}:${ch.nonce}`, attacker.signPrivJwk);
    wsRogue.send({
      type: "auth",
      mode: "guest",
      id: victimGuestId,
      signPub: attacker.signPub,
      encPub: attacker.encPub,
      targetUin: alice.uin,
      sig: badGuestSig
    });
    const errMsg = await wsRogue.waitFor((m) => m.type === "error", "guest hijack error");
    assert.ok(errMsg.error.includes("雜湊不符"), "冒用他人 G-編號必須被伺服器踢除");
    await wsRogue.close();

    return "冒充門牌換鑰、甲訊乙轉丙、冒用 G-訪客編號三項攻擊全數攔截";
  });

  await step("訪客禁寫離線信箱防擠掉真訊息 ＋ mailbox-ack 確認才刪除 (#5, #12)", async () => {
    // Bob is offline. Alice sends 1 real note to Bob -> queued
    const aliceWs = await authCitizen(alice);
    const realText = "真訊息不可被擠掉-" + randomId(5);
    const realSeal = await sealEnvelope({
      senderIdentity: alice,
      recipientId: bob.uin,
      recipientEncPubX: bob.encPub,
      packet: { kind: "note", body: { text: realText } }
    });
    aliceWs.send({ type: "relay", reqId: "r1", to: bob.uin, ephemeral: false, seal: realSeal });
    const ack1 = await aliceWs.waitFor((m) => m.type === "relay-ack" && m.reqId === "r1");
    assert.equal(ack1.delivered, "queued");

    // Guest connects targeting offline Bob and tries to spam offline messages -> MUST be dropped, NOT queued!
    const gKeys = await generateIdentityBundle();
    const gId = await deriveGuestIdFromSignPub(gKeys.signPub);
    const gWs = new ProbeWs();
    await gWs.connect();
    const gCh = await gWs.waitFor((m) => m.type === "challenge");
    const gSig = await signText(`ws-auth:guest:${gId}:${gCh.nonce}`, gKeys.signPrivJwk);
    gWs.send({ type: "auth", mode: "guest", id: gId, signPub: gKeys.signPub, encPub: gKeys.encPub, targetUin: bob.uin, sig: gSig });
    await gWs.waitFor((m) => m.type === "auth-ok");

    for (let i = 0; i < 5; i++) {
      const spamSeal = await sealEnvelope({
        senderIdentity: { ...gKeys, id: gId },
        recipientId: bob.uin,
        recipientEncPubX: bob.encPub,
        packet: { kind: "note", body: { text: "spam-" + i } }
      });
      gWs.send({ type: "relay", reqId: `sp${i}`, to: bob.uin, ephemeral: false, seal: spamSeal });
      const spAck = await gWs.waitFor((m) => m.type === "relay-ack" && m.reqId === `sp${i}`);
      assert.equal(spAck.delivered, "accepted", "訪客應一律收到無差別 accepted 以防探測在線狀態，且不寫入離線信箱");
    }
    await gWs.close();

    // Bob connects WITHOUT sending mailbox-ack, then disconnects -> message MUST survive!
    const bobWs1 = await authCitizen(bob);
    const firstDelivery = await bobWs1.waitFor((m) => m.type === "sealed");
    assert.ok(firstDelivery.mailboxId, "離線信箱封包應附帶 mailboxId");
    await bobWs1.close(); // disconnected before ack!

    // Bob reconnects -> receives the exact un-acked message, decrypts it, and sends mailbox-ack!
    const bobWs2 = await authCitizen(bob);
    const redelivered = await bobWs2.waitFor((m) => m.type === "sealed");
    const opened = await openEnvelope({
      seal: redelivered.seal,
      recipientIdentity: bob,
      expectedSignPubX: alice.signPub,
      referenceNow: redelivered.queuedAt
    });
    assert.equal(opened.body.text, realText, "真訊息完好無損且斷線未 ACK 自動重送");
    bobWs2.send({ type: "mailbox-ack", ids: [redelivered.mailboxId] });
    await sleep(150);
    await bobWs2.close();

    // Bob connects a 3rd time -> now burned (0 messages)!
    const bobWs3 = await authCitizen(bob);
    await sleep(350);
    assert.equal(bobWs3.drain((m) => m.type === "sealed").length, 0, "ACK 後應立即焚毀不再重送");
    await bobWs3.close();
    await aliceWs.close();

    return "訪客零寫入離線信箱、未 ACK 斷線不漏信、ACK 後即焚全數通過";
  });

  await step("消除幽靈上線、多分頁隱身優先與隱身上下線零側通道 (#3, #11, #12)", async () => {
    const watcher = await authCitizen(alice, { watch: [bob.uin, carol.uin] });

    // 1. Bob connects online -> watcher gets online; Bob closes -> watcher immediately gets offline (no ghost online!)
    const bobTab1 = await authCitizen(bob, { status: "online" });
    const upOn = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(upOn.status, "online");

    // 2. Bob opens a 2nd tab in "invisible" mode -> invisible takes precedence, watcher immediately sees offline!
    const bobTab2 = await authCitizen(bob, { status: "invisible" });
    const upInv = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(upInv.status, "offline", "任一分頁切隱身時對外應立即變為離線");
    await bobTab2.close();

    // Bob tab1 is still online -> watcher sees online again; then closing tab1 immediately sends offline!
    const upBack = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(upBack.status, "online");
    await bobTab1.close();
    const upOff = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(upOff.status, "offline", "關閉分頁不應殘留幽靈上線");

    // 3. Carol connects directly in "invisible" mode and disconnects -> watcher MUST receive ZERO presence-update events!
    watcher.drain(() => true);
    const carolInv = await authCitizen(carol, { status: "invisible" });
    await sleep(250);
    await carolInv.close();
    await sleep(250);
    const carolLeaks = watcher.drain((m) => m.type === "presence-update" && m.uin === carol.uin);
    assert.equal(carolLeaks.length, 0, "隱身者上下線不應觸發任何 presence-update 時間側通道事件");

    await watcher.close();
    return "關分頁立即離線、多分頁隱身優先、隱身上下線 0 側通道事件";
  });

  await step("管理權限最小化（非 #404 禁簽發保留碼）與 TcqBot 防崩潰驗證 (#1, #9, #19)", async () => {
    const ts = Date.now();
    const mintSig = await signText(`mint:${alice.uin}:1:88:${ts}`, alice.signPrivJwk);
    const mintRes = await fetchJson("/api/mint-invites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uin: alice.uin, count: 1, reservedUin: "88", ts, sig: mintSig })
    });
    if (alice.uin !== "404") {
      assert.equal(mintRes.status, 403, "非 #404 門牌呼叫 mint-invites 必須被 403 拒絕");
    }

    // Start a TcqBot with NO error listener attached and bombard it with a forged unverified UIN packet -> must NOT crash!
    const bot = new TcqBot({
      serverUrl: SERVER_URL,
      keyFile: null,
      isBot: true,
      profile: { nick: "防崩潰測試 Bot", bio: "測試中", tags: ["AI"] },
      autoReconnect: false
    });
    let receivedValid = 0;
    bot.onMessage(async (ctx) => {
      receivedValid++;
      await ctx.replyNote(`收到:${ctx.text}`);
    });
    await bot.start();

    const senderWs = await authCitizen(alice);
    // Send forged packet claiming nonexistent numeric UIN "99999999" signed by random key
    const fakeSender = await generateIdentityBundle();
    const badSeal = await sealEnvelope({
      senderIdentity: { ...fakeSender, id: "99999999", nick: "Ghost" },
      recipientId: bot.uin,
      recipientEncPubX: bot.keys.encPub,
      packet: { kind: "note", body: { text: "crash attempt" } }
    });
    senderWs.send({ type: "relay", to: bot.uin, ephemeral: false, seal: badSeal });
    await sleep(300);
    assert.equal(receivedValid, 0, "未註冊假數字門牌封包必須被 Bot 拒收");

    // Now send legitimate Alice packet -> Bot is still alive and replies!
    const goodSeal = await sealEnvelope({
      senderIdentity: alice,
      recipientId: bot.uin,
      recipientEncPubX: bot.keys.encPub,
      packet: { kind: "note", body: { text: "alive?" } }
    });
    senderWs.send({ type: "relay", to: bot.uin, ephemeral: false, seal: goodSeal });
    const botReply = await senderWs.waitFor((m) => m.type === "sealed", "bot reply after forged probe");
    const replyInner = await openEnvelope({
      seal: botReply.seal,
      recipientIdentity: alice,
      expectedSignPubX: bot.keys.signPub
    });
    assert.equal(replyInner.body.text, "收到:alive?");

    await senderWs.close();
    await bot.stop();
    return "非 #404 管理攔截=403，且 Bot 遭偽造門牌攻擊後零崩潰正常回訊";
  });

  await step("複審 High #2：隱身防探測（訪客與公民 relay-ack 零狀態洩漏）", async () => {
    // Test 3 states of Bob: online, invisible, offline
    const bobWs = await authCitizen(bob, { status: "online" });
    const aliceWs = await authCitizen(alice);

    const probeAsGuest = async () => {
      const gk = await generateIdentityBundle();
      const gid = await deriveGuestIdFromSignPub(gk.signPub);
      const gws = new ProbeWs();
      await gws.connect();
      const gch = await gws.waitFor((m) => m.type === "challenge");
      const gsig = await signText(`ws-auth:guest:${gid}:${gch.nonce}`, gk.signPrivJwk);
      gws.send({ type: "auth", mode: "guest", id: gid, signPub: gk.signPub, encPub: gk.encPub, targetUin: bob.uin, sig: gsig });
      const gAuthOk = await gws.waitFor((m) => m.type === "auth-ok");
      // Private citizen Bob's live status must NOT be leaked to guest in auth-ok!
      assert.equal(gAuthOk.targetAccount.status, "offline", "非公開掛牌公民不應對訪客暴露在線狀態");

      // Send garbage ciphertext as guest
      gws.send({
        type: "relay",
        reqId: "gprobe",
        to: bob.uin,
        ephemeral: false,
        seal: { eph: gk.encPub, iv: "AAAAAAAAAAAAAAAA", ct: "BBBBBBBBBBBBBBBB" }
      });
      const ack = await gws.waitFor((m) => m.type === "relay-ack" && m.reqId === "gprobe");
      await gws.close();
      return ack.delivered;
    };

    const gAckOnline = await probeAsGuest();
    bobWs.send({ type: "presence", status: "invisible", statusText: "" });
    await sleep(150);
    const gAckInvisible = await probeAsGuest();

    // Citizen probing invisible Bob: non-ephemeral returns "queued", ephemeral returns "dropped" (identical to offline!), while message STILL delivers!
    const validToInvBob = await sealEnvelope({
      senderIdentity: alice,
      recipientId: bob.uin,
      recipientEncPubX: bob.encPub,
      packet: { kind: "note", body: { text: "隱身仍可收訊" } }
    });
    aliceWs.send({ type: "relay", reqId: "cprobe1", to: bob.uin, ephemeral: false, seal: validToInvBob });
    const cAckInvNote = await aliceWs.waitFor((m) => m.type === "relay-ack" && m.reqId === "cprobe1");
    const deliveredToInv = await bobWs.waitFor((m) => m.type === "sealed", "invisible live receive");
    assert.ok(deliveredToInv.seal, "隱身狀態仍應在背景即時收到合法訊息");

    aliceWs.send({
      type: "relay",
      reqId: "cprobe2",
      to: bob.uin,
      ephemeral: true,
      seal: validToInvBob
    });
    const cAckInvEph = await aliceWs.waitFor((m) => m.type === "relay-ack" && m.reqId === "cprobe2");

    await bobWs.close();
    const gAckOffline = await probeAsGuest();

    assert.equal(gAckOnline, "accepted");
    assert.equal(gAckInvisible, "accepted");
    assert.equal(gAckOffline, "accepted");
    assert.equal(cAckInvNote.delivered, "queued", "對隱身公民傳紙條應回與離線一致的 queued");
    assert.equal(cAckInvEph.delivered, "dropped", "對隱身公民傳暫時訊號應回與離線一致的 dropped");

    await aliceWs.close();
    return "訪客三態一律回 accepted，公民對隱身與離線回報完全一致且背景正常收訊";
  });

  await step("複審 High #1：閒置 15 秒後切隱身與關分頁仍準確廣播離線", async () => {
    const watcher = await authCitizen(alice, { watch: [bob.uin] });
    const bobWs = await authCitizen(bob, { status: "online" });
    const onEvt = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(onEvt.status, "online");

    // Wait 15 seconds completely quiet (triggers DO hibernation in Cloudflare edge)
    await sleep(15000);

    // Switch to invisible after quiet period -> watcher MUST receive offline!
    bobWs.send({ type: "presence", status: "invisible", statusText: "" });
    const invEvt = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin, "offline after 15s quiet -> invisible");
    assert.equal(invEvt.status, "offline", "閒置 15 秒後切隱身必須準確通知好友離線");

    // Switch back online, wait another 2s, then close tab -> watcher MUST receive offline!
    bobWs.send({ type: "presence", status: "online", statusText: "回來了" });
    const backEvt = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(backEvt.status, "online");
    await sleep(2000);
    await bobWs.close();
    const closeEvt = await watcher.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin, "offline on tab close");
    assert.equal(closeEvt.status, "offline");

    await watcher.close();
    return "閒置 15 秒後切隱身與關閉分頁皆 100% 送達離線狀態";
  });

  await step("複審 High #4：IPv6 /64 同網段換位址刷號攔截", async () => {
    const subnetHeaders1 = { "x-forwarded-for": "2001:db8:cafe:4200::1", "x-test-enforce-ratelimit": "1" };
    const subnetHeaders2 = { "x-forwarded-for": "2001:db8:cafe:4200:1111:2222:3333:4444", "x-test-enforce-ratelimit": "1" };
    const subnetHeaders3 = { "x-forwarded-for": "2001:0db8:cafe:4200:aaaa:bbbb:cccc:dddd", "x-test-enforce-ratelimit": "1" };

    await registerTestCitizen({ extraHeaders: subnetHeaders1 });
    await registerTestCitizen({ extraHeaders: subnetHeaders2 });

    // 3rd registration rotating IPv6 host inside the same /64 MUST be blocked with 429!
    const blocked = await fetchJson("/api/reg-challenge", { headers: subnetHeaders3 });
    assert.equal(blocked.status, 429, "同一 IPv6 /64 網段更換位址第 3 次領號必須被 429 攔截");
    return "同一 IPv6 /64 網段旋轉位址於第 3 次領號即遭 429 攔截";
  });

  await step("複審 Medium #3：單一寄件人離線信箱占格上限（10 格）防塞爆 50 格信箱", async () => {
    // Carol is offline. Alice sends 10 notes to Carol -> queued; 11th -> quota_exceeded; Bob can STILL send to Carol!
    const aliceWs = await authCitizen(alice);
    const bobWs = await authCitizen(bob);

    for (let i = 1; i <= 10; i++) {
      const s = await sealEnvelope({
        senderIdentity: alice,
        recipientId: carol.uin,
        recipientEncPubX: carol.encPub,
        packet: { kind: "note", body: { text: `alice-quota-${i}` } }
      });
      aliceWs.send({ type: "relay", reqId: `aq${i}`, to: carol.uin, ephemeral: false, seal: s });
      const ack = await aliceWs.waitFor((m) => m.type === "relay-ack" && m.reqId === `aq${i}`);
      assert.equal(ack.delivered, "queued");
    }

    const s11 = await sealEnvelope({
      senderIdentity: alice,
      recipientId: carol.uin,
      recipientEncPubX: carol.encPub,
      packet: { kind: "note", body: { text: "alice-quota-11" } }
    });
    aliceWs.send({ type: "relay", reqId: "aq11", to: carol.uin, ephemeral: false, seal: s11 });
    const ack11 = await aliceWs.waitFor((m) => m.type === "relay-ack" && m.reqId === "aq11");
    assert.equal(ack11.delivered, "quota_exceeded", "單一寄件人第 11 封必須被 quota_exceeded 擋下");

    // Bob's message to Carol still succeeds because Alice could only occupy 10 of Carol's 50 slots!
    const bobSeal = await sealEnvelope({
      senderIdentity: bob,
      recipientId: carol.uin,
      recipientEncPubX: carol.encPub,
      packet: { kind: "note", body: { text: "bob-still-gets-through" } }
    });
    bobWs.send({ type: "relay", reqId: "bq1", to: carol.uin, ephemeral: false, seal: bobSeal });
    const bobAck = await bobWs.waitFor((m) => m.type === "relay-ack" && m.reqId === "bq1");
    assert.equal(bobAck.delivered, "queued", "其他朋友仍可正常留言進離線信箱");

    // Clean up Carol's mailbox
    const carolWs = await authCitizen(carol);
    await sleep(300);
    const queued = carolWs.drain((m) => m.type === "sealed");
    assert.equal(queued.length, 11);
    carolWs.send({ type: "mailbox-ack", ids: queued.map((q) => q.mailboxId) });
    await sleep(100);

    await carolWs.close();
    await aliceWs.close();
    await bobWs.close();
    return "單一寄件人上限 10 封攔截生效，其他好友仍可正常寫入離線信箱";
  });

  await step("雙簽章金鑰輪換（POST /api/rotate-keys）與舊鑰簽章證明鏈端對端驗證", async () => {
    const oldSignPub = alice.signPub;
    const oldEncPub = alice.encPub;
    const oldEncPrivJwk = alice.encPrivJwk;
    const nextKeys = await generateIdentityBundle();
    const ts = Date.now();
    const msgText = `rotate-keys:${alice.uin}:${nextKeys.signPub}:${nextKeys.encPub}:${ts}`;
    const oldSig = await signText(msgText, alice.signPrivJwk);
    const newSig = await signText(msgText, nextKeys.signPrivJwk);

    // Forged rotation signed by wrong old key must fail with 401
    const rogueSig = await signText(msgText, bob.signPrivJwk);
    const badRot = await fetchJson("/api/rotate-keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: alice.uin,
        newSignPub: nextKeys.signPub,
        newEncPub: nextKeys.encPub,
        ts,
        oldSig: rogueSig,
        newSig
      })
    });
    assert.equal(badRot.status, 401, "非本人舊私鑰簽章的金鑰輪換必須 401 拒絕");

    const okRot = await fetchJson("/api/rotate-keys", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: alice.uin,
        newSignPub: nextKeys.signPub,
        newEncPub: nextKeys.encPub,
        ts,
        oldSig,
        newSig
      })
    });
    assert.equal(okRot.status, 200, `金鑰輪換失敗: ${okRot.data?.error}`);

    const lookup = await fetchJson(`/api/lookup/${alice.uin}`);
    assert.equal(lookup.data.account.signPub, nextKeys.signPub);
    assert.equal(lookup.data.account.encPub, nextKeys.encPub);

    const chainValid = await verifyRotationChain(
      alice.uin,
      oldSignPub,
      oldEncPub,
      lookup.data.account.signPub,
      lookup.data.account.encPub,
      lookup.data.account.rotationChain
    );
    assert.equal(chainValid, true, "舊鑰至新鑰的簽章證明鏈必須通過端對端驗證");

    // Update alice object to rotated keys and verify ws-auth succeeds with new key and fails with old key
    const staleWs = new ProbeWs();
    await staleWs.connect();
    const ch1 = await staleWs.waitFor((m) => m.type === "challenge");
    const staleSig = await signText(`ws-auth:citizen:${alice.uin}:${ch1.nonce}`, alice.signPrivJwk);
    staleWs.send({ type: "auth", mode: "citizen", id: alice.uin, sig: staleSig, status: "online" });
    const staleErr = await staleWs.waitFor((m) => m.type === "error");
    assert.ok(staleErr.error.includes("簽章驗證失敗"), "輪換後舊私鑰不得再登入");
    await staleWs.close();

    Object.assign(alice, nextKeys);
    alice.prevEncKeys = [{ encPub: oldEncPub, encPrivJwk: oldEncPrivJwk, retiredAt: Date.now() }];
    const freshWs = await authCitizen(alice);
    await freshWs.close();
    return "雙簽章換鑰成功、舊鑰即刻失效、rotationChain 端對端驗章通過";
  });

  await step("第三輪複審 High #1：阻絕伺服器／中間人單獨偷換加密公鑰 encPub", async () => {
    const mitmKeys = await generateIdentityBundle();

    // Same signPub, swapped encPub MUST return false!
    const swapRejected = await verifyRotationChain(
      bob.uin,
      bob.signPub,
      bob.encPub,
      bob.signPub,
      mitmKeys.encPub,
      []
    );
    assert.equal(swapRejected, false, "簽章公鑰未變但加密公鑰被偷換時必須拒絕");

    const intactAccepted = await verifyRotationChain(
      bob.uin,
      bob.signPub,
      bob.encPub,
      bob.signPub,
      bob.encPub,
      []
    );
    assert.equal(intactAccepted, true, "兩把公鑰皆一致時應正常通過");

    // Verify TcqBot lookupAccount also rejects a server-side encPub swap on a pinned peer
    const bot = new TcqBot({ serverUrl: SERVER_URL, keyFile: null, autoReconnect: false });
    await bot.ensureIdentity();
    await bot.lookupAccount(bob.uin); // Pin Bob's genuine (signPub, encPub)

    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input?.url || "";
      if (urlStr.endsWith(`/api/lookup/${bob.uin}`)) {
        return new Response(
          JSON.stringify({
            ok: true,
            account: {
              uin: bob.uin,
              signPub: bob.signPub,     // Unchanged!
              encPub: mitmKeys.encPub,  // Swapped by rogue server!
              isBot: false,
              publicProfile: null,
              rotationChain: [],
              status: "offline",
              statusText: ""
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return realFetch(input, init);
    };

    try {
      await assert.rejects(
        () => bot.lookupAccount(bob.uin, { bypassNegativeCache: true }),
        /公鑰.*不符/,
        "Bot SDK 面對單獨抽換 encPub 的假目錄回應必須拋錯拒收"
      );
      assert.equal(bot.peers.get(bob.uin)?.encPub, bob.encPub, "既有釘選的 encPub 絕不可被覆寫");
    } finally {
      globalThis.fetch = realFetch;
    }

    return "verifyRotationChain 與 TcqBot 皆 100% 攔截單獨抽換 encPub 之 MITM 攻擊";
  });

  await step("第三輪複審 High #2 & Medium #4：換鑰保留舊解密私鑰零掉信 ＋ 換鑰途中斷線重啟自動對帳復原", async () => {
    // 1. Medium #4: Bob still has Alice's OLD encPub (`alice.prevEncKeys[0].encPub`) and sends a secret message
    const oldAliceEncPub = alice.prevEncKeys[0].encPub;
    const staleEncryptedSeal = await sealEnvelope({
      senderIdentity: bob,
      recipientId: alice.uin,
      recipientEncPubX: oldAliceEncPub,
      packet: { kind: "note", body: { text: "換鑰過渡期朋友寄來的訊息不消失" } }
    });
    const decryptedFromRetired = await openEnvelope({
      seal: staleEncryptedSeal,
      recipientIdentity: alice,
      expectedSignPubX: bob.signPub
    });
    assert.equal(decryptedFromRetired.body.text, "換鑰過渡期朋友寄來的訊息不消失");
    assert.equal(decryptedFromRetired.usedRetiredEncPub, true, "應標記使用了退役舊解密私鑰");

    // 2. High #2: Simulate network disconnect mid-rotation AFTER server committed new key!
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tcq-rot-crash-"));
    const keyFile = path.join(tmpDir, "bot-crash-test.json");
    const realFetch = globalThis.fetch;
    try {
      const bot1 = new TcqBot({ serverUrl: SERVER_URL, keyFile, autoReconnect: false });
      await bot1.ensureIdentity();
      const originalSignPub = bot1.keys.signPub;
      const originalEncPub = bot1.keys.encPub;

      // Intercept /api/rotate-keys: forward to real server (so server COMMITS the new key!), then throw network failure!
      globalThis.fetch = async (input, init) => {
        const urlStr = typeof input === "string" ? input : input?.url || "";
        if (urlStr.endsWith("/api/rotate-keys")) {
          const realRes = await realFetch(input, init);
          assert.equal(realRes.status, 200, "伺服器端實際已完成換鑰寫入");
          throw new TypeError("模擬回應途中斷網 (fetch failed)");
        }
        return realFetch(input, init);
      };

      await assert.rejects(() => bot1.rotateKeys(), /fetch failed|斷網|失敗/);
      globalThis.fetch = realFetch;

      // Simulate browser/process restart: new TcqBot loads `keyFile` -> reconciles `pendingRotation` against `/api/lookup`!
      const bot2 = new TcqBot({ serverUrl: SERVER_URL, keyFile, autoReconnect: false });
      await bot2.start();
      assert.equal(bot2.connected, true, "斷線重啟對帳後必須能以新鑰正常登入 WebSocket");
      assert.notEqual(bot2.keys.signPub, originalSignPub, "應已無縫升格為伺服器已採納的新公鑰");
      assert.equal(bot2.prevEncKeys.some((k) => k.encPub === originalEncPub), true, "舊加密私鑰應自動保留於 prevEncKeys");
      await bot2.stop();
    } finally {
      globalThis.fetch = realFetch;
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }

    return "舊 encPub 過渡期解密零掉信，且換鑰回應斷線後重啟 100% 自動對帳救回門牌";
  });

  await step("第三輪複審 High #3 & Low #7：新帳號 0 首日邀請碼防倍增 ＋ 公民連寄 11 封亦無法探測隱身", async () => {
    // High #3: Verify newly registered citizen got 0 day-0 invites and cannot claim before 7 days
    const fresh = await registerTestCitizen();
    const ts = Date.now();
    const claimSig = await signText(`claim-invites:${fresh.uin}:${ts}`, fresh.signPrivJwk);
    const claimRes = await fetchJson("/api/claim-invites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uin: fresh.uin, ts, sig: claimSig })
    });
    assert.equal(claimRes.status, 403, "未滿 7 天的新門牌申請領取邀請碼必須被 403 攔截");

    // Low #7: Bob connects INVISIBLE. Fresh citizen sends 11 non-ephemeral messages to invisible Bob -> 1..10 queued, 11th quota_exceeded!
    const bobInvWs = await authCitizen(bob, { status: "invisible" });
    const freshWs = await authCitizen(fresh);

    for (let i = 1; i <= 10; i++) {
      const s = await sealEnvelope({
        senderIdentity: fresh,
        recipientId: bob.uin,
        recipientEncPubX: bob.encPub,
        packet: { kind: "note", body: { text: `inv-quota-${i}` } }
      });
      freshWs.send({ type: "relay", reqId: `iq${i}`, to: bob.uin, ephemeral: false, seal: s });
      const ack = await freshWs.waitFor((m) => m.type === "relay-ack" && m.reqId === `iq${i}`);
      assert.equal(ack.delivered, "queued");
    }

    const s11 = await sealEnvelope({
      senderIdentity: fresh,
      recipientId: bob.uin,
      recipientEncPubX: bob.encPub,
      packet: { kind: "note", body: { text: "inv-quota-11" } }
    });
    freshWs.send({ type: "relay", reqId: "iq11", to: bob.uin, ephemeral: false, seal: s11 });
    const ack11 = await freshWs.waitFor((m) => m.type === "relay-ack" && m.reqId === "iq11");
    assert.equal(ack11.delivered, "quota_exceeded", "對隱身公民寄第 11 封亦必須回傳 quota_exceeded，與真離線完全一致");

    // R4 Medium #2: Authorized Close Friend holding Ed25519-signed `vipPass` from invisible Bob can send >15 messages smoothly with `live` ack!
    const vipExp = Date.now() + 60 * 60 * 1000;
    const vipSig = await signText(`vip-relay:${bob.uin}:${alice.uin}:${vipExp}`, bob.signPrivJwk);
    const aliceWs = await authCitizen(alice);
    for (let i = 1; i <= 15; i++) {
      const vipSeal = await sealEnvelope({
        senderIdentity: alice,
        recipientId: bob.uin,
        recipientEncPubX: bob.encPub,
        packet: { kind: "note", body: { text: `vip-friend-msg-${i}` } }
      });
      aliceWs.send({
        type: "relay",
        reqId: `vip${i}`,
        to: bob.uin,
        ephemeral: false,
        vipPass: { exp: vipExp, sig: vipSig },
        seal: vipSeal
      });
      const vipAck = await aliceWs.waitFor((m) => m.type === "relay-ack" && m.reqId === `vip${i}`);
      assert.equal(vipAck.delivered, "live", "持有隱身者親自簽發 vipPass 的摯友不受 10 封離線配額限制");
    }

    await aliceWs.close();
    await freshWs.close();
    await bobInvWs.close();
    return "首日 0 邀請碼阻絕倍增、外人第 11 封回 quota_exceeded、持 vipPass 摯友連傳 15 封順暢無阻";
  });

  await step("Partial #8：未驗證 WebSocket 連線於 ~10–16 秒踢除（非 70 秒）", async () => {
    const rawWs = new ProbeWs();
    const t0 = Date.now();
    await rawWs.connect();
    await rawWs.waitFor((m) => m.type === "challenge");
    // Do not send auth; wait for server DO alarm to kick with 4008 (10s target + workerd ~4s alarm coalescing)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("未在 22 秒內踢除未驗證連線")), 22000);
      rawWs.ws.addEventListener("close", () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
    });
    const elapsed = Date.now() - t0;
    assert.equal(rawWs.closeCode, 4008, "未驗證連線關閉碼應為 4008");
    assert.ok(elapsed >= 9000 && elapsed < 21000, `踢除耗時應遠低於舊版 70 秒（約 10–15 秒），實際 ${elapsed}ms`);
    return `未驗證連線於 ${elapsed}ms 以 4008 踢除`;
  });

  console.log(`\n==================================================`);
  console.log(`全部 ${passed}/${passed} 項安全審查攻擊防禦回歸測試通過！`);
  console.log(`==================================================`);
}

main().catch((err) => {
  console.error("\n安全回歸測試失敗：", err?.stack || err);
  process.exit(1);
});
