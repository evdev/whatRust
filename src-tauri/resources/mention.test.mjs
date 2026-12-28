// Run: node src-tauri/resources/mention.test.mjs
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { File } from "node:buffer";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "mention.js"), "utf8");
const context = { __WHATRUST_TEST: true };
vm.createContext(context);
vm.runInContext(source, context, { filename: "mention.js" });
const api = context.__whatrustMentionApi;

const suppressRows = [{ key: "the gate is open now", sender: "Ada", chat: "Family", until: 5_000 }];
assert(!api.ownChat({ id: "true_1@c.us_REACT", from: "1@c.us", type: "reaction", t: 1763000000 },
  { readyAt: 1763000000000, now: 1763000000000 }),
  "an outgoing reaction does not settle a popup that may contain a draft");
assert(api.shouldSuppress(suppressRows, "Ada", "the gate is open now", 1_000).hit, "a popup holds the ordinary notification for that text");
assert(!api.shouldSuppress(suppressRows, "Someone else", "ok", 1_000).hit, "a short unrelated notification is not held");
assert(api.shouldSuppress([{ key: "ok", sender: "Ada", chat: "Family", until: 5_000 }], "Ada", "ok", 1_000).hit,
  "a short reply is held when the title names the sender");
assert(!api.shouldSuppress(suppressRows, "Ada", "the gate is open now", 6_000).hit, "a held notification expires");

const shown = api.displayFrom({
  notifyName: "Ada",
  chat: { formattedTitle: "Family" },
  body: "  hello  ",
  t: 1_763_000_000,
}, { kind: "direct", chatId: "1@c.us", senderId: "1@c.us", msgId: "false_1@c.us_A" });
assert(shown.senderName === "Ada" && shown.chatName === "Family" && shown.body === "hello", "the popup gets the sender, chat, and text");
assert(shown.voice === false && shown.seconds === 0, "a text message is not a voice note");
assert(shown.at === 1_763_000_000_000, "a seconds timestamp is shown in milliseconds");

const longText = "a long message with no punctuation ".repeat(30);
const longShown = api.displayFrom({ body: longText },
  { kind: "direct", chatId: "1@c.us", senderId: "1@c.us", msgId: "false_1@c.us_LONG" });
assert(longShown.body === longText.trim(), "a long plain message reaches the popup in full");

const thumb = "/9j/" + "A".repeat(90);
const photo = api.displayFrom({
  notifyName: "15551212@c.us",
  sender: { name: "Ada Lovelace", pushname: "Ada" },
  chat: { formattedTitle: "Family" },
  body: thumb,
  caption: "look at this",
  t: 1_763_000_000,
}, { kind: "direct", chatId: "1@c.us", senderId: "15551212@c.us", msgId: "false_1@c.us_A" });
assert(photo.senderName === "Ada Lovelace", "a saved name beats a phone jid and a push name");
assert(photo.body === "look at this" && !photo.body.includes("/9j/"), "a photo caption is the text, not the thumbnail");
assert(photo.preview.startsWith("data:image/jpeg;base64,/9j/"), "the thumbnail is passed as a picture");
assert(photo.media === true, "a photo is media, so it can hold the ordinary notification");
assert(shown.media === false, "a text message is not media");

const untypedImage = api.displayFrom({ body: "data:image/jpeg;base64," + thumb },
  { kind: "direct", chatId: "1@c.us", senderId: "1@c.us", msgId: "false_1@c.us_IMG" });
assert(untypedImage.body === "" && untypedImage.preview.startsWith("data:image/jpeg;base64,"),
  "an untyped image data URL is shown as an image, not a message");

const barePhoto = api.displayFrom({
  notifyName: "Ada",
  type: "image",
  chat: { formattedTitle: "Ada" },
  t: 1_763_000_000,
}, { kind: "direct", chatId: "1@c.us", senderId: "1@c.us", msgId: "false_1@c.us_P" });
assert(barePhoto.body === "" && barePhoto.media === true, "a photo with no caption is still media");
const photoHold = [{ key: "", media: true, sender: "Ada", chat: "Ada", until: 5_000 }];
assert(api.shouldSuppress(photoHold, "Ada", "📷 Foto", 1_000).hit, "a photo popup holds the Foto notification");
assert(api.shouldSuppress(photoHold, "Ada", "Photo", 1_000).hit, "a photo popup holds the Photo notification");
assert(api.shouldSuppress(photoHold, "Family", "Ada: 📷 Photo", 1_000).hit === false, "a photo label from another chat is not held");
assert(!api.shouldSuppress(photoHold, "Ada", "hello there", 1_000).hit, "a later text from the same person is not held");
for (const label of ["📷 תמונה", "📷 Фото", "📷 صورة", "📷 照片", "🎥 動画", "📷", "0:05", "🎤 0:05",
  "🎤 Voice message (0:05)", "\u200e📷 Photo"]) {
  assert(api.shouldSuppress(photoHold, "Ada", label, 1_000).hit, `a media label is held: ${label}`);
}
for (const words of ["מה שלומך?", "Привет", "مرحبا", "你好", "おはよう", "📷 תראה את זה", "Ada: שלום", "???", "123"]) {
  assert(!api.shouldSuppress(photoHold, "Ada", words, 1_000).hit, `a real text is not held: ${words}`);
}
assert(api.shouldSuppress(
  [{ key: "look at this", media: true, sender: "Ada", chat: "Ada", until: 5_000 }],
  "Ada",
  "Foto",
  1_000,
).hit, "a captioned photo still holds a notification that only says Foto");

context.WPP = {
  whatsapp: {
    ContactStore: {
      get(wid) {
        const key = typeof wid === "string" ? wid : "";
        if (key === "15551212@c.us") return { name: "Ada" };
        if (key === "15559999@c.us") return { name: "Bea" };
        return null;
      },
    },
  },
};
const named = api.displayFrom({
  notifyName: "15551212@c.us",
  from: "15551212@c.us",
  chat: { formattedTitle: "15551212@c.us", id: "15551212@c.us" },
  body: "hi @15559999",
  mentionedJidList: ["15559999@c.us"],
}, { kind: "direct", chatId: "15551212@c.us", senderId: "15551212@c.us", msgId: "false_15551212@c.us_B" });
assert(named.senderName === "Ada" && named.chatName === "Ada", "a stored contact name replaces the phone jid");
assert(named.body === "hi @Bea", "an @phone in the message is shown as that person's name");

const unsaved = api.displayFrom({
  notifyName: "15550000@c.us",
  from: "15550000@c.us",
  body: "hey",
}, { kind: "direct", chatId: "15550000@c.us", senderId: "15550000@c.us", msgId: "false_15550000@c.us_C" });
assert(unsaved.senderName === "+15550000" && !unsaved.senderName.includes("@"), "a contact with no name is a phone number, not a jid");

