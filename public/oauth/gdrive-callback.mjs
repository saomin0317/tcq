import { LS_OAUTH_STATE_KEY, OAUTH_BROADCAST_CHANNEL } from "../gdrive-sync.mjs";

const STATE_TTL_MS = 5 * 60 * 1000;

function finish(payload, titleText, descText) {
  const titleEl = document.getElementById("oauth-title");
  const descEl = document.getElementById("oauth-desc");
  if (titleEl) titleEl.textContent = titleText;
  if (descEl) descEl.textContent = descText;

  try {
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage(payload, window.location.origin);
    }
  } catch {
    // Ignore cross-window errors
  }

  try {
    if (typeof BroadcastChannel === "function") {
      const bc = new BroadcastChannel(OAUTH_BROADCAST_CHANNEL);
      bc.postMessage(payload);
      bc.close();
    }
  } catch {
    // Ignore
  }

  if (payload.ok) {
    setTimeout(() => {
      try {
        window.close();
      } catch {
        // Ignore if mobile tab cannot self-close
      }
    }, 280);
  }
}

(function runCallback() {
  const rawHash = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
  const rawSearch = window.location.search.startsWith("?") ? window.location.search.slice(1) : "";

  // Scrub token fragment from browser URL bar & history immediately
  try {
    window.history.replaceState(null, "", window.location.pathname);
  } catch {
    // Ignore
  }

  const params = new URLSearchParams(rawHash || rawSearch);
  const returnedState = String(params.get("state") || "").trim();
  const errorCode = String(params.get("error") || "").trim();
  const accessToken = String(params.get("access_token") || "").trim();
  const expiresIn = Number(params.get("expires_in") || 3599);
  const grantedScope = String(params.get("scope") || "");

  let expected = null;
  try {
    const savedRaw = localStorage.getItem(LS_OAUTH_STATE_KEY);
    localStorage.removeItem(LS_OAUTH_STATE_KEY);
    if (savedRaw) expected = JSON.parse(savedRaw);
  } catch {
    // Ignore
  }

  if (
    !expected ||
    !expected.state ||
    returnedState !== expected.state ||
    Date.now() - Number(expected.createdAt || 0) > STATE_TTL_MS
  ) {
    finish(
      {
        type: "tcq-gdrive-oauth-result",
        ok: false,
        state: returnedState,
        error: "OAuth 安全驗證狀態不符或已逾時，請回到 TCQ 重新點擊連接"
      },
      "授權狀態已逾時",
      "安全驗證碼不符或超過 5 分鐘有效時間，請關閉此視窗並回到 TCQ 再試一次。"
    );
    return;
  }

  if (errorCode) {
    const msg =
      errorCode === "access_denied"
        ? "你已取消 Google Drive 授權"
        : `Google 授權回傳錯誤（${errorCode}）`;
    finish(
      { type: "tcq-gdrive-oauth-result", ok: false, state: returnedState, error: msg },
      "尚未完成授權",
      `${msg}。請關閉此視窗回到 TCQ。`
    );
    return;
  }

  if (!accessToken) {
    finish(
      {
        type: "tcq-gdrive-oauth-result",
        ok: false,
        state: returnedState,
        error: "未取得有效的 Google 存取權杖"
      },
      "未取得授權權杖",
      "Google 未回傳有效的存取權杖，請關閉此視窗回到 TCQ 重試。"
    );
    return;
  }

  if (!grantedScope.includes("/auth/drive.")) {
    finish(
      {
        type: "tcq-gdrive-oauth-result",
        ok: false,
        state: returnedState,
        error: "Google 沒有給存檔權限。請再試一次，並勾選允許 TCQ 存取它自己建立的檔案"
      },
      "沒有拿到存檔權限",
      "請回到 TCQ 再試一次，並勾選允許 TCQ 存取它自己建立的檔案。"
    );
    return;
  }

  finish(
    {
      type: "tcq-gdrive-oauth-result",
      ok: true,
      state: returnedState,
      accessToken,
      expiresIn,
      scope: grantedScope
    },
    "Google Drive 已連接",
    "已完成授權，此視窗將自動關閉（若在手機瀏覽器未自動關閉，請直接切回原 TCQ 分頁）。"
  );
})();
