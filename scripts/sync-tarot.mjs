#!/usr/bin/env node
/** 把相對塔羅的牌義檔轉成 src/relative-tarot.mjs。用法：node scripts/sync-tarot.mjs <card-meanings.json> */
import { readFile, writeFile } from "node:fs/promises";

const cards = JSON.parse(await readFile(process.argv[2], "utf8"));
const index = await (await fetch("https://tarot-ai.saomin.tw/cards/")).text();
const slugs = new Map([...index.matchAll(/<h3 class="card-name"><a href="\/cards\/([a-z0-9-]+)\/">([^<]+)<\/a>/g)].map((m) => [m[2], m[1]]));
const rows = Object.entries(cards).map(([name, c]) => ({ name, slug: slugs.get(name), core: c.core, up: c.upright, rv: c.reversed }));
if (rows.length !== 78 || rows.some((r) => !r.slug || !r.core || !r.up || !r.rv)) throw new Error(`牌義檔不完整（${rows.length} 張）`);
await writeFile(
  "src/relative-tarot.mjs",
  `/**
 * 相對塔羅 Tarot Relatively 78 張牌義（https://tarot-ai.saomin.tw/cards/）
 * © 薩摩創意 Satsuma Creative。這份牌義不在本專案的授權範圍內，不可另作他用。
 * 由 scripts/sync-tarot.mjs 產生，不要手改。
 */
export const RELATIVE_TAROT = ${JSON.stringify(rows, null, 1)};
`
);
console.log(`已寫入 ${rows.length} 張`);
