#!/usr/bin/env node
/**
 * TCQ — 語音訊息（真瀏覽器，Chrome 內建的假麥克風）
 * 需要 TCQ_URL（由 tests/run-all.mjs 啟動）。設 TCQ_SHOT_DIR 會另存畫面截圖。
 */

/* global document, innerWidth, indexedDB */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const BASE = process.env.TCQ_URL;
const SHOTS = process.env.TCQ_SHOT_DIR || "";
const errors = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  const t = Date.now();
  const note = await fn();
  console.log(`[PASS] ${name} (${Date.now() - t}ms)${note ? ` — ${note}` : ""}`);
}

async function shot(page, name) {
  assert.ok((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) <= 0, `${name} 橫向溢出`);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

/** 按住 ms 毫秒；up 是放開前往上滑的距離 */
async function hold(page, ms, { up = 0, during } = {}) {
  const box = await page.locator("#btn-hold-to-talk").boundingBox();
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await sleep(ms);
  if (up) await page.mouse.move(x, y - up, { steps: 4 });
  await during?.();
  await page.mouse.up();
}

const voices = (page) => page.locator("#chat-timeline .voice-msg");
const waitCount = async (page, n) => {
  for (let i = 0; i < 60 && (await voices(page).count()) < n; i++) await sleep(100);
  assert.equal(await voices(page).count(), n);
};

const savedVoice = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const names = indexedDB.databases ? indexedDB.databases() : Promise.reject(new Error("no databases()"));
        names.then((dbs) => {
          const open = indexedDB.open(dbs.find((d) => /tcq/i.test(d.name)).name);
          open.onerror = reject;
          open.onsuccess = () => {
            const store = open.result.objectStoreNames[0];
            const all = open.result.transaction(store).objectStore(store).getAll();
            all.onsuccess = () => {
              const files = all.result.flatMap((s) => Object.values(s?.chats || {}).flat()).filter((m) => m.file?.voiceMs);
              resolve(files.map((m) => ({ dir: m.dir, ms: m.file.voiceMs, mime: m.file.mime, size: m.file.size, heard: Boolean(m.heard) })));
            };
          };
        });
      })
  );

async function play(page, index) {
  const el = voices(page).nth(index);
  await el.click();
  await page.waitForFunction((i) => {
    const v = document.querySelectorAll("#chat-timeline .voice-msg")[i];
    return v.classList.contains("playing") && parseFloat(v.querySelector(".voice-track i").style.width) > 5;
  }, index, { timeout: 5000 });
}

