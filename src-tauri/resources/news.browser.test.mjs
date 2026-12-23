import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { page } from "./news-test-page.mjs";

const chrome = [process.env.CHROME_BIN, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find(path => path && existsSync(path));

async function run(script) {
  const dir = mkdtempSync(join(tmpdir(), "whatrust-news-"));
  try {
    const file = join(dir, "page.html");
    writeFileSync(file, page(`(async () => { ${script} })().then(() => "PASS", error => "FAIL " + error.message + " | " + logs.join(" | "))
      .then(text => { const out = document.createElement("pre"); out.id = "result"; out.textContent = text; document.body.append(out); });`));
    const output = await new Promise((resolve, reject) => {
      const child = spawn(chrome, ["--headless=new", "--no-sandbox", "--disable-gpu", "--window-size=1280,820", "--user-data-dir=" + join(dir, "profile"), "--virtual-time-budget=40000", "--dump-dom", pathToFileURL(file).href]);
      let text = "";
      child.stdout.on("data", chunk => { text += chunk; });
      child.on("error", reject);
      child.on("close", () => resolve(text));
    });
    const result = /<pre id="result">([\s\S]*?)<\/pre>/.exec(output);
    assert.equal(result && result[1], "PASS");
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
const options = { skip: !chrome, concurrency: true };
// Tag the channel the way a person does: open it, then use its menu.
const tagged = `
  press(row(NEWS)); await until(() => active === NEWS, "native open");
  await window.__wrNews.start(NEWS); await until(() => ui() && titles().length, "reader");`;

test("nothing changes until a chat is tagged", options, () => run(`
  await wait(2500);
  press(row(NEWS)); check(active === NEWS && !host(), "an ordinary chat did not open normally");
  check(!document.querySelector("[data-wr-news-chip], #__whatrust_news_pill"), "marks shown without a news chat");
  check(!window.__wrNews.eligible(FRIEND) && window.__wrNews.eligible(GROUP), "wrong chats offered");
`));

test("tagging keeps the count WhatsApp cleared on opening, and closes the chat", options, () => run(`${tagged}
  check(titles().join() === "Story number 6,Story number 5,Story number 4", "wrong unread stories " + titles());
  check(count() === "3 unread stories", count());
  check(active === "", "the open chat stayed open behind the reader");
  await until(() => row(NEWS).querySelector("[data-wr-news-chip]")?.textContent === "3", "row count");
  check(!row(GROUP).querySelector("[data-wr-news-chip]"), "an ordinary chat was marked");
`));

test("a click on a news chat shows the reader without opening the chat", options, () => run(`${tagged}
  press(row(FRIEND)); await until(() => !host(), "reader closed"); check(active === FRIEND, "the other chat did not open");
  models[NEWS].unreadCount = 2; calls.opened.length = 0;
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader");
  check(!calls.opened.length && models[NEWS].unreadCount === 2, "the click reached WhatsApp");
  await wait(400);
  const box = host().getBoundingClientRect(); check(box.left === 416 && box.right === innerWidth, "wrong place " + box.left);
  check(document.elementFromPoint(800, 400) === host(), "the reader is covered");
  press(document.getElementById("calls")); check(!host(), "the reader stayed after leaving the chat list");
`));

test("a row that is not recognised still ends in the reader", options, () => run(`${tagged}
  press(row(FRIEND)); breakRows = true; window.WPP.whatsapp.NewsletterStore = { getModelsArray: () => [] }; drawRows();
  await wait(31000);
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader after a native open");
  check(logs.some(line => line.includes("click missed")), "the miss was not logged");
`));

test("reading, filters, undo and WhatsApp's count", options, () => run(`${tagged}
  models[NEWS].unreadCount = 3;
  byText("Story number 5Details of story 5 with more words.").click();
  check(ui().querySelector(".story h2").textContent === "Story number 5", "story page");
  check(ui().querySelector(".text").textContent === "Details of story 5 with more words.", "the title was repeated in the text");
  await until(() => count() === "2 unread stories", "opening marks read");
  key("k"); check(ui().querySelector(".story h2").textContent === "Story number 6", "previous story"); await until(() => count() === "1 unread story", "count");
  key("Escape"); check(titles().length === 3 && ui().querySelectorAll(".row.read").length === 2, "read stories left the list too early");
  byText("Unread").click(); await until(() => titles().length === 1, "filter again");
  byText("Read").click(); await until(() => titles().length === 5, "read filter");
  byText("All").click(); await until(() => titles().length === 6, "all filter");
  ui().querySelectorAll(".row")[0].querySelector('[aria-label="Mark as unread"]').click(); await until(() => count() === "2 unread stories", "marked unread");
  byLabel("Mark all read").click(); await until(() => count() === "No unread stories", "mark all");
  [...document.querySelectorAll("#__whatrust_news_toast button")][0].click(); await until(() => count() === "2 unread stories", "undo");
  await wait(8500); check(!calls.read.length, "WhatsApp's count was cleared after Undo");
  byLabel("Mark all read").click(); await until(() => calls.read.includes(NEWS), "count cleared", 9500);
  byText("Unread").click(); await until(() => ui().textContent.includes("You're all caught up"), "empty state");
`));

test("the count is left alone when that is turned off", options, () => run(`${tagged}
  models[NEWS].unreadCount = 3; byLabel("Options").click(); ui().querySelector("[role=switch]").click(); await until(() => ui().querySelector("[role=switch]").getAttribute("aria-checked") === "false", "switch");
  byLabel("Mark all read").click(); await wait(9000); check(!calls.read.length, "count cleared anyway");
`));

test("new, edited and deleted posts reach the open reader; repeats do not", options, () => run(`${tagged}
  const fresh = message(NEWS, 99, "Breaking\\nJust in"); models[NEWS].history.push(fresh);
  emit("chat.new_message", fresh); emit("chat.new_message", fresh); await until(() => titles()[0] === "Breaking", "new story");
  check(titles().length === 4 && count() === "4 unread stories", "duplicate");
  fresh.body = "Corrected\\nJust in"; emit("chat.msg_edited", { msg: fresh }); await until(() => titles()[0] === "Corrected", "edit");
  emit("chat.msg_revoke", { refId: fresh.id }); await until(() => titles().length === 3, "deletion");
  emit("chat.new_message", { ...message(NEWS, 98, ""), type: "sticker" }); emit("chat.new_message", { ...message(NEWS, 97, "secret"), type: "image", isViewOnce: true }); await wait(900);
  check(titles().length === 3, "a sticker or view-once photo became a story");
`));

test("copy, email, save and forward", options, () => run(`${tagged}
  const first = ui().querySelector(".row");
  byLabel("Copy message", first).click(); await wait(); check(calls.copied[0] === "Story number 6\\nDetails of story 6 with more words.", "copied " + calls.copied[0]);
  byLabel("Share by email", first).click();
  const mail = new URL(calls.mail[0]); check(mail.protocol === "mailto:" && mail.searchParams.get("subject") === "Story number 6" && mail.searchParams.get("body").includes("Details of story 6"), "mail");
  byLabel("Save for later", first).click(); await until(() => find("false_" + NEWS + "_MSG0006").star, "star"); await wait(1700);
  starsWork = false; const second = ui().querySelectorAll(".row")[1]; byLabel("Save for later", second).click(); await wait(2000);
  const third = find("false_" + NEWS + "_MSG0001"); third.star = true; starListeners.forEach(run => run(third)); await wait(900);
  byText("Saved").click(); await until(() => titles().join() === "Story number 6,Story number 5,Story number 1", "saved list");
  ui().querySelector(".row .open").click(); byText("Forward on WhatsApp").click();
  check(byText("Forward").disabled, "forward without a chat"); [...ui().querySelectorAll(".pick label")].find(node => node.textContent === "Maya").click();
  byText("Forward").click(); await until(() => calls.forward.length === 1, "forward"); check(calls.forward[0].join() === FRIEND + ",false_" + NEWS + "_MSG0006", "wrong forward");
`));

test("chat view jumps to the story and offers the way back", options, () => run(`${tagged}
  ui().querySelector(".row .open").click(); await wait(); byLabel("Chat view").click(); await until(() => active === NEWS && !host(), "chat view");
  check(calls.opened.at(-1) === "false_" + NEWS + "_MSG0006", "did not jump"); const pill = await (async () => { await until(() => document.getElementById("__whatrust_news_pill"), "pill"); return document.getElementById("__whatrust_news_pill"); })();
  await wait(2500); check(!host(), "the reader came back on its own"); pill.click(); await until(() => ui() && titles().length === 2, "back"); check(active === "", "chat left open");
`));

test("locking and changing account clear the reader", options, () => run(`${tagged}
  window.__whatrustLocked = true; window.__wrNewsLockChanged(); check(!host() && !document.querySelector("[data-wr-news-chip]"), "locked page still shows news");
  press(row(NEWS)); check(active === NEWS, "locked page swallowed a click"); closeChat();
  window.__whatrustLocked = false; window.__wrNewsLockChanged(); await until(() => window.__wrNews.tagged(NEWS), "reload");
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "marks survived");
  who = "15558888@c.us"; await until(() => !host() && !window.__wrNews.tagged(NEWS), "other account");
`));

test("older history loads at the end of the list, and searching works", options, () => run(`
  for (let n = 1; n <= 160; n++) models[GROUP].history.push(message(GROUP, 1000 + n, "Old " + n, { t: Math.floor((NOW - (400 - n) * 3600000) / 1000) }));
  press(row(GROUP)); await window.__wrNews.start(GROUP); await until(() => ui() && titles().length, "reader");
  byText("All").click(); for (let i = 0; i < 60 && titles().length < 162; i++) { await wait(200); const list = ui().querySelector(".scroll"); list.scrollTop = list.scrollHeight; list.dispatchEvent(new Event("scroll")); }
  await until(() => titles().length === 162, "all history " + titles().length); check(count() === "1 unread story", "old messages became unread: " + count());
  byLabel("Search stories").click(); const box = ui().querySelector("input"); box.value = "lift"; box.dispatchEvent(new Event("input")); await until(() => titles().join() === "Lift repaired", "search");
`));

test("titles, formatting and links", options, () => run(`
  const { headline, strip, parts, mailto, toItem } = window.__wrNewsApi, story = (text, more) => ({ kind: "text", text, link: "", link_title: "", ...more });
  check(headline(story("*Big news*\\n\\nBody")).title === "Big news" && headline(story("*Big news*\\n\\nBody")).rest === "Body", "bold title");
  const long = "Forecasters expect one to two inches between four and midnight. " + "Low streets may flood. ".repeat(8); check(headline(story(long)).title.endsWith("midnight.") && headline(story(long)).rest === long.trim(), "opening words");
  check(headline(story("", { kind: "image" })).title === "Photo", "photo"); check(strip("snake_case_name 2*3*4 *b* _i_ ~s~") === "snake_case_name 2*3*4 b i s", strip("snake_case_name 2*3*4 *b* _i_ ~s~"));
  const link = parts("See https://a.example/x_y_z. Then").find(part => part.url); check(link.text === "https://a.example/x_y_z", link.text); check(!parts("javascript:alert(1)").some(part => part.url), "script link");
  const cut = mailto(story("T\\n" + "é".repeat(5000)), 1900); check(cut.cut && cut.url.length <= 1900, "mail length " + cut.url.length); decodeURIComponent(cut.url);
  const gone = toItem({ ...message(NEWS, 7, "x"), ephemeralDuration: 86400 }); check(gone.expires_at === gone.sent_at + 86400000, "expiry"); check(toItem(message(FRIEND, 1, "hi")) === null, "a direct chat");
`));
