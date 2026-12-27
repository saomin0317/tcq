#!/usr/bin/env node
/**
 * TCQ — 真實無頭瀏覽器（Playwright + Chrome）端對端回歸驗證套件
 *
 * 實際啟動 Chromium / Google Chrome 驗證真實 DOM、IndexedDB 狀態持久化與 WebSocket 重連：
 * 1. 匯入 .tcqkey 救援包登入 → 重新整理網頁 → 仍維持登入與連線，零 ReferenceError / 初始化失敗。
 * 2. 管理員照 /sdk/#workspace 教學將工作區加入「工作」分層 → 浮現信任提示 → 啟用後顯示多頻道列 → 重新整理後頻道列仍在。
 * 3. 成員憑通行碼入群並收到頻道照片 → 切換頻道不重送已收過的照片 → 重新整理後頻道列與照片皆保留且不重複。
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import {
  generateIdentityBundle,
  signText,
  solvePow,
  encryptRescueVault
} from "../public/crypto.mjs";
import { CompanyWorkspaceHub } from "../workspace/company-workspace-hub.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 合法 1x1 藍色像素 PNG
const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
  "base64"
);

function resolveChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium"
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 8794;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForReady(url, proc = null, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`本地測試伺服器已提前結束 (exit code ${proc.exitCode})`);
    }
    try {
      const res = await fetch(`${url}/api/info`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      // Waiting
    }
    await sleep(300);
  }
  throw new Error(`本地測試伺服器未於 ${timeoutMs}ms 內啟動 (${url})`);
}

async function stopProc(child) {
  if (!child || child.killed) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(t);
      resolve();
    }
  });
}

async function registerCitizenWithVault(baseUrl, nick, passphrase) {
  const chRes = await (await fetch(`${baseUrl}/api/reg-challenge`)).json();
  assert.equal(chRes.ok, true, "取得 reg-challenge 應成功");
  const sugRes = await (await fetch(`${baseUrl}/api/suggest-uin`)).json();
  assert.equal(sugRes.ok, true, "取得 suggest-uin 應成功");
  const desiredUin = String(sugRes.uin);

  const keys = await generateIdentityBundle();
  const powNonce = await solvePow(chRes.challenge, chRes.difficulty);
  const proofSig = await signText(
    `register:${desiredUin}::${chRes.challenge}:${keys.signPub}:${keys.encPub}`,
    keys.signPrivJwk
  );

  const regRes = await (
    await fetch(`${baseUrl}/api/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        desiredUin,
        inviteCode: "",
        powChallenge: chRes.challenge,
        powNonce,
        signPub: keys.signPub,
        encPub: keys.encPub,
        proofSig
      })
    })
  ).json();
  assert.equal(regRes.ok, true, `註冊公民 #${desiredUin} 應成功: ${regRes.error || ""}`);

  const encryptedVault = await encryptRescueVault(
    {
      version: 2,
      identity: {
        id: desiredUin,
        isGuest: false,
        signPub: keys.signPub,
        encPub: keys.encPub,
        signPrivJwk: keys.signPrivJwk,
        encPrivJwk: keys.encPrivJwk
      },
      profile: { nick }
    },
    passphrase
  );

  return {
    uin: desiredUin,
    ...keys,
    vaultBuffer: Buffer.from(JSON.stringify(encryptedVault), "utf8")
  };
}

async function restoreVaultInPage(page, baseUrl, citizen, passphrase) {
  await page.goto(`${baseUrl}/#login`, { waitUntil: "domcontentloaded" });
  await page.locator("#restore-file").setInputFiles({
    name: `tcq-rescue-${citizen.uin}.tcqkey`,
    mimeType: "application/json",
    buffer: citizen.vaultBuffer
  });
  await page.locator("#restore-passphrase").fill(passphrase);
  await page.locator("#btn-submit-restore").click();

  await page.waitForFunction(
    (expectedUin) => {
      const doc = globalThis.document;
      const ws = doc.getElementById("workspace");
      const badge = doc.getElementById("self-uin-badge");
      const label = doc.getElementById("ws-label");
      return (
        ws &&
        !ws.classList.contains("hidden") &&
        badge?.textContent?.trim() === `#${expectedUin}` &&
        label?.textContent?.trim() === "已連線"
      );
    },
    citizen.uin,
    { timeout: 15000 }
  );
}

async function runSuite(baseUrl) {
  console.log(`\n=== TCQ 真瀏覽器端對端驗證開始 (${baseUrl}) ===\n`);

  const executablePath = resolveChromeExecutable();
  const launchOpts = executablePath
    ? { executablePath, headless: true }
    : { channel: "chrome", headless: true };

  const browser = await chromium.launch(launchOpts);
  let hub = null;

  try {
    const passphrase = "Browser-E2E-Vault-Pass-2026!";
    const admin = await registerCitizenWithVault(baseUrl, "研發管理員", passphrase);
    const member = await registerCitizenWithVault(baseUrl, "前端小芸", passphrase);

    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    const adminErrors = [];
    adminPage.on("pageerror", (err) => adminErrors.push(err.message || String(err)));

    const memberCtx = await browser.newContext();
    const memberPage = await memberCtx.newPage();
    const memberErrors = [];
    memberPage.on("pageerror", (err) => memberErrors.push(err.message || String(err)));

    // 1. 還原救援包登入 → 重新整理 → 仍在登入狀態，沒有「初始化失敗」
    const t1 = Date.now();
    await restoreVaultInPage(adminPage, baseUrl, admin, passphrase);
    await adminPage.reload({ waitUntil: "domcontentloaded" });
    await adminPage.waitForFunction(
      (expectedUin) => {
        const doc = globalThis.document;
        const ws = doc.getElementById("workspace");
        const gate = doc.getElementById("gate-view");
        const badge = doc.getElementById("self-uin-badge");
        const label = doc.getElementById("ws-label");
        return (
          ws &&
          !ws.classList.contains("hidden") &&
          gate &&
          gate.classList.contains("hidden") &&
          badge?.textContent?.trim() === `#${expectedUin}` &&
          label?.textContent?.trim() === "已連線"
        );
      },
      admin.uin,
      { timeout: 15000 }
    );
    const gateErrText = (await adminPage.locator("#gate-global-feedback").textContent()) || "";
    assert.equal(gateErrText.includes("初始化失敗"), false, "重新整理後不應出現初始化失敗");
    assert.deepEqual(adminErrors, [], `瀏覽器重新整理不應發生任何未捕捉例外: ${adminErrors.join("; ")}`);
    console.log(
      `[PASS] B-1. 救援包還原登入 → 重新整理後維持登入與連線且零 JS 例外 (${Date.now() - t1}ms) — 門牌 #${admin.uin} 重整正常`
    );

    // 1b. Safari 的毛病：含 X25519 金鑰的資料讀回來整筆是空的。模擬這個毛病，重新整理後仍要維持登入
    const t1b = Date.now();
    const safari = await registerCitizenWithVault(baseUrl, "蘋果手機", passphrase);
    const safariCtx = await browser.newContext();
    await safariCtx.addInitScript(() => {
      const hasX25519 = (v, d = 0) =>
        Boolean(v) && typeof v === "object" && d < 5 &&
        (v instanceof CryptoKey
          ? v.algorithm?.name === "X25519"
          : !ArrayBuffer.isView(v) && Object.entries(v).some(([k, x]) => k !== "chats" && hasX25519(x, d + 1)));
      const { IDBObjectStore, IDBRequest } = globalThis;
      const realGet = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (...args) {
        const req = realGet.apply(this, args);
        const real = Object.getOwnPropertyDescriptor(IDBRequest.prototype, "result").get;
        Object.defineProperty(req, "result", {
          get() {
            const v = real.call(req);
            return hasX25519(v) ? null : v;
          }
        });
        return req;
      };
    });
    const safariPage = await safariCtx.newPage();
    const safariErrors = [];
    safariPage.on("pageerror", (err) => safariErrors.push(err.message || String(err)));
    await restoreVaultInPage(safariPage, baseUrl, safari, passphrase);
    for (let round = 0; round < 2; round++) {
      await safariPage.reload({ waitUntil: "domcontentloaded" });
      await safariPage.waitForFunction(
        (expectedUin) => {
          const doc = globalThis.document;
          return (
            !doc.getElementById("workspace")?.classList.contains("hidden") &&
            doc.getElementById("self-uin-badge")?.textContent?.trim() === `#${expectedUin}` &&
            doc.getElementById("ws-label")?.textContent?.trim() === "已連線"
          );
        },
        safari.uin,
        { timeout: 15000 }
      );
    }
    const onDisk = await safariPage.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = globalThis.indexedDB.open("tcq-local-vault", 1);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const req = open.result.transaction("kv").objectStore("kv").get("citizen_state_v1");
            req.onsuccess = () => {
              const id = req.result?.identity || {};
              resolve({
                sealed: Boolean(id.encPrivKey?.__tcqSealedX25519?.ct),
                signIsKey: id.signPrivKey instanceof CryptoKey,
                plainJwk: "encPrivJwk" in id || "signPrivJwk" in id,
                text: JSON.stringify(id).includes('"d"')
              });
            };
          };
        })
    );
    assert.deepEqual(onDisk, { sealed: true, signIsKey: true, plainJwk: false, text: false }, "受影響的瀏覽器應存密文，不能有明文私鑰");
    assert.deepEqual(safariErrors, [], `不應有未捕捉例外: ${safariErrors.join("; ")}`);

    // 讀取失敗不能當成沒登入：資料庫打不開時要提示，不是空白首頁
    const brokenPage = await safariCtx.newPage();
    await brokenPage.addInitScript(() => {
      globalThis.indexedDB.open = () => {
        throw new Error("UnknownError: Connection to Indexed Database server lost");
      };
    });
    await brokenPage.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
    await brokenPage.waitForFunction(
      () => (globalThis.document.getElementById("gate-global-feedback")?.textContent || "").includes("暫時讀不到"),
      null,
      { timeout: 15000 }
    );
    await brokenPage.close();
    await safariPage.reload({ waitUntil: "domcontentloaded" });
    await safariPage.waitForFunction(
      (expectedUin) => globalThis.document.getElementById("self-uin-badge")?.textContent?.trim() === `#${expectedUin}`,
      safari.uin,
      { timeout: 15000 }
    );
    await safariCtx.close();
    console.log(`[PASS] B-1b. 模擬 Safari 讀不回 X25519 金鑰 → 重新整理兩次仍登入、本機只存密文；資料庫打不開時顯示提示 (${Date.now() - t1b}ms)`);

    // 2. 管理員照教學加入工作區 → 出現信任提示 → 啟用後看得到頻道列 → 重新整理後仍在
    const t2 = Date.now();
    hub = new CompanyWorkspaceHub({
      serverUrl: baseUrl,
      workspaceName: "瀏覽器實測工作區",
      dbPath: ":memory:",
      keyFile: null,
      ownerUin: admin.uin,
      autoReconnect: false
    });
    await hub.start();

    await adminPage.locator("#add-uin-input").fill(hub.uin);
    await adminPage.locator("#add-tier-select").selectOption("work");
    await adminPage.locator('#form-add-contact button[type="submit"]').click();

    const trustBtn = adminPage.locator("#chat-workspace-bar button", {
      hasText: "信任並啟用多頻道模式"
    });
    await trustBtn.waitFor({ state: "visible", timeout: 10000 });
    await trustBtn.click();

    await adminPage.waitForFunction(
      () => globalThis.document.querySelectorAll("#chat-workspace-bar .ws-ch-tab").length >= 3,
      null,
      { timeout: 10000 }
    );

    // 管理員執行 /token 10 產生同事入群通行碼
    await adminPage.locator("#composer-input").fill("/token 10");
    await adminPage.locator("#btn-send-note").click();

    const joinToken = await adminPage.waitForFunction(
      () => {
        const text = globalThis.document.getElementById("chat-timeline")?.textContent || "";
        const m = text.match(/JOIN-[A-Z0-9]{4}-[A-Z0-9]{4}/);
        return m ? m[0] : null;
      },
      null,
      { timeout: 10000 }
    ).then((h) => h.jsonValue());
    assert.ok(/^JOIN-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(joinToken), "應成功取得團隊通行碼");

    // 重新整理管理員頁面並等待目錄重新整理完成，確認頻道列仍在
    await adminPage.reload({ waitUntil: "domcontentloaded" });
    await adminPage.waitForFunction(
      () => globalThis.document.getElementById("ws-label")?.textContent?.trim() === "已連線",
      null,
      { timeout: 15000 }
    );
    await sleep(600);
    await adminPage.locator(".contact-row", { hasText: `#${hub.uin}` }).click();
    await adminPage.waitForFunction(
      () => globalThis.document.querySelectorAll("#chat-workspace-bar .ws-ch-tab").length >= 3,
      null,
      { timeout: 10000 }
    );
    assert.deepEqual(adminErrors, [], `管理員操作與重整零例外: ${adminErrors.join("; ")}`);
    console.log(
      `[PASS] B-2. 管理員照教學將工作區 #${hub.uin} 加入「工作」分層 → 信任提示 → 啟用頻道列 → 重整後頻道列仍在 (${Date.now() - t2}ms)`
    );

    // 3. 成員加入工作區並收到照片 → 切換頻道不重送已收過的照片 → 重新整理後頻道列與照片都還在且不重複
    const t3 = Date.now();
    await restoreVaultInPage(memberPage, baseUrl, member, passphrase);
    await memberPage.locator("#add-uin-input").fill(hub.uin);
    await memberPage.locator("#add-tier-select").selectOption("work");
    await memberPage.locator('#form-add-contact button[type="submit"]').click();

    await memberPage.locator("#composer-input").fill(`/join-workspace ${joinToken}`);
    await memberPage.locator("#btn-send-note").click();

    await memberPage.waitForFunction(
      () => globalThis.document.querySelectorAll("#chat-workspace-bar .ws-ch-tab").length >= 3,
      null,
      { timeout: 10000 }
    );

    // 管理員在 #general 上傳照片
    await adminPage.locator("#file-attach-input").setInputFiles({
      name: "test-photo.png",
      mimeType: "image/png",
      buffer: VALID_1X1_PNG
    });

    // 成員即時收到照片
    const memberImg = memberPage.locator('#chat-timeline img.msg-file-img[alt="test-photo.png"]');
    await memberImg.waitFor({ state: "visible", timeout: 10000 });
    assert.equal(await memberImg.count(), 1, "成員應收到 1 張頻道照片");

    // 監測切換頻道時工作區是否重送已收過的照片封包（Fix #4）
    let resentFilePayloadsToMember = 0;
    const origEnqueue = hub._enqueueSendPacket.bind(hub);
    hub._enqueueSendPacket = (toUin, packet, opts) => {
      if (String(toUin) === String(member.uin)) {
        const hasInlineFiles =
          packet.kind === "workspace-state" &&
          Array.isArray(packet.body?.history) &&
          packet.body.history.some((h) => h.kind === "file" && h.file?.dataB64);
        const hasDeferredFile =
          packet.kind === "workspace-msg" &&
          packet.body?.kind === "file" &&
          Boolean(packet.body?.file?.dataB64);
        if (hasInlineFiles || hasDeferredFile) {
          resentFilePayloadsToMember += 1;
        }
      }
      return origEnqueue(toUin, packet, opts);
    };

    await memberPage.locator("#chat-workspace-bar .ws-ch-tab", { hasText: "#engineering" }).click();
    await sleep(350);
    await memberPage.locator("#chat-workspace-bar .ws-ch-tab", { hasText: "#general" }).click();
    await sleep(500);
    assert.equal(resentFilePayloadsToMember, 0, "切換頻道回 #general 時不應重複傳送成員已收過的照片");
    assert.equal(await memberImg.count(), 1, "切換頻道後照片仍為 1 張不重複");

    // 成員重新整理網頁 → 點開工作區 → 驗證頻道列與照片都還在且沒有重複！
    await memberPage.reload({ waitUntil: "domcontentloaded" });
    await memberPage.waitForFunction(
      () => globalThis.document.getElementById("ws-label")?.textContent?.trim() === "已連線",
      null,
      { timeout: 15000 }
    );
    await sleep(600);
    await memberPage.locator(".contact-row", { hasText: `#${hub.uin}` }).click();

    await memberPage.waitForFunction(
      () => globalThis.document.querySelectorAll("#chat-workspace-bar .ws-ch-tab").length >= 3,
      null,
      { timeout: 10000 }
    );
    await memberImg.waitFor({ state: "visible", timeout: 10000 });
    assert.equal(
      await memberPage.locator('#chat-timeline img.msg-file-img[alt="test-photo.png"]').count(),
      1,
      "重新整理後頻道照片應完整保留且嚴格只有 1 張（不消失、不重複）"
    );
    assert.deepEqual(memberErrors, [], `成員頁面操作與重整零例外: ${memberErrors.join("; ")}`);

    console.log(
      `[PASS] B-3. 成員入群收圖 → 切換頻道 0 重送 → 重新整理後頻道列與照片完整保留且零重複 (${Date.now() - t3}ms)`
    );

    console.log("\n==================================================");
    console.log("全部 3/3 項真瀏覽器端對端回歸測試通過！");
    console.log("==================================================");
  } finally {
    if (hub) await hub.stop().catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function main() {
  if (process.env.TCQ_URL) {
    await runSuite(process.env.TCQ_URL);
    return;
  }

  const port = await pickFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tcq-browser-test-"));
  const wranglerBin = path.resolve(
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler"
  );

  const server = spawn(
    wranglerBin,
    ["dev", "--local", "--port", String(port), "--persist-to", tmpDir, "--ip", "127.0.0.1"],
    {
      stdio: "ignore",
      env: {
        ...process.env,
        CI: "1",
        WRANGLER_SEND_METRICS: "false",
        WRANGLER_LOG_PATH: path.join(tmpDir, "wrangler-logs"),
        XDG_CONFIG_HOME: tmpDir
      }
    }
  );

  try {
    await waitForReady(baseUrl, server, 45000);
    await runSuite(baseUrl);
  } finally {
    await stopProc(server);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error("\n真瀏覽器測試失敗：", err?.stack || err?.message || err);
  process.exit(1);
});
