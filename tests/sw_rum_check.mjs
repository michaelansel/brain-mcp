// Runs site/sw.js against an invented site, in Node, with just enough of a
// browser around it (caches, fetch, clients, locks, a clock), and checks how
// it serves pages and the search index, how it syncs, and the page-open
// records it keeps and sends to the beacon. tests/test_rum.py runs this.
//
//   node tests/sw_rum_check.mjs [path/to/sw.js]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const ROOT = "https://test-vm.exe.xyz/site/";
const SEARCH = "search/search_index.json";
const HOUR = 60 * 60 * 1000;
// Another worker can be checked by path: node tests/sw_rum_check.mjs <sw.js>
// INDEX_WAIT is shortened, so the slow-index case runs quickly.
const source = readFileSync(process.argv[2] || new URL("../site/sw.js", import.meta.url), "utf8").replace(
  /const INDEX_WAIT = \d+;/,
  "const INDEX_WAIT = 1000;",
);

// --- an invented site, and a server that can be taken away or slowed -------
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
function build(files) {
  const listing = JSON.stringify({ files: Object.fromEntries(Object.entries(files).map(([p, b]) => [p, hash(b)])) });
  return { files, listing, version: hash(listing) };
}
let site = build({ "": "<body>home</body>", "notes/idea/": "<body>an idea</body>", [SEARCH]: "x".repeat(5000) });
let online = true;
let loggedIn = true;
// How a lapsed login is answered: exe.dev gives a fetch a bare 401 (and only
// a page open its 307 to the login page); "redirect" is the 307, as fetch
// with redirect: "manual" sees it.
let lapsed = "401";
const gates = {}; // path -> promise the server waits on before answering it
const beacons = [];
const fetched = []; // every site file fetched, by path

async function fetchStub(input) {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (!online) throw new TypeError("offline");
  // What fetch gives for a redirect with redirect: "manual"; the worker reads only type.
  if (!loggedIn && lapsed === "redirect") return { type: "opaqueredirect", ok: false, status: 0 };
  if (!loggedIn) return new Response("invalid or missing authentication", { status: 401 });
  const path = url.pathname.slice(new URL(ROOT).pathname.length);
  if (gates[path]) await gates[path];
  if (path === "beacon") {
    beacons.push(JSON.parse(url.searchParams.get("d")));
    return new Response(null, { status: 204 });
  }
  if (path === "version.txt") return new Response(site.version + "\n");
  if (path === "offline.json") return new Response(site.listing);
  if (path in site.files) {
    fetched.push(path);
    return new Response(site.files[path], { headers: { "Content-Type": "text/html" } });
  }
  return new Response("missing", { status: 404 });
}
// A gate on a path, and the function that opens it.
function gate(path) {
  let open;
  gates[path] = new Promise((r) => (open = r));
  return () => {
    delete gates[path];
    open();
  };
}

// --- caches, kept as bytes so every match is a fresh Response ---------------
const stores = new Map();
class Cache {
  constructor() { this.items = new Map(); }
  async match(url) {
    const key = typeof url === "string" ? url : url.url;
    const hit = this.items.get(key.split("?")[0]);
    return hit ? new Response(hit.body, { status: hit.status, headers: hit.headers }) : undefined;
  }
  async put(url, res) {
    const key = typeof url === "string" ? url : url.url;
    this.items.set(key, { body: await res.arrayBuffer(), status: res.status, headers: [...res.headers] });
  }
  async delete(url) { return this.items.delete(url); }
}
const caches = {
  async open(name) { if (!stores.has(name)) stores.set(name, new Cache()); return stores.get(name); },
  async keys() { return [...stores.keys()]; },
  async delete(name) { return stores.delete(name); },
  async match(url) { for (const c of stores.values()) { const r = await c.match(url); if (r) return r; } },
};
const savedText = async (path) => (await (await caches.open("brain-content")).match(ROOT + path))?.text();

// --- Web Locks, shared by every worker, as the browser's are -----------------
const held = new Map();
const locks = {
  request(name, task) {
    const run = (held.get(name) || Promise.resolve()).then(() => task());
    held.set(name, run.catch(() => {}));
    return run;
  },
};

// --- a clock that can be moved on, for the daily index refresh --------------
let later = 0;
class Clock extends Date {
  static now() { return Date.now() + later; }
}

