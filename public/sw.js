const CACHE_NAME = "tcq-shell-v51";
const PRECACHE_URLS = [
  "/icon.svg",
  "/apple-touch-icon.png",
  "/icon-192.png",
  "/manifest.webmanifest"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never cache API or WebSocket endpoints
  if (url.pathname.startsWith("/api/") || url.pathname === "/ws") {
    return;
  }

  // Network-first for HTML navigations and app code so updates apply immediately
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response && response.ok && response.type === "basic") {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || caches.match("/")))
  );
});

/**
 * 零明文「空訊號喚醒推播」（Zero-Plaintext Wake-up Push）
 * 伺服器發送 Content-Length: 0 之空訊號，不經由 Apple / Google 推播伺服器傳遞任何寄件人號碼或訊息內容。
 */
self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true
      });
      // 若使用者當下已有聚焦且可見的 TCQ 視窗，則不重複彈出橫幅干擾對話
      const hasFocusedVisible = windowClients.some(
        (c) => c.focused && c.visibilityState === "visible"
      );
      // Safari／iPhone 規定每一則推播都要顯示，連續幾次不顯示會被取消訂閱，所以只有其他瀏覽器才靜音
      const ua = self.navigator.userAgent || "";
      const isAppleWebKit = /AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg\/|OPR\/|Android/.test(ua);
      if (hasFocusedVisible && !isAppleWebKit) return;

      await self.registration.showNotification("TCQ 加密訊號", {
        body: "你有新訊息，點開查看。",
        icon: "/icon-192.png",
        badge: "/icon-192.png",
        tag: "tcq-wake",
        renotify: true,
        data: { url: "/" }
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || "/";

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true
      });
      for (const client of windowClients) {
        if ("focus" in client) {
          await client.focus();
          client.postMessage({ type: "tcq-push-wake" });
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});
