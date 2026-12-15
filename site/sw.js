// Service worker for the brain site: every page readable offline, and a page
// that is already saved and still current opens without asking the server for
// it. scripts/offline.py copies this into each release unchanged, so the
// browser reinstalls the worker only when its code changes; a new build of
// the notes is the worker's own job.
//
// Each build publishes offline.json, every file with a hash of its content,
// and version.txt, a hash of offline.json. Opening a page asks for version.txt
// and nothing else: if it names the build already saved, every file is
// served from the saved copy. If it names a newer one, the worker fetches the
// new offline.json, serves each file whose hash is unchanged from the saved
// copy and each changed one from the server, and saves the changed files in
// the background, pages first and the search index last. Each file is used
// as soon as it is saved, and a sync cut short resumes where it stopped.
//
// The brain's own HTML pages are served sandboxed, as nginx serves them (see
// $site_sandbox in gateway/deploy/nginx.conf): this worker adds the same
// header to every copy it hands out, saved ones included. Without that, a page
// shown offline would run its script on the site's origin, with this worker's
// caches in reach. tests/test_build_site.py checks the two policies match.
//
// It also keeps a record of how each page open went, for the site's owner to
// see what reading it is like (see note() and the README's "Measuring"): how
// the page was served, how long that took, and what each sync downloaded. The
// records wait in STATE, offline included, and go to the site's own beacon,
// which nginx writes to a log on the server. No note's text is in them.
const CONTENT = "brain-content"; // the saved files, kept across builds
const STATE = "brain-state"; // what the saved files are: see load()
const BUDGET = 800; // ms to wait for version.txt before using the saved copy
const TIMEOUT = 5000; // ms to wait for a changed file before using the saved one
const PARALLEL = 6;
const SEARCH = "search/search_index.json";
const BEACON = "beacon"; // nginx logs what is sent here: see gateway/deploy/nginx.conf
const RUM_KEEP = 300; // records kept while they cannot be sent; the oldest go first
const RUM_URL = 3000; // most characters of records in one beacon request
const SANDBOX =
  "sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads";
const root = new URL("./", self.location); // the site root, wherever it is mounted
const at = (path) => new URL(path, root).href;

// The saved copy's state, persisted in STATE after every few saved files:
//   held:   path -> hash of the saved copy of that file
//   want:   path -> hash in the newest build seen (its offline.json)
//   wanted: hash of that offline.json, which is what version.txt names
//   synced: the build held completely, if any
let state = null;
// Records not yet sent to the beacon (see note()), kept in STATE beside
// state.json rather than in it: a previous worker still running during an
// update writes state.json from its own copy, which would drop them.
let rum = null;
let latest = null; // the newest navigation's check(), for the requests it causes: see respond()
let syncing = null;
let flushing = null;
const served = new Map(); // client id -> hash of the page it was given

// A device with no worker yet saves the site before this one takes over. An
// update takes over at once and keeps the copy the previous worker saved: the
// previous worker is very likely syncing the same build right now (the page
// open that fetched this sw.js asked it to), so syncing here too would fetch
// everything twice, and a long install is one iOS may cut short. The next
// page open syncs whatever is still missing.
self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await adopt();
      if (!self.registration?.active && (await check().catch(() => "offline")) === "newer") {
        await sync().catch(() => {});
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith("brain-") && name !== CONTENT && name !== STATE) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // The reset page must work when everything here is broken: never touch it.
  if (url.href.startsWith(at("reset/"))) return;
  if (event.request.method !== "GET" || !url.href.startsWith(root.href)) return;
  // What the freshness check itself reads, and the banner's way to the login.
  if (url.href === at("version.txt") || url.href === at("offline.json")) return;
  if (url.href.startsWith(at(BEACON))) return;
  if (url.searchParams.has("network")) return;
  // Material's bundles have content hashes in their names; a saved one is current.
  if (url.href.startsWith(at("assets/"))) {
    event.respondWith(caches.match(url.href, { ignoreSearch: true }).then((r) => r || fetch(event.request)));
    return;
  }
  event.respondWith(respond(event).then((res) => sandbox(event.request.url, res)));
});

