#!/usr/bin/env node
/**
 * 將既有本地 .tcq-bot-identity.json (#100) 以標準雙簽章金鑰輪換（POST /api/rotate-keys）
 * 交接給 Cloudflare Durable Object 內建的 24 小時雲端常駐 #100 金鑰對。
 *
 * 優點：完全保留既有聯絡人的端對端 verifyRotationChain 簽章鏈信任，零 TOFU 警告！
 */

import { readFile } from "node:fs/promises";
import { signText } from "../public/crypto.mjs";

const SERVER_URL = (process.env.TCQ_URL || "https://tcq.tw").replace(/\/+$/, "");
const KEY_FILE = process.env.TCQ_KEY_FILE || ".tcq-bot-identity.json";

async function main() {
  const raw = JSON.parse(await readFile(KEY_FILE, "utf8"));
  const uin = String(raw.uin || "");
  const signPrivJwk = raw.keys?.signPrivJwk || raw.signPrivJwk;
  const signPub = raw.keys?.signPub || raw.signPub;
  if (uin !== "100" || !signPrivJwk) {
    throw new Error(`${KEY_FILE} 不是門牌 #100 的有效金鑰檔（讀取到 uin=${uin || "無"}）`);
  }

  // 1. 先查詢雲端內建 #100 候選公鑰（由老 #100 私鑰簽章授權查詢）
  const prepTs = Date.now();
  const prepSig = await signText(`builtin-100-prepare:${prepTs}`, signPrivJwk);
  const prepRes = await fetch(`${SERVER_URL}/api/builtin-100/prepare`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ts: prepTs, sig: prepSig })
  });
  const prepData = await prepRes.json();
  if (!prepRes.ok || !prepData.ok) {
    throw new Error(`取得雲端內建 #100 公鑰失敗：${prepData.error || prepRes.status}`);
  }

  if (prepData.alreadyActive) {
    console.log("✅ 雲端內建 #100 常駐引擎已經是啟用狀態，無須重複交接！");
    return;
  }

  // 2. 使用本地舊 #100 私鑰簽署標準 rotate-keys 訊息，交由伺服器以內建新私鑰補上雙簽章完成原子輪換
  const rotTs = Date.now();
  const msgText = `rotate-keys:100:${prepData.newSignPub}:${prepData.newEncPub}:${rotTs}`;
  const oldSig = await signText(msgText, signPrivJwk);

  const commitRes = await fetch(`${SERVER_URL}/api/builtin-100/activate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ts: rotTs, oldSig })
  });
  const commitData = await commitRes.json();
  if (!commitRes.ok || !commitData.ok) {
    throw new Error(`交接雲端 #100 失敗：${commitData.error || commitRes.status}`);
  }

  console.log(`✅ 門牌 #100 已透過雙簽章 rotationChain (${signPub.slice(0, 10)}... -> ${prepData.newSignPub.slice(0, 10)}...) 無縫交接至 Cloudflare 24h 雲端常駐引擎！`);
}

main().catch((err) => {
  console.error("❌ 交接失敗：", err.message);
  process.exit(1);
});
