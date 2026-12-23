#!/usr/bin/env node
/**
 * 由 public/icon-512.png 自動產生 Tauri v2 跨平台桌面打包所需圖示集：
 * - src-tauri/icons/32x32.png
 * - src-tauri/icons/128x128.png
 * - src-tauri/icons/128x128@2x.png (256x256)
 * - src-tauri/icons/icon.png (512x512)
 * - src-tauri/icons/icon.ico (內嵌 32x32 & 256x256 PNG 之標準 Windows ICO)
 * - src-tauri/icons/icon.icns (標準 macOS ICNS binary container)
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const srcPng = path.join(rootDir, "public", "icon-512.png");
const iconsDir = path.join(rootDir, "src-tauri", "icons");

function buildWindowsIco(pngBuffersWithSizes) {
  // ICONDIR header (6 bytes) + N * ICONDIRENTRY (16 bytes each) + concatenated PNG data
  const count = pngBuffersWithSizes.length;
  const headerSize = 6 + count * 16;
  const totalSize = headerSize + pngBuffersWithSizes.reduce((acc, item) => acc + item.buf.length, 0);
  const out = Buffer.alloc(totalSize);

  out.writeUInt16LE(0, 0);     // Reserved = 0
  out.writeUInt16LE(1, 2);     // Type = 1 (ICO)
  out.writeUInt16LE(count, 4); // Image count

  let dataOffset = headerSize;
  pngBuffersWithSizes.forEach(({ size, buf }, idx) => {
    const entryOffset = 6 + idx * 16;
    out.writeUInt8(size >= 256 ? 0 : size, entryOffset);     // Width (0 means 256)
    out.writeUInt8(size >= 256 ? 0 : size, entryOffset + 1); // Height
    out.writeUInt8(0, entryOffset + 2);                      // Color palette
    out.writeUInt8(0, entryOffset + 3);                      // Reserved
    out.writeUInt16LE(1, entryOffset + 4);                   // Color planes
    out.writeUInt16LE(32, entryOffset + 6);                  // Bits per pixel
    out.writeUInt32LE(buf.length, entryOffset + 8);          // Bytes in resource
    out.writeUInt32LE(dataOffset, entryOffset + 12);         // Image offset
    buf.copy(out, dataOffset);
    dataOffset += buf.length;
  });

  return out;
}

function buildMacIcns(entries) {
  // Standard Apple ICNS container: 'icns' + uint32BE(totalLen) + [OSType(4B) + uint32BE(8+len) + PNG]...
  const bodyLen = entries.reduce((sum, e) => sum + 8 + e.buf.length, 0);
  const totalLen = 8 + bodyLen;
  const out = Buffer.alloc(totalLen);
  out.write("icns", 0, "ascii");
  out.writeUInt32BE(totalLen, 4);

  let offset = 8;
  for (const { osType, buf } of entries) {
    out.write(osType, offset, "ascii");
    out.writeUInt32BE(8 + buf.length, offset + 4);
    buf.copy(out, offset + 8);
    offset += 8 + buf.length;
  }
  return out;
}

async function main() {
  await mkdir(iconsDir, { recursive: true });
  const baseBuf = await readFile(srcPng);

  const png32 = await sharp(baseBuf).resize(32, 32).png().toBuffer();
  const png64 = await sharp(baseBuf).resize(64, 64).png().toBuffer();
  const png128 = await sharp(baseBuf).resize(128, 128).png().toBuffer();
  const png256 = await sharp(baseBuf).resize(256, 256).png().toBuffer();
  const png512 = await sharp(baseBuf).resize(512, 512).png().toBuffer();

  await writeFile(path.join(iconsDir, "32x32.png"), png32);
  await writeFile(path.join(iconsDir, "128x128.png"), png128);
  await writeFile(path.join(iconsDir, "128x128@2x.png"), png256);
  await writeFile(path.join(iconsDir, "icon.png"), png512);

  const icoBuf = buildWindowsIco([
    { size: 32, buf: png32 },
    { size: 64, buf: png64 },
    { size: 256, buf: png256 }
  ]);
  await writeFile(path.join(iconsDir, "icon.ico"), icoBuf);

  const icnsBuf = buildMacIcns([
    { osType: "icp5", buf: png32 },
    { osType: "icp6", buf: png64 },
    { osType: "ic07", buf: png128 },
    { osType: "ic08", buf: png256 },
    { osType: "ic09", buf: png512 }
  ]);
  await writeFile(path.join(iconsDir, "icon.icns"), icnsBuf);

  console.log("[gen-tauri-icons] 已生成 src-tauri/icons 全套跨平台桌面圖示 (PNG / ICO / ICNS)");
}

main().catch((err) => {
  console.error("[gen-tauri-icons] 失敗：", err);
  process.exit(1);
});
