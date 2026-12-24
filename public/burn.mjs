/**
 * TCQ — 閱後即焚的規則（不碰畫面、不碰網路，方便測試）。
 * 訊息的 burn 欄位：{} 還沒打開；{ until } 已打開、倒數中；{ gone, seen } 內容已刪，只剩一行紀錄。
 */

export const BURN_KEEP_MS = 24 * 60 * 60 * 1000; // 對方一直沒打開，寄件人這邊也只留 24 小時
/** 舊版頁面看不懂 burn 欄位，只會顯示這句，不會把內容當一般訊息留下 */
export const BURN_FALLBACK_TEXT = "〔閱後即焚訊息〕這裡打不開。請重新整理頁面，再請對方傳一次。";

export const isBurnImage = (mime) => /^image\/(jpeg|png|gif|webp)$/i.test(String(mime || ""));
export const isLiveBurn = (msg) => Boolean(msg?.burn && !msg.burn.gone);

/** 基本 10 秒；長文照字數多給，語音聽完再算 10 秒 */
export function burnSeconds(msg) {
  if (msg.file) return 10 + Math.ceil(Number(msg.file.voiceMs || 0) / 1000);
  return Math.min(180, Math.max(10, Math.ceil(String(msg.text || "").length / 5)));
}

/** 刪掉內容、留下紀錄（要留著號碼，免得備份或其他裝置又把內容補回來） */
export function burnToAsh(msg, seen) {
  for (const key of ["text", "file", "actions", "heard"]) delete msg[key];
  msg.kind = "note";
  msg.burn = { gone: true, seen: Boolean(seen), ...(msg.burn?.tell ? { tell: true } : {}) };
}

export function isBurnDue(msg, now) {
  if (!isLiveBurn(msg)) return false;
  if (msg.burn.until) return msg.burn.until <= now;
  return msg.dir === "out" && Number(msg.ts || 0) + BURN_KEEP_MS <= now;
}

/** 備份、雲端同步、匯出都不帶閱後即焚的訊息 */
export const withoutBurn = (list) => list.filter((m) => !m?.burn);