const note = api.displayFrom({
  type: "ptt",
  duration: "14",
  body: "/9j/" + "B".repeat(90),
  notifyName: "Ada",
  chat: { formattedTitle: "Family" },
}, { kind: "direct", chatId: "1@c.us", senderId: "1@c.us", msgId: "false_1@c.us_V" });
assert(note.voice === true && note.seconds === 14 && note.body === "" && note.preview === "", "a voice note is playable instead of a block of text");
for (const type of ["video", "ptv", "gif"]) {
  const clip = api.displayFrom({ type, body: thumb, caption: "look" },
    { kind: "direct", chatId: "1@c.us", senderId: "1@c.us", msgId: "false_1@c.us_VIDEO" });
  assert(clip.video === true && clip.voice === false && clip.body === "look", `${type} is exposed to the popup as a video`);
}
assert(api.stillUnread({ unreadCount: 2 }, null) === true, "an unread chat is still waiting");
assert(api.stillUnread({ unreadCount: 0 }, null) === false, "a chat read on the phone is not shown after unlock");
assert(api.stillUnread({ unreadCount: 3 }, { type: "revoked" }) === false, "a revoked message is closed");
assert(api.stillUnread(null, null) === true, "an unknown chat is kept until it can be checked");

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log("  ok  " + msg);
  else {
    failures++;
    console.error("FAIL  " + msg);
  }
}

// Above 1e12 so it stays milliseconds. Smaller numbers are WhatsApp's seconds.
const ready = 1_763_000_000_000;
const now = ready + 5_000;
const self = ["15551212@c.us", "777@lid"];

function ctx(over) {
  return Object.assign({ selfIds: self, readyAt: ready, now: now }, over || {});
}

function incoming(over) {
  return Object.assign({
    id: "false_15551212@c.us_ABC",
    t: ready + 1000,
    from: "15551212@c.us",
    type: "chat",
    body: "hi",
  }, over || {});
}

function kind(over, context) {
  const hit = api.classify(incoming(over), context || ctx());
  return hit && hit.kind;
}

function flags(over, context) {
  return api.classify(incoming(over), context || ctx()) || {};
}

assert(api.SETTINGS_COPY.en === "Group messages that tag everyone.", "the settings line is the agreed English copy");
assert(api.SETTINGS_COPY.pt === "Mensagens de grupo que marcam todos.", "the settings source string is Portuguese");

assert(kind({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "hey",
  mentionedJidList: ["15551212@c.us"],
}) === "mention", "a group @mention of me alerts");

assert(kind({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  type: "image",
  body: "",
  caption: "look @15551212",
}) === "mention", "a media caption that tags my number alerts");

assert(kind({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@everyone please read",
}) === "everyone", "@everyone alone is its own type");
assert(flags({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@everyone please read",
}).everyone === true && flags({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@everyone please read",
}).mentions !== true, "@everyone alone is not a personal mention");

assert(kind({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@all",
  nonJidMentions: 1,
}) === "everyone", "@all alone is the everyone type");

assert(kind({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@everyone and you",
  mentionedJidList: [{ _serialized: "15551212@c.us" }],
}) === "mention", "a personal mention still alerts inside an @everyone message");
assert(flags({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@everyone and you",
  mentionedJidList: [{ _serialized: "15551212@c.us" }],
}).everyone === true, "a personal mention inside @everyone is also everyone");

assert(kind({
  id: "false_999@g.us_LID",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "hey",
  mentionedJidList: ["777@lid"],
}) === "mention", "a lid mention matches the lid self id");

assert(kind({
  id: "false_999@g.us_LID",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@777",
  mentionedJidList: [],
}, ctx({ selfIds: ["777@lid"] })) === null, "a lid is not matched from digits typed in the text");

assert(kind({
  id: "false_999@g.us_Q",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "about this",
  quotedParticipant: "15551212@s.whatsapp.net",
  quotedStanzaID: "OLD",
}) === "quote", "a reply to my message alerts");

assert(kind({
  id: "false_999@g.us_Q2",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "about this",
  quotedMsg: { id: { fromMe: true, _serialized: "true_999@g.us_OLD" } },
}) === "quote", "a quoted message I sent alerts");

assert(kind({
  id: "false_999@g.us_Q3",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "about them",
  quotedParticipant: "333@c.us",
  quotedStanzaID: "OLD",
}) === null, "a reply to someone else stays quiet");

assert(kind() === "direct", "a new direct message alerts");
{
  const throwing = {
    id: "false_1@c.us_THROW",
    t: ready + 1000,
    from: "1@c.us",
    type: "chat",
    body: "hello",
  };
  Object.defineProperty(throwing, "quotedMsgId", {
    get: function () { throw new Error("message_not_have_a_reply"); },
  });
  const hit = api.classify(throwing, ctx());
  assert(hit && hit.kind === "direct" && hit.direct === true, "a direct message still alerts when quotedMsgId throws");
}
{
  const mention = {
    id: "false_999@g.us_MTHROW",
    t: ready + 1000,
    from: "999@g.us",
    author: "444@c.us",
    isGroupMsg: true,
    type: "chat",
    body: "hey",
    mentionedJidList: ["15551212@c.us"],
  };
  Object.defineProperty(mention, "quotedMsgId", {
    get: function () { throw new Error("message_not_have_a_reply"); },
  });
  const hit = api.classify(mention, ctx());
  assert(hit && hit.kind === "mention" && hit.mentions === true, "a mention still alerts when quotedMsgId throws");
}
{
  const everyone = {
    id: "false_999@g.us_ETHROW",
    t: ready + 1000,
    from: "999@g.us",
    author: "444@c.us",
    isGroupMsg: true,
    type: "chat",
    body: "@everyone",
  };
  Object.defineProperty(everyone, "quotedMsgId", {
    get: function () { throw new Error("message_not_have_a_reply"); },
  });
  const hit = api.classify(everyone, ctx());
  assert(hit && hit.kind === "everyone" && hit.everyone === true, "an everyone tag still alerts when quotedMsgId throws");
}
{
  const reply = {
    id: "false_999@g.us_RTHROW",
    t: ready + 1000,
    from: "999@g.us",
    author: "444@c.us",
    isGroupMsg: true,
    type: "chat",
    body: "about this",
    quotedParticipant: "15551212@c.us",
    quotedStanzaID: "OLD",
  };
  Object.defineProperty(reply, "quotedMsgId", {
    get: function () { throw new Error("message_not_have_a_reply"); },
  });
  Object.defineProperty(reply, "quotedMsg", {
    get: function () { throw new Error("quoted_msg_unavailable"); },
  });
  const hit = api.classify(reply, ctx());
  assert(hit && hit.kind === "quote" && hit.replies === true, "a reply still alerts when quotedMsg and quotedMsgId throw");
}
assert(kind({ isGroupMsg: function () { return false; } }) === "direct", "a direct message stays direct when isGroupMsg is a method");
assert(kind({
  id: "false_999@g.us_GFN",
  from: "999@g.us",
  author: "444@c.us",
  body: "hey",
  mentionedJidList: ["15551212@c.us"],
  isGroupMsg: function () { return true; },
}) === "mention", "a group stays a group when isGroupMsg is a method");
assert(kind({ isStatusV3: function () { return false; } }) === "direct", "a direct message stays direct when isStatusV3 is a method");
assert(kind({ isStatusV3: function () { return true; } }) === null, "a status method stays quiet");
{
  const dm = {
    id: "false_1@c.us_MLIST",
    t: ready + 1000,
    from: "1@c.us",
    type: "chat",
    body: "hello",
  };
  Object.defineProperty(dm, "mentionedJidList", {
    get: function () { throw new Error("no_mentions"); },
  });
  Object.defineProperty(dm, "nonJidMentions", {
    get: function () { throw new Error("no_everyone"); },
  });
  Object.defineProperty(dm, "quotedMsg", {
    get: function () { throw new Error("quoted_msg_unavailable"); },
  });
  const hit = api.classify(dm, ctx());
  assert(hit && hit.direct === true, "a direct message still alerts when mention fields throw");
}
assert(kind({
  id: "false_999@g.us_Q4",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "about this",
  quotedStanzaID: "OLD",
  quotedMsgId: "true_999@g.us_OLD",
}) === "quote", "a quote key that starts with true_ is a reply to me");
assert(kind({ t: Math.floor((ready + 1000) / 1000) }) === "direct", "a WhatsApp seconds timestamp counts as live");
assert(kind({ body: "@everyone" }) === "direct", "a direct message still alerts when the text says @everyone");
assert(flags({ body: "@everyone" }).everyone !== true, "a direct chat is not an everyone alert");
assert(flags({
  body: "replied to me",
  quotedParticipant: "15551212@c.us",
}).direct === true && flags({
  body: "replied to me",
  quotedParticipant: "15551212@c.us",
}).replies === true, "a direct reply is both a direct message and a reply");
assert(kind({
  body: "replied",
  quotedParticipant: "333@c.us",
  quotedStanzaID: "OLD",
}) === "direct", "a direct message that quotes someone else still alerts");

