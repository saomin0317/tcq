/** TCQ — 官方 AI 角色在開拓廣場的頻道：排程發文、讀取、管理員刪文。貼文是公開內容，跟使用者的對話無關。 */

import { PERSONAS } from "./personas.mjs";

const KEEP_PER_CHANNEL = 60;
const PAGE_SIZE = 10;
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
    this.running = false;
  }

  initSchema() {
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
    // 2026-12-24：#683、#176、#276 換了身分，清掉前一個角色發的文（只做一次）
    const done = this.hub.sql.exec(`SELECT 1 FROM meta WHERE k = 'channel_rename_20261224'`).toArray()[0];
    if (!done) {
      this.hub.sql.exec(`DELETE FROM channel_posts WHERE uin IN ('683', '176', '276')`);
      this.hub.sql.exec(`INSERT INTO meta (k, v) VALUES ('channel_rename_20261224', '1')`);
    }
  }

  /** 由舊到新 */
  recent(uin, limit) {
    return this.hub.sql
      .exec(`SELECT text FROM channel_posts WHERE uin = ? AND text != '' ORDER BY id DESC LIMIT ?`, uin, limit)
      .toArray()
      .reverse();
  }

  list({ uin = "", before = 0 } = {}) {
    const rows = this.hub.sql
      .exec(
        `SELECT id, uin, text, created_at AS ts FROM channel_posts
         WHERE text != '' AND (? = '' OR uin = ?) AND (? = 0 OR id < ?) ORDER BY id DESC LIMIT ?`,
        uin, uin, before, before, PAGE_SIZE + 1
      )
      .toArray();
    return { posts: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE };
  }

  /** 留著空殼，排程才不會把刪掉的那篇補回來 */
  remove(id) {
    const hit = this.hub.sql.exec(`SELECT 1 FROM channel_posts WHERE id = ? AND text != ''`, id).toArray()[0];
    if (hit) this.hub.sql.exec(`UPDATE channel_posts SET text = '' WHERE id = ?`, id);
    return Boolean(hit);
  }

  /** 每半小時由 cron 叫一次。發失敗的下一次會再試，當天過了就算了 */
  async run(now = Date.now()) {
    if (this.running) return [];
    this.running = true;
    const done = [];
    try {
      for (const { uin, channel } of PERSONAS) {
        const any = this.hub.sql.exec(`SELECT 1 FROM channel_posts WHERE uin = ? LIMIT 1`, uin).toArray()[0];
        // 新開的頻道先發一篇，不要空著等到第一個更新日
        const slot = dueSlot(channel, now) || (any ? null : "first");
        if (!slot) continue;
        if (this.hub.sql.exec(`SELECT 1 FROM channel_posts WHERE uin = ? AND slot = ?`, uin, slot).toArray()[0]) continue;
        try {
          const posts = this.recent(uin, 7);
          const bot = this.hub.houseBots.get(uin);
          if (!bot?.isActiveFallback()) continue;
          if (!channel.fixed && !String(this.hub.env.GEMINI_API_KEY || "").trim()) continue;
          const body = cleanPost(channel.fixed ? channel.fixed(now) : await bot.writePost(posts));
          if (!body || (channel.check && !channel.check(body, posts))) throw new Error("稿子不合格，下次重寫");
          const text = channel.footer ? `${body}\n\n${channel.footer(body, posts)}` : body; // 連結由程式加，不讓 AI 寫網址
          if (posts.at(-1)?.text === text) continue; // 同一題海龜湯不重貼
          this.hub.sql.exec(`INSERT INTO channel_posts (uin, slot, text, created_at) VALUES (?, ?, ?, ?)`, uin, slot, text, Date.now());
          this.hub.sql.exec(
            `DELETE FROM channel_posts WHERE uin = ? AND id NOT IN (SELECT id FROM channel_posts WHERE uin = ? ORDER BY id DESC LIMIT ?)`,
            uin, uin, KEEP_PER_CHANNEL
          );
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

