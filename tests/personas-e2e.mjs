#!/usr/bin/env node
/**
 * TCQ — 官方 AI 角色：人設檔檢查＋真瀏覽器（訪客手機、已領號電腦）。
 * 平常測試伺服器沒有 Gemini 金鑰，只驗到「有回應」；伺服器有金鑰時設 TCQ_REAL_AI=1，會多驗閒置後還記得前文。
 */

/* global document, innerWidth */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { CONCIERGE_TWIN, PersonaBot, readClientContext } from "../src/builtin-bot.mjs";
import { AQ_QUESTIONS } from "../src/aq-questions.mjs";
import { loadLive, readBoard, readFeed } from "../src/live-source.mjs";
import { PERSONAS, SIDE_PERSONAS, dailyQuiz, drawTarot, drawnCards, quizState } from "../src/personas.mjs";
import { RELATIVE_TAROT } from "../src/relative-tarot.mjs";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const REAL = process.env.TCQ_REAL_AI === "1";
const errors = [];
const pass = (name) => console.log(`[PASS] ${name}`);
const byNick = (nick) => PERSONAS.find((p) => p.profile.nick === nick);

function checkSpecs() {
  assert.equal(PERSONAS.length, 12);
  assert.equal(new Set(PERSONAS.map((p) => p.uin)).size, 12);
  for (const p of PERSONAS) {
    assert.match(p.uin, /^[1-9]\d{2}$/);
    assert.ok(!["100", "101", "404"].includes(p.uin));
    assert.ok(p.profile.starters.length >= 3);
    assert.match(p.systemPrompt([{ role: "user", text: "嗨" }]), /1925/);
  }
  for (const p of SIDE_PERSONAS) {
    assert.ok(!PERSONAS.some((x) => x.uin === p.uin));
    assert.ok(p.profile.unlisted && !p.profile.channel);
    assert.match(p.systemPrompt([{ role: "user", text: "嗨" }]), /1925/);
  }
  const twin = CONCIERGE_TWIN.systemPrompt();
  assert.ok(/1925/.test(twin) && twin.includes("門牌 #680") && !twin.includes("#100"), "客服分身要認得自己的號碼");
  assert.ok(CONCIERGE_TWIN.profile.unlisted && ![...PERSONAS, ...SIDE_PERSONAS].some((p) => p.uin === CONCIERGE_TWIN.uin));
  assert.equal(RELATIVE_TAROT.length, 78);
  assert.equal(new Set(drawTarot(3).map((d) => d.card.name)).size, 3);
  const old = drawnCards([
    { role: "assistant", text: "第一張〈隱者・逆位〉，第二張〈寶劍王牌・正位〉" },
    { role: "user", text: "〈塔・正位〉" },
    { role: "assistant", text: "〈不存在・正位〉" }
  ]);
  assert.deepEqual(old.map((d) => [d.card.name, d.up]), [["隱者", false], ["寶劍王牌", true]]);
  const again = byNick("相對塔羅").systemPrompt([{ role: "assistant", text: "〈隱者・逆位〉" }, { role: "user", text: "再說清楚" }]);
  assert.ok(again.includes(RELATIVE_TAROT.find((c) => c.name === "隱者").rv), "追問要帶回同一張牌的牌義");

  const asked = (i) => ({ role: "assistant", text: `〈題號 ${i + 1}〉` });
  const user = (text) => ({ role: "user", text });
  const right = "ABCD"[AQ_QUESTIONS[2].answer];
  const wrong = "ABCD"[(AQ_QUESTIONS[2].answer + 1) % 4];
  const won = quizState([asked(2), user(`我選${right.toLowerCase()}`)]);
  assert.deepEqual([won.current, won.right, won.total], [2, 1, 1]);
  assert.deepEqual([quizState([asked(2), user(wrong)]).right, quizState([asked(2), user(wrong)]).total], [0, 1]);
  const q2 = AQ_QUESTIONS[2];
  assert.equal(quizState([asked(2), user(`是${q2.options[q2.answer]}吧`)]).picked, q2.answer, "直接打答案也算");
  assert.equal(quizState([asked(2), user("給點提示")]).picked, -1);
  assert.equal(quizState([user("關於你發的「〈題號 3〉」")]).current, 2, "從頻道點進來要接那一題");
  assert.equal(AQ_QUESTIONS[quizState([asked(2), user("換三國的")]).next].category, "三國歷史");
  for (let i = 0; i < 50; i++) assert.notEqual(quizState([asked(2), user("換一題")]).next, 2, "不重複出題");
  const day = (d) => dailyQuiz(Date.parse(`2026-12-24T12:00:00+08:00`) + d * 86400000);
  assert.equal(new Set(AQ_QUESTIONS.map((_, d) => day(d))).size, AQ_QUESTIONS.length, "每日一題一輪不重複");
  assert.notEqual(AQ_QUESTIONS[day(0)].category, AQ_QUESTIONS[day(1)].category);

  assert.equal(readClientContext(undefined), null);
  assert.deepEqual(readClientContext([{ role: "system", text: "x" }, null, { role: "user", text: 5 }, { role: "user", text: " 嗨 " }]), [{ role: "user", text: "嗨" }]);
  const big = readClientContext(Array.from({ length: 99 }, (_, i) => ({ role: "user", text: `${i}`.padEnd(5000, "字") })));
  assert.ok(big.length <= 40 && big.reduce((n, t) => n + t.text.length, 0) <= 12000);
  assert.ok(big.at(-1).text.startsWith("98"), "要留最近的");
  pass("P-1. 所有角色的號碼、按鈕、安全規則、抽牌、對答案與對話長度上限");
}

