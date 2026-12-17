import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const browser = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));
if (!browser) {
  console.log("Chrome unavailable; voice layout test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-voice-layout-"));
  try {
    const source = readFileSync(new URL("./device.js", import.meta.url), "utf8")
      .replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;', "");
    writeFileSync(join(temp, "device.js"), source);
    writeFileSync(join(temp, "fixture.html"), `<!doctype html><style>
      .message { position:relative; width:340px; height:90px; }
      .avatar { position:absolute; left:260px; top:10px; width:56px; height:56px; }
      .avatar > img, .avatar > svg { width:56px; height:56px; }
      .mic { position:absolute; left:0; bottom:0; width:16px; height:16px; }
      .mic svg { width:16px; height:16px; }
      .clock { position:absolute; left:175px; top:65px; font:12px sans-serif; white-space:nowrap; }
    </style><main id="main">
      <div class="message" id="voice" data-id="DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" data-pre-plain-text="[11:19 AM, 12/17/2026] A: ">
        <button aria-label="Play voice message">Play</button><span>0:04</span>
        <div class="avatar"><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="10"/></svg><span class="mic" data-icon="ptt-status"><svg></svg></span></div>
        <span class="clock">11:19 AM</span>
      </div>
      <div class="message" id="photo" data-id="DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" data-pre-plain-text="[11:19 AM, 12/17/2026] A: ">
        <div class="avatar"><svg></svg></div><span class="clock">11:19 AM</span>
      </div>
      <div class="message" id="inline" data-id="DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" data-pre-plain-text="[11:19 AM, 12/17/2026] A: ">
        <button aria-label="Play voice message">Play</button>
        <div class="avatar"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><span class="mic" data-icon="ptt-status"><svg></svg></span></div>
        <span>11:19 AM</span>
      </div>
      <div class="message" id="outgoing" data-id="DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" data-pre-plain-text="[11:19 AM, 12/17/2026] A: ">
        <button aria-label="Play voice message">Play</button>
        <div class="avatar"><svg></svg><span class="mic" data-icon="ptt-status"><svg></svg></span></div>
        <div class="clock"><span>11:19 AM</span><span data-icon="msg-dblcheck">✓</span></div>
      </div>
      <div class="message" id="quote" data-id="DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" data-pre-plain-text="[11:19 AM, 12/17/2026] A: ">
        <div class="avatar"><svg></svg><span class="mic" data-icon="ptt-status"><svg></svg></span></div>
        <span class="clock">11:19 AM</span>
      </div>
      <div class="message" id="current" data-id="DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD" data-pre-plain-text="[11:19 AM, 12/17/2026] A: ">
        <div data-testid="ptt_audio_body">
          <div><button aria-label="Play voice message">Play</button><span class="duration" style="position:absolute;left:45px;top:70px;font:12px sans-serif">0:07</span></div>
          <div class="avatar"><button data-testid="ptt-playback-speed-btn">1x</button><div><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><span><svg></svg></span></div></div>
        </div><span class="clock">11:19 AM</span>
      </div>
    </main><pre id="result">PENDING</pre>
    <script>window.__WHATRUST_TEST=true;window.__WR_LANG='en';</script><script src="device.js"></script><script>
      const api=window.__whatrustDeviceApi, row=document.querySelector('#voice'), avatar=row.querySelector('.avatar'), clock=row.querySelector('.clock');
      const errors=[], check=(value,message)=>{if(!value)errors.push(message)};
      const original=avatar.getBoundingClientRect();
      function verify() {
        const a=avatar.getBoundingClientRect(), c=clock.getBoundingClientRect();
        check(Math.abs(a.width-original.width*.6)<1,'avatar was not reduced');
        check(c.top>=a.bottom && c.top-a.bottom<4,'clock is not directly below the avatar');
        check(Math.abs((c.left+c.right)/2-(a.left+a.right)/2)<2,'clock is not centered under avatar');
      }
      api.paint(row); verify();
      check(!!clock.querySelector('[data-wr-device]'),'device icon missing');
      api.paint(row); verify();
      api.setEnabled(false); api.paint(row); verify();
      check(!clock.querySelector('[data-wr-device]'),'device icon remains when disabled');
      const inline=document.querySelector('#inline'), inlineClock=inline.lastElementChild, inlineAvatar=inline.querySelector('.avatar');
      api.paint(inline);
      check(inlineClock.getBoundingClientRect().top>=inlineAvatar.getBoundingClientRect().bottom,'inline timestamp did not move with device icons initially off');
      check(inlineClock.style.display==='inline-block','inline timestamp was not made transformable');
      api.setEnabled(true);
      const outgoing=document.querySelector('#outgoing'), outMeta=outgoing.querySelector('.clock'), outAvatar=outgoing.querySelector('.avatar');
      api.paint(outgoing);
      check(outMeta.getBoundingClientRect().top>=outAvatar.getBoundingClientRect().bottom,'delivery checks did not move with timestamp');
      check(!!outMeta.querySelector('[data-wr-device]'),'outgoing device icon missing');
      api.setEnabled(true); api.paint(document.querySelector('#photo'));
      check(!document.querySelector('#photo .avatar').style.scale,'photo avatar was modified');
      api.paint(document.querySelector('#quote'));
      check(!document.querySelector('#quote .avatar').style.scale,'quoted voice artwork was modified');
      const current=document.querySelector('#current'), currentAvatar=current.querySelector('.avatar'), currentClock=current.querySelector('.clock');
      api.paint(current);
      check(Math.abs(currentAvatar.getBoundingClientRect().width-33.6)<1,'current WhatsApp artwork did not shrink');
      check(currentClock.getBoundingClientRect().top>=currentAvatar.getBoundingClientRect().bottom,'current WhatsApp clock is not below avatar');
      check(Math.abs(currentClock.getBoundingClientRect().top-current.querySelector('.duration').getBoundingClientRect().top)<1,'timestamp and duration are not aligned');
      check(!!currentClock.querySelector('[data-wr-device]'),'current WhatsApp device icon missing');
      row.querySelector('[data-icon="ptt-status"]').removeAttribute('data-icon');
      api.paint(row);
      check(!avatar.style.scale && !clock.style.translate,'recycled row retained voice layout');
      document.querySelector('#result').textContent=errors.length?'FAIL '+errors.join('; '):'PASS';
    </script>`);
    const result = spawnSync(browser, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--dump-dom", pathToFileURL(join(temp, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(outcome, "PASS", outcome || "voice layout fixture did not finish");
    console.log("Voice avatars shrink with the timestamp and device icon underneath");
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