assert(kind({ id: "true_15551212@c.us_ME", from: "15551212@c.us" }) === null, "my own message stays quiet");
assert(kind({ fromMe: true, type: "ptt", body: "" }) === null, "an outgoing voice note stays quiet");
assert(kind({ id: { fromMe: true, _serialized: "false_15551212@c.us_OUT" }, type: "ptt" }) === null, "an outgoing key stays quiet");
assert(kind({ fromMe: function () { return true; } }) === null, "a fromMe method that returns true stays quiet");
assert(kind({ fromMe: function () { return false; } }) === "direct", "a fromMe method that returns false still alerts");

function outgoing(over) {
  return Object.assign({
    id: "true_15551212@c.us_OUT",
    fromMe: true,
    to: "15551212@c.us",
    type: "chat",
    body: "on my way",
    t: now,
  }, over || {});
}
assert(api.ownChat(outgoing(), ctx()) === "15551212@c.us", "a live outgoing text names the chat");
assert(api.ownChat(outgoing({
  id: "true_999@g.us_VOICE",
  to: "999@g.us",
  type: "ptt",
  body: "",
}), ctx()) === "999@g.us", "a live outgoing voice note names the group");
assert(api.ownChat(outgoing({ fromMe: false, id: "true_15551212@c.us_PHONE" }), ctx()) === "15551212@c.us",
  "a message synced from another device is an answer");
assert(api.ownChat(incoming(), ctx()) === null, "an incoming message is not an answer");
assert(api.ownChat(outgoing({ type: "ciphertext" }), ctx()) === null, "a ciphertext stub is not an answer yet");
assert(api.ownChat(outgoing({ t: ready - 30_000 }), ctx()) === null, "an outgoing message from before catch-up is not an answer");
assert(api.ownChat(outgoing({ t: now - api.REPLAY_MS - 1000 }), ctx()) === null, "an old outgoing replay is not an answer");
assert(api.ownChat(outgoing({ id: "true_news@newsletter_N", to: "news@newsletter" }), ctx()) === null, "an outgoing newsletter is not an answer");
assert(api.ownChat(outgoing({
  id: "true_status@broadcast_S",
  to: "status@broadcast",
  isStatusV3: true,
}), ctx()) === null, "an outgoing status is not an answer");
assert(kind({ type: "ciphertext" }) === null, "an undecrypted message stays quiet");
assert(kind({
  id: "false_999@g.us_BIT",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "hello",
  nonJidMentions: 1,
}) === "everyone", "the everyone flag without a personal mention is the everyone type");
assert(kind({ t: ready - 30_000 }) === null, "a message from before the account caught up stays quiet");
assert(kind({ t: ready - 2_000 }) === "direct", "a few seconds of clock slack still counts as live");
assert(kind({ t: ready + 1000 }, ctx({ now: ready + api.REPLAY_MS + 2000 })) === null, "a chat-open replay older than two minutes stays quiet");
assert(kind({ id: "false_news@newsletter_N", from: "news@newsletter" }) === null, "a newsletter stays quiet");
assert(kind({ id: "false_list@broadcast_B", from: "list@broadcast" }) === null, "a broadcast list stays quiet");
assert(kind({
  id: "false_status@broadcast_S",
  from: "444@c.us",
  isStatusV3: true,
  body: "see this",
  mentionedJidList: ["15551212@c.us"],
}) === null, "a status mention stays quiet");
assert(kind({
  id: "false_444@c.us_S",
  from: "444@c.us",
  isStatusV3: true,
  body: "see this",
  mentionedJidList: ["15551212@c.us"],
}) === null, "a status flagged on the message stays quiet");

assert(api.classify(incoming({ id: "" }), ctx()) === null, "a message with no id is ignored");

assert(api.selfIdsFrom(null).length === 0, "missing connection yields no self ids");
assert(api.selfIdsFrom({
  conn: {
    getMyUserWid: () => ({ _serialized: "15551212@c.us" }),
    getMyUserLid: () => { throw new Error("no lid"); },
  },
}).join() === "15551212@c.us", "a missing lid does not drop the phone id");

function fakeWpp(readyNow) {
  const listeners = Object.create(null);
  return {
    isFullReady: !!readyNow,
    on(name, fn) {
      (listeners[name] || (listeners[name] = [])).push(fn);
    },
    emit(name, msg) {
      (listeners[name] || []).forEach((fn) => fn(msg));
    },
  };
}

const late = fakeWpp(false);
const emitted = [];
let clock = ready;
assert(api.attach(late, {
  now: () => clock,
  selfIds: () => self,
  emit: (hit) => emitted.push(hit),
}), "the listener can attach before the account is ready");
late.emit("chat.new_message", incoming());
assert(emitted.length === 0, "nothing is delivered before the account has caught up");
clock = ready + 1000;
late.emit("conn.main_ready");
late.emit("conn.main_ready");
late.emit("chat.new_message", incoming({ t: ready - 10_000 }));
late.emit("chat.new_message", incoming({ id: "false_999@g.us_ALL", from: "999@g.us", author: "444@c.us", isGroupMsg: true, body: "@everyone", t: clock }));
late.emit("chat.new_message", incoming({ id: "false_15551212@c.us_NEW", t: clock }));
late.emit("chat.new_message", incoming({ id: "false_15551212@c.us_NEW", t: clock }));
assert(emitted.length === 2 && emitted[0].kind === "everyone" && emitted[1].kind === "direct" && emitted[1].msgId === "false_15551212@c.us_NEW",
  "after catch-up, a new everyone tag and a new direct message are each delivered once");

