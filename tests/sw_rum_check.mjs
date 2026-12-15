// Runs site/sw.js against an invented site, in Node, with just enough of a
// browser around it (caches, fetch, clients), and checks the page-open
// records it keeps and sends to the beacon. tests/test_rum.py runs this.
//
//   node tests/sw_rum_check.mjs [path/to/sw.js]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const ROOT = "https://test-vm.exe.xyz/site/";
// Another worker can be checked by path: node tests/sw_rum_check.mjs <sw.js>
const source = readFileSync(process.argv[2] || new URL("../site/sw.js", import.meta.url), "utf8");

// --- an invented site, and a server that can be taken away -----------------
const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
function build(files) {
  const listing = JSON.stringify({ files: Object.fromEntries(Object.entries(files).map(([p, b]) => [p, hash(b)])) });
  return { files, listing, version: hash(listing) };
}
let site = build({ "": "<body>home</body>", "notes/idea/": "<body>an idea</body>", "search/search_index.json": "x".repeat(5000) });
let online = true;
let loggedIn = true;
const beacons = [];
const fetched = []; // every site file fetched, by path

async function fetchStub(input) {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (!online) throw new TypeError("offline");
  // What fetch gives for a redirect with redirect: "manual"; the worker reads only type.
  if (!loggedIn) return { type: "opaqueredirect", ok: false, status: 0 };
  const path = url.pathname.slice(new URL(ROOT).pathname.length);
  if (path === "beacon") {
    beacons.push(JSON.parse(url.searchParams.get("d")));
    return new Response(null, { status: 204 });
  }
  if (path === "version.txt") return new Response(site.version + "\n");
  if (path === "offline.json") return new Response(site.listing);
  if (path in site.files) fetched.push(path);
  if (path in site.files) return new Response(site.files[path], { headers: { "Content-Type": "text/html" } });
  return new Response("missing", { status: 404 });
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

// --- Web Locks, shared by every worker, as the browser's are -----------------
const held = new Map();
const locks = {
  request(name, task) {
    const run = (held.get(name) || Promise.resolve()).then(() => task());
    held.set(name, run.catch(() => {}));
    return run;
  },
};

// --- a worker: its own global scope, sharing caches, network and locks ------
// `active`: whether a previous worker is already in charge, as in an update.
function spawn({ active = false } = {}) {
  const listeners = {};
  const self = {
    location: new URL("sw.js", ROOT),
    registration: { active: active ? {} : null },
    navigator: { locks },
    addEventListener: (type, fn) => (listeners[type] = fn),
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => [] },
  };
  const context = vm.createContext({
    self, caches, fetch: fetchStub, crypto: globalThis.crypto, Response, Headers, Request, URL,
    TextDecoder, TextEncoder, setTimeout, clearTimeout, console,
  });
  vm.runInContext(source, context);

  // Dispatches an event, and waits for everything it handed to waitUntil.
  async function dispatch(type, fields) {
    const waits = [];
    let answer;
    const event = { ...fields, waitUntil: (p) => waits.push(p), respondWith: (p) => (answer = p) };
    listeners[type](event);
    const res = await answer;
    for (let i = 0; i < waits.length; i++) await waits[i]; // waits may add waits
    return res;
  }
  const navigate = (path, client) => dispatch("fetch", { request: navigation(path), resultingClientId: client });
  return { listeners, dispatch, navigate };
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

// --- install saves the site, and records that sync --------------------------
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
assert.equal(sync.search, 5000);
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
const page = all().find((r) => r.k === "page");
assert.deepEqual(
  { c: page.c, p: page.p, app: page.app, ttfb: page.ttfb, fcp: page.fcp, extra: page.extra },
  { c: "client-a", p: "notes/idea/", app: true, ttfb: 12, fcp: 81, extra: undefined },
);
// Anything else posted to the worker is ignored.
beacons.length = 0;
await dispatch("message", { data: { brain: "other" }, source: { id: "x", url: ROOT } });
assert.equal(all().length, 0);

// --- offline: the saved copy, and the record waits ---------------------------
online = false;
res = await navigate("", "client-bbbb-2222");
assert.equal(res.status, 200);
assert.equal(all().length, 0, "nothing can be sent offline");
online = true;
await navigate("notes/idea/", "client-cccc-3333");
recs = all().filter((r) => r.k === "open");
assert.deepEqual(recs.map((r) => [r.c, r.how, r.fresh]), [
  ["client-b", "saved-offline", "offline"],
  ["client-c", "saved", "current"],
]);

// --- a lapsed login keeps the records for later -------------------------------
beacons.length = 0;
loggedIn = false;
await navigate("", "client-dddd-4444");
assert.equal(all().length, 0);
loggedIn = true;

// --- a new build: the changed files are fetched, and the sync says so --------
site = build({ ...site.files, "notes/idea/": "<body>a better idea</body>", "search/search_index.json": "y".repeat(7000) });
await navigate("notes/idea/", "client-eeee-5555");
recs = all();
const login = recs.find((r) => r.c === "client-d");
assert.equal(login.how, "saved-login");
const newer = recs.find((r) => r.c === "client-e");
assert.equal(newer.fresh, "newer");
assert.equal(newer.how, "network"); // the changed page, straight from the server
sync = recs.find((r) => r.k === "sync");
assert.equal(sync.todo, 2);
assert.deepEqual({ ...sync.where }, { notes: 1, search: 1 });
assert.equal(sync.search, 7000);
assert.equal(sync.end, "done");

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
listeners.fetch({ request: new Request(ROOT + "beacon?d=%5B%5D"), respondWith: () => (handled = true), waitUntil() {} });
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
for (const [p, n] of Object.entries(counts)) {
  // A page the reader opened may also come straight from the server.
  if (p !== "" && p !== "notes/idea/") assert.equal(n, 1, `${p} fetched ${n} times`);
}
assert.equal(counts["search/search_index.json"], 1, "the search index is fetched once");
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

console.log("sw.js RUM checks passed");
