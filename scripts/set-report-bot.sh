#!/bin/sh
# 設定「回報給真人」要用的 Telegram bot（macOS）。先執行、再去複製 token，會等 5 分鐘。
# token 不會顯示在畫面上；測試訊息真的送到你的 Telegram 才會存。
cd "$(dirname "$0")/.." || exit 1
echo "1. 在 Telegram 找 @BotFather，傳 /newbot 建一支新的 bot"
echo "2. 複製它給你的 token（數字:一串英數字）。等你複製..."
i=0
while :; do
  token=$(pbpaste | grep -Eo '[0-9]{6,}:[A-Za-z0-9_-]{30,}' | head -1)
  [ -n "$token" ] && break
  i=$((i + 1))
  [ "$i" -ge 300 ] && { echo "沒有等到 token，沒有做任何更改。"; exit 1; }
  sleep 1
done
# 網址裡有 token，用設定檔方式傳給 curl，才不會出現在程序列表
tg() {
  method=$1
  shift
  printf 'url = "https://api.telegram.org/bot%s/%s"\n' "$token" "$method" | curl -s --max-time 15 -K - "$@"
}
name=$(tg getMe | sed -n 's/.*"username":"\([^"]*\)".*/\1/p')
[ -n "$name" ] || { echo "Telegram 不接受這個 token，沒有存。"; exit 1; }
tg getWebhookInfo | grep -q '"url":""' || { echo "@${name} 已經有別的程式在用，請建一支新的。沒有存。"; exit 1; }
echo "3. 打開 https://t.me/${name} 按「開始」。等你按..."
i=0
while :; do
  chat=$(tg getUpdates | grep -Eo '"chat":\{"id":[0-9]+' | tail -1 | grep -Eo '[0-9]+$')
  [ -n "$chat" ] && break
  i=$((i + 1))
  [ "$i" -ge 60 ] && { echo "沒有等到你按開始，沒有存。請重跑一次。"; exit 1; }
  sleep 3
done
tg sendMessage --data-urlencode "chat_id=${chat}" --data-urlencode "text=TCQ 的回報之後會送到這裡。" | grep -q '"ok":true' ||
  { echo "測試訊息送不出去，沒有存。"; exit 1; }
printf '%s' "$token" | WRANGLER_HIDE_BANNER=true npx wrangler secret put TG_REPORT_TOKEN || exit 1
printf '%s' "$chat" | WRANGLER_HIDE_BANNER=true npx wrangler secret put TG_REPORT_CHAT || exit 1
echo "好了。剛才的測試訊息應該在你的 Telegram 裡，「回報給真人」按鈕一分鐘內會出現。"