const already = fakeWpp(true);
const readyHits = [];
clock = ready + 2000;
api.attach(already, {
  now: () => clock,
  selfIds: () => self,
  emit: (hit) => readyHits.push(hit.kind),
});
already.emit("chat.new_message", incoming({ id: "false_15551212@c.us_NOW", t: clock }));
assert(readyHits.join() === "direct", "an account that is already caught up listens immediately");

const missedReady = fakeWpp(false);
missedReady.conn = { isMainReady: () => true };
const missedHits = [];
api.attach(missedReady, {
  now: () => clock,
  selfIds: () => self,
  emit: (hit) => missedHits.push(hit.kind),
});
missedReady.emit("chat.new_message", incoming({ id: "false_15551212@c.us_MISSED_READY", t: clock }));
assert(missedHits.join() === "direct", "a listener still starts if the ready event was already emitted");

const fullReady = fakeWpp(false);
const fullHits = [];
api.attach(fullReady, {
  now: () => clock,
  selfIds: () => self,
  emit: (hit) => fullHits.push(hit.kind),
});
fullReady.emit("loader.full_ready");
fullReady.emit("chat.new_message", incoming({ id: "false_15551212@c.us_FULL_READY", t: clock }));
assert(fullHits.join() === "direct", "the full-ready event starts a waiting listener");
fullReady.emit("conn.main_ready");
fullReady.emit("chat.new_message", incoming({ id: "false_15551212@c.us_FULL_READY_2", t: clock }));
assert(fullHits.join() === "direct,direct", "multiple ready events do not attach duplicate listeners");

const answered = fakeWpp(true);
const settled = [];
const answerAlerts = [];
clock = now;
api.attach(answered, {
  now: () => clock,
  selfIds: () => self,
  emit: (hit) => answerAlerts.push(hit.kind),
  settle: (chatId, at) => settled.push([chatId, at]),
});
const reply = outgoing({ id: "true_15551212@c.us_REPLY", t: clock });
answered.emit("chat.new_message", reply);
answered.emit("chat.new_message", reply);
answered.emit("chat.new_message", outgoing({
  id: "true_999@g.us_VOICE",
  to: "999@g.us",
  type: "ptt",
  body: "",
  t: clock,
}));
answered.emit("chat.new_message", incoming({ id: "false_15551212@c.us_STILL", t: clock }));
answered.emit("chat.new_message", outgoing({ id: "true_15551212@c.us_LATER", type: "ciphertext", t: clock }));
answered.emit("chat.new_message", outgoing({ id: "true_15551212@c.us_LATER", type: "chat", t: clock }));
answered.emit("chat.new_message", outgoing({ id: "true_15551212@c.us_OLD", t: clock - api.REPLAY_MS - 1000 }));
answered.emit("chat.new_message", outgoing({
  id: "true_status@broadcast_S",
  to: "status@broadcast",
  isStatusV3: true,
  t: clock,
}));
answered.emit("chat.new_message", outgoing({ id: "true_news@newsletter_N", to: "news@newsletter", t: clock }));
assert(settled.length === 3
  && settled[0][0] === "15551212@c.us" && settled[0][1] === clock
  && settled[1][0] === "999@g.us" && settled[1][1] === clock
  && settled[2][0] === "15551212@c.us" && settled[2][1] === clock,
  "a live outgoing text or voice note settles that chat once, after ciphertext");
assert(answerAlerts.join() === "direct", "an outgoing message does not alert, and an incoming one still does");

const switching = fakeWpp(true);
const switchSettled = [];
const switchAlerts = [];
api.attach(switching, {
  now: () => clock,
  selfIds: () => self,
  emit: hit => switchAlerts.push(hit.chatId),
  settle: (id, at) => switchSettled.push([id, at]),
});
switching.emit("chat.active_chat", { id: { _serialized: "999@g.us" } });
switching.emit("chat.active_chat", { id: "15551212@c.us" });
switching.emit("chat.active_chat", { id: "15551212@c.us" });
clock += 1000;
switching.emit("chat.new_message", incoming({ id: "false_15551212@c.us_OPEN", t: clock }));
assert(switchSettled.length === 2 && switchSettled[1][0] === "15551212@c.us" && switchSettled[1][1] === clock - 1000,
  "switching chats settles only the selected chat once at the switch time");
assert(switchAlerts.join() === "15551212@c.us", "a new message in the open chat still alerts");

const pictures = fakeWpp(true);
const pictureHits = [];
clock = now;
api.attach(pictures, {
  now: () => clock,
  selfIds: () => self,
  emit: (hit) => pictureHits.push(hit.msgId),
  settle: () => {},
});
const token = "AbCdEfGh12345678";
pictures.emit("chat.new_message", incoming({
  id: "false_15551212@c.us_" + token,
  type: "image",
  caption: "first",
  t: clock,
}));
pictures.emit("chat.new_message", incoming({
  id: "false_777@lid_" + token,
  type: "image",
  caption: "look",
  t: clock,
}));
pictures.emit("chat.new_message", incoming({
  id: "false_15551212@c.us_" + token + "_15551212@c.us",
  type: "image",
  t: clock,
}));
const jpeg = "/9j/" + "A".repeat(90);
const otherJpeg = "/9j/" + "B".repeat(90);
pictures.emit("chat.new_message", incoming({
  id: "false_15551212@c.us_QqWwEeRrTtYyUuIi",
  type: "image",
  body: jpeg,
  t: clock,
}));
pictures.emit("chat.new_message", incoming({
  id: "false_15551212@c.us_MmNnBbVvCcXxZzLl",
  type: "image",
  body: jpeg,
  caption: "",
  t: clock,
}));
pictures.emit("chat.new_message", incoming({
  id: "false_15551212@c.us_ZzYyXxWw98765432",
  type: "image",
  body: otherJpeg,
  t: clock,
}));
assert(pictureHits.length === 3
  && pictureHits[1] === "false_15551212@c.us_QqWwEeRrTtYyUuIi"
  && pictureHits[2] === "false_15551212@c.us_ZzYyXxWw98765432",
  "the same photo under a new id alerts once, and a different photo still alerts");

const separateChats = fakeWpp(true);
const separateHits = [];
api.attach(separateChats, { now: () => clock, selfIds: () => self, emit: hit => separateHits.push(hit), settle: () => {} });
separateChats.emit("chat.new_message", incoming({ id: "false_111@c.us_PHOTOONE", from: "111@c.us", type: "image", body: jpeg, t: clock }));
separateChats.emit("chat.new_message", incoming({ id: "false_222@c.us_PHOTOTWO", from: "222@c.us", type: "image", body: jpeg, t: clock }));
assert(separateHits.length === 2, "the same image in different chats produces both alerts");

