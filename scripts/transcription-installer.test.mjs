import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

test("the NSIS installer leaves transcription setup to the app", () => {
  const template = readFileSync(new URL("../src-tauri/windows/installer.nsi", import.meta.url), "utf8");
  const config = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.doesNotMatch(template, /\bTRANSCRIBE\b|transcription-setup\.ps1|ExecutionPolicy Bypass/i);
  assert.equal(config.bundle.windows.nsis.installerHooks, undefined);
});
