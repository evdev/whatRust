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
  if(args.action==='add') { if(index!==-1) throw Error('already_bookmarked'); items.push({name:args.name,msg_id:args.msg_id,msg_token:args.msg_token,chat_id:args.chat_id,created_at:Date.now(),sent_at:args.sent_at}); }
  if(args.action==='rename') items[index].name=args.name;
  if(args.action==='remove') items.splice(index,1);
  return structuredClone(items);
}}};
</script><script>${source}</script><script>
const wait = (n=350)=>new Promise(r=>setTimeout(r,n));
const check=(ok,msg)=>{ if(!ok) throw Error(msg); };
const until=async (predicate,timeout=5000)=>{ const deadline=Date.now()+timeout; while(!predicate() && Date.now()<deadline) await wait(150); return !!predicate(); };
const clickText=(root,text)=>{ const b=[...root.querySelectorAll('button')].find(x=>x.textContent===text); check(b,'missing button '+text); b.click(); };
const add=(id,tok,sent)=>window.__wrBookmarkAdd({msg_id:id,msg_token:tok,msg_epoch:sent},chat);
const submit=(name)=>{let input=document.getElementById('__wr_bookmark_name'); check(input,'missing input'); input.value=name; input.closest('form').requestSubmit();};
const menu=()=>{ const host=document.getElementById('menu'); host.replaceChildren(); window.__wrBookmarkMenu(host,{id:chat},()=>{},()=>{}); return host; };
(async()=>{
  await wait();
  const sentTime=new Date(2020,0,15,12).getTime();
  add('ABCDEFGHIJKLMNOP1234','ABCDEFGHIJKLMNOP1234',sentTime); submit('First'); await wait();
  check(document.querySelector('[data-wr-bookmark-card]')?.textContent.includes('First'),'card missing');
  // Leaving a chat remounts each message as nested wrappers that share its id,
  // plus a hidden copy. The mark has to come back on the visible inner row.
  document.getElementById('main').innerHTML = '<div id="shell" data-id="ABCDEFGHIJKLMNOP1234"><div id="bubble" data-id="ABCDEFGHIJKLMNOP1234"><div>Message</div></div></div><div id="ghost" data-id="ABCDEFGHIJKLMNOP1234" style="display:none">Hidden</div>';
  check(await until(() => document.querySelector('#bubble > [data-wr-bookmark-card]') && !document.querySelector('#shell > [data-wr-bookmark-card]') && !document.querySelector('#ghost > [data-wr-bookmark-card]')), 'bookmark mark did not return on the visible message after the chat was rebuilt');
  document.getElementById('bubble').setAttribute('data-id', 'ZZZZZZZZZZZZZZZZ');
  check(await until(() => !document.querySelector('#bubble [data-wr-bookmark-card]')), 'a recycled message kept the previous bookmark');
  document.getElementById('bubble').setAttribute('data-id', 'ABCDEFGHIJKLMNOP1234');
  check(await until(() => document.querySelector('#bubble > [data-wr-bookmark-card]')), 'bookmark mark did not return when the message id was restored');
  document.getElementById('main').innerHTML = '<div id="row" data-id="ABCDEFGHIJKLMNOP1234"><div>Message</div></div>';
  check(await until(() => document.querySelector('#row > [data-wr-bookmark-card]')?.textContent.includes('First')), 'bookmark mark missing after returning to the message');
  add('ABCDEFGHIJKLMNOP1234','ABCDEFGHIJKLMNOP1234');
  check(document.getElementById('__whatrust_bookmark_dialog'),'bookmark dialog missing before lock');
  window.__whatrustLocked=true; window.__wrBookmarksLockChanged();
  check(!document.querySelector('[data-wr-bookmark-card]') && !document.getElementById('__whatrust_bookmark_dialog'),'locking did not clear bookmark content');
  window.__whatrustLocked=false; window.__wrBookmarksLockChanged(); await wait();
  check(document.querySelector('[data-wr-bookmark-card]')?.textContent.includes('First'),'bookmark did not reload after unlock');
  check(document.querySelector('[data-wr-bookmark-card] svg path') && getComputedStyle(document.querySelector('[data-wr-bookmark-card] span')).fontWeight >= 700,'bookmark icon or bold name missing');
  const cardButtons=[...document.querySelector('[data-wr-bookmark-card]').querySelectorAll('button')];
  check(cardButtons.length===2 && cardButtons.every(button=>button.querySelector('svg')) && cardButtons[0].parentElement.style.flexDirection==='row','card actions are not side-by-side icons');
  const showTip=async (button,text)=>{
    button.dispatchEvent(new MouseEvent('mouseenter'));
    check(await until(()=>{ const tip=document.getElementById('__whatrust_bookmark_tooltip'); return tip && tip.style.display!=='none' && tip.textContent===text && tip.getAttribute('role')==='tooltip'; }), 'missing tooltip '+text);
    button.dispatchEvent(new MouseEvent('mouseleave'));
    check(document.getElementById('__whatrust_bookmark_tooltip').style.display==='none','tooltip stayed open');
  };
  await showTip(cardButtons.find(button=>button.getAttribute('aria-label')==='Rename'),'Rename');
  await showTip(cardButtons.find(button=>button.getAttribute('aria-label')==='Remove'),'Remove');
  cardButtons[0].focus();
  check(document.getElementById('__whatrust_bookmark_tooltip')?.textContent==='Rename','tooltip missing on keyboard focus');
  cardButtons[0].blur();
  add('ABCDEFGHIJKLMNOP1234','ABCDEFGHIJKLMNOP1234'); submit('Duplicate'); await wait();
  check(document.querySelector('[role="alert"]')?.textContent.includes('already has'),'duplicate was not rejected');
  window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  let host=menu(); await wait(); check(host.textContent.includes('First'),'menu missing entry');
  check(host.textContent.includes(new Date(sentTime).toLocaleDateString()) && !host.textContent.includes(new Date().toLocaleDateString()),'menu did not show the message sent date');
  check(document.activeElement?.textContent==='← Back','bookmark menu did not receive keyboard focus');
  const menuTools=[...host.querySelectorAll('[data-wr-bookmark-tool]')];
  await showTip(menuTools.find(button=>button.getAttribute('aria-label')==='Rename'),'Rename');
  await showTip(menuTools.find(button=>button.getAttribute('aria-label')==='Remove'),'Remove');
  clickText(host,'Rename');
  let field=host.querySelector('[data-wr-bookmark-input]');
  const saveButton=()=>[...host.querySelectorAll('button')].find(button=>button.getAttribute('aria-label')==='Save');
  check(field?.value==='First' && document.activeElement===field && !document.getElementById('__whatrust_bookmark_dialog'),'rename did not highlight the name in the bookmark');
  check(field.selectionStart===0 && field.selectionEnd===field.value.length,'rename did not select the current name');
  const lum=color=>{ const nums=(color.match(/[\\d.]+/g)||[]).map(Number); return (nums[0]*299+nums[1]*587+nums[2]*114)/1000; };
  const fieldStyle=getComputedStyle(field);
  check(Math.abs(lum(fieldStyle.color)-lum(fieldStyle.backgroundColor))>100,'rename field is hard to read');
  check(saveButton()?.getAttribute('aria-disabled')==='true' && saveButton().querySelector('svg') && parseFloat(saveButton().style.opacity)<1,'unchanged name did not show a gray check');
  check(host.querySelector('[data-wr-bookmark-cancel] svg'),'rename did not show a cancel icon');
  let leaked=false;
  const leak=()=>{ leaked=true; };
  document.addEventListener('keydown', leak);
  field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  document.removeEventListener('keydown', leak);
  check(!leaked && host.querySelector('[data-wr-bookmark-input]'),'enter left the rename field or saved the unchanged name');
  saveButton().click();
  check(document.activeElement===field && field.selectionStart===0 && field.selectionEnd===field.value.length,'gray check dropped the highlighted name');
  field.value='   '; field.dispatchEvent(new Event('input',{bubbles:true}));
  check(saveButton().getAttribute('aria-disabled')==='true','blank rename could be saved');
  field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  check(host.querySelector('[data-wr-bookmark-input]'),'enter saved a blank name');
  field.value='First'; field.dispatchEvent(new Event('input',{bubbles:true}));
  check(saveButton().getAttribute('aria-disabled')==='true','same name could be saved');
  field.value='Renamed'; field.dispatchEvent(new Event('input',{bubbles:true}));
  check(!saveButton().hasAttribute('aria-disabled') && saveButton().style.opacity==='1','changed name did not enable the check');
  clickText(host,'Cancel');
  check(!host.querySelector('[data-wr-bookmark-input]') && host.textContent.includes('First'),'cancel did not restore the bookmark name');
  clickText(host,'Rename');
  field=host.querySelector('[data-wr-bookmark-input]');
  field.value='Temporary'; field.dispatchEvent(new Event('input',{bubbles:true}));
  field.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  check(!host.querySelector('[data-wr-bookmark-input]') && host.textContent.includes('First'),'escape did not cancel rename');
  clickText(host,'Rename');
  field=host.querySelector('[data-wr-bookmark-input]');
  field.value='Renamed'; field.dispatchEvent(new Event('input',{bubbles:true}));
  field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  await wait();
  check(document.querySelector('[data-wr-bookmark-card]')?.textContent.includes('Renamed'),'rename did not update card');
  check(document.activeElement?.getAttribute('data-wr-bookmark-rename')==='ABCDEFGHIJKLMNOP1234','focus was not restored after renaming');
  clickText(document.querySelector('[data-wr-bookmark-card]'),'Remove'); await wait();
  check(!document.querySelector('[data-wr-bookmark-card]'),'card not removed');
  host=menu(); await wait(); check(host.textContent.includes('No bookmarks'),'empty state missing');
  add('ZYXWVUTSRQPONMLK1234','ZYXWVUTSRQPONMLK1234'); submit('Old'); await wait();
  host=menu(); await wait(); clickText(host,'Old'); await wait(450);
  check(jumpCalls.length===2,'did not try incoming and outgoing IDs');
  check(document.querySelector('[data-id="ZYXWVUTSRQPONMLK1234"] [data-wr-bookmark-card]'),'older card missing');
  clickText(document.querySelector('[data-id="ZYXWVUTSRQPONMLK1234"] [data-wr-bookmark-card]'),'Rename');
  const editingCard=document.querySelector('[data-id="ZYXWVUTSRQPONMLK1234"] [data-wr-bookmark-card]');
  const cardField=editingCard.querySelector('[data-wr-bookmark-input]');
  check(cardField?.value==='Old' && document.activeElement===cardField && cardField.selectionEnd===cardField.value.length,'card rename did not highlight the name');
  const cardSave=[...editingCard.querySelectorAll('button')].find(button=>button.getAttribute('aria-label')==='Save');
  check(cardSave?.getAttribute('aria-disabled')==='true','card check was active before the name changed');
  cardField.value='Old renamed'; cardField.dispatchEvent(new Event('input',{bubbles:true}));
  check(!cardSave.hasAttribute('aria-disabled'),'card check stayed gray after the name changed');
  document.getElementById('main').innerHTML='<div id="row" data-id="ABCDEFGHIJKLMNOP1234"><div>Message</div></div><div id="oldrow" data-id="ZYXWVUTSRQPONMLK1234"><div>Old message</div></div>';
  check(await until(()=>document.querySelector('#oldrow [data-wr-bookmark-input]')?.value==='Old renamed'),'card rename did not survive the message being rebuilt');
  document.querySelector('#oldrow [data-wr-bookmark-save]').click(); await wait();
  host=menu(); await wait(); check(host.textContent.includes('Old renamed'),'card rename did not update menu');
  clickText(host,'Remove'); await wait(); check(!document.querySelector('[data-wr-bookmark-card]'),'menu remove did not update card');
  add('MISSINGMESSAGE1234','MISSINGMESSAGE1234'); submit('Missing'); await wait();
  missing=true; host=menu(); await wait(); clickText(host,'Missing'); await wait();
  host=menu(); await wait(); check(host.textContent.includes('Message unavailable') && host.textContent.includes('Missing'),'unavailable bookmark was not retained');
  check(!host.textContent.includes(new Date().toLocaleDateString()),'an unknown sent date used the bookmark creation date');
  models=[{id:{_serialized:'false_456@c.us_MISSINGMESSAGE1234'},t:Math.floor(sentTime/1000)}];
  host=menu(); await wait(); check(host.textContent.includes(new Date(sentTime).toLocaleDateString()),'legacy bookmark did not use the loaded message sent date');
  add('ABCDEFGHIJKLMNOP1234','ABCDEFGHIJKLMNOP1234'); submit('Deleted'); await wait();
  models=[{id:{id:'ABCDEFGHIJKLMNOP1234'},type:'revoked'}]; host=menu(); await wait();
  check(host.textContent.includes('Message unavailable') && host.textContent.includes('Deleted'),'deleted message was not marked unavailable');
  const oldCard=document.querySelector('[data-wr-bookmark-card]');
  chat='other@g.us'; clickText(oldCard,'Rename');
  check(!document.querySelector('[data-wr-bookmark-input]'),'a stale card opened in a different chat');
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
  // A pre-existing bookmark may have only a bare DOM token. On returning to
  // a group, recover the sender-bearing key from older history before jumping.
  add('HISTORYMESSAGE1234','HISTORYMESSAGE1234'); submit('History'); await wait();
  chat='other@g.us'; document.getElementById('main').innerHTML=''; await wait(1300);
  chat='789@g.us'; await wait(1300);
  const originalOpen=window.WPP.chat.openChatAt;
  let historyCalls=[];
  window.WPP.chat.getMessages=async (c,options)=>{ historyCalls.push(options); return options.id
    ? [{id:{_serialized:'false_789@g.us_HISTORYMESSAGE1234_555@c.us'},t:100}]
    : [{id:{_serialized:'false_789@g.us_NEWERMESSAGE12345_555@c.us'},t:200}]; };
  window.WPP.chat.openChatAt=async (c,id)=>{
    if(id==='false_789@g.us_HISTORYMESSAGE1234_555@c.us') {
      document.getElementById('main').insertAdjacentHTML('beforeend','<div id="recovered" data-id="HISTORYMESSAGE1234">Recovered</div>'); return true;
    }
    return false;
  };
  host=menu(); await wait(); clickText(host,'History');
  check(await until(()=>document.getElementById('recovered')?.contains(lastScrolled)),'bare group bookmark did not recover after changing chats');
  check(historyCalls.length===2 && historyCalls[1].id==='false_789@g.us_NEWERMESSAGE12345_555@c.us','history search did not paginate');
  add('BAREOUTGOING12345','BAREOUTGOING12345'); submit('Bare outgoing'); await wait();
  document.getElementById('main').innerHTML='';
  models=[{id:{_serialized:'true_789@g.us_BAREOUTGOING12345_out'},t:300}];
  window.WPP.chat.openChatAt=async (c,id)=>{
    if(id==='true_789@g.us_BAREOUTGOING12345_out') {
      document.getElementById('main').insertAdjacentHTML('beforeend','<div id="recovered-outgoing" data-id="BAREOUTGOING12345">Recovered outgoing</div>'); return true;
    }
    return false;
  };
  host=menu(); await wait(); clickText(host,'Bare outgoing');
  check(await until(()=>document.getElementById('recovered-outgoing')?.contains(lastScrolled)),'bare outgoing bookmark did not recover the outgoing ID');
  models=[];
  add('STALEHISTORY123456','STALEHISTORY123456'); submit('Stale history'); await wait();
  document.getElementById('main').innerHTML='';
  let releaseHistory, openedAfterSwitch=false;
  window.WPP.chat.getMessages=()=>new Promise(resolve=>{releaseHistory=resolve;});
  window.WPP.chat.openChatAt=async (c,id)=>{ if(id.includes('_555@c.us')) openedAfterSwitch=true; return false; };
  host=menu(); await wait(); clickText(host,'Stale history');
  check(await until(()=>!!releaseHistory),'history lookup did not start');
  chat='other@g.us'; releaseHistory([{id:{_serialized:'false_789@g.us_STALEHISTORY123456_555@c.us'},t:100}]); await wait();
  check(!openedAfterSwitch,'history lookup navigated after changing chats');
  chat='789@g.us'; await wait(1300);
  window.WPP.chat.openChatAt=originalOpen; delete window.WPP.chat.getMessages;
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
