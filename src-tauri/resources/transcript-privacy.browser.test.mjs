import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

test("transcript privacy follows window hover while idle blur remains active", { skip: !chrome }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-transcript-privacy-"));
  try {
    const privacy = readFileSync(new URL("./privacy.js", import.meta.url), "utf8")
      .replace('  if (window.location.origin !== "https://web.whatsapp.com") return;', "")
      .replace(`R + ":hover:not([data-wr-idle='on']){--wr-transcript`, `R + ".test-hover:not([data-wr-idle='on']){--wr-transcript`);
    const transcript = readFileSync(new URL("./transcript-search.js", import.meta.url), "utf8")
      .replace('  if (root.location.origin !== "https://web.whatsapp.com" || root.__whatrustCloseTranscriptSearch) return;', "")
      .replaceAll(":not(:hover)", "");
    const html = `<!doctype html><div id="side"><input type="search" aria-label="Search"><div id="pane-side"></div></div><main id="main"></main><pre id="result">PENDING</pre>
<script>
localStorage.setItem('whatrust.privacy.v2', JSON.stringify({on:true,unblurHover:true,idle:{on:true,amt:20},g:{names:{on:true,amt:9}}}));
window.__WR_LANG='en'; window.WPP={chat:{get:()=>({name:'Alice'})}};
window.__TAURI__={core:{invoke:async cmd=>cmd==='search_transcripts'?{hits:[{id:'id',chat:'1@c.us',at_ms:0,media:'voice',before:'Hello ',matched:'world',after:''},{id:'bad-time',chat:'1@c.us',at_ms:9000000000000000,media:'voice',before:'',matched:'world',after:''}],has_more:false}:null}};
</script><script>${privacy}</script><script>${transcript}</script><script>
window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyF',ctrlKey:true,altKey:true,bubbles:true}));
setTimeout(()=>{try{
 const host=[...document.body.children].find(x=>x.shadowRoot?.querySelector('dialog'));
 const shadow=host.shadowRoot, input=shadow.querySelector('input'); input.value='world'; input.dispatchEvent(new Event('input'));
 setTimeout(()=>{try{
  const preview=shadow.querySelector('.preview'), name=shadow.querySelector('.chat'), panel=shadow.querySelector('.panel');
  const check=(ok,msg)=>{if(!ok)throw Error(msg)};
  check(shadow.querySelectorAll('.hit').length===2,'an invalid timestamp broke search results');
  check(getComputedStyle(preview).filter==='blur(8px)' && getComputedStyle(name).filter==='blur(9px)' && getComputedStyle(input).filter==='blur(6px)','initial blur');
  document.documentElement.classList.add('test-hover');
  check(getComputedStyle(preview).filter==='none' && getComputedStyle(name).filter==='none' && getComputedStyle(input).filter==='none','hover did not reveal transcript');
  document.documentElement.setAttribute('data-wr-idle','on');
  check(getComputedStyle(preview).filter==='blur(8px)' && getComputedStyle(panel).filter==='blur(20px)','idle blur was bypassed');
  document.getElementById('result').textContent='PASS';
 }catch(e){document.getElementById('result').textContent='FAIL '+e.message}},300);
}catch(e){document.getElementById('result').textContent='FAIL '+e.message}},100);
</script>`;
    const fixture = join(dir, "fixture.html");
    writeFileSync(fixture, html);
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=1000", "--dump-dom", pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
