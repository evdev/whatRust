import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

process.env.TZ = "America/New_York";
const context = {
  __WHATRUST_TEST: true,
  location: { origin: "https://web.whatsapp.com", pathname: "/" },
  Date,
};
runInNewContext(readFileSync(new URL("./todo.js", import.meta.url), "utf8"), context);
const api = context.__whatrustTodoApi;
const stamp = value => Date.parse(value);

for (const [name, now, start, end] of [
  ["spring before the clock change", "2026-03-08T06:00:00Z", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
  ["spring after the clock change", "2026-03-08T16:00:00Z", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
  ["autumn before the clock change", "2026-11-01T05:00:00Z", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
  ["autumn after the clock change", "2026-11-01T17:00:00Z", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
]) {
  test(`local task grouping uses actual midnights: ${name}`, () => {
    const time = stamp(now), first = stamp(start), next = stamp(end);
    const bounds = api.dayBounds(time, null);
    assert.equal(bounds.start, first);
    assert.equal(bounds.end, next);
    const items = [
      { id: "yesterday", kind: "task", due_at: first - 1 },
      { id: "today", kind: "task", due_at: next - 1 },
      { id: "tomorrow", kind: "task", due_at: next },
    ];
    assert.equal(api.sectionOf(items[0], time, null), "overdue");
    assert.equal(api.sectionOf(items[1], time, null), "today");
    assert.equal(api.sectionOf(items[2], time, null), "upcoming");
    assert.deepEqual(Array.from(api.filterItems(items, "today", "", time, null), item => item.id), ["today"]);
    assert.equal(api.badgeFor(items, time, null).count, 2);
    assert.equal(api.badgeFor(items, time, null).overdue, 1);
  });
}
