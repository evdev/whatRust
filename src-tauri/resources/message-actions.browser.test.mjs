import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

test("message action menus retain the original live text", { skip: !chrome }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-message-actions-"));
  try {
    const source = readFileSync(new URL("./message-actions.js", import.meta.url), "utf8")
      .replace('  if (location.origin !== "https://web.whatsapp.com") return;', "");
    const html = `<!doctype html><div id="main"><div data-id="message-1"><span id="text">old@example.com</span></div></div><pre id="result">PENDING</pre>
<script>window.__WR_MESSAGE_ACTIONS=true;window.__WR_LANG='en';window.opened=[];window.open=url=>opened.push(url);</script>
<script>${source}</script><script>
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const text=document.getElementById('text');
async function menuFor(value, button) {
  document.querySelector('[role=menu]')?.remove();
  text.textContent=value;
  if(button===2){const r=document.createRange();r.selectNodeContents(text);const s=getSelection();s.removeAllRanges();s.addRange(r);}
  text.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button,clientX:50,clientY:50}));
  const menu=document.createElement('div');menu.setAttribute('role','menu');menu.style.cssText='position:fixed;left:50px;top:50px;width:200px;height:60px';
  menu.textContent=button===2?'Reply Copy Forward':'Copy phone number';document.body.append(menu);
  await wait(550);
  const action=document.querySelector('#__whatrust_message_actions button');check(action,'action missing for '+value);return action;
}
(async()=>{
  let action=await menuFor('old@example.com',2);action.click();
  check(opened.length===1 && opened[0]==='mailto:old@example.com','unchanged email did not open');
  action=await menuFor('old@example.com',2);text.textContent='new@example.com';action.click();
  check(opened.length===1,'edited email opened old value');
  action=await menuFor('+1 (303) 555-0123',0);text.textContent='+1 (303) 555-0199';action.click();
  check(opened.length===1,'edited phone opened old value');
  action=await menuFor('+1 (303) 555-0123',0);action.click();
  check(opened.length===2 && opened[1]==='tel:+13035550123','unchanged phone did not open');
  document.getElementById('result').textContent='PASS';
})().catch(e=>document.getElementById('result').textContent='FAIL '+e.message);
</script>`;
    const fixture = join(dir, "fixture.html");
    writeFileSync(fixture, html);
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(dir, "profile")}`, "--window-size=900,600", "--virtual-time-budget=5000", "--dump-dom", pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "browser fixture did not finish");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