const bundle = readFileSync(join(here, "wppconnect-wa.js"), "utf8");
assert(bundle.includes("t.sendTextMessage=async function"), "wa-js can send a text message");
assert(bundle.includes("r.quotedMsg instanceof s.MsgKey"), "a quoted send accepts a message id");
assert(bundle.includes("(?<![\\w@.+-])@all\\b"), "wa-js treats @all as a non-jid mention");
assert(bundle.includes("t.markIsRead=async function"), "wa-js can mark a chat read");
assert(bundle.includes("t.getMyUserLid=function"), "wa-js can read the lid self id");
assert(
  bundle.includes("getMeLidUserOrThrow") && bundle.includes("getMaybeMeLidUser") && bundle.includes("The account LID is unavailable"),
  "wa-js falls back when WhatsApp removes the throwing lid getter"
);
assert(bundle.includes('emit("conn.main_ready"'), "catch-up is conn.main_ready");
assert(bundle.includes('emit("chat.new_message"'), "live messages use chat.new_message");
assert(bundle.includes('emit("chat.active_chat"'), "chat switches use the bundled active-chat event");

const chatCalls = [];
const acknowledgements = [];
const sentResults = [];
const sentErrors = [];
let mentionMonitor;
let failRead = false;
const bridge = vm.createContext({
  setTimeout,
  clearTimeout,
  setInterval(fn, ms) { if (ms === 5000) mentionMonitor = fn; return 1; },
  location: { origin: "https://web.whatsapp.com" },
  __wrScheduleIdentity: () => "1555@c.us",
  WPP: {
    isReady: true,
    chat: {
      async markIsRead(id) {
        chatCalls.push(["read", id]);
        if (failRead) throw new Error("Chat unavailable");
        return { wid: id, unreadCount: 2 };
      },
      async openChatBottom(id) { chatCalls.push(["open", id]); },
      async sendReactionToMessage(id, emoji) { chatCalls.push(["reaction", id, emoji]); return { sendMsgResult: "OK" }; },
    },
  },
  __TAURI__: { core: { invoke(cmd, args) {
    if (cmd === "mention_pending") return Promise.resolve(true);
    if (cmd === "mention_sent") { sentResults.push([args.label, args.request, args.ok, args.confirmed]); sentErrors.push(args.error); }
    acknowledgements.push([cmd, args.request, args.ok]);
    return Promise.resolve();
  } } },
});
vm.runInContext(source, bridge, { filename: "mention.js" });
const directMentionSend = bridge.__whatrustMentionSend;
const directMentionChatAction = bridge.__whatrustMentionChatAction;
const directMentionListen = bridge.__whatrustMentionListen;
const directMentionVideo = bridge.__whatrustMentionVideo;
const directMentionNextVoice = bridge.__whatrustMentionNextVoice;
bridge.__whatrustMentionSend = (...args) => directMentionSend(...args, "1555@c.us");
bridge.__whatrustMentionChatAction = (...args) => directMentionChatAction(...args, "1555@c.us");
bridge.__whatrustMentionListen = (...args) => directMentionListen(...args, "1555@c.us");
bridge.__whatrustMentionVideo = (...args) => directMentionVideo(...args, "1555@c.us");
bridge.__whatrustMentionNextVoice = (...args) => directMentionNextVoice(...args, "1555@c.us");
await bridge.__whatrustMentionChatAction("999@g.us", "read-1", "markIsRead");
assert(JSON.stringify(chatCalls) === JSON.stringify([["read", "999@g.us"]]),
  "marking the alert's chat as read does not open the chat");
assert(JSON.stringify(acknowledgements.pop()) === JSON.stringify(["mention_chat_action_done", "read-1", true]),
  "mark as read acknowledges success after WhatsApp completes it");
failRead = true;
await bridge.__whatrustMentionChatAction("999@g.us", "read-2", "markIsRead");
assert(JSON.stringify(acknowledgements.pop()) === JSON.stringify(["mention_chat_action_done", "read-2", false]),
  "a failed mark as read acknowledges failure so the popup can stay open");
await bridge.__whatrustMentionChatAction("999@g.us", "open-1", "openChatBottom");
assert(chatCalls.at(-1)?.[0] === "open" && acknowledgements.at(-1)?.[2] === true,
  "opening the chat still works through the shared action bridge");
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "👍", "mention-3", "reaction", "request-1");
await new Promise((resolve) => setImmediate(resolve));
assert(JSON.stringify(chatCalls.at(-1)) === JSON.stringify(["reaction", "false_999@g.us_MSG", "👍"]),
  "the reaction targets the selected message with the chosen emoji");
assert(JSON.stringify(sentResults.at(-1)) === JSON.stringify(["mention-3", "request-1", true, true]),
  "the popup receives confirmation after the reaction is sent");
bridge.WPP.chat.sendReactionToMessage = async () => { throw new Error("unavailable"); };
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "👍", "mention-3", "reaction", "request-2");
await new Promise((resolve) => setImmediate(resolve));
assert(sentResults.at(-1)?.[0] === "mention-3" && sentResults.at(-1)?.[1] === "request-2" && !sentResults.at(-1)?.[2],
  "a rejected reaction reports failure to the popup");
// WhatsApp was already asked to apply the reaction, so the popup must not be
// told that nothing happened: retrying the same emoji would toggle it off.
assert(/confirmar a reação/.test(sentErrors.at(-1) || ""),
  "a reaction that reached WhatsApp reports an unconfirmed result");
bridge.WPP.chat.sendReactionToMessage = async () => ({ sendMsgResult: "ERROR" });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "👍", "mention-3", "reaction", "request-3");
await new Promise((resolve) => setImmediate(resolve));
assert(JSON.stringify(sentResults.at(-1)) === JSON.stringify(["mention-3", "request-3", false, true]),
  "a resolved WhatsApp error is not reported as a sent reaction");
bridge.WPP.chat.sendReactionToMessage = async () => ({});
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "👍", "mention-3", "reaction", "request-4");
await new Promise((resolve) => setImmediate(resolve));
assert(JSON.stringify(sentResults.at(-1)) === JSON.stringify(["mention-3", "request-4", true, false]),
  "a reaction with no result is reported as submitted, without claiming confirmation");
bridge.WPP.chat.getReactions = async (id) => {
  chatCalls.push(["get-reactions", id]);
  return { reactionByMe: { reactionText: "👍" } };
};
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "👍", "mention-3", "reaction", "request-5");
await new Promise((resolve) => setImmediate(resolve));
assert(JSON.stringify(sentResults.at(-1)) === JSON.stringify(["mention-3", "request-5", true, true]),
  "an undocumented result is confirmed when the selected message has our reaction");
assert(JSON.stringify(chatCalls.at(-1)) === JSON.stringify(["get-reactions", "false_999@g.us_MSG"]),
  "reaction confirmation checks the same message");
