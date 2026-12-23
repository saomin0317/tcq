#!/usr/bin/env node
/** TCQ — #100 客服：主模型卡住時換備用模型（假的 Google 伺服器，不花錢） */
import assert from "node:assert/strict";
import { BuiltinConciergeBot } from "../src/builtin-bot.mjs";

const make = () => {
  const bot = Object.create(BuiltinConciergeBot.prototype);
  bot.hub = { env: { GEMINI_API_KEY: "x" } };
  bot.primaryDownUntil = 0;
  bot.firstTokenMs = 200;
  return bot;
};
const calls = [];
let primary = "hang";
const sse = (...events) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""));
const delta = (text) => ({ event_type: "step.delta", delta: { type: "text", text } });

globalThis.fetch = async (url, init) => {
  const { model } = JSON.parse(init.body);
  calls.push(model);
  if (model !== "gemini-4-hydrogen") return sse(delta("備用"), delta("回答"));
  if (primary === "ok") return sse(delta("主模型"));
  if (primary === "500") return new Response("", { status: 500 });
  if (primary === "midway") return sse(delta("講到一半"), { event_type: "error", error: { message: "boom" } });
  // 連上了但一直不吐字
  return new Response(new ReadableStream({ start: (c) => init.signal.addEventListener("abort", () => c.error(init.signal.reason)) }));
};

const ask = async (bot) => {
  calls.length = 0;
  let out = "";
  for await (const t of bot._streamGemini([{ role: "user", text: "hi" }])) out += t;
  return out;
};

console.error = () => {};
for (const mode of ["hang", "500"]) {
  primary = mode;
  const bot = make();
  assert.equal(await ask(bot), "備用回答");
  assert.equal(calls.length, 2);
  assert.equal(await ask(bot), "備用回答");
  assert.equal(calls.length, 1, "冷卻期間直接用備用");
  bot.primaryDownUntil = 0;
  primary = "ok";
  assert.equal(await ask(bot), "主模型", "恢復後用回主模型");
}
primary = "midway";
await assert.rejects(ask(make()), /boom/);
assert.equal(calls.length, 1, "講到一半斷掉不能重答一次");
console.log("[PASS] B-1. #100 主模型卡住或出錯會換備用，恢復後換回來");
