import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));
if (!chrome) {
  console.log("Chrome unavailable; idle refresh test skipped");
} else {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-todo-idle-"));
  try {
    let source = readFileSync(new URL("./todo.js", import.meta.url), "utf8")
      .replace('  if (!root.location || root.location.origin !== "https://web.whatsapp.com") return;', "")
      .replace('      scheduled = false;\n      if (pending ||', '      scheduled = false; root.testPaints = (root.testPaints || 0) + 1;\n      if (pending ||');
    assert.match(source, /root\.testPaints/, "count the actual scheduled refreshes");
    function run(oldWrites, label) {
      const script = oldWrites ? source
        .replace('if (fallbackLabel && fallbackLabel.textContent !== L("Tarefas", "To-Do"))', 'if (fallbackLabel)')
        .replace('if (replyFallbackLabel && replyFallbackLabel.textContent !== L("Respostas", "Replies"))', 'if (replyFallbackLabel)') : source;
      writeFileSync(join(temp, "todo.js"), script);
      writeFileSync(join(temp, "fixture.html"), `<!doctype html><style>body{margin:0}.rail{width:64px;height:600px;display:flex;flex-direction:column}#side{position:absolute;left:64px;width:360px;height:600px}</style>
        <div id="app"><div class="rail"><button id="__whatrust_accounts">Accounts</button></div><div id="side"></div><main id="main"></main><section aria-label="Group info"></section></div><pre id="result">PENDING</pre>
        <script>window.__WR_LANG='en';window.WPP={isReady:true,on(){},chat:{getActiveChat:()=>null}};
          window.__TAURI__={core:{invoke:()=>Promise.resolve({items:[],stars:[],alarms:[]})}};</script><script src="todo.js"></script><script>
        setTimeout(()=>{const before=window.testPaints||0;setTimeout(()=>{
          const idle=window.testPaints||0, drawer=document.querySelector('[aria-label="Group info"]');
          const updates=setInterval(()=>{const member=document.createElement('div');member.textContent='Member';drawer.append(member)},50);
          setTimeout(()=>{clearInterval(updates);const after=window.testPaints||0;
            drawer.append(document.createElement('div'));
            document.querySelector('#main').append(document.createElement('div'));
            setTimeout(()=>{const changed=window.testPaints||0;
              document.querySelector('#result').textContent=(document.querySelector('#__whatrust_todo_tab')?'':'MISSING ')+(idle-before)+','+(after-idle)+','+(changed-after);
            },350);
          },800);
        },800)},1200);
        </script>`);
      const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, label)}`, "--virtual-time-budget=4000", "--dump-dom", pathToFileURL(join(temp, "fixture.html")).href], { encoding: "utf8", timeout: 30000 });
      assert.equal(result.status, 0, result.stderr);
      const outcome = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
      assert.match(outcome || "", /^\d+,\d+,\d+$/, "fixture mounted and completed");
      return outcome.split(",").map(Number);
    }
    const baseline = run(true, "baseline"), fixed = run(false, "fixed");
    assert.ok(baseline[0] >= 2, "unconditional label writes reproduce the recurring idle refresh");
    assert.equal(fixed[0], 0, "the rail stops refreshing after it settles");
    assert.equal(fixed[1], 0, "group info changes do not refresh the rail or message decorations");
    assert.ok(fixed[2] > 0, "conversation changes still refresh message decorations in a mixed batch");
    console.log("To-Do rail no longer refreshes continuously at idle or on group info updates");
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
