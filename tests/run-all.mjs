#!/usr/bin/env node
/**
 * TCQ — 一鍵完整自動化驗證執行器（E2E + 13 項資安回歸 + 休眠記憶體重建實測）
 * 自動啟動隔離之本地 wrangler dev 測試實例，執行完畢後自動清理暫存 SQLite 目錄。
 */

import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 8799;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForReady(url, proc = null, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) {
      throw new Error(`測試伺服器程序已提前結束 (exit code ${proc.exitCode})`);
    }
    try {
      const res = await fetch(`${url}/api/info`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return;
    } catch {
      // Waiting
    }
    await sleep(300);
  }
  throw new Error(`測試伺服器未於 ${timeoutMs}ms 內啟動 (${url})`);
}

function runScript(scriptPath, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      stdio: "inherit",
      env: { ...process.env, ...extraEnv }
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${scriptPath} 失敗 (exit code ${code})`));
    });
    child.on("error", reject);
  });
}

async function stopProc(child) {
  if (!child || child.killed) return;
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      resolve();
    }, 4000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try { child.kill("SIGTERM"); } catch {
      clearTimeout(t);
      resolve();
    }
  });
}

// 可用 TCQ_SUITES=e2e,security 只跑指定項目，方便分組同時執行
const SUITES = ["e2e", "security", "phase2", "browser", "devices", "backup", "voice", "seo", "home", "report", "hibernation"];
const picked = new Set((process.env.TCQ_SUITES || SUITES.join(",")).split(",").map((x) => x.trim()));

async function main() {
  const unknown = [...picked].filter((x) => !SUITES.includes(x));
  if (unknown.length) throw new Error(`未知的測試項目：${unknown.join(", ")}（可用：${SUITES.join(", ")}）`);
  if (picked.size === 1 && picked.has("hibernation")) {
    await runScript("tests/hibernation-persistence.mjs");
    return;
  }
  const PORT = Number(process.env.TCQ_TEST_PORT) || (await pickFreePort());
  const BASE_URL = `http://127.0.0.1:${PORT}`;
  const adminToken = `test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tcq-all-tests-"));
  const wranglerBin = path.resolve(
    "node_modules",
    ".bin",
    process.platform === "win32" ? "wrangler.cmd" : "wrangler"
  );
  let server = null;

  console.log("=== TCQ 靜態檢查 (ESLint no-undef) ===");
  const eslintBin = path.resolve(
    "node_modules",
    ".bin",
    process.platform === "win32" ? "eslint.cmd" : "eslint"
  );
  await new Promise((resolve, reject) => {
    const lintChild = spawn(
      eslintBin,
      ["public", "src", "bot", "workspace", "scripts", "tests"],
      { stdio: "inherit" }
    );
    lintChild.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`ESLint 靜態檢查未通過 (exit code ${code})`))
    );
    lintChild.on("error", reject);
  });
  console.log("[PASS] ESLint no-undef 靜態檢查全數通過\n");

  // 啟動本地隔離的即寄即忘郵件閘道接收器（故意延遲 250ms 回應，實彈壓測 12 併發請求原子預扣限流！）
  let lastCapturedEmail = null;
  let totalEmailsSent = 0;
  const reports = [];
  const mockMailSrv = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/send") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        try {
          lastCapturedEmail = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          totalEmailsSent += 1;
          setTimeout(() => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          }, 250);
        } catch {
          res.writeHead(400);
          res.end();
        }
      });
      return;
    }
    if (req.method === "POST" && req.url === "/reset") {
      totalEmailsSent = 0;
      lastCapturedEmail = null;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && req.url === "/last") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ lastEmail: lastCapturedEmail, count: totalEmailsSent }));
      return;
    }
    // 假的 Telegram：回報測試用，不會傳到真的
    if (req.url.endsWith("/sendMessage")) {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const ok = !msg.text.includes("[模擬失敗]");
        if (ok) reports.push(msg);
        res.writeHead(ok ? 200 : 403, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok, description: "mock" }));
      });
      return;
    }
    if (req.url === "/reports") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reports));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => mockMailSrv.listen(0, "127.0.0.1", resolve));
  const mailPort = mockMailSrv.address().port;

  try {
    server = spawn(
      wranglerBin,
      [
        "dev",
        "--local",
        "--port",
        String(PORT),
        "--persist-to",
        tmpDir,
        "--ip",
        "127.0.0.1",
        "--inspector-port",
        String(await pickFreePort()),
        "--var",
        `EMAIL_WEBHOOK_URL:http://127.0.0.1:${mailPort}/send`,
        "--var",
        `TG_API_BASE:http://127.0.0.1:${mailPort}`,
        "--var",
        `TG_REPORT_TOKEN:123456:${"x".repeat(35)}`,
        "--var",
        "TG_REPORT_CHAT:42",
        "--var",
        `ADMIN_BOOTSTRAP_TOKEN:${adminToken}`
      ],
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
    await waitForReady(BASE_URL, server);

    if (picked.has("e2e")) await runScript("tests/e2e-verify.mjs", { TCQ_URL: BASE_URL, TCQ_TEST_ADMIN_TOKEN: adminToken });
    console.log("");
    if (picked.has("security")) await runScript("tests/security-regression.mjs", { TCQ_URL: BASE_URL });
    console.log("");
    if (picked.has("phase2")) await runScript("tests/phase2-features.mjs", {
      TCQ_URL: BASE_URL,
      MOCK_EMAIL_CAPTURE_URL: `http://127.0.0.1:${mailPort}/last`
    });
    console.log("");
    if (picked.has("browser")) await runScript("tests/browser-e2e.mjs", { TCQ_URL: BASE_URL });
    console.log("");
    if (picked.has("devices")) await runScript("tests/device-link-e2e.mjs", { TCQ_URL: BASE_URL });
    console.log("");
    if (picked.has("security")) await runScript("tests/bot-fallback.mjs", {});
    if (picked.has("report")) await runScript("tests/report-e2e.mjs", { TCQ_URL: BASE_URL, MOCK_REPORTS_URL: `http://127.0.0.1:${mailPort}/reports` });
    if (picked.has("home")) await runScript("tests/home-e2e.mjs", { TCQ_URL: BASE_URL });
    if (picked.has("seo")) await runScript("tests/seo-stats-e2e.mjs", { TCQ_URL: BASE_URL });
    if (picked.has("voice")) await runScript("tests/voice-e2e.mjs", { TCQ_URL: BASE_URL });
    console.log("");
    if (picked.has("backup")) await runScript("tests/backup-e2e.mjs", {
      TCQ_URL: BASE_URL,
      MOCK_EMAIL_CAPTURE_URL: `http://127.0.0.1:${mailPort}/last`
    });
  } finally {
    mockMailSrv.close();
    await stopProc(server);
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  console.log("");
  if (picked.has("hibernation")) await runScript("tests/hibernation-persistence.mjs");
}

main().catch((err) => {
  console.error("\n完整測試套件未通過：", err?.message || err);
  process.exit(1);
});