// --- open pages, which the worker can message -------------------------------
const pages = new Map(); // client id -> messages posted to it
function page(id, path) {
  pages.set(id, []);
  return { id, url: ROOT + path, postMessage: (m) => pages.get(id).push(m) };
}
// As plain data: the messages are made in the worker's own realm.
const told = (id) => JSON.parse(JSON.stringify(pages.get(id) || []));

// --- a worker: its own global scope, sharing caches, network and locks ------
// `active`: whether a previous worker is already in charge, as in an update.
function spawn({ active = false } = {}) {
  const listeners = {};
  const open = [];
  const self = {
    location: new URL("sw.js", ROOT),
    registration: { active: active ? {} : null },
    navigator: { locks },
    addEventListener: (type, fn) => (listeners[type] ||= []).push(fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => open },
  };
  const context = vm.createContext({
    self, caches, fetch: fetchStub, crypto: globalThis.crypto, Response, Headers, Request, URL,
    TextDecoder, TextEncoder, setTimeout, clearTimeout, console, Date: Clock,
  });
  vm.runInContext(source, context);

  // Dispatches an event, and waits for everything it handed to waitUntil.
  async function dispatch(type, fields) {
    const waits = [];
    let answer;
    const event = { ...fields, waitUntil: (p) => waits.push(p), respondWith: (p) => (answer = p) };
    for (const fn of listeners[type] || []) fn(event);
    const res = await answer;
    for (let i = 0; i < waits.length; i++) await waits[i]; // waits may add waits
    return res;
  }
  // A page open; the page stays open, to be told of updates, until the next.
  const navigate = (path, client) => {
    open.length = 0;
    open.push(page(client, path));
    return dispatch("fetch", { request: navigation(path), resultingClientId: client });
  };
  // What a page sends once it has loaded (overrides/main.html).
  const hello = (client) => dispatch("message", { data: { brain: "hello" }, source: open.find((c) => c.id === client) });
  // The search index, as the page asks for it when its search box is used.
  const search = () => dispatch("fetch", { request: new Request(ROOT + SEARCH) });
  return { listeners, dispatch, navigate, hello, search };
}
// Request's mode cannot be set to "navigate" in Node; the worker only reads it.
function navigation(path) {
  const req = new Request(ROOT + path);
  Object.defineProperty(req, "mode", { value: "navigate" });
  return req;
}
const all = () => beacons.flat();

const first = spawn();
const { listeners, dispatch, navigate } = first;

// --- install saves the site, search index included, and records that sync --
await dispatch("install", {});
await dispatch("activate", {});
// The install's sync is reported when the next open reaches the server.
let res = await navigate("notes/idea/", "client-aaaa-1111");
assert.equal(res.status, 200);
let recs = all();
let sync = recs.find((r) => r.k === "sync");
assert.ok(sync, "the install's sync is sent");
assert.equal(sync.end, "done");
assert.equal(sync.files, 3);
assert.equal(sync.search, 5000, "a new device gets the search index in its first sync");
assert.ok(sync.bytes > 5000);
let opened = recs.find((r) => r.k === "open");
assert.equal(opened.how, "saved");
assert.equal(opened.fresh, "current");
assert.equal(opened.p, "notes/idea/");
assert.equal(opened.c, "client-a"); // a short client id only
assert.equal(opened.st, 200);
assert.ok(Number.isFinite(opened.vms) && Number.isFinite(opened.ms));
for (const r of recs) assert.ok(!JSON.stringify(r).includes("an idea"), "no note text in a record");

// --- the page's own timings join by client id -------------------------------
beacons.length = 0;
await dispatch("message", {
  data: { brain: "rum", page: { t: 1, nav: "navigate", app: true, ttfb: 12.4, fcp: 80.6, dcl: 90, load: 120, extra: "dropped" } },
  source: { id: "client-aaaa-1111", url: ROOT + "notes/idea/" },
});
const timings = all().find((r) => r.k === "page");
assert.deepEqual(
  { c: timings.c, p: timings.p, app: timings.app, ttfb: timings.ttfb, fcp: timings.fcp, extra: timings.extra },
  { c: "client-a", p: "notes/idea/", app: true, ttfb: 12, fcp: 81, extra: undefined },
);
// Anything else posted to the worker is ignored.
beacons.length = 0;
await dispatch("message", { data: { brain: "other" }, source: { id: "x", url: ROOT } });
assert.equal(all().length, 0);

