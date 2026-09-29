/**
 * Le service worker de l'appli installée.
 *
 * Il ne sert qu'à deux choses : rendre l'appli installable (Android l'exige),
 * et l'ouvrir même sans réseau — la coquille, pas les données. Tout ce qui
 * parle à Supabase passe sans s'arrêter ici : une conversation en cache serait
 * une conversation fausse.
 *
 * Une page se sert **réseau d'abord** : une nouvelle version déployée est vue
 * au prochain lancement, et le cache ne sert que quand le réseau manque. Les
 * fichiers de `/assets/` portent leur empreinte dans leur nom : on peut les
 * garder sans jamais les relire.
 */
const CACHE = "better-vibes-v1";

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.add("/")));
  self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;

  if (e.request.mode === "navigate") {
    e.respondWith(
      fetch(e.request)
        .then((r) => {
          const copy = r.clone();
          void caches.open(CACHE).then((c) => c.put("/", copy));
          return r;
        })
        .catch(() => caches.match("/"))
    );
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    e.respondWith(
      caches.match(e.request).then(
        (hit) =>
          hit ??
          fetch(e.request).then((r) => {
            const copy = r.clone();
            void caches.open(CACHE).then((c) => c.put(e.request, copy));
            return r;
          })
      )
    );
  }
});