bridge.WPP.chat.getReactions = async () => ({ reactionByMe: { reactionText: "❤️" } });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "👍", "mention-3", "reaction", "request-6");
await new Promise((resolve) => setImmediate(resolve));
assert(JSON.stringify(sentResults.at(-1)) === JSON.stringify(["mention-3", "request-6", true, false]),
  "a different reaction does not confirm the selected emoji");
bridge.WPP.chat.getReactions = async () => { throw new Error("reaction lookup unavailable"); };
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "👍", "mention-3", "reaction", "request-7");
await new Promise((resolve) => setImmediate(resolve));
assert(JSON.stringify(sentResults.at(-1)) === JSON.stringify(["mention-3", "request-7", true, false]),
  "an unavailable lookup leaves the reaction submitted without showing a failure");

bridge.WPP.whatsapp = { enums: { SendMsgResult: { OK: 1, ERROR_NETWORK: 2 } } };
bridge.WPP.chat.generateMessageID = async () => "true_999@g.us_POPUPTEXT";
bridge.WPP.chat.sendTextMessage = () => ({ sendMsgResult: { messageSendResult: 2 } });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "text-failed");
await new Promise(resolve => setImmediate(resolve));
assert(sentResults.at(-1)[1] === "text-failed" && sentResults.at(-1)[2] === false,
  "a resolved WhatsApp text error keeps the reply open");
bridge.WPP.chat.sendTextMessage = () => { throw new Error("unavailable"); };
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "text-threw");
await new Promise(resolve => setImmediate(resolve));
assert(sentResults.at(-1)[1] === "text-threw" && sentResults.at(-1)[2] === false,
  "a synchronous text error is reported to the popup");
bridge.WPP.chat.sendTextMessage = async () => ({ id: "true_999@g.us_POPUPTEXT", ack: 1, sendMsgResult: { messageSendResult: 1 } });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "text-ok");
await new Promise(resolve => setImmediate(resolve));
assert(sentResults.at(-1)[1] === "text-ok" && sentResults.at(-1)[2] === true,
  "a successful text result is confirmed");
for (const result of [
  undefined,
  { id: "true_999@g.us_POPUPTEXT", ack: 0 },
  { id: "true_999@g.us_POPUPTEXT" },
  { id: "true_999@g.us_OTHER", ack: 1 },
  { id: "true_999@g.us_POPUPTEXT", ack: 1, sendMsgResult: { messageSendResult: 2 } },
]) {
  bridge.WPP.chat.sendTextMessage = async () => result;
  bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "text-uncertain");
  await new Promise(resolve => setImmediate(resolve));
  assert(sentResults.at(-1)[1] === "text-uncertain" && sentResults.at(-1)[2] === false,
    "missing or mismatched acknowledgement leaves the reply open");
  assert(/Confira a conversa/.test(sentErrors.at(-1)), "uncertain delivery asks the user to check the chat");
}
bridge.Blob = Blob; bridge.File = File;
bridge.atob = value => Buffer.from(value, "base64").toString("binary");
bridge.__TAURI__.core.invoke = async (cmd, args) => {
  if (cmd === "mention_pending") return true;
  if (cmd === "mention_media") return { data: "YQ==", filename: "a.txt", mime: "text/plain" };
  if (cmd === "mention_sent") sentResults.push([args.label, args.request, args.ok, args.confirmed]);
};
bridge.WPP.chat.sendFileMessage = async () => ({ sendMsgResult: { messageSendResult: 2 } });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "", "mention-3", "file", "file-failed");
await new Promise(resolve => setImmediate(resolve));
assert(sentResults.at(-1)[1] === "file-failed" && sentResults.at(-1)[2] === false,
  "a resolved WhatsApp file error keeps the attachment open");
bridge.WPP.chat.sendFileMessage = async (chat, file, options) => ({ id: options.messageId, ack: 1, sendMsgResult: { messageSendResult: 1 } });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "", "mention-3", "file", "file-ok");
await new Promise(resolve => setImmediate(resolve));
assert(sentResults.at(-1)[1] === "file-ok" && sentResults.at(-1)[2] === true,
  "an attachment is confirmed only with its reserved key and acknowledged result");

{
  let finishKey, sends = 0;
  const originalInvoke = bridge.__TAURI__.core.invoke;
  bridge.WPP.chat.generateMessageID = () => new Promise(resolve => { finishKey = resolve; });
  bridge.WPP.chat.sendTextMessage = () => { sends++; };
  bridge.__TAURI__.core.invoke = async (cmd, args) => cmd === "mention_pending" ? false : originalInvoke(cmd, args);
  bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "expired");
  await new Promise(resolve => setImmediate(resolve));
  finishKey("true_999@g.us_LATE");
  await new Promise(resolve => setImmediate(resolve));
  assert(sends === 0 && sentResults.at(-1)[1] === "expired" && !sentResults.at(-1)[2],
    "a message key arriving after the popup request expires cannot start a send");
  bridge.__TAURI__.core.invoke = originalInvoke;
}

const events = [], live = fakeWpp(true);
let nextKey = "POPUPRACE1", finishSend;
live.chat = {
  generateMessageID: async chat => `true_${chat}_${nextKey}`,
  sendTextMessage: (chat, text, options) => {
    assert(options.messageId === `true_${chat}_${nextKey}`, "the popup uses its prepared message key");
    live.emit("chat.new_message", outgoing({ id: options.messageId, to: chat, t: Date.now() }));
    return new Promise(resolve => { finishSend = resolve; });
  },
};
live.whatsapp = { enums: { SendMsgResult: { OK: 1, ERROR_NETWORK: 2 } } };
bridge.WPP = live;
bridge.__TAURI__.core.invoke = async (cmd, args) => { if (cmd === "mention_pending") return true; events.push([cmd, args]); };
bridge.__whatrustMentionPrefs({ direct: true, popup: true });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "race-1");
await new Promise(resolve => setImmediate(resolve));
assert(!events.some(([cmd]) => cmd === "mention_settled"), "the popup's pending outgoing event does not dismiss its draft");
bridge.__whatrustAutomatedSend("true_999@g.us_AUTOMATED");
live.emit("chat.new_message", outgoing({ id: "true_999@g.us_AUTOMATED", to: "999@g.us", t: Date.now() }));
assert(!events.some(([cmd]) => cmd === "mention_settled"), "an auto-reply or scheduled send does not dismiss a popup");
live.emit("chat.new_message", outgoing({ id: "true_999@g.us_OTHER", to: "999@g.us", t: Date.now() }));
assert(events.some(([cmd]) => cmd === "mention_settled"), "a different outgoing message still settles the chat");
events.length = 0;
finishSend({ sendMsgResult: { messageSendResult: 2 } });
await new Promise(resolve => setImmediate(resolve));
assert(events.some(([cmd, args]) => cmd === "mention_sent" && args.request === "race-1" && !args.ok),
  "the pending popup receives the failed result");
