// Exercise actual CSS clipping, scrolling, and hit testing when Chrome is available.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(path => path && existsSync(path));
if (!chrome) {
  console.log("Chrome unavailable; browser menu layout test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-menu-test-"));
  try {
    // The fixture runs from a local file; production keeps its WhatsApp-only guard.
    const source = readFileSync(new URL("./context-menu-bounds.js", import.meta.url), "utf8")
      .replace('  if (!window.location || window.location.origin !== "https://web.whatsapp.com") return;', "");
    const html = `<!doctype html><style>
      html,body{margin:0} .popup{position:fixed;overflow:hidden;z-index:20}
      ul{margin:0;padding:0;list-style:none;background:green} li{height:30px}
      </style><pre id="result">PENDING</pre><script>${source}</script><script>
      const errors = [];
      const check = (condition, message) => { if (!condition) errors.push(message); };
      const wait = () => new Promise(resolve => setTimeout(resolve, 220));
      const rightClick = (x,y) => document.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:x,clientY:y,button:2}));
      const closeMenu = () => document.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key:'Escape'}));
      const within = (rect) => rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
      (async () => {
        const popup = document.createElement('div'); popup.className='popup';
        Object.assign(popup.style,{left:(innerWidth-30)+'px',top:(innerHeight-30)+'px',width:'200px',height:'180px'});
        document.body.append(popup);
        rightClick(innerWidth-10,innerHeight-10);
        const menu = document.createElement('ul'); Object.assign(menu.style,{width:'200px',height:'180px'});
        menu.innerHTML='<li>First</li><li>Second</li>'; popup.append(menu);
        await wait();
        const r=menu.getBoundingClientRect();
        check(within(r),'clipped popup is outside viewport');
        check(menu.contains(document.elementFromPoint(r.left+10,r.top+10)),'clipped popup row cannot be clicked');
        check(popup.style.transform !== '', 'clipping wrapper did not move');
        closeMenu();
        check(popup.style.transform === '', 'wrapper transform not restored');
        popup.remove();

        rightClick(innerWidth-10,innerHeight-10);
        const large=document.createElement('ul');
        Object.assign(large.style,{position:'fixed',left:(innerWidth-20)+'px',top:(innerHeight-20)+'px',width:'1100px'});
        for(let i=0;i<30;i++){const row=document.createElement('li');row.textContent='Row '+i;large.append(row);}
        document.body.append(large);
        await wait();
        check(within(large.getBoundingClientRect()),'oversized menu is outside viewport');
        check(large.scrollHeight > large.clientHeight,'oversized menu does not scroll');
        large.scrollTop=large.scrollHeight;
        check(large.scrollTop > 0,'last rows are not reachable by scrolling');
        closeMenu(); large.remove();

        rightClick(50,50);
        const changed=document.createElement('ul');
        Object.assign(changed.style,{position:'fixed',left:'40px',top:'40px',width:'120px',height:'60px'});
        changed.innerHTML='<li>First</li><li>Second</li>'; document.body.append(changed);
        await wait();
        changed.style.transform='translate(600px, 0px)';
        await wait();
        check(within(changed.getBoundingClientRect()),'late WhatsApp positioning was not corrected');
        closeMenu();
        check(changed.style.transform === 'translate(600px, 0px)','late WhatsApp transform was not restored');
        changed.remove();
        document.getElementById('result').textContent=errors.length ? 'FAIL: '+errors.join('; ') : 'PASS';
      })().catch(error => document.getElementById('result').textContent='FAIL: '+error.message);
      </script>`;
    const fixture = join(temp, "fixture.html");
    writeFileSync(fixture, html);
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--window-size=500,387", "--virtual-time-budget=2500", "--dump-dom", pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "browser fixture did not finish");
    console.log("Chrome context menu clipping and scrolling passed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
