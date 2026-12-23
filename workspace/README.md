# TCQ Company Workspace Hub — 公司自架 Slack 式多頻道工作區套件

只需要 **Node.js v22.5+**（內建 `node:sqlite`，**零外部 npm 套件相依**），就能在公司自家電腦、NAS 或內網伺服器啟動一台端對端加密的多頻道工作區節點。

- **公私分明**：同事只需把工作區門牌（如 `#288`）加到左側「工作」分層抽屜，下班收合工作抽屜即可不被打擾。
- **官方零留存、零成本**：所有頻道（`#general`、`#engineering`、`#random` 或自訂頻道）、員工名單與共用歷史訊息皆儲存在公司自家主機本地 SQLite 資料庫（檔案權限 `0600`），網路同步時對每位成員以各自的 X25519 公鑰端對端密封加密，TCQ 官方平台看不到任何內容。
- **原生多頻道切換與照片／檔案共享**：員工在 TCQ 網頁版或桌面端點開工作區門牌時，聊天視窗頂部會自動浮現 **Slack 式多頻道切換頁籤列**，支援頻道內直接傳送照片與一般檔案（單檔上限 512 KB，手機大張照片於瀏覽器端自動壓縮），新進員工加入或切換頻道時也能回補歷史脈絡。

---

## 1. 快速啟動

```bash
WORKSPACE_NAME="薩摩研發工作區" \
WORKSPACE_OWNER_UIN=101 \
node workspace/company-workspace-hub.mjs
```

若未指定 `WORKSPACE_OWNER_UIN`，終端機會自動印出一組一次性創始管理員認領碼（`OWNER-XXXX-YYYY`），用你的個人門牌傳送 `/join-workspace OWNER-XXXX-YYYY` 即可完成綁定。

---

## 2. 常用管理與頻道指令

| 指令 | 權限 | 說明 |
| --- | --- | --- |
| `/join-workspace <通行碼>` | 新成員 | 憑團隊通行碼加入工作區 |
| `/channels` | 全體成員 | 列出所有頻道、主題與訊息數量 |
| `/join #<頻道>` | 全體成員 | 切換當前頻道並同步最近歷史紀錄（亦可直接點選前端上方頻道頁籤） |
| `/channel create #<名稱> [主題]` | 全體成員 | 建立新頻道並通知全體成員同步頁籤 |
| `/search <關鍵字>` | 全體成員 | 跨頻道全文搜尋歷史對話 |
| `/pin <公告內容>` / `/pins` | 全體成員 | 於當前頻道新增或查看置頂重要事項 |
| `/token [可用次數]` | 管理員 | 產生 48 小時有效的新同事入群通行碼（`JOIN-XXXX-YYYY`） |
| `/token list` / `/token revoke <碼\|ALL>` | 管理員 | 查詢或立即作廢指定／全部未用完通行碼 |
| `/member add #<門牌> [名稱]` | 管理員 | 直接將同事的正式門牌加入工作區（並解除離職封鎖） |
| `/member remove #<門牌>` | 管理員 | 立即撤銷離職成員權限，並封鎖其持舊通行碼重新入群 |
| `/member role #<門牌> <admin\|member>` / `/transfer-owner #<門牌>` | 創始管理員 | 調整管理員角色或移交創始管理員權限 |

---

## 3. 環境變數設定

| 變數名稱 | 預設值 | 說明 |
| --- | --- | --- |
| `TCQ_URL` | `https://tcq.tw` | TCQ 伺服器網址 |
| `WORKSPACE_NAME` | `公司私密工作區` | 顯示於前端頻道列的工作區標題 |
| `WORKSPACE_DB` | `.tcq-workspace.sqlite` | 公司本機 SQLite 資料庫儲存路徑（權限 `0600`） |
| `TCQ_KEY_FILE` | `.tcq-workspace-identity.json` | 工作區節點門牌私鑰檔案路徑 |
| `WORKSPACE_OWNER_UIN` | *(空)* | 預先指定創始管理員門牌號碼 |
| `WORKSPACE_PUBLIC` | `0` | 設為 `1` 才會顯示在開拓廣場公開目錄（預設 `0` 完全隱密） |
