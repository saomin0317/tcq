/** 94Eat 角色找店：問我們自己的 94eat.com，清單由程式排版，AI 碰不到店名 */

import { sha256B64Url } from "./email-vault.mjs";

const EAT_URL = "https://94eat.com";
const DAILY_LOOKUPS = 80; // 每查一個新地方都要付 Google 地圖費用，另外設上限
const MONTHLY_LOOKUPS = 300; // 94eat 的 Google 地圖額度是按月算的，這裡再設一道月上限，免得被人慢慢用光
const FALLBACK = "你可以直接到 https://94eat.com/app 打地名找。";

function takeLookup(hub) {
  const day = new Date().toISOString().slice(0, 10);
  const row = hub.sql.exec(`SELECT v FROM meta WHERE k = ?`, "eat_lookups").toArray()[0];
  const last = row ? JSON.parse(row.v) : null;
  const count = last?.day === day ? last.count : 0;
  if (count >= (Number(hub.env.TCQ_EAT_DAILY_LOOKUPS) || DAILY_LOOKUPS)) return "今天";
  const month = day.slice(0, 7);
  const mRow = hub.sql.exec(`SELECT v FROM meta WHERE k = ?`, "eat_lookups_month").toArray()[0];
  const mLast = mRow ? JSON.parse(mRow.v) : null;
  const mCount = mLast?.month === month ? mLast.count : 0;
  if (mCount >= (Number(hub.env.TCQ_EAT_MONTHLY_LOOKUPS) || MONTHLY_LOOKUPS)) return "這個月";
  hub.sql.exec(
    `INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    "eat_lookups_month",
    JSON.stringify({ month, count: mCount + 1 })
  );
  hub.sql.exec(
    `INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`,
    "eat_lookups",
    JSON.stringify({ day, count: count + 1 })
  );
  return "";
}

export function formatCards(place, cards) {
  const list = cards.slice(0, 3).map((c, i) => {
    // 「最近沒吃過」是給 94eat 老用戶的理由，這裡的人是第一次來，不印
    const why = (c.reasons || []).filter((r) => !r.startsWith("最近沒吃過")).join("，");
    const kind = c.cuisine && c.cuisine !== "其他" ? `（${c.cuisine}）` : "";
    const name = String(c.name).split("/")[0].slice(0, 30); // 有些店把一串關鍵字塞進店名
    return `${i + 1}. ${name}${kind}\n${why}\n${EAT_URL}${c.go}`;
  });
  return `${place}附近，${["", "只找到這一家", "這兩家挑一家", "這三家挑一家"][list.length]}：\n\n${list.join("\n\n")}\n\n想看別的就說「換一批」。`;
}

export async function findFood(hub, senderKey, place, price) {
  const full = takeLookup(hub);
  if (full) return `${full}幫太多人找過了，${full === "今天" ? "明天" : "下個月"}再來。${FALLBACK}`;
  try {
    // 給 94eat 的是打亂過的代號，用來避免重複推薦，認不出是哪個 TCQ 號碼
    const wid = `tcq-${(await sha256B64Url(`${hub.privacySalt}:eat:${senderKey}`)).slice(0, 24)}`;
    const res = await fetch(`${EAT_URL}/api/eat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wid, q: place, price: ["cheap", "normal"].includes(price) ? price : "any", more: 1 }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json();
    if (data.cards?.length) return formatCards(place, data.cards);
    const why = String(data.message || data.error?.message || data.error || "").slice(0, 120);
    return `${why || `${place}附近現在挑不出來。`}\n換個附近的車站或路口再說一次，或${FALLBACK}`;
  } catch (err) {
    console.error("[eat]", err?.name, String(err?.message || "").slice(0, 120));
    return `現在查不到店家資料。${FALLBACK}`;
  }
}
