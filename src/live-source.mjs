/** 角色要用的即時資料：Ten TV 節目表、dshow 與 PokerScope 的新聞。都是我們自己網站的公開資料 */

const clean = (s, max) =>
  String(s || "")
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e])
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export function readFeed(xml, prefix) {
  const field = (item, tag) => item.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1];
  return [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/g)]
    .map(([, item]) => ({
      title: clean(field(item, "title"), 90),
      link: clean(field(item, "link"), 200),
      at: Date.parse(clean(field(item, "pubDate"), 60)) || 0,
      kind: clean(field(item, "category"), 20),
      // dshow 有些條目只有「整理自某處」的制式說明，沒有內容
      note: /^本則消息整理自/.test(clean(field(item, "description"), 20)) ? "" : clean(field(item, "description"), 160)
    }))
    .filter((n) => n.title && n.link.startsWith(prefix))
    .sort((a, b) => b.at - a.at)
    .slice(0, 24);
}

export const readBoard = (json) =>
  (json?.stations || []).slice(0, 12).map((s) => ({
    num: Number(s.num),
    name: clean(s.name, 20),
    about: clean(s.tagline, 60),
    now: s.id === "newslive" ? "" : clean(s.now?.title, 90) // 新聞台的標題多半是政治，不給角色拿來聊
  }));

const SOURCES = {
  tentv: { url: "https://satsumacreative.tw/tentv/api/board.php", freshMs: 3 * 60000, staleMs: 0, read: async (r) => readBoard(await r.json()) },
  dshow: { url: "https://dshow.com.tw/rss.xml", freshMs: 20 * 60000, staleMs: 86400000, read: async (r) => readFeed(await r.text(), "https://dshow.com.tw/") },
  poker: { url: "https://thepokerscope.com/feed.xml", freshMs: 20 * 60000, staleMs: 86400000, read: async (r) => readFeed(await r.text(), "https://thepokerscope.com/") }
};

/** 回傳清單；拿不到回空陣列，角色會老實說現在查不到 */
export async function loadLive(hub, name, now = Date.now()) {
  const source = SOURCES[name];
  if (!source) return [];
  const key = `live_${name}`;
  const row = hub.sql?.exec(`SELECT v FROM meta WHERE k = ?`, key).toArray()[0];
  const saved = row ? JSON.parse(row.v) : null;
  if (saved && now - saved.at < source.freshMs) return saved.items;
  try {
    const res = await fetch(source.url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const items = await source.read(res);
    if (!items.length) throw new Error("沒有內容");
    hub.sql?.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, key, JSON.stringify({ at: now, items }));
    return items;
  } catch (err) {
    console.error(`[live-${name}]`, err?.name, String(err?.message || "").slice(0, 120));
    return saved && now - saved.at < source.staleMs ? saved.items : [];
  }
}
