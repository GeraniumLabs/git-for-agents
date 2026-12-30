import { test } from "node:test";
import assert from "node:assert/strict";

// core.js is browser code that reads location and storage when it loads; give it just enough.
const g = globalThis as any;
g.location ??= { search: "", hash: "", pathname: "/", origin: "https://mergery.dev", href: "https://mergery.dev/" };
g.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
g.sessionStorage ??= g.localStorage;
g.document ??= { querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, createElement: () => ({}), body: {}, documentElement: { dataset: {} }, cookie: "" };
g.window ??= g;
g.addEventListener ??= () => {};
const { md } = await import("../public/js/core.js");

test("md renders pipe tables with alignment, inline markup and escaping", () => {
  const out = md("Before\n\n| Day | CPU | Note |\n|---|---:|:--:|\n| Dec 22 | 4,364 s | **alarm** loop |\n| Dec 26 | 106 s | <b>x</b> a \\| b |\n\nAfter");
  assert.match(out, /<p>Before<\/p><div class="md-table"><table><thead><tr><th>Day<\/th><th style="text-align:right">CPU<\/th><th style="text-align:center">Note<\/th><\/tr><\/thead>/);
  assert.match(out, /<td>Dec 22<\/td><td style="text-align:right">4,364 s<\/td><td style="text-align:center"><b>alarm<\/b> loop<\/td>/);
  assert.match(out, /&lt;b&gt;x&lt;\/b&gt; a \| b/);
  assert.match(out, /<\/table><\/div><p>After<\/p>$/);
});

test("md keeps lines with pipes but no separator row as text, and pads short rows", () => {
  assert.equal(md("a | b\nc | d"), "<p>a | b<br>c | d</p>");
  assert.match(md("| a | b |\n| --- | --- |\n| 1 |"), /<td>1<\/td><td><\/td>/);
});
