#!/usr/bin/env node
/** TCQ — 小群組：名單規則＋伺服器通行證與離線額度。 */
import assert from "node:assert/strict";
import { generateIdentityBundle, sealEnvelope, signText, solvePow } from "../public/crypto.mjs";
import { applyOwnerState, cleanGroup, cleanGroupName, currentMembers, mergeGroup, rosterFor, rosterRev } from "../public/groups.mjs";

const BASE = process.env.TCQ_URL;
const pass = (name) => console.log(`[PASS] ${name}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOUR = 3600 * 1000;

function rules() {
  const e = (st, iid, at) => ({ st, iid: iid.padEnd(12, "x"), at, nick: "" });
  const base = cleanGroup({
    id: "grp:201-abcdefghijkl", owner: "201", name: "測試", nameAt: 1, createdAt: 1,
    roster: { 201: e("joined", "own", 1), 202: e("joined", "two", 5), 203: e("joined", "three", 6) },
    me: { st: "joined", iid: "two".padEnd(12, "x"), at: 5 }
  });
  assert.ok(base);
  assert.equal(cleanGroup({ ...base, id: "../x" }), null);
  assert.equal(cleanGroup({ ...base, id: "grp:202-abcdefghijkl" }), null, "代號要跟群主對得上");
  assert.equal(cleanGroupName("a\u202Eb\n" + "長".repeat(40)).length, 24);

  // 兩台群主裝置各改各的，不管誰先合併結果都一樣，移除不會被舊資料加回來
  const d1 = cleanGroup({ ...base, roster: { ...base.roster, 203: e("gone", "three", 20) } });
  const d2 = cleanGroup({ ...base, roster: { ...base.roster, 204: e("joined", "four", 21) }, name: "新名", nameAt: 22 });
  for (const [a, b] of [[d1, d2], [d2, d1]]) {
    const m = mergeGroup(a, b);
    assert.deepEqual(currentMembers(m).sort(), ["201", "202", "204"]);
    assert.equal(m.name, "新名");
    assert.deepEqual(mergeGroup(m, base).roster, m.roster);
  }

  const kicked = cleanGroup({ ...base, roster: { ...base.roster, 202: e("gone", "two", 30) } });
  assert.equal(applyOwnerState(base, rosterFor(kicked, "202"), "202").group.me.st, "removed");
  assert.deepEqual(Object.keys(rosterFor(kicked, "202").roster).sort(), ["201", "202"], "已不在群裡的人看不到其他成員");
  // 群主的舊裝置改了名字、還以為 203 在群裡：名字要收，人不能加回來
  const stale = applyOwnerState(d1, { ...rosterFor(base, "202"), name: "舊裝置改名", nameAt: 90 }, "202").group;
  assert.equal(stale.name, "舊裝置改名");
  assert.deepEqual(currentMembers(stale).sort(), ["201", "202"]);
  // 比較新的名單沒列出某人，代表他在我加入前就離開了
  const { 203: _left, ...without } = base.roster;
  assert.deepEqual(currentMembers(applyOwnerState(base, { ...rosterFor(base, "202"), roster: without, nameAt: 91 }, "202").group).sort(), ["201", "202"]);
  // 用舊邀請編號的移除，不影響重新入群後的我
  const again = cleanGroup({ ...base, roster: { ...base.roster, 202: e("joined", "again", 40) }, me: { st: "joined", iid: "again".padEnd(12, "x"), at: 40 } });
  assert.equal(applyOwnerState(again, rosterFor(kicked, "202"), "202").group.me.st, "joined");
  // 新人看不到在他之前離開的人
  const late = cleanGroup({ ...d1, roster: { ...d1.roster, 205: e("joined", "five", 50) } });
  assert.ok(!("203" in rosterFor(late, "205").roster) && "203" in rosterFor(late, "202").roster);
  assert.equal(rosterRev(late), 50);
  const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [String(201 + i), e("joined", `m${i}`, 60 + i)]));
  assert.equal(applyOwnerState(base, { ...rosterFor(base, "202"), roster: many }, "202"), null, "超過 10 人的名單不收");
  pass("GS-1. 名單合併跟順序無關、移除不會復活、舊邀請無效、超過 10 人不收");
}

async function register() {
  const ch = await (await fetch(`${BASE}/api/reg-challenge`)).json();
  const { uin } = await (await fetch(`${BASE}/api/suggest-uin`)).json();
  const keys = await generateIdentityBundle();
  const powNonce = await solvePow(ch.challenge, ch.difficulty);
  const proofSig = await signText(`register:${uin}::${ch.challenge}:${keys.signPub}:${keys.encPub}`, keys.signPrivJwk);
  const body = JSON.stringify({ desiredUin: uin, inviteCode: "", powChallenge: ch.challenge, powNonce, signPub: keys.signPub, encPub: keys.encPub, proofSig });
  const res = await (await fetch(`${BASE}/api/register`, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
  assert.equal(res.ok, true, res.error);
  return { id: uin, uin, ...keys };
}

async function connect(acc, extra = {}) {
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
  ws.send(JSON.stringify({ type: "auth", mode: "citizen", id: acc.uin, sig: await signText(`ws-auth:citizen:${acc.uin}:${nonce}`, acc.signPrivJwk), status: "online", watch: [], ...extra }));
  await until((m) => m.type === "auth-ok", "auth-ok");
  let n = 0;
  return {
    inbox,
    close: async () => {
      ws.close();
      await sleep(250);
    },
    async send(to, text, groupPass) {
      const seal = await sealEnvelope({ senderIdentity: acc, recipientId: to.uin, recipientEncPubX: to.encPub, packet: { kind: "group-msg", body: { text } } });
      const reqId = `r${++n}`;
      ws.send(JSON.stringify({ type: "relay", reqId, to: to.uin, ephemeral: false, seal, ...(groupPass ? { groupPass } : {}) }));
      return (await until((m) => m.type === "relay-ack" && m.reqId === reqId, reqId)).delivered;
    }
  };
}

const makePass = async (owner, forUin, exp = Date.now() + HOUR) => ({ exp, sig: await signText(`group-relay:${owner.uin}:${forUin}:${exp}`, owner.signPrivJwk) });

/** 送到不是 queued 為止，回傳成功幾則；一秒 30 則以內 */
async function flood(sock, to, groupPass, max) {
  for (let i = 0; i < max; i++) {
    const r = await sock.send(to, `t${i}`, groupPass);
    if (r !== "queued") return { ok: i, last: r };
    await sleep(33);
  }
  return { ok: max, last: "queued" };
}

async function main() {
  rules();
  const [a, b, c, hidden, off, moved] = await Promise.all([register(), register(), register(), register(), register(), register()]);
  const [sa, sc] = await Promise.all([connect(a), connect(c)]);

  const stolen = await makePass(b, a.uin);
  const bad = {
    沒有通行證: null,
    別人的通行證: stolen,
    過期: await makePass(b, c.uin, Date.now() - 1000),
    期限太長: await makePass(b, c.uin, Date.now() + 40 * 24 * HOUR),
    自己亂簽: await makePass({ ...c, uin: b.uin }, c.uin)
  };
  let sent = 0;
  for (const [why, p] of Object.entries(bad)) {
    for (let i = 0; i < 2; i++, sent++) assert.equal(await sc.send(b, "x", p), "queued", why);
  }
  assert.equal(sent, 10);
  for (const [why, p] of Object.entries(bad)) assert.equal(await sc.send(b, "x", p), "quota_exceeded", `${why}不能多寄`);
  pass("GS-2. 沒有、偷來、過期、期限太長、自己亂簽的通行證都只有一般額度");

  const sh = await connect(hidden, { status: "invisible" });
  const [toOffline, toHidden] = await Promise.all([
    flood(sa, b, stolen, 120),
    connect(a).then(async (s2) => flood(s2, hidden, await makePass(hidden, a.uin), 120))
  ]);
  assert.deepEqual(toOffline, { ok: 100, last: "quota_exceeded" });
  assert.deepEqual(toHidden, toOffline, "隱身和真的離線，回應要一模一樣");
  assert.equal(sh.inbox.filter((m) => m.type === "sealed").length, 100, "隱身的人其實都收得到");
  pass("GS-3. 有通行證每小時 100 則；對方隱身與離線的回應完全相同");

  assert.equal(await sa.send(b, "一對一"), "queued", "群組用完額度，一對一還能寄");
  const sb = await connect(b);
  await sleep(500);
  assert.equal(sb.inbox.filter((m) => m.type === "sealed").length, 111);
  assert.equal(await sa.send(b, "在線", stolen), "live");
  pass("GS-4. 群組與一對一的離線額度分開；上線後 111 則全部補到");

  const big = await makePass(off, a.uin);
  for (let i = 0; i < 10; i++) assert.equal(await sa.send(off, "大".repeat(12000), big), "queued");
  assert.equal(await sa.send(off, "大".repeat(12000), big), "quota_exceeded", "大封包不適用通行證");
  pass("GS-5. 通行證只放寬短文字，不能拿來塞大檔案");

  // 換鑰匙：之前簽的通行證還能用
  const old = await makePass(moved, a.uin, Date.now() + 29 * 24 * HOUR);
  await sleep(30);
  const next = await generateIdentityBundle();
  const ts = Date.now();
  const text = `rotate-keys:${moved.uin}:${next.signPub}:${next.encPub}:${ts}`;
  const [oldSig, newSig] = [await signText(text, moved.signPrivJwk), await signText(text, next.signPrivJwk)];
  const res = await fetch(`${BASE}/api/rotate-keys`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ uin: moved.uin, newSignPub: next.signPub, newEncPub: next.encPub, ts, oldSig, newSig }) });
  assert.equal((await res.json()).ok, true);
  const to = { ...moved, ...next };
  assert.deepEqual(await flood(sa, to, old, 15), { ok: 15, last: "queued" });
  pass("GS-6. 換鑰匙後，之前發出的通行證仍有效");
  await Promise.all([sa, sb, sc, sh].map((s) => s.close()));
}

main().then(() => process.exit(0), (err) => {
  console.error("群組伺服器測試未通過：", err);
  process.exit(1);
});
