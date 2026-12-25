#!/usr/bin/env node
/** TCQ — 小群組的惡意與異常情況（受害者用真瀏覽器，其他人直接送封包；群組資料用備份檔擺好）。 */

/* global document, indexedDB */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { encryptRescueVault, generateIdentityBundle, openEnvelope, sealEnvelope, signText, solvePow } from "../public/crypto.mjs";

const BASE = process.env.TCQ_URL;
const PASS = "GroupTest2026";
const DAY = 24 * 3600 * 1000;
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pass = (name) => console.log(`[PASS] ${name}`);
const rid = (n = 12) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36]).join("");

async function register(nick, tries = 4) {
  const ch = await (await fetch(`${BASE}/api/reg-challenge`)).json();
  const { uin } = await (await fetch(`${BASE}/api/suggest-uin`)).json();
  const keys = await generateIdentityBundle();
  const powNonce = await solvePow(ch.challenge, ch.difficulty);
  const proofSig = await signText(`register:${uin}::${ch.challenge}:${keys.signPub}:${keys.encPub}`, keys.signPrivJwk);
  const body = JSON.stringify({ desiredUin: uin, inviteCode: "", powChallenge: ch.challenge, powNonce, signPub: keys.signPub, encPub: keys.encPub, proofSig });
  const res = await (await fetch(`${BASE}/api/register`, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
  if (!res.ok && tries > 1 && /已被領取/.test(res.error)) return register(nick, tries - 1); // 同時領號抽到同一號
  assert.equal(res.ok, true, res.error);
  return { id: uin, uin, nick, ...keys };
}

/** 不經過 app、直接送封包的人 */
async function connect(acc) {
  const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/ws`);
  const inbox = [];
  const until = async (check, label) => {
    for (let i = 0; i < 200; i++) {
      const hit = inbox.find(check);
      if (hit) return hit;
      await sleep(25);
    }
    throw new Error(`等不到 ${label}`);
  };
  ws.addEventListener("message", (e) => inbox.push(JSON.parse(e.data)));
  const { nonce } = await until((m) => m.type === "challenge", "challenge");
  ws.send(JSON.stringify({ type: "auth", mode: "citizen", id: acc.uin, sig: await signText(`ws-auth:citizen:${acc.uin}:${nonce}`, acc.signPrivJwk), status: "online", watch: [] }));
  await until((m) => m.type === "auth-ok", "auth-ok");
  let n = 0;
  return {
    async send(to, kind, body, { as = acc } = {}) {
      const seal = await sealEnvelope({ senderIdentity: as, recipientId: to.uin, recipientEncPubX: to.encPub, packet: { kind, body } });
      const reqId = `r${++n}`;
      ws.send(JSON.stringify({ type: "relay", reqId, to: to.uin, ephemeral: false, seal }));
      return (await until((m) => m.type === "relay-ack" && m.reqId === reqId, reqId)).delivered;
    },
    async opened(kind) {
      const out = [];
      for (const m of inbox.filter((x) => x.type === "sealed")) {
        const p = await openEnvelope({ seal: m.seal, recipientIdentity: acc, resolveExpectedSignPub: async (c) => c.fromSignPub }).catch(() => null);
        if (p?.kind === kind) out.push(p);
      }
      return out;
    }
  };
}

const entry = (st, at, iid = rid()) => ({ st, iid, at, nick: "" });
const newGid = (owner) => `grp:${owner.uin}-${rid()}`;
/** 某人手上的一份群組資料 */
function groupFor(self, owner, roster, extra = {}) {
  const mine = roster[self.uin];
  return { id: newGid(owner), owner: owner.uin, name: "測試群", nameAt: 1, createdAt: 1, roster, me: { st: "joined", iid: mine.iid, at: mine.at }, syncAt: Date.now(), ...extra };
}
const stateOf = (g, roster, extra = {}) => ({ gid: g.id, name: g.name, nameAt: g.nameAt, createdAt: 1, closedAt: 0, roster, passes: {}, ...extra });
const byId = (list) => Object.fromEntries(list.map((g) => [g.id, g]));

async function vaultFor(acc, { friends = [], groups = [], peers = [] } = {}) {
  const pub = ({ uin, nick, signPub, encPub }) => ({ uin, nick, signPub, encPub });
  const { signPub, encPub, signPrivJwk, encPrivJwk } = acc;
  return Buffer.from(JSON.stringify(await encryptRescueVault({
    version: 2, identity: { id: acc.uin, isGuest: false, signPub, encPub, signPrivJwk, encPrivJwk }, profile: { nick: acc.nick },
    contacts: Object.fromEntries(friends.map((f) => [f.uin, { ...pub(f), isBot: false, isGuest: false, tier: "close", addedAt: 1 }])),
    groups: byId(groups), groupPeers: Object.fromEntries(peers.map((p) => [p.uin, pub(p)]))
  }, PASS)));
}

const online = (page) => page.waitForFunction(() => document.getElementById("ws-label")?.textContent.trim() === "已連線");
async function login(page, acc, buffer) {
  await page.goto(`${BASE}/#login`);
  await page.locator("#restore-file").setInputFiles({ name: "a.tcqkey", mimeType: "application/json", buffer });
  await page.locator("#restore-passphrase").fill(PASS);
  await page.locator("#btn-submit-restore").click();
  await page.waitForFunction((u) => document.getElementById("self-uin-badge")?.textContent.trim() === `#${u}`, acc.uin);
  await online(page);
}
const comeBack = async (page) => {
  await page.goto(BASE);
  await online(page);
};

/** 讀這個瀏覽器存的資料；給 issuedExp 就順便把已發通行證的到期日改掉 */
const saved = (page, issuedExp = 0) =>
  page.evaluate((exp) => new Promise((resolve, reject) => {
    const rq = indexedDB.open("tcq-local-vault");
    rq.onerror = () => reject(rq.error);
    rq.onsuccess = () => {
      const tx = rq.result.transaction("kv", "readwrite");
      const store = tx.objectStore("kv");
      const g = store.get("citizen_state_v1");
      g.onsuccess = () => {
        const s = g.result;
        if (!exp) return;
        for (const x of Object.values(s.groups)) for (const v of Object.values(x.issued)) v.exp = exp;
        store.put(s, "citizen_state_v1");
      };
      tx.oncomplete = () => {
        rq.result.close();
        const { groups, chats, contacts, groupPeers } = g.result;
        resolve({ groups, chats, contacts, groupPeers });
      };
    };
  }), issuedExp);
async function untilSaved(page, check, label) {
  let last;
  for (let i = 0; i < 60; i++) {
    last = await saved(page);
    if (check(last)) return last;
    await sleep(150);
  }
  throw new Error(`${label}：${JSON.stringify(last.groups).slice(0, 900)}`);
}
const texts = (s, id) => (s.chats[id] || []).filter((m) => m.kind === "note").map((m) => m.text);
const say = async (page, text) => {
  await page.locator("#composer-input").fill(text);
  await page.locator("#btn-send-note").click();
  await page.locator(".msg-row.out", { hasText: text }).waitFor();
};

async function pinnedKeys(device) {
  const [v, o, x, fake] = await Promise.all([register("V"), register("群主"), register("群友"), generateIdentityBundle()]);
  const T = Date.now() - 60000;
  const g = groupFor(v, o, { [o.uin]: entry("joined", T), [v.uin]: entry("joined", T + 1), [x.uin]: entry("joined", T + 2) });
  const page = await device("公鑰");
  const lie = { uin: x.uin, signPub: fake.signPub, encPub: fake.encPub, isBot: false, publicProfile: null, rotationChain: [], status: "offline", statusText: "" };
  await login(page, v, await vaultFor(v, { friends: [o], groups: [g], peers: [x] }));
  await page.route(`**/api/lookup/${x.uin}`, (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, account: lie }) }));
  await page.route("**/api/lookup-batch", (r) => r.fulfill({ contentType: "application/json", body: JSON.stringify({ ok: true, accounts: { [x.uin]: lie } }) }));
  const sx = await connect(x);
  const asX = { ...x, ...fake };
  await sx.send(v, "note", { text: "假一對一" }, { as: asX });
  await sleep(500);
  await sx.send(v, "group-msg", { gid: g.id, rev: T + 2, text: "假群訊息", sentAt: Date.now() }, { as: asX });
  await sleep(500);
  let s = await saved(page);
  assert.equal(s.contacts[x.uin], undefined, "假的一對一不能讓群友帶著假公鑰進通訊錄");
  assert.deepEqual(texts(s, g.id), [], "假群訊息不能出現");

  // 目錄還在說謊時，本人傳的一對一收得到，存的是真公鑰；自己手動加好友也一樣
  await sx.send(v, "note", { text: "本人一對一" });
  s = await untilSaved(page, (st) => texts(st, x.uin).includes("本人一對一"), "本人的一對一要收得到");
  for (const k of ["signPub", "encPub"]) assert.equal(s.contacts[x.uin][k], x[k]);
  await page.locator("#add-uin-input").fill(x.uin);
  await page.locator("#add-uin-input").press("Enter");
  await untilSaved(page, (st) => st.contacts[x.uin]?.addedByMe, "手動加好友");
  s = await saved(page);
  for (const k of ["signPub", "encPub"]) assert.equal(s.contacts[x.uin][k], x[k], "手動加好友也不能換成假公鑰");
  await page.locator(".group-row").click();
  await say(page, "群組機密");
  await sleep(500);
  assert.ok((await sx.opened("group-msg")).some((p) => p.body.text === "群組機密"), "本人要解得開");
  pass("GA-1. 伺服器說謊也換不掉記住的群友公鑰（假一對一、假群訊息、手動加好友都試過）");
}