async function checkBudget() {
  const meta = new Map();
  const sql = { exec: (q, ...a) => (q.startsWith("SELECT") ? { toArray: () => (meta.has(a[0]) ? [{ v: meta.get(a[0]) }] : []) } : void meta.set(a[0], a[1])) };
  const hub = { sql, env: { GEMINI_API_KEY: "x", TCQ_PERSONA_DAILY_BUDGET: "2" } };
  const said = [];
  const bots = PERSONAS.slice(0, 3).map((p) => {
    const bot = new PersonaBot(hub, p);
    bot._streamGemini = async function* () { yield "AI"; };
    bot._streamSealedReply = async (_id, _key, gen) => {
      let out = "";
      for await (const t of gen) out += t;
      said.push(out);
      return out;
    };
    return bot;
  });
  for (const bot of bots) await bot._processSingleTurn({ from: "1", fromEncPub: "", body: { text: "嗨" } }, "k");
  assert.deepEqual(said.slice(0, 2), ["AI", "AI"]);
  assert.match(said[2], /額度用完/);
  assert.deepEqual([...meta.keys()], ["persona_llm_budget"], "不能動到 #100 的額度");
  pass("P-2. 所有角色共用每日額度，用完會說明，不影響 #100");

  // 同一個網路一天能問幾次有上限；被擋的那次不能扣到全站額度，別的網路不受影響
  const log = [];
  const sql2 = {
    exec: (q, ...x) => {
      if (q.includes("FROM ai_ip_log")) return { toArray: () => [{ c: log.filter((r) => r.ip === x[0] && r.at > x[1]).length }] };
      if (q.includes("INTO ai_ip_log")) return void log.push({ ip: x[0], at: x[1] });
      return sql.exec(q, ...x);
    }
  };
  meta.clear();
  said.length = 0;
  const capped = new PersonaBot({ sql: sql2, env: { GEMINI_API_KEY: "x", TCQ_AI_IP_DAILY: "2" } }, PERSONAS[0]);
  capped._streamGemini = bots[0]._streamGemini;
  capped._streamSealedReply = bots[0]._streamSealedReply;
  const turn = (ipHash) => capped._processSingleTurn({ from: "1", fromEncPub: "", body: { text: "嗨" } }, "k", { id: "1", ipHash });
  for (let i = 0; i < 3; i++) await turn("net-a");
  await turn("net-b");
  await turn("local");
  assert.deepEqual(said.slice(0, 2), ["AI", "AI"]);
  assert.match(said[2], /這個網路/);
  assert.deepEqual(said.slice(3), ["AI", "AI"], "別的網路與本機不受影響");
  assert.equal(JSON.parse(meta.get("persona_llm_budget")).count, 4, "被擋的那次不扣全站額度");
  pass("P-2b. 同一個網路每天問官方 AI 有上限");
}