async function main() {
  assert.ok(BASE, "需要 TCQ_URL");
  const executablePath = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  const args = ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"];
  const browser = await chromium.launch(executablePath ? { executablePath, headless: true, args } : { channel: "chrome", headless: true, args });
  const device = async (label, opts = {}) => {
    const page = await (await browser.newContext(opts)).newPage();
    page.setDefaultTimeout(15000);
    page.on("pageerror", (e) => errors.push(`${label}: ${e.message}`));
    page.on("console", (m) => /Content Security|Permissions policy/i.test(m.text()) && errors.push(`${label}: ${m.text()}`));
    return page;
  };

  try {
    const pc = await device("電腦");
    await pc.goto(`${BASE}/#get`);
    await pc.waitForFunction(() => /^領 #\d{3}$/.test(document.getElementById("btn-submit-register").textContent));
    await pc.locator("#btn-submit-register").click();
    await pc.locator("#drawer-title", { hasText: "領到了" }).waitFor({ timeout: 30000 });
    const uin = (await pc.locator("#self-uin-badge").textContent()).replace("#", "").trim();
    await pc.locator("#btn-drawer-close").click();
    await pc.locator('.drawer-confirm [data-role="leave"]').click();

    const phone = await device("手機", { viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true });
    await phone.goto(`${BASE}/${uin}`);
    await phone.locator("#btn-voice-mode").waitFor();
    await phone.locator("#composer-input").fill("先打個字");
    await shot(phone, "v1-text");
    await phone.locator("#btn-send-note").click();

    await step("V-1. 按住說話、放開送出 → 對方收到並播得出聲音", async () => {
      await phone.locator("#btn-voice-mode").click();
      await phone.locator("#btn-hold-to-talk").waitFor();
      await shot(phone, "v2-hold");
      await hold(phone, 2300, { during: () => shot(phone, "v3-recording") });
      await waitCount(phone, 1);
      await pc.locator(".contact-row").first().click();
      await waitCount(pc, 1);
      assert.equal(await pc.locator(".voice-new").count(), 1, "還沒聽應有紅點");
      await play(pc, 0);
      await shot(pc, "v4-pc-playing");
      assert.equal(await pc.locator(".voice-new").count(), 0, "聽過紅點應消失");
      await pc.waitForFunction(() => !document.querySelector(".voice-msg.playing"), null, { timeout: 6000 });
      await sleep(300);
      const [v] = await savedVoice(pc);
      assert.ok(v.heard && v.ms >= 1500 && v.ms < 4000, JSON.stringify(v));
      const minute = (v.size / v.ms) * 60000;
      return `${v.mime}，一分鐘約 ${Math.round(minute / 1024)} KB`;
    });

    await step("V-2. 往上滑取消、太短不送、錄到一半切走也不送", async () => {
      await hold(phone, 1200, { up: 120, during: () => shot(phone, "v5-cancel") });
      await hold(phone, 250);
      await phone.getByText("說話時間太短").waitFor();
      const box = await phone.locator("#btn-hold-to-talk").boundingBox();
      await phone.mouse.move(box.x + 20, box.y + 20);
      await phone.mouse.down();
      await sleep(1000);
      await phone.locator("#btn-hold-to-talk").dispatchEvent("pointercancel");
      await phone.mouse.up();
      await sleep(800);
      assert.equal(await voices(phone).count(), 1);
      assert.equal(await voices(pc).count(), 1);
    });

    await step("V-3. 電腦按住空白鍵也能錄，對方回播；切回打字正常", async () => {
      await pc.locator("#btn-voice-mode").click();
      await pc.locator("#btn-hold-to-talk").waitFor();
      await pc.locator("#btn-hold-to-talk").focus();
      await pc.keyboard.down(" ");
      await sleep(1500);
      await pc.keyboard.up(" ");
      await waitCount(phone, 2);
      await play(phone, 1);
      await shot(phone, "v6-phone-both");
      await voices(phone).nth(1).click();
      assert.equal(await phone.locator(".voice-msg.playing").count(), 0, "再按一次應停止");
      await phone.locator("#btn-voice-mode").click();
      await phone.locator("#composer-input").fill("換回打字");
      await phone.locator("#btn-send-note").click();
      await pc.locator("#chat-timeline").getByText("換回打字").waitFor();
    });

    await step("V-4. 重新整理後語音還在、還能播，聽過的不會又變沒聽過", async () => {
      await pc.reload();
      await pc.locator(".contact-row").first().click();
      await waitCount(pc, 2);
      assert.equal(await pc.locator(".voice-new").count(), 0);
      await play(pc, 0);
    });

    await step("V-5. 不給麥克風權限：說明怎麼開，停在打字模式", async () => {
      const deny = await device("沒權限");
      await deny.addInitScript(() => {
        navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("x", "NotAllowedError"));
      });
      await deny.goto(`${BASE}/${uin}`);
      await deny.locator("#btn-voice-mode").click();
      await deny.getByText("沒有麥克風權限").waitFor();
      assert.ok(await deny.locator("#composer-input").isVisible());
      await deny.context().close();
    });

    assert.deepEqual(errors, [], "不應有 JS 或安全政策錯誤");
    console.log("\n✅ 語音訊息全部通過\n");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error("語音測試未通過：", err, errors);
  process.exit(1);
});
