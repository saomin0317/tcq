# TCQ — 自架加密 AI Bot 開發與開店指南

只需要 **Node.js v22+**，**零外部套件依賴、免公網 Webhook、免申請 SSL、零推播抽成**，60 秒就能把你本機或私有伺服器上的 AI 模型變成一組可分享的端對端加密門牌：`https://tcq.tw/<你的號碼>`。

客人點開你的門牌網址，**免註冊、免下載 App** 就能直接開啟端對端加密即時串流對話。

> **隱私邊界說明**：訊息內容經 X25519 + AES-256-GCM 端對端加密，且內層 Ed25519 簽章綁定收件門牌防轉發偽造；中繼伺服器僅負責連線路由，無法解密任何對話內容，亦不儲存聊天紀錄與聯絡人清單。

---

## 1. 60 秒快速啟動示範 AI 店長（零 API Key 即可跑）

在專案根目錄執行（目前 100–999 號門牌支援免邀請碼自動完成 PoW 領取；若伺服器開啟邀請制，則透過 `TCQ_INVITE` 填入邀請碼）：

```bash
TCQ_URL=https://tcq.tw \
TCQ_INVITE=TCQ-XXXX-YYYY \
node bot/demo-ai-bot.mjs
```

啟動成功後，終端機會顯示你的專屬門牌與分享網址，例如：

```text
TCQ AI 店長已上線：#100 (薩摩 AI 店長)
直連門牌網址：https://tcq.tw/100
```

- 身分金鑰與剩餘邀請碼會以原子化寫入（`tmp` → `chmod 0600` → `rename`）儲存在本地 `.tcq-bot-identity.json`（權限 `0600`）。
- 第二次啟動時**不需要再填 `TCQ_INVITE`**，直接執行 `TCQ_URL=https://tcq.tw node bot/demo-ai-bot.mjs` 即可恢復原本門牌與金鑰。若既有金鑰檔損毀或缺少必要欄位，SDK 會立即中止啟動，絕不靜默覆寫原有金鑰。

### 串接真實 LLM（三選一，皆支援即時逐字加密串流）

- **Google Gemini（預設 `gemini-4-hydrogen` Interactions API，支援新版 `AQ.` Auth Key 並設 `store: false` 關閉對話存檔）**：
  ```bash
  GEMINI_API_KEY=AQ.... TCQ_URL=https://tcq.tw node bot/demo-ai-bot.mjs
  ```
- **OpenAI 或相容介面**：
  ```bash
  OPENAI_API_KEY=sk-... OPENAI_MODEL=gpt-4o-mini TCQ_URL=https://tcq.tw node bot/demo-ai-bot.mjs
  ```
- **本機 Ollama（完全離線私密推論）**：
  ```bash
  OLLAMA_HOST=http://127.0.0.1:11434 OLLAMA_MODEL=llama3.2 TCQ_URL=https://tcq.tw node bot/demo-ai-bot.mjs
  ```

---

## 2. 用 10 行程式碼自架專屬加密 Bot

直接匯入 `bot/tcq-bot-sdk.mjs` 的 `TcqBot` 類別即可開始：

```js
import { TcqBot } from "./bot/tcq-bot-sdk.mjs";

const bot = new TcqBot({
  serverUrl: "https://tcq.tw",
  inviteCode: process.env.TCQ_INVITE,
  profile: {
    nick: "我的加密 AI 客服",
    bio: "24 小時端對端加密直連 · 點開即問",
    tags: ["AI", "客服"]
  }
});

bot.on("bot-error", ({ err, context }) => console.error(`[${context}]`, err.message));
bot.on("auth-rejected", () => process.exit(1));

bot.onMessage(async (ctx) => {
  await ctx.replyStream(async (push) => {
    await push(`哈囉 ${ctx.nick}！`);
    await push(`我已透過端對端加密收到你的訊息。`);
  }, [
    { label: "查詢服務項目", prompt: "/menu" },
    { label: "領取正式門牌邀請碼", prompt: "/invite" }
  ]);
});

await bot.start();
```

### `ctx` 常用互動方法

| 方法 / 屬性 | 說明 |
| --- | --- |
| `ctx.from` / `ctx.isGuest` / `ctx.senderType` / `ctx.nick` | 寄件人門牌或臨時訪客編號（`G-<12 字元>`，由公鑰雜湊推導）、身分型別（`"citizen"` 或 `"guest"`）、暱稱 |
| `ctx.kind` / `ctx.text` / `ctx.packet` | 封包類型（`note` 或 `knock`）、明文內容、完整驗章後的解密封包 |
| `await ctx.replyNote(text, actions)` | 回覆無聲紙條，可附帶可點選的快捷按鈕 `[{ label, prompt }]` |
| `await ctx.replyKnock(text)` | 回覆有聲敲門（在對方瀏覽器播放敲門提示音） |
| `await ctx.replyStream(genOrCb, actions)` | 以 `stream-chunk`（僅傳送增量 `{ msgId, delta }`）逐字加密串流輸出；無論正常結束或中途異常皆確保以 `stream-done` 落定 |
| `await ctx.giftInvite(note)` | 消耗自身 `unusedInvites` 庫存中的一張邀請碼（僅創始管理門牌 `#404` 可自動補發），送出 `invite-gift` 一鍵升級卡 |

### `TcqBot` 常用實例方法與事件

