#!/usr/bin/env node
/**
 * TCQ — 搜尋收錄設定與人次統計（真瀏覽器，不會真的送到 Google）
 * 把 https://tcq.tw 轉接到本機測試伺服器，因為統計只在正式網域才送。
 */

/* global document */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const BASE = process.env.TCQ_URL;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pass = (name) => console.log(`[PASS] ${name}`);

async function main() {
  assert.ok(BASE, "需要 TCQ_URL");
  const get = async (path) => {
    const res = await fetch(BASE + path);
    return { res, html: await res.text() };
  };
  for (const [path, url] of [["/", "https://tcq.tw/"], ["/sdk/", "https://tcq.tw/sdk/"], ["/chat-without-adding-friends/", "https://tcq.tw/chat-without-adding-friends/"]]) {
    const { res, html } = await get(path);
    assert.equal(res.headers.get("x-robots-tag"), null);
    assert.ok(res.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`), `${path} canonical`);
    assert.ok((await get("/sitemap.xml")).html.includes(`<loc>${url}</loc>`));
  }
  for (const path of ["/100", "/355", "/no-such-page"]) {
    const { res, html } = await get(path);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-robots-tag"), "noindex", path);
    assert.ok(!html.includes('rel="canonical"'), path);
  }
  const embed = (await get("/embed/101")).html;
  assert.ok(embed.includes('content="noindex"') && !embed.includes('rel="canonical"'));
  JSON.parse((await get("/")).html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)[1]);
  assert.match((await get("/robots.txt")).html, /Sitemap: https:\/\/tcq\.tw\/sitemap\.xml/);
  pass("S-1. 首頁與 SDK 可收錄；號碼頁、客服視窗、不存在的路徑不收錄");

  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  const hits = [];
  const problems = [];
  const open = async (path, { dnt = false } = {}) => {
    const ctx = await browser.newContext({ serviceWorkers: "block" });
    if (dnt) await ctx.addInitScript(() => Object.defineProperty(navigator, "globalPrivacyControl", { value: true }));
    await ctx.route("https://tcq.tw/**", async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const res = await fetch(BASE + u.pathname + u.search, { method: req.method(), headers: { "content-type": "application/json" }, body: req.postData() || undefined });
      await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: Buffer.from(await res.arrayBuffer()) });
    });
    await ctx.route("https://www.google-analytics.com/**", (route) => {
      hits.push(new URL(route.request().url()).searchParams);
      return route.fulfill({ status: 204 });
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(20000);
    page.on("console", (m) => /google|Content Security/i.test(m.text()) && problems.push(m.text()));
    page.on("request", (r) => /googletagmanager/.test(r.url()) && problems.push(r.url()));
    await page.goto(`https://tcq.tw${path}`);
    await sleep(1200);
    return page;
  };

  try {
    const page = await open("/?utm_source=threads&secret=abc#get");
    assert.equal(hits.length, 1);
    assert.equal(hits[0].get("en"), "page_view");
    assert.equal(hits[0].get("dl"), "https://tcq.tw/?utm_source=threads");
    await page.waitForFunction(() => /^領 #\d{3}$/.test(document.getElementById("btn-submit-register").textContent));
    await page.locator("#btn-submit-register").click();
    await page.locator("#drawer-title", { hasText: "領到了" }).waitFor();
    await sleep(500);
    const uin = (await page.locator("#self-uin-badge").textContent()).replace("#", "").trim();
    assert.deepEqual(hits.map((h) => h.get("en")), ["page_view", "sign_up"]);
    assert.ok(!hits[1].get("dl").includes(uin) && !hits[1].get("dt").includes(uin), "不能帶號碼");
    assert.equal(hits[0].get("cid"), hits[1].get("cid"));
    pass("S-2. 首頁與領號成功各記一次，不帶號碼與其他網址參數");

    hits.length = 0;
    await open(`/${uin}`);
    await open("/embed/101");
    await open("/", { dnt: true });
    assert.equal(hits.length, 0, "號碼頁、客服視窗、不要追蹤都不能送");
    await open("/sdk/");
    await open("/chat-without-adding-friends/");
    assert.deepEqual(hits.map((h) => h.get("dl")), ["https://tcq.tw/sdk/", "https://tcq.tw/chat-without-adding-friends/"]);
    assert.deepEqual(problems, []);
    pass("S-3. 號碼頁、客服視窗、開了不要追蹤都不送，也沒載入 Google 程式");
    console.log("\n✅ 收錄與統計全部通過\n");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("收錄與統計測試未通過：", err);
  process.exit(1);
});