async function stealthRenew(device) {
  const [v, o, x, o2] = await Promise.all([register("V"), register("群主"), register("群友"), register("別群群主")]);
  const T = Date.now() - 60000;
  const g = groupFor(v, o, { [o.uin]: entry("joined", T), [v.uin]: entry("joined", T + 1), [x.uin]: entry("joined", T + 2) }, { name: "會發言的群" });
  const g2 = groupFor(v, o2, { [o2.uin]: entry("joined", T), [v.uin]: entry("joined", T + 1) }, { name: "沒發言的群" });
  const page = await device("隱身");
  await login(page, v, await vaultFor(v, { friends: [o, o2], groups: [g, g2], peers: [x] }));
  await untilSaved(page, (s) => Object.values(s.groups).every((q) => Object.keys(q.issued).length), "第一次簽發");
  await page.locator("#self-status-select").selectOption("invisible");
  await sleep(600);
  await page.goto(`${BASE}/robots.txt`);
  await saved(page, Date.now() + DAY);
  const [so, sx, so2] = await Promise.all([connect(o), connect(x), connect(o2)]);
  await sleep(300);
  const base = await Promise.all([so, sx, so2].map(async (c) => (await c.opened("group-pass")).length));
  await comeBack(page);
  await sleep(2600);
  const count = () => Promise.all([so, sx, so2].map(async (c, i) => (await c.opened("group-pass")).length - base[i]));
  assert.deepEqual(await count(), [0, 0, 0], "隱身時不能自己送封包");
  await page.locator(".group-row", { hasText: "會發言的群" }).click();
  await say(page, "隱身的人說話");
  await sleep(1200);
  assert.deepEqual(await count(), [1, 1, 0], "發言後替那個群組續簽，別的群組不受影響");
  const fresh = (await sx.opened("group-pass")).at(-1).body.passes[x.uin];
  assert.ok(fresh.exp > Date.now() + 25 * DAY);
  pass("GA-2. 一直隱身的人發言時會續簽通行證；沒發言的群組看不出他在線");
}

