import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const browser = [process.env.CHROME_BIN, "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(path => path && existsSync(path));
if (!browser) {
  console.log("Browser unavailable; translation theme test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-theme-test-"));
  try {
    const source = readFileSync(new URL("./auto-translate.js", import.meta.url), "utf8").replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;', "");
    const html = `<!doctype html><style>
      body { --panel-background:#fff; --primary:#111b21; --secondary:#54656f; }
      body.dark { --panel-background:#202c33; --primary:#e9edef; --secondary:#aebac1; }
    </style><pre id="result">PENDING</pre><div role="dialog"><h2>Contact info</h2><section><h2>About</h2><p>Available</p></section><section><button>Media, links and docs</button></section></div>
    <script>window.__WHATRUST_TEST=true;window.__WR_LANG='en';window.WPP={chat:{getActiveChat:()=>({id:'123@c.us'})}};window.__TAURI__={core:{invoke:()=>Promise.resolve({enabled:false})}};</script>
    <script>${source}</script><script>
      window.__whatrustAutoTranslateTest.mountInfo();
      setTimeout(()=>{try{
        const panel=document.querySelector('[role=dialog]'), control=panel.querySelector('[data-wr-auto-translate]');
        if(!control || control.previousElementSibling.textContent!=='AboutAvailable' || !control.nextElementSibling.textContent.includes('Media')) throw Error('contact placement');
        if(getComputedStyle(control).backgroundColor!=='rgb(255, 255, 255)' || getComputedStyle(control).color!=='rgb(17, 27, 33)') throw Error('light theme');
        document.body.classList.add('dark');
        if(getComputedStyle(control).backgroundColor!=='rgb(32, 44, 51)' || getComputedStyle(control).color!=='rgb(233, 237, 239)') throw Error('dark theme');
        document.getElementById('result').textContent='PASS';
      }catch(e){document.getElementById('result').textContent='FAIL: '+e.message;}},100);
    </script>`;
    const fixture = join(temp, "fixture.html");
    writeFileSync(fixture, html);
    const result = spawnSync(browser, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--virtual-time-budget=1000", "--dump-dom", pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "browser fixture did not finish");
    console.log("Contact translation placement and light/dark themes passed");
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
