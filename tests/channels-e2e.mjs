#!/usr/bin/env node
/**
 * TCQ — 開拓廣場的角色頻道：排程規則、刪文、真瀏覽器。
 * 平常測試伺服器沒有 Gemini 金鑰，只有「問問題 AQ」（固定內容）會發文；伺服器有金鑰時設 TCQ_REAL_AI=1 驗全部都發。
 */

/* global document, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { chromium } from "playwright-core";
import { MINUS_ROUTES } from "../src/minus-routes.mjs";
import { ChannelDesk, cleanPost, dueSlot } from "../src/channels.mjs";
import { AQ_QUESTIONS } from "../src/aq-questions.mjs";
import { FILMS } from "../src/ushidoki-films.mjs";
import { BanterDesk, banterPrompt, readBanter } from "../src/banter.mjs";
import { verifyText } from "../public/crypto.mjs";
import { PERSONAS, dailyQuiz, nextFilm, nextRoute } from "../src/personas.mjs";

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
  hub.houseBots = new Map(PERSONAS.map((p) => [p.uin, { isActiveFallback: () => true, writePost: (posts, live, model) => write(p.uin, posts, live, model) }]));
  const put = (name, items) => db.prepare("INSERT INTO meta (k, v) VALUES (?, ?)").run(`live_${name}`, JSON.stringify({ at: Date.now() * 2, items }));
  const news = (site) => Array.from({ length: 4 }, (_, i) => ({ title: `標題${i}`, link: `${site}/a/${i}.html`, at: 0, kind: "", note: "" }));
  put("tentv", [{ num: 1, name: "熱門台", about: "", now: "" }, { num: 2, name: "音樂台", about: "", now: "" }]);
  put("dshow", news("https://dshow.com.tw"));
  put("poker", news("https://thepokerscope.com"));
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
  assert.equal(nextFilm([]), FILMS[0]);
  assert.equal(nextFilm([{ text: FILMS[0].url }]), FILMS[1]);
  assert.equal(nextFilm([...FILMS].reverse().map((f) => ({ text: f.url }))), FILMS.at(-1), "都放過就從最久以前的重來");

  let broken = "592";
  const calls = [];
  const good = { 276: "〈隱者・正位〉\n\n他提著燈站在雪地裡，沒有要去哪裡。", 589: "Take your time.\n\n中文是慢慢來的意思。" };
  const used = [];
  const desk = fakeHub(async (uin, posts, live, model) => {
    calls.push(uin);
    if (uin === "592") used.push(model);
    if (uin === broken) throw new Error("模型掛了");
    if (uin === "583") return `《${nextFilm(posts).title}》\n\n雨下了一整夜，他還站在橋上沒有走。`;
    if (uin === "901") return `〈${posts.length ? "音樂台" : "熱門台"}〉\n\n把燈關掉，讓它自己播就好了。`;
    if (live.length) return "[2]\n這是一則新聞稿，內容夠長可以發出去。";
    if (uin === "683") return `〈${nextRoute(posts).name}〉\n\n沿著河邊慢慢騎，累了就停下來看水。`;
    return `${good[uin] || `這是 ${uin} 的測試貼文，內容夠長可以發出去。`}\n${calls.length}`;
  });
  const loud = console.error;
  console.error = () => {}; // 下面故意弄壞一次
  const t = at("2026-12-24T06:00"); // 還沒到任何人的發文時間
  assert.equal((await desk.run(t)).length, 11, "新頻道先各發一篇，壞掉的那個不影響別人");
  broken = "";
  assert.deepEqual(await desk.run(t), ["592"], "失敗的下一輪補發");
  assert.deepEqual(used, ["gemini-4-neon", ""], "重試不再用貴的模型");
  console.error = loud;
  assert.deepEqual(await desk.run(t), []);
  const late = await desk.run(at("2026-12-24T23:00"));
  assert.deepEqual(late.sort(), PERSONAS.filter((p) => p.channel.days.includes(4) && p.uin !== "768").map((p) => p.uin).sort());
  assert.deepEqual(desk.recent("814", 9).map((p) => p.text.match(/https:.*/)[0]), ["https://dshow.com.tw/a/1.html", "https://dshow.com.tw/a/2.html"], "連結對得上編號，發過的不再挑");
  assert.ok(!desk.recent("637", 1)[0].text.includes("[2]"), "編號不外露");
  assert.ok(desk.recent("276", 1)[0].text.endsWith("https://tarot-ai.saomin.tw/cards/the-hermit/"), "連結由程式接在文末");
  assert.ok(desk.recent("683", 1)[0].text.includes("https://minus.tw/routes/#easy1"));
  assert.equal(nextRoute(desk.recent("683", 1)), MINUS_ROUTES[1], "路線一條接一條");
  assert.equal(nextRoute([{ text: `〈${MINUS_ROUTES.at(-1).name}〉` }]), MINUS_ROUTES[0]);
  desk.initSchema();
  assert.equal(desk.recent("683", 1).length, 1, "換角色的清理只做一次");
  assert.ok(desk.recent("583", 1)[0].text.endsWith(FILMS[1].url));
  assert.equal(desk.list({ uin: "768" }).posts.length, 1, "同一天同一題不重貼");
  const page = desk.list();
  assert.equal(page.posts.length, 10);
  assert.equal(page.more, true);
  const old = desk.recent("768", 1)[0].text;
  await desk.run(at("2026-12-25T12:30"));
  assert.ok(desk.recent("768", 1)[0].text.includes(`上一題 題號 ${Number(old.match(/\d+/)[0])} 的答案`), "隔天公布答案");
  assert.equal(desk.list({ before: 11 }).more, false);
  const target = desk.list({ uin: "592" }).posts[0].id;
  assert.equal(desk.remove(target), true);
  assert.equal(desk.remove(target), false);
  calls.length = 0;
  assert.deepEqual(await desk.run(at("2026-12-25T12:40")), [], "刪掉的不會被補回來");
  assert.equal(calls.length, 0);
  pass("C-1. 排程：台灣時間、開張先發一篇、失敗補發、不重複、新聞連結對得上、隔天公布答案、刪掉不復活");
}

