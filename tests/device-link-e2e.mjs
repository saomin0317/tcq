#!/usr/bin/env node
/**
 * TCQ — 掃碼加裝置與多裝置同步（真瀏覽器，桌機 + 375px 手機 + 好友三個獨立環境）
 * 需要 TCQ_URL 指向測試伺服器（由 tests/run-all.mjs 啟動）。設 TCQ_SHOT_DIR 會另存畫面截圖。
 */

/* global document, indexedDB, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { generateIdentityBundle, signText, solvePow, encryptRescueVault } from "../public/crypto.mjs";
import { generateLinkKeyPair, linkRoomId, parseLinkText } from "../public/device-link.mjs";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const PASS = "Device-Link-E2E-Pass-2026!";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const INVITES = (process.env.TCQ_TEST_INVITES || "").split(",").filter(Boolean); // 正式站煙霧測試用
const errors = [];

async function step(name, fn) {
  const t = Date.now();
  await fn();
  console.log(`[PASS] ${name} (${Date.now() - t}ms)`);
}

async function register() {
  const inviteCode = INVITES.shift() || "";
  const ch = await (await fetch(`${BASE}/api/reg-challenge${inviteCode ? "?invite=1" : ""}`)).json();
  const { uin } = await (await fetch(`${BASE}/api/suggest-uin`)).json();
  const keys = await generateIdentityBundle();
  const powNonce = await solvePow(ch.challenge, ch.difficulty);
  const proofSig = await signText(`register:${uin}:${inviteCode}:${ch.challenge}:${keys.signPub}:${keys.encPub}`, keys.signPrivJwk);
  const res = await (
    await fetch(`${BASE}/api/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ desiredUin: uin, inviteCode, powChallenge: ch.challenge, powNonce, signPub: keys.signPub, encPub: keys.encPub, proofSig })
    })
  ).json();
  assert.equal(res.ok, true, res.error);
  console.log(`測試門牌 #${uin}`);
  const vault = await encryptRescueVault({ version: 2, identity: { id: uin, isGuest: false, ...keys }, profile: { nick: `測試${uin}` } }, PASS);
  return { uin, ...keys, vault: Buffer.from(JSON.stringify(vault)) };
}

const connected = (page, uin) =>
  page.waitForFunction(
    (u) =>
      document.getElementById("self-uin-badge")?.textContent.trim() === `#${u}` &&
      document.getElementById("ws-label")?.textContent.trim() === "已連線" &&
      !document.getElementById("workspace").classList.contains("hidden"),
    uin,
    { timeout: 15000 }
  );

async function login(page, acc) {
  await page.goto(`${BASE}/#login`);
  await page.locator("#restore-file").setInputFiles({ name: "a.tcqkey", mimeType: "application/json", buffer: acc.vault });
  await page.locator("#restore-passphrase").fill(PASS);
  await page.locator("#btn-submit-restore").click();
  await connected(page, acc.uin);
}

/** 還沒重新備份時會先被攔一次 */
async function closeDrawer(page) {
  await page.locator("#btn-drawer-close").first().click({ timeout: 1500 }).catch(() => {});
  const leave = page.locator('.drawer-confirm [data-role="leave"]');
  if (await leave.isVisible()) await leave.click();
}

async function openChat(page, uin) {
  const back = page.locator("#btn-mobile-back");
  if (await back.isVisible().catch(() => false)) await back.click();
  await page.locator(".contact-row", { hasText: `#${uin}` }).first().click();
}

async function say(page, text) {
  await page.locator("#composer-input").fill(text);
  await page.locator("#btn-send-note").click();
  await page.waitForFunction((t) => document.getElementById("chat-timeline").textContent.includes(t), text, { timeout: 8000 });
}

/** 直接讀 IndexedDB，確認真的存進這台裝置 */
const readState = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const rq = indexedDB.open("tcq-local-vault");
        rq.onerror = () => reject(rq.error);
        rq.onsuccess = () => {
          const g = rq.result.transaction("kv").objectStore("kv").get("citizen_state_v1");
          g.onsuccess = () => {
            rq.result.close();
            const s = g.result;
            resolve({
              id: s.identity.id,
              signPub: s.identity.signPub,
              hasJwk: Boolean(s.identity.signPrivJwk),
              pending: Boolean(s.identity.pendingRotation),
              blocked: Object.keys(s.blockedUins || {}),
              unread: Object.fromEntries(Object.entries(s.contacts).map(([k, c]) => [k, c.unread || 0])),
              chats: Object.fromEntries(Object.entries(s.chats).map(([k, l]) => [k, l.map((m) => ({ id: m.id, dir: m.dir, text: m.text }))]))
            });
          };
        };
      })
  );

