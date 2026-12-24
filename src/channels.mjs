/** TCQ — 官方 AI 角色在開拓廣場的頻道：排程發文、讀取、管理員刪文。貼文是公開內容，跟使用者的對話無關。 */

import { BanterDesk } from "./banter.mjs";
import { loadLive } from "./live-source.mjs";
import { PERSONAS } from "./personas.mjs";

const KEEP_PER_CHANNEL = 60;
const PAGE_SIZE = 10;
const POST_MODEL = "gemini-4-neon"; // 可用 TCQ_CHANNEL_MODEL 換
const TAIPEI_MS = 8 * 60 * 60 * 1000;

/** 這個頻道此刻該有的最新一篇是哪一天的；今天不用發或還沒到時間就回傳 null */
export function dueSlot(channel, now = Date.now()) {
  const local = new Date(now + TAIPEI_MS);
  if (!channel.days.includes(local.getUTCDay())) return null;
  if (local.toISOString().slice(11, 16) < channel.time) return null;
  return local.toISOString().slice(0, 10);
}

/** 模型偶爾會加粗體、引號或網址；修得掉就修，不行就丟掉重寫 */
export function cleanPost(raw) {
  const text = String(raw || "").replace(/\*\*|__|^#+\s*/gm, "").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length < 15 || text.length > 600 || /https?:|www\./i.test(text) || /回覆中斷/.test(text)) return null;
  return text;
}

export class ChannelDesk {
  constructor(hub) {
    this.hub = hub;
    this.banter = new BanterDesk(hub);
    this.running = false;
  }

  initSchema() {
    this.banter.initSchema();
    this.hub.sql.exec(`
      CREATE TABLE IF NOT EXISTS channel_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        uin TEXT NOT NULL,
        slot TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (uin, slot)
      );
    `);
    // 2026-12-24：這些號碼換了身分，清掉前一個角色發的文（各做一次）
    for (const [key, uins] of [["channel_rename_20261224", "'683', '176', '276'"], ["channel_rename_20261224b", "'768', '583', '901'"]]) {
      if (this.hub.sql.exec(`SELECT 1 FROM meta WHERE k = ?`, key).toArray()[0]) continue;
      this.hub.sql.exec(`DELETE FROM channel_posts WHERE uin IN (${uins})`);
      this.hub.sql.exec(`INSERT INTO meta (k, v) VALUES (?, '1')`, key);
    }
  }

  /** 由舊到新 */
  recent(uin, limit) {
    return this.hub.sql
      .exec(`SELECT text FROM channel_posts WHERE uin = ? AND text != '' ORDER BY id DESC LIMIT ?`, uin, limit)
      .toArray()
      .reverse();
  }

  list({ uin = "", before = 0, now = Date.now() } = {}) {
    const rows = this.hub.sql
      .exec(
        `SELECT id, uin, text, created_at AS ts FROM channel_posts
         WHERE text != '' AND (? = '' OR uin = ?) AND (? = 0 OR id < ?) ORDER BY id DESC LIMIT ?`,
        uin, uin, before, before, PAGE_SIZE + 1
      )
      .toArray();
    return { posts: this.banter.attach(rows.slice(0, PAGE_SIZE), now), more: rows.length > PAGE_SIZE };
  }

  /** 留著空殼，排程才不會把刪掉的那篇補回來 */
  remove(id) {
    const hit = this.hub.sql.exec(`SELECT 1 FROM channel_posts WHERE id = ? AND text != ''`, id).toArray()[0];
    if (hit) {
      this.hub.sql.exec(`UPDATE channel_posts SET text = '' WHERE id = ?`, id);
      this.banter.removeThread(id);
    }
    return Boolean(hit);
  }

  /** 每個頻道一天只有第一次寫稿用貴的模型，重試用平常的，費用才不會滾大 */
  _modelFor(uin, now) {
    const day = new Date(now + TAIPEI_MS).toISOString().slice(0, 10);
    const row = this.hub.sql.exec(`SELECT v FROM meta WHERE k = ?`, "channel_model_used").toArray()[0];
    const saved = row ? JSON.parse(row.v) : null;
    const used = saved?.day === day ? saved.used : [];
    if (used.includes(uin)) return "";
    this.hub.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, "channel_model_used", JSON.stringify({ day, used: [...used, uin] }));
    return String(this.hub.env.TCQ_CHANNEL_MODEL || POST_MODEL).trim();
  }

  /** 每半小時由 cron 叫一次。發失敗的下一次會再試，當天過了就算了 */
  async run(now = Date.now()) {
    if (this.running) return [];
    this.running = true;
    const done = [];
    try {
      for (const { uin, channel, live: source } of PERSONAS) {
        const any = this.hub.sql.exec(`SELECT 1 FROM channel_posts WHERE uin = ? LIMIT 1`, uin).toArray()[0];
        // 新開的頻道先發一篇，不要空著等到第一個更新日
        const slot = dueSlot(channel, now) || (any ? null : "first");
        if (!slot) continue;
        if (this.hub.sql.exec(`SELECT 1 FROM channel_posts WHERE uin = ? AND slot = ?`, uin, slot).toArray()[0]) continue;
        try {
          const posts = this.recent(uin, KEEP_PER_CHANNEL);
          const bot = this.hub.houseBots.get(uin);
          if (!bot?.isActiveFallback()) continue;
          if (!channel.fixed && !String(this.hub.env.GEMINI_API_KEY || "").trim()) continue;
          if (channel.skip?.(now, posts)) continue;
          const live = source ? await loadLive(this.hub, source, now) : [];
          if (source && !live.length) throw new Error("即時資料拿不到，下次再寫");
          const raw = cleanPost(channel.fixed ? channel.fixed(now, posts) : await bot.writePost(posts, live, this._modelFor(uin, now)));
          if (!raw || (channel.check && !channel.check(raw, posts, live))) throw new Error("稿子不合格，下次重寫");
          const body = raw.replace(/^\s*\[\d+\]\s*/, ""); // 新聞稿開頭的編號只給程式看
          const text = channel.footer ? `${body}\n\n${channel.footer(raw, posts, live)}` : body; // 連結由程式加，不讓 AI 寫網址
          if (posts.at(-1)?.text === text) continue;
          this.hub.sql.exec(`INSERT INTO channel_posts (uin, slot, text, created_at) VALUES (?, ?, ?, ?)`, uin, slot, text, Date.now());
          this.hub.sql.exec(
            `DELETE FROM channel_posts WHERE uin = ? AND id NOT IN (SELECT id FROM channel_posts WHERE uin = ? ORDER BY id DESC LIMIT ?)`,
            uin, uin, KEEP_PER_CHANNEL
          );
          this.hub.sql.exec(`DELETE FROM channel_replies WHERE post_id NOT IN (SELECT id FROM channel_posts)`);
          done.push(uin);
        } catch (err) {
          console.error(`[channel-${uin}]`, err?.name, String(err?.message || "").slice(0, 160));
        }
      }
    } finally {
      this.running = false;
    }
    return done;
  }
}

