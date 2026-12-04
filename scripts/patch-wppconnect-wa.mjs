#!/usr/bin/env node
// Re-applies the whatRust compatibility patch to the WA-JS bundle.
//
// Upstream `wppconnect-wa.js` (wppconnect-team/wa-js) registers an
// `onFullReady` hook that globally replaces WhatsApp Web's own compose
// link-preview generator (`genMinimalLinkPreview`, plus a
// `link_preview_wait_time` override) with an async remote fetch
// (`fetchRemoteLinkPreviewData`). That replacement returns a differently
// shaped preview object, so WhatsApp's React composer throws while
// rendering the small card and unmounts the whole `#main` conversation
// pane whenever a URL is typed.
//
// whatRust never calls WA-JS link-preview APIs — it only uses WA-JS for
// chat/connection/media helpers (downloadMedia, getMessageById,
// sendTextMessage, conn state, …) plus voice transcription and scheduled
// delivery. Letting WhatsApp render its own native preview keeps every
// feature we use working and fixes the blank-pane bug.
//
// Usage:
//   node scripts/patch-wppconnect-wa.mjs [input.js [output.js]]
//
// Defaults: input = the upstream download, output =
// src-tauri/resources/wppconnect-wa.js. The script is idempotent: a bundle
// that is already patched is left unchanged.
import { readFileSync, writeFileSync } from "node:fs";

const outPath =
  process.argv[3] ?? "src-tauri/resources/wppconnect-wa.js";
const inPath = process.argv[2] ?? outPath;

const src = readFileSync(inPath, "utf8");
const marker = "link_preview_wait_time";
const idx = src.indexOf(marker);
if (idx === -1) {
  console.log(`patch-wppconnect-wa: no ${marker} hook found, already clean.`);
  process.exit(0);
}

const startMarker = "onFullReady(()=>{";
const start = src.lastIndexOf(startMarker, idx);
if (start === -1) throw new Error("onFullReady start not found");
const braceStart = src.indexOf("{", start + "onFullReady(()=>".length);

// Balance braces, respecting string literals, to find the hook body end.
let depth = 0;
let inStr = null;
let esc = false;
let i = braceStart;
for (;;) {
  const ch = src[i];
  if (inStr) {
    if (esc) esc = false;
    else if (ch === "\\") esc = true;
    else if (ch === inStr) inStr = null;
  } else {
    if (ch === '"' || ch === "'" || ch === "`") inStr = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  i++;
  if (i >= src.length) throw new Error("unbalanced braces in bundle");
}
const callEnd = src[i + 1] === ")" ? i + 1 : i;
const patched = src.slice(0, start) + "onFullReady(()=>{})" + src.slice(callEnd + 1);

if (patched.includes(marker))
  throw new Error("patch failed: marker still present");
writeFileSync(outPath, patched);
console.log(
  `patch-wppconnect-wa: neutered link-preview hook (${src.length} -> ${patched.length} bytes) -> ${outPath}`,
);
