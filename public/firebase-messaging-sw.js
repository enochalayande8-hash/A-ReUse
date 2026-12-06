/* eslint-disable no-undef */
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');

const firebaseConfig = {
  apiKey: 'AIzaSyBd9IKt-SP3-Xiefuo4cat-afxGKKrvqPc',
  authDomain: 'a-reuse.firebaseapp.com',
  projectId: 'a-reuse',
  storageBucket: 'a-reuse.firebasestorage.app',
  messagingSenderId: '180780985979',
  appId: '1:180780985979:web:873945e099ac5165d8bcde',
};

if (!firebase.apps.length) {
  firebase.initializeApp(firebaseConfig);
}

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const title = payload?.notification?.title || payload?.data?.title || 'A-ReUse Alert';
  const body = payload?.notification?.body || payload?.data?.body || 'You have a new movement update.';
  const linkTab = payload?.data?.linkTab || 'home';
  const tag = payload?.data?.eventKey || payload?.data?.notificationId || 'a-reuse-notification';

  self.registration.showNotification(title, {
    body,
    icon: '/InShot_20260917_104142121.png',
    badge: '/InShot_20260917_104142121.png',
    tag,
    data: {
      linkTab,
      url: `/?tab=${encodeURIComponent(linkTab)}`,
    },
  });
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const linkTab = event.notification?.data?.linkTab || 'home';
  const targetUrl = `/?tab=${encodeURIComponent(linkTab)}`;

  event.waitUntil(
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if ('focus' in client) {
            client.focus();
            client.postMessage({ type: 'NOTIFICATION_NAVIGATE', linkTab });
            return;
          }
        }
        if (self.clients.openWindow) {
          return self.clients.openWindow(targetUrl);
        }
      })
  );
});
