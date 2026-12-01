/* Receives pushes while the app is closed and shows them as notifications.
   Served from the same folder as the app so its scope covers the app. */

importScripts('https://www.gstatic.com/firebasejs/12.4.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/12.4.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSyA4NNrqUUtBauTdmoY74IoMD2LsiSeOeHI',
  authDomain: 'laundry-portal-12662.firebaseapp.com',
  projectId: 'laundry-portal-12662',
  storageBucket: 'laundry-portal-12662.firebasestorage.app',
  messagingSenderId: '878416504727',
  appId: '1:878416504727:web:873fc06c2f11121f3b06d2',
});

const messaging = firebase.messaging();

// Messages are data only, so this is the one place that shows them.
messaging.onBackgroundMessage((payload) => {
  const data = payload.data || {};
  return self.registration.showNotification(data.title || 'Laundry schedule', {
    body: data.body || '',
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    data: { url: data.url || './' },
  });
});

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