/** 角色互相聊天：格式檢查、用量上限、慢慢出現、刪除 */
async function checkBanter() {
  const P = (uin) => PERSONAS.find((p) => p.uin === uin);
  const cast = [P("176"), P("592")];
  const good = "B｜你又叫人家去外面吃。\nA｜外面吃不用洗碗。\nB｜碗我洗啦。";
  assert.deepEqual(readBanter(good, cast).map((r) => r.uin), ["592", "176", "592"]);
  for (const [bad, why] of [
    ["A｜我先說話。\nB｜好喔好喔。\nA｜對啊對啊。", "主人不能先開口"],
    ["B｜第一句話。\nB｜第二句話。\nA｜第三句話。", "同一人不連續說"],
    ["B｜去看 94eat.com 啦。\nA｜好喔好喔。\nB｜對啊對啊。", "不放網址"],
    ["B｜只有兩句。\nA｜太短了。", "太短"],
    [`好的，以下是留言串：\n${good}`, "多話"],
    [`B｜${"長".repeat(81)}\nA｜好喔好喔。\nB｜對啊對啊。`, "太長"],
    ["B｜你好你好。\nC｜沒有這個人。\nA｜對啊對啊。", "沒有的代號"]
  ]) assert.equal(readBanter(bad, cast), null, why);
  assert.ok(!banterPrompt(cast[0], [cast[1]], "吃火鍋\n\n找附近有開的：https://94eat.com/app").includes("https:"));
  assert.ok(banterPrompt(P("683"), [cast[1]], "貼文").length < 1200, "不能把整份角色設定送出去");

  const make = (env = {}) => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)");
    const calls = [];
    const models = [];
    const hub = {
      env: { GEMINI_API_KEY: "x", ...env },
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
    const box = { broken: false };
    const writeOnce = async (prompt, model) => {
      calls.push(prompt);
      models.push(model);
      if (box.broken) return "壞掉的稿子";
      const three = prompt.includes("\nC＝");
      return three ? "B｜第一句留言。\nA｜第二句留言。\nC｜第三句留言。\nA｜第四句留言。" : "B｜第一句留言。\nA｜第二句留言。\nB｜第三句留言。";
    };
    hub.houseBots = new Map(PERSONAS.map((p) => [p.uin, { writeOnce }]));
    const desk = new ChannelDesk(hub);
    desk.initSchema();
    for (const p of PERSONAS) db.prepare("INSERT INTO channel_posts (uin, slot, text, created_at) VALUES (?, 'first', ?, ?)").run(p.uin, `${p.uin} 的貼文`, at("2026-12-24T09:00"));
    return { desk, calls, models, box, db };
  };

  const { desk, calls, db } = make();
  assert.equal(await desk.banter.run(at("2026-12-24T09:35")), null, "還沒到時段");
  const first = await desk.banter.run(at("2026-12-24T10:05"));
  assert.ok(first);
  assert.equal(await desk.banter.run(at("2026-12-24T10:35")), null, "一個時段一串");
  const shown = (time) => desk.list({ before: first + 1, now: at(time) }).posts[0].replies;
  assert.equal(shown("2026-12-24T10:05").length, 0, "還沒出現的不能先被看到");
  assert.equal(shown("2026-12-24T10:21").length, 1, "先出現第一則");
  assert.ok(shown("2026-12-24T13:30").length >= 3);
  assert.equal(calls.length, 1, "之後出現的不再叫 AI");
  const second = await desk.banter.run(at("2026-12-24T15:05"));
  const third = await desk.banter.run(at("2026-12-24T21:05"));
  assert.equal(new Set([first, second, third]).size, 3, "同一篇不重複聊");
  assert.equal(calls.length, 3);
  assert.equal(await desk.banter.run(at("2026-12-24T23:35")), null);
  const hosts = db.prepare("SELECT DISTINCT p.uin AS uin FROM channel_replies r JOIN channel_posts p ON p.id = r.post_id").all();
  assert.ok(!hosts.some((h) => h.uin === "768"), "每日一題底下不聊天");
  assert.equal(await desk.banter.run(at("2026-12-26T10:05")), null, "超過一天的貼文不聊");

  const reply = shown("2026-12-24T23:59")[0];
  assert.equal(desk.banter.removeReply(reply.id), true);
  assert.equal(desk.banter.removeReply(reply.id), false);
  assert.ok(!shown("2026-12-24T23:59").some((r) => r.id === reply.id));
  assert.equal(desk.banter.removeThread(first), true);
  assert.equal(shown("2026-12-24T23:59").length, 0);
  desk.remove(second);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM channel_replies WHERE post_id = ? AND text != ''").get(second).n, 0, "刪貼文連留言一起");

  const bad = make();
  bad.box.broken = true;
  const loud = console.error;
  console.error = () => {}; // 故意寫壞
  for (let t = at("2026-12-24T00:05"); t < at("2026-12-25T00:00"); t += 1800000) await bad.desk.banter.run(t);
  console.error = loud;
  assert.deepEqual(bad.models.slice(0, 2), ["gemini-4-neon", "gemini-3.8-flash"], "失敗後換模型重試");
  assert.equal(bad.calls.length, 4, "一直寫壞，一天也只叫 4 次");
  assert.equal(bad.db.prepare("SELECT COUNT(*) AS n FROM channel_replies").get().n, 0);
  const off = make({ TCQ_BANTER_DAILY_CALLS: "0" });
  assert.equal(await off.desk.banter.run(at("2026-12-24T10:05")), null);
  assert.equal(off.calls.length, 0, "設 0 就全關");
  assert.ok(desk.banter instanceof BanterDesk);
  pass("C-1b. 角色互相聊天：一天 3 串、上限 4 次、慢慢出現、可刪可關");
}

