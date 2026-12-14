// Runs site/sw.js against an invented site, in Node, with just enough of a
// browser around it (caches, fetch, clients), and checks the page-open
// records it keeps and sends to the beacon. tests/test_rum.py runs this.
//
//   node tests/sw_rum_check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const ROOT = "https://test-vm.exe.xyz/site/";
const source = readFileSync(new URL("../site/sw.js", import.meta.url), "utf8");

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

// --- the worker's global scope ----------------------------------------------
const listeners = {};
const self = {
  location: new URL("sw.js", ROOT),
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
const open = (path, client) =>
  dispatch("fetch", { request: new Request(ROOT + path), resultingClientId: client }).then((res) => res);
// Request's mode cannot be set to "navigate" in Node; the worker only reads it.
function navigation(path) {
  const req = new Request(ROOT + path);
  Object.defineProperty(req, "mode", { value: "navigate" });
  return req;
}
const navigate = (path, client) => dispatch("fetch", { request: navigation(path), resultingClientId: client });
const all = () => beacons.flat();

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

console.log("sw.js RUM checks passed");