// --- a saved page does not wait for the server ------------------------------
const answer = gate("version.txt");
let shown = false;
const slowOpen = navigate("", "client-fast-0000");
const served = await Promise.race([
  new Promise((r) => {
    // respondWith's promise settles without version.txt having answered.
    const event = { request: navigation(""), resultingClientId: "client-fast-0001", waitUntil() {}, respondWith: (p) => p.then(r) };
    for (const fn of listeners.fetch) fn(event);
  }),
  // Well under BUDGET, the 0.8 s a page used to wait for version.txt.
  new Promise((r) => setTimeout(r, 300, null)),
]);
assert.ok(served && served.status === 200, "a saved page is served before version.txt answers");
answer();
await slowOpen;
// Once the check is in, and the server was there, the page shows no banner.
await first.hello("client-fast-0000");
assert.deepEqual(told("client-fast-0000"), []);

// --- offline: the saved copy at once, a banner after, and the record waits ---
online = false;
res = await navigate("", "client-bbbb-2222");
assert.equal(res.status, 200);
assert.equal(await res.text(), "<body>home</body>", "served as saved, not rewritten");
await first.hello("client-bbbb-2222");
assert.deepEqual(told("client-bbbb-2222"), [{ brain: "saved", mark: "" }], "the page is told it is offline");
assert.equal(all().filter((r) => r.k === "open").length, 0, "nothing can be sent offline");
online = true;
await navigate("notes/idea/", "client-cccc-3333");
recs = all().filter((r) => r.k === "open" && r.c !== "client-f");
assert.deepEqual(recs.map((r) => [r.c, r.how, r.fresh]), [
  ["client-b", "saved", "offline"],
  ["client-c", "saved", "current"],
]);

// --- a lapsed login: the saved copy, the login banner, records kept ---------
beacons.length = 0;
loggedIn = false;
await navigate("", "client-dddd-4444");
await first.hello("client-dddd-4444");
assert.deepEqual(told("client-dddd-4444"), [{ brain: "saved", mark: "login" }], "exe.dev's 401 means the login");
assert.equal(all().length, 0);
lapsed = "redirect";
await navigate("", "client-dddd-4445");
await first.hello("client-dddd-4445");
assert.deepEqual(told("client-dddd-4445"), [{ brain: "saved", mark: "login" }], "so does a redirect");
lapsed = "401";
loggedIn = true;

// --- a new build: the saved page at once, then the change, and an offer ----
// The search index changed too, but the background sync leaves it for a day.
site = build({ ...site.files, "notes/idea/": "<body>a better idea</body>", [SEARCH]: "y".repeat(7000) });
fetched.length = 0;
res = await navigate("notes/idea/", "client-eeee-5555");
assert.equal(await res.text(), "<body>an idea</body>", "the saved page, at once");
assert.deepEqual(told("client-eeee-5555"), [{ brain: "updated" }], "then it offers the new one");
assert.equal(await savedText("notes/idea/"), "<body>a better idea</body>");
assert.ok(!fetched.includes(SEARCH), "the index is not fetched by the sync within a day");
recs = all();
assert.equal(recs.find((r) => r.c === "client-d").how, "saved");
assert.equal(recs.find((r) => r.c === "client-d").fresh, "login");
const newer = recs.find((r) => r.c === "client-e");
assert.equal(newer.fresh, "newer");
assert.equal(newer.how, "saved");
sync = recs.find((r) => r.k === "sync");
assert.equal(sync.todo, 1);
assert.deepEqual({ ...sync.where }, { notes: 1 });
assert.equal(sync.search, 0);
assert.equal(sync.end, "done");
// Opening a page again: the build is held, so nothing more to fetch.
fetched.length = 0;
await navigate("", "client-agin-0000");
assert.deepEqual(fetched, []);

// --- search fetches the changed index when it is used -----------------------
beacons.length = 0;
res = await first.search();
assert.equal(await res.text(), "y".repeat(7000), "search gets the new index");
assert.deepEqual(fetched, [SEARCH]);
assert.equal(await savedText(SEARCH), "y".repeat(7000), "and keeps it");
fetched.length = 0;
res = await first.search();
assert.equal(await res.text(), "y".repeat(7000));
assert.deepEqual(fetched, [], "the next search uses the saved one");
await navigate("", "client-srch-0000");
const indexRecs = all().filter((r) => r.k === "index");
assert.deepEqual(indexRecs.map((r) => r.how), ["network", "saved"]);

