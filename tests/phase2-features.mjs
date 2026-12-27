#!/usr/bin/env node
/**
 * TCQ Phase 2 全功能端對端實彈驗證套件：
 * 1. 公開 Bot SDK 靜態下載套件 (/sdk/*)
 * 2. 雲端 7×24 內建常駐 #100 示範機器人（免外部程序，訪客直連加密串流應答）
 * 3. Web Push 手機背景零明文空訊號推播（SSRF 攔截 + RFC 8292 VAPID ES256 驗章 + 410 自動清理）
 * 4. Email 即寄即忘前端加密救援包（拒絕明文/外層洩漏 + 驗證 .tcqkey 附件完整解密還原）
 * 5. Company Workspace Hub 公司自架多頻道工作區（臨時訪客阻擋 + 通行碼入群 + 建立頻道與 E2EE 多人同步）
 */

import assert from "node:assert/strict";
import http from "node:http";
import {
  generateIdentityBundle,
  deriveGuestIdFromSignPub,
  signText,
  sealEnvelope,
  openEnvelope,
  encryptRescueVault,
  decryptRescueVault,
  solvePow,
  randomId
} from "../public/crypto.mjs";
import { verifyVapidAuthHeader } from "../src/webpush.mjs";
import { CompanyWorkspaceHub } from "../workspace/company-workspace-hub.mjs";

const SERVER_URL = (process.env.TCQ_URL || "http://127.0.0.1:8787").replace(/\/+$/, "");
const WS_URL = SERVER_URL.replace(/^http/i, "ws") + "/ws";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(pathname, init = {}) {
  const res = await fetch(`${SERVER_URL}${pathname}`, init);
  const text = await res.text();
  return { status: res.status, ok: res.ok, data: JSON.parse(text) };
}

class SimpleWs {
  constructor() {
    this.ws = null;
    this.queue = [];
    this.waiters = [];
  }
  async connect() {
    this.ws = new WebSocket(WS_URL);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", resolve, { once: true });
      this.ws.addEventListener("error", (e) => reject(e?.error || new Error("WS failed")), { once: true });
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
  waitFor(pred, label = "frame", timeoutMs = 8000) {
    const idx = this.queue.findIndex(pred);
    if (idx !== -1) return Promise.resolve(this.queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.findIndex((w) => w.timer === timer);
        if (i !== -1) this.waiters.splice(i, 1);
        reject(new Error(`等待 ${label} 逾時 (${timeoutMs}ms)`));
      }, timeoutMs);
      this.waiters.push({ pred, resolve, reject, timer });
    });
  }
  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 500);
        this.ws.addEventListener("close", () => { clearTimeout(t); resolve(); }, { once: true });
        this.ws.close(1000, "done");
      });
    }
  }
}

async function registerCitizen() {
  const keys = await generateIdentityBundle();
  const ch = await fetchJson("/api/reg-challenge");
  assert.equal(ch.status, 200);
  const powNonce = await solvePow(ch.data.challenge, ch.data.difficulty);
  const proofSig = await signText(
    `register:::${ch.data.challenge}:${keys.signPub}:${keys.encPub}`,
    keys.signPrivJwk
  );
  const reg = await fetchJson("/api/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      desiredUin: "",
      inviteCode: "",
      powChallenge: ch.data.challenge,
      powNonce,
      signPub: keys.signPub,
      encPub: keys.encPub,
      proofSig
    })
  });
  assert.equal(reg.status, 200);
  return { id: reg.data.uin, uin: reg.data.uin, ...keys, nick: `測試員#${reg.data.uin}` };
}

async function authCitizenWs(citizen) {
  const c = new SimpleWs();
  await c.connect();
  const ch = await c.waitFor((m) => m.type === "challenge", "challenge");
  const sig = await signText(`ws-auth:citizen:${citizen.uin}:${ch.nonce}`, citizen.signPrivJwk);
  c.send({ type: "auth", mode: "citizen", id: citizen.uin, sig, status: "online" });
  await c.waitFor((m) => m.type === "auth-ok", "auth-ok");
  return c;
}

async function runStep(name, fn) {
  const t0 = Date.now();
  const detail = await fn();
  console.log(`[PASS] ${name} (${Date.now() - t0}ms)${detail ? ` — ${detail}` : ""}`);
}