// A brain HTML page: every .html but the index.html pages MkDocs renders (a
// brain file of that name is never published). The same rule as nginx's.
function sandboxed(path) {
  return /\.html$/i.test(path) && !/(^|\/)index\.html$/i.test(path);
}

// The response with the sandbox policy added, if it is a brain HTML page.
function sandbox(href, res) {
  if (!res || !res.ok || !sandboxed(pathOf(href))) return res;
  const headers = new Headers(res.headers);
  headers.set("Content-Security-Policy", SANDBOX);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// Serves the request, and for a page open records how: see note().
async function respond(event) {
  const start = Date.now();
  const [res, how, pending] = await serve(event);
  if (event.request.mode === "navigate") {
    const ms = Date.now() - start;
    const record = async () => {
      // What the server's answer turned out to be, even if it came too late.
      await Promise.race([pending.result, new Promise((r) => setTimeout(r, 10000))]);
      await note({
        k: "open",
        t: start,
        c: short(event.resultingClientId),
        p: pathOf(event.request.url),
        how,
        fresh: pending.fresh ?? "none",
        vms: pending.vms ?? null,
        ms,
        st: res ? res.status : 0,
      });
    };
    event.waitUntil(record().catch(() => {}));
  }
  return res;
}

// The response, and how it was chosen: "saved" (the saved copy, current),
// "network", or for an answer that did not come in time "saved-offline",
// "saved-slow", "saved-login", "network-offline" and so on.
async function serve(event) {
  const request = event.request;
  const navigate = request.mode === "navigate";
  // One check per page opened. The page's own requests follow right behind it
  // and use that answer, so a page open costs one request, not one per file.
  // It gets BUDGET ms to hear from the server, counted from the page open, not
  // per request; once version.txt has answered, it is worth waiting for the
  // rest (a newer build's offline.json), since the server is plainly there.
  if (navigate || !latest) {
    const pending = { began: Date.now(), deadline: Date.now() + BUDGET, answered: false };
    pending.result = check(pending)
      .catch(() => "offline")
      .then((fresh) => (pending.fresh = fresh));
    latest = pending;
    event.waitUntil(
      pending.result
        .then(async (fresh) => {
          if (fresh === "newer") await sync().catch(() => {});
          if (fresh === "current" || fresh === "newer") await flush();
        })
        .catch(() => {}),
    );
  }
  const pending = latest;
  const late = new Promise((r) => setTimeout(r, Math.max(0, pending.deadline - Date.now())));
  const fresh = await Promise.race([pending.result, late.then(() => (pending.answered ? pending.result : "slow"))]);
  const path = pathOf(request.url);
  const st = await load();

  if (fresh === "current" || fresh === "newer") {
    const hit = st.held[path] && st.held[path] === st.want[path] && (await saved(request));
    // The previous search index is fine until the sync gets to the new one.
    const stale = !hit && path === SEARCH && (await saved(request));
    const res = hit || stale;
    if (res) {
      if (navigate) served.set(event.resultingClientId, st.held[path]);
      return [res, "saved", pending];
    }
    const net = await networkFirst(request, fresh === "newer" ? "" : null);
    if (navigate && net.ok) served.set(event.resultingClientId, st.want[path]);
    if (net.ok && !net.redirected && net.type === "basic" && path in st.want) {
      event.waitUntil(keep(path, net.clone()));
    }
    return [net, "network", pending];
  }

  // Offline, a lapsed login, or a slow answer: the saved copy, saying so.
  const mark = fresh === "login" ? "login" : "";
  const hit = await saved(request, mark);
  if (hit) {
    if (navigate) served.set(event.resultingClientId, st.held[path]);
    return [hit, `saved-${fresh}`, pending];
  }
  return [await networkFirst(request, mark), `network-${fresh}`, pending];
}

// "current" if the saved copy is the server's build, "newer" if the server has
// a newer one (whose offline.json is then in state.want), "login" if the
// server redirected to the login, "offline" if it could not be reached.
// `pending.answered` is set once version.txt has come back.
async function check(pending = {}) {
  let res;
  try {
    res = await fetch(at("version.txt"), { cache: "no-store", redirect: "manual" });
  } catch {
    return "offline";
  }
  pending.answered = true;
  pending.vms = Date.now() - pending.began;
  if (res.type === "opaqueredirect") return "login";
  if (!res.ok) return "offline";
  const version = (await res.text()).trim();
  const st = await load();
  if (version === st.synced) {
    st.want = st.held;
    st.wanted = version;
    return "current";
  }
  if (version !== st.wanted) {
    const listing = await fetch(at("offline.json"), { cache: "no-store", redirect: "error" });
    if (!listing.ok) return "offline";
    const body = await listing.arrayBuffer();
    st.want = JSON.parse(new TextDecoder().decode(body)).files;
    st.wanted = await hash(body); // as offline.py writes version.txt
    await store();
  }
  return "newer";
}

// Saves every file whose hash differs from the newest build's, then forgets
// files the build no longer has. A failure stops it with what was saved so
// far kept. If a newer build turns up meanwhile, it starts over on that one.
//
// Only one worker syncs at a time: during an update the previous worker and
// this one share the saved copy, and both may be asked. The one that has to
// wait first takes in what the other saved, so it fetches only the rest.
function sync() {
  if (!syncing) {
    syncing = exclusively("brain-sync", async () => {
      await adoptSaved();
      let target;
      do target = await syncTo((await load()).wanted);
      while (target !== (await load()).wanted);
    }).finally(() => (syncing = null));
  }
  return syncing;
}

// Runs `task` holding the named lock, if the browser has Web Locks.
function exclusively(name, task) {
  const locks = self.navigator?.locks;
  return locks ? locks.request(name, task) : task();
}

// Takes in what another worker has saved since this one loaded the state: the
// files in the saved copy are whatever was saved last, by either worker.
async function adoptSaved() {
  const st = await load();
  const res = await (await caches.open(STATE)).match(at("state.json"));
  if (!res) return;
  const saved = await res.json();
  Object.assign(st.held, saved.held || {});
}

async function syncTo(target) {
  const st = await load();
  const order = (p) => (p === SEARCH ? 2 : p === "" || p.endsWith("/") ? 0 : 1);
  const paths = Object.keys(st.want)
    .filter((p) => st.held[p] !== st.want[p])
    .sort((a, b) => order(a) - order(b));
  const cache = await caches.open(CONTENT);
  const done = { t: Date.now(), files: 0, bytes: 0, search: 0 };
  let next = 0;
  let unsaved = 0;
  async function worker() {
    while (next < paths.length && st.wanted === target) {
      const path = paths[next++];
      // A redirect means the login has lapsed; stop rather than save the login page.
      const res = await fetch(at(path), { cache: "no-cache", redirect: "error" });
      if (!res.ok) throw new Error(`${path}: ${res.status}`);
      const size = await put(cache, path, res);
      done.files++;
      done.bytes += size;
      if (path === SEARCH) done.search = size;
      if (++unsaved % 10 === 0) await store();
    }
  }
  // What this sync downloaded (bytes as saved, before the wire's compression),
  // and whether it got to the end: see note().
  const report = (end, error) =>
    note({
      k: "sync",
      t: done.t,
      todo: paths.length,
      where: where(paths),
      files: done.files,
      bytes: done.bytes,
      search: done.search,
      ms: Date.now() - done.t,
      end,
      err: error ? String(error.message || error).slice(0, 80) : undefined,
    }).catch(() => {});
  try {
    await Promise.all(Array.from({ length: PARALLEL }, worker));
  } catch (error) {
    await report("failed", error);
    throw error;
  } finally {
    await store();
  }
  if (st.wanted !== target) {
    await report("superseded");
    return target;
  }
  for (const path of Object.keys(st.held)) {
    if (!(path in st.want)) {
      await cache.delete(at(path));
      delete st.held[path];
    }
  }
  if (Object.keys(st.want).every((p) => st.held[p] === st.want[p])) st.synced = target;
  await store();
  await tell();
  if (paths.length) await report("done");
  return target;
}

// Saves a file the page fetched itself while the sync had not got to it.
async function keep(path, res) {
  await put(await caches.open(CONTENT), path, res);
  await store();
}

// Records the hash of what was actually saved, not what offline.json said:
// if the server has moved on to a newer build, the next sync fetches it again.
async function put(cache, path, res) {
  const body = await res.arrayBuffer();
  await cache.put(at(path), new Response(body, { status: res.status, headers: res.headers }));
  (await load()).held[path] = await hash(body);
  return body.byteLength;
}

// The page's own measurements (overrides/main.html), sent once it has loaded:
// they join the "open" record of the same page by `c`, its client id.
self.addEventListener("message", (event) => {
  if (event.data?.brain !== "rum" || !event.source) return;
  const page = event.data.page || {};
  const number = (v) => (Number.isFinite(v) ? Math.round(v) : null);
  event.waitUntil(
    note({
      k: "page",
      t: number(page.t),
      c: short(event.source.id),
      p: pathOf(event.source.url),
      nav: String(page.nav || "").slice(0, 16),
      app: page.app === true,
      ttfb: number(page.ttfb),
      fcp: number(page.fcp),
      dcl: number(page.dcl),
      load: number(page.load),
    })
      .then(() => flush())
      .catch(() => {}),
  );
});

// Keeps a record for the beacon, to be sent when the server can be reached.
// Records are small and hold paths and timings only.
async function note(record) {
  const list = await records();
  list.push(record);
  if (list.length > RUM_KEEP) list.splice(0, list.length - RUM_KEEP);
  await keepRecords();
}

async function records() {
  if (!rum) {
    const res = await (await caches.open(STATE)).match(at("rum.json"));
    rum = res ? await res.json() : [];
    // The first version kept them in state.json.
    const st = await load();
    if (Array.isArray(st.rum)) rum.unshift(...st.rum);
    delete st.rum;
  }
  return rum;
}

async function keepRecords() {
  await (await caches.open(STATE)).put(at("rum.json"), new Response(JSON.stringify(rum || [])));
}

// Sends the waiting records to the beacon, a few to a request, and forgets
// each batch the server took. Anything else, a lapsed login included, leaves
// them for next time.
function flush() {
  if (!flushing) {
    flushing = (async () => {
      const list = await records();
      while (list.length) {
        let n = 0;
        let length = 0;
        while (n < list.length && (n === 0 || length < RUM_URL)) {
          length += encodeURIComponent(JSON.stringify(list[n])).length + 3;
          n++;
        }
        if (length > RUM_URL && n > 1) n--;
        const batch = list.slice(0, n);
        const url = `${at(BEACON)}?d=${encodeURIComponent(JSON.stringify(batch))}`;
        const res = await fetch(url, { cache: "no-store", redirect: "error" });
        if (!res.ok) break;
        // Not splice(0, n): note() may have dropped the oldest meanwhile.
        for (const sent of batch) {
          const i = list.indexOf(sent);
          if (i >= 0) list.splice(i, 1);
        }
        await keepRecords();
      }
    })()
      .catch(() => {})
      .finally(() => (flushing = null));
  }
  return flushing;
}

// How many of these paths are in each top-level folder ("" for the root's
// own files): enough to see what a build changed, without listing it all.
function where(paths) {
  const counts = {};
  for (const path of paths) {
    const top = path.includes("/") ? path.slice(0, path.indexOf("/")) : "";
    counts[top] = (counts[top] || 0) + 1;
  }
  return counts;
}

// Enough of a client id to join records by, and no more.
function short(id) {
  return id ? String(id).slice(0, 8) : "";
}

// Tells each open page whose saved copy has changed since it was shown.
async function tell() {
  const st = await load();
  for (const client of await self.clients.matchAll({ type: "window" })) {
    const shown = served.get(client.id);
    if (shown && shown !== st.held[pathOf(client.url)]) client.postMessage({ brain: "updated" });
  }
}

async function load() {
  if (!state) {
    const res = await (await caches.open(STATE)).match(at("state.json"));
    state = res ? await res.json() : { held: {}, want: {}, wanted: null, synced: null };
  }
  return state;
}

async function store() {
  const st = await load();
  // `want` is only worth keeping when it differs from `held`; `check` restores it.
  const keep = { ...st, want: st.wanted === st.synced ? {} : st.want };
  await (await caches.open(STATE)).put(at("state.json"), new Response(JSON.stringify(keep)));
}

// The first time this worker runs where the previous one did: take over the
// copy that one saved (a cache named for its build, holding that build's
// offline.json), so the site is not downloaded again.
async function adopt() {
  if ((await caches.keys()).includes(STATE)) return;
  const st = await load();
  const content = await caches.open(CONTENT);
  for (const name of await caches.keys()) {
    if (!/^brain-[0-9a-f]{16}$/.test(name)) continue;
    const old = await caches.open(name);
    const listing = await old.match(at("offline.json"));
    if (!listing) continue; // an install that never finished
    const body = await listing.arrayBuffer();
    const files = JSON.parse(new TextDecoder().decode(body)).files;
    for (const path of Object.keys(files)) {
      const res = await old.match(at(path));
      if (!res) continue;
      await content.put(at(path), res);
      st.held[path] = files[path];
    }
    st.want = files;
    st.wanted = st.synced = await hash(body);
    break;
  }
  await store();
}

// The server's answer, or after TIMEOUT the saved copy; `mark` says why a
// saved copy is being shown ("" for offline, "login"). null: never the saved copy.
async function networkFirst(request, mark) {
  const network = fetch(request);
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(resolve, TIMEOUT, null)));
  // Whatever the server says, a login redirect or a 404 included, is the answer.
  const res = await Promise.race([network.catch(() => null), late]);
  clearTimeout(timer);
  if (res || mark === null) return res || network;
  return (await saved(request, mark)) || network;
}

