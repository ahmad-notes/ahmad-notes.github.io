// Keeps the app's own files on the device so it opens with no internet.
// Supabase requests go to another address and are never touched here.
//
// One version = one complete set of files. A new version is downloaded whole, in the background,
// and replaces the old set only when every file arrived. Files of two versions are never mixed.
const VERSION = "1.4.2";   // same number as APP_VERSION in app.js; change both for every release
const CACHE = "notes-shell-" + VERSION;
const SHELL = ["./", "style.css", "app.js", "config.js", "vendor/supabase.js",
  "manifest.webmanifest", "icon.svg", "note-icon-192.png", "note-icon-512.png",
  "fonts/plex-latin-400.woff2", "fonts/plex-latin-600.woff2", "fonts/plex-arabic-400.woff2", "fonts/plex-arabic-600.woff2"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((cache) => Promise.all(SHELL.map(async (path) => {
    const res = await fetch(new Request(path, { cache: "reload" }));   // straight from the server, not a stale browser copy
    if (!res.ok || res.redirected || res.type !== "basic") throw new Error("could not fetch " + path);   // e.g. a hotel wifi login page
    await cache.put(path, res);
  }))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    // only this app's own old sets are removed, never another app's cache at the same address
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("notes-shell-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // Opening the app (also from "share to Notes", which adds ?text=...) always gets the saved page;
  // nothing is written to the cache here, so shared text never ends up stored in it.
  const wanted = e.request.mode === "navigate" ? "./" : e.request;
  e.respondWith(caches.open(CACHE).then(async (cache) => (await cache.match(wanted, { ignoreSearch: true })) || fetch(e.request)));
});
