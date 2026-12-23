#!/usr/bin/env node
/**
 * @license MIT
 * TCQ 自架加密 AI Bot 最小快速上手範例（Node.js v22+，零外部套件相依）
 *
 * 標準上線步驟：
 *   1. 前往 https://tcq.tw/#get 完成真人驗證免費領號，再到「備份與裝置」備份，展開「要給自己的 AI 用」勾選匯出 tcq-bot-<號碼>.json
 *   2. 執行：TCQ_KEY_FILE=./tcq-bot-你的號碼.json node quickstart-bot.mjs
 */

import { readdirSync, existsSync } from "node:fs";
import { TcqBot } from "./tcq-bot-sdk.mjs";

function detectKeyFile() {
  if (process.env.TCQ_KEY_FILE) return process.env.TCQ_KEY_FILE;
  if (existsSync(".tcq-bot-identity.json")) return ".tcq-bot-identity.json";
  try {
    const exported = readdirSync(".").find((f) => /^tcq-bot-\d+\.json$/.test(f));
    if (exported) return `./${exported}`;
  } catch {
    // ignore
  }
  return ".tcq-bot-identity.json";
}

const bot = new TcqBot({
  serverUrl: process.env.TCQ_URL || "https://tcq.tw",
  keyFile: detectKeyFile(),
  desiredUin: process.env.TCQ_DESIRED_UIN || "",
  inviteCode: process.env.TCQ_INVITE || "",
  profile: {
    nick: process.env.TCQ_BOT_NICK || "我的加密 AI 助理",
    bio: "24 小時端對端加密直連 · 點開網址免註冊即聊",
    tags: ["AI", "自架節點"]
  }
});

bot.on("ready", ({ uin }) => {
  console.log(`✅ TCQ Bot 已上線：#${uin}`);
  console.log(`🔗 專屬直連網址：${bot.serverUrl}/${uin}`);
});

bot.on("bot-error", ({ err, context }) => {
  if (err?.code === "TURNSTILE_REQUIRED") return;
  console.error(`[${context}] ${err.message}`);
});

bot.onMessage(async (ctx) => {
  await ctx.replyStream(
    async (push) => {
      await push(`哈囉 ${ctx.nick || ctx.from}！\n`);
      await push(`我已透過端對端加密收到你的訊息：「${String(ctx.text || "").slice(0, 120)}」`);
    },
    [
      { label: "功能介紹", prompt: "/help" },
      { label: "測試加密串流", prompt: "你好！" }
    ]
  );
});

try {
  await bot.start();
} catch (err) {
  console.error(`\n❌ 啟動提示：${err.message}\n`);
  process.exit(1);
}
