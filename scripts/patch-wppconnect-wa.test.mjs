import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("./patch-wppconnect-wa.mjs", import.meta.url));
const bundle = fileURLToPath(new URL("../src-tauri/resources/wppconnect-wa.js", import.meta.url));

// Mirrors the webpack module shape around prepareLinkPreview. The brace after
// the onFullReady call closes the module; dropping it is a syntax error.
const fixture = [
  "const modules={15952(){",
  'const u={onFullReady(fn){fn()}},l={},c={wrapModuleFunction(){}},d={};',
  'u.onFullReady(()=>{(0,c.wrapModuleFunction)(d.getABPropConfigValue,(e,...t)=>{const[r]=t;return"link_preview_wait_time"===r?7:e(...t)}),(0,c.wrapModuleFunction)(d.genMinimalLinkPreview,async(e,...t)=>{const n="string"==typeof t[0]?t[0]:t[0].url;throw new Error(`preview not found for ${n}`)})})}',
  ",43394(e){return e}};",
].join("");

test("neuters only the link-preview hook and keeps the module brace", () => {
  const dir = mkdtempSync(join(tmpdir(), "wr-wajs-"));
  const input = join(dir, "in.js");
  const output = join(dir, "out.js");
  writeFileSync(input, fixture);
  execFileSync(process.execPath, [script, input, output], { encoding: "utf8" });
  const patched = readFileSync(output, "utf8");
  assert.equal(patched.includes("link_preview_wait_time"), false);
  assert.equal(patched.includes("genMinimalLinkPreview"), false);
  assert.match(patched, /u\.onFullReady\(\(\)=>\{\}\)\},43394\(e\)/);
  execFileSync(process.execPath, ["--check", output]);
  execFileSync(process.execPath, [script, output, output], { encoding: "utf8" });
  assert.equal(readFileSync(output, "utf8"), patched);
});

test("shipped bundle is v4.8.6, patched, and parses", () => {
  const source = readFileSync(bundle, "utf8");
  assert.match(source.slice(0, 120), /wppconnect-team\/wa-js v4\.8\.6/);
  assert.equal(source.includes("link_preview_wait_time"), false);
  assert.match(source, /u\.onFullReady\(\(\)=>\{\}\)\},43394/);
  assert.equal(source.includes("downloadMedia"), true);
  execFileSync(process.execPath, ["--check", bundle]);
});