/** 找店：指令不外露、店名只來自 94eat、查不到與用完都講得清楚 */
async function checkEat() {
  const meta = new Map();
  const sql = { exec: (q, ...a) => (q.startsWith("SELECT") ? { toArray: () => (meta.has(a[0]) ? [{ v: meta.get(a[0]) }] : []) } : void meta.set(a[0], a[1])) };
  const eat = new PersonaBot({ sql, env: { TCQ_EAT_DAILY_LOOKUPS: "3" }, privacySalt: "s" }, byNick("94Eat"));
  const say = async (...parts) => {
    let out = "";
    for await (const t of eat._withTools((async function* () { yield* parts; })(), "secret-key")) out += t;
    return out;
  };
  const real = globalThis.fetch;
  const asked = [];
  let answer = { ok: true, cards: [{ name: "好麵/關鍵字/關鍵字", cuisine: "麵食", reasons: ["走路 3 分鐘", "最近沒吃過麵食"], go: "/go/abc" }] };
  globalThis.fetch = async (url, init) => {
    asked.push([url, JSON.parse(init.body)]);
    return { json: async () => answer };
  };
  try {
    assert.equal(await say("吃麵吧[", "笑]，你在哪？"), "吃麵吧[笑]，你在哪？");
    const found = await say("[", "[找店:花博", "公園|cheap]]");
    assert.match(found, /^花博公園附近，只找到這一家：\n\n1\. 好麵（麵食）\n走路 3 分鐘\nhttps:\/\/94eat\.com\/go\/abc/);
    assert.equal(asked[0][1].price, "cheap");
    assert.ok(!JSON.stringify(asked).includes("secret-key"), "不能把 TCQ 身分交給 94eat");
    answer = { ok: false, message: "這個地名我查不到" };
    assert.match(await say("[[找店:火星]]"), /這個地名我查不到[\s\S]*94eat\.com\/app/);
    globalThis.fetch = async () => { throw new Error("斷線"); };
    const loud = console.error;
    console.error = () => {}; // 故意斷線
    assert.match(await say("[[找店:台北車站]]"), /現在查不到/);
    console.error = loud;
    assert.match(await say("[[找店:台北車站]]"), /明天再來/);
    assert.ok(!(await say("[[亂寫")).includes("[["));
  } finally {
    globalThis.fetch = real;
  }
  pass("P-2b. 94Eat 找店：指令不外露、查不到、斷線、每日上限");
}

/** 即時資料：解析、快取、斷線時的處理 */
async function checkLive() {
  const feed = readFeed(
    `<item><title>甲 &amp; 乙</title><link>https://dshow.com.tw/a/1.html</link><pubDate>2026-12-24T08:00:00+08:00</pubDate><description>本則消息整理自 Google 新聞</description></item>
     <item><title>壞連結</title><link>https://evil.com/</link></item>`,
    "https://dshow.com.tw/"
  );
  assert.equal(feed.length, 1);
  assert.deepEqual([feed[0].title, feed[0].note], ["甲 & 乙", ""]);
  assert.equal(readBoard({ stations: [{ id: "newslive", num: 2, name: "新聞台", now: { title: "政論" } }] })[0].now, "");
  const meta = new Map();
  const sql = { exec: (q, ...a) => (q.startsWith("SELECT") ? { toArray: () => (meta.has(a[0]) ? [{ v: meta.get(a[0]) }] : []) } : void meta.set(a[0], a[1])) };
  const real = globalThis.fetch;
  const loud = console.error;
  let calls = 0;
  let up = true;
  globalThis.fetch = async () => {
    calls += 1;
    if (!up) throw new Error("斷線");
    return { ok: true, text: async () => "<item><title>新聞</title><link>https://dshow.com.tw/a/2.html</link></item>" };
  };
  try {
    assert.equal((await loadLive({ sql }, "dshow", 1000)).length, 1);
    await loadLive({ sql }, "dshow", 60000);
    assert.equal(calls, 1, "短時間內用快取");
    up = false;
    console.error = () => {}; // 故意斷線
    assert.equal((await loadLive({ sql }, "dshow", 3600000)).length, 1, "斷線先用舊的");
    assert.equal((await loadLive({ sql }, "dshow", 3 * 86400000)).length, 0, "太舊就不用");
    assert.equal((await loadLive({ sql }, "tentv", 1000)).length, 0);
  } finally {
    globalThis.fetch = real;
    console.error = loud;
  }
  assert.match(byNick("Ten TV").liveText([]), /查不到/);
  pass("P-2d. 即時資料：只收自家連結、快取、斷線不亂講");
}