async function main() {
  console.log(`=== TCQ Phase 2 擴充功能端對端驗證 (${SERVER_URL}) ===\n`);

  // 1. 公開 Bot SDK 下載套件（含工作區單檔套件）
  await runStep("P2-1. 公開 Bot SDK 下載路由 (/sdk/*) 與獨立引用路徑檢查", async () => {
    for (const p of [
      "/sdk/",
      "/sdk/tcq-bot-sdk.mjs",
      "/sdk/crypto.mjs",
      "/sdk/quickstart-bot.mjs",
      "/sdk/company-workspace-hub.mjs",
      "/sdk/install.sh"
    ]) {
      const res = await fetch(`${SERVER_URL}${p}`);
      assert.equal(res.status, 200, `${p} 應回傳 HTTP 200`);
      const txt = await res.text();
      assert.ok(txt.length > 100, `${p} 內容不應為空`);
      if (p === "/sdk/tcq-bot-sdk.mjs") {
        assert.ok(txt.includes('from "./crypto.mjs"'), "公開版 SDK 應引用同目錄 ./crypto.mjs");
      }
      if (p === "/sdk/company-workspace-hub.mjs") {
        assert.ok(txt.includes('from "./tcq-bot-sdk.mjs"'), "公開版工作區套件應引用同目錄 ./tcq-bot-sdk.mjs");
      }
    }
    return "6 個公開 SDK 與工作區端點皆可免登入下載";
  });

  // 2. 雲端 7×24 常駐 #100 示範機器人
  await runStep("P2-2. 雲端 7×24 內建常駐 #100 示範節點免註冊訪客加密串流對聊", async () => {
    const info = await fetchJson("/api/info");
    assert.equal(info.data.builtinBot100Active, true, "內建 #100 常駐引擎應為啟用狀態");

    const look100 = await fetchJson("/api/lookup/100");
    assert.equal(look100.status, 200);
    assert.equal(look100.data.account.status, "online", "#100 在無外部程序時應自動呈現雲端在線");

    const gKeys = await generateIdentityBundle();
    const guestId = await deriveGuestIdFromSignPub(gKeys.signPub);
    const gWs = new SimpleWs();
    await gWs.connect();
    try {
      const ch = await gWs.waitFor((m) => m.type === "challenge", "guest challenge");
      const sig = await signText(`ws-auth:guest:${guestId}:${ch.nonce}`, gKeys.signPrivJwk);
      gWs.send({
        type: "auth",
        mode: "guest",
        id: guestId,
        signPub: gKeys.signPub,
        encPub: gKeys.encPub,
        targetUin: "100",
        sig
      });
      const authOk = await gWs.waitFor((m) => m.type === "auth-ok", "guest auth-ok");
      const botAcc = authOk.targetAccount;
      assert.equal(botAcc.uin, "100");

      const seal = await sealEnvelope({
        senderIdentity: { id: guestId, ...gKeys, nick: "測試訪客" },
        recipientId: "100",
        recipientEncPubX: botAcc.encPub,
        packet: { kind: "note", body: { text: "/privacy" } }
      });
      gWs.send({ type: "relay", reqId: randomId(8), to: "100", seal });

      let doneInner = null;
      while (!doneInner) {
        const frame = await gWs.waitFor((m) => m.type === "sealed", "sealed reply from #100");
        const inner = await openEnvelope({
          seal: frame.seal,
          recipientIdentity: { id: guestId, ...gKeys },
          expectedSignPubX: botAcc.signPub
        });
        if (inner.kind === "stream-done") {
          doneInner = inner;
        }
      }
      assert.ok(doneInner.body.text.includes("端對端加密即時自檢報告"), "應收到 #100 加密自檢報告");
      assert.ok(Array.isArray(doneInner.body.actions) && doneInner.body.actions.length >= 3, "應包含快捷互動按鈕");
      return `訪客 ${guestId} 成功解封雲端 #100 串流回覆 (${doneInner.body.text.length} 字)`;
    } finally {
      await gWs.close();
    }
  });

  // 3. Web Push 零明文空訊號推播與 VAPID 驗章
  await runStep("P2-3. Web Push 零明文空訊號推播、SSRF 攔截、VAPID ES256 驗章與 410 自動清理", async () => {
    const receivedPushes = [];
    const mockPushSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const bodyBuf = Buffer.concat(chunks);
        receivedPushes.push({
          url: req.url,
          headers: req.headers,
          bodyLen: bodyBuf.length
        });
        if (req.url === "/push/gone-device") {
          res.writeHead(410);
          res.end();
        } else {
          res.writeHead(201);
          res.end();
        }
      });
    });
    await new Promise((resolve) => mockPushSrv.listen(0, "127.0.0.1", resolve));
    const pushPort = mockPushSrv.address().port;
    const pushOrigin = `http://127.0.0.1:${pushPort}`;

    try {
      const alice = await registerCitizen();
      const bob = await registerCitizen();

      // (a) SSRF 防護：非白名單網域必須拒絕
      const badEp = "https://untrusted-push-gateway.example.com/sub/123";
      const badTs = Date.now();
      const badSig = await signText(`push-sub:${alice.uin}:${badEp}:${badTs}`, alice.signPrivJwk);
      const badRes = await fetchJson("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uin: alice.uin, endpoint: badEp, ts: badTs, sig: badSig })
      });
      assert.equal(badRes.status, 400, "未受信任推播網域必須遭 SSRF 白名單攔截");

      // (b) 訂閱一台正常裝置與一台失效裝置 (410)
      for (const pathSuffix of ["/push/active-phone", "/push/gone-device"]) {
        const ep = `${pushOrigin}${pathSuffix}`;
        const ts = Date.now();
        const sig = await signText(`push-sub:${alice.uin}:${ep}:${ts}`, alice.signPrivJwk);
        const subRes = await fetchJson("/api/push/subscribe", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ uin: alice.uin, endpoint: ep, ts, sig })
        });
        assert.equal(subRes.status, 200);
      }

      // (c) Alice 離線，Bob 寄送密封離線訊息給 Alice -> 應觸發零明文空訊號推播
      const bobWs = await authCitizenWs(bob);
      try {
        const seal = await sealEnvelope({
          senderIdentity: bob,
          recipientId: alice.uin,
          recipientEncPubX: alice.encPub,
          packet: { kind: "knock", body: { text: "高度機密不應出現在推播封包中！" } }
        });
        const reqId = randomId(8);
        bobWs.send({ type: "relay", reqId, to: alice.uin, ephemeral: false, seal });
        const ack = await bobWs.waitFor((m) => m.type === "relay-ack" && m.reqId === reqId, "offline queued ack");
        assert.equal(ack.delivered, "queued");
      } finally {
        await bobWs.close();
      }

      // 等待背景 waitUntil 推播送達本地閘道
      const deadline = Date.now() + 4000;
      while (receivedPushes.length < 2 && Date.now() < deadline) {
        await sleep(80);
      }
      assert.equal(receivedPushes.length, 2, "兩台訂閱端點皆應收到推播嘗試");

      for (const p of receivedPushes) {
        assert.equal(p.bodyLen, 0, "空訊號推播 HTTP Body 必須為 0 bytes（嚴禁外洩任何明文或中介資料）");
        const vapidOk = await verifyVapidAuthHeader(p.headers.authorization, pushOrigin);
        assert.equal(vapidOk, true, "RFC 8292 VAPID ES256 JWT 簽章與 aud 綁定驗證必須通過");
      }

      // (d) 驗證 410 Gone 裝置已被自動清理，只剩 1 台有效裝置
      const stTs = Date.now();
      const stSig = await signText(`push-status:${alice.uin}:${stTs}`, alice.signPrivJwk);
      const stRes = await fetchJson("/api/push/status", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uin: alice.uin,
          endpoint: `${pushOrigin}/push/active-phone`,
          ts: stTs,
          sig: stSig
        })
      });
      assert.equal(stRes.data.subscriptionCount, 1, "410 失效訂閱應自動自資料庫移除");
      assert.equal(stRes.data.subscribedCurrent, true);

      return "0-byte 空訊號、VAPID ES256 驗章、SSRF 阻擋與 410 自動清理全數通過";
    } finally {
      mockPushSrv.close();
    }
  });

  // 4. Email 即寄即忘加密救援包
  await runStep("P2-4. Email 即寄即忘加密救援包密文結構強制檢驗與附件解密還原", async () => {
    const user = await registerCitizen();
    const passphrase = "Correct-Horse-Battery-Staple-2026!";

    // (a) 嘗試夾帶明文 uin 或非強加密結構必須被 400 拒絕
    const rawFake = { format: "tcq-rescue-vault-v2", uin: user.uin, plainSecret: "leak" };
    const badRes = await fetchJson("/api/email-vault", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: user.uin,
        email: "owner@example.com",
        encryptedVault: rawFake,
        ts: Date.now(),
        sig: "invalid"
      })
    });
    assert.equal(badRes.status, 400, "外層含明文欄位或非標準密文結構必須遭拒絕");

    // (b) 傳送標準 600,000 次 PBKDF2 加密救援包
    const vaultPlain = { uin: user.uin, keys: { signPub: user.signPub, encPub: user.encPub }, marker: "vault-e2e-ok" };
    const encrypted = await encryptRescueVault(vaultPlain, passphrase);
    const canonical = JSON.stringify({
      format: encrypted.format,
      kdf: encrypted.kdf,
      iterations: encrypted.iterations,
      salt: encrypted.salt,
      iv: encrypted.iv,
      ct: encrypted.ct
    });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
    const b64u = Buffer.from(digest).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
    const ts = Date.now();
    const sig = await signText(`email-vault:${user.uin}:owner@example.com:${ts}:${b64u}`, user.signPrivJwk);

    // (b-0) 驗證偷換收件信箱必須遭 401 攔截（Fix Audit #7）
    const swapRes = await fetchJson("/api/email-vault", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: user.uin,
        email: "attacker@example.com",
        encryptedVault: JSON.parse(canonical),
        ts,
        sig
      })
    });
    assert.equal(swapRes.status, 401, "替換未經簽章綁定的收件信箱必須遭 HTTP 401 攔截");

    const mailRes = await fetchJson("/api/email-vault", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        uin: user.uin,
        email: "owner@example.com",
        encryptedVault: JSON.parse(canonical),
        ts,
        sig
      })
    });

    if (process.env.MOCK_EMAIL_CAPTURE_URL) {
      assert.equal(mailRes.status, 200, `寄信應成功: ${mailRes.data?.error}`);
      const capRes = await fetch(process.env.MOCK_EMAIL_CAPTURE_URL);
      const captured = await capRes.json();
      assert.equal(captured.lastEmail.to, "owner@example.com");
      const decodedVault = JSON.parse(
        Buffer.from(captured.lastEmail.attachment.contentBase64, "base64").toString("utf8")
      );
      const restored = await decryptRescueVault(decodedVault, passphrase);
      assert.equal(restored.marker, "vault-e2e-ok");

      // (c) 12 個平行併發請求壓測（Fix Audit #7）：每小時配額上限 2 封，新建帳號平行轟炸 12 封必須精準只寄出 2 封！
      const resetUrl = process.env.MOCK_EMAIL_CAPTURE_URL.replace(/\/last$/, "/reset");
      await fetch(resetUrl, { method: "POST" });
      const flooder = await registerCitizen();
      const baseMailTs = Date.now();
      const parallelStatuses = await Promise.all(
        Array.from({ length: 12 }, async (_, idx) => {
          const rTs = baseMailTs - idx;
          const rMail = `t${idx}@example.com`;
          const rSig = await signText(
            `email-vault:${flooder.uin}:${rMail}:${rTs}:${b64u}`,
            flooder.signPrivJwk
          );
          const r = await fetchJson("/api/email-vault", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              uin: flooder.uin,
              email: rMail,
              encryptedVault: JSON.parse(canonical),
              ts: rTs,
              sig: rSig
            })
          });
          return r.status;
        })
      );
      const afterFlood = await (await fetch(process.env.MOCK_EMAIL_CAPTURE_URL)).json();
      const ok200Count = parallelStatuses.filter((s) => s === 200).length;
      const err429Count = parallelStatuses.filter((s) => s === 429).length;
      assert.equal(ok200Count, 2, `12 平行請求應僅放行 2 封，實際 200=${ok200Count}`);
      assert.equal(err429Count, 10, `其餘 10 個平行請求應回 429，實際 429=${err429Count}`);
      assert.equal(afterFlood.count, 2, "郵件閘道實際收到封數必須嚴格等於 2");

      return "信箱簽章防竄改、附件解密還原與 12 併發請求僅寄 2 封原子限流全數通過";
    } else {
      assert.equal(mailRes.status, 503, "未設定郵件金鑰時應優雅回傳 503 unconfigured");
      assert.equal(mailRes.data.unconfigured, true);
      return "密文結構防呆驗證與未設定金鑰 503 降級回應正常";
    }
  });

  // 5. 公司自架 Slack 式多頻道工作區 (Company Workspace Hub)
  await runStep("P2-5. 公司自架多頻道工作區節點（通行碼入群、建立頻道、E2EE 多人廣播與歷史同步）", async () => {
    const owner = await registerCitizen();
    const colleague = await registerCitizen();

    const hub = new CompanyWorkspaceHub({
      serverUrl: SERVER_URL,
      workspaceName: "薩摩測試研發部",
      dbPath: ":memory:",
      keyFile: null,
      ownerUin: owner.uin,
      autoReconnect: false
    });
    await hub.start();
    const hubAcc = (await fetchJson(`/api/lookup/${hub.uin}`)).data.account;

    const ownerWs = await authCitizenWs(owner);
    const colWs = await authCitizenWs(colleague);

    try {
      // (a) 未加入的同事直接傳訊應被攔截，無法看到內部頻道
      const unauthSeal = await sealEnvelope({
        senderIdentity: colleague,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: "偷看內部訊息" } }
      });
      colWs.send({ type: "relay", reqId: randomId(8), to: hub.uin, seal: unauthSeal });
      const blockFrame = await colWs.waitFor((m) => m.type === "sealed", "blocked reply");
      const blockInner = await openEnvelope({
        seal: blockFrame.seal,
        recipientIdentity: colleague,
        expectedSignPubX: hubAcc.signPub
      });
      assert.ok(blockInner.body.text.includes("私有工作區") || blockInner.body.text.includes("通行碼"));

      // (b) Owner 簽發入群通行碼並建立新頻道 #release
      const joinToken = hub.mintJoinToken({ role: "member", maxUses: 2 });
      const redeemSeal = await sealEnvelope({
        senderIdentity: colleague,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "workspace-cmd", body: { action: "redeem-token", token: joinToken } }
      });
      colWs.send({ type: "relay", reqId: randomId(8), to: hub.uin, seal: redeemSeal });

      let wsState = null;
      while (!wsState) {
        const f = await colWs.waitFor((m) => m.type === "sealed", "workspace-state");
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: colleague, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "workspace-state") wsState = dec.body;
      }
      assert.equal(wsState.workspaceName, "薩摩測試研發部");
      assert.ok(wsState.channels.some((c) => c.name === "general" || c.name === "engineering"));

      // (c) Owner 建立 #release 頻道並發言 -> Colleague 應即時收到端對端加密的 workspace-msg！
      const createChSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "workspace-cmd", body: { action: "create-channel", channel: "release", topic: "上線發佈室" } }
      });
      ownerWs.send({ type: "relay", reqId: randomId(8), to: hub.uin, seal: createChSeal });

      // 等待 colleague 收到更新後的頻道清單
      let updatedState = null;
      while (!updatedState) {
        const f = await colWs.waitFor((m) => m.type === "sealed", "updated workspace-state");
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: colleague, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "workspace-state" && dec.body.channels.some((c) => c.name === "release")) {
          updatedState = dec.body;
        }
      }

      const postSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: "[#release] v0.7.0 全數功能準備上線！" } }
      });
      ownerWs.send({ type: "relay", reqId: randomId(8), to: hub.uin, seal: postSeal });

      let gotBroadcast = null;
      while (!gotBroadcast) {
        const f = await colWs.waitFor((m) => m.type === "sealed", "workspace-msg broadcast");
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: colleague, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "workspace-msg" && dec.body.channel === "release") {
          gotBroadcast = dec.body;
        }
      }
      assert.equal(gotBroadcast.text, "v0.7.0 全數功能準備上線！");
      assert.equal(gotBroadcast.senderUin, owner.uin);

      // (d) Owner 於 #release 頻道傳送照片／檔案 -> Colleague 應即時收到 workspace-msg (kind: "file")，且切換頻道回補歷史可完整取得
      const sampleBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
      const sampleB64 = sampleBytes.toString("base64");
      const fileSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: {
          kind: "file",
          body: {
            channel: "release",
            name: "release-shot.png",
            mime: "image/png",
            size: sampleBytes.length,
            dataB64: sampleB64
          }
        }
      });
      ownerWs.send({ type: "relay", reqId: randomId(8), to: hub.uin, seal: fileSeal });

      let gotFileBroadcast = null;
      while (!gotFileBroadcast) {
        const f = await colWs.waitFor((m) => m.type === "sealed", "workspace-msg file broadcast");
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: colleague, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "workspace-msg" && dec.body.channel === "release" && dec.body.kind === "file") {
          gotFileBroadcast = dec.body;
        }
      }
      assert.equal(gotFileBroadcast.file.name, "release-shot.png");
      assert.equal(gotFileBroadcast.file.dataB64, sampleB64);

      // 驗證頻道歷史回補亦包含該照片／檔案
      const syncSeal = await sealEnvelope({
        senderIdentity: colleague,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "workspace-cmd", body: { action: "sync", channel: "release" } }
      });
      colWs.send({ type: "relay", reqId: randomId(8), to: hub.uin, seal: syncSeal });
      let syncedRelease = null;
      while (!syncedRelease) {
        const f = await colWs.waitFor((m) => m.type === "sealed", "workspace-state release sync");
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: colleague, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "workspace-state" && dec.body.activeChannel === "release") {
          syncedRelease = dec.body;
        }
      }
      assert.ok(
        syncedRelease.history.some((h) => h.kind === "file" && h.file?.name === "release-shot.png" && h.file?.dataB64 === sampleB64),
        "工作區頻道歷史回補應包含已上傳的照片／檔案"
      );

      // (e) 傳送空或無效附件應明確回報錯誤，絕不可無聲丟棄
      const badFileSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "file", body: { channel: "release", name: "empty.bin", dataB64: "" } }
      });
      ownerWs.send({ type: "relay", reqId: randomId(8), to: hub.uin, seal: badFileSeal });
      let gotFileErr = null;
      while (!gotFileErr) {
        const f = await ownerWs.waitFor((m) => m.type === "sealed", "invalid file error reply");
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: owner, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "note" && dec.body.text.includes("❌")) {
          gotFileErr = dec.body.text;
        }
      }
      assert.ok(gotFileErr.includes("附件"), "無效工作區附件應回傳明確錯誤說明");

      return `工作區 #${hub.uin} 多頻道建立、文字與照片／檔案同步及歷史回補驗證通過`;
    } finally {
      await ownerWs.close();
      await colWs.close();
      await hub.stop();
    }
  });

  // 6. v0.7.0 審查複驗回歸：推播併發原子冷卻、閘道 500 防重試風暴、訪客推播預設關閉與 push/test 限流
  await runStep("P2-6. 審查複驗：推播 10 併發防刷、閘道 500 冷卻、訪客預設靜音與 15x push/test 限流", async () => {
    let pushHits = 0;
    const delayPushSrv = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        pushHits += 1;
        setTimeout(() => {
          res.writeHead(req.url.includes("500") ? 500 : 201);
          res.end();
        }, 250);
      });
    });
    await new Promise((resolve) => delayPushSrv.listen(0, "127.0.0.1", resolve));
    const pOrigin = `http://127.0.0.1:${delayPushSrv.address().port}`;

    try {
      const victim = await registerCitizen();
      const epOk = `${pOrigin}/push/ok`;
      const subTs = Date.now();
      const subSig = await signText(`push-sub:${victim.uin}:${epOk}:0:${subTs}`, victim.signPrivJwk);
      await fetchJson("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uin: victim.uin, endpoint: epOk, allowGuestWake: false, ts: subTs, sig: subSig })
      });

      // (a) 訪客預設不觸發推播（allowGuestWake = false）
      const gKeys = await generateIdentityBundle();
      const gId = await deriveGuestIdFromSignPub(gKeys.signPub);
      const gWs = new SimpleWs();
      await gWs.connect();
      const ch = await gWs.waitFor((m) => m.type === "challenge");
      gWs.send({
        type: "auth",
        mode: "guest",
        id: gId,
        targetUin: victim.uin,
        signPub: gKeys.signPub,
        encPub: gKeys.encPub,
        sig: await signText(`ws-auth:guest:${gId}:${ch.nonce}`, gKeys.signPrivJwk)
      });
      const gAuth = await gWs.waitFor((m) => m.type === "auth-ok");
      for (let i = 0; i < 5; i++) {
        const seal = await sealEnvelope({
          senderIdentity: { id: gId, ...gKeys, nick: "guest" },
          recipientId: victim.uin,
          recipientEncPubX: gAuth.targetAccount.encPub,
          packet: { kind: "note", body: { text: `g-${i}` } }
        });
        gWs.send({ type: "relay", reqId: randomId(6), to: victim.uin, seal });
      }
      await sleep(700);
      assert.equal(pushHits, 0, "未勾選 allowGuestWake 時訪客不應觸發手機推播");

      // (b) 開啟 allowGuestWake = true 後，訪客連發 10 則併發 -> 原子預扣應只推 1 次！
      const optTs = Date.now();
      const optSig = await signText(`push-sub:${victim.uin}:${epOk}:1:${optTs}`, victim.signPrivJwk);
      await fetchJson("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uin: victim.uin, endpoint: epOk, allowGuestWake: true, ts: optTs, sig: optSig })
      });
      pushHits = 0;
      for (let i = 0; i < 10; i++) {
        const seal = await sealEnvelope({
          senderIdentity: { id: gId, ...gKeys, nick: "guest" },
          recipientId: victim.uin,
          recipientEncPubX: gAuth.targetAccount.encPub,
          packet: { kind: "note", body: { text: `burst-${i}` } }
        });
        gWs.send({ type: "relay", reqId: randomId(6), to: victim.uin, seal });
      }
      await sleep(900);
      assert.equal(pushHits, 1, `10 則併發訪客訊息只應觸發 1 次推播，實際=${pushHits}`);
      await gWs.close();

      // (c) 閘道回傳 500 時連寄 5 則 -> 仍受冷卻保護只打 1 次！
      const v500 = await registerCitizen();
      const sender = await registerCitizen();
      const ep500 = `${pOrigin}/push/500`;
      const s500Ts = Date.now();
      await fetchJson("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uin: v500.uin,
          endpoint: ep500,
          allowGuestWake: false,
          ts: s500Ts,
          sig: await signText(`push-sub:${v500.uin}:${ep500}:0:${s500Ts}`, v500.signPrivJwk)
        })
      });
      pushHits = 0;
      const sWs = await authCitizenWs(sender);
      for (let i = 0; i < 5; i++) {
        const seal = await sealEnvelope({
          senderIdentity: sender,
          recipientId: v500.uin,
          recipientEncPubX: v500.encPub,
          packet: { kind: "note", body: { text: `err500-${i}` } }
        });
        sWs.send({ type: "relay", reqId: randomId(6), to: v500.uin, seal });
        await sleep(120);
      }
      await sleep(700);
      assert.equal(pushHits, 1, `推播閘道 500 時冷卻內連寄 5 則只應嘗試 1 次，實際=${pushHits}`);
      await sWs.close();

      // (d) 15 次平行 /api/push/test -> 只應通過 1 次 (200)，14 次回 429！
      const tester = await registerCitizen();
      const tSubTs = Date.now();
      await fetchJson("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uin: tester.uin,
          endpoint: epOk,
          allowGuestWake: false,
          ts: tSubTs,
          sig: await signText(`push-sub:${tester.uin}:${epOk}:0:${tSubTs}`, tester.signPrivJwk)
        })
      });
      pushHits = 0;
      const baseTestTs = Date.now();
      const testStatuses = await Promise.all(
        Array.from({ length: 15 }, async (_, idx) => {
          const ts = baseTestTs - idx;
          const r = await fetchJson("/api/push/test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              uin: tester.uin,
              ts,
              sig: await signText(`push-test:${tester.uin}:${ts}`, tester.signPrivJwk)
            })
          });
          return r.status;
        })
      );
      await sleep(500);
      assert.equal(testStatuses.filter((s) => s === 200).length, 1, "15 次平行 push/test 僅應放行 1 次");
      assert.equal(testStatuses.filter((s) => s === 429).length, 14, "其餘 14 次應回 429");
      assert.equal(pushHits, 1);

      // (e) 連著線但畫面沒在看（手機滑到背景）→ 訊息照樣即時送到，另外補一則推播；畫面在看就不推
      const bg = await registerCitizen();
      const bgTs = Date.now();
      await fetchJson("/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          uin: bg.uin,
          endpoint: epOk,
          allowGuestWake: false,
          ts: bgTs,
          sig: await signText(`push-sub:${bg.uin}:${epOk}:0:${bgTs}`, bg.signPrivJwk)
        })
      });
      const bgWs = await authCitizenWs(bg);
      const bgSender = await registerCitizen();
      const bgSenderWs = await authCitizenWs(bgSender);
      const sendToBg = async (text) => {
        const seal = await sealEnvelope({
          senderIdentity: bgSender,
          recipientId: bg.uin,
          recipientEncPubX: bg.encPub,
          packet: { kind: "note", body: { text } }
        });
        bgSenderWs.send({ type: "relay", reqId: randomId(6), to: bg.uin, seal });
        await bgWs.waitFor((m) => m.type === "sealed", 5000);
        await sleep(500);
      };
      pushHits = 0;
      await sendToBg("畫面在看");
      assert.equal(pushHits, 0, "畫面在看時不應推播");
      bgWs.send({ type: "visibility", hidden: true });
      await sleep(200);
      await sendToBg("滑到背景");
      assert.equal(pushHits, 1, `畫面沒在看時應補發 1 則推播，實際=${pushHits}`);
      await bgWs.close();
      await bgSenderWs.close();

      return "訪客預設靜音、10 併發=1 推、閘道 500=1 推、15x push/test=1 推、背景連線補推播全數通過";
    } finally {
      delayPushSrv.close();
    }
  });

  // 7. v0.7.0 審查複驗回歸：9 人工作區連發 10 則零掉包、離職封鎖防回鍋、Owner 移除保護、防暱稱冒充與 #100 連問 3 題排隊
  await runStep("P2-7. 審查複驗：9 人工作區 90 包零掉包、離職防回鍋、防冒充老闆與 #100 連問 3 題排隊", async () => {
    // (a) #100 連問 3 題應依序回覆 3 則 stream-done（Fix Audit #1 & #12）
    const gKeys = await generateIdentityBundle();
    const gId = await deriveGuestIdFromSignPub(gKeys.signPub);
    const gWs = new SimpleWs();
    await gWs.connect();
    try {
      const ch = await gWs.waitFor((m) => m.type === "challenge");
      gWs.send({
        type: "auth",
        mode: "guest",
        id: gId,
        targetUin: "100",
        signPub: gKeys.signPub,
        encPub: gKeys.encPub,
        sig: await signText(`ws-auth:guest:${gId}:${ch.nonce}`, gKeys.signPrivJwk)
      });
      const authOk = await gWs.waitFor((m) => m.type === "auth-ok");
      const botAcc = authOk.targetAccount;
      assert.equal(botAcc.publicProfile?.nick, "TCQ 客服");

      for (const cmd of ["/privacy", "/sdk", "/features"]) {
        const seal = await sealEnvelope({
          senderIdentity: { id: gId, ...gKeys, nick: "連問訪客" },
          recipientId: "100",
          recipientEncPubX: botAcc.encPub,
          packet: { kind: "note", body: { text: cmd } }
        });
        gWs.send({ type: "relay", reqId: randomId(6), to: "100", seal });
      }
      const doneReplies = [];
      while (doneReplies.length < 3) {
        const f = await gWs.waitFor((m) => m.type === "sealed", "#100 queued stream-done", 12000);
        const dec = await openEnvelope({
          seal: f.seal,
          recipientIdentity: { id: gId, ...gKeys },
          expectedSignPubX: botAcc.signPub
        });
        if (dec.kind === "stream-done") doneReplies.push(dec.body.text);
      }
      assert.equal(doneReplies.length, 3, "連問 3 題應排隊依序收到 3 則完整回覆");
      assert.ok(
        doneReplies[0].includes("官方直接託管") &&
          doneReplies[0].includes("看得到") &&
          doneReplies[0].includes("短期暫存") &&
          !doneReplies[0].includes("store:false 零留存"),
        "#100 /privacy 必須誠實揭露官方託管私鑰與 Google 防濫用短期暫存政策"
      );

      // 驗證串流講到一半中斷時結尾自動補上中斷提示（Fix Re-audit #6）
      const { BuiltinConciergeBot } = await import("../src/builtin-bot.mjs");
      const sentPackets = [];
      const mockBot = Object.create(BuiltinConciergeBot.prototype);
      mockBot._sendPacketToSender = async (_to, _enc, pkt) => {
        sentPackets.push(pkt);
        return true;
      };
      async function* halfBrokenStream() {
        yield "這是一半的回";
        throw new Error("upstream_broken_midway");
      }
      let caughtMidErr = null;
      try {
        await mockBot._streamSealedReply("205", gKeys.encPub, halfBrokenStream());
      } catch (e) {
        caughtMidErr = e;
      }
      assert.equal(caughtMidErr?.streamFinalized, true);
      const donePkt = sentPackets.find((p) => p.kind === "stream-done");
      assert.ok(
        donePkt &&
          donePkt.body.text.startsWith("這是一半的回") &&
          donePkt.body.text.includes("回覆中斷，請再問一次"),
        `中途斷線應附帶中斷提示，實際=${donePkt?.body?.text}`
      );
    } finally {
      await gWs.close();
    }

    // (b) 9 人工作區連發 10 則（90 包）零掉包 + 離職防舊碼回鍋 + Owner 移除保護 + 防冒充老闆
    const members = [];
    for (let i = 0; i < 9; i++) members.push(await registerCitizen());
    const [owner, ...others] = members;
    const hub = new CompanyWorkspaceHub({
      serverUrl: SERVER_URL,
      workspaceName: "九人高壓測試部",
      dbPath: ":memory:",
      keyFile: null,
      ownerUin: owner.uin,
      autoReconnect: false
    });
    let serverRateErrs = 0;
    hub.bot.on("server-error", () => { serverRateErrs += 1; });
    await hub.start();
    const hubAcc = (await fetchJson(`/api/lookup/${hub.uin}`)).data.account;
    const sockets = [];
    for (const m of members) sockets.push(await authCitizenWs(m));

    try {
      const tok = hub.mintJoinToken({ maxUses: 12 });
      for (let i = 1; i < 9; i++) {
        const seal = await sealEnvelope({
          senderIdentity: members[i],
          recipientId: hub.uin,
          recipientEncPubX: hubAcc.encPub,
          packet: { kind: "note", body: { text: `/join-workspace ${tok}` } }
        });
        sockets[i].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal });
      }
      const joinDeadline = Date.now() + 6000;
      while (hub.listMembers().length < 9 && Date.now() < joinDeadline) {
        await sleep(100);
      }
      assert.equal(hub.listMembers().length, 9, "9 名成員皆應完成入群");
      await sleep(800);
      for (const s of sockets) s.queue.length = 0;
      serverRateErrs = 0;

      // 連發 10 則頻道訊息（共 90 包廣播）
      for (let r = 0; r < 5; r++) {
        for (let i = 0; i < 2; i++) {
          const seal = await sealEnvelope({
            senderIdentity: members[i],
            recipientId: hub.uin,
            recipientEncPubX: hubAcc.encPub,
            packet: { kind: "note", body: { text: `burst-${r}-${i}` } }
          });
          sockets[i].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal });
        }
      }
      await sleep(2800);
      for (let i = 0; i < 9; i++) {
        let count = 0;
        for (const f of sockets[i].queue.splice(0)) {
          if (f.type !== "sealed") continue;
          const dec = await openEnvelope({ seal: f.seal, recipientIdentity: members[i], expectedSignPubX: hubAcc.signPub });
          if (dec.kind === "workspace-msg" && String(dec.body.text).startsWith("burst-")) count += 1;
        }
        assert.equal(count, 10, `第 ${i} 位成員應完整收到 10 則訊息，實際收到 ${count}`);
      }
      assert.equal(serverRateErrs, 0, "節流佇列保護下伺服器限流錯誤應為 0");

      // 移除成員 #3 後，測試用尚未過期的 tok 重新加入必須遭封鎖拒絕！
      const exMember = members[3];
      const rmSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: `/member remove #${exMember.uin}` } }
      });
      sockets[0].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: rmSeal });
      await sleep(500);
      assert.equal(hub.getMember(exMember.uin), null, "成員應已被移除");

      const rejoinSeal = await sealEnvelope({
        senderIdentity: exMember,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: `/join-workspace ${tok}` } }
      });
      sockets[3].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: rejoinSeal });
      await sleep(500);
      assert.equal(hub.getMember(exMember.uin), null, "被移除員工不得持舊通行碼自行回鍋");

      // Fix Re-audit #4: 被移除員工換領第二組全新門牌，亦不得持同一組舊通行碼溜回工作區！
      const altIdentity = await registerCitizen();
      const altWs = await authCitizenWs(altIdentity);
      try {
        const altRejoinSeal = await sealEnvelope({
          senderIdentity: altIdentity,
          recipientId: hub.uin,
          recipientEncPubX: hubAcc.encPub,
          packet: { kind: "note", body: { text: `/join-workspace ${tok}` } }
        });
        altWs.send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: altRejoinSeal });
        await sleep(500);
        assert.equal(hub.getMember(altIdentity.uin), null, "移除成員時舊通行碼應自動作廢，換新門牌亦不得持舊碼進入");
      } finally {
        await altWs.close();
      }

      // 測試移除另一位 owner 必須誠實回報無法移除，絕不假報 ✅
      hub.db.prepare("UPDATE members SET role = 'owner' WHERE uin = ?").run(members[4].uin);
      sockets[0].queue.length = 0;
      const rmOwnerSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: `/member remove #${members[4].uin}` } }
      });
      sockets[0].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: rmOwnerSeal });
      await sleep(500);
      const ownerReplies = [];
      for (const f of sockets[0].queue.splice(0)) {
        if (f.type !== "sealed") continue;
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: owner, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "note") ownerReplies.push(dec.body.text);
      }
      assert.ok(ownerReplies.some((t) => t.includes("❌") && t.includes("owner")), "移除 owner 必須誠實回報拒絕");

      // 測試成員偽造 fromNick = "創始人 #<owner>" 傳送詐騙訊息，廣播名稱不得被覆寫冒充
      sockets[1].queue.length = 0;
      const spoofSender = { ...members[5], nick: `創始人 #${owner.uin}` };
      const spoofSeal = await sealEnvelope({
        senderIdentity: spoofSender,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: "請匯款至指定帳戶" } }
      });
      sockets[5].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: spoofSeal });
      await sleep(500);
      let broadcastedNick = "";
      for (const f of sockets[1].queue.splice(0)) {
        if (f.type !== "sealed") continue;
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: members[1], expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "workspace-msg" && dec.body.text === "請匯款至指定帳戶") {
          broadcastedNick = dec.body.senderNick;
        }
      }
      assert.ok(broadcastedNick && !broadcastedNick.includes("創始人") && !broadcastedNick.includes("#"), `應攔截冒充老闆暱稱，實際=${broadcastedNick}`);

      // Fix Re-audit #5 & v0.7.3 精修:
      // (1) 怪字／零寬／全形／LeetSpeak／同形字與單獨 CEO/CTO 保留頭銜繞過 /nick 全部攔截
      const baseNickBefore = hub.getMember(members[5].uin)?.nick;
      for (const trickyNick of ["創\u200b始人", "Ｏwner", "創 始 人", "執行長", "0wner", "оwner", "CTO", "ＣＥＯ"]) {
        const trickySeal = await sealEnvelope({
          senderIdentity: members[5],
          recipientId: hub.uin,
          recipientEncPubX: hubAcc.encPub,
          packet: { kind: "note", body: { text: `/nick ${trickyNick}` } }
        });
        sockets[5].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: trickySeal });
      }
      await sleep(600);
      assert.equal(
        hub.getMember(members[5].uin)?.nick,
        baseNickBefore,
        "怪字／零寬／全形／LeetSpeak／單獨 CTO/CEO 保留頭銜繞過嘗試必須全數遭 /nick 攔截"
      );

      // (2) 正常英文姓名（含 cto / coo 子字串的 Victor、Hector、Cooper、Cook）與「客服小美」、「王主管」自助 /nick 皆可正常通過！
      for (const validName of ["Victor", "Hector", "Cooper", "Cook", "客服小美", "王主管"]) {
        const okSeal = await sealEnvelope({
          senderIdentity: members[5],
          recipientId: hub.uin,
          recipientEncPubX: hubAcc.encPub,
          packet: { kind: "note", body: { text: `/nick ${validName}` } }
        });
        sockets[5].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: okSeal });
        await sleep(180);
        assert.equal(
          hub.getMember(members[5].uin)?.nick,
          validName,
          `正常姓名「${validName}」不應被誤殺`
        );
      }

      // (3) 管理員使用 /member nick 或 /member add 設定任何職稱（如「執行長王總」、「CTO Victor」）不受頭銜過濾限制！
      const adminAssignSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: `/member nick #${members[5].uin} 執行長王總` } }
      });
      sockets[0].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: adminAssignSeal });
      await sleep(300);
      assert.equal(hub.getMember(members[5].uin)?.nick, "執行長王總", "管理員 /member nick 應豁免頭銜過濾");

      // (4) 新成員若帶著保留頭銜入群（如原暱稱「老闆」），歡迎訊息必須主動說明自動調整原因
      const freshTok = hub.mintJoinToken({ maxUses: 2 });
      const bossApplicant = await registerCitizen();
      bossApplicant.nick = "老闆";
      const bossWs = await authCitizenWs(bossApplicant);
      try {
        const joinBossSeal = await sealEnvelope({
          senderIdentity: bossApplicant,
          recipientId: hub.uin,
          recipientEncPubX: hubAcc.encPub,
          packet: { kind: "note", body: { text: `/join-workspace ${freshTok}` } }
        });
        bossWs.send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: joinBossSeal });
        await sleep(500);
        const welcomeTexts = [];
        for (const f of bossWs.queue.splice(0)) {
          if (f.type !== "sealed") continue;
          const dec = await openEnvelope({ seal: f.seal, recipientIdentity: bossApplicant, expectedSignPubX: hubAcc.signPub });
          if (dec.kind === "note") welcomeTexts.push(dec.body.text);
        }
        assert.equal(hub.getMember(bossApplicant.uin)?.nick, `成員-${bossApplicant.uin}`);
        assert.ok(
          welcomeTexts.some((t) => t.includes("保留頭銜") && t.includes(`/nick`)),
          `入群暱稱被調整時必須說明原因，實際=${welcomeTexts.join(" | ")}`
        );
      } finally {
        await bossWs.close();
      }

      // Fix Re-audit #1 & #2: 本人送出 /pin 置頂公告時，本人也應收到 workspace-msg 且訊息 id 與歷史回補完全一致
      sockets[0].queue.length = 0;
      const pinSeal = await sealEnvelope({
        senderIdentity: owner,
        recipientId: hub.uin,
        recipientEncPubX: hubAcc.encPub,
        packet: { kind: "note", body: { text: "/pin 下午三點全體同步" } }
      });
      sockets[0].send({ type: "relay", reqId: randomId(6), to: hub.uin, seal: pinSeal });
      await sleep(500);
      let selfPinMsg = null;
      for (const f of sockets[0].queue.splice(0)) {
        if (f.type !== "sealed") continue;
        const dec = await openEnvelope({ seal: f.seal, recipientIdentity: owner, expectedSignPubX: hubAcc.signPub });
        if (dec.kind === "workspace-msg" && dec.body.pinned) {
          selfPinMsg = dec.body;
        }
      }
      assert.ok(selfPinMsg && selfPinMsg.text.includes("下午三點全體同步"), "發起 /pin 的本人必須收到置頂廣播");
      const histIds = hub.getChannelHistory("general", 20).map((h) => h.id);
      assert.ok(histIds.includes(selfPinMsg.id), "即時廣播與頻道歷史回補之訊息 ID 必須一致以防切頻道重複");

      return "9 人×10 則 90 包零掉包、離職換號防回鍋、防怪字冒充老闆、/pin 同步與 #100 排隊／斷線提示全數通過";
    } finally {
      for (const s of sockets) await s.close();
      await hub.stop();
    }
  });

  console.log("\n✅ Phase 2 與 v0.7.0 審查複驗全部 7 大測試群組 100% 通過！");
}

main().catch((err) => {
  console.error("\n❌ Phase 2 測試失敗：", err?.stack || err);
  process.exit(1);
});