// --- offline, or a slow server: search uses the saved index ---------------
site = build({ ...site.files, [SEARCH]: "z".repeat(6000) });
await navigate("", "client-srch-0001"); // learns of the new build
fetched.length = 0;
online = false;
res = await first.search();
assert.equal(await res.text(), "y".repeat(7000), "offline: the saved index");
online = true;
await navigate("", "client-srch-0002");
const slowIndex = gate(SEARCH);
const started = Date.now();
const searching = first.search();
const deadline = new Promise((r) => setTimeout(r, 2500, "too slow"));
const settled = await Promise.race([
  new Promise((r) => {
    const event = { request: new Request(ROOT + SEARCH), waitUntil() {}, respondWith: (p) => p.then(r) };
    for (const fn of listeners.fetch) fn(event);
  }),
  deadline,
]);
assert.notEqual(settled, "too slow", "a slow index does not hold search up for long");
assert.equal(await settled.text(), "y".repeat(7000), "the saved index, for now");
assert.ok(Date.now() - started < 2500);
slowIndex();
await searching;
assert.equal(await savedText(SEARCH), "z".repeat(6000), "the new index is still saved when it comes");

// --- the daily refresh: after a day the background sync fetches the index ---
site = build({ ...site.files, [SEARCH]: "w".repeat(6500) });
fetched.length = 0;
await navigate("", "client-day0-0000");
assert.ok(!fetched.includes(SEARCH), "not within a day of the last one");
later += 25 * HOUR;
await navigate("", "client-day1-0000");
assert.deepEqual(fetched, [SEARCH], "a day on, the sync fetches it");
assert.equal(await savedText(SEARCH), "w".repeat(6500));

// --- many records go in several requests, each under the size limit ---------
beacons.length = 0;
online = false;
for (let i = 0; i < 40; i++) await navigate("notes/idea/", `client-${String(i).padStart(4, "0")}-ffff`);
online = true;
await navigate("", "client-last-0000");
assert.ok(beacons.length > 1, "split into several requests");
assert.equal(all().filter((r) => r.k === "open").length, 41);
for (const batch of beacons) assert.ok(encodeURIComponent(JSON.stringify(batch)).length < 3500);

// --- the beacon itself never goes through the worker --------------------------
let handled = false;
for (const fn of listeners.fetch) {
  fn({ request: new Request(ROOT + "beacon?d=%5B%5D"), respondWith: () => (handled = true), waitUntil() {} });
}
assert.equal(handled, false);

// --- an update: the new worker takes over without fetching the site again ---
// A build that changes every file (as a template change does), seen by the
// old worker on a page open, while the browser installs a new sw.js.
site = build(Object.fromEntries(Object.entries(site.files).map(([p, b]) => [p, b + " v2"])));
fetched.length = 0;
beacons.length = 0;
const opening = navigate("", "client-old0-0000"); // the old worker starts its sync
const second = spawn({ active: true });
await second.dispatch("install", {});
assert.deepEqual(fetched.filter((p) => p !== ""), [], "an update's install fetches no site file");
await second.dispatch("activate", {});
const reading = second.navigate("notes/idea/", "client-new0-0000"); // asks the new worker to sync too
await Promise.all([opening, reading]);
const counts = {};
for (const p of fetched) counts[p] = (counts[p] || 0) + 1;
for (const [p, n] of Object.entries(counts)) assert.equal(n, 1, `${p} fetched ${n} times`);
// The new worker's own records arrive.
assert.ok(all().some((r) => r.k === "open" && r.c === "client-n"), "the new worker's open is sent");

// --- records survive the other worker writing state.json --------------------
beacons.length = 0;
online = false;
await second.navigate("", "client-keep-0000"); // a record waits, offline
online = true;
await first.dispatch("install", {}); // the old worker stores its state.json meanwhile...
site = build({ ...site.files, "": "<body>home v3</body>" });
await first.navigate("notes/idea/", "client-old1-0000"); // ...and again after a sync
await second.navigate("", "client-send-0000");
assert.ok(all().some((r) => r.c === "client-k"), "a waiting record is not lost to the other worker");

// --- records the first version kept in state.json are still sent -----------
beacons.length = 0;
const stateCache = await caches.open("brain-state");
const legacy = JSON.parse(new TextDecoder().decode(await (await stateCache.match(ROOT + "state.json")).arrayBuffer()));
legacy.rum = [{ k: "open", t: 42, c: "legacy00", p: "", how: "saved" }];
await stateCache.put(ROOT + "state.json", new Response(JSON.stringify(legacy)));
const third = spawn({ active: true });
await third.dispatch("install", {});
await third.navigate("", "client-thrd-0000");
assert.ok(all().some((r) => r.c === "legacy00"), "records from state.json are sent");

console.log("sw.js checks passed");
