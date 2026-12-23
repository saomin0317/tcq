/**
 * TCQ — 使用者按「回報給真人」後，把他確認過的內容送到管理者的 Telegram。
 * 只送表單裡的文字；對話本身不會轉出去，伺服器也不留副本。
 */

export const REPORT_MAX_CHARS = 1500;
export const REPORT_CONTACT_MAX = 100;

export function isReportConfigured(env) {
  return /^\d+:[\w-]{30,}$/.test(String(env.TG_REPORT_TOKEN || "").trim()) && /^-?\d+$/.test(String(env.TG_REPORT_CHAT || "").trim());
}

/** 純文字送出（不設 parse_mode），內容裡的符號不會被當成格式或連結標記 */
export async function sendReport(env, { text, contact }) {
  const base = String(env.TG_API_BASE || "https://api.telegram.org");
  try {
    const res = await fetch(`${base}/bot${String(env.TG_REPORT_TOKEN).trim()}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: String(env.TG_REPORT_CHAT).trim(),
        text: `TCQ 使用者回報\n\n${text}\n\n怎麼聯絡（對方自己填的）：${contact || "沒留"}`,
        link_preview_options: { is_disabled: true }
      }),
      signal: AbortSignal.timeout(10000)
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok === true) return true;
    console.error("[report] Telegram 拒絕", res.status, String(data?.description || "").slice(0, 120));
  } catch (err) {
    console.error("[report] Telegram 連不上", err?.name);
  }
  return false;
}
