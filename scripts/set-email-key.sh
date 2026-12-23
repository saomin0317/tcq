#!/bin/sh
# 把剪貼簿裡的 Resend 金鑰存進 Worker（macOS）。先執行、再去複製金鑰也可以，會等 90 秒。
# 金鑰先向 Resend 確認有效才存，過程不顯示內容。
cd "$(dirname "$0")/.." || exit 1
echo "等你複製 Resend 金鑰（re_ 開頭）..."
i=0
while :; do
  key=$(pbpaste | tr -d '[:space:]')
  printf '%s' "$key" | grep -Eq '^re_[A-Za-z0-9_-]{16,}$' && break
  i=$((i + 1))
  [ "$i" -ge 90 ] && { echo "沒有等到金鑰，沒有做任何更改。"; exit 1; }
  sleep 1
done
ask() {
  printf 'header = "Authorization: Bearer %s"\n' "$key" |
    curl -s -o /dev/null -w '%{http_code}' --max-time 15 -K - "$@"
}
# 空白內容不會寄出任何信：金鑰有效會回 422（缺欄位），無效回 400／401
code=$(ask -H 'content-type: application/json' -d '{}' https://api.resend.com/emails)
[ "$code" = 422 ] || { echo "Resend 不接受這把金鑰（HTTP ${code}），沒有存。"; exit 1; }
# 只能寄信的金鑰讀不到網域清單
code=$(ask https://api.resend.com/domains)
[ "$code" = 401 ] || { echo "這把金鑰不是「只能寄信」（Sending access），沒有存。請重開一把。"; exit 1; }
printf '%s' "$key" | WRANGLER_HIDE_BANNER=true npx wrangler secret put RESEND_API_KEY
