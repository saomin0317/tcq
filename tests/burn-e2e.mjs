#!/usr/bin/env node
/** TCQ — 閱後即焚（真瀏覽器：兩台電腦同一個號碼＋一支手機朋友）。設 TCQ_SHOT_DIR 會另存截圖。 */

/* global document, indexedDB, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { decryptRescueVault, encryptRescueVault, generateIdentityBundle, signText, solvePow } from "../public/crypto.mjs";
import { BURN_KEEP_MS, burnSeconds, isBurnDue, isBurnImage } from "../public/burn.mjs";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const PASS = "BurnTest2026";
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pass = (name) => console.log(`[PASS] ${name}`);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

async function register() {
  const ch = await (await fetch(`${BASE}/api/reg-challenge`)).json();
  const { uin } = await (await fetch(`${BASE}/api/suggest-uin`)).json();
  const keys = await generateIdentityBundle();
  const powNonce = await solvePow(ch.challenge, ch.difficulty);
  const proofSig = await signText(`register:${uin}::${ch.challenge}:${keys.signPub}:${keys.encPub}`, keys.signPrivJwk);
  const body = JSON.stringify({ desiredUin: uin, inviteCode: "", powChallenge: ch.challenge, powNonce, signPub: keys.signPub, encPub: keys.encPub, proofSig });
  const res = await (await fetch(`${BASE}/api/register`, { method: "POST", headers: { "content-type": "application/json" }, body })).json();
  assert.equal(res.ok, true, res.error);
  const vault = await encryptRescueVault({ version: 2, identity: { id: uin, isGuest: false, ...keys }, profile: { nick: `測試${uin}` } }, PASS);
  return { uin, vault: Buffer.from(JSON.stringify(vault)) };
}

const online = (page) => page.waitForFunction(() => document.getElementById("ws-label")?.textContent.trim() === "已連線");

async function login(page, acc) {
  await page.goto(`${BASE}/#login`);
  await page.locator("#restore-file").setInputFiles({ name: "a.tcqkey", mimeType: "application/json", buffer: acc.vault });
  await page.locator("#restore-passphrase").fill(PASS);
  await page.locator("#btn-submit-restore").click();
  await page.waitForFunction((u) => document.getElementById("self-uin-badge")?.textContent.trim() === `#${u}`, acc.uin);
  await online(page);
}

async function closeDrawer(page) {
  await page.locator("#btn-drawer-close").first().click({ timeout: 1500 }).catch(() => {});
  const leave = page.locator('.drawer-confirm [data-role="leave"]');
  if (await leave.isVisible()) await leave.click();
}

async function openChat(page, uin) {
  await closeDrawer(page);
  const back = page.locator("#btn-mobile-back");
  if (await back.isVisible().catch(() => false)) await back.click();
  await page.locator(".contact-row", { hasText: `#${uin}` }).first().click();
}

/** 這台裝置存下來的全部東西（含還沒打開的） */
const saved = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const rq = indexedDB.open("tcq-local-vault");
        rq.onerror = () => reject(rq.error);
        rq.onsuccess = () => {
          const g = rq.result.transaction("kv").objectStore("kv").get("citizen_state_v1");
          g.onsuccess = () => {
            rq.result.close();
            resolve(JSON.stringify(g.result.chats));
          };
        };
      })
  );

async function untilSaved(page, check, label) {
  let last;
  for (let i = 0; i < 50; i++) {
    last = await saved(page);
    if (check(last)) return;
    await sleep(200);
  }
  throw new Error(`${label}：${last.slice(0, 500)}`);
}

