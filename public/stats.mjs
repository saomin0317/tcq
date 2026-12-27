/**
 * TCQ — 人次統計（Google Analytics 4）
 * 不載入 Google 的程式碼：它若在這個網頁裡執行，就讀得到對話和鑰匙。
 * 只由我們自己送出首頁、說明頁、領號成功三種紀錄；聊天畫面和號碼頁不送，也不帶號碼。
 * 編號只活在這個分頁，關掉就沒了，所以認不出同一個人下次再來。
 */

const GA_ID = "G-W2RR0E45VT";
const ENDPOINT = "https://www.google-analytics.com/g/collect";
const KEY = "tcq-stats";
const PAGES = { "/": "TCQ 首頁", "/sdk/": "TCQ Bot SDK", "/chat-without-adding-friends/": "不用加好友就能聊天的方法" };

const off = location.hostname !== "tcq.tw" || navigator.globalPrivacyControl || navigator.doNotTrack === "1";
const sent = new Set();

function visit() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(KEY));
    if (saved?.cid) return { ...saved, isNew: false };
  } catch {
    // 讀不到就當新的
  }
  const now = Math.floor(Date.now() / 1000);
  const v = { cid: `${crypto.getRandomValues(new Uint32Array(1))[0]}.${now}`, sid: String(now) };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    // 無痕模式可能不給存
  }
  return { ...v, isNew: true };
}

/** 只留 utm 標記。開頁時先記下，之後網址列會換掉 */
const utm = new URLSearchParams([...new URLSearchParams(location.search)].filter(([k]) => /^utm_(source|medium|campaign)$/.test(k)));
export const utmQuery = utm.size ? `?${utm}` : "";

/** 來源只留網域，網址只留 utm 標記 */
function cleanSource() {
  let from = "";
  try {
    const ref = new URL(document.referrer);
    if (ref.hostname !== location.hostname) from = `${ref.origin}/`;
  } catch {
    // 沒有來源
  }
  return { from, query: utmQuery };
}

export function countEvent(name, page = "/") {
  if (off || sent.has(name)) return;
  sent.add(name);
  const v = visit();
  const { from, query } = cleanSource();
  const params = new URLSearchParams({
    v: "2",
    tid: GA_ID,
    cid: v.cid,
    sid: v.sid,
    sct: "1",
    seg: "1",
    npa: "1",
    _s: String(sent.size),
    en: name,
    dl: `https://tcq.tw${page}${name === "page_view" ? query : ""}`,
    dt: PAGES[page],
    ul: navigator.language.toLowerCase(),
    _et: "1"
  });
  if (from && name === "page_view") params.set("dr", from);
  if (v.isNew) {
    params.set("_ss", "1");
    params.set("_fv", "1");
  }
  fetch(`${ENDPOINT}?${params}`, { method: "POST", mode: "no-cors", credentials: "omit", keepalive: true }).catch(() => {});
}
