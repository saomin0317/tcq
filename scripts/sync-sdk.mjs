#!/usr/bin/env node
/**
 * 同步 public/crypto.mjs、bot/tcq-bot-sdk.mjs 與 workspace/company-workspace-hub.mjs 至公開靜態下載目錄 public/sdk/
 * 自動補上 MIT 授權標頭並將內部相對路徑轉換為同目錄引用（零外部相依）。
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "public", "sdk");

const MIT_HEADER = `/**
 * @license MIT
 * Copyright (c) 2026 Satsuma Creative (薩摩創意) · https://tcq.tw
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files to use, copy, modify,
 * merge, publish, distribute, sublicense, and/or sell copies of the Software.
 */
`;

function injectMitHeader(src) {
  if (src.startsWith("#!")) {
    const nl = src.indexOf("\n");
    return src.slice(0, nl + 1) + MIT_HEADER + "\n" + src.slice(nl + 1);
  }
  return MIT_HEADER + "\n" + src;
}

async function main() {
  await mkdir(outDir, { recursive: true });

  const cryptoSrc = await readFile(path.join(rootDir, "public", "crypto.mjs"), "utf8");
  const sdkSrc = await readFile(path.join(rootDir, "bot", "tcq-bot-sdk.mjs"), "utf8");
  const wsHubSrc = await readFile(path.join(rootDir, "workspace", "company-workspace-hub.mjs"), "utf8");

  const standaloneSdk = sdkSrc.replace(
    /from\s+["']\.\.\/public\/crypto\.mjs["']/g,
    'from "./crypto.mjs"'
  );

  const standaloneWsHub = wsHubSrc
    .replace(/from\s+["']\.\.\/bot\/tcq-bot-sdk\.mjs["']/g, 'from "./tcq-bot-sdk.mjs"')
    .replace(/from\s+["']\.\.\/public\/crypto\.mjs["']/g, 'from "./crypto.mjs"');

  await writeFile(path.join(outDir, "crypto.mjs"), injectMitHeader(cryptoSrc), "utf8");
  await writeFile(path.join(outDir, "tcq-bot-sdk.mjs"), injectMitHeader(standaloneSdk), "utf8");
  await writeFile(path.join(outDir, "company-workspace-hub.mjs"), injectMitHeader(standaloneWsHub), "utf8");

  console.log("[sync-sdk] 已同步更新 public/sdk/ (crypto.mjs, tcq-bot-sdk.mjs, company-workspace-hub.mjs)");
}

main().catch((err) => {
  console.error("[sync-sdk] 失敗：", err);
  process.exit(1);
});
