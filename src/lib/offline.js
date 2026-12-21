/* ==========================================================================
   Opening from the phone

   The service worker keeps the app's own files on the device, so it opens
   from there instead of waiting on the network. When a new version is
   published the worker downloads it in the background, and it takes over the
   next time the app is opened or returned to.
   ========================================================================== */

export function startOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const base = import.meta.env.BASE_URL;
  let controlled = Boolean(navigator.serviceWorker.controller);
  let updated = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // The very first worker taking over is not an update.
    if (controlled) updated = true;
    controlled = true;
  });

  navigator.serviceWorker
    .register(`${base}firebase-messaging-sw.js`, { scope: base })
    .then((registration) => {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        // Coming back to the app is the moment to switch versions, unless a
        // sheet was left open partway through something.
        if (updated && !document.querySelector('[role="dialog"]')) {
          window.location.reload();
          return;
        }
        registration.update().catch(() => {});
      });
    })
    .catch((error) => console.error('Offline copy unavailable', error));
}
