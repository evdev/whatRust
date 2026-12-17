import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));
if (!chrome) {
  console.log("Chrome unavailable; page performance test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-page-performance-"));
  try {
    const transcript = readFileSync(new URL("./transcript-search.js", import.meta.url), "utf8")
      .replace('  if (root.location.origin !== "https://web.whatsapp.com" || root.__whatrustCloseTranscriptSearch) return;', "");
    const bridge = readFileSync(new URL("./bridge.js", import.meta.url), "utf8");
    const begin = bridge.indexOf('  // WhatsApp pins a "Get WhatsApp for Mac" promo');
    const end = bridge.indexOf("  // Native OS toast", begin);
    assert.ok(begin >= 0 && end > begin, "banner watcher is present");
    const banner = bridge.slice(begin, end);
    writeFileSync(join(temp, "transcript.js"), transcript);
    const scrollStyle = bridge.slice(bridge.indexOf("  function containInfoScroll()"), bridge.indexOf("  // A rejected command"));
    writeFileSync(join(temp, "banner.js"), "var IS_MAC = true;\n" + scrollStyle + banner);
    writeFileSync(join(temp, "fixture.html"), `<!doctype html>
      <div id="side"><div id="search-row"><input aria-label="Search" type="search"></div><div id="pane-side"></div></div>
      <main id="main"></main><section data-testid="chat-info-drawer">
        <header><h2>Group info</h2></header><div id="drawer-scroll" style="overflow-y:auto;height:120px">
          <section data-testid="group-info-drawer-body"><div id="pane-side"></div></section>
        </div>
      </section><pre id="result">PENDING</pre>
      <script>
      window.__WR_LANG='en'; let scans=0;
      const original=Element.prototype.querySelectorAll;
      Element.prototype.querySelectorAll=function(selector) {
        if ((this.id==='side'||this.id==='pane-side') && (selector==='span, a, div'||selector==='input, [contenteditable="true"]')) scans++;
        return original.call(this,selector);
      };
      </script><script src="transcript.js"></script><script src="banner.js"></script><script>
      const errors=[];const check=(ok,message)=>{if(!ok)errors.push(message)};
      setTimeout(()=>{
        check(!!document.querySelector('#__whatrust_transcript_search'),'initial search launcher missing');
        scans=0;
        const scroller=document.querySelector('#drawer-scroll');
        const participants=scroller.querySelector('#pane-side');
        check(getComputedStyle(scroller).overscrollBehaviorY==='contain','drawer does not contain overscroll');
        check(getComputedStyle(scroller).contain==='layout paint' && getComputedStyle(scroller).willChange==='transform','macOS group scroller is not isolated');
        check(getComputedStyle(scroller.previousElementSibling).contain==='none' && getComputedStyle(participants).willChange==='auto','drawer header or member list was promoted');
        check(getComputedStyle(participants).overscrollBehaviorY==='auto','nested list cannot chain to drawer');
        for(let n=0;n<100;n++){const member=document.createElement('div');member.textContent='Member '+n;participants.append(member)}
        for(let n=0;n<6;n++) setTimeout(()=>{
          scroller.scrollTop=n%2?0:scroller.scrollHeight;
          participants.firstElementChild.remove();
          participants.append(Object.assign(document.createElement('div'),{textContent:'Newly mounted row'}));
        },n*240);
        setTimeout(()=>{
          check(scans===0,'group info mutations triggered sidebar scans: '+scans);
          const side=document.querySelector('#side');
          const oldInput=side.querySelector('input'); const replacement=oldInput.cloneNode(); oldInput.replaceWith(replacement);
          const promo=document.createElement('div');promo.textContent='Get WhatsApp for Mac';side.append(promo);
          setTimeout(()=>{
            check(!!side.querySelector('#__whatrust_transcript_search'),'launcher did not survive search field replacement');
            check(getComputedStyle(promo).display==='none','new sidebar promotion was not hidden');
            const next=side.cloneNode(false);next.innerHTML='<div><input aria-label="Search" type="search"></div><div id="pane-side"></div>';
            side.replaceWith(next);
            setTimeout(()=>{
              check(!!next.querySelector('#__whatrust_transcript_search'),'launcher did not move to a replaced sidebar');
              document.querySelector('#result').textContent=errors.length?'FAIL '+errors.join('; '):'PASS';
            },350);
          },350);
        },1500);
      },350);
      </script>`);
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--virtual-time-budget=3200", "--dump-dom", pathToFileURL(join(temp, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "page fixture did not finish");
    console.log("Sidebar observers ignore group info updates and recover after navigation");
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
