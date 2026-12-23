#!/usr/bin/env node
/**
 * TCQ — Durable Object 休眠清空記憶體（Cold Wakeup）與暫時性網路故障不漏信實測套件
 *
 * 透過真實重啟 wrangler dev（掛載同一份 --persist-to SQLite 目錄），100% 模擬 Cloudflare
 * Durable Object Hibernation 清空所有 JavaScript 記憶體欄位後的喚醒行為，並驗證：
 * 1. HTTP 簽章防重放（used_http_sigs）於記憶體清空後重放仍回傳 HTTP 409。
 * 2. 離線信箱每小時 10 封配額（mailbox_hourly_quota）於記憶體清空後寄第 11 封仍回 quota_exceeded。
 * 3. 在線狀態轉換由 WebSocket Hibernation 附帶資料差值即時計算，閒置超過休眠門檻後切為隱身或關閉仍準確廣播 offline。
 * 4. TcqBot 離線取件遭遇暫時性網路／503 查詢失敗時絕不誤送 mailbox-ack，恢復後重連 100% 取回訊息。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  generateIdentityBundle,
  signText,
  sealEnvelope,
  solvePow
} from "../public/crypto.mjs";
import { TcqBot } from "../bot/tcq-bot-sdk.mjs";

let PORT = Number(process.env.TCQ_HIB_PORT) || 0;
let BASE_URL = "";
let WS_URL = "";

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 8796;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(pathname, init = {}) {
  const res = await fetch(`${BASE_URL}${pathname}`, init);
  const data = await res.json();
  return { status: res.status, data };
}

async function waitForServerReady(proc = null, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`wrangler dev 已提前結束 (exit code ${proc.exitCode})`);
    }
    try {
      const res = await fetch(`${BASE_URL}/api/info`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      // Waiting for workerd
    }
    await sleep(300);
  }
  throw new Error(`wrangler dev 未於 ${timeoutMs}ms 內就緒 (${BASE_URL})`);
}

async function startWrangler(persistDir) {
  const wranglerBin = path.resolve(
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler"
  );
  const child = spawn(
    wranglerBin,
    ["dev", "--local", "--port", String(PORT), "--persist-to", persistDir, "--ip", "127.0.0.1"],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        CI: "1",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_LOG_PATH: path.join(persistDir, "wrangler-logs"),
        XDG_CONFIG_HOME: persistDir
      }
    }
  );
  await waitForServerReady(child, 45000);
  return child;
}

async function stopWrangler(child) {
  if (!child || child.killed) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      resolve();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(t);
      resolve();
    }
  });
}

async function registerCitizen() {
  const keys = await generateIdentityBundle();
  const ch = await fetchJson("/api/reg-challenge");
  assert.equal(ch.status, 200);
  const powNonce = await solvePow(ch.data.challenge, ch.data.difficulty);
  const sig = await signText(
    `register:::${ch.data.challenge}:${keys.signPub}:${keys.encPub}`,
    keys.signPrivJwk
  );
  const reg = await fetchJson("/api/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      powChallenge: ch.data.challenge,
      powNonce,
      signPub: keys.signPub,
      encPub: keys.encPub,
      proofSig: sig
    })
  });
  assert.equal(reg.status, 200);
  return { id: reg.data.uin, uin: reg.data.uin, ...keys };
}

class MiniWs {
  constructor() {
    this.ws = null;
    this.queue = [];
    this.waiters = [];
  }
  async connect() {
    this.ws = new WebSocket(WS_URL);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (e) => reject(e?.error || new Error("ws err")), { once: true });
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
  }
  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }
  waitFor(pred, label = "frame", timeoutMs = 6000) {
    const idx = this.queue.findIndex(pred);
    if (idx !== -1) return Promise.resolve(this.queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }
  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      await new Promise((r) => {
        const t = setTimeout(r, 600);
        this.ws.addEventListener("close", () => { clearTimeout(t); r(); }, { once: true });
        this.ws.close(1000, "done");
      });
    }
  }
}

async function authWs(citizen, status = "online", watch = []) {
  const c = new MiniWs();
  await c.connect();
  const ch = await c.waitFor((m) => m.type === "challenge");
  const sig = await signText(`ws-auth:citizen:${citizen.uin}:${ch.nonce}`, citizen.signPrivJwk);
  c.send({ type: "auth", mode: "citizen", id: citizen.uin, sig, status, watch });
  await c.waitFor((m) => m.type === "auth-ok");
  return c;
}

async function main() {
  if (!PORT) {
    PORT = await pickFreePort();
  }
  BASE_URL = `http://127.0.0.1:${PORT}`;
  WS_URL = `ws://127.0.0.1:${PORT}/ws`;

  const persistDir = await mkdtemp(path.join(os.tmpdir(), "tcq-hib-sql-"));
  let serverProc = null;

  try {
    console.log(`=== TCQ Durable Object 休眠記憶體重建與離線不漏信驗證 (${BASE_URL}) ===\n`);
    serverProc = await startWrangler(persistDir);

    const alice = await registerCitizen();
    const bob = await registerCitizen();
    const carol = await registerCitizen();

    // Phase 1 (Before Hibernation / Memory Wipe):
    // 1a. Alice signs & submits a /api/profile request
    const profTs = Date.now();
    const profPayload = { nick: "休眠測試員", bio: "測試防重放", tags: ["QA"] };
    const profSig = await signText(
      `profile:${alice.uin}:${profTs}:0:${JSON.stringify(profPayload)}`,
      alice.signPrivJwk
    );
    const profRes1 = await fetchJson("/api/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uin: alice.uin, ts: profTs, isBot: false, publicProfile: profPayload, sig: profSig })
    });
    assert.equal(profRes1.status, 200);

    // 1b. Alice sends 10 offline notes to Carol (reaching hourly quota = 10), then Carol acks 5 of them
    // so Carol's box only has 5 slots used, testing specifically that the HOURLY quota (10/hr) survives memory wipe!
    const aliceWs1 = await authWs(alice);
    for (let i = 1; i <= 10; i++) {
      const seal = await sealEnvelope({
        senderIdentity: alice,
        recipientId: carol.uin,
        recipientEncPubX: carol.encPub,
        packet: { kind: "note", body: { text: `pre-hib-${i}` } }
      });
      aliceWs1.send({ type: "relay", reqId: `h${i}`, to: carol.uin, ephemeral: false, seal });
      const ack = await aliceWs1.waitFor((m) => m.type === "relay-ack" && m.reqId === `h${i}`);
      assert.equal(ack.delivered, "queued");
    }
    const carolWs1 = await authWs(carol);
    const firstBatch = [];
    for (let i = 0; i < 10; i++) {
      firstBatch.push(await carolWs1.waitFor((m) => m.type === "sealed"));
    }
    // Ack 5 messages so senderInBox is only 5 (< 10), isolating `mailbox_hourly_quota`!
    carolWs1.send({ type: "mailbox-ack", ids: firstBatch.slice(0, 5).map((m) => m.mailboxId) });
    await sleep(150);
    await carolWs1.close();

    // 1c. Bob goes "online" so SQLite `presence_state` records `online::` for Bob (and stays unclosed when process dies!)
    const bobWs1 = await authWs(bob, "online");
    await sleep(150);

    // ── SIMULATE DURABLE OBJECT HIBERNATION / COMPLETE JS MEMORY WIPE ──
    console.log("[1/4] 正在終止並重啟 wrangler dev（100% 清空 TcqHub JS 記憶體，保留 SQLite）...");
    try { bobWs1.ws.close(); } catch {}
    try { aliceWs1.ws.close(); } catch {}
    await stopWrangler(serverProc);
    serverProc = await startWrangler(persistDir);

    // Phase 2 (After Cold Wakeup from SQLite):
    // 2a. Replay Alice's exact signed /api/profile request -> MUST return 409 (NOT 200)!
    const replayRes = await fetchJson("/api/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ uin: alice.uin, ts: profTs, isBot: false, publicProfile: profPayload, sig: profSig })
    });
    assert.equal(replayRes.status, 409, "休眠喚醒後重放舊簽章請求必須回傳 409");
    console.log("[PASS] 1. 休眠清空記憶體後 HTTP 簽章防重放仍回傳 409");

    // 2b. Alice sends an 11th offline note to Carol -> MUST return quota_exceeded (even though only 5 messages are in box)!
    const aliceWs2 = await authWs(alice);
    const seal11 = await sealEnvelope({
      senderIdentity: alice,
      recipientId: carol.uin,
      recipientEncPubX: carol.encPub,
      packet: { kind: "note", body: { text: "post-hib-11" } }
    });
    aliceWs2.send({ type: "relay", reqId: "h11", to: carol.uin, ephemeral: false, seal: seal11 });
    const ack11 = await aliceWs2.waitFor((m) => m.type === "relay-ack" && m.reqId === "h11");
    assert.equal(ack11.delivered, "quota_exceeded", "休眠喚醒後每小時 10 封離線配額不得歸零");
    console.log("[PASS] 2. 休眠清空記憶體後每小時 10 封離線配額仍精確攔截第 11 封 (quota_exceeded)");

    // 2c. Presence transitions after quiet idle window (>14s, no memory reliance, pure attachment diff):
    // Alice watches Bob. Bob connects `online`, stays 100% quiet for 15s, switches to `invisible`,
    // switches back `online`, stays quiet again, and closes tab -> Alice MUST receive every transition,
    // while Carol connecting & closing in `invisible` mode emits 0 events!
    const watcherWs = await authWs(alice, "online", [bob.uin, carol.uin]);
    const bobLiveWs = await authWs(bob, "online");
    const bobOnEvt = await watcherWs.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(bobOnEvt.status, "online");

    await sleep(15000); // Quiet >14s hibernation threshold!

    bobLiveWs.send({ type: "presence", status: "invisible", statusText: "" });
    const offAfterInv = await watcherWs.waitFor(
      (m) => m.type === "presence-update" && m.uin === bob.uin,
      "offline after 15s quiet -> invisible"
    );
    assert.equal(offAfterInv.status, "offline");

    bobLiveWs.send({ type: "presence", status: "online", statusText: "在線" });
    const onAgain = await watcherWs.waitFor((m) => m.type === "presence-update" && m.uin === bob.uin);
    assert.equal(onAgain.status, "online");

    await sleep(14500); // Quiet >14s hibernation threshold again before closing tab!
    await bobLiveWs.close();
    const offAfterClose = await watcherWs.waitFor(
      (m) => m.type === "presence-update" && m.uin === bob.uin,
      "offline after 14.5s quiet -> tab close"
    );
    assert.equal(offAfterClose.status, "offline");

    // Invisible Carol connecting & closing emits 0 presence events
    const carolInvWs = await authWs(carol, "invisible");
    await sleep(200);
    await carolInvWs.close();
    await sleep(200);
    assert.equal(
      watcherWs.queue.filter((m) => m.type === "presence-update" && m.uin === carol.uin).length,
      0,
      "隱身連線與關閉不得發出任何 presence-update"
    );
    await watcherWs.close();
    console.log("[PASS] 3. 閒置超過 14 秒休眠門檻後「切隱身」與「關分頁」皆準確送達 offline（且隱身上下線 0 洩漏）");

    // 2d. Re-Audit Medium #6: TcqBot offline message delivery under transient network / HTTP 503 lookup failure!
    const bot = new TcqBot({
      serverUrl: BASE_URL,
      keyFile: null,
      isBot: true,
      profile: { nick: "離線不漏信測試 Bot", bio: "QA", tags: ["AI"] },
      autoReconnect: false
    });
    await bot.ensureIdentity();
    // Connect once and stop so bot UIN is registered and currently offline
    await bot.start();
    await bot.stop();
    bot.peers.clear(); // Ensure bot must call /api/lookup/<alice.uin> on reconnect!

    const preciousNote = "網路抖動絕不可遺失的重要離線留言";
    const sealToBot = await sealEnvelope({
      senderIdentity: alice,
      recipientId: bot.uin,
      recipientEncPubX: bot.keys.encPub,
      packet: { kind: "note", body: { text: preciousNote } }
    });
    aliceWs2.send({ type: "relay", reqId: "m6", to: bot.uin, ephemeral: false, seal: sealToBot });
    const m6Ack = await aliceWs2.waitFor((m) => m.type === "relay-ack" && m.reqId === "m6");
    assert.equal(m6Ack.delivered, "queued");
    await aliceWs2.close();

    // Simulate transient 503 network outage on /api/lookup/* right as bot comes online!
    const realFetch = globalThis.fetch;
    let blockLookup = true;
    globalThis.fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input?.url || "";
      if (blockLookup && urlStr.includes("/api/lookup/")) {
        return new Response(JSON.stringify({ ok: false, error: "模擬暫時性 503 故障" }), {
          status: 503,
          headers: { "content-type": "application/json" }
        });
      }
      return realFetch(input, init);
    };

    const receivedTexts = [];
    bot.onMessage((ctx) => {
      receivedTexts.push(ctx.text);
    });

    await bot.start();
    await sleep(450);
    assert.equal(receivedTexts.length, 0, "查詢 503 期間尚無法驗章解封");
    await bot.stop();

    // Restore network and reconnect bot -> offline message MUST NOT have been acked/deleted, and MUST arrive intact!
    blockLookup = false;
    globalThis.fetch = realFetch;

    await bot.start();
    const deadline = Date.now() + 5000;
    while (receivedTexts.length === 0 && Date.now() < deadline) {
      await sleep(100);
    }
    assert.equal(receivedTexts.length, 1, "網路恢復重連後應完整收到先前未 ACK 的離線留言");
    assert.equal(receivedTexts[0], preciousNote);
    await sleep(200);
    await bot.stop();

    // Connect a 3rd time to verify it was acked & burned after successful delivery!
    await bot.start();
    await sleep(350);
    assert.equal(receivedTexts.length, 1, "成功處理並 ACK 後不得重複收到");
    await bot.stop();
    console.log("[PASS] 4. 上線瞬間公鑰查詢遭遇 503 故障不誤送 mailbox-ack，恢復重連後 100% 救回離線信");

    console.log("\n==================================================");
    console.log("全部 4/4 項休眠記憶體清空重建與離線不漏信實測通過！");
    console.log("==================================================");
  } finally {
    await stopWrangler(serverProc);
    await rm(persistDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("\n休眠持久化測試失敗：", err?.stack || err);
  process.exit(1);
});
