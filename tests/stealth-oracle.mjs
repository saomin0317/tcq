#!/usr/bin/env node
/**
 * TCQ — 隱身和真離線，從寄件人看到的回應要一模一樣。
 * 每一步都對兩個人做同樣的事：hidden 隱身在線、away 沒開。重開伺服器並改資料庫，模擬跨整點與過了一天。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateIdentityBundle, sealEnvelope, signText, solvePow } from "../public/crypto.mjs";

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
  PORT ||= await pickFreePort();
  BASE_URL = `http://127.0.0.1:${PORT}`;
  WS_URL = `ws://127.0.0.1:${PORT}/ws`;
  const dir = await mkdtemp(path.join(os.tmpdir(), "tcq-stealth-"));
  const pass = (name) => console.log(`[PASS] ${name}`);
  let server = null;
  let n = 0;

  const editDb = async (statement) => {
    let edited = 0;
    for (const f of await readdir(dir, { recursive: true })) {
      if (!f.endsWith(".sqlite")) continue;
      const db = new DatabaseSync(path.join(dir, f));
      if (db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'mailbox_hourly_quota'`).get()) {
        db.exec(statement);
        edited++;
      }
      db.close();
    }
    assert.equal(edited, 1, "要改到測試用的資料庫");
  };
  const NEXT_HOUR = "UPDATE mailbox_hourly_quota SET hour_bucket = hour_bucket - 1;";
  const DAY_LATER = "UPDATE mailbox_slots SET created_at = created_at - 90000000; UPDATE sealed_mailbox SET created_at = created_at - 90000000;";

  try {
    server = await startWrangler(dir);
    const [hidden, away, ...s] = await Promise.all(Array.from({ length: 8 }, registerCitizen));
    const socks = new Map();
    const on = async (who, status = "online") => socks.set(who, await authWs(who, status));
    const off = async (who) => {
      await socks.get(who)?.close();
      socks.delete(who);
      await sleep(150);
    };
    const send = async (from, to, groupPass) => {
      const seal = await sealEnvelope({ senderIdentity: from, recipientId: to.uin, recipientEncPubX: to.encPub, packet: { kind: "note", body: { text: "x" } } });
      const reqId = `q${++n}`;
      socks.get(from).send({ type: "relay", reqId, to: to.uin, ephemeral: false, seal, ...(groupPass ? { groupPass } : {}) });
      return (await socks.get(from).waitFor((m) => m.type === "relay-ack" && m.reqId === reqId)).delivered;
    };
    /** 對兩個人各寄 times 則，回應要相同 */
    const both = async (from, times, expected, why) => {
      const got = { hidden: [], away: [] };
      for (let i = 0; i < times; i++) {
        got.hidden.push(await send(from, hidden));
        got.away.push(await send(from, away));
      }
      assert.deepEqual(got.hidden, got.away, `${why}：隱身和離線的回應不同`);
      assert.deepEqual([...new Set(got.hidden)], expected, why);
    };
    const later = async (sql) => {
      await stopWrangler(server);
      await editDb(sql);
      server = await startWrangler(dir);
      await Promise.all([...s.map((x) => on(x)), on(hidden, "invisible")]);
    };
    const passFrom = async (owner, sender) => {
      const exp = Date.now() + 3600000;
      return { exp, sig: await signText(`group-relay:${owner.uin}:${sender.uin}:${exp}`, owner.signPrivJwk) };
    };
    /** 群組訊息：同一批人對兩個人各寄 times 則 */
    const bothGroup = async (from, times, expected, why) => {
      const passes = [await passFrom(hidden, from), await passFrom(away, from)];
      const got = { hidden: [], away: [] };
      for (let i = 0; i < times; i++) {
        got.hidden.push(await send(from, hidden, passes[0]));
        got.away.push(await send(from, away, passes[1]));
        await sleep(66);
      }
      assert.deepEqual(got.hidden, got.away, `${why}：隱身和離線的回應不同`);
      assert.deepEqual([...new Set(got.hidden)], expected, why);
    };
    /** 收走信箱裡的信 */
    const collect = async (who) => {
      const sock = socks.get(who);
      await sleep(400);
      const ids = sock.queue.filter((m) => m.mailboxId).map((m) => m.mailboxId);
      sock.send({ type: "mailbox-ack", ids });
      await sleep(200);
      return ids.length;
    };

    await Promise.all([...s.map((x) => on(x)), on(hidden, "invisible")]);
    await both(s[0], 11, ["queued", "quota_exceeded"], "同一小時第 11 則");
    await Promise.all(s.slice(1, 5).map((x) => both(x, 10, ["queued"], "其他人各 10 則")));
    await both(s[5], 1, ["mailbox_full"], "信箱滿 50 則");
    await sleep(200);
    assert.equal(socks.get(hidden).queue.filter((m) => m.type === "sealed").length, 50, "隱身的人其實都即時收到");
    pass("ST-1. 同一小時內、信箱滿時，隱身與離線的回應相同");

    await later(NEXT_HOUR);
    await both(s[0], 1, ["quota_exceeded"], "跨整點再寄一則");
    await both(s[5], 1, ["mailbox_full"], "跨整點信箱仍滿");
    pass("ST-2. 跨整點再寄，分不出隱身與離線");

    await on(away, "invisible");
    assert.equal(await collect(away), 50);
    await both(s[0], 1, ["quota_exceeded"], "偷偷上線收信後");
    await off(away);
    await both(s[0], 1, ["quota_exceeded"], "收完信又離開後");
    pass("ST-3. 離線的人用隱身上線收信，寄件人也看不出來");

    socks.get(hidden).send({ type: "presence", status: "online", statusText: "" });
    await on(away);
    await sleep(200);
    socks.get(hidden).send({ type: "presence", status: "invisible", statusText: "" });
    await off(away);
    await both(s[0], 10, ["queued"], "公開上線過之後");
    await both(s[1], 10, ["queued"], "公開上線過之後");
    pass("ST-4. 對方公開上線過，額度就恢復");

    assert.equal(await send(hidden, s[1]), "live");
    await later(NEXT_HOUR);
    assert.equal(await send(s[1], hidden), "queued", "隱身的人回過我，就能繼續傳");
    await both(s[0], 1, ["quota_exceeded"], "沒被回過的人看不出來");
    pass("ST-5. 隱身的人回覆後，只有被回覆的人能繼續傳");

    await later(NEXT_HOUR + DAY_LATER);
    await both(s[0], 1, ["queued"], "過了 24 小時");
    pass("ST-6. 24 小時後兩邊一起恢復");

    await bothGroup(s[0], 101, ["queued", "quota_exceeded"], "群組第 101 則");
    await Promise.all(s.slice(1, 5).map((x) => bothGroup(x, 100, ["queued"], "其他群友各 100 則")));
    await bothGroup(s[5], 1, ["mailbox_full"], "群組信箱滿 500 則");
    await both(s[5], 1, ["queued"], "群組滿了，一對一還能寄");
    await later(NEXT_HOUR);
    await bothGroup(s[0], 1, ["quota_exceeded"], "群組跨整點");
    await bothGroup(s[5], 1, ["mailbox_full"], "群組跨整點仍滿");
    assert.equal(await send(hidden, s[0]), "live");
    assert.equal(await send(s[0], hidden, await passFrom(hidden, s[0])), "queued", "隱身的人在群裡說過話，那個人就能繼續傳");
    pass("ST-7. 群組額度也分不出隱身與離線，而且不佔一對一");
    for (const w of socks.values()) await w.close();
  } finally {
    await stopWrangler(server);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().then(() => process.exit(0), (err) => {
  console.error("隱身測試未通過：", err);
  process.exit(1);
});
