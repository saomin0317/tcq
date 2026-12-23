#!/usr/bin/env node
/** TCQ — #100「回報給真人」（真瀏覽器＋假的 Telegram）。設 TCQ_SHOT_DIR 會另存截圖。 */

/* global document, innerWidth */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const reports = async () => (await fetch(process.env.MOCK_REPORTS_URL)).json();
const post = (body, headers = {}) =>
  fetch(`${BASE}/api/report`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function main() {
  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true } : { channel: "chrome", headless: true });
  try {
    for (const [name, opts] of [["phone", { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true }], ["pc", {}]]) {
      const page = await (await browser.newContext(opts)).newPage();
      page.setDefaultTimeout(15000);
      const shot = async (n) => {
        assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${n} 橫向溢出`);
        if (SHOTS) await page.screenshot({ path: `${SHOTS}/${n}-${name}.png` });
      };
      await page.goto(`${BASE}/100`);
      await page.locator("#btn-report").waitFor();
      await page.locator("#composer-input").fill("備份按了沒反應");
      await page.locator("#btn-send-note").click();
      await page.locator("#chat-timeline").getByText("備份按了沒反應").first().waitFor();
      await shot("r1-chat");
      const before = (await reports()).length;
      await page.locator("#btn-report").click();
      const text = page.locator("#report-text");
      await text.waitFor();
      assert.equal(await text.inputValue(), "備份按了沒反應", "只帶入自己說的話");
      await page.waitForTimeout(400);
      await shot("r2-form");
      assert.equal((await reports()).length, before, "還沒按送出就不能傳");
      await text.fill("[模擬失敗] 測試");
      await page.locator(".report-form button").click();
      await page.getByText("沒有送出去").waitFor();
      await text.fill("備份按了沒反應 <b>&_*");
      await page.locator("#report-contact").fill("a@example.com");
      await page.locator(".report-form button").click();
      await page.getByText("送出了").waitFor();
      await shot("r3-done");
      const all = await reports();
      assert.equal(all.length, before + 1);
      assert.ok(all.at(-1).text.includes("備份按了沒反應 <b>&_*") && all.at(-1).text.includes("a@example.com"));
      assert.equal(all.at(-1).chat_id, "42");
      assert.equal(all.at(-1).parse_mode, undefined);
    }
    console.log("[PASS] R-1. 按下送出才傳、內容正確，失敗會說沒送出去");

    assert.equal((await post({ text: "嗨" })).status, 400);
    assert.equal((await post({ text: "字".repeat(1501) })).status, 400);
    assert.equal((await post({ text: { a: 1 } })).status, 400);
    const strict = { "x-test-enforce-ratelimit": "1" };
    const codes = (await Promise.all(Array.from({ length: 5 }, () => post({ text: "洗版測試內容" }, strict)))).map((r) => r.status);
    assert.ok(codes.includes(429) && codes.filter((c) => c === 200).length <= 3, String(codes));
    console.log("[PASS] R-2. 空白、過長、洗版都擋下");

    const page = await (await browser.newContext()).newPage();
    await page.goto(`${BASE}/embed/101`);
    await page.waitForTimeout(800);
    assert.equal(await page.locator("#btn-report").isVisible(), false);
    console.log("[PASS] R-3. 官網客服視窗不會出現這顆按鈕");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("回報測試未通過：", err);
  process.exit(1);
});
