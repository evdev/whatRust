import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "C:/Program Files/Google/Chrome/Application/chrome.exe", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

test("opening an attention message keeps the panel and its scroll position", { skip: !chrome }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-attention-navigation-"));
  try {
    const todo = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
      .replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;', "")
      .replace("  root.__whatrustTodoAlarm = function (payload) {", "  root.testOpenAttention = () => showPage('attention', '');\n  root.__whatrustTodoAlarm = function (payload) {");
    const attention = readFileSync(new URL("./attention.js", import.meta.url), "utf8")
      .replace('  if (location.origin !== "https://web.whatsapp.com" || root.__wrAttention) return;', "");
    writeFileSync(join(dir, "todo.js"), todo);
    writeFileSync(join(dir, "attention.js"), attention);
    writeFileSync(join(dir, "fixture.html"), `<!doctype html><div id="app"><div class="rail"><button id="__whatrust_accounts">Accounts</button></div><div id="side"></div><main id="main"></main></div><pre id="result">PENDING</pre>
<script>window.__WHATRUST_TEST=true;window.__WR_LANG='en';window.jumps=[];window.WPP={isReady:true,on(){},chat:{getActiveChat:()=>({id:'1@c.us'}),get:()=>null,openChatAt:(chat,id)=>{jumps.push([chat,id]);return Promise.resolve(true);}}};window.__TAURI__={core:{invoke:async()=>({items:[],stars:[],alarms:[]})}};</script>
<script src="attention.js"></script><script>window.__wrAttention=window.__whatrustAttentionApi;window.__WHATRUST_TEST=false;</script><script src="todo.js"></script><script>
setTimeout(async()=>{try {
 const items=Array.from({length:20},(_,i)=>({id:'i'+i,state:'review',kind:'reply',title:'Item '+i,state_version:1,message:{chat_id:'2@c.us',msg_id:'false_2@c.us_AAA'+i,msg_token:'AAA'+i,snippet:'Message '+i}}));
 window.__whatrustAttentionApi.setSnapshot({enabled:true,awake:true,key_configured:true,items});
 window.testOpenAttention();
 const host=document.getElementById('__whatrust_todo'), panel=host.shadowRoot, body=panel.querySelector('.attention .body');
 const buttons=[...panel.querySelectorAll('button')].filter(b=>b.textContent==='Open message'); const button=buttons[10]; if(!button) throw Error('open button missing');
 button.scrollIntoView({block:'center'}); await new Promise(resolve=>setTimeout(resolve,200));
 const before=body.scrollTop; if(before===0) throw Error('fixture did not scroll');
 button.click(); await new Promise(resolve=>setTimeout(resolve,100));
 if(host.style.display==='none') throw Error('panel closed');
 if(body.scrollTop!==before) throw Error('scroll changed '+before+' to '+body.scrollTop);
 if(jumps.length!==1 || jumps[0][0]!=='2@c.us') throw Error('message not opened');
 document.getElementById('result').textContent='PASS';
 } catch(e) {document.getElementById('result').textContent='FAIL '+e.message;}}, 500);</script>`);
    const result = spawnSync(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(join(dir, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
