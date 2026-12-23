#!/bin/sh
set -eu

BASE_URL="${TCQ_URL:-https://tcq.tw}"
TARGET_DIR="${1:-tcq-bot}"

mkdir -p "$TARGET_DIR"
echo "📦 正在下載 TCQ 自架加密 Bot 與工作區套件至 ./$TARGET_DIR ..."

curl -fsSL "$BASE_URL/sdk/crypto.mjs" -o "$TARGET_DIR/crypto.mjs"
curl -fsSL "$BASE_URL/sdk/tcq-bot-sdk.mjs" -o "$TARGET_DIR/tcq-bot-sdk.mjs"
curl -fsSL "$BASE_URL/sdk/company-workspace-hub.mjs" -o "$TARGET_DIR/company-workspace-hub.mjs"

if [ ! -f "$TARGET_DIR/quickstart-bot.mjs" ]; then
  curl -fsSL "$BASE_URL/sdk/quickstart-bot.mjs" -o "$TARGET_DIR/quickstart-bot.mjs"
fi

cat <<EOF

✅ 下載完成！（零 npm 套件相依，需 Node.js v22 以上）

上線三步驟：
  1. 前往 $BASE_URL/#get 免費領號，再到「備份與裝置」備份，展開「要給自己的 AI 用」勾選下載 tcq-bot-<號碼>.json
  2. 將下載的 tcq-bot-<號碼>.json 放進 ./$TARGET_DIR 資料夾
  3. 啟動你的加密 AI Bot（會自動偵測資料夾內的 tcq-bot-<號碼>.json）：
     cd $TARGET_DIR
     node quickstart-bot.mjs

若要啟動公司自架 Slack 式多頻道工作區（需 Node.js v22.5+）：
     cd $TARGET_DIR
     TCQ_KEY_FILE=./tcq-bot-<號碼>.json WORKSPACE_NAME="公司工作區" node company-workspace-hub.mjs
EOF
