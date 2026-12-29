import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("./wajs-start.js", import.meta.url), "utf8");

// A page whose clock and timers the test moves by hand.
function page({ fails = 0, timers = true } = {}) {
  let clock = 1_000_000, tick = null;
  const state = { loads: 0, loaded: 0, ids: new Set(), qr: false, lines: [] };
  const window = { __TAURI__: { core: { invoke: async (_, args) => { state.lines.push(args.msg); } } } };
  vm.runInNewContext(source, { window, Date: { now: () => clock }, Math, String, Error,
    setInterval: (run) => { if (timers) tick = run; return 1; }, clearInterval: () => { tick = null; },
    document: { getElementById: (id) => (state.ids.has(id) ? {} : null), querySelector: () => (state.qr ? {} : null) } });
  window.__wrWajsStart(() => {
    state.loads++;
    if (state.loads <= fails) throw new TypeError("a private name");
    window.WPP = { conn: {} };
  }, () => { state.loaded++; });
  return Object.assign(state, { window, run(seconds) {
    for (let left = seconds * 1000; left > 0; left -= 500) { clock += 500; if (tick) tick(); }
  } });
}

test("it waits for the chat list and starts once", () => {
  const one = page();
  one.run(30); assert.equal(one.loads, 0, "not on the login page");
  one.ids.add("side"); one.qr = true;
  one.run(5); assert.equal(one.loads, 0, "not beside a code to scan");
  one.qr = false; one.ids.add("pane-side");
  one.run(1); one.window.__wrWajsCheck(); one.run(60);
  assert.deepEqual([one.loads, one.loaded], [1, 1]);
  assert.deepEqual(one.lines, [], "an ordinary start is not logged");
});

test("it starts from the sync check when its own timer was lost", () => {
  const lost = page({ timers: false });
  lost.ids.add("pane-side");
  lost.run(60); assert.equal(lost.loads, 0);
  lost.window.__wrWajsCheck();
  assert.deepEqual([lost.loads, lost.loaded], [1, 1]);
  assert.match(lost.lines[0], /^wajs: started by sync after 60s, try 1, list$/);
});

test("it starts when only the side panel is there", () => {
  const panel = page();
  panel.ids.add("side");
  panel.run(1);
  assert.equal(panel.loaded, 1);
  assert.match(panel.lines[0], /panel$/);
});

test("an error is tried again a few times, and its text is not logged", () => {
  const broken = page({ fails: 2 });
  broken.ids.add("pane-side");
  broken.run(1); assert.deepEqual([broken.loads, broken.loaded], [1, 0]);
  broken.run(30); assert.deepEqual([broken.loads, broken.loaded], [3, 1]);
  assert.match(broken.lines[0], /start failed, try 1, TypeError$/);
  assert.ok(!broken.lines.join().includes("private"));
  const never = page({ fails: Infinity });
  never.ids.add("pane-side");
  never.run(3600); never.window.__wrWajsCheck();
  assert.deepEqual([never.loads, never.loaded], [6, 0]);
});
