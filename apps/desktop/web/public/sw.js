// Raven's service worker: opens the app without a network, and shows notifications that
// arrive while it is closed. It never keeps anything from the API: no messages, no people.

const CACHE = "raven-app-1";
const SCOPE = new URL("./", self.location).pathname;
const PAGE = new URL("./", self.location).href;

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.add(new Request(PAGE, { cache: "reload" }))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith("raven-app-") && name !== CACHE) await caches.delete(name);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE)) return;
  if (request.mode === "navigate") {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      // The newest page when the network answers in time; the last one otherwise.
      const fresh = fetch(request).then(async (response) => {
        if (response.ok) {
          await cache.put(PAGE, response.clone());
          void tidy(cache, await response.clone().text());
        }
        return response;
      });
      const late = new Promise((resolve) => setTimeout(resolve, 4000)).then(() => cache.match(PAGE));
      return Promise.race([fresh, late.then((page) => page ?? fresh)]).catch(async () => (await cache.match(PAGE)) ?? Response.error());
    })());
    return;
  }
  // Built files carry a hash in their name, so a copy never goes stale.
  if (url.pathname.startsWith(`${SCOPE}assets/`)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const kept = await cache.match(request);
      if (kept) return kept;
      const response = await fetch(request);
      // Keeping a copy is extra: a full disk must not cost the page its file.
      if (response.ok) event.waitUntil(cache.put(request, response.clone()).catch(() => undefined));
      return response;
    })());
  }
});

/** Drops files of older builds once a new page is in. The page's own list names what it needs first. */
async function tidy(cache, html) {
  const entry = /assets\/index-[\w-]+\.js/.exec(html)?.[0];
  if (!entry || (await cache.match(new URL(entry, PAGE)))) return;
  for (const request of await cache.keys()) if (new URL(request.url).pathname.startsWith(`${SCOPE}assets/`)) await cache.delete(request);
}

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data?.json() ?? {};
  } catch {
    // Shown without its words: iPhone stops a worker that receives a push and shows nothing.
  }
  event.waitUntil(self.registration.showNotification(message.title || "Raven", {
    body: message.body || "",
    tag: message.tag || "raven",
    renotify: true,
    icon: "icon-192.png",
    badge: "badge-96.png",
    requireInteraction: message.kind === "knock",
    vibrate: message.kind === "knock" ? [200, 120, 200] : undefined,
    data: { open: message.open || "" },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const open = String(event.notification.data?.open ?? "");
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages.find((client) => new URL(client.url).pathname.startsWith(SCOPE));
    if (page) {
      await page.focus().catch(() => undefined);
      page.postMessage({ type: "raven-open", open });
      return;
    }
    await self.clients.openWindow(`${PAGE}${open ? `?open=${encodeURIComponent(open)}` : ""}`);
  })());
});
