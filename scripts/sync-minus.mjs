#!/usr/bin/env node
/** 把 minus.tw 的推薦路線轉成 src/minus-routes.mjs。用法：node scripts/sync-minus.mjs <routes.json> */
import { readFile, writeFile } from "node:fs/promises";

const routes = JSON.parse(await readFile(process.argv[2], "utf8")).map((r) => ({
  name: r.name.trim(),
  url: `https://minus.tw/routes/#${r.level}${r.no}`,
  hard: r.level === "hard",
  time: r.time,
  where: r.where,
  route: r.route,
  stops: r.stops
}));
if (!routes.length || routes.some((r) => !r.name || !r.route)) throw new Error("路線檔不完整");
await writeFile(
  "src/minus-routes.mjs",
  `/**
 * Minus eBike 推薦路線（https://minus.tw/routes/），內容屬金碳洁股份有限公司，不在本專案的授權範圍內。
 * 由 scripts/sync-minus.mjs 產生，不要手改。
 */
export const MINUS_ROUTES = ${JSON.stringify(routes, null, 1)};
`
);
console.log(`已寫入 ${routes.length} 條`);