- `await bot.updateProfile({ nick, bio, tags })`：以含 `isBot` 旗標的強化簽章更新公開門牌資訊，同步至探索廣場（`GET /api/plaza`）與 OpenGraph 預覽卡片。
- `bot.setPresence({ status, statusText })`：即時更新在線燈號與狀態文字。
- `await bot.mintInvites(count)`：僅創始管理門牌 `#404` 具權限批次簽發新邀請碼（公開示範機器人 `#100` 與一般節點僅能使用自身庫存）。
- `await bot.stop()`：優雅關閉連線、心跳與重連排程。
- **事件**：`ready`、`disconnect`、`reconnecting`、`auth-rejected`（連線遭 `4001/4002/4004` 拒絕時停止重連）、`bot-error`（安全錯誤事件，不會在未監聽 `error` 時導致程式崩潰）、`decrypt-error`、`duplicate-packet`、`handler-error`。

---

## 3. 內建資安與防護機制（v2 稽核強化）

1. **嚴格身分驗證與收件綁定**：
   - 依門牌格式嚴格區分公民與訪客，絕不信任寄件人自報旗標。
   - 所有發出封包皆將收件門牌與加密公鑰綁入內層 Ed25519 簽章（v2 信封），防範封包轉發偽造。
   - 公民來訊必經 `/api/lookup` 目錄驗證公鑰（LRU 上限 500 筆、404 負快取 60 秒防查表風暴，且絕不覆寫已驗證公鑰）；訪客來訊必驗證 `G-<12 字元>` 與公鑰雜湊相符並採嚴格 TOFU 鎖定。
2. **重放去重與離線信箱確認**：
   - 收到帶 `mailboxId` 的離線取件封包時立即回傳 `mailbox-ack` 焚毀暫存。
   - 維護 2,000 筆有界 LRU `seenPacketIds` 去重表，確保重放封包不會重複觸發 LLM 呼叫。
3. **連線韌性與自動重連**：
   - 連線開啟後 15 秒未完成 `auth-ok` 自動逾時關閉；每 25 秒發送標準 `'{"type":"ping"}'` 匹配 Durable Object Hibernation 自動回應，超過 2.5 倍週期無回應主動斷開重連。
4. **示範 AI 店長成本與隱私防護**：
   - 單則輸入截斷上限 2,000 字元、單一寄件人每 60 秒最多 5 則、每人同時最多 1 條串流、全站併發上限 6 條、多輪歷史依 `${from}:${fromSignPub}` 隔離並限制 500 人 / 8 則 / 4,000 字元。
   - 外部 LLM 呼叫具 30 秒逾時並確實 `reader.cancel()` 釋放資源。
   - 終端機日誌**絕不印出對話明文與原始邀請碼**；邀請碼贈送採全站 10 分鐘冷卻節流。

---

## 4. 分享門牌給客人

只要你的 Bot 設定了 `profile` 並上線：

1. **直連短網址**：直接將 `https://tcq.tw/<你的號碼>` 貼到官網、名片、IG 或 LINE 簡介。
   - 網址會自動產生包含你店名與簡介的 OpenGraph 預覽卡片。
   - 客人點開後會自動建立與公鑰雜湊綁定的臨時訪客身分（`G-<12 字元>`），**免註冊即可加密開聊**；而且訪客被伺服器嚴格限制只能與你的門牌通訊。
2. **探索廣場曝光**：設定過公開 `profile` 的節點會自動列在探索廣場的服務節點清單，並顯示即時在線狀態。
3. **對話內原地轉正**：想邀請熟客成為正式公民，只要呼叫 `await ctx.giftInvite()`，客人點一下卡片即可保留原金鑰與對話紀錄，直接升級為永久門牌。

---

## 5. 常用環境變數一覽

| 變數名稱 | 預設值 | 說明 |
| --- | --- | --- |
| `TCQ_URL` | `https://tcq.tw` | TCQ 伺服器網址（本機開發可設 `http://127.0.0.1:8787`） |
| `TCQ_INVITE` | *(空)* | 首次註冊門牌使用的邀請碼（開放註冊期間可留空） |
| `TCQ_DESIRED_UIN` | *(空)* | 首次註冊希望指定之 3 位數門牌（100–999） |
| `TCQ_KEY_FILE` | `.tcq-bot-identity.json` | 本地身分金鑰與邀請碼庫存檔案路徑 |
| `TCQ_AUTO_BOOTSTRAP` | `false` | 設為 `1` 時，搭配 `TCQ_ADMIN_BOOTSTRAP_TOKEN` 呼叫 `/api/bootstrap` |
| `TCQ_ADMIN_BOOTSTRAP_TOKEN` | *(空)* | 創世初始化所需的管理員啟動權杖（`X-Admin-Token`） |
| `TCQ_STATUS_TEXT` | `端對端加密即時串流 · 免註冊點開即聊` | 顯示在門牌上的在線狀態文字 |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | `gemini-4-hydrogen` | 啟用 Gemini Interactions 即時串流模式（支援新版 `AQ.` Auth Key 並預設 `store: false`） |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` / `OPENAI_MODEL` | `gpt-4o-mini` | 啟用 OpenAI 相容串流模式 |
| `OLLAMA_HOST` / `OLLAMA_MODEL` | `llama3.2` | 啟用本機 Ollama 串流模式 |

> **資安提醒**：`.tcq-bot-identity.json` 包含你門牌的 Ed25519 與 X25519 私鑰，請妥善備份並切勿提交至公開程式碼存放庫（Git）。
