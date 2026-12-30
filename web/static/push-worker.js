self.addEventListener("push", event => {
  const { id, owner, title, body } = event.data.json();
  event.waitUntil(self.registration.showNotification(title || "Dork Mail", {
    body: body || "You have new mail",
    icon: "/icon-192.png",
    tag: owner + ":" + id,
    data: { id, owner },
  }));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const { id, owner } = event.notification.data;
  event.waitUntil(self.clients.openWindow("/en/mail/message/" + encodeURIComponent(id) + "?owner=" + encodeURIComponent(owner)));
});
