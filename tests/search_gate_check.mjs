// Runs the search gate from site/overrides/main.html against a fake page:
// the search index request Material makes on load waits until the search box
// gets focus, and every other request goes straight out.
// tests/test_rum.py runs this.
//
//   node tests/search_gate_check.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const template = readFileSync(new URL("../site/overrides/main.html", import.meta.url), "utf8");
const script = template.match(/<script id="brain-search-gate">([\s\S]*?)<\/script>/)[1];
assert.ok(!script.includes("{{"), "the gate needs nothing from the template");

const sent = [];
class FakeXHR {
  open(method, url) { this.url = String(url); }
  send() { sent.push(this.url); }
}
const listeners = [];
const document = { addEventListener: (type, fn, capture) => type === "focusin" && capture && listeners.push(fn) };
const focus = (target) => listeners.forEach((fn) => fn({ target }));
const element = (selector) => ({ matches: (s) => s === selector });
const context = vm.createContext({
  XMLHttpRequest: FakeXHR,
  location: new URL("https://test-vm.exe.xyz/site/notes/idea/"),
  document,
  URL,
});
vm.runInContext(script, context);

const request = (url) => {
  const xhr = new context.XMLHttpRequest();
  xhr.open("GET", url);
  xhr.send();
};
// As Material asks for it: an absolute URL built from the site's base.
request(new URL("https://test-vm.exe.xyz/site/search/search_index.json"));
request("../../extra.css");
assert.deepEqual(sent, ["../../extra.css"], "the index waits; nothing else does");

focus(element("input.md-search__input")); // something else gets focus
focus({}); // a node that is not an element
assert.equal(sent.length, 1, "only the search box lets it through");

focus(element('[data-md-component="search-query"]'));
assert.deepEqual(sent, ["../../extra.css", "https://test-vm.exe.xyz/site/search/search_index.json"]);

// After that, a request for the index goes straight out.
request("../../search/search_index.json");
assert.equal(sent.at(-1), "../../search/search_index.json");

console.log("search gate checks passed");