// The saved copy of a request, or null. `mark`, when given, tags a page as a
// saved copy rather than the server's current one.
async function saved(request, mark) {
  const url = new URL(request.url);
  url.search = url.hash = "";
  const cache = await caches.open(CONTENT);
  const hit = await cache.match(url.href);
  const navigate = request.mode === "navigate";
  // A brain HTML page is never marked: marked() rewrites its text.
  const tag = navigate && mark !== undefined && !sandboxed(pathOf(url.href));
  if (hit) return tag ? marked(hit, mark) : hit;
  if (!url.pathname.endsWith("/") && (await cache.match(url.href + "/"))) {
    return Response.redirect(url.href + "/", 301); // as nginx would
  }
  if (navigate && mark !== undefined) {
    const missing = await cache.match(at("404.html"));
    if (missing) return marked(missing, mark, 404);
  }
  return null;
}

// Tags a saved page so extra.css can say it is a saved copy, and why.
async function marked(res, mark, status = res.status) {
  const attr = mark ? `data-brain-saved="${mark}"` : "data-brain-saved";
  const html = (await res.text()).replace("<body", `<body ${attr}`);
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// The path offline.json lists a URL by: relative to the root, no query.
function pathOf(href) {
  const url = new URL(href);
  return decodeURIComponent(url.pathname).slice(decodeURIComponent(root.pathname).length);
}

// As offline.py hashes a file: the first 16 hex digits of its sha256.
async function hash(body) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}
