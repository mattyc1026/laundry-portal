/* The app's one service worker. It does two jobs:

   1. Keeps the app's files on the device so it opens instantly, and opens
      without signal.
   2. Receives pushes while the app is closed and shows them.

   Served from the same folder as the app so its scope covers the app. */

importScripts('https://www.gstatic.com/firebasejs/12.4.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.4.0/firebase-messaging-compat.js');

/* ---- 1. The app's files -------------------------------------------------- */

// Both filled in by the build (see vite.config.js).
const BUILD = 'd12d5e559119';
const FILES = ["assets/app-icon-DsMW4Tms.png","assets/index-6q5zGDvk.css","assets/index-D71RYd9c.js","favicon.ico","icons/apple-touch-icon.png","icons/icon-16.png","icons/icon-192.png","icons/icon-32.png","icons/icon-512.png","icons/maskable-192.png","icons/maskable-512.png","manifest.webmanifest"];

const SHELL = `shell-${BUILD}`;
const FONTS = 'fonts-v1';
const PAGE = new URL('./', self.registration.scope).href;
const KNOWN = new Set(FILES.map((file) => new URL(file, PAGE).href));

async function saveShell() {
  const cache = await caches.open(SHELL);
  const page = await fetch(PAGE, { cache: 'reload' });
  const html = await page.clone().text();
  // Right after publishing, the page can still be the previous version while
  // this file is already the new one. Saving that mix would break the app, so
  // give up and let the browser try again next time.
  const scripts = FILES.filter((file) => file.endsWith('.js'));
  if (!page.ok || !scripts.every((file) => html.includes(file))) throw new Error('Page not published yet');
  await cache.put(PAGE, page);
  await cache.addAll(FILES.map((file) => new Request(new URL(file, PAGE).href, { cache: 'reload' })));
}

self.addEventListener('install', (event) => {
  event.waitUntil(saveShell().then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((n) => n.startsWith('shell-') && n !== SHELL).map((n) => caches.delete(n)))
      )
      .then(() => self.clients.claim())
  );
});

async function fromShell(key, request) {
  const saved = await (await caches.open(SHELL)).match(key);
  return saved || fetch(request);
}

async function fromFonts(request) {
  const cache = await caches.open(FONTS);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok || response.type === 'opaque') cache.put(request, response.clone());
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const plain = url.origin + url.pathname;

  if (request.mode === 'navigate' && (plain === PAGE || plain === `${PAGE}index.html`)) {
    event.respondWith(fromShell(PAGE, request));
  } else if (KNOWN.has(plain)) {
    event.respondWith(fromShell(plain, request));
  } else if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(fromFonts(request));
  }
});

/* ---- 2. Notifications ---------------------------------------------------- */

firebase.initializeApp({
  apiKey: 'AIzaSyA4NNrqUUtBauTdmoY74IoMD2LsiSeOeHI',
  authDomain: 'laundry-portal-12662.firebaseapp.com',
  projectId: 'laundry-portal-12662',
  storageBucket: 'laundry-portal-12662.firebasestorage.app',
  messagingSenderId: '878416504727',
  appId: '1:878416504727:web:873fc06c2f11121f3b06d2',
});

// Browsers without push (Safari in a normal tab) throw here. They still get
// the saved files above.
try {
  // Messages are data only, so this is the one place that shows them.
  firebase.messaging().onBackgroundMessage((payload) => {
    const data = payload.data || {};
    return self.registration.showNotification(data.title || 'Laundry schedule', {
      body: data.body || '',
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      data: { url: data.url || './' },
    });
  });
} catch (error) {
  console.warn('Push is not available in this browser', error);
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = new URL(event.notification.data?.url || './', self.registration.scope).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => w.url.startsWith(self.registration.scope));
      if (open) return open.focus();
      return self.clients.openWindow(target);
    })
  );
});
