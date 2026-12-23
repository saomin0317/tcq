/**
 * TCQ — 語音訊息：按住說話、放開送出、往上滑取消。
 * 只負責錄音與按鈕手勢；加密與傳送沿用一般附件的流程。
 */

export const VOICE_MAX_MS = 60 * 1000;
const MIN_MS = 700;
const CANCEL_PX = 70;
const VOICE_BITRATE = 32000;

// AAC 排前面：舊 iPhone 播不了 WebM
const FORMATS = [
  ["audio/mp4;codecs=mp4a.40.2", "m4a"],
  ["audio/mp4", "m4a"],
  ["audio/webm;codecs=opus", "webm"],
  ["audio/ogg;codecs=opus", "ogg"]
];

export function voiceSupported() {
  return Boolean(navigator.mediaDevices?.getUserMedia && typeof MediaRecorder === "function");
}

export function formatVoiceTime(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function micErrorText(err) {
  if (err?.name === "NotAllowedError") return "沒有麥克風權限。請到瀏覽器的網站設定，允許 tcq.tw 使用麥克風。";
  if (err?.name === "NotFoundError") return "這台裝置找不到麥克風。";
  return "麥克風打不開，可能有其他 App 正在用。";
}

/** 先要一次權限，免得第一次按住時被詢問視窗打斷 */
export async function requestMicrophone() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch (err) {
    throw new Error(micErrorText(err));
  }
}

/**
 * 把按鈕變成「按住說話」。
 * onSend({ file, ms }) 錄好時呼叫；onTip(文字) 顯示提示。maxBytes 內沒錄完會自動停下並送出。
 */
export function attachHoldToTalk(button, { maxBytes, onStart = () => true, onSend, onTip }) {
  const label = button.querySelector("[data-role='label']");
  let take = null; // 目前這一次錄音

  const paint = () => {
    button.dataset.state = !take ? "idle" : take.cancelling ? "cancel" : "recording";
    if (!take) {
      label.textContent = "按住說話";
    } else if (!take.startedAt) {
      label.textContent = "準備中...";
    } else {
      const ms = Date.now() - take.startedAt;
      const left = Math.ceil((VOICE_MAX_MS - ms) / 1000);
      const hint = take.cancelling ? "放開就取消" : left <= 10 ? `剩 ${Math.max(0, left)} 秒` : "放開送出，往上滑取消";
      label.textContent = `${formatVoiceTime(ms)}　${hint}`;
    }
  };

  const finish = (send) => {
    const t = take;
    if (!t) return;
    take = null;
    clearInterval(t.timer);
    paint();
    const ms = t.startedAt ? Math.min(Date.now() - t.startedAt, VOICE_MAX_MS) : 0;
    t.send = send && ms >= MIN_MS;
    t.ms = ms;
    if (send && !t.send) onTip("說話時間太短，按住再說");
    if (t.recorder?.state === "recording") t.recorder.stop();
    else t.stream?.getTracks().forEach((x) => x.stop());
  };

  const begin = async (startY) => {
    if (take || !onStart()) return;
    const t = { startY, cancelling: false, chunks: [], bytes: 0 };
    take = t;
    paint();
    try {
      t.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
    } catch (err) {
      if (take === t) {
        take = null;
        paint();
      }
      onTip(micErrorText(err));
      return;
    }
    if (take !== t) {
      t.stream.getTracks().forEach((x) => x.stop());
      return;
    }
    const [mimeType, ext] = FORMATS.find(([m]) => MediaRecorder.isTypeSupported(m)) || ["", "webm"];
    t.recorder = new MediaRecorder(t.stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: VOICE_BITRATE });
    t.recorder.addEventListener("dataavailable", (e) => {
      if (!e.data?.size) return;
      t.chunks.push(e.data);
      t.bytes += e.data.size;
      // 有些裝置不理會位元率設定；快到上限就先收尾，免得整段送不出去
      if (take === t && t.bytes > maxBytes * 0.9) finish(true);
    });
    t.recorder.addEventListener("stop", () => {
      t.stream.getTracks().forEach((x) => x.stop());
      if (!t.send) return;
      const type = (t.recorder.mimeType || mimeType || "audio/webm").split(";")[0];
      onSend({ file: new File(t.chunks, `語音訊息.${ext}`, { type }), ms: t.ms });
    });
    t.recorder.start(1000);
    t.startedAt = Date.now();
    t.timer = setInterval(() => {
      if (Date.now() - t.startedAt >= VOICE_MAX_MS) finish(true);
      else paint();
    }, 200);
    paint();
  };

  button.addEventListener("pointerdown", (e) => {
    if (e.button) return;
    e.preventDefault();
    button.setPointerCapture?.(e.pointerId);
    begin(e.clientY);
  });
  button.addEventListener("pointermove", (e) => {
    if (!take || take.startY === null) return;
    const cancelling = take.startY - e.clientY > CANCEL_PX;
    if (cancelling !== take.cancelling) {
      take.cancelling = cancelling;
      paint();
    }
  });
  button.addEventListener("pointerup", () => finish(!take?.cancelling));
  button.addEventListener("pointercancel", () => finish(false));
  button.addEventListener("contextmenu", (e) => e.preventDefault());
  // 鍵盤：按住空白鍵說話，Esc 取消
  button.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && take) {
      e.stopPropagation();
      finish(false);
    } else if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      if (!e.repeat) begin(null);
    }
  });
  button.addEventListener("keyup", (e) => {
    if (e.key === " " || e.key === "Enter") finish(true);
  });
  button.addEventListener("blur", () => finish(false));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) finish(false);
  });
  paint();
  return { cancel: () => finish(false) };
}
