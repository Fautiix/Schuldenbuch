// Minimaler Service Worker, damit sich das Schuldenbuch als App installieren lässt.
// Es wird nichts zwischengespeichert – die Daten kommen immer frisch aus der Datenbank.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
