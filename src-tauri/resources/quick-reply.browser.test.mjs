// Exercise the shortcut in a real browser, including SVG rendering and clicks.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const browser = [process.env.CHROME_BIN, process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"), "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(path => path && existsSync(path));
if (!browser) {
  console.log("Browser unavailable; quick reply browser test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-reply-test-"));
  try {
    const source = readFileSync(new URL("./quick-reply.js", import.meta.url), "utf8")
      .replace('  if (location.origin !== "https://web.whatsapp.com") return;', "");
    const html = `<!doctype html><style>
      #main{position:relative;margin:50px} [role=row]{width:180px;height:40px}
      [data-id]{width:100px;height:40px} .reaction{position:absolute;left:110px;top:0;width:32px;height:32px}
      body { --panel-background:#fff; --icon:#54656f; }
      body.dark { --panel-background:#202c33; --icon:#aebac1; }
      path { fill: white !important; }
    </style><pre id="result">PENDING</pre><div id="main"><div><div role="row"><div data-id="false_test">message</div></div><button class="reaction" aria-label="React"></button></div></div>
    <script>${source}</script><script>
      const msg=document.querySelector('[data-id]'); let replies=0;
      msg.addEventListener('dblclick',()=>replies++);
      msg.dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));
      setTimeout(()=>{ try {
        const button=document.getElementById('__whatrust_quick_reply');
        if (!button || getComputedStyle(button).display === 'none') throw Error('button missing');
        const svg=button.querySelector('svg'), path=button.querySelector('path');
        if (!svg || svg.getBoundingClientRect().width < 19 || svg.getBoundingClientRect().height < 19) throw Error('icon has incorrect size');
        if (getComputedStyle(path).fill !== 'rgb(84, 101, 111)' || getComputedStyle(button).backgroundColor !== 'rgb(255, 255, 255)') throw Error('icon contrast incorrect');
        document.body.classList.add('dark');
        setTimeout(()=>{ try {
          if (getComputedStyle(path).fill !== 'rgb(174, 186, 193)' || getComputedStyle(button).backgroundColor !== 'rgb(32, 44, 51)') throw Error('dark theme did not update');
          button.click(); if (replies !== 1) throw Error('reply gesture not dispatched');
          document.getElementById('result').textContent='PASS';
        } catch (error) { document.getElementById('result').textContent='FAIL: '+error.message; } }, 50);
      } catch (error) { document.getElementById('result').textContent='FAIL: '+error.message; } }, 200);
    </script>`;
    const fixture = join(temp, "fixture.html");
    writeFileSync(fixture, html);
    const result = spawnSync(browser, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--virtual-time-budget=1500", "--dump-dom", pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "browser fixture did not finish");
    console.log("Browser quick reply icon and click passed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