events.length = 0; nextKey = "POPUPRACE2";
live.chat.sendTextMessage = async () => ({ sendMsgResult: { messageSendResult: 2 } });
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "race-2");
await new Promise(resolve => setImmediate(resolve));
live.emit("chat.new_message", outgoing({ id: "true_999@g.us_POPUPRACE2_111@c.us", to: "999@g.us", t: Date.now() }));
assert(!events.some(([cmd]) => cmd === "mention_settled"), "a delayed alias of the failed send does not dismiss the draft");
live.emit("chat.active_chat", { id: "999@g.us" });
assert(events.some(([cmd]) => cmd === "mention_settled"), "opening the chat still settles its popup");
events.length = 0; nextKey = "POPUPFILE";
bridge.__TAURI__.core.invoke = async (cmd, args) => {
  if (cmd === "mention_pending") return true;
  if (cmd === "mention_media") return { data: "YQ==", filename: "a.txt", mime: "text/plain" };
  events.push([cmd, args]);
};
const fileOptions = [];
live.chat.sendFileMessage = async (chat, file, options) => {
  fileOptions.push(options);
  if (fileOptions.length === 1) throw Object.assign(new Error("quote unavailable"), { code: "invalid_quoted_msg" });
  live.emit("chat.new_message", outgoing({ id: options.messageId, to: chat, t: Date.now() }));
  return { sendMsgResult: { messageSendResult: 2 } };
};
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "", "mention-3", "file", "race-file");
await new Promise(resolve => setImmediate(resolve));
assert(fileOptions.length === 2 && fileOptions.every(options => options.messageId === "true_999@g.us_POPUPFILE"),
  "a file retry uses the same prepared key");
assert(!events.some(([cmd]) => cmd === "mention_settled") && events.some(([cmd, args]) => cmd === "mention_sent" && !args.ok),
  "a failed file send keeps the popup despite its local outgoing event");
events.length = 0;
live.chat.generateMessageID = async () => "true_888@g.us_WRONGCHAT";
let incorrectlySent = false;
live.chat.sendTextMessage = () => { incorrectlySent = true; };
bridge.__whatrustMentionSend("999@g.us", "false_999@g.us_MSG", "hello", "mention-3", "text", "wrong-key");
await new Promise(resolve => setImmediate(resolve));
assert(!incorrectlySent && events.some(([cmd, args]) => cmd === "mention_sent" && !args.ok),
  "a generated key for a different chat is rejected before sending");

const videoFeeds = [];
bridge.btoa = (text) => Buffer.from(text, "binary").toString("base64");
bridge.__TAURI__.core.invoke = async (cmd, args) => { if (cmd === "mention_video_feed") videoFeeds.push(args); };
bridge.WPP.chat.downloadMedia = async () => new Blob([new Uint8Array(384 * 1024 + 17)]);
await bridge.__whatrustMentionVideo("video-id", "mention-3", "video-request");
assert(videoFeeds.length === 3 && videoFeeds[0].index === 0 && videoFeeds[1].index === 1
  && Buffer.from(videoFeeds[1].data, "base64").length === 17 && videoFeeds[2].done,
  "video transfer uses ordered bounded chunks and a completion message");
videoFeeds.length = 0;
bridge.WPP.chat.downloadMedia = async () => ({ size: 64 * 1024 * 1024 + 1, slice() {} });
await bridge.__whatrustMentionVideo("video-id", "mention-3", "video-request-2");
assert(videoFeeds.length === 1 && videoFeeds[0].error === "too_large", "oversized videos report a clear fallback");

const voiceReplies = [];
bridge.__TAURI__.core.invoke = async (cmd, args) => { if (cmd === "mention_voice_next_done") voiceReplies.push(args); };
let voiceQuery;
bridge.WPP.chat.getMessages = async (chatId, args) => {
  voiceQuery = { chatId, args };
  return [{ id: "false_1@c.us_V2", from: "1@c.us", type: "ptt", notifyName: "Ada", duration: 9, t: 1_763_000_001 }];
};
await bridge.__whatrustMentionNextVoice("1@c.us", "false_1@c.us_V1", "next-1");
assert(voiceQuery.chatId === "1@c.us" && voiceQuery.args.direction === "after"
  && voiceQuery.args.id === "false_1@c.us_V1" && voiceQuery.args.count === 1,
  "voice sequence asks WhatsApp for the immediately following message");
assert(voiceReplies.at(-1).next?.msgId === "false_1@c.us_V2" && !voiceReplies.at(-1).failed,
  "an unalerted following voice note is returned for playback");
let voiceLookups = 0;
bridge.WPP.chat.getMessages = async () => ++voiceLookups === 1 ? []
  : [{ id: "false_1@c.us_V2", from: "1@c.us", type: "ptt", duration: 9 }];
await bridge.__whatrustMentionNextVoice("1@c.us", "false_1@c.us_V1", "next-late");
assert(voiceLookups === 2 && voiceReplies.at(-1).next?.msgId === "false_1@c.us_V2",
  "a just-arrived note is found after a short indexing delay");
bridge.WPP.chat.getMessages = async () => [{ id: "false_1@c.us_TEXT", from: "1@c.us", type: "chat", body: "hello" }];
await bridge.__whatrustMentionNextVoice("1@c.us", "false_1@c.us_V1", "next-2");
assert(voiceReplies.at(-1).next === null && !voiceReplies.at(-1).failed,
  "a text message ends the consecutive voice sequence");
bridge.WPP.chat.getMessages = async () => { throw new Error("not available"); };
await bridge.__whatrustMentionNextVoice("1@c.us", "false_1@c.us_V1", "next-3");
assert(voiceReplies.at(-1).next === null && voiceReplies.at(-1).failed,
  "an unavailable chat lookup reports failure rather than guessing a next note");
const audioReplies = [];
bridge.__TAURI__.core.invoke = async (cmd, args) => { if (cmd === "mention_heard") audioReplies.push(args); };
bridge.WPP.chat.downloadMedia = async () => new Blob([new Uint8Array([1, 2, 3])], { type: "audio/ogg" });
bridge.__whatrustMentionListen("voice-id", "mention-3", "audio-request");
await new Promise((resolve) => setImmediate(resolve));
assert(audioReplies.at(-1)?.request === "audio-request" && audioReplies.at(-1)?.data === "AQID",
  "audio data carries its request identity back to the popup");
bridge.WPP.chat.downloadMedia = () => { throw new Error("not available"); };
bridge.__whatrustMentionListen("voice-id", "mention-3", "audio-failed");
await new Promise((resolve) => setImmediate(resolve));
assert(audioReplies.at(-1)?.request === "audio-failed" && audioReplies.at(-1)?.data === "",
  "a synchronous download failure completes the matching audio request");

