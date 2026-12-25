#!/usr/bin/env node
/** TCQ — 小群組（真瀏覽器：群主兩台電腦、兩位成員，其中一位用手機）。設 TCQ_SHOT_DIR 會另存截圖。 */

/* global document, indexedDB, innerHeight, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { decryptRescueVault, encryptRescueVault, generateIdentityBundle, signText, solvePow } from "../public/crypto.mjs";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const PASS = "GroupTest2026";
const NAME = "週五羽球";
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pass = (name) => console.log(`[PASS] ${name}`);

async function register(nick) {
  const ch = await (await fetch(`${BASE}/api/reg-challenge`)).json();
  const { uin } = await (await fetch(`${BASE}/api/suggest-uin`)).json();
  const keys = await generateIdentityBundle();
  const powNonce = await solvePow(ch.challenge, ch.difficulty);
  const proofSig = await signText(`register:${uin}::${ch.challenge}:${keys.signPub}:${keys.encPub}`, keys.signPrivJwk);
  const body = JSON.stringify({ desiredUin: uin, inviteCode: "", powChallenge: ch.challenge, powNonce, signPub: keys.signPub, encPub: keys.encPub, proofSig });
  const res = await (await fetch(`${BASE}/api/register`, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
  assert.equal(res.ok, true, res.error);
  return { uin, nick, keys };
}

const contact = (acc) => ({ uin: acc.uin, nick: acc.nick, signPub: acc.keys.signPub, encPub: acc.keys.encPub, isBot: false, isGuest: false, tier: "close", addedAt: 1 });

async function vaultFor(acc, friends) {
  const vault = await encryptRescueVault({
    version: 2, identity: { id: acc.uin, isGuest: false, ...acc.keys }, profile: { nick: acc.nick },
    contacts: Object.fromEntries(friends.map((f) => [f.uin, contact(f)]))
  }, PASS);
  return Buffer.from(JSON.stringify(vault));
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
const leaveSite = (page) => page.goto("about:blank");

async function openGroup(page) {
  const back = page.locator("#btn-mobile-back");
  if (await back.isVisible().catch(() => false)) await back.click();
  await page.locator(".group-row", { hasText: NAME }).click();
}

const say = async (page, text) => {
  await page.locator("#composer-input").fill(text);
  await page.locator("#btn-send-note").click();
  await page.locator(".msg-row.out", { hasText: text }).waitFor();
};
const sees = (page, text) => page.locator("#chat-timeline").getByText(text, { exact: true }).first().waitFor();
const status = (page, text) => page.locator("#chat-peer-status-text", { hasText: text }).waitFor();

const saved = (page) =>
  page.evaluate(() => new Promise((resolve, reject) => {
    const rq = indexedDB.open("tcq-local-vault");
    rq.onerror = () => reject(rq.error);
    rq.onsuccess = () => {
      const g = rq.result.transaction("kv").objectStore("kv").get("citizen_state_v1");
      g.onsuccess = () => {
        rq.result.close();
        const { groups, chats, contacts } = g.result;
        resolve({ groups, chats, contacts: Object.keys(contacts) });
      };
    };
  }));

async function untilSaved(page, check, label) {
  let last;
  for (let i = 0; i < 60; i++) {
    last = await saved(page);
    if (check(last)) return last;
    await sleep(200);
  }
  throw new Error(`${label}：${JSON.stringify(last.groups).slice(0, 900)}`);
}
const groupIn = (s) => Object.values(s.groups)[0];
const textsIn = (s) => (s.chats[groupIn(s)?.id] || []).filter((m) => m.kind === "note").map((m) => m.text);

async function shot(page, name) {
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} 橫向溢出`);
  if (SHOTS) await sleep(450);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

const twice = async (btn) => {
  await btn.click();
  await btn.click();
};

async function main() {
  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  const device = async (label, opts = {}) => {
    const page = await (await browser.newContext(opts)).newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    return page;
  };

  try {
    const [boss, amy, ben] = await Promise.all([register("阿哲"), register("小芸"), register("老K")]);
    const [pc, pc2, a, b] = await Promise.all([
      device("群主"), device("群主第二台"), device("小芸手機", { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true }), device("老K")
    ]);
    const bossVault = await vaultFor(boss, [amy, ben]);
    await Promise.all([login(pc, boss, bossVault), login(a, amy, await vaultFor(amy, [boss])), login(b, ben, await vaultFor(ben, [boss]))]);
    await login(pc2, boss, bossVault);

    // 建群、邀請、接受
    await pc.locator(".group-create-btn").click();
    await pc.locator("#group-name-input").fill(NAME);
    for (const u of [amy, ben]) await pc.locator(".group-pick", { hasText: `#${u.uin}` }).locator("input").check();
    await shot(pc, "g1-create");
    await pc.locator('[data-role="group-create"] button[type="submit"]').click();
    await openGroup(a);
    await a.locator(".group-invite-card").waitFor();
    assert.equal(await a.locator("#composer-input").isVisible(), false, "還沒加入不能打字");
    await shot(a, "g2-invite");
    await openGroup(b);
    await Promise.all([a, b].map((p) => p.locator(".group-invite-card .btn-primary").click()));
    await Promise.all([pc, a, b].map((p) => status(p, "3 人")));
    await untilSaved(a, (s) => Object.keys(groupIn(s).passes).length === 2, "要拿到另外兩人的通行證");
    await untilSaved(b, (s) => Object.keys(groupIn(s).passes).length === 2, "要拿到另外兩人的通行證");
    pass("G-1. 建群、邀請、接受；加入前不能打字");

    await say(pc, "週五七點老地方");
    await say(a, "我會晚十分鐘");
    await say(b, "收到");
    for (const p of [pc, a, b]) for (const t of ["週五七點老地方", "我會晚十分鐘", "收到"]) await sees(p, t);
    await b.locator(".msg-row.in", { hasText: "我會晚十分鐘" }).getByText(`小芸 #${amy.uin}`).waitFor();
    assert.deepEqual((await saved(b)).contacts, [boss.uin], "群友不能自動變成好友");
    assert.deepEqual((await saved(a)).contacts, [boss.uin]);
    await shot(a, "g3-chat-phone");
    await shot(pc, "g3-chat-pc");
    pass("G-2. 三個人互相收得到，看得出誰說的；群友不會自動進通訊錄");

    await openGroup(pc2);
    for (const t of ["週五七點老地方", "收到"]) await sees(pc2, t);
    assert.equal(await pc2.locator(".msg-row.out", { hasText: "週五七點老地方" }).count(), 1, "另一台說的算自己說的");
    await say(pc2, "從第二台說");
    await Promise.all([pc, a, b].map((p) => sees(p, "從第二台說")));
    pass("G-3. 同一個號碼的兩台裝置，群組與對話一致，都能發言");

    // 離線：超過一對一的 10 則上限也要全到
    await Promise.all([leaveSite(b), leaveSite(pc2)]);
    const many = Array.from({ length: 18 }, (_, i) => `離線第${i + 1}則`);
    for (const t of many) await say(a, t);
    await a.waitForFunction(() => ![...document.querySelectorAll(".msg-row.out .msg-meta")].some((el) => /傳送中|沒收到/.test(el.textContent)));
    await comeBack(b);
    const got = await untilSaved(b, (s) => textsIn(s).filter((t) => t.startsWith("離線")).length === many.length, "離線訊息要全到");
    assert.deepEqual(textsIn(got).filter((t) => t.startsWith("離線")), many, "順序要對");
    await b.locator(".group-row .unread-pill", { hasText: "18" }).waitFor();
    await openGroup(b);
    for (const p of [a, b, pc]) {
      const seen = await p.evaluate(() => {
        const input = document.getElementById("composer-input").getBoundingClientRect();
        const t = document.getElementById("chat-timeline");
        return { inputInView: input.bottom <= innerHeight, scrolls: t.scrollHeight > t.clientHeight, header: document.getElementById("chat-header").getBoundingClientRect().top >= 0 };
      });
      assert.deepEqual(seen, { inputInView: true, scrolls: true, header: true }, "訊息很多時，標題和輸入框要留在畫面上");
    }
    await comeBack(pc2);
    await untilSaved(pc2, (s) => textsIn(s).filter((t) => t.startsWith("離線")).length === many.length, "第二台要補齊");
    pass("G-4. 成員離線時連傳 18 則，回來一則不少、順序正確；群主沒開的那台也補齊");

    // 有人沒收到：按一下只補那個人；斷線後重送，已經收到的人不會看到兩次
    let mode = "";
    await leaveSite(pc);
    await pc.routeWebSocket(/\/ws$/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((raw) => {
        const m = JSON.parse(raw);
        const toBen = m.type === "relay" && m.to === ben.uin;
        if (toBen && mode === "full") return ws.send(JSON.stringify({ type: "relay-ack", reqId: m.reqId, to: m.to, delivered: "mailbox_full" }));
        server.send(raw);
        if (toBen && mode === "cut") {
          setTimeout(() => {
            mode = "";
            ws.close();
          }, 30);
        }
      });
      server.onMessage((raw) => {
        if (mode === "cut" && JSON.parse(raw).type === "relay-ack") return;
        ws.send(raw);
      });
    });
    await comeBack(pc);
    await openGroup(pc);
    await openGroup(b);
    const resend = pc.locator(".group-resend");
    const delivered = (t) => pc.locator(".msg-row.out", { hasText: t }).getByText("已加密送出").waitFor();
    mode = "full";
    await say(pc, "老K信箱滿了");
    await resend.filter({ hasText: "1 人沒收到" }).waitFor();
    assert.equal(await resend.getAttribute("title"), `老K #${ben.uin}`);
    await shot(pc, "g3b-resend");
    mode = "";
    await resend.click();
    await sees(b, "老K信箱滿了");
    await delivered("老K信箱滿了");
    mode = "cut";
    await say(pc, "送到一半斷線");
    await resend.waitFor();
    await sees(b, "送到一半斷線");
    await online(pc);
    await resend.click();
    await delivered("送到一半斷線");
    await sleep(500);
    for (const p of [a, b]) {
      const texts = textsIn(await saved(p));
      for (const t of ["老K信箱滿了", "送到一半斷線"]) assert.equal(texts.filter((x) => x === t).length, 1, `${t} 只能出現一次`);
    }
    pass("G-4b. 沒收到的人可以按一下重送；斷線重送也不會重複");

    // 換鑰：備份時私鑰已鎖定，會自動換一把新的
    await a.locator("#btn-mobile-back").click();
    await a.locator("#btn-roster-vault").click();
    const form = a.locator("#drawer-body form").first();
    for (const input of await form.locator('input[type="password"]').all()) await input.fill(PASS);
    for (const box of await form.locator('input[type="checkbox"]:checked').all()) if (!/file|檔/i.test(`${await box.getAttribute("name")}${await box.getAttribute("data-role")}`)) await box.uncheck().catch(() => {});
    const [file] = await Promise.all([a.waitForEvent("download"), form.locator('button[type="submit"]').click()]);
    const backup = JSON.parse(await readFile(await file.path(), "utf8"));
    const opened = await decryptRescueVault(backup, PASS);
    assert.notEqual(opened.identity.signPub, amy.keys.signPub, "這一步要真的換過鑰匙");
    assert.equal(groupIn(opened).name, NAME, "備份要帶群組");
    await comeBack(a);
    await sleep(2500);
    await openGroup(a);
    await openGroup(b);
    await say(b, "換鑰後老K說");
    await sees(a, "換鑰後老K說");
    await say(a, "換鑰後小芸說");
    await Promise.all([pc, b].map((p) => sees(p, "換鑰後小芸說")));
    pass("G-5. 成員換鑰後，不是好友的群友之間仍然互通；備份檔帶得走群組");

    const amyNew = { ...amy, keys: { ...amy.keys } };
    const a2 = await device("小芸還原");
    await login(a2, amyNew, Buffer.from(JSON.stringify(backup)));
    await openGroup(a2);
    await sees(a2, "離線第18則");
    await sees(a2, "換鑰後老K說");
    await say(a2, "用備份還原後說話");
    await Promise.all([pc, b, a].map((p) => sees(p, "用備份還原後說話")));
    await a2.context().close();
    pass("G-6. 用備份檔在新裝置還原，群組還在，也能發言");

    // 移除成員
    await pc.locator("#btn-group-info").click();
    await shot(pc, "g4-members");
    await twice(pc.locator(".group-member-row", { hasText: `#${ben.uin}` }).locator("button"));
    await status(b, "你已不在群組裡");
    assert.equal(await b.locator("#composer-input").isVisible(), false);
    await status(a, "2 人");
    await pc.locator("#btn-drawer-close").first().click();
    await say(pc, "老K看不到這句");
    await sees(a, "老K看不到這句");
    await sleep(800);
    assert.ok(!textsIn(await saved(b)).includes("老K看不到這句"));
    pass("G-7. 移除後，那個人收不到新訊息，也不能再發言");

    // 重新邀請；群主兩台都不在線時接受，回來才入群；群主隱身時不動作
    await pc.locator("#btn-group-info").click();
    await pc.locator(".group-pick", { hasText: `#${ben.uin}` }).locator("input").check();
    await pc.getByRole("button", { name: "送出邀請" }).click();
    await b.locator(".group-invite-card").waitFor();
    await pc.locator("#btn-drawer-close").first().click();
    await leaveSite(pc2);
    await pc.locator("#self-status-select").selectOption("invisible");
    await sleep(500);
    await b.locator(".group-invite-card .btn-primary").click();
    await status(b, "等群主上線後加入");
    await sleep(2500);
    await status(b, "等群主上線後加入");
    await pc.locator("#self-status-select").selectOption("online");
    await status(b, "3 人");
    await status(a, "3 人");
    await say(b, "我回來了");
    await Promise.all([pc, a].map((p) => sees(p, "我回來了")));
    assert.ok(!textsIn(await saved(b)).includes("老K看不到這句"), "看不到離開期間的對話");
    pass("G-8. 群主隱身時不會自動回應；取消隱身後才完成入群");

    // 群主不在線時退出，其他人馬上知道
    await leaveSite(pc);
    await a.locator("#btn-group-info").click();
    await shot(a, "g5-members-phone");
    await twice(a.locator('[data-role="group-end"]'));
    await status(a, "已退出");
    await status(b, "2 人");
    await comeBack(pc);
    await openGroup(pc);
    await status(pc, "2 人");
    await a.locator("#btn-group-info").click();
    await twice(a.locator('[data-role="group-end"]'));
    await a.locator(".group-row").waitFor({ state: "detached" });
    await a.reload();
    await online(a);
    await sleep(2500);
    assert.equal(await a.locator(".group-row").count(), 0, "刪掉的群組不能自己跑回來");
    assert.equal(textsIn(await saved(a)).length, 0, "對話也要刪掉");
    pass("G-9. 群主不在線也能退出，其他人立刻停止傳給他；刪除後不會復活");

    // 解散；沒開著的第二台回來也會跟上
    await comeBack(pc2);
    await untilSaved(pc2, (s) => groupIn(s).roster[amy.uin].st === "gone", "第二台要知道有人退出");
    await pc.locator("#btn-group-info").click();
    await twice(pc.locator('[data-role="group-end"]'));
    await status(b, "已解散");
    await openGroup(pc2);
    await status(pc2, "已解散");
    pass("G-10. 解散後成員和群主的另一台都會更新");
    assert.deepEqual(errors, []);
  } catch (err) {
    if (SHOTS) {
      let i = 0;
      for (const ctx of browser.contexts()) for (const p of ctx.pages()) await p.screenshot({ path: `${SHOTS}/fail-${i++}.png` }).catch(() => {});
    }
    console.error("頁面錯誤：", errors);
    throw err;
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("群組測試未通過：", err);
  process.exit(1);
});
