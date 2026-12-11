// 日記アプリの Service Worker
// 役割は「日記を書きましょう」通知（Web Push）を受け取って表示することだけ。
// 画面のファイルはキャッシュしない（いつも最新を読む）。
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || "📓 日記を書きましょう", {
    body: d.body || "今日はどんな一日でしたか？",
    tag: d.tag || "diary-reminder",
    renotify: true,
    icon: "icon-192.png",
    badge: "icon-192.png",
    data: { url: "./" },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((cs) => {
    for (const c of cs) { if ("focus" in c) return c.focus(); }
    return self.clients.openWindow("./");
  }));
});
