#!/usr/bin/env node
/**
 * TCQ — 聊天中點 LOGO 看首頁再回來（真瀏覽器）
 * 需要 TCQ_URL（由 tests/run-all.mjs 啟動）。設 TCQ_SHOT_DIR 會另存畫面截圖。
 */

/* global document, innerHeight, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const errors = [];
const pass = (name) => console.log(`[PASS] ${name}`);

async function shot(page, name) {
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} 橫向溢出`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function main() {
  assert.ok(BASE, "需要 TCQ_URL");
  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  const device = async (opts = {}) => {
    const page = await (await browser.newContext(opts)).newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(e.message));
    return page;
  };
  const home = (page) => page.locator("#gate-view");
  const back = (page) => page.locator("[data-back-to-chat]");
  const small = { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true };

  try {
    const pc = await device();
    await pc.goto(BASE);
    await pc.locator(".d-news", { hasText: "開始測試中" }).waitFor();
    assert.equal(await back(pc).isVisible(), false);
    await shot(pc, "h1-home-pc");
    await pc.goto(`${BASE}/#get`);
    await pc.waitForFunction(() => /^領 #\d{3}$/.test(document.getElementById("btn-submit-register").textContent));
    await pc.locator("#btn-submit-register").click();
    await pc.locator("#drawer-title", { hasText: "領到了" }).waitFor({ timeout: 30000 });
    const uin = (await pc.locator("#self-uin-badge").textContent()).replace("#", "").trim();
    await pc.locator("#btn-drawer-close").click();
    await pc.locator('.drawer-confirm [data-role="leave"]').click();

    const phone = await device(small);
    await phone.goto(BASE);
    await phone.locator(".d-news").waitFor();
    await shot(phone, "h2-home-phone");
    await phone.goto(`${BASE}/${uin}`);
    const statusLine = phone.locator("#chat-peer-status-text");
    await statusLine.waitFor(); // 等畫面出來再讀，不然會讀到 HTML 的預設字
    const wide = await device({ viewport: { width: 1280, height: 720 } });
    await wide.goto(`${BASE}/${uin}`);
    await wide.locator("#chat-timeline").waitFor();
    for (const p of [phone, wide]) {
      const seen = await p.evaluate(() => {
        const t = document.getElementById("chat-timeline");
        const rows = Array.from({ length: 40 }, () => {
          const r = document.createElement("article");
          r.className = "msg-row in";
          r.innerHTML = '<div class="msg-bubble">x</div>';
          return r;
        });
        t.append(...rows);
        const input = document.getElementById("composer-input").getBoundingClientRect();
        const out = { inputInView: input.height > 0 && input.bottom <= innerHeight, scrolls: t.scrollHeight > t.clientHeight };
        rows.forEach((r) => r.remove());
        return out;
      });
      assert.deepEqual(seen, { inputInView: true, scrolls: true }, "對話很長時，輸入框要留在畫面上");
    }
    await wide.close();
    assert.equal(await statusLine.textContent(), "在線狀態不公開，直接傳訊息試試", "訪客不能看到「離線」");
    assert.equal(await phone.locator("#chat-peer-lamp").getAttribute("data-status"), "private");
    await shot(phone, "h2b-guest-chat");
    await phone.locator("#btn-mobile-back").click();
    await phone.locator(".contact-row .contact-sub", { hasText: "在線狀態不公開" }).waitFor();
    await phone.locator(".contact-row").first().click();
    await phone.locator("#composer-input").fill("第一句");
    await phone.locator("#btn-send-note").click();
    await pc.locator(".contact-row").first().click();
    await pc.locator("#chat-timeline").getByText("第一句").waitFor();

    await pc.locator("#composer-input").fill("打到一半");
    await pc.locator("#brand-home-link").click();
    await home(pc).waitFor();
    assert.equal(await pc.locator("#workspace").isVisible(), false);
    for (const sel of ["#backup-banner", "#topbar", "#btn-hero-go", "#hero-uin", "#join", '.d-top a[href="#login"]']) {
      assert.equal(await pc.locator(sel).isVisible(), false, `${sel} 應收起來`);
    }
    await shot(pc, "h3-peek-pc");
    await phone.locator("#composer-input").fill("第二句");
    await phone.locator("#btn-send-note").click();
    await pc.waitForFunction(() => document.querySelector(".contact-row")?.textContent.includes("1"));
    await pc.locator('.d-top a[href="#faq"]').click();
    assert.ok(await home(pc).isVisible(), "看常見問題不能跳走");
    await back(pc).click();
    await pc.locator("#chat-timeline").getByText("第二句").waitFor();
    assert.equal(await home(pc).isVisible(), false);
    assert.equal(await pc.locator("#composer-input").inputValue(), "打到一半");
    assert.equal(new URL(pc.url()).hash, "");
    pass("H-1. 已登入：點 LOGO 看首頁，期間照樣收訊息，回來草稿還在");

    await pc.locator("#brand-home-link").click();
    await home(pc).waitFor();
    await pc.goBack();
    await pc.locator("#chat-timeline").getByText("第二句").waitFor();
    await pc.goto(`${BASE}/sdk/`);
    await pc.locator(".brand").click();
    await home(pc).waitFor();
    await back(pc).click();
    await pc.locator("#workspace").waitFor();
    await pc.goto(`${BASE}/chat-without-adding-friends/`);
    await pc.locator('a[href="/#compare"]').click();
    await home(pc).waitFor();
    await pc.waitForFunction(() => Math.abs(document.getElementById("compare").getBoundingClientRect().top) < 200);
    await back(pc).click();
    await pc.locator("#workspace").waitFor();
    assert.equal((await pc.locator("#self-uin-badge").textContent()).trim(), `#${uin}`);
    pass("H-2. 瀏覽器上一頁能回聊天；從說明頁點 LOGO 也到首頁，號碼還在");

    await phone.locator("#brand-home-link").click();
    await home(phone).waitFor();
    await shot(phone, "h4-peek-phone");
    await phone.evaluate(() => document.getElementById("faq").scrollIntoView());
    await phone.waitForFunction(() => document.scrollingElement.scrollTop > 500, null, { timeout: 4000 });
    await back(phone).click();
    await phone.locator("#chat-timeline").getByText("第二句").waitFor();
    await pc.locator(".contact-row").first().click();
    await phone.locator("#composer-input").fill("第三句");
    await phone.locator("#btn-send-note").click();
    await pc.locator("#chat-timeline").getByText("第三句").waitFor();
    pass("H-3. 訪客看完首頁回來，對話還在、還能繼續聊");

    const ios = (app) => `Mozilla/5.0 (iPhone; CPU iPhone OS 27_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) ${app}`;
    for (const [name, app, shown] of [
      ["Threads", "Mobile/24B156 Barcelona 458.0.0.33.128 (iPhone18,1; iOS 27_2_1; zh_TW)", true],
      ["Instagram", "Mobile/24B156 Instagram 458.0.0.33.128 (iPhone18,1; iOS 27_2_1; zh_TW)", true],
      ["Safari", "Version/27.2 Mobile/24B156 Safari/604.1", false]
    ]) {
      const p = await device({ ...small, userAgent: ios(app) });
      await p.goto(`${BASE}/#get`);
      await p.waitForFunction(() => /^領 #\d{3}$/.test(document.getElementById("btn-submit-register").textContent));
      assert.equal(await p.locator("#inapp-notice").isVisible(), shown, `${name} 的「請改用瀏覽器」提示`);
      if (name === "Threads") await shot(p, "h5-threads-inapp");
      await p.context().close();
    }
    pass("H-6. Threads、IG 內建瀏覽器領號會提醒換瀏覽器，Safari 不會");

    const android = (app) => `Mozilla/5.0 (Linux; Android 16; SM-S931B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/146.0.0.0 Mobile Safari/537.36 ${app}`;
    const fbIos = ios("Mobile/24B156 [FBAN/FBIOS;FBAV/540.0.0.30.70;FBDV/iPhone18,1]");
    const tags = "?utm_source=fb&utm_medium=paid&utm_campaign=tcq0111a";
    for (const [name, userAgent, label, jump] of [
      ["Android FB", android("[FB_IAB/FB4A;FBAV/540.0.0.30.70;]"), "用 Chrome 開啟", `intent://${new URL(BASE).host}/${tags}#get#Intent;scheme=https;package=com.android.chrome;end`],
      ["Android LINE", android("Line/16.1.0/IAB"), "用瀏覽器開啟", `${BASE}/${tags}&openExternalBrowser=1#get`],
      ["iPhone FB", fbIos, null, null]
    ]) {
      const p = await device({ ...small, userAgent });
      await p.addInitScript(() => {
        globalThis.copied = [];
        Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t) => void globalThis.copied.push(t) } });
      });
      await p.goto(`${BASE}/${tags}&fbclid=abc#get`);
      await p.locator("#inapp-notice").waitFor();
      await p.locator("#btn-inapp-copy").click();
      assert.deepEqual(await p.evaluate(() => globalThis.copied), [`${BASE}/${tags}#get`], `${name} 複製的網址`);
      const open = p.locator("#btn-inapp-open");
      assert.equal(await open.isVisible(), Boolean(label), `${name} 的開啟按鈕`);
      if (label) {
        assert.equal(await open.textContent(), label);
        if (name === "Android FB") await shot(p, "h7-android-fb");
        const cdp = await p.context().newCDPSession(p);
        await cdp.send("Page.enable");
        const asked = new Promise((r) => cdp.on("Page.frameRequestedNavigation", (e) => r(e.url)));
        await open.click();
        assert.equal(await asked, jump, `${name} 跳轉的網址`);
      }
      await p.context().close();
    }
    pass("H-7. 複製與跳轉的網址都帶著廣告標記、去掉 fbclid；Android 的 FB 有「用 Chrome 開啟」");

    const visitor = await device(small);
    await visitor.goto(BASE);
    await visitor.locator("#link-footer-contact").click();
    await visitor.locator("#composer-input").waitFor();
    await visitor.locator("#chat-peer-uin", { hasText: "100" }).waitFor();
    assert.equal(await visitor.locator(".chat-human-contact a").getAttribute("href"), "mailto:hello@satsumacreative.tw");
    await pc.locator("#brand-home-link").click();
    await pc.locator("#link-footer-contact").click();
    await pc.locator("#drawer-title", { hasText: "#100" }).waitFor();
    await phone.locator("#brand-home-link").click();
    const [tab] = await Promise.all([phone.context().waitForEvent("page"), phone.locator("#link-footer-contact").click()]);
    await tab.locator("#composer-input").waitFor();
    await back(phone).click();
    await phone.locator("#chat-timeline").getByText("第三句").waitFor();
    pass("H-4. 「聯絡與回報」開 #100 客服；訪客原本的對話不會被蓋掉");

    for (const [name, opts] of [["h5-article-pc", {}], ["h6-article-phone", small]]) {
      const page = await device(opts);
      await page.goto(`${BASE}/chat-without-adding-friends/`);
      await page.locator("h1").waitFor();
      await shot(page, name);
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
    }
    pass("H-5. 說明文章桌機與手機沒有溢出");
    assert.deepEqual(errors, []);
    console.log("\n✅ 首頁往返全部通過\n");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("首頁往返測試未通過：", err, errors);
  process.exit(1);
});