/** 只有自家網站可以點 */
async function checkLinks(browser) {
  const src = readFileSync(new URL("../public/app.mjs", import.meta.url), "utf8");
  const code = src.match(/const OWN_LINK_HOSTS[\s\S]*?\]\);/)[0] + src.match(/function linkOwnSites[\s\S]*?\n}/)[0];
  const page = await browser.newPage();
  const run = (text) =>
    page.evaluate(([c, t]) => {
      const el = document.createElement("p");
      el.textContent = t;
      new Function("el", `${c}; linkOwnSites(el);`)(el);
      return { text: el.textContent, links: [...el.querySelectorAll("a")].map((a) => a.href) };
    }, [code, text]);
  const ok = await run("路線 https://minus.tw/routes/#easy1 ，牌義（https://tarot-ai.saomin.tw/cards/）。LINE https://line.me/R/ti/p/@141bhpwa");
  assert.deepEqual(ok.links, ["https://minus.tw/routes/#easy1", "https://tarot-ai.saomin.tw/cards/", "https://line.me/R/ti/p/@141bhpwa"]);
  assert.ok(ok.text.startsWith("路線 minus.tw/routes/#easy1 ，牌義（"));
  const mine = await run("LINE https://line.me/R/ti/p/%4094eat 片子 https://youtu.be/9Tb28-mVghg 領號 https://tcq.tw/520");
  assert.deepEqual(mine.links, ["https://line.me/R/ti/p/%4094eat", "https://youtu.be/9Tb28-mVghg", "https://tcq.tw/520"]);
  const bad = "https://evil.com/ https://minus.tw.evil.com/ https://minus.tw@evil.com/ http://minus.tw/ https://www.youtube.com/watch?v=1 https://line.me/ti/p/@scammer https://line.me/R/ti/p/@someone https://youtu.be/abc https://youtu.be/9Tb28-mVghg?t=1 https://tcq.tw/link#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA <img src=x>";
  assert.deepEqual(await run(bad), { text: bad, links: [] });
  await page.close();
  pass("P-2c. 角色文字裡只有自家網站能點，其他網址維持純文字");
}

