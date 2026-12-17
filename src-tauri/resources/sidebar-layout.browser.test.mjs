// Exercise sidebar geometry in a real browser when Chrome is available.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));
if (!chrome) {
  console.log("Chrome unavailable; sidebar layout test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-sidebar-"));
  try {
    const source = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
      .replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;', "")
      .replace('  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", arm);\n  else arm();',
        `  root.sidebarTest = { stackUnder: stackUnder, styleTab: styleTab, mountNativeRail: mountNativeRail,
          setupPaint: function (nodes) { tabBadge = nodes.badge; fallbackLabel = nodes.todo; replyFallbackLabel = nodes.reply;
            attentionFallback = nodes.attention; attentionFallbackBadge = nodes.attentionBadge; items = [{ done: false }]; },
          paint: paintBadge };`);
    writeFileSync(join(temp, "todo.js"), source);
    writeFileSync(join(temp, "fixture.html"), `<!doctype html><style>
      body{margin:0}.rail{width:64px;height:480px;position:relative;display:flex;flex-direction:column}
      .native{position:absolute;left:12px;width:40px;height:40px}.muse{top:200px}.media{top:370px}
      #slot{width:64px;height:480px;display:flex;flex-direction:column;justify-content:center}
      </style><div class="rail"><div class="native muse" role="tab" aria-label="Febe"></div>
      <div id="slot"><button id="__whatrust_accounts">⇄</button></div>
      <div class="native media" role="tab" aria-label="Media"></div></div><pre id="result">PENDING</pre>
      <script src="todo.js"></script><script>
      const errors=[]; const check=(condition,message)=>{if(!condition)errors.push(message)};
      const account=document.querySelector('#__whatrust_accounts');account.setAttribute('aria-label','Switch WhatsApp account');
      const buttons=['__whatrust_todo_tab','__whatrust_todo_replies','__whatrust_attention_tab','__whatrust_todo_scheduled'].map(id=>{
        const button=document.createElement('button');button.id=id;button.setAttribute('aria-label',id);
        button.innerHTML='<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/></svg>';
        document.querySelector('#slot').append(button);sidebarTest.styleTab(button,'switcher');return button;
      });
      const controls=[account,...buttons], muse=document.querySelector('.muse'), media=document.querySelector('.media');
      const mount=()=>sidebarTest.stackUnder(buttons,account);
      const rect=node=>node.getBoundingClientRect();
      mount();
      for (const button of controls) {
        button.dispatchEvent(new MouseEvent('mouseenter'));
        const tooltip=document.querySelector('#__whatrust_rail_tooltip');
        const style=getComputedStyle(tooltip);
        check(style.display==='block' && style.backgroundColor==='rgb(0, 0, 0)' && style.color==='rgb(255, 255, 255)'
          && tooltip.textContent===button.getAttribute('aria-label'), 'hover did not show the correct black tooltip');
        button.dispatchEvent(new MouseEvent('mouseleave'));
        check(style.display==='none', 'tooltip did not close on mouse leave');
      }
      const small=controls.map(rect);
      check(small.every(r=>r.height>0 && r.height<36),'buttons did not shrink');
      check(small[0].top>=rect(muse).bottom && small[4].bottom<=rect(media).top,'small stack overlaps native controls');
      check(controls.every(button=>{const r=rect(button);return document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)?.closest('button')===button}), 'a control is not clickable');
      const centered=()=>Math.abs((rect(account).top-rect(muse).bottom)-(rect(media).top-rect(buttons[3]).bottom))<2;
      check(centered(),'the small group is not centered between Muse and Media');
      for(let i=0;i<4;i++)mount();
      check(centered(),'repeated layout shifts the group away from the center');
      media.style.top='320px';mount();
      check(rect(account).top>=rect(muse).bottom && rect(buttons[3]).bottom<=rect(media).top && centered(),
        'the shorter rail overlaps its neighbors or is not centered');
      media.style.top='520px';document.querySelector('.rail').style.height='600px';mount();
      check(controls.every(button=>Math.abs(rect(button).height-36)<0.1),'buttons did not return to normal size');
      check(centered(),'the larger group is not centered between Muse and Media');
      check(buttons.every(button=>getComputedStyle(button).backgroundColor!=='rgba(0, 0, 0, 0)'), 'shortcut tint is missing');
      check(new Set(buttons.map(button=>button.style.color)).size===4,'shortcut colors are not distinct');
      document.querySelector('.rail').remove();
      const nativeRail=document.createElement('div');nativeRail.className='rail';
      nativeRail.innerHTML='<button class="native muse" aria-label="Muse"></button><button class="native media" aria-label="Media" style="top:350px"></button>';
      document.body.prepend(nativeRail);
      const nativeMuse=nativeRail.querySelector('.muse'), nativeMedia=nativeRail.querySelector('.media');
      buttons.forEach(button=>sidebarTest.styleTab(button,'rail'));
      sidebarTest.mountNativeRail({rail:nativeRail,el:nativeMuse},buttons);
      check(rect(buttons[0]).top>=rect(nativeMuse).bottom && rect(buttons[3]).bottom<=rect(nativeMedia).top,
        'native rail shortcuts overlap their neighbors');
      check(buttons.every(button=>rect(button).height<40 && rect(button).height>0), 'native rail shortcuts did not shrink');
      const paintFixture=document.createElement('div');
      paintFixture.innerHTML='<span class="badge"></span><span class="todo"></span><span class="reply"></span><button class="attention"><span></span><span></span></button>';
      document.body.append(paintFixture);
      const attention=paintFixture.querySelector('.attention');
      window.__WR_LANG='en'; window.__wrAttention={badge:()=>({count:2,overdue:0})};
      sidebarTest.setupPaint({badge:paintFixture.querySelector('.badge'),todo:paintFixture.querySelector('.todo'),
        reply:paintFixture.querySelector('.reply'),attention,attentionBadge:attention.lastChild});
      const changes=new MutationObserver(()=>{});
      changes.observe(paintFixture,{subtree:true,childList:true,characterData:true});
      sidebarTest.paint(); changes.takeRecords(); sidebarTest.paint();
      check(changes.takeRecords().length===0,'unchanged badge labels created mutations that retrigger the page observer');
      window.__WR_LANG='pt'; sidebarTest.paint();
      check(paintFixture.querySelector('.todo').textContent==='Tarefas' && attention.firstChild.textContent==='Precisa de atenção',
        'badge labels did not update when the language changed');
      document.querySelector('#result').textContent=errors.length?'FAIL '+errors.join('; '):'PASS';
      </script>`);
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--window-size=800,800", "--dump-dom", pathToFileURL(join(temp, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "sidebar fixture did not finish");
    console.log("Chrome sidebar resize and hit testing passed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
