import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { File } from "node:buffer";

const source = readFileSync(new URL("./schedule-ui.js", import.meta.url), "utf8").replace(
  "  root.__wrMountScheduledPage = function (container, options, close) {",
  "  root.testScheduleIdentity = { refresh: refresh, captureFiles: captureFiles, verifiedPreview: verifiedPreview }; return;\n  root.__wrMountScheduledPage = function (container, options, close) {"
);

test("a schedule snapshot arriving after a login change is discarded", async () => {
  let identity = "111@c.us", finishOld;
  const applied = [], calls = [];
  const document = { hidden: false, hasFocus: () => true };
  const root = { document, location: { origin: "https://web.whatsapp.com" }, URL,
    __wrScheduleIdentity: () => identity,
    __whatrustScheduleSnapshot: value => applied.push(value),
    __TAURI__: { core: { invoke: async (command, args) => {
      calls.push([command, args.expected_identity]);
      if (args.expected_identity === "111@c.us") return new Promise(resolve => { finishOld = resolve; });
      return { current_account_id: "local", schedules: [{ id: "new" }], review: [], pending_accounts: [] };
    } } },
  };
  root.window = root;
  runInNewContext(source, { window: root, document, URL, setTimeout, clearTimeout });
  const pending = root.testScheduleIdentity.refresh();
  identity = "222@c.us";
  finishOld({ current_account_id: "local", schedules: [{ id: "old" }], review: [], pending_accounts: [] });
  await pending;
  assert.deepEqual(calls.map(call => call[1]), ["111@c.us", "222@c.us"]);
  assert.deepEqual(applied.map(value => value.schedules[0].id), ["new"]);
});

test("a captured file preview cannot follow a login or connection change", () => {
  let identity = "111@c.us";
  const document = {};
  const root = { document, File, URL, location: { origin: "https://web.whatsapp.com" },
    __wrScheduleIdentity: () => identity,
    WPP: { conn: {}, chat: { getActiveChat: () => ({ id: "123@c.us" }) } },
  };
  root.window = root;
  const scoped = source.replace("  function verifyNativePreview(capture, container, urls) {", "  function verifyNativePreview(capture, container, urls) { return capture;");
  runInNewContext(scoped, { window: root, document, URL, setTimeout, clearTimeout });
  const file = new File(["hello"], "note.txt", { type: "text/plain" });
  const container = { isConnected: true };
  const capture = () => root.testScheduleIdentity.captureFiles({ type: "change", target: { type: "file", files: [file], closest: () => null } });
  capture();
  assert.ok(root.testScheduleIdentity.verifiedPreview(container));
  identity = "222@c.us";
  assert.equal(root.testScheduleIdentity.verifiedPreview(container), null);
  identity = "111@c.us";
  capture();
  root.WPP = { ...root.WPP };
  assert.equal(root.testScheduleIdentity.verifiedPreview(container), null);
  capture();
  root.WPP.conn = {};
  assert.equal(root.testScheduleIdentity.verifiedPreview(container), null);
});
