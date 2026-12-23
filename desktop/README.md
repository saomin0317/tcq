# TCQ Desktop — Tauri v2 跨平台極輕量桌面常駐視窗

以 **Tauri v2** 搭配系統原生 WebView（macOS WebKit / Windows WebView2 / Linux WebKitGTK）打包，安裝包僅數 MB（免內嵌肥大 Chromium），重現經典桌面角落窄長陪伴視窗體驗：

- **角落窄視窗與雙欄一鍵切換**：預設以 `390×700` 窄視窗陪伴掛機，可由系統列選單一鍵展開為 `960×720` 雙欄對話模式。
- **系統列／選單列背景常駐**：點擊右上角關閉視窗鈕時自動隱藏至系統列，背景持續保持端對端加密 WebSocket 連線與敲門音效，不會漏接好友訊號。
- **全域喚醒快捷鍵**：在任何畫面按下 `⌘ + Shift + K`（macOS）或 `Ctrl + Shift + K`（Windows / Linux）即可一鍵喚醒或收合視窗。
- **原網域金鑰與 Turnstile / Google Drive 完全相容**：視窗直接以 `https://tcq.tw` 安全來源運行，瀏覽器 IndexedDB `Non-Extractable CryptoKey`、Cloudflare Turnstile 與個人 Google Drive 加密同步皆 100% 原生運作。

---

## 本機開發與打包指令

1. 確認系統已安裝 [Rust 工具鏈](https://rustup.rs/)（`rustc >= 1.77.2`）：
   ```bash
   curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh
   ```
2. 啟動桌面開發視窗（搭配本機 `npm run dev`）：
   ```bash
   npm run tauri:dev
   ```
3. 打包正式跨平台桌面應用程式（macOS `.dmg` / `.app`、Windows `.msi` / `.exe`、Linux `.AppImage` / `.deb`）：
   ```bash
   npm run tauri:build
   ```
4. 雲端自動跨平台打包：若 GitHub 帳號具 `workflow` 權限，可將 `desktop/tauri-desktop.github-workflow.yml` 複製至 `.github/workflows/tauri-desktop.yml`，推送 `desktop-v*` 標籤即可同時產出 macOS Universal、Windows 與 Linux 三平台安裝檔。