async function shot(page, name) {
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} 橫向溢出`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

const timeline = (page) => page.locator("#chat-timeline");
const cover = (page) => page.locator(".burn-cover");

async function sendBurn(page, text) {
  await page.locator("#btn-burn").click();
  await page.locator("#composer-input").fill(text);
  await page.locator("#btn-send-note").click();
  await timeline(page).getByText(text).waitFor();
  assert.equal(await page.locator("#btn-burn").getAttribute("aria-pressed"), "false", "送出後要自動關掉，只管那一則");
}

async function main() {
  const day = Date.now();
  assert.equal(burnSeconds({ text: "短" }), 10);
  assert.equal(burnSeconds({ text: "長".repeat(200) }), 40);
  assert.equal(burnSeconds({ file: { voiceMs: 20000 } }), 30);
  assert.equal(isBurnDue({ dir: "out", ts: day - BURN_KEEP_MS, burn: {} }, day), true);
  assert.equal(isBurnDue({ dir: "in", ts: day - BURN_KEEP_MS, burn: {} }, day), false, "沒打開的不能自己消失");
  assert.equal(isBurnDue({ dir: "out", ts: 0 }, day), false, "一般訊息永遠不刪");
  assert.ok(!isBurnImage("image/svg+xml"));

  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const args = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"];
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true, args } : { channel: "chrome", headless: true, args });
  const device = async (label, opts = {}) => {
    const page = await (await browser.newContext(opts)).newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    return page;
  };

  try {
    const [me, friend] = [await register(), await register()];
    const [pc, pc2] = [await device("電腦"), await device("第二台")];
    const phone = await device("手機", { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
    await Promise.all([login(pc, me), login(pc2, me), login(phone, friend)]);

    await phone.goto(`${BASE}/${me.uin}`);
    await phone.locator('[data-act="add-silent"]').click();
    await phone.locator("#composer-input").fill("一般訊息要留著");
    await shot(phone, "b1-off");
    await phone.locator("#btn-send-note").click();
    await openChat(pc, friend.uin);
    await openChat(pc2, friend.uin);

    await phone.locator("#btn-live-typing-toggle").click();
    await phone.locator("#btn-burn").click();
    await phone.locator("#composer-input").pressSequentially("秘密ABC", { delay: 60 });
    await sleep(700);
    assert.ok(!(await pc.locator("#live-typing-text").textContent()).includes("秘密"), "即時逐字不能先洩漏");
    await shot(phone, "b2-on");
    await phone.locator("#btn-send-note").click();
    await Promise.all([cover(pc).waitFor(), cover(pc2).waitFor()]);
    assert.ok(!(await timeline(pc).innerHTML()).includes("秘密ABC"), "沒點開前內容不能在畫面裡");
    await shot(pc, "b3-cover");
    await cover(pc).click();
    await timeline(pc).getByText("秘密ABC").waitFor();
    await pc.locator("[data-burn-until]", { hasText: /^[5-9] 秒後刪除/ }).waitFor();
    await shot(pc, "b4-open");
    await timeline(phone).getByText("對方看過，已刪除").waitFor();
    await cover(pc2).waitFor({ state: "detached" });
    await pc.reload();
    await online(pc);
    await openChat(pc, friend.uin);
    await timeline(pc).getByText("閱後即焚 · 已刪除").waitFor();
    await shot(phone, "b5-gone");
    for (const page of [pc, pc2, phone]) {
      await untilSaved(page, (s) => !s.includes("秘密ABC"), "內容要從這台刪掉");
      assert.ok((await saved(page)).includes("一般訊息要留著"));
    }
    pass("B-1. 點開才看得到，倒數後三台都刪掉；一般訊息不受影響；即時逐字不洩漏；倒數中重新整理也會刪");

    await phone.locator("#btn-burn").click();
    await phone.locator("#file-attach-input").setInputFiles({ name: "a.pdf", mimeType: "application/pdf", buffer: Buffer.from("x") });
    await phone.getByText("只能傳文字、照片和語音").waitFor();
    await phone.locator("#file-attach-input").setInputFiles({ name: "p.png", mimeType: "image/png", buffer: PNG });
    await cover(pc).click();
    await pc.locator(".msg-file-img").waitFor();
    assert.equal(await pc.locator('#chat-timeline a[download]:visible').count(), 0, "不給下載鈕");
    await pc.locator(".msg-file-img").waitFor({ state: "detached" });
    await untilSaved(phone, (s) => !s.includes("p.png"), "寄件人的照片要刪");
    await untilSaved(pc, (s) => !s.includes("p.png"), "收件人的照片要刪");
    pass("B-2. 照片可以、PDF 不行；看完兩邊都刪");

    await phone.locator("#btn-burn").click();
    await phone.locator("#btn-voice-mode").click();
    await phone.locator("#btn-hold-to-talk").waitFor();
    const box = await phone.locator("#btn-hold-to-talk").boundingBox();
    await phone.mouse.move(box.x + 30, box.y + 20);
    await phone.mouse.down();
    await sleep(1500);
    await phone.mouse.up();
    await cover(pc).click();
    await pc.locator(".voice-msg.playing").waitFor();
    await phone.locator("#btn-voice-mode").click();
    pass("B-3. 語音點開就播，時間會加上語音長度");

    // 對方打開時，寄件人不在線
    await sendBurn(phone, "離線也要刪XYZ");
    await cover(pc).waitFor();
    await phone.goto("about:blank");

    await pc.locator("#btn-vault-top").click();
    await pc.locator("details", { hasText: "只匯出好友和對話" }).locator("summary").click();
    await pc.locator('[data-role="archive-form"] input[name="pass1"]').fill(PASS);
    const [file] = await Promise.all([pc.waitForEvent("download"), pc.locator('[data-role="archive-form"] button[type="submit"]').click()]);
    const out = JSON.stringify(await decryptRescueVault(JSON.parse(await readFile(await file.path(), "utf8")), PASS));
    assert.ok(out.includes("一般訊息要留著") && !out.includes("離線也要刪XYZ") && !out.includes('"burn"'), "匯出不能帶閱後即焚");
    pass("B-4. 匯出的對話不含閱後即焚");

    await pc2.goto("about:blank"); // 第二台沒開，之後才回來
    await openChat(pc, friend.uin);
    await cover(pc).click();
    await timeline(pc).getByText("離線也要刪XYZ").waitFor();
    await phone.goto(BASE);
    await online(phone);
    await untilSaved(phone, (s) => !s.includes("離線也要刪XYZ"), "寄件人回來後要刪");
    await pc2.goto(BASE);
    await online(pc2);
    await untilSaved(pc2, (s) => !s.includes("離線也要刪XYZ"), "第二台回來後要刪");
    pass("B-5. 寄件人或另一台裝置當時沒開，回來後一樣會刪");

    const guest = await device("訪客");
    await guest.goto(`${BASE}/${me.uin}`);
    await guest.locator("#composer-input").fill("一打開就送");
    await guest.locator("#btn-send-note").click();
    await openChat(pc, "G-").catch(() => pc.locator(".contact-row", { hasText: "G-" }).first().click());
    await timeline(pc).getByText("一打開就送").waitFor();
    await guest.goto(`${BASE}/100`);
    await guest.locator(".chat-human-contact").waitFor();
    assert.equal(await guest.locator("#btn-burn").isVisible(), false, "AI 不能用閱後即焚");
    pass("B-6. 剛打開頁面馬上送出也送得到；跟 AI 聊天沒有這個按鈕");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("閱後即焚測試未通過：", err);
  process.exit(1);
});