async function staleOwnerDevice(device) {
  const [o, m, x] = await Promise.all([register("群主"), register("成員"), register("被移除")]);
  const T = Date.now() - 60000;
  const roster = { [o.uin]: entry("joined", T), [m.uin]: entry("joined", T + 1), [x.uin]: entry("joined", T + 2) };
  const old = groupFor(o, o, roster, { name: "舊裝置改的名字", nameAt: T + 20 });
  const now = { ...old, name: "測試群", nameAt: 1, roster: { ...roster, [x.uin]: { ...roster[x.uin], st: "gone", at: T + 10 } } };
  const [fresh, stale] = await Promise.all([device("新裝置"), device("舊裝置")]);
  const vault = (g) => vaultFor(o, { friends: [m, x], groups: [g] });
  await login(fresh, o, await vault(now));
  await sleep(1800);
  await fresh.goto("about:blank");
  await login(stale, o, await vault(old));
  const [sm, sx] = await Promise.all([connect(m), connect(x)]);
  await sleep(1800);
  assert.equal((await saved(stale)).groups[old.id].roster[x.uin].st, "joined", "前提：這台還不知道有人被移除");
  await comeBack(fresh);
  for (const p of [stale, fresh]) {
    await untilSaved(p, (s) => s.groups[old.id].roster[x.uin].st === "gone" && s.groups[old.id].name === "舊裝置改的名字", "兩台要互相補齊");
  }
  await sleep(1200);
  const last = (await sm.opened("group-state")).at(-1).body;
  assert.equal(last.roster[x.uin].st, "gone");
  assert.equal(last.name, "舊裝置改的名字", "成員也要拿到合併後的名單");
  await stale.locator(".group-row").click();
  await say(stale, "移除後才說的");
  await sleep(500);
  assert.equal((await sm.opened("group-msg")).length, 1);
  assert.equal((await sx.opened("group-msg")).length, 0, "被移除的人不能再收到");
  pass("GA-3. 群主久未上線的裝置，等另一台上線就會補上移除紀錄，並把合併後的名單發給成員");
}

