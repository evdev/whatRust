// Every recording in the popup has its own play button, wherever it sits.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";

const browser = [process.env.CHROME_BIN, process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"), "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find(path => path && existsSync(path));
const read = name => readFileSync(new URL(name, import.meta.url), "utf8");

// The popup's native side: the selected message, the others in order, and one
// voice note that holds its place while it plays.
function backend() {
  let rows = [], selected, active = false, revision = 0;
  const calls = window.calls = [];
  window.receive = message => {
    rows.push({ sender_name: "Sender", body: "", preview: "", voice: false, video: false, seconds: 0, at_ms: 1000, ...message });
    if (!active) selected = message.msg_id;
    return window.__whatrustRefreshMention();
  };
  window.reset = () => { rows = []; active = false; calls.length = 0; };
  window.selected = () => selected;
  const commands = {
    mention_card() {
      const at = rows.findIndex(row => row.msg_id === selected);
      return { ...rows[at], selection_revision: revision, chat_name: "Chat", account_name: "Account",
        history: rows.filter(row => row.msg_id !== selected).map(row => ({ ...row, later: rows.indexOf(row) > at })) };
    },
    mention_select({ msgId }) { if (msgId !== selected) { selected = msgId; active = false; revision++; } },
    mention_voice_begin({ msgId, revision: seen }) {
      if (seen !== revision || msgId !== selected) throw new Error("selection changed");
      active = true;
    },
    mention_voice_stop() { active = false; },
    mention_listen: () => ({ mime: "audio/wav", data: "AAAA" }),
    mention_transcript({ msgId = selected } = {}) { return { status: "ready", text: "Transcript of " + msgId }; },
    mention_video_load: () => ({ request: "r", size: 3, mime: "video/mp4" }),
    mention_video_chunk: () => "AAAA",
  };
  window.__TAURI__ = { core: { invoke: async (name, args) => { calls.push([name, args]); return commands[name]?.(args); } }, event: { listen: async () => () => {} } };
  HTMLMediaElement.prototype.play = async function () { calls.push(["played", this.id, selected]); };
}

async function scenario() {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const check = (ok, what) => { if (!ok) throw new Error(what); };
  const row = index => document.querySelectorAll(".earlier-message")[index];
  const played = () => calls.filter(([name]) => name === "played").map(([, id, message]) => id + ":" + message).join();
  const visible = node => !!node && node.getClientRects().length > 0 && node.getBoundingClientRect().width >= 32;

  // A text arrives right behind a voice note.
  await receive({ msg_id: "v1", voice: true, seconds: 65 });
  check(visible(document.getElementById("heard-play")), "a lone voice note lost its player");
  await receive({ msg_id: "t1", body: "Text" }); await wait(50);
  check(visible(row(0).querySelector(".round-play")), "no play button after a text arrived");
  check(row(0).querySelector(".earlier-length").textContent === "1:05", "length missing");
  check(row(0).querySelector(".earlier-transcript").textContent === "Transcript of v1", "transcript missing");
  check(row(0).querySelector(".select-message").textContent === "Reply", "reply link missing");
  check(calls.every(([name]) => name !== "mention_select"), "showing a row changed the reply target");
  row(0).querySelector(".round-play").click(); await wait(50);
  check(played() === "heard-audio:v1", "one press did not play the note: " + played());
  check(visible(document.getElementById("heard-play")), "the player did not open");

  // Another note arrives while that one plays.
  await receive({ msg_id: "v2", voice: true, seconds: 3 }); await wait(50);
  check(selected() === "v1", "a new note replaced the one playing");
  const later = document.querySelector("#later-history .round-play:last-of-type") && [...document.querySelectorAll("#later-history .round-play")];
  check(later?.length === 1 && visible(later[0]), "the new note has no play button");
  later[0].click(); await wait(50);
  check(played() === "heard-audio:v1,heard-audio:v2", "the second note did not play: " + played());
  check(row(0).querySelector(".round-play"), "the first note lost its button");

  // Reply selects without playing.
  row(0).querySelector(".select-message").click(); await wait(50);
  check(selected() === "v1" && played() === "heard-audio:v1,heard-audio:v2", "Reply started playback");

  // Text then voice, and an earlier video.
  reset();
  await receive({ msg_id: "t2", body: "Text" });
  check(!document.querySelector(".round-play"), "a text has a play button");
  await receive({ msg_id: "m1", video: true }); await receive({ msg_id: "v3", voice: true, seconds: 5 }); await wait(50);
  check(!row(0).querySelector(".round-play"), "a text row has a play button");
  check(visible(row(1).querySelector(".round-play")), "an earlier video has no play button");
  row(1).querySelector(".round-play").click(); await wait(50);
  check(played() === "incoming-video:m1", "the video did not play: " + played());

  // The reply box grows with the text instead of cutting it off.
  const reply = document.getElementById("text");
  const empty = reply.clientHeight;
  reply.value = "one\ntwo\nthree\nfour\nfive\nsix";
  reply.dispatchEvent(new Event("input"));
  check(reply.clientHeight > empty && reply.scrollHeight <= reply.clientHeight, "the reply is cut off");
  reply.value = "";
  reply.dispatchEvent(new Event("input"));
  check(reply.clientHeight === empty, "the reply box did not shrink back");
}

test("voice notes and videos keep a play button when other messages arrive", { skip: !browser && "Browser unavailable" }, () => {
  const temp = mkdtempSync(join(tmpdir(), "whatrust-popup-test-"));
  try {
    const html = read("./mention-popup.html")
      .replace('<script src="i18n.js"></script>', `<script>(${backend})()</script>`)
      .replace('<link rel="stylesheet" href="mention-popup.css" />', () => `<style>${read("./mention-popup.css")}</style>`)
      .replace('<script src="mention-popup.js"></script>', () => `<script>${read("./mention-popup.js")}</script>`)
      .replace('<script type="module" src="mention-emoji.js"></script>', () => `<pre id="result">PENDING</pre><script>
        (${scenario})().then(() => "PASS", error => "FAIL: " + error.message)
          .then(text => { document.getElementById("result").textContent = text; });</script>`);
    const fixture = join(temp, "fixture.html");
    writeFileSync(fixture, html);
    const result = spawnSync(browser, ["--headless", "--disable-gpu", "--no-sandbox", `--user-data-dir=${join(temp, "profile")}`, "--virtual-time-budget=3000", "--dump-dom", pathToFileURL(fixture).href], { encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.match(/<pre id="result">([^<]*)<\/pre>/)?.[1], "PASS");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
