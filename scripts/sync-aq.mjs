#!/usr/bin/env node
/** 從問問題 AQ 的公開題庫挑一小份給 #768 用。用法：node scripts/sync-aq.mjs */
import { writeFile } from "node:fs/promises";

const CATEGORIES = ["台灣小吃", "台語", "台灣童年懷舊", "世界地理", "成語修辭", "港片經典", "台灣藝文", "三國歷史", "日本戰國歷史", "台灣棒球"];
const PER_CATEGORY = 15;
const seed = await (await fetch("https://grabquiz.com/assets/assets/data/questions_seed.json")).json();
const out = CATEGORIES.flatMap((category) => {
  const rows = seed.filter((q) => q.category === category && q.wrong?.length === 3 && q.question.length <= 70);
  if (rows.length < PER_CATEGORY) throw new Error(`${category} 題目不夠`);
  return Array.from({ length: PER_CATEGORY }, (_, i) => rows[Math.floor((i * rows.length) / PER_CATEGORY)]);
}).map((q, i) => {
  const answer = (Math.imul(i + 1, 2654435761) >>> 18) % 4; // 選項順序固定，同一題每次看到都一樣
  const options = [...q.wrong];
  options.splice(answer, 0, q.correct);
  return { category: q.category, question: q.question.trim(), options, answer };
});
await writeFile(
  "src/aq-questions.mjs",
  `/**
 * 問問題 AQ（https://grabquiz.com/）題庫的一小部分，題目不在本專案的授權範圍內。
 * 由 scripts/sync-aq.mjs 產生，不要手改。題號就是順序，重新產生會讓舊頻道文的題號對不上。
 */
export const AQ_QUESTIONS = [
${out.map((q) => "  " + JSON.stringify(q)).join(",\n")}
];
`
);
console.log(`已寫入 ${out.length} 題`);
