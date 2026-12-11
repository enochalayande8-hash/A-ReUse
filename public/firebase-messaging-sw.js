/* eslint-disable no-undef */
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');

const APP_SHELL_CACHE = 'areuse-app-shell-v23';
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/favicon.svg',
  '/InShot_20260917_104142121.png',
];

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

// Safe App-Shell & Static Asset Caching (never intercepts /api, Firebase, or Cloudinary calls)
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(APP_SHELL_CACHE)
      .then((cache) =>
        Promise.all(
          PRECACHE_URLS.map((url) =>
            cache.add(url).catch(() => {
              // Ignore individual precache failures during offline/first-run install
            })
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('areuse-app-shell-') && k !== APP_SHELL_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isCacheableStaticRequest(request) {
  if (!request || request.method !== 'GET') return false;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }

  if (url.origin !== self.location.origin) {
    // Never cache Firebase, Firestore, IdentityToolkit, Cloudinary, or third-party API calls
    return false;
  }

  if (url.pathname.startsWith('/api/') || url.pathname === '/firebase-messaging-sw.js') {
    return false;
  }

  return (
    url.pathname.startsWith('/assets/') ||
    url.pathname === '/manifest.json' ||
    /\.(?:js|css|png|jpg|jpeg|webp|svg|ico|woff2?)$/i.test(url.pathname)
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (!request || request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin === self.location.origin && url.pathname.startsWith('/api/')) {
    return;
  }

  if (request.mode === 'navigate' && url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && (response.headers.get('content-type') || '').includes('text/html')) {
            const copy = response.clone();
            caches.open(APP_SHELL_CACHE).then((cache) => cache.put('/index.html', copy)).catch(() => {});
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match('/index.html');
          if (cached) return cached;
          return (await caches.match('/')) || Response.error();
        })
    );
    return;
  }

  if (isCacheableStaticRequest(request)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(APP_SHELL_CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        });
      })
    );
  }
});
