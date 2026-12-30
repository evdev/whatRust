import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";

function harness(accept) {
  const source = readFileSync(new URL("./main.js", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("async function offerTranscriptionSetup()"), source.indexOf("async function refreshTranscriptionStatus()"));
  const calls = [];
  const elements = {
    setup_transcription: { disabled: false }, fluidvoice_status: { textContent: "" },
    transcription_model_choice: { value: "full" }, transcription_repair: { disabled: false },
  };
  const context = {
    hostPlatform: "windows", hostGeniex: false, hostCohere: true, transcribeShown: "local", transcriptionOfferPending: false,
    document: { getElementById: id => elements[id], querySelector: () => ({ click: () => calls.push("open-settings") }) },
    Dlg: { confirm: async () => accept },
    invoke: async (name, args) => { calls.push([name, args]); return name === "claim_transcription_offer"; },
    refreshTranscriptionStatus: async () => calls.push("refresh"),
    errorText: String, flash: message => calls.push(message),
    window: { __TAURI__: { event: { listen: async () => () => calls.push("unlisten") } } },
  };
  vm.runInNewContext(code, context);
  return { context, calls, elements };
}

test("declining setup performs no installation", async () => {
  const h = harness(false);
  await h.context.setupTranscription(true);
  assert.deepEqual(h.calls, []);
  assert.equal(h.elements.setup_transcription.disabled, false);
});

test("setup passes the user's model and repair choices and releases the listener", async () => {
  const h = harness(true);
  await h.context.setupTranscription(true);
  assert.equal(h.calls[0][0], "setup_transcription");
  assert.equal(h.calls[0][1].model, "full");
  assert.equal(h.calls[0][1].replace, true);
  assert.deepEqual(h.calls.slice(1), ["refresh", "unlisten"]);
  assert.equal(h.elements.setup_transcription.disabled, false);
});

test("ARM repair requests replacement of the Cohere setup", async () => {
  const h = harness(true);
  h.context.hostGeniex = true;
  await h.context.setupTranscription(true);
  assert.equal(h.calls[0][1].replace, true);
  assert.deepEqual(h.calls.slice(1), ["refresh", "unlisten"]);
});

test("first-launch acceptance opens transcription settings", async () => {
  const h = harness(true);
  await h.context.offerTranscriptionSetup();
  assert.equal(h.calls[0][0], "claim_transcription_offer");
  assert.equal(h.calls[1][0], "complete_transcription_offer");
  assert.equal(h.calls[2], "open-settings");
});

test("the first-launch offer is only recorded after the dialog is answered", async () => {
  const h = harness(false);
  await h.context.offerTranscriptionSetup();
  assert.equal(h.calls[0][0], "claim_transcription_offer");
  assert.equal(h.calls[1][0], "complete_transcription_offer");
  assert.equal(h.calls.length, 2);
});

test("closing the page while the offer is open does not mark it as answered", async () => {
  const h = harness(false);
  let answer;
  h.context.Dlg.confirm = () => new Promise(resolve => { answer = resolve; });
  const pending = h.context.offerTranscriptionSetup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], "claim_transcription_offer");
  answer(false);
  await pending;
  assert.equal(h.calls[1][0], "complete_transcription_offer");
});
