#!/usr/bin/env node
/**
 * TCQ — 領號後備份與換裝置登入（真瀏覽器）
 * 檔案、Google Drive（以攔截請求模擬）、Email 三種備份都從「完成備份」走到「在另一台登入」。
 * 需要 TCQ_URL（由 tests/run-all.mjs 啟動）。設 TCQ_SHOT_DIR 會另存畫面截圖。
 */

/* global document, localStorage, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { chromium } from "playwright-core";
import { checkBackupPassword, decryptRescueVault } from "../public/crypto.mjs";

const BASE = process.env.TCQ_URL;
const MAIL = process.env.MOCK_EMAIL_CAPTURE_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const PASS = "sato7391";
const errors = [];
let lastPage = null;

async function step(name, fn) {
  const t = Date.now();
  await fn();
  console.log(`[PASS] ${name} (${Date.now() - t}ms)`);
}

/** 一個假的 Google 帳號：授權頁直接放行，檔案存在記憶體 */
function fakeGoogle() {
  const files = new Map();
  let seq = 0;
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
  const attach = async (ctx) => {
    await ctx.addInitScript(() => localStorage.setItem("tcq_gdrive_client_id_v1", "test.apps.googleusercontent.com"));
    await ctx.route("https://accounts.google.com/**", (route) => {
      const u = new URL(route.request().url());
      const back = `${u.searchParams.get("redirect_uri")}#access_token=fake&expires_in=3599&scope=${encodeURIComponent(u.searchParams.get("scope"))}&state=${encodeURIComponent(u.searchParams.get("state"))}`;
      return route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify(back)})</script>` });
    });
    await ctx.route("https://www.googleapis.com/**", (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const json = (data) => route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify(data) });
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      const id = u.pathname.split("/files/")[1];
      if (req.method() === "GET" && !id) return json({ files: [...files.values()].map(({ body, ...f }) => ({ ...f, size: body.length })) });
      if (req.method() === "GET") return route.fulfill({ status: 200, headers: cors, body: files.get(id).body });
      if (req.method() === "PATCH") {
        files.get(id).body = req.postData();
        return json({ id });
      }
      const parts = req.postData().split(/\r\n--[^\r]+\r\n|--tcq_mp_[^\r]+\r\n/).filter(Boolean).map((p) => p.split("\r\n\r\n")[1]);
      const meta = JSON.parse(parts[0]);
      const newId = `f${++seq}`;
      files.set(newId, { id: newId, name: meta.name, appProperties: meta.appProperties, body: parts[1].split("\r\n--")[0] });
      return json({ id: newId });
    });
  };
  return { files, attach };
}

async function shot(page, name) {
  const over = await page.evaluate(() => {
    const d = document.getElementById("drawer-body");
    return Math.max(document.documentElement.scrollWidth - innerWidth, d.scrollWidth - d.clientWidth);
  });
  assert.ok(over <= 0, `${name} 橫向溢出 ${over}px`);
  if (SHOTS) {
    await new Promise((r) => setTimeout(r, 350));
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
  }
}

async function claim(page) {
  await page.goto(`${BASE}/#get`);
  await page.waitForFunction(() => /^領 #\d{3}$/.test(document.getElementById("btn-submit-register").textContent));
  await page.locator("#btn-submit-register").click();
  await page.locator("#drawer-title", { hasText: "領到了" }).waitFor({ timeout: 30000 });
  return (await page.locator("#self-uin-badge").textContent()).replace("#", "").trim();
}

const backup = async (page) => {
  await page.locator('[data-role="backup-form"] button[type="submit"]').click();
  lastPage = page;
};
const connected = (page, uin) =>
  page.waitForFunction(
    (u) => document.getElementById("self-uin-badge").textContent.trim() === `#${u}` && document.getElementById("ws-label").textContent.trim() === "已連線",
    uin,
    { timeout: 15000 }
  );

async function loginWithFile(page, buffer) {
  await page.goto(`${BASE}/#login`);
  await page.locator("#restore-file").setInputFiles({ name: "a.tcqkey", mimeType: "application/json", buffer });
  await page.locator("#restore-passphrase").fill(PASS);
  await page.locator("#btn-submit-restore").click();
}

async function main() {
  assert.ok(BASE, "需要 TCQ_URL");
  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  const google = fakeGoogle();
  const device = async (label, opts = {}, withGoogle = true) => {
    const ctx = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"], ...opts });
    if (withGoogle) await google.attach(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    return page;
  };
  const mobile = { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true };

  try {
    await step("K-0. 密碼規則：8 個字英數可用，太短、純數字、常見的擋掉", async () => {
      for (const ok of [PASS, "Kx82mq0p", "Device-Link-E2E-Pass-2026!", "我家的狗叫做小白今年三歲了"]) assert.equal(checkBackupPassword(ok), "", ok);
      for (const bad of ["", "abc1234", "12345678", "123456789012", "password1", "abcd1234", "qwer1234", "aaaaaaa1", "onlyletters"]) assert.ok(checkBackupPassword(bad), `${bad} 應被擋`);
    });

    const phone = await device("手機", mobile);
    let uin;
    let first;
    await step("K-1. 領號 → 弱密碼被擋 → 關閉先攔一次 → 備份成檔案 → 換電腦用檔案登入", async () => {
      uin = await claim(phone);
      await shot(phone, "1-backup");
      await phone.locator("#backup-pass").fill("12345678");
      await backup(phone);
      await phone.getByText("密碼要同時有英文和數字").waitFor();
      await phone.locator("#btn-drawer-close").click();
      await shot(phone, "2-guard");
      await phone.locator('.drawer-confirm [data-role="stay"]').click();
      await phone.locator("#backup-pass").fill(PASS);
      await phone.locator('[data-role="show-pass"]').click();
      assert.equal(await phone.locator("#backup-pass").getAttribute("type"), "text");
      const dl = phone.waitForEvent("download");
      await backup(phone);
      first = await readFile(await (await dl).path());
      await phone.getByText("備份好了").waitFor();
      await shot(phone, "3-done");
      await phone.locator('[data-role="share"]').click();
      assert.equal(await phone.evaluate(() => navigator.clipboard.readText()), `${BASE}/${uin}`);
      await phone.locator("#btn-drawer-close").click();
      assert.equal(await phone.locator(".drawer-confirm").count(), 0, "備份完不該再攔");
      assert.ok(await phone.locator("#backup-banner").isHidden());
      const pc = await device("電腦");
      await loginWithFile(pc, first);
      await connected(pc, uin);
      assert.ok(await pc.locator("#backup-banner").isHidden(), "用備份登入不該說還沒備份");
      await pc.locator("#btn-roster-vault").click();
      await shot(pc, "9-pc-vault");
      await pc.context().close();
    });

    await step("K-2. 事後重新備份：檔案＋Google Drive＋Email 一次完成，舊檔失效、三份都能登入", async () => {
      await phone.locator("#btn-roster-vault").click();
      await phone.locator('[data-role="email-opt"]').waitFor();
      await shot(phone, "4-vault");
      await phone.locator("#backup-pass").fill(PASS);
      await phone.locator('input[name="toDrive"]').check();
      await phone.locator('input[name="toEmail"]').check();
      await phone.locator('input[name="email"]').fill("me@example.com");
      const dl = phone.waitForEvent("download");
      await backup(phone);
      const second = await readFile(await (await dl).path());
      await phone.getByText("備份好了").waitFor();
      const doneBox = await phone.getByText("備份好了").boundingBox();
      assert.ok(doneBox.y >= 60 && doneBox.y < 600, `完成訊息應在畫面內，實際 y=${doneBox.y}`);
      await shot(phone, "5-done-all");
      await connected(phone, uin);

      const old = await device("舊檔");
      await loginWithFile(old, first);
      await old.locator("#restore-feedback", { hasText: "不符" }).waitFor();
      await old.context().close();

      const mail = (await (await fetch(MAIL)).json()).lastEmail;
      assert.equal(mail.to, "me@example.com");
      const mailed = Buffer.from(mail.attachment.contentBase64, "base64");
      assert.equal((await decryptRescueVault(JSON.parse(mailed), PASS)).identity.id, uin);

      for (const [label, buf] of [["新檔", second], ["信箱附件", mailed]]) {
        const page = await device(label);
        await loginWithFile(page, buf);
        await connected(page, uin);
        await page.context().close();
      }
      assert.equal(google.files.size, 2, "雲端應有號碼鑰匙與對話各一份");
      const viaDrive = await device("Drive 登入", mobile);
      await viaDrive.goto(`${BASE}/#login`);
      await viaDrive.locator("#gdrive-restore-pass").fill(PASS);
      await viaDrive.locator("#btn-submit-gdrive-restore").click();
      await connected(viaDrive, uin);
      await viaDrive.context().close();
    });

    await step("K-3. 雲端已有備份但密碼不同：說明原因，確認後才取代，且沒按確認前不換鑰匙", async () => {
      await phone.locator("#btn-drawer-close").click();
      await phone.locator("#btn-roster-vault").click();
      assert.ok(await phone.locator('input[name="toDrive"]').isChecked(), "開過 Drive 應預設勾選");
      const before = await (await fetch(`${BASE}/api/lookup/${uin}`)).json();
      await phone.locator("#backup-pass").fill("other482x");
      await phone.locator('input[name="toFile"]').uncheck();
      await backup(phone);
      await phone.locator('[data-role="replace"]').waitFor();
      const same = await (await fetch(`${BASE}/api/lookup/${uin}`)).json();
      assert.equal(same.account.signPub, before.account.signPub, "還沒確認不該換鑰匙");
      await phone.locator('[data-role="replace"]').click();
      await phone.getByText("備份好了").waitFor();
      const viaDrive = await device("新密碼 Drive 登入");
      await viaDrive.goto(`${BASE}/#login`);
      await viaDrive.locator("#gdrive-restore-pass").fill("other482x");
      await viaDrive.locator("#btn-submit-gdrive-restore").click();
      await connected(viaDrive, uin);
      await viaDrive.context().close();
    });

    await step("K-4. 選「先聊」會留提醒，重新整理還在，事後備份完就消失", async () => {
      const page = await device("先聊", mobile, false);
      const mine = await claim(page);
      await page.locator("#btn-drawer-close").click();
      await page.locator('.drawer-confirm [data-role="leave"]').click();
      await page.locator("#backup-banner").waitFor();
      await page.reload();
      await connected(page, mine);
      await page.locator("#backup-banner").waitFor();
      await shot(page, "6-banner");
      await page.locator("#btn-backup-now").click();
      await page.locator("#backup-pass").fill(PASS);
      const dl = page.waitForEvent("download");
      await backup(page);
      const buf = await readFile(await (await dl).path());
      await page.getByText("備份好了").waitFor();
      await page.locator("#btn-drawer-close").click();
      assert.ok(await page.locator("#backup-banner").isHidden());
      const pc = await device("先聊後登入");
      await loginWithFile(pc, buf);
      await connected(pc, mine);
    });

    await step("K-5. LINE 內建瀏覽器在表單上方提醒，一般瀏覽器不出現", async () => {
      const line = await device("LINE", { ...mobile, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari Line/14.0" });
      await line.goto(`${BASE}/#get`);
      await line.locator("#btn-inapp-open").waitFor();
      assert.ok(await line.locator("#ios-tab-notice").isHidden());
      await shot(line, "7-line");
      const plain = await device("一般", mobile);
      await plain.goto(`${BASE}/#login`);
      assert.ok(await plain.locator("#inapp-notice").isHidden());
      assert.ok(await plain.locator("#link-restore-input").isHidden(), "手機預設收起貼連結");
      await shot(plain, "8-login");
      const pc = await device("桌機");
      await pc.goto(`${BASE}/#get`);
      await shot(pc, "10-pc-get");
    });

    assert.deepEqual(errors, [], "不應有未捕捉的 JS 錯誤");
    console.log("\n✅ 備份與換裝置登入全部通過\n");
  } catch (err) {
    const text = await lastPage?.locator("#drawer-body").innerText().catch(() => "");
    console.error("當時畫面：", String(text).slice(0, 900));
    throw err;
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("備份測試未通過：", err, errors);
  process.exit(1);
});
