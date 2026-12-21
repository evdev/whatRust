import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

function setup(command) {
  let finish;
  const request = new Promise(resolve => { finish = resolve; });
  const calls = [];
  const window = {
    __TAURI__: { core: { invoke(name, args) { calls.push({ name, args }); return request; } } },
    addEventListener() {},
  };
  const document = { getElementById() { return { querySelectorAll() { return []; } }; } };
  const context = vm.createContext({ window, document, console, setTimeout, clearTimeout });
  vm.runInContext(readFileSync(new URL("./mention-alert.js", import.meta.url), "utf8"), context);
  vm.runInContext(readFileSync(new URL("./main.js", import.meta.url), "utf8"), context);
  vm.runInContext(`
    mentionAccountList = [{id: "default"}, {id: "acct-1"}];
    mentionAccountId = "default";
    mentionAccounts = {
      default: { mentions: true, sound_file: "mention-alert.default.mp3" },
      "acct-1": { direct: true, sound_file: "mention-alert.acct-1.wav" }
    };
    flash = () => {};
    showMentionSound = () => {};
  `, context);
  const pending = vm.runInContext(`${command}()`, context);
  return { context, pending, finish, calls };
}

for (const [command, result, expected] of [
  ["chooseMentionSound", "mention-alert.default.wav", "mention-alert.default.wav"],
  ["resetMentionSound", undefined, null],
]) {
  test(`${command} updates its original account after the selector changes`, async () => {
    const { context, pending, finish, calls } = setup(command);
    vm.runInContext('mentionAccountId = "acct-1"; mentionSoundFile = "mention-alert.acct-1.wav"', context);
    finish(result);
    await pending;
    assert.equal(calls[0].args.accountId, "default");
    assert.equal(vm.runInContext('mentionAccounts.default.sound_file', context), expected);
    assert.equal(vm.runInContext('mentionAccounts["acct-1"].sound_file', context), "mention-alert.acct-1.wav");
    assert.equal(vm.runInContext('mentionSoundFile', context), "mention-alert.acct-1.wav");
    assert.equal(vm.runInContext('mentionAccounts.default.mentions', context), true);
  });
}

test("a late picker result does not restore a removed account", async () => {
  const { context, pending, finish } = setup("chooseMentionSound");
  vm.runInContext('mentionAccountList = [{id: "acct-1"}]; delete mentionAccounts.default; mentionAccountId = "acct-1"', context);
  finish("mention-alert.default.wav");
  await pending;
  assert.equal(vm.runInContext('Object.hasOwn(mentionAccounts, "default")', context), false);
});

test("a result for the visible account updates and saves its form", async () => {
  const { context, pending, finish } = setup("chooseMentionSound");
  vm.runInContext('stashMentionForm = () => { mentionAccounts[mentionAccountId].sound_file = mentionSoundFile; }', context);
  finish("mention-alert.default.wav");
  await pending;
  assert.equal(vm.runInContext('mentionSoundFile', context), "mention-alert.default.wav");
  assert.equal(vm.runInContext('mentionAccounts.default.sound_file', context), "mention-alert.default.wav");
});
