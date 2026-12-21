import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

test("stand-in controls explain corrupt state and recover after repair", { skip: !chrome }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-standin-storage-"));
  try {
    const source = readFileSync(new URL("./autoreply.js", import.meta.url), "utf8")
      .replace('  if (!root.__WHATRUST_TEST && (!root.location || root.location.origin !== "https://web.whatsapp.com")) return;', "")
      .replace("  setInterval(paint, 2000);", "  root.testBindStandin = ensureIdentity; return;\n  setInterval(paint, 2000);");
    writeFileSync(join(dir, "autoreply.js"), source);
    writeFileSync(join(dir, "fixture.html"), `<!doctype html><main id="main"><header style="display:flex;justify-content:flex-end;width:600px;height:50px"><button style="width:40px;height:40px" aria-label="Video call">Video</button></header></main><pre id="result">PENDING</pre>
<script>window.__WR_LANG='en';let corrupt=true;window.__wrStandinAccountIdentity=()=>"111@c.us";
window.WPP={isReady:true,on(){},chat:{getActiveChat:()=>({id:'1@c.us',name:'Ada'}),getMessages:async()=>[]}};
window.__TAURI__={core:{invoke:async cmd=>{if(cmd==='autoreply_bind_identity' && corrupt) throw Error('standin_storage_corrupt'); return {enabled:true,privacy_ack:true,chats:[{id:'1@c.us',status:'armed',armed_at_ms:10}]};}}};</script>
<script src="autoreply.js"></script><script>
(async()=>{try {
  await window.testBindStandin();
  const pill=document.querySelector('[data-whatrust-standin]').shadowRoot.querySelector('.pill');
  if(!pill || pill.textContent!=='Stand-in: Error') throw Error('error pill missing');
  pill.click();
  const panel=document.querySelector('[data-whatrust-standin-panel]').shadowRoot;
  if(!panel.textContent.includes('Could not read stand-in data.')) throw Error('storage error missing');
  if(panel.querySelector('.head-actions')) throw Error('reply controls still enabled');
  corrupt=false; await window.testBindStandin();
  if(pill.textContent!=='Stand-in: On') throw Error('stand-in did not recover');
  document.getElementById('result').textContent='PASS';
} catch(e) {document.getElementById('result').textContent='FAIL '+e.message;}})();</script>`);
    const result = spawnSync(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(join(dir, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /<pre id="result">PASS<\/pre>/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
