// The device icon must not touch the words beside it, and separating them must
// not make a message taller. Markup follows WhatsApp's own: a mention is a
// selectable-text span nested inside the message's selectable-text span.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const browser = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));
if (!browser) {
  console.log("Chrome unavailable; device icon spacing test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-device-spacing-"));
  try {
    const source = readFileSync(new URL("./device.js", import.meta.url), "utf8")
      .replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;', "");
    writeFileSync(join(temp, "device.js"), source);
    writeFileSync(join(temp, "fixture.html"), `<!doctype html><meta charset="utf-8"><style>
      body { font:14.2px/19px sans-serif; background:#f4f0e8; }
      .row { margin:6px; }
      .bubble { display:inline-block; position:relative; max-width:420px; padding:6px 9px 8px; background:#fff; border-radius:8px; }
      .name { font-size:13px; color:#1f7a6c; }
      .mention { font-weight:700; color:#2a8a57; }
      .deep { display:inline-block; padding-bottom:3px; margin-bottom:-3px; }
      .emoji { width:20px; height:20px; vertical-align:-5px; }
      .gap { display:inline-block; width:46px; height:1px; }
      .meta { position:absolute; right:9px; bottom:5px; font-size:11px; line-height:15px; color:#667; }
    </style><main id="main"></main><pre id="result">PENDING</pre>
    <script>window.__WHATRUST_TEST=true;window.__WR_LANG='en';</script><script src="device.js"></script><script>
      const api=window.__whatrustDeviceApi, main=document.querySelector('#main'), errors=[];
      const mention='<span role="button"><span class="selectable-text copyable-text mention">@<span dir="ltr">Yanky Goldberg</span></span></span>';
      const deep='<span role="button"><span class="selectable-text copyable-text mention deep">@<span dir="ltr">Yanky Goldberg</span></span></span>';
      const emoji='<img class="emoji selectable-text" alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">';
      const cases={
        plain:['','ok'],
        mention:['',mention+' 15'],
        mentionAndName:['Mosh Mermelstein - work',mention+' 15'],
        deepMention:['',deep+' 15'],
        mentionFirstAndLast:['','ask '+mention],
        emojiOnly:['',emoji],
        wordsThenEmoji:['','thanks '+emoji],
        emojiThenWords:['',emoji+' 15'],
        twoLines:['','first line is the long one here<br>'+mention+' 15'],
      };
      // Names of many widths, so the slack after the words takes every size.
      for(let i=0;i<40;i++) cases['slack'+i]=['<span style="display:inline-block;width:'+(130+i)+'px">Name</span>','on my way ok'];
      for(const [id,[name,body]] of Object.entries(cases)){
        const row=document.createElement('div'); row.className='row'; row.id=id;
        row.dataset.id='3A'+'B'.repeat(18);
        row.innerHTML='<div class="bubble">'+(name?'<div class="name">'+name+'</div>':'')+'<div data-pre-plain-text="[4:50 PM, 12/30/2026] A: "><span class="selectable-text copyable-text"><span class="words">'+body+'</span></span><span class="gap"></span></div><div class="meta"><span>4:50 PM</span></div></div>';
        main.append(row);
        const height=row.offsetHeight;
        api.paint(row);
        const words=row.querySelector('.words'), icon=row.querySelector('[data-wr-device]');
        const check=when=>{
          if(!icon){errors.push(id+' has no icon');return}
          const at=icon.getBoundingClientRect(), range=document.createRange();
          const boxes=[...words.querySelectorAll('img')].map(e=>e.getBoundingClientRect());
          const walker=document.createTreeWalker(words,NodeFilter.SHOW_TEXT);
          while(walker.nextNode()){range.selectNodeContents(walker.currentNode);boxes.push(...range.getClientRects())}
          for(const b of boxes) if(b.width>1 && b.bottom>at.top+1 && b.top<at.bottom-1 && b.right>at.left-7) {errors.push(id+' is too close to the icon '+when+' by '+(b.right-at.left).toFixed(1));break}
          if(row.offsetHeight!==height) errors.push(id+' became taller '+when);
        };
        check('at first');
        const width=row.querySelector('.bubble').offsetWidth;
        api.paint(row); api.paint(row); check('after repainting');
        if(row.querySelector('.bubble').offsetWidth!==width) errors.push(id+' changed width when repainted');
      }
      if(document.querySelector('#plain').querySelectorAll('[data-wr-device-spacer]').length>1) errors.push('extra spacers');
      document.querySelector('#result').textContent=errors.length?'FAIL '+errors.join('; '):'PASS';
    </script>`);
    if (process.env.KEEP_FIXTURE) writeFileSync(process.env.KEEP_FIXTURE, readFileSync(join(temp, "fixture.html"), "utf8").replace('<script src="device.js"></script>', () => `<script>${source}</script>`));
    const result = spawnSync(browser, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--dump-dom", pathToFileURL(join(temp, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "device icon spacing fixture did not finish");
    console.log("The device icon stays clear of the words without adding height");
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
