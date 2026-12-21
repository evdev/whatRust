import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

test("transcript results cannot cross account or connection changes", { skip: !chrome }, () => {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-search-context-"));
  try {
    const script = readFileSync(new URL("./transcript-search.js", import.meta.url), "utf8")
      .replace('  if (root.location.origin !== "https://web.whatsapp.com" || root.__whatrustCloseTranscriptSearch) return;', "");
    const html = `<!doctype html><div id="side"><input type="search" aria-label="Search"><div id="pane-side"></div></div><main id="main"></main><pre id="result">PENDING</pre>
<script>
window.__WR_LANG='en'; let account='a', finish, calls=0, jumps=0;
window.__wrMediaAccountIdentity=()=>account; window.WPP={chat:{get:()=>({name:'Alice'})}};
window.__whatrustJumpToMessage=()=>jumps++;
const results={hits:[{id:'false_1@c.us_ID',chat:'1@c.us',at_ms:0,media:'voice',before:'',matched:'word',after:''}],has_more:false};
window.__TAURI__={core:{invoke:()=>++calls===1?new Promise(resolve=>finish=resolve):Promise.resolve(results)}};
</script><script>${script}</script><script>
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const open=()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyF',ctrlKey:true,altKey:true,bubbles:true}));
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
(async()=>{try{
 open(); const host=[...document.body.children].find(x=>x.shadowRoot?.querySelector('dialog'));
 const shadow=host.shadowRoot, dialog=shadow.querySelector('dialog'), input=shadow.querySelector('input');
 input.value='word'; input.dispatchEvent(new Event('input')); await wait(220);
 check(typeof finish==='function','search did not start'); account='b'; finish(results); await wait(30);
 check(!dialog.open && !shadow.querySelector('.hit'),'old account result remained visible');
 open(); input.value='word'; input.dispatchEvent(new Event('input')); await wait(220);
 const hit=shadow.querySelector('.hit'); check(!!hit,'new account result missing');
 window.WPP={chat:{get:()=>({name:'Bob'})}}; hit.click();
 check(!dialog.open && jumps===0,'old connection result navigated');
 document.getElementById('result').textContent='PASS';
}catch(e){document.getElementById('result').textContent='FAIL '+e.message}})();
</script>`;
    const file = join(dir, "fixture.html");
    writeFileSync(file, html);
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=1500", "--dump-dom", pathToFileURL(file).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "PASS");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
