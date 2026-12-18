import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

test("bookmark creation, management, navigation and account changes", { skip: !chrome }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-bookmarks-"));
  try {
    const source = readFileSync(new URL("./bookmarks.js", import.meta.url), "utf8")
      .replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com" || /^\\/call\\/popout\\/?$/.test(root.location.pathname)) return;', "");
    const html = `<!doctype html><div id="main"><div id="row" data-id="ABCDEFGHIJKLMNOP1234"><div>Message</div></div></div><div id="menu"></div><pre id="result">PENDING</pre>
<script>
window.__WR_LANG = 'en';
let who = '123@c.us', chat = '456@c.us', store = {}, jumpCalls = [], missing = false, models = [], holdList = false, releaseList, holdWrite = false, releaseWrite, failList = false;
let lastScrolled = null;
Element.prototype.scrollIntoView = function () { lastScrolled = this; };
window.__wrMediaAccountIdentity = () => who;
window.WPP = {isReady:true,chat:{getActiveChat:()=>({id:{_serialized:chat},msgs:{models}}),openChatAt:async (c,id)=>{ jumpCalls.push(id); if (!missing && id.startsWith('true_')) { document.getElementById('main').insertAdjacentHTML('beforeend','<div data-id="ZYXWVUTSRQPONMLK1234">Old message</div>'); return true; } return false; }}};
window.__TAURI__ = {core:{invoke:async (command, args)=>{
  if(command !== 'bookmarks') throw Error('bad command');
  if(args.request.action==='list' && failList) { failList=false; throw Error('storage failed'); }
  args = args.request;
  if(args.action==='add' && holdWrite) { holdWrite=false; await new Promise(resolve=>{releaseWrite=resolve;}); }
  if(args.expected_identity!==who) throw Error('context_changed');
  let key = who+'|'+args.chat_id;
  let items = store[key] ||= [];
  if(args.action==='list' && holdList) { holdList=false; const snapshot=structuredClone(items); return new Promise(resolve=>{releaseList=()=>resolve(snapshot);}); }
  let index = items.findIndex(x=>x.msg_token===args.msg_token);
  if(args.action==='add') { if(index!==-1) throw Error('already_bookmarked'); items.push({name:args.name,msg_id:args.msg_id,msg_token:args.msg_token,chat_id:args.chat_id,created_at:Date.now()}); }
  if(args.action==='rename') items[index].name=args.name;
  if(args.action==='remove') items.splice(index,1);
  return structuredClone(items);
}}};
</script><script>${source}</script><script>
const wait = (n=350)=>new Promise(r=>setTimeout(r,n));
const check=(ok,msg)=>{ if(!ok) throw Error(msg); };
const until=async (predicate,timeout=5000)=>{ const deadline=Date.now()+timeout; while(!predicate() && Date.now()<deadline) await wait(150); return !!predicate(); };
const clickText=(root,text)=>{ const b=[...root.querySelectorAll('button')].find(x=>x.textContent===text); check(b,'missing button '+text); b.click(); };
const add=(id,tok)=>window.__wrBookmarkAdd({msg_id:id,msg_token:tok},chat);
const submit=(name)=>{let input=document.getElementById('__wr_bookmark_name'); check(input,'missing input'); input.value=name; input.closest('form').requestSubmit();};
const menu=()=>{ const host=document.getElementById('menu'); host.replaceChildren(); window.__wrBookmarkMenu(host,{id:chat},()=>{},()=>{}); return host; };
(async()=>{
  await wait();
  add('ABCDEFGHIJKLMNOP1234','ABCDEFGHIJKLMNOP1234'); submit('First'); await wait();
  check(document.querySelector('[data-wr-bookmark-card]')?.textContent.includes('First'),'card missing');
  add('ABCDEFGHIJKLMNOP1234','ABCDEFGHIJKLMNOP1234'); submit('Duplicate'); await wait();
  check(document.querySelector('[role="alert"]')?.textContent.includes('already has'),'duplicate was not rejected');
  window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  let host=menu(); await wait(); check(host.textContent.includes('First'),'menu missing entry');
  check(document.activeElement?.textContent==='← Back','bookmark menu did not receive keyboard focus');
  clickText(host,'Rename'); submit('Renamed'); await wait();
  check(document.querySelector('[data-wr-bookmark-card]')?.textContent.includes('Renamed'),'rename did not update card');
  check(document.activeElement?.getAttribute('data-wr-bookmark-rename')==='ABCDEFGHIJKLMNOP1234','focus was not restored after renaming');
  clickText(document.querySelector('[data-wr-bookmark-card]'),'Remove'); await wait();
  check(!document.querySelector('[data-wr-bookmark-card]'),'card not removed');
  host=menu(); await wait(); check(host.textContent.includes('No bookmarks'),'empty state missing');
  add('ZYXWVUTSRQPONMLK1234','ZYXWVUTSRQPONMLK1234'); submit('Old'); await wait();
  host=menu(); await wait(); clickText(host,'Old'); await wait(450);
  check(jumpCalls.length===2,'did not try incoming and outgoing IDs');
  check(document.querySelector('[data-id="ZYXWVUTSRQPONMLK1234"] [data-wr-bookmark-card]'),'older card missing');
  clickText(document.querySelector('[data-id="ZYXWVUTSRQPONMLK1234"] [data-wr-bookmark-card]'),'Rename'); submit('Old renamed'); await wait();
  host=menu(); await wait(); check(host.textContent.includes('Old renamed'),'card rename did not update menu');
  clickText(host,'Remove'); await wait(); check(!document.querySelector('[data-wr-bookmark-card]'),'menu remove did not update card');
  add('MISSINGMESSAGE1234','MISSINGMESSAGE1234'); submit('Missing'); await wait();
  missing=true; host=menu(); await wait(); clickText(host,'Missing'); await wait();
  host=menu(); await wait(); check(host.textContent.includes('Message unavailable') && host.textContent.includes('Missing'),'unavailable bookmark was not retained');
  add('ABCDEFGHIJKLMNOP1234','ABCDEFGHIJKLMNOP1234'); submit('Deleted'); await wait();
  models=[{id:{id:'ABCDEFGHIJKLMNOP1234'},type:'revoked'}]; host=menu(); await wait();
  check(host.textContent.includes('Message unavailable') && host.textContent.includes('Deleted'),'deleted message was not marked unavailable');
  const oldCard=document.querySelector('[data-wr-bookmark-card]');
  chat='other@g.us'; clickText(oldCard,'Rename');
  check(!document.getElementById('__wr_bookmark_name'),'a stale card opened in a different chat');
  chat='456@c.us'; await wait(1300); host=menu(); await wait();
  const staleRemove=[...host.querySelectorAll('button')].find(b=>b.textContent==='Deleted').parentElement.querySelectorAll('button')[2];
  who='999@c.us'; staleRemove.click(); await wait(1300);
  check(store['123@c.us|456@c.us'].some(item=>item.name==='Deleted'),"a stale menu removed another account's bookmark");
  check(!document.querySelector('[data-wr-bookmark-card]'),'card leaked across accounts');
  host=menu(); await wait(); check(host.textContent.includes('No bookmarks'),'bookmark leaked across accounts');
  who='123@c.us'; chat='789@g.us'; models=[]; missing=false;
  document.getElementById('main').innerHTML='<div data-id="GROUPMESSAGE123456"><div>Group message</div></div>';
  await wait(1300); add('false_789@g.us_GROUPMESSAGE123456_555@c.us','GROUPMESSAGE123456'); submit('Group'); await wait();
  check(document.querySelector('[data-wr-bookmark-card]')?.textContent.includes('Group'),'group message bookmark missing');
  host=menu(); await wait(); check(host.textContent.includes('Group') && !host.textContent.includes('Missing'),'bookmarks leaked across chats');
  holdList=true; host=menu(); await wait();
  add('RACEMESSAGE1234567','RACEMESSAGE1234567'); submit('Race'); await wait();
  releaseList(); await wait();
  check(host.textContent.includes('Race') && host.textContent.includes('Group'),'an old list response overwrote a saved bookmark');
  document.getElementById('main').innerHTML='<div id="outer" data-id="GROUPMESSAGE123456"><div id="inner" data-id="RACEMESSAGE1234567">Nested message</div></div>';
  check(await until(()=>document.querySelector('#outer > [data-wr-bookmark-card]') && document.querySelector('#inner > [data-wr-bookmark-card]')),'grouped messages need separate cards; outer=' + !!document.querySelector('#outer > [data-wr-bookmark-card]') + ', inner=' + !!document.querySelector('#inner > [data-wr-bookmark-card]') + ', saved=' + store['123@c.us|789@g.us'].map(item=>item.name).join(','));
  document.getElementById('main').innerHTML='<div id="wrong-chat" data-id="false_987@g.us_EXACTMESSAGE12345">Wrong chat</div><div id="wrong-direction" data-id="true_789@g.us_EXACTMESSAGE12345">Wrong direction</div><div id="wrong-sender" data-id="false_789@g.us_EXACTMESSAGE12345_111@c.us">Wrong sender</div><div id="correct-message" data-id="false_789@g.us_EXACTMESSAGE12345_222@c.us">Correct message</div>';
  add('false_789@g.us_EXACTMESSAGE12345_222@c.us','EXACTMESSAGE12345'); submit('Exact'); await wait();
  check(document.querySelector('#correct-message > [data-wr-bookmark-card]') && !document.querySelector('#wrong-chat > [data-wr-bookmark-card]') && !document.querySelector('#wrong-direction > [data-wr-bookmark-card]') && !document.querySelector('#wrong-sender > [data-wr-bookmark-card]'),'bookmark appeared on a different message with the same token');
  host=menu(); await wait(); clickText(host,'Exact'); await wait();
  check(document.querySelector('#correct-message').contains(lastScrolled),'jump did not select the exact message');
  document.getElementById('main').innerHTML='<div id="outgoing" data-id="true_789@g.us_OUTGOINGMESSAGE123_out">Outgoing</div>';
  add('true_789@g.us_OUTGOINGMESSAGE123_out','OUTGOINGMESSAGE123_out'); submit('Outgoing'); await wait();
  check(document.querySelector('#outgoing > [data-wr-bookmark-card]')?.textContent.includes('Outgoing'),'outgoing message alias was not matched');
  check(store['123@c.us|789@g.us'].some(item=>item.msg_token==='OUTGOINGMESSAGE123'),'outgoing alias was not normalized');
  window.__WR_LANG='pt'; window.__wrRelang(); await wait();
  check(document.querySelector('#outgoing > [data-wr-bookmark-card]')?.textContent.includes('Renomear'),'card did not update its language');
  host=menu(); await wait(); check(host.textContent.includes('Marcadores') && host.textContent.includes('Renomear'),'menu did not update its language');
  window.__WR_LANG='en'; window.__wrRelang(); await wait();
  add('LONGMESSAGE123456','LONGMESSAGE123456'); submit('W'.repeat(95)); await wait();
  host=menu(); host.style.width='100px'; await wait();
  check(host.firstElementChild.scrollWidth <= host.firstElementChild.clientWidth,'bookmark menu overflows a narrow width');
  failList=true; host=menu(); await wait();
  check(host.textContent.includes('Could not load bookmarks.') && host.textContent.includes('Back'),'load failure has no recovery controls');
  clickText(host,'Try again'); await wait(); check(host.textContent.includes('Group'),'retry did not restore the bookmark list');
  const main = document.getElementById('main');
  main.style.cssText='height:120px;overflow-y:auto';
  main.innerHTML='<div data-id="SCROLLMESSAGE12345">First message</div><div style="height:300px"></div><div id="anchor">Visible anchor</div><div style="height:300px"></div>';
  main.scrollTop=250; await wait();
  const before= document.getElementById('anchor').getBoundingClientRect().top;
  add('SCROLLMESSAGE12345','SCROLLMESSAGE12345'); submit('Above'); await wait();
  const after= document.getElementById('anchor').getBoundingClientRect().top;
  check(Math.abs(before-after)<2,"adding a card moved the reader's viewport: "+before+" -> "+after+" scroll="+main.scrollTop);
  host=menu(); await wait();
  const above=[...host.querySelectorAll('button')].find(b=>b.textContent==='Above').parentElement;
  clickText(above,'Remove'); await wait();
  check(Math.abs(before-document.getElementById('anchor').getBoundingClientRect().top)<2,"removing a card moved the reader's viewport");
  holdWrite=true; add('DELAYEDMESSAGE1234','DELAYEDMESSAGE1234'); submit('Delayed'); await wait();
  who='999@c.us'; releaseWrite(); await wait(1300);
  check(!(store['999@c.us|789@g.us']||[]).some(item=>item.name==='Delayed'),'a delayed save crossed accounts');
  document.getElementById('result').textContent='PASS';
})().catch(e=>{document.getElementById('result').textContent='FAIL '+e.message;});
</script>`;
    const fixture = join(dir, "fixture.html"); writeFileSync(fixture, html);
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=30000", "--dump-dom", pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