async function waitState(page, check, label) {
  let last;
  for (let i = 0; i < 60; i++) {
    last = await readState(page);
    if (check(last)) return last;
    await sleep(200);
  }
  throw new Error(`${label}：逾時，最後狀態 ${JSON.stringify(last).slice(0, 700)}`);
}

const has = (uin, text, dir) => (s) => (s.chats[uin] || []).filter((m) => m.text === text && m.dir === dir).length === 1;

async function shot(page, name) {
  if (SHOTS) {
    await sleep(350);
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

async function assertNoOverflow(page, label) {
  const over = await page.evaluate(() => {
    const p = document.getElementById("drawer-body") || document.querySelector(".drawer-body");
    return { page: document.documentElement.scrollWidth - innerWidth, drawer: p ? p.scrollWidth - p.clientWidth : 0 };
  });
  assert.ok(over.page <= 0 && over.drawer <= 0, `${label} 橫向溢出 ${JSON.stringify(over)}`);
}

async function showQr(page) {
  await page.locator("#btn-vault-top").click();
  await page.locator('[data-role="add-device"]').click();
  await page.locator(".devlink-qr svg").waitFor({ timeout: 8000 });
  await page.locator('[data-role="copy"]').click();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  assert.ok(parseLinkText(url), `複製的連結格式應正確：${url}`);
  return url;
}

async function readCode(page) {
  const el = page.locator('.devlink-code[data-role="code"]');
  // 新裝置要先自己按下去才開始配對
  const go = page.locator('.drawer-section [data-role="go"]');
  await Promise.race([el.waitFor({ state: "visible", timeout: 10000 }), go.waitFor({ state: "visible", timeout: 10000 })]).catch(() => {});
  if (!(await el.isVisible()) && (await go.isVisible())) await go.click();
  await el.waitFor({ state: "visible", timeout: 10000 });
  return (await el.textContent()).replace(/\D/g, "");
}

async function confirmJoin(page, uin) {
  const box = page.locator('[data-role="join-confirm"]');
  await box.waitFor({ state: "visible", timeout: 15000 });
  if (uin) assert.equal(await box.locator('[data-role="uin"]').textContent(), String(uin), "確認畫面要寫出即將登入的號碼");
  await box.locator('[data-role="join-yes"]').click();
}

async function enterCode(page, code) {
  await page.locator("#devlink-code").waitFor({ state: "visible", timeout: 10000 });
  await page.locator("#devlink-code").fill(code);
  await page.locator('[data-role="code-form"] button').click();
}

async function linkSocketResult(room) {
  return new Promise((resolve, reject) => {
    const s = new WebSocket(`${BASE.replace(/^http/, "ws")}/ws`);
    const t = setTimeout(() => reject(new Error("link socket 逾時")), 5000);
    s.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.type === "challenge") s.send(JSON.stringify({ type: "auth", mode: "link-join", room }));
      else {
        clearTimeout(t);
        resolve(m);
        s.close();
      }
    };
  });
}