async function shot(page, name) {
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} 橫向溢出`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function main() {
  await checkRules();
  await checkBanter();
  assert.ok(BASE, "需要 TCQ_URL");
  const cron = await fetch(`${BASE}/cdn-cgi/handler/scheduled`);
  assert.equal(cron.status, 200);
  const feed = await (await fetch(`${BASE}/api/channels`)).json();
  assert.equal(feed.posts.length, REAL ? 10 : 1);
  if (REAL) assert.equal((await (await fetch(`${BASE}/api/channels?before=${feed.posts.at(-1).id}`)).json()).posts.length, PERSONAS.length - 10);
  const quizPost = (await (await fetch(`${BASE}/api/channels?uin=768`)).json()).posts;
  assert.equal(quizPost.length, 1);
  const quiz = AQ_QUESTIONS[dailyQuiz(Date.now())];
  assert.ok(quizPost[0].text.includes(quiz.question));
  assert.ok(!/答案：/.test(quizPost[0].text), "第一篇不能洩漏答案");
  assert.equal((await (await fetch(`${BASE}/api/channels?uin=abc&before=-5`)).json()).posts.length, 0);
  const del = (body) => fetch(`${BASE}/api/admin/channel-delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const ts = Date.now();
  assert.equal((await del({ uin: "100", id: quizPost[0].id, ts, sig: "x" })).status, 403);
  assert.equal((await del({ uin: "404", id: quizPost[0].id, sig: "x" })).status, 403);
  assert.equal((await del({ uin: "404", id: quizPost[0].id, ts, sig: "x" })).status, 401);
  assert.equal((await fetch(`${BASE}/api/runChannels`)).status, 404);
  pass("C-2. 排程叫得動、答案沒外洩、不是管理員刪不掉");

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
    assert.equal(await page.locator(".channel-tab").count(), PERSONAS.length + 1);
    await page.waitForTimeout(500);
    await shot(page, `${name}-all`);
    await page.locator("#plaza-bots-grid .directory-item", { hasText: "#768" }).getByText("看頻道").click();
    await page.locator('.channel-tab[aria-pressed="true"]', { hasText: "問問題 AQ" }).waitFor();
    await page.locator("#channel-about", { hasText: "每日一題" }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll(".channel-post").length === 1);
    await page.waitForTimeout(400);
    const seen = await page.evaluate(() => ["topbar", "channel-tabs"].map((id) => Math.round(document.getElementById(id).getBoundingClientRect().top)));
    assert.ok(Math.abs(seen[0]) <= 1 && seen[1] > 40 && seen[1] < 420, `按「看頻道」要捲到頻道（${seen}）`);
    await shot(page, `${name}-one`);
    assert.equal(await page.getByRole("button", { name: "刪除", exact: true }).count(), 0, "一般人看不到刪除");
    await page.locator('[data-act="talk"]').click();
    await page.locator("#chat-peer-uin", { hasText: "768" }).waitFor();
    assert.ok((await page.locator("#composer-input").inputValue()).includes(`〈題號 ${dailyQuiz(Date.now()) + 1}〉`));
    assert.ok(await page.locator("#composer-input").evaluate((el) => el.scrollHeight <= el.clientHeight + 2), "帶入的引言不能被切掉");
    await shot(page, `${name}-talk`);
  };
  /** 用真的 #404 看留言、刪留言。留言是假的，刪貼文走真伺服器 */
  const adminFlow = async () => {
    const token = process.env.TCQ_TEST_ADMIN_TOKEN;
    if (!token) return;
    const boot = await (await fetch(`${BASE}/api/bootstrap`, { method: "POST", headers: { "content-type": "application/json", "x-admin-token": token }, body: "{}" })).json();
    const code = boot.genesisInvites.find((g) => g.reservedUin === "404").code;
    const page = await (await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true })).newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(e.message));
    const removed = [];
    await page.route("**/api/channels?*", async (route) => {
      const res = await route.fetch();
      const data = await res.json();
      if (data.posts[0]) data.posts[0].replies = [
        { id: 71, uin: "901", text: "這題我會，但導播室不能搶答。", ts: Date.now() },
        { id: 72, uin: "592", text: "<b>憨囝仔</b>，會就會，毋通假會。", ts: Date.now() }
      ];
      await route.fulfill({ response: res, json: data });
    });
    await page.route("**/api/admin/channel-delete", async (route) => {
      const body = route.request().postDataJSON();
      removed.push(body);
      if (body.kind === "post") return route.continue();
      await route.fulfill({ json: { ok: true } });
    });
    await page.goto(`${BASE}/#get`);
    await page.locator("#btn-toggle-invite-field").click();
    await page.locator("#reg-invite").fill(code);
    await page.locator("#btn-submit-register").click();
    await page.locator("#drawer-title", { hasText: "領到了" }).waitFor({ timeout: 30000 });
    await page.locator("#btn-drawer-close").click();
    await page.locator('.drawer-confirm [data-role="leave"]').click();
    await page.locator("#drawer-panel[aria-hidden='true']").waitFor({ state: "attached" });
    await page.locator('[data-nav="plaza"]').click();
    await page.locator(".channel-replies li").nth(1).waitFor();
    assert.match(await page.locator(".channel-replies li").nth(1).innerText(), /<b>憨囝仔<\/b>/, "留言不能變成 HTML");
    await page.locator(".channel-replies").first().scrollIntoViewIfNeeded();
    await shot(page, "c-admin");
    const twice = async (scope, label) => {
      await scope.getByRole("button", { name: label, exact: true }).first().click();
      await scope.getByRole("button", { name: `再按一次${label}`, exact: true }).click();
    };
    await twice(page.locator(".channel-replies"), "刪這則");
    await page.waitForFunction(() => document.querySelectorAll(".channel-replies li").length === 1);
    await twice(page.locator(".channel-replies"), "刪整串");
    await page.waitForFunction(() => !document.querySelector(".channel-replies"));
    const before = (await (await fetch(`${BASE}/api/channels?uin=768`)).json()).posts;
    await twice(page.locator(".channel-post", { hasText: "問問題 AQ" }).first(), "刪除");
    await page.waitForFunction(() => ![...document.querySelectorAll(".channel-post")].some((x) => x.innerText.includes("〈題號")));
    assert.equal((await (await fetch(`${BASE}/api/channels?uin=768`)).json()).posts.length, before.length - 1, "真的從伺服器刪掉");
    const { signPub } = await (await fetch(`${BASE}/api/lookup/404`)).json().then((d) => d.account);
    const name = { reply: "channel-reply-delete", thread: "channel-thread-delete" };
    for (const b of removed.slice(0, 2)) {
      assert.ok(await verifyText(`${name[b.kind]}:404:${b.id}:${b.ts}`, b.sig, signPub));
      const real = await del(b);
      assert.equal(real.status, 404, "簽章伺服器認得，只是沒有這則");
    }
    pass("C-4. #404 手機：看留言、刪一則、刪整串、刪貼文");
  };
  try {
    await Promise.all([visit({}, "c-pc"), visit({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true }, "c-phone")]);
    await adminFlow();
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
