#!/usr/bin/env node
/**
 * TCQ — 開拓廣場的角色頻道：排程規則、刪文、真瀏覽器。
 * 平常測試伺服器沒有 Gemini 金鑰，只有「湯主」（固定內容）會發文；伺服器有金鑰時設 TCQ_REAL_AI=1 驗十個都發。
 */

/* global document, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright-core";
import { MINUS_ROUTES } from "../src/minus-routes.mjs";
import { ChannelDesk, cleanPost, dueSlot } from "../src/channels.mjs";
import { PERSONAS, currentSoup, nextEpisode, nextRoute } from "../src/personas.mjs";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const REAL = process.env.TCQ_REAL_AI === "1";
const errors = [];
const pass = (name) => console.log(`[PASS] ${name}`);
const at = (s) => Date.parse(`${s}:00+08:00`);

function fakeHub(write) {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
  const hub = {
    env: { GEMINI_API_KEY: "x" },
    sql: {
      exec(q, ...a) {
        if (/^\s*SELECT/.test(q)) {
          const rows = db.prepare(q).all(...a);
          return { toArray: () => rows };
        }
        if (a.length) db.prepare(q).run(...a);
        else db.exec(q);
        return { toArray: () => [] };
      }
    }
  };
  hub.houseBots = new Map(PERSONAS.map((p) => [p.uin, { isActiveFallback: () => true, writePost: (posts) => write(p.uin, posts) }]));
  const desk = new ChannelDesk(hub);
  desk.initSchema();
  return desk;
}

async function checkRules() {
  const ch = { days: [1, 4], time: "19:00" };
  assert.equal(dueSlot(ch, at("2026-12-24T18:59")), null);
  assert.equal(dueSlot(ch, at("2026-12-24T19:00")), "2026-12-24");
  assert.equal(dueSlot(ch, at("2026-12-25T19:00")), null);
  assert.equal(dueSlot({ days: [4], time: "07:30" }, at("2026-12-24T07:40")), "2026-12-24", "早上八點前也要算台灣的日期");
  assert.equal(cleanPost("**今天**的風很大，圍巾記得圍好再出門。"), "今天的風很大，圍巾記得圍好再出門。");
  assert.equal(cleanPost("短"), null);
  assert.equal(cleanPost("這篇文章有網址 https://example.com 不可以發"), null);
  assert.equal(nextEpisode([]), 1);
  assert.equal(nextEpisode([{ text: "《甲》第3回" }]), 4);
  assert.equal(nextEpisode([{ text: "《甲》第7回" }]), 1);

  let broken = "592";
  const calls = [];
  const good = { 276: "〈隱者・正位〉\n\n他提著燈站在雪地裡，沒有要去哪裡。", 589: "Take your time.\n\n中文是慢慢來的意思。" };
  const desk = fakeHub(async (uin, posts) => {
    calls.push(uin);
    if (uin === broken) throw new Error("模型掛了");
    if (uin === "583") return `《測試》第${nextEpisode(posts)}回\n\n雨下了一整夜，他還站在橋上沒有走。`;
    if (uin === "683") return `〈${nextRoute(posts).name}〉\n\n沿著河邊慢慢騎，累了就停下來看水。`;
    return `${good[uin] || `這是 ${uin} 的測試貼文，內容夠長可以發出去。`}\n${calls.length}`;
  });
  const loud = console.error;
  console.error = () => {}; // 下面故意弄壞一次
  const t = at("2026-12-24T06:00"); // 還沒到任何人的發文時間
  assert.equal((await desk.run(t)).length, 9, "新頻道先各發一篇，壞掉的那個不影響別人");
  broken = "";
  assert.deepEqual(await desk.run(t), ["592"], "失敗的下一輪補發");
  console.error = loud;
  assert.deepEqual(await desk.run(t), []);
  assert.deepEqual((await desk.run(at("2026-12-24T23:00"))).sort(), ["276", "583", "592", "901"].filter((u) => PERSONAS.find((p) => p.uin === u).channel.days.includes(4)).sort());
  assert.ok(desk.recent("276", 1)[0].text.endsWith("https://tarot-ai.saomin.tw/cards/the-hermit/"), "連結由程式接在文末");
  assert.ok(desk.recent("683", 1)[0].text.includes("https://minus.tw/routes/#easy1"));
  assert.equal(nextRoute(desk.recent("683", 1)), MINUS_ROUTES[1], "路線一條接一條");
  assert.equal(nextRoute([{ text: `〈${MINUS_ROUTES.at(-1).name}〉` }]), MINUS_ROUTES[0]);
  desk.initSchema();
  assert.equal(desk.recent("683", 1).length, 1, "換角色的清理只做一次");
  assert.match(desk.recent("583", 1)[0].text, /第2回/);
  assert.equal(desk.list({ uin: "768" }).posts.length, 1, "同一題海龜湯不重貼");
  const page = desk.list();
  assert.equal(page.posts.length, 10);
  assert.equal(page.more, true);
  assert.equal(desk.list({ before: page.posts.at(-1).id }).more, false);
  const target = desk.list({ uin: "592" }).posts[0].id;
  assert.equal(desk.remove(target), true);
  assert.equal(desk.remove(target), false);
  calls.length = 0;
  assert.deepEqual(await desk.run(at("2026-12-24T23:30")), [], "刪掉的不會被補回來");
  assert.equal(calls.length, 0);
  pass("C-1. 排程：台灣時間、開張先發一篇、失敗補發、不重複、連載接得上、刪掉不復活");
}

async function shot(page, name) {
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} 橫向溢出`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function main() {
  await checkRules();
  assert.ok(BASE, "需要 TCQ_URL");
  const cron = await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.equal(cron.status, 200);
  const feed = await (await fetch(`${BASE}/api/channels`)).json();
  assert.equal(feed.posts.length, REAL ? 10 : 1);
  const soup = (await (await fetch(`${BASE}/api/channels?uin=768`)).json()).posts;
  assert.equal(soup.length, 1);
  assert.ok(soup[0].text.includes(currentSoup().surface));
  assert.ok(!soup[0].text.includes(currentSoup().truth), "頻道不能洩漏湯底");
  assert.equal((await (await fetch(`${BASE}/api/channels?uin=abc&before=-5`)).json()).posts.length, 0);
  const del = (body) => fetch(`${BASE}/api/admin/channel-delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const ts = Date.now();
  assert.equal((await del({ uin: "100", id: soup[0].id, ts, sig: "x" })).status, 403);
  assert.equal((await del({ uin: "404", id: soup[0].id, sig: "x" })).status, 403);
  assert.equal((await del({ uin: "404", id: soup[0].id, ts, sig: "x" })).status, 401);
  assert.equal((await fetch(`${BASE}/api/runChannels`)).status, 404);
  pass("C-2. 排程叫得動、湯底沒外洩、不是管理員刪不掉");

  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  const visit = async (opts, name) => {
    const page = await (await browser.newContext(opts)).newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${BASE}/#get`);
    await page.waitForFunction(() => /^領 #\d{3}$/.test(document.getElementById("btn-submit-register").textContent));
    await page.locator("#btn-submit-register").click();
    await page.locator("#drawer-title", { hasText: "領到了" }).waitFor({ timeout: 30000 });
    await page.locator("#btn-drawer-close").click();
    await page.locator('.drawer-confirm [data-role="leave"]').click();
    await page.locator("#drawer-panel[aria-hidden='true']").waitFor({ state: "attached" });
    await page.locator('[data-nav="plaza"]').click();
    await page.locator(".channel-post").first().waitFor();
    assert.equal(await page.locator(".channel-tab").count(), 11);
    await page.waitForTimeout(500);
    await shot(page, `${name}-all`);
    await page.locator("#plaza-bots-grid .directory-item", { hasText: "#768" }).getByText("看頻道").click();
    await page.locator('.channel-tab[aria-pressed="true"]', { hasText: "湯主" }).waitFor();
    await page.locator("#channel-about", { hasText: "今晚的湯" }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".channel-post").length === 1);
    await page.waitForTimeout(400);
    const seen = await page.evaluate(() => ["topbar", "channel-tabs"].map((id) => Math.round(document.getElementById(id).getBoundingClientRect().top)));
    assert.ok(Math.abs(seen[0]) <= 1 && seen[1] > 40 && seen[1] < 420, `按「看頻道」要捲到頻道（${seen}）`);
    await shot(page, `${name}-one`);
    assert.equal(await page.getByRole("button", { name: "刪除", exact: true }).count(), 0, "一般人看不到刪除");
    await page.locator('[data-act="talk"]').click();
    await page.locator("#chat-peer-uin", { hasText: "768" }).waitFor();
    assert.ok((await page.locator("#composer-input").inputValue()).includes(`〈${currentSoup().title}〉`));
    assert.ok(await page.locator("#composer-input").evaluate((el) => el.scrollHeight <= el.clientHeight + 2), "帶入的引言不能被切掉");
    await shot(page, `${name}-talk`);
  };
  try {
    await Promise.all([visit({}, "c-pc"), visit({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true }, "c-phone")]);
    assert.deepEqual(errors, []);
    pass("C-3. 桌機與手機：看全部、只看一個頻道、從貼文接著聊");
    console.log("\n✅ 角色頻道全部通過\n");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("角色頻道測試未通過：", err, errors);
  process.exit(1);
});