// A parked popup may outlive the login that produced it.
const isolated = [];
bridge.__TAURI__.core.invoke = async (cmd, args) => { isolated.push([cmd, args]); };
let wrongLoginCalls = 0;
bridge.WPP.isReady = true;
bridge.WPP.chat.sendReactionToMessage = async () => { wrongLoginCalls++; return { sendMsgResult: "OK" }; };
bridge.WPP.chat.markIsRead = async () => { wrongLoginCalls++; return true; };
bridge.WPP.chat.downloadMedia = async () => { wrongLoginCalls++; return new Blob(["private"]); };
directMentionSend("1@c.us", "false_1@c.us_OLD", "👍", "mention-3", "reaction", "wrong-login-send", "9999@c.us");
await directMentionChatAction("1@c.us", "wrong-login-read", "markIsRead", "9999@c.us");
directMentionListen("old-voice", "mention-3", "wrong-login-audio", "9999@c.us");
await directMentionVideo("old-video", "mention-3", "wrong-login-video", "9999@c.us");
await new Promise(resolve => setImmediate(resolve));
assert(wrongLoginCalls === 0, "a popup cannot send, mark read, or fetch media using a different login");
assert(isolated.some(([cmd, args]) => cmd === "mention_sent" && !args.ok)
  && isolated.some(([cmd, args]) => cmd === "mention_chat_action_done" && !args.ok)
  && isolated.some(([cmd, args]) => cmd === "mention_heard" && !args.data)
  && isolated.some(([cmd, args]) => cmd === "mention_video_feed" && args.error),
  "wrong-login actions fail their original requests without closing the popup");
bridge.__whatrustMentionFilter("wrong-login-filter", [{ chatId: "1@c.us", msgId: "old" }], "9999@c.us");
await new Promise(resolve => setImmediate(resolve));
assert(isolated.some(([cmd, args]) => cmd === "mention_filter" && args.token === "wrong-login-filter"
    && args.dropIds.length === 1 && args.dropIds[0] === "old"),
  "a different login drops parked alerts instead of vouching for them");
let finishDownload;
bridge.WPP.chat.downloadMedia = () => new Promise(resolve => { finishDownload = resolve; });
const pendingVideo = directMentionVideo("old-video", "mention-3", "switched-during-video", "1555@c.us");
bridge.__wrScheduleIdentity = () => "9999@c.us";
finishDownload(new Blob(["private"]));
await pendingVideo;
assert(isolated.some(([cmd, args]) => cmd === "mention_video_feed" && args.request === "switched-during-video" && args.error)
  && !isolated.some(([cmd, args]) => cmd === "mention_video_feed" && args.request === "switched-during-video" && args.data),
  "a login switch during a video download does not deliver the bytes");
bridge.__wrScheduleIdentity = () => "1555@c.us";
let finishAuthorization;
bridge.__TAURI__.core.invoke = (cmd, args) => {
  if (cmd === "mention_pending") return new Promise(resolve => { finishAuthorization = resolve; });
  isolated.push([cmd, args]);
  return Promise.resolve();
};
directMentionSend("1@c.us", "false_1@c.us_OLD", "👍", "mention-3", "reaction", "switched-before-send", "1555@c.us");
bridge.__wrScheduleIdentity = () => "9999@c.us";
finishAuthorization(true);
await new Promise(resolve => setImmediate(resolve));
assert(wrongLoginCalls === 0 && isolated.some(([cmd, args]) => cmd === "mention_sent" && args.request === "switched-before-send" && !args.ok),
  "a login switch before a queued reaction prevents the send");
bridge.__wrScheduleIdentity = () => "1555@c.us";

const replacement = fakeWpp(true), reconnectEvents = [];
bridge.__TAURI__.core.invoke = async (cmd, args) => { reconnectEvents.push([cmd, args]); };
bridge.WPP = replacement;
mentionMonitor(); mentionMonitor();
reconnectEvents.length = 0;
live.emit("chat.new_message", outgoing({ id: "true_999@g.us_OLD", to: "999@g.us", t: Date.now() }));
live.emit("chat.msg_revoke", { id: "false_999@g.us_OLD" });
assert(!reconnectEvents.some(([cmd]) => cmd === "mention_settled"), "old connection events cannot settle alerts");
replacement.emit("chat.new_message", outgoing({ id: "true_999@g.us_NEW", to: "999@g.us", t: Date.now() }));
assert(reconnectEvents.filter(([cmd]) => cmd === "mention_settled").length === 1, "the replacement listener settles once");
reconnectEvents.length = 0;
replacement.emit("chat.msg_revoke", { id: "false_999@g.us_REVOKED" });
assert(reconnectEvents.filter(([cmd]) => cmd === "mention_settled").length === 1, "the replacement also tracks revocations once");
reconnectEvents.length = 0;
replacement.emit("chat.new_message", incoming({ id: "false_15551212@c.us_NEWCONNECTION", t: Date.now() }));
assert(reconnectEvents.filter(([cmd]) => cmd === "mention_event").length === 1, "the replacement receives new alerts once");

const settingsPage = readFileSync(join(here, "../../settings-ui/index.html"), "utf8");
const settingsI18n = readFileSync(join(here, "../../settings-ui/i18n.js"), "utf8");
assert(settingsPage.includes(api.SETTINGS_COPY.en), "settings shows the @everyone line");
assert(
  settingsI18n.includes(`"${api.SETTINGS_COPY.en}": "${api.SETTINGS_COPY.pt}"`),
  "Portuguese still has the @everyone line"
);
const alertOn = { mentions: true, replies: true, direct: true, everyone: false, popup: true, sound: true };
assert(flags({ id: "false_999@g.us_ABC", from: "999@g.us", author: "444@c.us", isGroupMsg: true, body: "write to me@everyone.com" }).everyone !== true, "an address is not a group tag");
assert(readdirSync(here).filter((name) => name.endsWith(".js") && !name.startsWith("wppconnect"))
  .every((name) => !/^(?! \*).*\(\?<[!=]/m.test(readFileSync(join(here, name), "utf8"))), "no script needs lookbehind, which WebKit before macOS 13.3 lacks");
const everyoneHit = flags({
  id: "false_999@g.us_ABC",
  from: "999@g.us",
  author: "444@c.us",
  isGroupMsg: true,
  body: "@everyone please read",
});
assert(api.wantsAlert(everyoneHit, alertOn) === false, "everyone stays quiet until that switch is on");
assert(api.wantsAlert(everyoneHit, Object.assign({}, alertOn, { everyone: true })) === true, "everyone alerts when that switch is on");
assert(api.wantsAlert(everyoneHit, Object.assign({}, alertOn, { everyone: true, popup: false, sound: false })) === false,
  "a matched type with both deliveries off does nothing");
const directReply = flags({ body: "replied to me", quotedParticipant: "15551212@c.us" });
assert(api.wantsAlert(directReply, { mentions: false, replies: true, direct: false, everyone: false, popup: true, sound: false }) === true,
  "a direct reply alerts when only replies are on");
assert(api.wantsAlert(directReply, { mentions: false, replies: false, direct: true, everyone: false, popup: false, sound: true }) === true,
  "a direct reply alerts when only direct messages are on");
const wav = readFileSync(join(here, "../../settings-ui/mention.wav"));
const chime = readFileSync(join(here, "mention-chime.js"), "utf8");
assert(chime.includes(wav.toString("base64")), "the page plays the bundled chime");

if (failures) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall mention detection tests passed");
