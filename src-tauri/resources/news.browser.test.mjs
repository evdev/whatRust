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

test("tagging keeps the count WhatsApp cleared on opening, and closes a group", options, () => run(`${tagged}
  check(titles().join() === "Story number 6,Story number 5,Story number 4", "wrong unread stories " + titles());
  check(count() === "3 unread stories", count());
  key("Escape"); press(row(GROUP)); await window.__wrNews.start(GROUP); await until(() => active === "", "the open group stayed open behind the reader"); await until(() => count() === "1 unread story", "group count"); key("Escape"); press(row(NEWS));
  await until(() => row(NEWS).querySelector("[data-wr-news-chip]")?.textContent === "3", "row count");
  check(!row(FRIEND).querySelector("[data-wr-news-chip]"), "an ordinary chat was marked");
`));

test("a click on a news chat shows the reader without opening the chat", options, () => run(`${tagged}
  press(row(FRIEND)); await until(() => !host(), "reader closed"); check(active === FRIEND, "the other chat did not open");
  models[NEWS].unreadCount = 2; calls.opened.length = 0;
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader");
  check(!calls.opened.length, "the click reached WhatsApp"); await until(() => !models[NEWS].unreadCount, "WhatsApp's count cleared on opening"); check(count() === "3 unread stories", "news marks changed with it");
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

test("reading, filters and undo", options, () => run(`${tagged}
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
  byLabel("Mark all read").click(); await until(() => count() === "No unread stories", "mark all again");
  byText("Unread").click(); await until(() => ui().textContent.includes("You're all caught up"), "empty state");
`));

test("the count is left alone when that is turned off", options, () => run(`${tagged}
  byLabel("Options").click(); ui().querySelector("[role=switch]").click(); await until(() => ui().querySelector("[role=switch]").getAttribute("aria-checked") === "false", "switch");
  key("Escape"); key("Escape"); check(!host(), "still open"); models[NEWS].unreadCount = 3; calls.read.length = 0; press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader"); await wait(2500); check(!calls.read.length && models[NEWS].unreadCount === 3, "count cleared anyway");
`));

test("new, edited and deleted posts reach the open reader; repeats do not", options, () => run(`${tagged}
  const fresh = message(NEWS, 99, "Breaking\\nJust in"); models[NEWS].history.push(fresh);
  emit("chat.new_message", fresh); emit("chat.new_message", fresh); await until(() => titles()[0] === "Breaking", "new story");
  check(titles().length === 4 && count() === "4 unread stories", "duplicate");
  fresh.body = "Corrected\\nJust in"; emit("chat.msg_edited", { msg: fresh }); await until(() => titles()[0] === "Corrected", "edit");
  fresh.type = "revoked"; emit("chat.msg_revoke", { refId: fresh.id }); await until(() => titles().length === 3, "deletion");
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
  ui().querySelector(".row .open").click(); const acts = ui().querySelector(".acts"); for (const width of ["", "400px", "204px"]) { ui().querySelector(".wr").style.width = width; await wait(50); check(acts.offsetHeight <= 32 && acts.scrollWidth <= acts.clientWidth && acts.children.length === 4, "story buttons do not fit one line: " + width + " " + acts.offsetHeight + " " + acts.scrollWidth + "/" + acts.clientWidth); } ui().querySelector(".wr").style.width = "";
  byLabel("Forward on WhatsApp", ui().querySelector(".story")).click();
  check([...ui().querySelectorAll(".pick button")].find(node => node.textContent === "Forward").disabled, "forward without a chat"); [...ui().querySelectorAll(".pick label")].find(node => node.textContent === "Maya").click();
  [...ui().querySelectorAll(".pick button")].find(node => node.textContent === "Forward").click(); await until(() => calls.forward.length === 1, "forward"); check(calls.forward[0].join() === FRIEND + ",false_" + NEWS + "_MSG0006", "wrong forward");
`));

test("chat view jumps to the story and offers the way back", options, () => run(`${tagged}
  ui().querySelector(".row .open").click(); await wait(); byLabel("Chat view").click(); await until(() => active === NEWS && !host(), "chat view");
  check(calls.opened.at(-1) === "false_" + NEWS + "_MSG0006", "did not jump"); const pill = await (async () => { await until(() => document.getElementById("__whatrust_news_pill"), "pill"); return document.getElementById("__whatrust_news_pill"); })();
  await wait(2500); check(!host(), "the reader came back on its own"); pill.click(); await until(() => ui() && titles().length === 2, "back");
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
  models[GROUP].history.sort((a, b) => a.t - b.t);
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

test("a chat above the list in the page is not mistaken for the row's own", options, () => run(`${tagged}
  rowsKnow = false; drawRows(); press(row(GROUP)); await until(() => active === GROUP, "group"); check(!host(), "reader");
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "found by name"); check(active !== NEWS, "opened natively");
`));

test("a slow press on a row WhatsApp redraws meanwhile stays in the reader", options, () => run(`${tagged}
  press(row(FRIEND)); await until(() => !host(), "closed");
  const at = { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1, clientX: 100, clientY: 80 };
  row(NEWS).dispatchEvent(new PointerEvent("pointerdown", at)); drawRows(); await wait(1800);
  for (const name of ["mousedown", "mouseup", "click"]) row(NEWS).dispatchEvent(new MouseEvent(name, at));
  await wait(200); check(host() && active === "", "the rest of the press opened the chat");
  press(row(FRIEND)); check(active === FRIEND, "the next click was swallowed");
`));

test("stories missed while offline are filled in, even behind a newer live one", options, () => run(`${tagged}
  await until(() => window.__wrNewsApi.state().chats.get(NEWS), "chat"); await wait(2500);
  for (let n = 1; n <= 130; n++) models[NEWS].history.push(message(NEWS, 2000 + n, "Missed " + n, { t: Math.floor(NOW / 1000) + n }));
  emit("chat.new_message", models[NEWS].history.at(-1)); await until(() => count() === "4 unread stories", "live story");
  emit("conn.main_ready"); await until(() => count() === "133 unread stories", "gap: " + count());
`));

test("saved stories open and can be marked while WhatsApp is offline", options, () => run(`${tagged}
  key("Escape"); check(!host(), "still open"); calls.opened.length = 0;
  const offline = async () => { throw new Error("offline"); };
  Object.assign(WPP.chat, { getMessages: offline, getMessageById: offline, downloadMedia: offline, starMessage: offline, closeChat: offline, markIsRead: () => new Promise(() => {}) });
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader");
  check(!calls.opened.length, "the ordinary chat opened");
  byText("Story number 5Details of story 5 with more words.").click();
  await until(() => count() === "2 unread stories", "marked read");
  key("Escape"); byText("All").click(); await until(() => titles().length === 6, "all saved stories");
`));

for (const known of [true, false]) test("saved stories open without WhatsApp's data, and new ones follow once it is there" + (known ? "" : ", rows known by name"), options, () => run(`${tagged}
  key("Escape"); const wpp = window.WPP; window.WPP = undefined; rowsKnow = ${known}; drawRows();
  if (!${known}) document.querySelectorAll("#side span[title]").forEach(node => { delete node["__reactFiber$test"]; });
  window.__whatrustLocked = true; window.__wrNewsLockChanged(); window.__whatrustLocked = false; window.__wrNewsLockChanged();
  await until(() => row(NEWS).querySelector("[data-wr-news-chip]"), "mark in the chat list"); calls.opened.length = 0;
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader"); check(!calls.opened.length, "the ordinary chat opened");
  byText("Story number 5Details of story 5 with more words.").click(); await until(() => count() === "2 unread stories", "marked read"); key("Escape");
  byText("All").click(); await until(() => titles().length === 6, "all saved stories");
  models[NEWS].history.push(message(NEWS, 99, "Breaking\\nJust in")); active = GROUP; window.WPP = wpp;
  await until(() => titles()[0] === "Breaking", "new story", 8000); check(host() && active === "", "the group behind the reader stayed open");
  check(logs.some(line => /chats=1 from=saved/.test(line)), "not logged");
`));

test("late replies do not bring back old counts or undo a mark", options, () => run(`${tagged}
  await wait(2500);
  delayReply = request => request.action === "list" ? 900 : 0;
  emit("conn.main_ready"); await wait(150);
  byLabel("Mark as read", ui().querySelector(".row")).click(); await until(() => count() === "2 unread stories", "marked"); await wait(2500);
  check(count() === "2 unread stories" && ui().querySelectorAll(".row.read").length === 1, "an old reply won: " + count());
`));

test("a story that arrives while the list loads is not lost", options, () => run(`${tagged}
  await wait(2500); delayReply = request => request.action === "list" ? 1500 : 0; byText("All").click(); await wait(100);
  const fresh = message(NEWS, 99, "Late breaking"); models[NEWS].history.push(fresh); emit("chat.new_message", fresh);
  await until(() => titles()[0] === "Late breaking", "story", 8000);
`));

test("new stories keep the reading place, the open menu and the search text", options, () => run(`
  for (let n = 1; n <= 60; n++) models[NEWS].history.push(message(NEWS, 1000 + n, "Item " + n + "\\nText", { t: Math.floor(NOW / 1000) - 5000 + n })); models[NEWS].unreadCount = 60;
  ${tagged}
  await wait(2500); const list = () => ui().querySelector(".scroll"); list().scrollTop = 900; await wait();
  const top = () => { const edge = list().getBoundingClientRect().top; const node = [...ui().querySelectorAll(".row")].find(item => item.getBoundingClientRect().bottom > edge); return { story: node.dataset.story, at: node.getBoundingClientRect().top }; };
  const before = top(); byLabel("Options").click(); check(ui().querySelector(".menu"), "menu");
  const fresh = message(NEWS, 99, "On top", { t: Math.floor(NOW / 1000) }); models[NEWS].history.push(fresh); emit("chat.new_message", fresh); await until(() => titles()[0] === "On top", "story");
  const after = top(); check(after.story === before.story && Math.abs(after.at - before.at) <= 1, "the page moved " + JSON.stringify([before, after])); check(ui().querySelector(".menu"), "menu closed"); ui().querySelector("h1").click(); check(!ui().querySelector(".menu"), "menu stayed");
  byLabel("Search stories").click(); const box = ui().querySelector("input"); box.value = "on "; box.dispatchEvent(new Event("input"));
  const other = message(NEWS, 98, "Again", { t: Math.floor(NOW / 1000) + 5 }); emit("chat.new_message", other); await wait(1500); check(ui().querySelector("input").value === "on ", "typed text lost");
`));

test("deleting a story leaves the one being read alone, and closes its own page", options, () => run(`${tagged}
  ui().querySelector(".row .open").click(); byLabel("Forward on WhatsApp", ui().querySelector(".story")).click(); emit("chat.msg_revoke", { refId: "false_" + NEWS + "_MSG0005" }); await wait(300); check(ui().querySelector(".pick"), "the picker closed");
  emit("chat.msg_revoke", { refId: "false_" + NEWS + "_MSG0006" }); await until(() => ui().querySelector(".list"), "back to the list"); key("Escape"); check(!host(), "keys stopped working");
`));

test("a failed save is undone on screen and reported", options, () => run(`${tagged}
  failNext = "mark"; byLabel("Mark as read", ui().querySelector(".row")).click(); await until(() => toastText().startsWith("Could not save"), "message"); check(!ui().querySelector(".row.read"), "still shown as read");
  failNext = "list"; byText("All").click(); await until(() => byText("Try again"), "retry"); byText("Try again").click(); await until(() => titles().length === 6, "retried");
`));

test("WhatsApp's dialogs stay reachable, and a hidden page draws nothing", options, () => run(`${tagged}
  await wait(400); const dialog = document.createElement("div"); dialog.setAttribute("role", "dialog"); dialog.style.cssText = "position:fixed;left:600px;top:200px;width:300px;height:200px"; document.getElementById("app").append(dialog);
  await until(() => host().hidden, "reader above the dialog"); dialog.remove(); await until(() => !host().hidden, "reader back");
  dialog.style.zIndex = 500; document.getElementById("app").append(dialog); await wait(2500); check(!host().hidden, "hidden for a dialog that was above it"); dialog.remove();
  Object.defineProperty(document, "hidden", { value: true, configurable: true }); const node = ui().querySelector(".list"); emit("chat.new_message", message(NEWS, 99, "Unseen")); await wait(1200); check(ui().querySelector(".list") === node, "drew while hidden");
  Object.defineProperty(document, "hidden", { value: false, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); await until(() => titles()[0] === "Unseen", "caught up");
`));

test("a page of stickers does not end the history", options, () => run(`
  models[GROUP].history = []; for (let n = 1; n <= 220; n++) models[GROUP].history.push(message(GROUP, 1000 + n, "Item " + n, { type: n > 20 && n <= 140 ? "sticker" : "chat", t: Math.floor(NOW / 1000) - 90000 + n }));
  press(row(GROUP)); await window.__wrNews.start(GROUP); await until(() => ui(), "reader"); byText("All").click();
  for (let i = 0; i < 60 && titles().length < 100; i++) { await wait(200); const list = ui().querySelector(".scroll"); list.scrollTop = list.scrollHeight; list.dispatchEvent(new Event("scroll")); }
  check(titles().length === 100, "stopped at " + titles().length);
`));

test("formatting across lines and long texts", options, () => run(`
  const { parts, strip } = window.__wrNewsApi; const bold = text => parts(text).filter(part => part.tags.includes("b")).map(part => part.text).join();
  check(bold("5 * 3\\n*Pier 4* open\\n*Dock* shut") === "Pier 4,Dock", bold("5 * 3\\n*Pier 4* open\\n*Dock* shut")); check(parts("\\u0060\\u0060\\u0060a\\nb\\u0060\\u0060\\u0060")[0].tags[0] === "code", "code block");
  const start = performance.now(); strip("*a* _b_ * ~ ".repeat(5500)); check(performance.now() - start < 1500, "slow formatting " + (performance.now() - start));
`));

test("Hebrew headlines follow their text, and a brief loss of the account keeps the reader", options, () => run(`
  models[NEWS].history = [message(NEWS, 1, "הספרייה נפתחת מחדש\\nהדלתות נפתחות בשבת", { t: Math.floor(NOW / 1000) })]; models[NEWS].unreadCount = 1;
  press(row(NEWS)); await window.__wrNews.start(NEWS); await until(() => titles().length === 1, "story");
  const range = document.createRange(); range.selectNodeContents(ui().querySelector(".row .t")); const text = range.getBoundingClientRect(), list = ui().querySelector(".row").getBoundingClientRect();
  check(text.left - list.left > list.right - text.right, "Hebrew headline sits on the left");
  const old = who; who = ""; await wait(2500); check(host(), "closed on a brief loss"); who = old; await wait(2500); check(host() && titles().length === 1, "did not come back");
`));

test("Unread and Saved can start at the oldest story of all, and each chat remembers it", options, () => run(`
  for (let n = 1; n <= 130; n++) models[NEWS].history.push(message(NEWS, 1000 + n, "Item " + n, { t: Math.floor(NOW / 1000) - 200000 + n })); models[NEWS].history = models[NEWS].history.filter(item => item.id._serialized ? item.id._serialized.includes("MSG1") : String(item.id).includes("MSG1")); models[NEWS].unreadCount = 130;
  ${tagged}
  check(titles()[0] === "Item 130", "newest first by default: " + titles()[0]);
  byText("Newest first").click(); await until(() => titles()[0] === "Item 1", "oldest first"); check(byText("Oldest first"), "label"); check(titles().length < 130, "loaded everything at once");
  const fresh = message(NEWS, 1500, "Just in", { t: Math.floor(NOW / 1000) }); models[NEWS].history.push(fresh); emit("chat.new_message", fresh); await until(() => count().startsWith("131"), "count"); await wait(300);
  check(titles()[0] === "Item 1", "the page moved"); check(titles().every((title, at) => title === "Item " + (at + 1)), "gap or wrong order");
  for (let i = 0; i < 40 && titles().length < 131; i++) { await wait(150); const list = ui().querySelector(".scroll"); list.scrollTop = list.scrollHeight; list.dispatchEvent(new Event("scroll")); }
  check(titles().length === 131 && titles()[130] === "Just in", "end " + titles().length + titles().slice(-1));
  const later = message(NEWS, 1501, "Later", { t: Math.floor(NOW / 1000) + 5 }); models[NEWS].history.push(later); emit("chat.new_message", later); await until(() => titles()[131] === "Later", "new story at the end");
  ui().querySelector(".scroll").scrollTop = 0; ui().querySelector(".row .open").click(); await until(() => ui().querySelector(".story h2").textContent === "Item 1", "story"); key("j"); await until(() => ui().querySelector(".story h2").textContent === "Item 2", "next goes forward in time"); key("Escape");
  byText("All").click(); await until(() => titles()[0] === "Later", "All stays newest first"); check(!byText("Oldest first") && !byText("Newest first"), "choice shown on All");
  byText("Read").click(); await until(() => titles()[0] === "Item 2", "Read stays newest first"); check(!byText("Oldest first"), "choice shown on Read");
  byText("Saved").click(); await wait(200); check(byText("Oldest first"), "missing on Saved");
  key("Escape"); press(row(NEWS)); await until(() => ui() && titles()[0] === "Item 3", "remembered");
`));

const expanded = `models[NEWS].history = []; for (let n = 1; n <= 12; n++) models[NEWS].history.push(message(NEWS, n, "Item " + n + "\\n" + "A full line of the story. ".repeat(40) + "\\n\\nThe end of " + n, { t: Math.floor(NOW / 1000) - 3000 + n })); models[NEWS].unreadCount = 12;
  ${tagged}
  const list = () => ui().querySelector(".scroll"), node = n => [...ui().querySelectorAll(".row")].find(item => item.querySelector(".t").textContent === "Item " + n);
  const scroll = async top => { list().scrollTop = top; list().dispatchEvent(new Event("scroll")); await wait(20); }; const past = async n => scroll(list().scrollTop + node(n).getBoundingClientRect().bottom - list().getBoundingClientRect().top + 5);
  byLabel("Expanded").click(); await until(() => ui().querySelector(".expanded"), "expanded view");`;

test("the expanded view shows whole stories and marks them read once scrolled past", options, () => run(`${expanded}
  check(node(12).textContent.includes("The end of 12"), "story cut short"); await wait(600); check(count().startsWith("12"), "marked without scrolling");
  const wasAt = node(9); await past(11); const place = wasAt.getBoundingClientRect().top; check(node(12).classList.contains("read") && node(11).classList.contains("read") && !node(10).classList.contains("read"), "wrong stories marked");
  await until(() => count().startsWith("10"), "count"); check(titles().length === 12 && node(9) === wasAt && wasAt.getBoundingClientRect().top === place, "the page moved or a story vanished");
  const fresh = message(NEWS, 99, "Item 13\\nNew", { t: Math.floor(NOW / 1000) }); models[NEWS].history.push(fresh); emit("chat.new_message", fresh); await until(() => titles().length === 13, "new story"); check(Math.abs(wasAt.getBoundingClientRect().top - place) < 2 && node(9) === wasAt, "new story moved the page");
  await past(10); await wait(600); check(!node(13).classList.contains("read"), "a story that arrived above was marked unseen"); check(node(10).classList.contains("read"), "10 not marked");
  byLabel("Mark as unread", node(10)).click(); await scroll(0); await wait(); check(!node(13).classList.contains("read"), "marked on the way up"); await past(10); await wait(600); check(!node(10).classList.contains("read"), "a story kept unread by hand was marked again"); check(node(13).classList.contains("read"), "13 not marked");
  await scroll(list().scrollHeight); await until(() => count().startsWith("1 "), "the last stories can be passed"); key("Escape"); press(row(NEWS)); await until(() => ui() && titles().length === 1 && titles()[0] === "Item 10", "marks were kept");
`));

test("marking while scrolling can be turned off, and other views never do it", options, () => run(`${expanded}
  byLabel("Options").click(); [...ui().querySelectorAll("[role=switch]")].find(item => item.textContent.includes("as I scroll")).click(); await wait(200); check(!ui().querySelector(".end"), "spare room at the end");
  await scroll(3000); await wait(700); check(count().startsWith("12"), "marked although turned off");
  [...ui().querySelectorAll("[role=switch]")].find(item => item.textContent.includes("as I scroll")).click(); await wait(700); check(count().startsWith("12"), "turning it on marked stories");
  byLabel("Cards").click(); await until(() => ui().querySelector(".cards"), "cards"); await scroll(0); await scroll(400); await wait(700); check(count().startsWith("12"), "cards marked by scrolling");
`));

test("keys, a failed save and closing in the expanded view", options, () => run(`${expanded}
  key("j"); list().dispatchEvent(new Event("scroll")); await wait(); check(Math.abs(node(11).getBoundingClientRect().top - list().getBoundingClientRect().top) < 2 && node(12).classList.contains("read"), "J did not go to the next story"); key("k"); check(Math.abs(node(12).getBoundingClientRect().top - list().getBoundingClientRect().top) < 2, "K did not go back");
  await wait(600); failNext = "mark"; await past(11); await until(() => toastText().startsWith("Could not save"), "message"); check(!node(11).classList.contains("read"), "still shown as read");
  await past(10); key("Escape"); await wait(200); press(row(NEWS)); await until(() => ui() && titles().length, "again"); check(!titles().includes("Item 10"), "a mark made just before closing was lost");
`));

test("every view has the same shortcut buttons, and forwarding works from the list", options, () => run(`${tagged}
  for (const name of ["Titles only", "Magazine", "Cards", "Expanded"]) { byLabel(name).click(); await wait(200); const tools = ui().querySelector(".row .tools"); for (const label of ["Save for later", "Copy message", "Share by email", "Forward on WhatsApp", "Mark as read"]) check(byLabel(label, tools), name + " lacks " + label);
    const row = ui().querySelector(".row").getBoundingClientRect(), last = tools.lastChild.getBoundingClientRect(); check(last.right <= row.right + 10 && last.bottom <= row.bottom + 1, name + " cuts the buttons off"); }
  byLabel("Forward on WhatsApp", ui().querySelector(".row")).click(); ui().querySelector(".pick label input").click(); const fresh = message(NEWS, 99, "While choosing"); models[NEWS].history.push(fresh); emit("chat.new_message", fresh); await until(() => titles().includes("While choosing"), "story"); check(ui().querySelector(".pick label input").checked, "the picker closed or lost the choice");
  [...ui().querySelectorAll(".pick button")].find(item => item.textContent === "Forward").click(); await until(() => calls.forward.length === 1, "forwarded");
`));

test("an email leaves out WhatsApp invites and takes the photo along on a Mac", options, () => run(`
  const pic = document.createElement("canvas").toDataURL("image/jpeg");
  const texts = ["Harbor reopens\\nBoats are back at https://harborcity.example/a today.\\n\\nJoin our group:\\nhttps://chat.whatsapp.com/AbC123", "Rain tonight\\nTake a coat.\\n\\n👉 Join: https://whatsapp.com/channel/0029x"];
  models[NEWS].history = texts.map((text, i) => message(NEWS, 60 - i, "", { type: "image", caption: text, picture: pic })); models[NEWS].unreadCount = 2;
  ${tagged}
  const mail = async (n, name) => { byLabel("Share by email", ui().querySelectorAll(".row")[n]).click(); await until(() => toastText().includes(name), name, 6000); };
  Object.defineProperty(navigator, "platform", { value: "Linux x86_64", configurable: true });
  await mail(0, "Opening a draft"); let body = new URL(calls.mail[0]).searchParams.get("body"); check(body === "Harbor reopens\\r\\nBoats are back at https://harborcity.example/a today.", "body " + JSON.stringify(body)); check(!calls.files.length, "file sent off the Mac");
  Object.defineProperty(navigator, "platform", { value: "MacIntel" });
  await mail(0, "The photo is copied"); check(calls.mail.length === 1, "the draft came before the message"); await until(() => calls.mail.length === 2, "draft"); check(!calls.mail[1].includes("whatsapp"), "invite kept");
  check(calls.files[0].name === "Harbor reopens.jpg" && calls.files[0].size > 100 && !calls.files[0].body.includes("Join"), JSON.stringify(calls.files[0]));
  mailApp = "attached"; await mail(1, "attached to the draft"); await wait(1700); check(calls.mail.length === 2, "two drafts"); check(calls.files[1].body === "Rain tonight\\nTake a coat.", calls.files[1].body);
  WPP.chat.downloadMedia = async () => { throw new Error("gone"); }; await mail(1, "not available"); await until(() => calls.mail.length === 3, "text draft");
`));

test("WhatsApp's menus show in front of the reader and take the clicks", options, () => run(`${tagged}
  const left = host().getBoundingClientRect().left, app = document.getElementById("app");
  const menu = (css, tag = "div") => { const node = document.createElement(tag); node.style.cssText = "position:fixed;z-index:101;width:200px;height:180px;border-radius:16px;background:#fff;" + css; node.innerHTML = "<li>New list</li>"; app.append(node); return node; };
  const top = (x, y) => document.elementFromPoint(x, y); document.body.click();
  const plain = menu("left:" + (left - 60) + "px;top:200px"); await until(() => plain.contains(top(left + 60, 300)), "menu above the reader"); check(top(left + 300, 300) === host() && top(left + 60, 420) === host(), "too much of the reader cut away");
  const sub = menu("left:" + (left + 100) + "px;top:260px", "ul"); await until(() => sub.contains(top(left + 250, 400)), "submenu"); check(top(left + 120, 300) !== host(), "overlap filled in");
  let closed = 0; document.addEventListener("click", () => closed++); ui().querySelector("h1").click(); check(closed === 1, closed + " a click on the reader did not reach WhatsApp's menu"); key("Escape"); check(host(), "Escape closed the reader instead of the menu");
  plain.remove(); sub.remove(); await until(() => top(left + 60, 300) === host() && !host().style.clipPath, "reader whole again"); ui().querySelector("h1").click(); check(closed === 1, "clicks leak without a menu");
`));

test("a channel with a long backlog brings in every unread story", options, () => run(`
  models[NEWS].history = []; for (let n = 1; n <= 1200; n++) models[NEWS].history.push(message(NEWS, 1000 + n, "Item " + n, { t: Math.floor(NOW / 1000) - 90000 + n })); models[NEWS].unreadCount = 1061;
  ${tagged}
  check(count() === "1061 unread stories", count()); byText("Newest first").click(); await until(() => titles()[0] === "Item 140", "oldest unread " + titles()[0]);
`));

test("WhatsApp's count clears on opening and for new posts, by opening the channel if it must", options, () => run(`${tagged}
  const fresh = message(NEWS, 99, "Just in"); models[NEWS].history.push(fresh); models[NEWS].unreadCount = 1; emit("chat.new_message", fresh); await until(() => titles()[0] === "Just in" && !models[NEWS].unreadCount, "cleared while reading"); check(count() === "4 unread stories", count());
  key("Escape"); markWorks = false; models[NEWS].unreadCount = 2; press(row(NEWS)); await until(() => !models[NEWS].unreadCount, "cleared by opening", 8000); await wait(2500);
  check(host() && document.activeElement === host() && active === NEWS, "reader lost"); check(logs.some(line => line.includes("cleared count=true by=opening, channel")), "log"); check(count() === "4 unread stories", "marks changed");
`));

test("a backlog only WhatsApp knows of comes in before its count goes", options, () => run(`
  models[NEWS].history = []; for (let n = 1; n <= 700; n++) models[NEWS].history.push(message(NEWS, 1000 + n, "Item " + n, { t: Math.floor(NOW / 1000) - 90000 + n })); models[NEWS].unreadCount = 5;
  ${tagged}
  check(count() === "5 unread stories", count()); byLabel("Mark as read", ui().querySelector(".row")).click(); await until(() => count() === "4 unread stories", "one read"); key("Escape");
  models[NEWS].unreadCount = 600; press(row(NEWS)); await until(() => ui() && count() === "524 unread stories", "backlog", 8000); check(!models[NEWS].unreadCount || await wait(1000) || !models[NEWS].unreadCount, "count left");
`));

test("Mark all read is labelled in a narrow window", options, () => run(`${tagged}
  const label = byLabel("Mark all read").querySelector("span"); ui().querySelector(".wr").style.width = "440px"; await wait(); check(label.offsetWidth > 60, "label hidden"); const box = byLabel("Mark all read").getBoundingClientRect(); check(box.right <= ui().querySelector(".wr").getBoundingClientRect().right, "cut off");
`));

test("channel posts WhatsApp does not announce still reach the open reader", options, () => run(`${tagged}
  await wait(3000); const post = (n, text, at) => { const fresh = message(NEWS, n, text, { t: at }); models[NEWS].history.push(fresh); return fresh; }, now = Math.floor(NOW / 1000);
  post(99, "Unannounced", now); models[NEWS].t = now; await until(() => titles()[0] === "Unannounced", "by its time", 8000); check(logs.some(line => line.includes("noticed channel stories=1")), "log");
  models[NEWS].t = now + 10; await wait(4000); post(98, "Slow to arrive", now + 10); await until(() => titles()[0] === "Slow to arrive", "after a wait", 12000);
  post(97, "Only counted", now + 20); models[NEWS].unreadCount = 1; await until(() => titles()[0] === "Only counted" && !models[NEWS].unreadCount, "by its count", 8000);
  post(96, "Silent", now + 30); const clock = Date.now; Date.now = () => clock() + 61000; await until(() => titles()[0] === "Silent", "once a minute", 8000);
`));

test("announced messages do not make the history be read again", options, () => run(`${tagged}
  await wait(3000); const reads = () => logs.filter(line => line.includes("read channel")).length, before = reads(), t = Math.floor(NOW / 1000);
  const fresh = message(NEWS, 99, "Live", { t }); models[NEWS].history.push(fresh); models[NEWS].t = t; emit("chat.new_message", fresh); await until(() => titles()[0] === "Live", "story"); await wait(6000); check(reads() === before, "read again");
`));

test("losing the account for a moment while a page loads does not stop new stories", options, () => run(`${tagged}
  await wait(3000); delayReply = request => request.action === "list" ? 800 : 0; byText("All").click(); await wait(100); const old = who; who = ""; await wait(1000); who = old; delayReply = () => 0;
  const fresh = message(NEWS, 99, "After the gap", { t: Math.floor(NOW / 1000) }); models[NEWS].history.push(fresh); emit("chat.new_message", fresh); await until(() => titles()[0] === "After the gap", "story", 8000);
`));

test("new stories out of sight are announced, and one click shows them unread", options, () => run(`${expanded}
  await wait(3000); const pill = () => ui().querySelector(".fresh"), at = text => [...ui().querySelectorAll(".row")].find(item => item.querySelector(".t").textContent === text);
  const seen = text => { const row = at(text).getBoundingClientRect(), box = list().getBoundingClientRect(); return row.bottom > box.top && row.top < box.bottom; };
  const arrive = (n, text) => { const fresh = message(NEWS, n, text, { t: Math.floor(NOW / 1000) + n }); models[NEWS].history.push(fresh); emit("chat.new_message", fresh); };
  check(pill().hidden, "shown early"); arrive(90, "At the top"); await until(() => at("At the top"), "first"); check(pill().hidden && seen("At the top"), "not simply shown at the top");
  await past(9); await wait(900); arrive(91, "One"); arrive(92, "Two"); await until(() => !pill().hidden && pill().textContent === "2 new stories", "pill: " + pill().textContent);
  pill().click(); await wait(900); check(list().scrollTop === 0 && pill().hidden && seen("Two"), "not at the top"); check(!at("One").matches(".read") && !at("Two").matches(".read"), "marked read by the jump");
  byText("Newest first").click(); await until(() => byText("Oldest first") && ui().querySelector(".row .t").textContent !== "Two", "oldest first"); await wait(900); check(pill().hidden, "kept after sorting"); const before = count();
  arrive(93, "Three"); await until(() => !pill().hidden && pill().textContent === "1 new story", "pill at the end"); check(!seen("Three"), "already in sight");
  pill().click(); await wait(900); check(seen("Three") && pill().hidden && !at("Three").matches(".read"), "not shown"); check(parseInt(count()) === parseInt(before) + 1, "marked read by the jump " + before + " " + count());
`));

test("a video WhatsApp already has shows its first frame, and nothing is downloaded for one it does not have", options, () => run(`
  const tiny = document.createElement("canvas"); tiny.width = tiny.height = 24; tiny.getContext("2d").fillRect(0, 0, 24, 24); const small = tiny.toDataURL("image/jpeg").split(",")[1];
  // A red video, 320 by 180.
  const bytes = Uint8Array.from(atob("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALDEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEfTbuMU6uEHFO7a1OsggKt7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiEB5AAAAAAAAFlSua8KuAQAAAAAAADnXgQFzxYiRc3YLPKTMY5yBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgirCCAUC6gbSagQISVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjAuMTYuMTAwc3PWY8CLY8WIkXN2CzykzGNnyKFFo4dFTkNPREVSRIeUTGF2YzYwLjMxLjEwMiBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjQwMDAwMDAwMAAfQ7Z1QQfngQCjQKSBAACA0A8AnQEqQAG0AABHCIWFiIWEiAICAnWqA/gD+gIGtqT3BoFkn2vbmyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eycuAP79bvP/45k3MMT/jm3/8WE8DijI//FRAKOdgQBkALECAAEQEAAYABhYL/QACIAEM1+tck+VgACjnYEAyACxAgABEBAAGAAYWC/0AAiABDNfrXJPlYAAo52BASwAsQIAARAQABgAGFgv9AAIgAQzX61yT5WAABxTu2uRu4+zgQC3iveBAfGCAaDwgQM="), letter => letter.charCodeAt(0));
  const film = (n, name, mediaData) => message(NEWS, n, small, { type: "video", caption: name, mediaData: { mimetype: "video/webm", ...mediaData } });
  let downloads = 0; const asked = []; WPP.chat.downloadMedia = async () => { downloads++; throw new Error("no"); };
  WPP.whatsapp.LruMediaStore = { get: async hash => { asked.push(hash); return hash === "stored" ? bytes.buffer : hash === "broken" ? new ArrayBuffer(50) : undefined; } };
  models[NEWS].history = [film(5, "Stored", { filehash: "stored" }), film(4, "Broken", { filehash: "broken" }), film(3, "Missing", { filehash: "missing" }), film(2, "Open", { mediaBlob: { forceToBlob: () => new Blob([bytes], { type: "video/webm" }) } })]; models[NEWS].unreadCount = 4;
  ${tagged}
  // The page's clock here runs ahead of the video decoder. Keep the two together.
  const slow = setInterval(() => { for (let n = 0, x = 0; n < 2e7; n++) x += n % 7; }, 20);
  const pic = name => [...ui().querySelectorAll(".row")].find(item => item.querySelector(".t").textContent === name).querySelector(".pic img");
  for (const name of ["Stored", "Open"]) await until(() => pic(name) && pic(name).naturalWidth === 320, name, 8000);
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1; const ink = canvas.getContext("2d"); ink.drawImage(pic("Stored"), 0, 0, 1, 1); const [red, green] = ink.getImageData(0, 0, 1, 1).data; check(red > 200 && green < 60, "not the frame: " + red + " " + green);
  await until(() => asked.includes("broken") && asked.includes("missing"), "asked"); await wait(500);
  for (const name of ["Broken", "Missing"]) check(pic(name).naturalWidth === 24, name + " lost its picture"); check(!downloads, "downloaded");
  [...ui().querySelectorAll(".row")][0].querySelector(".open").click(); await until(() => ui().querySelector("article .pic img") && ui().querySelector("article .pic img").naturalWidth === 320, "story page"); check(ui().querySelector("article .pic button.badge"), "play button"); clearInterval(slow);
`));

test("a playing video pops out into the app's own window, also from the engine's button", options, () => run(`
  const popped = []; let opens = true; window.__wrVideoPopoutPlay = async (blob, state) => { popped.push({ blob, ...state }); return opens; };
  WPP.chat.downloadMedia = async () => new Blob(["film"], { type: "video/webm" });
  models[NEWS].history = [message(NEWS, 5, "", { type: "video", caption: "Film" })]; models[NEWS].unreadCount = 1;
  ${tagged}
  ui().querySelector(".row .open").click(); await until(() => ui().querySelector("article .pic button.badge"), "story page");
  check(!byLabel("Open in separate window"), "pop-out offered before playing");
  ui().querySelector("article .pic button.badge").click(); await until(() => ui().querySelector("article video"), "player");
  const player = ui().querySelector("article video"); let playing = true;
  Object.defineProperty(player, "paused", { get: () => !playing }); player.pause = () => { playing = false; }; player.volume = 0.4; player.playbackRate = 1.5;
  byLabel("Open in separate window").click(); await wait();
  check(popped.length === 1 && popped[0].blob.size === 4 && popped[0].volume === 0.4 && popped[0].rate === 1.5 && popped[0].paused === false && !playing, "button: " + JSON.stringify(popped));
  playing = true; player.dispatchEvent(new Event("enterpictureinpicture")); await wait(); check(popped.length === 2 && popped[1].paused === false && !playing, "engine button");
  playing = true; const modes = []; player.webkitSetPresentationMode = mode => { modes.push(mode); player.webkitPresentationMode = mode; player.dispatchEvent(new Event("webkitpresentationmodechanged")); };
  player.webkitSetPresentationMode("picture-in-picture"); await wait(); check(popped.length === 3 && popped[2].paused === false && !playing, "Safari button");
  player.dispatchEvent(new Event("enterpictureinpicture")); await wait(); check(popped.length === 3 && modes.join() === "picture-in-picture,inline", "one press popped out twice: " + popped.length + " " + modes);
  playing = true; player.webkitSetPresentationMode("picture-in-picture"); player.dispatchEvent(new Event("enterpictureinpicture")); await wait(); check(popped.length === 4 && popped[3].paused === false, "second press");
  playing = true; opens = false; byLabel("Open in separate window").click(); await wait(); check(playing, "stopped although no window opened");
`));

test("with the setting on, videos of a modest size are downloaded for their first frame", options, () => run(`
  const tiny = document.createElement("canvas"); tiny.width = tiny.height = 24; const small = tiny.toDataURL("image/jpeg").split(",")[1], bytes = Uint8Array.from(atob("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAALDEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEfTbuMU6uEHFO7a1OsggKt7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiEB5AAAAAAAAFlSua8KuAQAAAAAAADnXgQFzxYiRc3YLPKTMY5yBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgirCCAUC6gbSagQISVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjAuMTYuMTAwc3PWY8CLY8WIkXN2CzykzGNnyKFFo4dFTkNPREVSRIeUTGF2YzYwLjMxLjEwMiBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjQwMDAwMDAwMAAfQ7Z1QQfngQCjQKSBAACA0A8AnQEqQAG0AABHCIWFiIWEiAICAnWqA/gD+gIGtqT3BoFkn2vbmyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eyc4eycuAP79bvP/45k3MMT/jm3/8WE8DijI//FRAKOdgQBkALECAAEQEAAYABhYL/QACIAEM1+tck+VgACjnYEAyACxAgABEBAAGAAYWC/0AAiABDNfrXJPlYAAo52BASwAsQIAARAQABgAGFgv9AAIgAQzX61yT5WAABxTu2uRu4+zgQC3iveBAfGCAaDwgQM="), letter => letter.charCodeAt(0));
  const film = (n, name, size, more = {}) => message(NEWS, n, small, { type: "video", caption: name, size, mediaData: { mimetype: "video/webm", filehash: name }, ...more }), downloaded = [];
  WPP.whatsapp.LruMediaStore = { get: async () => undefined }; WPP.chat.downloadMedia = async id => { downloaded.push(find(id).caption); return new Blob([bytes], { type: "video/webm" }); };
  models[NEWS].history = [film(90, "Small", 5e6), film(89, "Large", 17 * 1048576), film(88, "Unknown", undefined)]; for (let n = 1; n <= 25; n++) models[NEWS].history.push(message(NEWS, n, "Item " + n)); models[NEWS].history.push(film(0, "Far away", 5e6)); models[NEWS].unreadCount = 29;
  ${tagged}
  const slow = setInterval(() => { for (let n = 0, x = 0; n < 2e7; n++) x += n % 7; }, 20);
  const pic = name => [...ui().querySelectorAll(".row")].find(item => item.querySelector(".t").textContent === name).querySelector(".pic img");
  await until(() => pic("Small") && pic("Large") && pic("Unknown"), "small pictures"); await wait(1000); check(!downloaded.length, "downloaded while off");
  window.__wrNewsPrefs(true); await until(() => pic("Small").naturalWidth === 320, "frame", 8000); await wait(500);
  check(downloaded.join() === "Small", "downloaded " + downloaded); check(pic("Large").naturalWidth === 24 && pic("Unknown").naturalWidth === 24, "small ones kept");
  // Nothing is tried in a hidden page, and it is made up for afterwards.
  const hide = hidden => { Object.defineProperty(document, "hidden", { value: hidden, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); };
  const list = ui().querySelector(".scroll"); hide(true); list.scrollTop = list.scrollHeight; await wait(1500); check(downloaded.join() === "Small", "downloaded while hidden");
  hide(false); await until(() => pic("Far away") && pic("Far away").naturalWidth === 320, "frame after hiding", 8000); clearInterval(slow);
`));

test("right-click marks every story down to this one, in the order on screen", options, () => run(`
  models[NEWS].history = []; for (let n = 1; n <= 8; n++) models[NEWS].history.push(message(NEWS, n, "Item " + n)); models[NEWS].unreadCount = 8;
  ${tagged}
  const at = text => [...ui().querySelectorAll(".row")].find(item => item.querySelector(".t").textContent === text), read = () => [...ui().querySelectorAll(".row.read .t")].map(item => item.textContent).join();
  const menu = () => ui().querySelector(".menu.here"), right = text => { const box = at(text).getBoundingClientRect(); const event = new MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true, clientX: box.right - 5, clientY: box.top + 5 }); at(text).querySelector(".t").dispatchEvent(event); return event; };
  check(right("Item 6").defaultPrevented && menu().textContent === "Mark all as read until here", "menu"); const box = menu().getBoundingClientRect(), frame = ui().querySelector(".wr").getBoundingClientRect(); check(box.right <= frame.right && box.bottom <= frame.bottom, "cut off");
  key("Escape"); check(!menu() && host(), "Escape"); right("Item 6"); const fresh = message(NEWS, 99, "Just in"); models[NEWS].history.push(fresh); emit("chat.new_message", fresh); await until(() => at("Just in"), "new story");
  check(menu(), "closed by a new story"); menu().querySelector("button").click(); await until(() => count() === "6 unread stories", "marked: " + count()); check(read() === "Item 8,Item 7,Item 6", "read " + read()); check(!menu(), "menu stayed"); check(toastText().includes("3 stories marked as read"), toastText());
  [...document.querySelectorAll("#__whatrust_news_toast button")][0].click(); await until(() => count() === "9 unread stories" && !read(), "undo");
  byLabel("Titles only").click(); await until(() => ui().querySelector(".titles"), "titles"); byText("Newest first").click(); await until(() => titles()[0] === "Item 1", "oldest first");
  right("Item 2"); menu().querySelector("button").click(); await until(() => count() === "7 unread stories", "oldest"); check(read() === "Item 1,Item 2", "read " + read());
  right("Item 1"); check(menu().querySelector("button").disabled, "nothing to mark"); at("Item 5").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, composed: true })); check(!menu(), "outside press");
  failNext = "mark"; right("Item 4"); menu().querySelector("button").click(); await until(() => toastText().includes("Could not save"), "failure"); check(read() === "Item 1,Item 2" && count() === "7 unread stories", "not undone");
  byLabel("Cards").click(); await until(() => ui().querySelector(".cards"), "cards"); right("Item 5"); check(!menu(), "menu in cards");
`));

test("a photo opens full size from the lists and from a story, and zooms", options, () => run(`
  const shape = (w, h) => { const canvas = document.createElement("canvas"); canvas.width = w; canvas.height = h; canvas.getContext("2d").fillRect(0, 0, w, h); return canvas.toDataURL("image/jpeg"); };
  let block = null; const real = WPP.chat.downloadMedia; WPP.chat.downloadMedia = async id => { if (block) await block; return real(id); };
  models[NEWS].history.push(message(NEWS, 60, shape(96, 64), { type: "image", caption: "Big photo", picture: shape(2400, 1600) }), message(NEWS, 61, "", { type: "image", caption: "Gone photo", picture: "data:text/plain,x" }));
  models[NEWS].unreadCount = 2; ${tagged}
  const viewer = () => { const node = document.getElementById("__whatrust_news_photo"); return node && node.shadowRoot; }, img = () => viewer().querySelector("img"), stage = () => viewer().querySelector(".stage");
  const box = () => img().getBoundingClientRect(), room = () => stage().getBoundingClientRect(), level = () => viewer().querySelector("output").textContent;
  const point = (type, x, y, more = {}) => stage().dispatchEvent(new PointerEvent(type, { pointerId: 1, button: 0, clientX: x, clientY: y, bubbles: true, composed: true, cancelable: true, ...more }));
  const tap = (x, y) => { point("pointerdown", x, y); point("pointerup", x, y); }, near = (a, b, what) => check(Math.abs(a - b) < 2, what + " " + a + " is not " + b), still = () => wait();
  // Movement does not run on the clock these tests use.
  const calm = () => { img().style.transition = "none"; };
  const photo = name => [...ui().querySelectorAll(".row")].find(row => row.querySelector(".t").textContent === name).querySelector(".pic");
  let let_go; block = new Promise(done => { let_go = done; });
  photo("Big photo").click(); check(viewer() && !ui().querySelector(".story"), "the story opened instead"); await until(() => !viewer().querySelector(".note").hidden, "no word on loading");
  let_go(); block = null; await until(() => img().naturalWidth === 2400, "full size"); check(viewer().querySelector(".note").hidden, "still loading"); check(count() === "2 unread stories", "looking at a photo marked it read"); calm();
  near(box().height, room().height, "fits"); check(box().width <= room().width + 1 && byLabel("Zoom out", viewer()).disabled, "whole photo");
  const x = box().left + box().width * .25, y = box().top + box().height * .5, spot = () => (x - box().left) / box().width; tap(x, y); await still();
  check(box().width > room().width, "click did not zoom"); near(spot() * 100, 25, "zoomed elsewhere");
  const from = box().left; point("pointerdown", 600, 400); point("pointermove", 500, 380); point("pointerup", 500, 380); near(box().left, from - 100, "drag"); check(box().width > room().width, "a drag counted as a click");
  point("pointerdown", 600, 400); point("pointermove", 9000, 9000); point("pointerup", 9000, 9000); near(box().left, room().left, "dragged past the edge"); check(viewer(), "a drag closed it");
  const wheel = more => { const event = new WheelEvent("wheel", { clientX: 600, clientY: 400, bubbles: true, composed: true, cancelable: true, ...more }); stage().dispatchEvent(event); return event.defaultPrevented; };
  check(wheel({ deltaX: 30 }), "wheel reached the page"); near(box().left, room().left - 30, "wheel pan"); tap(600, 400); await still(); near(box().height, room().height, "second click");
  const wide = box().width; wheel({ deltaY: -30, ctrlKey: true }); check(box().width > wide * 1.2, "pinch"); const pinch = new Event("gesturechange", { bubbles: true, composed: true, cancelable: true }); Object.assign(pinch, { scale: 2, clientX: 600, clientY: 400 });
  stage().dispatchEvent(new Event("gesturestart", { bubbles: true, composed: true, cancelable: true })); const was = box().width; stage().dispatchEvent(pinch); near(box().width, was * 2, "Safari pinch");
  key("0"); await still(); near(box().height, room().height, "0"); const small = level(); byLabel("Zoom in", viewer()).click(); await still(); check(level() !== small && box().width > wide * 1.4, "button"); for (let i = 0; i < 12; i++) key("+"); await still(); check(byLabel("Zoom in", viewer()).disabled && level() === "400%", "limit " + level());
  key("j"); check(!ui().querySelector(".story"), "a key reached the reader"); key("Escape"); check(!viewer() && host(), "Escape");
  photo("Big photo").click(); await until(() => img().naturalWidth === 2400, "again"); tap(room().left + 3, room().top + 3); await until(() => !viewer(), "click beside it"); check(host() && !ui().querySelector(".story"), "that click went on");
  photo("Gone photo").click(); await until(() => viewer().querySelector(".note").textContent.includes("no longer available"), "missing photo"); byLabel("Close", viewer()).click(); check(!viewer(), "close button");
  byLabel("Cards").click(); await until(() => ui().querySelector(".cards"), "cards"); photo("Big photo").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, composed: true })); check(viewer(), "cards"); key("Escape");
  [...ui().querySelectorAll(".row .t")].find(node => node.textContent === "Big photo").click(); await until(() => ui().querySelector(".story"), "the title opens the story"); ui().querySelector(".story .pic").click(); check(viewer(), "from a story"); await until(() => img().naturalWidth === 2400, "story photo");
  key("Escape"); check(!viewer() && ui().querySelector(".story"), "Escape closed the story too");
`));

// Posts in the order they arrive, a second apart, newer than all that is there.
const arrive = `
  const away = async () => { key("Escape"); press(row(FRIEND)); await wait(300); };
  const arrive = (from, to) => { for (let n = from; n <= to; n++) models[NEWS].history.push(message(NEWS, n, "Post " + n, { t: Math.floor(NOW / 1000) - 5000 + n })); models[NEWS].unreadCount = 0; };
  const stored = () => saved[who][NEWS].items.filter(item => item.text.startsWith("Post")).length;`;

test("the list of read stories stops asking for history that has none", options, () => run(`
  models[NEWS].history.length = 0; for (let n = 1; n <= 20; n++) models[NEWS].history.push(message(NEWS, n, "Story number " + n)); models[NEWS].unreadCount = 20; ${tagged}
  ui().querySelector(".row .t").click(); await until(() => count() === "19 unread stories", "opened"); key("Escape"); await wait(1500);
  const before = historyReads; byText("Read").click(); await until(() => titles().join() === "Story number 20", "read list"); await wait(3000);
  check(historyReads - before < 10, "asked " + (historyReads - before) + " times"); check(!ui().querySelector(".wait:not([hidden])"), "still loading");
`));

test("the list of read stories reaches past unread ones to older read ones", options, () => run(`
  models[NEWS].history.length = 0; for (let n = 1; n <= 400; n++) models[NEWS].history.push(message(NEWS, n, "Story number " + n, { t: Math.floor(NOW / 1000) - 5000 + n })); models[NEWS].unreadCount = 200; ${tagged}
  const items = saved[who][NEWS].items; items.splice(0, items.length, ...items.filter(item => !item.read)); ui().querySelector(".row .t").click(); await until(() => count() === "199 unread stories", "opened"); key("Escape");
  byText("Read").click(); await until(() => titles().includes("Story number 200"), "older ones", 8000);
`));

test("the list of read stories reaches past a thousand unread ones", options, () => run(`
  models[NEWS].history.length = 0; for (let n = 1; n <= 1200; n++) models[NEWS].history.push(message(NEWS, n, "Story number " + n, { t: Math.floor(NOW / 1000) - 5000 + n })); models[NEWS].unreadCount = 1000; ${tagged}
  const items = saved[who][NEWS].items; items.splice(0, items.length, ...items.filter(item => !item.read)); ui().querySelector(".row .t").click(); await until(() => count() === "999 unread stories", "opened"); key("Escape");
  byText("Read").click(); await until(() => titles().includes("Story number 200"), "older ones", 12000);
`));

test("a message that arrived late does not end the list of all stories", options, () => run(`
  models[NEWS].history.length = 0; for (let n = 1; n <= 400; n++) models[NEWS].history.push(message(NEWS, n, "Story number " + n, { t: Math.floor(NOW / 1000) - 5000 + n })); models[NEWS].history.splice(-20, 0, message(NEWS, 999, "Late", { t: Math.floor(NOW / 1000) - 900000 })); models[NEWS].unreadCount = 3; ${tagged}
  byText("All").click(); for (let i = 0; i < 100 && titles().length < 401; i++) { await wait(150); const list = ui().querySelector(".scroll"); list.scrollTop = list.scrollHeight; list.dispatchEvent(new Event("scroll")); }
  const { view } = window.__wrNewsApi.state(); check(titles().length === 401, "shown " + titles().length); check(titles().at(-1) === "Late" && view.items.every((item, at) => !at || view.items[at - 1].sent_at >= item.sent_at), "wrong order");
`));

test("a message that arrives late does not hide the posts around it", options, () => run(`${arrive}${tagged}
  await away(); arrive(200, 399); models[NEWS].history.splice(-20, 0, message(NEWS, 999, "Late", { t: Math.floor(NOW / 1000) - 900000 }));
  press(row(NEWS)); await until(() => stored() === 200, "all of them", 9000);
`));

test("a long absence from a busy chat leaves no gap", options, () => run(`${arrive}${tagged}
  await away(); arrive(200, 1699); press(row(NEWS)); await until(() => stored() === 1500, "all of them", 15000);
`));

test("a chat read as news again gets what was sent in between", options, () => run(`${arrive}${tagged}
  await away(); saved[who][NEWS].tagged = false; window.__wrNewsApi.state().chats.delete(NEWS); arrive(200, 699);
  await window.__wrNews.start(NEWS); await until(() => stored() === 500, "all of them", 9000); check(count() === "3 unread stories", "older ones came in unread: " + count());
`));

test("the photo view follows the blur chosen for messages, and the reader says when a video plays", options, () => run(`
  models[NEWS].history.push(message(NEWS, 60, "", { type: "image", caption: "A photo" }), message(NEWS, 61, "", { type: "video", caption: "A video" })); models[NEWS].unreadCount = 2; ${tagged}
  document.documentElement.style.setProperty("--wr-transcript-preview-filter", "blur(5px)");
  ui().querySelector(".pic.photo").click(); const shown = document.getElementById("__whatrust_news_photo").shadowRoot; for (const part of [".top b", ".stage img"]) check(getComputedStyle(shown.querySelector(part)).filter === "blur(5px)", part);
  key("Escape"); check(window.__wrNewsPlaying() === false, "nothing plays"); const video = document.createElement("video"); Object.defineProperty(video, "paused", { get: () => false }); ui().querySelector(".scroll").append(video); check(window.__wrNewsPlaying() === true, "a video"); video.muted = true; check(!window.__wrNewsPlaying(), "a silent one"); key("Escape"); check(!window.__wrNewsPlaying(), "closed");
`));

test("a video's picture still opens its story", options, () => run(`
  models[NEWS].history.push(message(NEWS, 60, "", { type: "video", caption: "A video" })); models[NEWS].unreadCount = 1; ${tagged}
  ui().querySelector(".row .pic").click(); check(ui().querySelector(".story") && !document.getElementById("__whatrust_news_photo"), "no story");
`));

/* Sound does not run on the clock these tests use, so a stand-in player moves
 * only when told to. */
const player = `
  let sound = null; const proto = HTMLAudioElement.prototype, state = new WeakMap(), of = node => { if (!state.has(node)) state.set(node, { at: 0, long: 0, paused: true, url: "" }); return state.get(node); };
  const fire = (node, name) => node.dispatchEvent(new Event(name));
  Object.defineProperties(proto, { paused: { get() { return of(this).paused; } }, ended: { get() { return of(this).long > 0 && of(this).at >= of(this).long; } }, seeking: { get: () => false },
    currentTime: { get() { return of(this).at; }, set(value) { of(this).at = Math.min(value, of(this).long); setTimeout(() => fire(this, "timeupdate"), 0); } },
    src: { get() { return of(this).url; }, set(value) { sound = this; Object.assign(of(this), { url: value, at: 0, long: 0 }); this.setAttribute("data-src", value); fetch(value).then(reply => reply.arrayBuffer()).then(file => { of(this).long = (file.byteLength - 44) / 200; fire(this, "loadedmetadata"); }); } } });
  proto.play = async function () { const mine = of(this); if (mine.long && mine.at >= mine.long) mine.at = 0; if (mine.paused) { mine.paused = false; fire(this, "play"); } }; proto.pause = function () { const mine = of(this); if (!mine.paused) { mine.paused = true; fire(this, "pause"); } }; proto.load = function () {};
  const forward = seconds => { const mine = of(sound); if (mine.paused) throw new Error("not playing"); mine.at = Math.min(mine.long, mine.at + seconds); fire(sound, "timeupdate"); if (mine.at >= mine.long) { mine.paused = true; fire(sound, "ended"); } };
  const session = {}, handlers = {}; Object.defineProperty(navigator, "mediaSession", { value: { setActionHandler: (name, run) => { handlers[name] = run; }, setPositionState: value => { session.place = value; }, set metadata(value) { session.data = value; }, set playbackState(value) { session.state = value; } } });
  window.MediaMetadata = class { constructor(values) { Object.assign(this, values); } };
  const bar = () => ui().querySelector(".ear"), track = () => bar().querySelector(".track").textContent, playing = () => sound && !of(sound).paused && of(sound).long > 0;
  const near = (a, b, what) => check(Math.abs(a - b) < 0.2, what + ": " + a + " is not " + b);
  // To the end of the story, through each part as it is ready.
  const over = done => until(() => { if (done()) return true; if (playing()) forward(999); return false; }, "the end");
  const openRow = text => [...ui().querySelectorAll(".row .t")].find(node => node.textContent === text).click();`;

test("a story is read aloud, and the next one follows and is marked read", options, () => run(`${player}${tagged}
  openRow("Story number 6"); await until(() => count() === "2 unread stories", "opened"); byText("Listen").click(); await until(playing, "no sound"); await until(() => byText("Pause"), "button");
  check(calls.speak[0][0] === "ava" && calls.speak[0][1] === "Story number 6.", "read " + JSON.stringify(calls.speak[0])); await until(() => calls.speak.length === 2 && session.place.duration > 6, "the text"); check(calls.speak[1][1] === "Details of story 6 with more words.", "read " + JSON.stringify(calls.speak[1])); check(calls.interrupt[0] === "begin", "other players not paused first");
  check(track() === "Story number 6" && session.data.title === "Story number 6" && session.data.artist === "Harbor City News" && session.state === "playing", "media controls " + JSON.stringify(session));
  const headline = calls.speak[0][1].length / 10, long = headline + 0.6 + calls.speak[1][1].length / 10 + 0.8; near(of(sound).long, headline + 0.6, "pause after the headline"); near(session.place.duration, long, "pauses"); forward(9); await until(() => playing() && of(sound).long > headline + 1, "text after the headline"); near(of(sound).long, long, "length"); handlers.seekto({ seekTime: 0 }); forward(2); near(session.place.position, 2, "position"); byLabel("Forward 15 seconds").click(); near(sound.currentTime, Math.min(long, 17) , "forward"); if (!playing() || sound.ended) byLabel("Back 15 seconds").click(); 
  byLabel("Back 15 seconds").click(); near(sound.currentTime, 0, "back"); byText("Pause").click(); check(!playing() && calls.interrupt.at(-1) === "pause" && byText("Resume"), "pause"); handlers.play(); await until(playing, "media key");
  byLabel("Next story", bar()).click(); await until(() => track() === "Story number 5" && playing(), "next"); check(ui().querySelector(".story h2").textContent === "Story number 5" && count() === "1 unread story", "the page did not follow, or it was not marked read");
  await over(() => byLabel("Play", bar())); await wait(100); check(!playing() && track() === "Story number 5" && calls.interrupt.at(-1) === "end", "went on without being asked");
  const auto = bar().querySelector("input[type=checkbox]"); auto.click(); await until(() => speech.prefs.auto_next, "saved"); byLabel("Play", bar()).click(); await until(playing, "again"); near(sound.currentTime, 0, "from the start");
  await over(() => track() === "Story number 4"); await until(playing, "auto"); check(count() === "No unread stories", count()); handlers.previoustrack(); await until(() => track() === "Story number 5" && playing(), "previous");
  byText("Stories").click(); await until(() => !ui().querySelector(".story"), "list"); check(playing() && bar(), "going back stopped it"); handlers.nexttrack(); await until(() => track() === "Story number 4" && playing(), "from the list"); check(!ui().querySelector(".story"), "a story opened by itself");
  handlers.nexttrack(); await until(() => toastText().includes("No more stories") || track() !== "Story number 4", "end"); 
  window.__wrNewsPause(); check(!playing(), "a WhatsApp message did not pause it"); const muted = sound.muted; byLabel("Stop listening").click(); check(!muted, "muted while reading"); check(!bar() && handlers.play === null && session.data === null && sound.muted, "stop"); key("Escape"); check(!host(), "closed");
`));

test("a long story starts before all of it is ready and can be moved through", options, () => run(`${player}
  models[NEWS].history.push(message(NEWS, 60, "Long read 📰\\n" + Array.from({ length: 40 }, (_, n) => "Sentence " + n + " of *this* long story goes on for a while, see https://example.com/" + n + " or t.me/news" + n + " for more.").join(" ") + "\\nRead more: https://example.com/all\\nFrom CNN.com, and/or others.")); models[NEWS].unreadCount = 1; speech.delay = 400; ${tagged}
  openRow("Long read 📰"); await until(() => byText("Listen"), "button"); byText("Listen").click(); await until(() => bar().textContent.includes("Getting ready"), "no word on waiting"); await until(playing, "sound"); const first = of(sound).long; check(calls.speak.length < 5 && first < 40, "waited for all of it: " + first);
  check(!calls.speak.some(([, text]) => /https|t\\.me|\\*|📰/.test(text)), "read " + calls.speak[0][1]); check(session.place.duration > first * 2, "length so far only");
  forward(first); await until(() => playing() && of(sound).long > first, "stopped at the end of the first part", 8000); check(sound.currentTime >= first - 0.1, "started over"); await until(() => calls.speak.length >= 5, "the rest", 8000); await wait(900);
  check(calls.speak.at(-1)[1].endsWith("\\nFrom CNN.com, and/or others.") && !calls.speak.some(([, text]) => text.includes("Read more")), "end " + calls.speak.at(-1)[1].slice(-90)); const words = calls.speak.map(([, text]) => text).join("").length / 10 + 1.4; near(session.place.duration, words, "whole length"); handlers.seekto({ seekTime: words - 5 }); await until(() => Math.abs(sound.currentTime - words + 5) < 0.2, "seek to the end"); handlers.seekbackward({}); near(sound.currentTime, words - 20, "15 back");
  const speed = bar().querySelector("select[aria-label=Speed]"); speed.value = "1.5"; speed.dispatchEvent(new Event("change")); check(sound.playbackRate === 1.5 && speech.prefs.rate === 1.5, "speed");
  const voice = bar().querySelector("select[aria-label=Voice]"); check(voice.options[0].textContent === "Ava (Premium)", "voices"); voice.value = "sam"; voice.dispatchEvent(new Event("change")); await until(() => calls.speak.at(-1)[0] === "sam" && playing(), "voice"); check(speech.prefs.voices.en === "sam" && sound.playbackRate === 1.5, "choices");
`));

test("choices made while a story gets ready are kept, and the next story is made ahead", options, () => run(`${player}
  speech.prefs.voices = { he: "carmit" }; speech.delay = 600; ${tagged}
  openRow("Story number 6"); await until(() => byText("Listen"), "button"); byText("Listen").click(); await until(bar, "player"); const auto = bar().querySelector("input[type=checkbox]"); auto.click(); await until(playing, "sound");
  check(auto.checked && speech.prefs.auto_next && speech.prefs.voices.he === "carmit", "choice lost " + JSON.stringify(speech.prefs)); await until(() => calls.speak.length === 3 && calls.speak[2][1] === "Story number 5.", "next story not made ahead", 3000);
  await wait(800); await over(() => track() === "Story number 5"); await until(playing, "a wait between stories", 300); auto.click(); await wait(1500); check(calls.speak.length === 4, "made ahead without need"); auto.click(); await until(() => calls.speak.length === 5, "not made ahead after choosing it", 300);
`));

test("a story that cannot be read says why", options, () => run(`${player}
  models[NEWS].history.push(message(NEWS, 60, "חדשות הערב מירושלים"), message(NEWS, 61, "", { type: "image" })); models[NEWS].unreadCount = 3; ${tagged}
  openRow("Photo"); await until(() => ui().querySelector(".story"), "photo"); check(!byText("Listen"), "nothing to read"); byText("Stories").click();
  openRow("חדשות הערב מירושלים"); byText("Listen").click(); await until(() => toastText().includes("no voice for this story"), "no voice"); check(byLabel("Play", bar()), "still playing"); speech.voices.he = [{ id: "carmit", name: "Carmit", lang: "he-IL", quality: 1 }];
  byLabel("Play", bar()).click(); await until(playing, "after installing one"); check(calls.speak.at(-1)[0] === "carmit", "voice"); speech.fail = true; byLabel("Next story", bar()).click(); await until(() => toastText().includes("Could not read"), "failure"); check(!playing() && calls.interrupt.at(-1) === "end", "after a failure");
`));

test("moving to the next story in the expanded list leaves the ones in between unread", options, () => run(`${player}
  models[NEWS].history.length = 0; for (let n = 1; n <= 15; n++) models[NEWS].history.push(message(NEWS, n, "Story number " + n + "\\n" + "Long words here. ".repeat(60))); models[NEWS].unreadCount = 15; ${tagged}
  byLabel("Expanded").click(); await until(() => ui().querySelector(".expanded"), "expanded"); await wait(300); const rows = ui().querySelectorAll(".row"), page = ui().querySelector(".scroll");
  rows[9].querySelector("[data-listen]").click(); await until(playing, "sound"); page.scrollTop = 0; await wait(600); const before = count(); check(before === "14 unread stories", before);
  byLabel("Next story", bar()).click(); await until(() => track() === "Story number 5", "next"); await wait(1500); const unread = saved[who][NEWS].items.filter(item => !item.read).length; check(unread === 13, "skipped ones were marked, unread: " + unread);
`));

test("rewinding while the next part gets ready keeps the place", options, () => run(`${player}
  models[NEWS].history.push(message(NEWS, 60, "Long\\n" + "This is one sentence of a long story. ".repeat(60))); models[NEWS].unreadCount = 1; speech.delay = 2500; ${tagged}
  openRow("Long"); await until(() => byText("Listen"), "button"); byText("Listen").click(); await until(playing, "sound", 9000); forward(999); await until(() => playing() && of(sound).long > 20, "second part", 9000); forward(999); await until(() => bar().textContent.includes("Getting ready"), "no word on waiting");
  const end = sound.currentTime; byLabel("Forward 15 seconds", bar()).click(); await wait(50); near(sound.currentTime, end, "forward at the end started over"); byLabel("Pause", bar()).click(); byLabel("Play", bar()).click(); await wait(50); near(sound.currentTime, end, "play started over");
  byLabel("Back 15 seconds", bar()).click(); near(sound.currentTime, end - 15, "back"); check(playing() && !bar().textContent.includes("Getting ready"), "not playing"); await until(() => calls.speak.length >= 4, "third part", 9000); await wait(200); near(sound.currentTime, end - 15, "thrown forward");
  forward(15); await until(() => playing() && of(sound).long > end + 1, "did not go on"); near(sound.currentTime, end, "went on from");
`));

test("a pause between two stories holds, and Play goes on to the next", options, () => run(`${player}
  models[NEWS].history.length = 0; for (let n = 1; n <= 90; n++) models[NEWS].history.push(message(NEWS, n, "Story number " + n)); models[NEWS].unreadCount = 90; speech.prefs.auto_next = true; ${tagged}
  const { view } = window.__wrNewsApi.state(); await until(() => !view.busy && view.items.length < 90, "a first page"); const last = view.items[view.items.length - 1], name = last.text;
  ui().querySelector('.row[data-story="' + last.id + '"] [data-listen], .row[data-story="' + last.id + '"] .t').click(); await until(() => byText("Listen"), "button"); check(view.more, "all loaded already"); delayReply = request => request.action === "list" ? 1500 : 0; byText("Listen").click();
  await until(playing, "sound"); await until(() => calls.speak.length, "speech"); await wait(300); forward(999); await wait(300); check(track() === name, "went on early"); byLabel("Pause", bar()).click(); await wait(3500); check(track() === name && !playing() && byLabel("Play", bar()), "the pause was lost");
  byLabel("Play", bar()).click(); await until(() => track() !== name && playing(), "did not go on");
`));

// The last loaded story has ended, and the next one is still being looked for.
const between = total => `
  models[NEWS].history.length = 0; for (let n = 1; n <= ${total}; n++) models[NEWS].history.push(message(NEWS, n, n === 1 ? "" : "Story number " + n, n === 1 ? { type: "image" } : {})); models[NEWS].unreadCount = ${total}; speech.prefs.auto_next = true; ${tagged}
  const { view } = window.__wrNewsApi.state(); await until(() => !view.busy && view.more, "a first page"); const last = view.items[view.items.length - 1], name = last.text;
  ui().querySelector('.row[data-story="' + last.id + '"] .t').click(); await until(() => byText("Listen"), "button"); delayReply = request => request.action === "list" ? 1500 : 0; byText("Listen").click();
  await until(playing, "sound"); await wait(300); forward(999); await wait(300); check(track() === name && window.__wrNewsListening(), "went on early"); const end = sound.currentTime;`;

test("rewinding while the next story loads stays with this one", options, () => run(`${player}${between(90)}
  byLabel("Forward 15 seconds", bar()).click(); await wait(50); near(sound.currentTime, end, "forward started over");
  byLabel("Back 15 seconds", bar()).click(); await wait(3000); check(track() === name && playing(), "thrown to " + track());
  forward(999); await until(() => track() !== name && playing(), "did not go on");
`));

test("asking for a next story that is not there ends the reading", options, () => run(`${player}${between(41)}
  byLabel("Next story", bar()).click(); await until(() => toastText() === "No more stories", "no word on it", 9000);
  check(!window.__wrNewsListening() && calls.interrupt.at(-1) === "end" && byLabel("Play", bar()), "still listening: " + calls.interrupt.join());
`));

test("the player keeps its keys, pauses what plays in WhatsApp, and hides names from the system when asked", options, () => run(`${player}
  let asked = 0, masked = false; window.__wrMediaInterruption = { pauseVoice: () => { asked++; } }; window.__wrVideoPopoutPause = () => { asked++; }; window.__whatrustPrivacy = { masksNotifications: () => masked }; ${tagged}
  check(!window.__wrNewsListening(), "listening already"); openRow("Story number 6"); await until(() => byText("Listen"), "button"); byText("Listen").click(); await until(playing, "sound"); check(asked === 2 && window.__wrNewsListening(), "other sound not paused");
  const voice = bar().querySelector("select[aria-label=Voice]"); voice.focus(); for (const name of ["s", "m", "k", "Escape"]) { const event = new KeyboardEvent("keydown", { key: name, bubbles: true, composed: true, cancelable: true }); voice.dispatchEvent(event); check(!event.defaultPrevented, name + " was taken"); } check(!calls.star.length && track() === "Story number 6", "a key acted");
  check(session.data.title === "Story number 6", "title"); masked = true; window.__wrNewsPrivacyChanged(); check(!JSON.stringify(session.data).includes("Story") && !JSON.stringify(session.data).includes("Harbor") && !session.data.artwork.length, "still named " + JSON.stringify(session.data)); masked = false; window.__wrNewsPrivacyChanged(); check(session.data.title === "Story number 6", "name not back");
  byText("Pause").click(); check(!window.__wrNewsListening(), "paused");
  const film = document.createElement("video"); let stopped = 0; film.pause = () => { stopped++; }; ui().querySelector(".story").append(film); byLabel("Play", bar()).click(); await until(playing, "resumed"); check(asked === 4 && stopped === 1, "resuming left other sound playing: " + asked + " " + stopped);
`));

test("in the expanded list the voice moves down the page", options, () => run(`${player}${tagged}
  byLabel("Expanded").click(); await until(() => ui().querySelector(".expanded"), "expanded"); ui().querySelector("[data-listen]").click(); await until(playing, "sound"); check(ui().querySelector(".row").classList.contains("read"), "not read");
  byLabel("Next story", bar()).click(); await until(() => track() === "Story number 5" && playing(), "next"); const second = ui().querySelectorAll(".row")[1]; check(second.classList.contains("read"), "second not read"); check(ui().querySelectorAll("[data-listen].on").length === 1 && second.querySelector("[data-listen].on"), "button");
`));

// The reader in a window of its own, opened with its button.
const ownWindow = `${tagged}
  const inOwn = name => ownDoc().body.dispatchEvent(new own.frame.contentWindow.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
  const ownTitles = () => [...ownUi().querySelectorAll(".row .t")].map(node => node.textContent), ownCount = () => ownUi().querySelector(".count").textContent;
  const popped = async () => { byLabel("Open the reader in its own window").click(); await until(() => ownUi() && ownUi().querySelector(".row, .story"), "own window"); };`;

test("the reader moves to its own window and leaves WhatsApp free for other chats", options, () => run(`${ownWindow}
  await popped(); check(!host(), "still in the page as well"); check(ownTitles().length === 3 && ownDoc().title === "Harbor City News", "window: " + ownDoc().title);
  const box = ownDoc().getElementById("__whatrust_news").getBoundingClientRect(); check(box.width === 860 && box.height === 700, "does not fill the window");
  await until(() => active === "", "the channel stayed open behind"); press(row(FRIEND)); check(active === FRIEND, "another chat did not open"); await wait(4500);
  check(ownUi() && active === FRIEND, "the reader and the chat are not both open"); press(document.getElementById("calls")); key("Escape"); key("j"); check(ownUi() && !ownUi().querySelector(".story"), "keys in the chats reached the reader");
  inOwn("j"); check(ownUi().querySelector(".story h2").textContent === "Story number 6", "J in the window"); await until(() => ownCount() === "2 unread stories", "marked read");
  await until(() => row(NEWS).querySelector("[data-wr-news-chip]").textContent === "2", "count in the chat list"); inOwn("Escape"); inOwn("Escape"); check(ownUi() && ownTitles().length === 3, "Escape closed the window");
  const fresh = message(NEWS, 99, "Breaking\\nJust in"); models[NEWS].history.push(fresh); models[NEWS].unreadCount = 1; emit("chat.new_message", fresh); await until(() => ownTitles()[0] === "Breaking", "new story"); await until(() => !models[NEWS].unreadCount, "WhatsApp's count"); check(active === FRIEND, "the open chat was closed");
  const first = ownUi().querySelector(".row"); byLabel("Copy message", first).click(); await until(() => calls.copied.length === 1, "copy"); await wait(); check(ownDoc().getElementById("__whatrust_news_toast") && !document.getElementById("__whatrust_news_toast"), "message shown in the wrong window");
  byLabel("Share by email", first).click(); check(calls.mail[0].startsWith("mailto:"), "email");
`));

test("a click on a news chat uses the reader's own window", options, () => run(`${ownWindow}
  await popped(); press(row(FRIEND)); inOwn("j"); press(row(NEWS)); await wait(); check(active === FRIEND && !host() && ownUi().querySelector(".story") && own.actions.at(-1) === "front", "the window was not brought forward as it was");
  press(row(GROUP)); check(active === GROUP, "the group opens as a chat"); await window.__wrNews.start(GROUP); await until(() => ownDoc().title === "Building updates" && ownTitles().length, "the other news chat"); check(own.opened === 1 && !host() && active === GROUP, "opened another window");
  press(row(NEWS)); await until(() => ownDoc().title === "Harbor City News" && ownTitles().length === 2, "back to the first"); check(own.opened === 1 && !own.actions.includes("close"), "the window was closed meanwhile");
  ownUi().querySelector(".row .open").click(); byLabel("Chat view", ownUi()).click(); await until(() => active === NEWS, "chat view"); check(ownUi() && own.actions.includes("chats"), "the window closed"); await wait(2500); check(ownUi() && !host(), "the reader came back into the page");
`));

test("going to the window and back keeps the place, the story and the reading aloud", options, () => run(`
  for (let n = 10; n <= 60; n++) models[NEWS].history.push(message(NEWS, n, "Item " + n + "\\nWords about it.")); models[NEWS].unreadCount = 51;
  own.width = 864; ${player}${ownWindow}
  const top = node => { const list = node.querySelector(".scroll"), edge = list.getBoundingClientRect().top; return [...list.querySelectorAll(".row")].find(one => one.getBoundingClientRect().bottom > edge).dataset.story; };
  ui().querySelector(".scroll").scrollTop = 900; await wait(200); const place = top(ui()), unread = count(); await popped(); await wait(200); check(ownUi().querySelector(".scroll").scrollTop > 300 && top(ownUi()) === place, "lost the place"); check(ownCount() === unread, "moving marked stories");
  byLabel("Put back in the WhatsApp window", ownUi()).click(); await until(() => ui() && !own.frame, "back"); await wait(200); check(top(ui()) === place && count() === unread, "lost the place on the way back"); check(own.actions.join() === "close,chats", own.actions.join());
  const at = host().getBoundingClientRect(); check(at.left === 416 && at.right === innerWidth, "wrong place in the page " + at.left); check(document.elementFromPoint(800, 400) === host(), "covered");
  ui().querySelector(".row .open").click(); const name = ui().querySelector(".story h2").textContent; byText("Listen").click(); await until(() => playing(), "listening"); await wait(300);
  await popped(); check(ownUi().querySelector(".story h2").textContent === name && ownUi().querySelector(".ear"), "story or player lost"); check(playing() && window.__wrNewsListening(), "the reading stopped"); closeOwn(); check(!window.__wrNewsListening() && !host(), "still reading after the window closed");
  press(row(NEWS)); await until(() => ui() && titles().length, "opens in the page again");
`));

test("closing the window, a lock and another account end the reader in it", options, () => run(`${ownWindow}
  await popped(); closeOwn(); check(!host() && !window.__wrNewsApi.state().view && !sessionStorage.length, "left something behind"); check(!own.actions.length || own.actions.join() === "close", own.actions.join());
  press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader"); check(count() === "3 unread stories", "closing marked stories: " + count()); own.blocked = true; await popped(); check(own.actions.at(-1) === "open", "not asked for"); own.blocked = false;
  window.__whatrustLocked = true; window.__wrNewsLockChanged(); await until(() => !own.frame, "open while locked"); window.__whatrustLocked = false; window.__wrNewsLockChanged(); await wait(300); check(!own.frame, "came back by itself");
  await until(() => window.__wrNews.tagged(NEWS), "chats"); press(row(NEWS)); await until(() => ui() && titles().length === 3, "reader"); await popped(); who = "15558888@c.us"; await until(() => !own.frame && !host(), "other account");
`));

test("the window comes back after the page is loaded again", options, () => run(`${tagged}
  key("Escape"); sessionStorage.setItem("__whatrust_news_window", NEWS); const again = document.createElement("script"); own.blocked = true;
  again.textContent = [...document.scripts].map(node => node.textContent).find(text => text.includes("__wrNewsPopoutRetry =")); document.body.append(again);
  await until(() => ownUi() && ownUi().querySelectorAll(".row").length === 3, "window", 6000); check(!host() && own.opened === 1 && logs.some(line => line.includes("own window back ok=true")), "not as it was");
`));

test("the window follows the privacy blur, keeps its page and opens photos inside", options, () => run(`${ownWindow}
  let masked = false, seen = 0; window.__whatrustPrivacy = { css: () => "html[data-wr-privacy=on]{--wr-transcript-preview-filter:blur(8px)}", masksNotifications: () => masked, onActivity: () => { seen++; } };
  document.documentElement.setAttribute("data-wr-privacy", "off"); await popped(); const blur = () => own.frame.contentWindow.getComputedStyle(ownUi().querySelector(".row .t")).filter; check(blur() === "none", blur());
  masked = true; document.documentElement.setAttribute("data-wr-privacy", "on"); await until(() => blur() === "blur(8px)", "blur"); check(ownDoc().title === "News", "the title names the chat: " + ownDoc().title);
  const held = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }; const inner = own.frame.contentWindow, send = (node, type, more) => { const event = new inner.Event(type, { bubbles: true, cancelable: true, composed: true }); Object.assign(event, more); node.dispatchEvent(event); return event.defaultPrevented; };
  check(send(ownDoc().body, "keydown", { key: "F5" }) && send(ownDoc().body, "keydown", { key: "r", ...held }), "can be loaded again"); check(seen >= 2 && window.__wrNewsInput > NOW, "activity"); check(send(ownUi().querySelector(".bar"), "contextmenu"), "engine menu");
  const canvas = document.createElement("canvas"); canvas.width = canvas.height = 40; const shot = message(NEWS, 98, "", { type: "image", caption: "Pictured", picture: canvas.toDataURL("image/png") }); models[NEWS].history.push(shot); emit("chat.new_message", shot);
  await until(() => ownUi().querySelector(".pic img"), "picture"); ownUi().querySelector(".pic.photo").click(); await wait(); check(ownDoc().getElementById("__whatrust_news_photo") && !document.getElementById("__whatrust_news_photo"), "photo in the wrong window"); inOwn("Escape"); check(!ownDoc().getElementById("__whatrust_news_photo") && ownUi(), "photo stayed");
  send(ownDoc().body, "keydown", { key: "w", ...held }); await until(() => !own.frame, "Ctrl+W or Cmd+W");
`));