async function shot(page, name) {
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} 橫向溢出`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** 等第 n 則回覆寫完 */
async function reply(page, n) {
  await page.waitForFunction(
    (k) => {
      const rows = document.querySelectorAll("#chat-timeline .msg-row.in");
      return rows.length >= k && !document.querySelector("#chat-timeline .streaming");
    },
    n,
    { timeout: 40000 }
  );
  let last = "";
  for (let i = 0; i < 40; i++) {
    const now = await page.locator("#chat-timeline .msg-row.in").nth(n - 1).innerText();
    if (now && now === last) return now;
    last = now;
    await page.waitForTimeout(1200);
  }
  throw new Error("回覆一直沒寫完");
}

async function main() {
  checkSpecs();
  await checkBudget();
  await checkEat();
  await checkLive();
  assert.ok(BASE, "需要 TCQ_URL");

  const plaza = await (await fetch(`${BASE}/api/plaza`)).json();
  for (const p of PERSONAS) {
    const row = plaza.bots.find((b) => b.uin === p.uin);
    assert.equal(row?.publicProfile.nick, p.profile.nick);
    assert.equal(row.status, "online");
    const check = await (await fetch(`${BASE}/api/check-uin/${p.uin}`)).json();
    assert.equal(check.available, false);
  }
  pass("P-3. 開拓廣場列出所有角色、都在線，號碼別人領不走");

  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  await checkLinks(browser);
  const device = async (opts = {}) => {
    const page = await (await browser.newContext(opts)).newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(e.message));
    return page;
  };

  const guestFlow = async () => {
    const story = byNick("丑時放映室");
    const phone = await device({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
    await phone.goto(`${BASE}/${story.uin}`);
    await phone.locator(".persona-starters .action-chip").first().waitFor();
    assert.match(await phone.locator(".chat-security-note").innerText(), /Google Gemini.*讀得到/);
    await shot(phone, "p1-guest-open");
    await phone.locator(".persona-starters .action-chip").first().click();
    const first = await reply(phone, 1);
    assert.equal(await phone.locator(".persona-starters").count(), 0, "開始聊就收起開場按鈕");
    await shot(phone, "p2-guest-reply");
    if (REAL) {
      await phone.locator("#composer-input").fill("我想自己走進怪談。我叫阿土伯，帶著一隻瞎眼的黃狗。");
      await phone.locator("#btn-send-note").click();
      await reply(phone, 2);
      await phone.waitForTimeout(20000); // 伺服器此時已休眠，記憶體清空
      await phone.locator("#composer-input").fill("先暫停故事，我叫什麼名字、帶著什麼動物？");
      await phone.locator("#btn-send-note").click();
      const third = await reply(phone, 3);
      assert.match(third, /阿土伯/);
      assert.match(third, /狗/);
      await shot(phone, "p3-guest-memory");
    } else assert.match(first, /還沒開工/);
    pass(`P-4. 訪客手機點網址就能玩${REAL ? "，閒置 20 秒後還記得前文" : ""}`);
  };

  const citizenFlow = async () => {
    const pc = await device();
    await pc.goto(`${BASE}/#get`);
    await pc.waitForFunction(() => /^領 #\d{3}$/.test(document.getElementById("btn-submit-register").textContent));
    await pc.locator("#btn-submit-register").click();
    await pc.locator("#drawer-title", { hasText: "領到了" }).waitFor({ timeout: 30000 });
    await pc.locator("#btn-drawer-close").click();
    await pc.locator('.drawer-confirm [data-role="leave"]').click();
    await pc.locator('[data-nav="plaza"]').click();
    const editor = byNick("毒舌編輯");
    const card = pc.locator("#plaza-bots-grid .directory-item", { hasText: `#${editor.uin}` });
    await card.waitFor();
    await shot(pc, "p4-plaza");
    await card.locator('[data-act="chat"]').click();
    await pc.locator(".persona-starters .action-chip").first().click();
    assert.equal(await pc.locator("#composer-input").inputValue(), editor.profile.starters[0], "冒號結尾只填進輸入框");
    assert.equal(await pc.locator("#chat-timeline .msg-row").count(), 0);
    await shot(pc, "p5-citizen-open");
    await pc.locator("#composer-input").fill("幫我改這段文案：我們用心製作每一杯咖啡");
    await pc.locator("#btn-send-note").click();
    const text = await reply(pc, 1);
    if (REAL) assert.ok(text.length > 40);
    await shot(pc, "p6-citizen-reply");
    await pc.reload();
    await pc.locator(".contact-row", { hasText: `#${editor.uin}` }).click();
    await pc.locator("#chat-timeline .msg-row.in").first().waitFor();
    pass("P-5. 領號的人從開拓廣場加入角色，重新整理後對話還在");
  };

  const linkFlow = async () => {
    if (!REAL) return;
    const phone = await device({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
    for (const [nick, ask, href] of [["94Eat", "我在台北車站，吃什麼", /^https:\/\/94eat\.com\/go\//], ["Minus eBike", "想騎到淡水", /^https:\/\/minus\.tw\/routes\/#hard1$/], ["Ten TV", "吃飯配什麼", /^https:\/\/satsumacreative\.tw\/tentv\/$/], ["dshow", "最近有什麼演唱會", /^https:\/\/dshow\.com\.tw\/a\//], ["PokerScope", "今天有什麼新聞", /^https:\/\/thepokerscope\.com\/a\//]]) {
      await phone.goto(`${BASE}/${byNick(nick).uin}`);
      await phone.locator(".persona-starters .action-chip").first().waitFor();
      await phone.locator("#composer-input").fill(ask);
      await phone.locator("#btn-send-note").click();
      await reply(phone, 1);
      assert.match(await phone.locator("#chat-timeline a.own-link").first().getAttribute("href"), href);
      await shot(phone, `p7-${byNick(nick).uin}`);
    }
    pass("P-6. 真 AI：找店與路線的連結可以點");
  };

  const sideFlow = async () => {
    const [her] = SIDE_PERSONAS;
    const listed = await (await fetch(`${BASE}/api/plaza`)).json();
    assert.ok(listed.bots.some((b) => b.uin === "829"));
    assert.ok(!listed.bots.some((b) => b.uin === her.uin), "不列在開拓廣場");
    assert.equal((await (await fetch(`${BASE}/api/check-uin/${her.uin}`)).json()).available, false);
    const phone = await device({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
    await phone.goto(`${BASE}/${her.uin}`);
    await phone.locator(".persona-hello", { hasText: her.profile.hello }).waitFor();
    assert.match(await phone.locator(".chat-security-note").innerText(), /AI 角色/);
    await shot(phone, "p8-side-open");
    await phone.locator(".persona-starters .action-chip").first().click();
    await phone.waitForFunction(() => {
      const rows = document.querySelectorAll("#chat-timeline .msg-row.in:not(.persona-hello)");
      return rows.length === 1 && rows[0].innerText.trim().length > 2;
    });
    assert.equal(await phone.locator(".persona-hello").count(), 1, "開始聊之後第一句還在");
    assert.equal(await phone.locator(".persona-starters").count(), 0);
    await phone.waitForTimeout(1500);
    await shot(phone, "p9-side-reply");
    pass("P-7. 520：角色先開口、標明 AI、能對話，不出現在開拓廣場");
  };

  const twinFlow = async () => {
    const { uin, profile } = CONCIERGE_TWIN;
    const listed = await (await fetch(`${BASE}/api/plaza`)).json();
    assert.ok(!listed.bots.some((b) => b.uin === uin), "分身不列在開拓廣場");
    assert.equal((await (await fetch(`${BASE}/api/check-uin/${uin}`)).json()).available, false);
    const phone = await device({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
    await phone.goto(`${BASE}/${uin}`);
    await phone.locator(".persona-hello", { hasText: "我是 TCQ 客服" }).waitFor();
    assert.match(await phone.locator(".chat-security-note").innerText(), /AI/);
    assert.equal(await phone.locator(".persona-starters .action-chip").count(), profile.starters.length);
    await shot(phone, "p10-twin-open");
    await phone.locator("#composer-input").fill("/privacy");
    await phone.locator("#btn-send-note").click();
    const rows = phone.locator("#chat-timeline .msg-row.in:not(.persona-hello)");
    await rows.filter({ hasText: "端對端加密即時自檢報告" }).filter({ hasText: "短期暫存" }).waitFor();
    const text = await rows.first().innerText();
    assert.ok(text.includes("#680") && !text.includes("#100"), "分身不能自稱 #100");
    await phone.locator(".action-chip", { hasText: "換手機怎麼辦？" }).waitFor();
    await shot(phone, "p11-twin-reply");
    pass("P-8. 680 客服分身：先開口、標明 AI、講自己的號碼，不出現在開拓廣場");
  };

  try {
    await Promise.all([guestFlow(), citizenFlow(), linkFlow(), sideFlow(), twinFlow()]);
    assert.deepEqual(errors, []);
    console.log("\n✅ AI 角色全部通過\n");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("AI 角色測試未通過：", err, errors);
  process.exit(1);
});