async function invites(device) {
  const [v, s, o] = await Promise.all([register("V"), register("陌生人"), register("朋友")]);
  const page = await device("邀請");
  await login(page, v, await vaultFor(v, { friends: [o] }));
  const [ss, so] = await Promise.all([connect(s), connect(o)]);
  const T = Date.now();
  const invite = (owner, gid, extra = {}) => stateOf({ id: gid, name: `${owner.nick}的群`, nameAt: T }, { [owner.uin]: entry("joined", T), [v.uin]: entry("invited", T + 1) }, extra);

  // 拿朋友的群組代號搶先邀請
  const real = newGid(o);
  await ss.send(v, "note", { text: "你好" });
  await untilSaved(page, (st) => st.contacts[s.uin], "陌生人進臨時名單");
  await ss.send(v, "group-invite", invite(s, real));
  await sleep(500);
  assert.deepEqual(Object.keys((await saved(page)).groups), [], "不是自己的代號不收");
  // 邀請裡夾帶偽造的內部資料也不收
  await so.send(v, "group-invite", invite(o, real, { held: [{ from: s.uin, id: "fake", ts: Date.now(), rev: 1, text: "偽造別人說的話" }], leftIids: { [rid()]: 1 } }));
  const got = await untilSaved(page, (st) => st.groups[real], "朋友的邀請");
  assert.deepEqual([got.groups[real].held, got.groups[real].leftIids], [[], {}]);
  await page.locator(".group-row", { hasText: "朋友的群" }).waitFor();
  pass("GA-4. 群組代號綁群主號碼，別人搶不走；邀請不能夾帶偽造資料");

  const mine = newGid(s);
  await ss.send(v, "group-invite", invite(s, mine));
  await ss.send(v, "group-invite", invite(s, newGid(s)));
  await sleep(700);
  assert.equal(await page.locator(".group-row").count(), 1, "陌生人的邀請不顯示");
  assert.equal(await page.getByText("陌生人的群").count(), 0, "也不能跳通知");
  assert.deepEqual(Object.keys((await saved(page)).groups).sort(), [real, mine].sort(), "同一個陌生人最多留一個");
  await page.locator(".contact-row", { hasText: `#${s.uin}` }).click();
  await say(page, "你是哪位");
  await page.locator(".group-row", { hasText: "陌生人的群" }).waitFor();
  pass("GA-5. 陌生人傳過訊息也不能直接跳邀請；我回過他之後才看得到");
}

