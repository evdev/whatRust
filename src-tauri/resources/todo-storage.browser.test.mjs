import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

test("the to-do page shows a persistent storage error and recovers", { skip: !chrome }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-todo-storage-"));
  try {
    const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
      .replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;', "")
      .replace("  root.__whatrustTodoAlarm = function (payload) {", "  root.testOpenTodo = () => showPage('todo', ''); root.testRefreshTodo = refresh;\n  root.__whatrustTodoAlarm = function (payload) {");
    writeFileSync(join(dir, "todo.js"), source);
    writeFileSync(join(dir, "fixture.html"), `<!doctype html><div id="app"><div class="rail"><button id="__whatrust_accounts">Accounts</button></div><div id="side"></div><main id="main"></main></div><pre id="result">PENDING</pre>
<script>window.__WR_LANG='en'; let corrupt=true; window.WPP={isReady:true,on(){},chat:{getActiveChat:()=>null}};
window.__TAURI__={core:{invoke:async cmd=>{if(cmd==='todo_list' && corrupt) throw Error('todo_storage_corrupt'); return {items:[],stars:[],alarms:[]};}}};</script>
<script src="todo.js"></script><script>
setTimeout(async()=>{try {
  window.testOpenTodo();
  const panel=document.getElementById('__whatrust_todo').shadowRoot;
  if(!panel.textContent.includes('Could not read saved to-do data.')) throw Error('storage error not shown in the page');
  if(panel.textContent.includes('Nothing to do.')) throw Error('corrupt data shown as an empty list');
  corrupt=false; await window.testRefreshTodo();
  if(!panel.textContent.includes('Nothing to do.')) throw Error('page did not recover after storage repair');
  document.getElementById('result').textContent='PASS';
} catch(e) {document.getElementById('result').textContent='FAIL '+e.message;}}, 500);</script>`);
    const result = spawnSync(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(join(dir, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /<pre id="result">PASS<\/pre>/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