async function main() {
  assert.ok(BASE, "需要 TCQ_URL");
  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  const newDevice = async (label, opts = {}) => {
    const ctx = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"], ...opts });
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    return { ctx, page };
  };
  const mobile = { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true };

  try {
    const [me, friend] = [await register(), await register()];
    const pc = await newDevice("電腦", { viewport: { width: 1280, height: 800 } });
    const pal = await newDevice("好友");
    let phone = await newDevice("手機", mobile);

    await login(pc.page, me);
    await login(pal.page, friend);
    await pc.page.locator("#add-uin-input").fill(friend.uin);
    await pc.page.locator('#form-add-contact button[type="submit"]').click();
    await openChat(pc.page, friend.uin);
    await say(pc.page, "加手機之前的訊息");

    await step("L-1. 掃碼 → 輸入 6 位數字 → 手機登入同一號碼並帶著舊對話，私鑰已鎖定時自動換鑰", async () => {
      const before = await readState(pc.page);
      assert.equal(before.hasJwk, false, "救援包還原後私鑰應已鎖定");
      const url = await showQr(pc.page);
      await shot(pc.page, "1-pc-qr");
      const sent = [];
      phone.page.on("request", (r) => sent.push(r.url()));
      phone.page.on("websocket", (w) => w.on("framesent", (f) => sent.push(String(f.payload))));
      await phone.page.goto(url);
      const code = await readCode(phone.page);
      await assertNoOverflow(phone.page, "手機數字畫面");
      await shot(phone.page, "2-phone-code");
      assert.ok(!phone.page.url().includes("#"), "網址列應清掉公鑰");

      const room = await linkRoomId(parseLinkText(url));
      assert.equal((await linkSocketResult(room)).reason, "in_use", "同一個 QR 不能有第二台加入");

      await enterCode(pc.page, code === "000000" ? "111111" : "000000");
      await pc.page.getByText("還可以試 2 次").waitFor();
      await shot(pc.page, "3-pc-wrong");
      assert.equal((await readState(pc.page)).signPub, before.signPub, "數字錯誤時不得換鑰或傳資料");
      await enterCode(pc.page, code);
      await phone.page.locator('[data-role="join-confirm"]').waitFor({ state: "visible", timeout: 15000 });
      assert.ok(await phone.page.evaluate(() => document.getElementById("workspace").classList.contains("hidden")), "按下確認前，新裝置不得已經登入");
      await assertNoOverflow(phone.page, "手機確認畫面");
      await shot(phone.page, "4a-phone-confirm");
      await confirmJoin(phone.page, me.uin);
      await connected(phone.page, me.uin);
      await pc.page.getByText("新裝置已登入").waitFor({ timeout: 10000 });
      await shot(pc.page, "4-pc-done");
      await shot(phone.page, "5-phone-in");
      assert.ok(!sent.some((x) => x.includes(parseLinkText(url))), "QR 內的公鑰不得送到伺服器");

      const [a, b] = [await readState(pc.page), await readState(phone.page)];
      assert.equal(a.signPub, b.signPub, "兩台應共用同一把鑰匙");
      assert.notEqual(a.signPub, before.signPub, "鎖定的私鑰應換新");
      assert.ok(!a.pending && !a.hasJwk && !b.hasJwk, "兩台私鑰都應鎖定且無殘留");
      assert.ok(has(friend.uin, "加手機之前的訊息", "out")(b), "舊對話應帶到手機");
      await pc.page.locator('input[name="backupPass"]').waitFor();
      await pc.page.locator("#btn-drawer-close").first().click();
      await pc.page.locator('.drawer-confirm [data-role="leave"]').click();
      assert.ok(await pc.page.locator("#backup-banner").isVisible(), "換鑰後沒重新備份應留下提醒");
    });

    await step("L-2. 兩台重新整理後仍維持登入", async () => {
      await Promise.all([pc.page.reload(), phone.page.reload()]);
      await Promise.all([connected(pc.page, me.uin), connected(phone.page, me.uin)]);
    });

    await step("S-1. 電腦送出 → 手機即時出現；手機送出 → 電腦即時出現；好友來訊兩台都有且不重複", async () => {
      await openChat(pc.page, friend.uin);
      await say(pc.page, "從電腦送");
      await waitState(phone.page, has(friend.uin, "從電腦送", "out"), "手機應同步電腦送出的訊息");
      await openChat(phone.page, friend.uin);
      await say(phone.page, "從手機送");
      await waitState(pc.page, has(friend.uin, "從手機送", "out"), "電腦應同步手機送出的訊息");
      await shot(phone.page, "6-phone-chat");
      await openChat(pal.page, me.uin);
      await waitState(pal.page, (s) => has(me.uin, "從電腦送", "in")(s) && has(me.uin, "從手機送", "in")(s), "好友應接受換鑰後兩台送出的訊息");
      await say(pal.page, "好友回覆");
      await waitState(pc.page, has(friend.uin, "好友回覆", "in"), "電腦收到");
      await waitState(phone.page, has(friend.uin, "好友回覆", "in"), "手機收到");
    });

    await step("S-2. 手機關著時電腦收發 14 來回，之後電腦也關掉 → 手機打開全部補齊", async () => {
      await phone.page.goto("about:blank");
      await sleep(400);
      for (let i = 1; i <= 14; i++) {
        await say(pc.page, `電腦第${i}則`);
        await say(pal.page, `好友第${i}則`);
      }
      await waitState(pc.page, has(friend.uin, "好友第14則", "in"), "電腦收齊");
      await sleep(400);
      await pc.page.goto("about:blank");
      await sleep(400);
      await phone.page.goto(BASE);
      await connected(phone.page, me.uin);
      await waitState(
        phone.page,
        (s) => Array.from({ length: 14 }, (_, i) => i + 1).every((i) => has(friend.uin, `電腦第${i}則`, "out")(s) && has(friend.uin, `好友第${i}則`, "in")(s)),
        "手機應補齊 28 則"
      );
    });

    await step("S-3. 兩台都離線時好友留言 → 兩台各自上線都收得到", async () => {
      await phone.page.goto("about:blank");
      await sleep(500);
      await say(pal.page, "你們都不在");
      await sleep(300);
      await phone.page.goto(BASE);
      await waitState(phone.page, has(friend.uin, "你們都不在", "in"), "手機先收到");
      await phone.page.goto("about:blank");
      await sleep(300);
      await pc.page.goto(BASE);
      await waitState(pc.page, has(friend.uin, "你們都不在", "in"), "電腦後上線也要收到");
    });

    await step("S-4. 伺服器副本之外的缺漏，由另一台在線裝置補送；已讀與封鎖也同步", async () => {
      await phone.page.goto(BASE);
      await connected(phone.page, me.uin);
      await phone.page.evaluate(
        (uin) =>
          new Promise((resolve) => {
            const rq = indexedDB.open("tcq-local-vault");
            rq.onsuccess = () => {
              const os = rq.result.transaction("kv", "readwrite").objectStore("kv");
              const g = os.get("citizen_state_v1");
              g.onsuccess = () => {
                const s = g.result;
                s.chats[uin] = s.chats[uin].filter((m) => m.text !== "好友第3則" && m.text !== "電腦第5則");
                os.put(s, "citizen_state_v1").onsuccess = () => resolve();
              };
            };
          }),
        friend.uin
      );
      await phone.page.reload();
      await waitState(phone.page, (s) => has(friend.uin, "好友第3則", "in")(s) && has(friend.uin, "電腦第5則", "out")(s), "手機應由電腦補齊缺的訊息");

      await say(pal.page, "未讀測試");
      await waitState(phone.page, (s) => s.unread[friend.uin] > 0, "手機未讀");
      await openChat(pc.page, friend.uin);
      await waitState(phone.page, (s) => s.unread[friend.uin] === 0, "電腦讀過後手機未讀應歸零");
    });

    await step("L-3. 加第三台：在線的手機自動換鑰不登出；離線的裝置提示重新掃碼，重掃後對話還在", async () => {
      const tablet = await newDevice("平板", { viewport: { width: 820, height: 1100 } });
      const url = await showQr(pc.page);
      await tablet.page.goto(url);
      await enterCode(pc.page, await readCode(tablet.page));
      await confirmJoin(tablet.page, me.uin);
      await connected(tablet.page, me.uin);
      const key = (await readState(tablet.page)).signPub;
      await waitState(phone.page, (s) => s.signPub === key && !s.pending, "手機應自動換成新鑰");
      await connected(phone.page, me.uin);
      await say(pal.page, "三台都收到嗎");
      for (const d of [pc, phone, tablet]) await waitState(d.page, has(friend.uin, "三台都收到嗎", "in"), "三台都要收到");

      await tablet.page.goto("about:blank");
      await sleep(300);
      await closeDrawer(pc.page);
      const four = await newDevice("第四台");
      const url2 = await showQr(pc.page);
      await four.page.goto(url2);
      await enterCode(pc.page, await readCode(four.page));
      await confirmJoin(four.page, me.uin);
      await connected(four.page, me.uin);
      await tablet.page.goto(BASE);
      await tablet.page.getByText("這台的金鑰已失效").first().waitFor({ timeout: 10000 });

      await closeDrawer(pc.page);
      const url3 = await showQr(pc.page);
      await tablet.page.goto(url3);
      await tablet.page.getByText("我知道，繼續").click();
      await enterCode(pc.page, await readCode(tablet.page));
      await confirmJoin(tablet.page, me.uin);
      await connected(tablet.page, me.uin);
      assert.ok(has(friend.uin, "三台都收到嗎", "in")(await readState(tablet.page)), "重掃後原本對話應還在");
      const latest = (await readState(pc.page)).signPub;
      await waitState(phone.page, (s) => s.signPub === latest && !s.pending, "連續換鑰後手機應跟上");
      await connected(phone.page, me.uin);
      await four.ctx.close();
      await tablet.ctx.close();
    });

    await step("L-4. 數字錯 3 次即取消、關掉畫面即失效、首頁貼連結也能加入", async () => {
      await closeDrawer(pc.page);
      let url = await showQr(pc.page);
      const other = await newDevice("路人", mobile);
      await other.page.goto(url);
      const code = await readCode(other.page);
      for (let i = 0; i < 3; i++) {
        await enterCode(pc.page, String((Number(code) + 1 + i) % 1000000).padStart(6, "0"));
        await sleep(150);
      }
      await pc.page.getByText("數字錯了 3 次").waitFor();
      await shot(pc.page, "7-pc-cancelled");
      await other.page.getByText("中斷了連線").waitFor();
      await shot(other.page, "8-phone-failed");

      await pc.page.locator('[data-role="retry"]').click();
      await pc.page.locator(".devlink-qr svg").waitFor();
      await pc.page.locator('[data-role="copy"]').click();
      url = await pc.page.evaluate(() => navigator.clipboard.readText());
      await closeDrawer(pc.page);
      await sleep(300);
      assert.equal((await linkSocketResult(await linkRoomId(parseLinkText(url)))).reason, "not_found", "關掉畫面後 QR 應失效");
      assert.equal((await linkSocketResult(await linkRoomId((await generateLinkKeyPair()).pub))).reason, "not_found");

      // 收完資料後按「不是我的」：這台不登入，原裝置看到連線中斷
      url = await showQr(pc.page);
      await other.page.goto(url);
      const code2 = await readCode(other.page);
      await enterCode(pc.page, code2);
      await other.page.locator('[data-role="join-no"]').click();
      await other.page.getByText("已取消，這台沒有登入任何號碼").waitFor();
      assert.ok(await other.page.evaluate(() => document.getElementById("workspace").classList.contains("hidden")), "取消後不得登入");
      await pc.page.getByText("中斷了連線").waitFor({ timeout: 10000 });
      await closeDrawer(pc.page);

      url = await showQr(pc.page);
      await other.page.goto(BASE);
      await other.page.locator('a[href="#login"]').first().click();
      await shot(other.page, "9-phone-gate");
      if (!(await other.page.locator("#link-restore-input").isVisible())) await other.page.locator("#btn-toggle-link-field").click();
      await other.page.locator("#link-restore-input").fill(url);
      await other.page.locator("#form-link-restore button").click();
      await enterCode(pc.page, await readCode(other.page));
      await confirmJoin(other.page, me.uin);
      await connected(other.page, me.uin);
      await other.ctx.close();
    });

    await step("S-5. 在電腦封鎖 → 手機同步封鎖", async () => {
      await closeDrawer(pc.page);
      await openChat(pc.page, friend.uin);
      await pc.page.locator("#btn-block-contact").click();
      await pc.page.locator("#btn-block-contact").click();
      await waitState(phone.page, (s) => s.blocked.includes(friend.uin), "手機應同步封鎖");
    });

    assert.deepEqual(errors, [], `不應有未捕捉例外：${errors.join("; ")}`);
    console.log("\n✅ 掃碼加裝置與多裝置同步全部通過");
  } catch (err) {
    // 失敗時留下每個視窗的畫面文字，方便判斷卡在哪一步
    for (const ctx of browser.contexts()) {
      for (const page of ctx.pages()) {
        const text = await page.locator("body").innerText().catch(() => "");
        console.error(`--- ${page.url()}\n${text.replace(/\n+/g, " | ").slice(-700)}`);
      }
    }
    throw err;
  } finally {
    await browser.close().catch(() => {});
  }
}

main().catch((err) => {
  console.error("\n[FAIL]", err?.stack || err, "\n頁面例外：", errors);
  process.exit(1);
});