async function earlyMessage(device) {
  const [v, o, n] = await Promise.all([register("V"), register("群主"), register("新人")]);
  const T = Date.now() - 60000;
  const roster = { [o.uin]: entry("joined", T), [v.uin]: entry("joined", T + 1) };
  const g = groupFor(v, o, roster);
  const page = await device("先到的訊息");
  await login(page, v, await vaultFor(v, { friends: [o], groups: [g] }));
  const [so, sn] = await Promise.all([connect(o), connect(n)]);
  await sn.send(v, "group-msg", { gid: g.id, rev: T + 10, text: "新人第一句", sentAt: Date.now() });
  await untilSaved(page, (s) => s.groups[g.id].held.length === 1, "先存起來");
  for (let i = 0; i < 25; i++) await sn.send(v, "group-msg", { gid: g.id, rev: T + 999, text: `灌爆${i}`, sentAt: Date.now() });
  await comeBack(page);
  assert.deepEqual(texts(await saved(page), g.id), [], "名單沒到之前不顯示");
  assert.equal((await saved(page)).groups[g.id].held.length, 20, "一個人最多佔 20 格");
  const withNew = { ...roster, [n.uin]: entry("joined", T + 10) };
  await so.send(v, "group-state", stateOf(g, withNew));
  await untilSaved(page, (s) => texts(s, g.id).includes("新人第一句") && !s.groups[g.id].held.length, "名單到了要補出來");
  await so.send(v, "group-state", stateOf(g, withNew));
  await comeBack(page);
  await sleep(500);
  assert.equal(texts(await saved(page), g.id).filter((t) => t === "新人第一句").length, 1, "只能出現一次");
  pass("GA-6. 名單還沒到的訊息先存著，重新整理也不會不見、不會重複，一個人也塞不滿");

  // 群主某台舊裝置拿著舊的邀請編號，不能把重新入群的我打回受邀
  await so.send(v, "group-state", stateOf(g, { ...withNew, [v.uin]: entry("joined", T - 5) }));
  await sleep(500);
  assert.equal((await saved(page)).groups[g.id].me.st, "joined");
  pass("GA-7. 舊名單不能把已入群的人打回受邀");
}

async function fullGroup(device) {
  const o = await register("群主");
  const others = [];
  for (let i = 0; i < 10; i++) others.push(await register(`友${i}`));
  const page = await device("滿員");
  await login(page, o, await vaultFor(o, { friends: others }));
  const socks = await Promise.all(others.map(connect));
  await page.locator(".group-create-btn").click();
  await page.locator("#group-name-input").fill("滿員群");
  const boxes = page.locator(".group-pick input");
  for (let i = 0; i < 10; i++) await boxes.nth(i).check();
  const submit = page.locator('[data-role="group-create"] button[type="submit"]');
  await submit.click();
  await page.getByText("群組最多 10 個人").waitFor();
  await page.locator(".group-pick", { hasText: `#${others[9].uin}` }).locator("input").uncheck();
  await submit.click();
  const nine = others.slice(0, 9);
  await Promise.all(nine.map(async (m, i) => {
    let invite;
    for (let t = 0; t < 80 && !invite; t++) {
      invite = (await socks[i].opened("group-invite"))[0];
      if (!invite) await sleep(100);
    }
    await socks[i].send(o, "group-accept", { gid: invite.body.gid, iid: invite.body.roster[m.uin].iid, passes: {} });
  }));
  await page.locator("#chat-peer-status-text", { hasText: "10 人" }).waitFor();
  for (const t of ["第一句", "第二句", "第三句"]) await say(page, t);
  await page.waitForFunction(() => [...document.querySelectorAll(".msg-row.out .msg-meta")].filter((el) => /已加密送出/.test(el.textContent)).length === 3);
  for (const sock of socks.slice(0, 9)) assert.deepEqual((await sock.opened("group-msg")).map((p) => p.body.text).sort(), ["第一句", "第三句", "第二句"].sort());
  assert.equal((await socks[9].opened("group-msg")).length, 0);
  pass("GA-8. 10 人滿員：第 11 個人邀不進來，連傳三則 9 個人都收到");
}

async function main() {
  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  const device = async (label) => {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    return page;
  };
  try {
    const failed = (await Promise.allSettled([pinnedKeys, stealthRenew, staleOwnerDevice, invites, earlyMessage, fullGroup].map((run) => run(device)))).filter((r) => r.status === "rejected");
    for (const f of failed) console.error("群組攻擊測試未通過：", f.reason);
    assert.equal(failed.length, 0, `${failed.length} 組未通過`);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

main().then(() => process.exit(0), (err) => {
  console.error("群組攻擊測試未通過：", err.message);
  process.exit(1);
});
