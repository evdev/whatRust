/* The schedule clock floats above WhatsApp's page. It belongs beside the
 * composer's microphone and nowhere else: not over chat search, info, a photo,
 * a dialog or a menu. Tested in a real layout, with the drawer over the chat
 * (narrow window) and beside it (wide window). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));
const read = name => readFileSync(new URL(name, import.meta.url), "utf8").replace(/  if \([^\n]*root\.location\.origin !== "https:\/\/web\.whatsapp\.com"\)+ return;\n/, "");

const page = wide => `<!doctype html><meta charset="utf-8"><style>
body{margin:0;font:14px system-ui}#app{position:fixed;inset:0;display:flex;overflow:hidden}
#main{flex:1;min-width:0;display:flex;flex-direction:column;background:#efeae2}#scroll{flex:1}
footer{height:60px;display:flex;align-items:center;gap:8px;padding:0 12px;background:#fff}footer [contenteditable]{flex:1;height:36px}footer button{width:40px;height:40px}
.drawer{background:#fff;${wide ? "width:400px;flex:none" : "position:absolute;inset:0"}}
.over{position:fixed;inset:0;background:#0008}.menu{position:fixed;right:40px;bottom:10px;width:160px;height:200px;background:#fff}
</style><div id="app"><div id="main"><div id="scroll"></div><footer><div contenteditable="true"></div><button aria-label="Voice message"><span data-icon="mic"></span></button></footer></div></div>
<pre id="result">PENDING</pre><script>
window.__WR_LANG = "en"; window.__whatrustLocked = false;
window.WPP = { chat: { getActiveChat: () => ({ id: { _serialized: "1@c.us" }, name: "Maya" }) } };
window.__TAURI__ = { core: { invoke: async () => ({ schedules: [], review: [] }) } };
</script><script>${read("./page-watch.js")}</script><script>${read("./schedule-ui.js")}</script><script>
const wait = ms => new Promise(done => setTimeout(done, ms)), app = document.getElementById("app"), out = {};
function clock() {
  const node = document.querySelector("body > [data-wr-schedule]");
  if (!node || getComputedStyle(node).visibility !== "visible") return "hidden";
  const at = node.getBoundingClientRect(), mic = document.querySelector("footer button").getBoundingClientRect();
  return Math.abs(at.right + 4 - mic.left) < 2 && Math.abs((at.top + at.bottom - mic.top - mic.bottom) / 2) < 2 ? "beside mic" : "misplaced";
}
function add(html, parent) { parent.insertAdjacentHTML("beforeend", html); return parent.lastElementChild; }
async function during(name, html, parent = document.body, slides = false) {
  const node = add(html, parent);
  // Slides in from the right. The page observer hears nothing of that.
  if (slides) { node.style.transform = "translateX(100%)"; await wait(200); for (let left = 90; left >= 0; left -= 10) { node.style.transform = "translateX(" + left + "%)"; await wait(35); } }
  await wait(1000); out[name] = clock();
  node.remove(); await wait(1000); out[name + ", closed"] = clock();
}
(async () => {
  await wait(1000); out.chat = clock();
  await during("search", '<div class="drawer"><h1>Search messages</h1></div>', app, true);
  await during("info", '<div class="drawer" data-testid="chat-info-drawer"><h1>Contact info</h1></div>', app);
  await during("dialog", '<div class="over" role="dialog"></div>');
  await during("menu over the clock", '<div class="menu"></div>');
  // A photo opened and closed on top of an open info drawer.
  const info = add('<div class="drawer" data-testid="chat-info-drawer"><i></i></div>', app); await wait(1000);
  const photo = add('<div class="over"></div>', document.body); await wait(1000); out["photo over info"] = clock();
  photo.remove(); await wait(1000); out["info again"] = clock();
  info.firstChild.remove(); await wait(1000); out["info scrolled"] = clock();
  info.remove(); await wait(1000); out["all closed"] = clock();
  document.getElementById("result").textContent = JSON.stringify(out);
})().catch(error => { document.getElementById("result").textContent = JSON.stringify({ error: String(error) }); });
</script>`;

function run(width) {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-clock-"));
  try {
    const file = join(dir, "page.html"); writeFileSync(file, page(width > 800));
    const result = spawnSync(chrome, ["--headless", "--disable-gpu", "--no-sandbox", `--window-size=${width},750`, `--user-data-dir=${join(dir, "profile")}`, "--virtual-time-budget=30000", "--dump-dom", pathToFileURL(file).href], { encoding: "utf8", timeout: 60000 });
    const text = result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert(text && text !== "PENDING", result.stderr || "no result");
    return JSON.parse(text);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

for (const [name, width, drawer] of [["narrow", 574, "hidden"], ["wide", 1200, "beside mic"]]) {
  test(`the schedule clock stays with the composer in a ${name} window`, { skip: !chrome && "Chrome unavailable" }, () => {
    const mic = "beside mic";
    assert.deepEqual(run(width), {
      chat: mic,
      search: drawer, "search, closed": mic,
      info: drawer, "info, closed": mic,
      dialog: "hidden", "dialog, closed": mic,
      "menu over the clock": "hidden", "menu over the clock, closed": mic,
      "photo over info": "hidden", "info again": drawer, "info scrolled": drawer, "all closed": mic,
    });
  });
}
