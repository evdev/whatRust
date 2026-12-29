// Run: node --test src-tauri/resources/sync-status.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import { MessageChannel } from "node:worker_threads";
import vm from "node:vm";

const source = fs.readFileSync(new URL("./sync-status.js", import.meta.url), "utf8");
const bridge = fs.readFileSync(new URL("./bridge.js", import.meta.url), "utf8");
const classicWorker = fs.readFileSync(new URL("./classic-worker.js", import.meta.url), "utf8");

function load() {
  const sandbox = {
    __WHATRUST_SYNC_TEST: true,
    Object,
    String,
    Promise,
    Date,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: "sync-status.js" });
  return sandbox.__wrSyncStatus;
}

function liveSocket(overrides = {}) {
  return {
    conn: {
      isOnline: () => (overrides.online === undefined ? true : overrides.online),
      getStreamData: () => overrides.stream || { mode: "MAIN", info: "NORMAL" },
    },
    whatsapp: {
      enums: {
        SOCKET_STATE: { CONNECTED: 1, TIMEOUT: 2, OPENING: 3, CONFLICT: 4 },
        SOCKET_STREAM: { CONNECTED: 1, DISCONNECTED: 2, RESUMING: 3 },
      },
      Socket: overrides.socket === null ? undefined : {
        state: overrides.state === undefined ? 1 : overrides.state,
        stream: overrides.transport,
      },
    },
  };
}

test("bridge exposes the recovery hook the offline button calls", () => {
  assert.match(bridge, /window\.__whatrustRecoverConnection\s*=\s*function/);
});

test("a connected socket is live and a dead one is not", () => {
  const api = load();
  function reading(value, live, pending) {
    assert.equal(value.live, live);
    assert.equal(value.pending, pending);
  }
  reading(api.connectionReading(liveSocket()), true, false);
  const presence = api.connectionReading(liveSocket({ online: false }));
  reading(presence, true, false);
  assert.equal(presence.networkDown, true, "isOnline() is presence, not a dead socket");
  reading(api.connectionReading(liveSocket({ state: 2 })), false, false);
  reading(api.connectionReading(liveSocket({ transport: 2 })), false, false);
  reading(api.connectionReading(liveSocket({ transport: 3 })), false, true);
  reading(api.connectionReading(liveSocket({ state: 3 })), false, true);
  reading(api.connectionReading(liveSocket({ state: 4 })), false, true);
  reading(api.connectionReading(liveSocket({ state: "FUTURE_STATE" })), false, true);
  assert.equal(api.connectionReading(null), null);
  reading(
    api.connectionReading({ conn: { isOnline: () => true, getStreamData: () => ({ mode: "OFFLINE", info: "OFFLINE" }) } }),
    false,
    false
  );
});

test("whatsapp's own offline copy counts, a chat quoting it does not", () => {
  const api = load();
  const alert = {
    textContent: "Your computer is not connected. Click to reconnect.",
    closest: () => null,
  };
  const quoted = {
    textContent: "Your computer is not connected",
    closest: (sel) => (sel.includes("#main") ? {} : null),
  };
  const ours = {
    textContent: "WhatsApp is offline.",
    closest: (sel) => (sel.includes("__whatrust_sync_tab") ? {} : null),
  };
  const hidden = { ...alert, getClientRects: () => [] };
  const doc = {
    querySelectorAll: () => [alert, quoted, ours, hidden],
  };
  assert.equal(api.pageSaysOffline(doc), true);
  doc.querySelectorAll = () => [quoted, ours, hidden];
  assert.equal(api.pageSaysOffline(doc), false);
});

test("the login screen is not treated as a signed-in session", () => {
  const api = load();
  const ids = new Set(["pane-side"]);
  const doc = {
    getElementById: (id) => (ids.has(id) ? {} : null),
    querySelector: (sel) => (sel.includes("qrcode") ? {} : null),
  };
  assert.equal(api.chatsOpen(doc), false);
  doc.querySelector = () => null;
  assert.equal(api.chatsOpen(doc), true);
  ids.delete("pane-side");
  assert.equal(api.chatsOpen(doc), false);
});

test("a minute of timer clamp is not sleep, and a long freeze is", () => {
  const api = load();
  let state = api.noteTick(api.initialState(), 1_000, api.LIMITS.stallMs);
  state = api.noteTick(state, 1_000 + 60_000, api.LIMITS.stallMs);
  assert.equal(state.wakeAt, null);
  state = api.noteTick(state, 1_000 + 60_000 + api.LIMITS.stallMs, api.LIMITS.stallMs);
  assert.equal(state.wakeAt, 1_000 + 60_000 + api.LIMITS.stallMs);
  assert.equal(state.sawLiveEvent, false);
});

test("a night away shows the reconnect button as soon as the clock jumps", () => {
  const api = load();
  const limits = api.LIMITS;
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteReading(state, { live: true, pending: false }, 0, false);
  state = api.noteTick(state, 0, limits.stallMs);
  const morning = 8 * 60 * 60 * 1000;
  state = api.noteTick(state, morning, limits.stallMs);
  assert.equal(api.assess(state, morning, limits), "hidden", "a living channel still has the prove window");
  assert.equal(api.assess(state, morning + limits.proveMs, limits), "stale");
  assert.equal(api.assess(state, morning + limits.graceMs, limits), "stale");
  state = api.noteDismiss(state, morning + limits.graceMs, limits);
  assert.equal(api.assess(state, morning + limits.graceMs, limits), "hidden");
  const droppedAt = morning + limits.graceMs + 1000;
  state = api.noteReading(state, { live: false, pending: false }, droppedAt, false);
  assert.equal(api.assess(state, droppedAt + limits.holdMs, limits), "offline");
});

test("a live event or later socket traffic clears the stale warning", () => {
  const api = load();
  const limits = api.LIMITS;
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteReading(state, { live: true, pending: false }, 0, false);
  state = api.noteTick(state, 0, limits.stallMs);
  state = api.noteTick(state, limits.stallMs, limits.stallMs);
  const wake = state.wakeAt;
  state = api.noteTraffic(state, wake);
  assert.equal(api.assess(state, wake + limits.graceMs, limits), "stale");
  state = api.noteTraffic(state, wake + limits.trafficSettleMs);
  assert.equal(api.assess(state, wake + limits.graceMs, limits), "hidden");

  state = api.noteTick(state, wake + limits.graceMs + limits.stallMs, limits.stallMs);
  const again = state.wakeAt;
  state = api.noteReading(state, { live: true, pending: false }, again, true);
  assert.equal(api.assess(state, again + limits.graceMs, limits), "stale", "staying connected is not a fresh socket");
  state = api.noteReading(state, { live: false, pending: true }, again, false);
  state = api.noteReading(state, { live: true, pending: false }, again, false);
  assert.equal(api.assess(state, again + limits.graceMs, limits), "hidden");
});

test("a connected session can sit quiet for an hour with no warning", () => {
  const api = load();
  const limits = api.LIMITS;
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteReading(state, { live: true, pending: false }, 0, false);
  state = api.noteTraffic(state, 0);
  for (let now = 0; now <= 60 * 60_000; now += 60_000) {
    state = api.noteTick(state, now, limits.stallMs);
    assert.equal(api.assess(state, now, limits), "hidden");
  }
});

test("only message ports attached to the WhatsApp worker count as sync traffic", { timeout: 2000 }, async (t) => {
  const api = load();
  class Worker extends EventTarget {
    messageListeners = 0;
    addEventListener(type, listener) {
      if (type === "message") this.messageListeners++;
      super.addEventListener(type, listener);
    }
    postMessage(message, options) {
      const ports = Array.isArray(options) ? options : options.transfer;
      this.remotePort = structuredClone(ports[0], { transfer: ports });
    }
  }
  const target = { MessageChannel, Worker };
  vm.runInNewContext(classicWorker, { window: target });
  // The bridge installs another Worker wrapper between these two scripts.
  const ClassicWorker = target.Worker;
  target.Worker = function (url, options) { return new ClassicWorker(url, options); };
  let hits = 0;
  api.watchSocketMessages(target, () => { hits++; });
  const worker = new target.Worker("https://web.whatsapp.com/static_resources/webworker_v1/init_script/");
  const other = new target.Worker("https://web.whatsapp.com/other.js");
  assert.equal(worker.messageListeners, 2, "one listener watches startup and one observes transferred ports");
  assert.equal(other.messageListeners, 0);

  async function receive(port, remote) {
    t.after(() => { port.close(); remote.close(); });
    const received = new Promise((resolve) => { port.onmessage = resolve; });
    remote.postMessage("test");
    assert.equal((await received).data, "test");
  }

  const unrelated = new target.MessageChannel();
  other.postMessage({}, [unrelated.port2]);
  await receive(unrelated.port1, other.remotePort);
  worker.dispatchEvent(new MessageEvent("message", { data: "worker_started" }));
  assert.equal(hits, 0);

  const outgoing = new target.MessageChannel();
  worker.postMessage({}, { transfer: [outgoing.port2] });
  await receive(outgoing.port1, worker.remotePort);
  assert.equal(hits, 1);

  const incoming = new MessageChannel();
  worker.dispatchEvent(new MessageEvent("message", { ports: [incoming.port1] }));
  worker.dispatchEvent(new MessageEvent("message", { ports: [incoming.port1] }));
  await receive(incoming.port1, incoming.port2);
  assert.equal(hits, 2, "the same port is observed once");
});

test("hiding the window overnight is a stall; a short hide is not", () => {
  const api = load();
  const limits = api.LIMITS;
  let state = api.noteVisibility(api.initialState(), true, 0, limits.hiddenStallMs);
  state = api.noteVisibility(state, false, 60_000, limits.hiddenStallMs);
  assert.equal(state.wakeAt, null);
  state = api.noteVisibility(state, true, 120_000, limits.hiddenStallMs);
  state = api.noteVisibility(state, false, 120_000 + limits.hiddenStallMs, limits.hiddenStallMs);
  assert.equal(state.wakeAt, 120_000 + limits.hiddenStallMs);
  state = api.noteVisibility(api.initialState(), true, 0, limits.hiddenStallMs);
  state = api.noteTraffic(state, limits.hiddenStallMs - 1);
  state = api.noteVisibility(state, false, limits.hiddenStallMs, limits.hiddenStallMs);
  assert.equal(state.wakeAt, null, "recent traffic proves the hidden account kept syncing");
});

test("a slow handshake is normal, and a stuck one is only suspected stale", () => {
  const api = load();
  const limits = api.LIMITS;
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteTick(state, 0, limits.stallMs);
  state = api.noteTick(state, limits.stallMs, limits.stallMs);
  const wake = state.wakeAt;
  state = api.noteReading(state, { live: false, pending: true }, wake, false);
  assert.equal(api.assess(state, wake + limits.graceMs, limits), "hidden");
  assert.equal(api.assess(state, wake + limits.pendingHoldMs, limits), "stale");
});

test("sustained sync traffic clears an offline warning, and one message does not", () => {
  const api = load();
  const limits = api.LIMITS;
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteReading(state, { live: false, pending: false }, 0);
  state = api.noteDom(state, true);
  const down = limits.holdMs;
  assert.equal(api.assess(state, down, limits), "offline");
  state = api.noteTraffic(state, down);
  assert.equal(api.assess(state, down, limits), "offline", "a single message is not a recovery");
  state = api.noteTraffic(state, down + limits.trafficSettleMs);
  assert.equal(api.assess(state, down + limits.trafficSettleMs, limits), "hidden");
  assert.equal(api.assess(state, down + limits.trafficSettleMs + 60_000, limits), "hidden", "a proved recovery is remembered while the session is quiet");
  assert.equal(
    api.assess(state, down + limits.trafficSettleMs + limits.recoveryMs + 1, limits),
    "offline",
    "the warning returns when the recovery expires and the socket is still down"
  );
  state = api.noteReading(state, { live: true, pending: false }, down + limits.trafficSettleMs * 3);
  state = api.noteDom(state, false);
  state = api.noteTraffic(state, down + limits.trafficSettleMs * 3);
  state = api.noteTraffic(state, down + limits.trafficSettleMs * 4);
  assert.equal(api.assess(state, down + limits.trafficSettleMs * 6, limits), "hidden", "a socket that really came back can sit quiet");
});

test("the browser being offline and whatsapp's banner show immediately enough to act", () => {
  const api = load();
  const limits = api.LIMITS;
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteReading(state, { live: true, pending: false }, 0, false);
  state = api.noteBrowser(state, false, 0);
  assert.equal(api.assess(state, limits.browserHoldMs - 1, limits), "hidden");
  assert.equal(api.assess(state, limits.browserHoldMs, limits), "stale", "the browser flag alone is a suspicion");
  state = api.noteBrowser(state, true, limits.browserHoldMs);
  state = api.noteReading(state, { live: true, pending: false, networkDown: true }, limits.browserHoldMs);
  assert.equal(api.assess(state, limits.browserHoldMs + limits.holdMs - 1, limits), "hidden");
  assert.equal(api.assess(state, limits.browserHoldMs + limits.holdMs, limits), "stale", "isOnline() alone is a suspicion");
  state = api.noteReading(state, { live: false, pending: false }, limits.browserHoldMs + limits.holdMs);
  assert.equal(api.assess(state, limits.browserHoldMs + limits.holdMs * 2, limits), "offline", "a dead socket with quiet traffic is offline");
  state = api.noteReading(state, { live: true, pending: false }, limits.browserHoldMs + limits.holdMs * 2);
  state = api.noteDom(state, true);
  assert.equal(api.assess(state, limits.browserHoldMs + limits.holdMs * 2, limits), "offline");
  state = api.noteLoggedIn(state, false);
  assert.equal(api.assess(state, limits.browserHoldMs, limits), "hidden");
});

test("the rail reconnects and sends tray updates in order even if IPC is slow", async () => {
  let clock = 5_000;
  const timeouts = [];
  const calls = [];
  const pendingReports = [];
  const ids = new Set(["pane-side"]);
  const listeners = {};
  function Node(tag) {
    this.tag = tag;
    this.children = [];
    this.hidden = false;
    this.style = {};
    this.attrs = {};
    this.listeners = {};
    this.textContent = "";
    this.title = "";
    this.isConnected = false;
  }
  Node.prototype.setAttribute = function (name, value) { this.attrs[name] = String(value); };
  Node.prototype.getAttribute = function (name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; };
  Node.prototype.addEventListener = function (type, fn) { (this.listeners[type] ||= []).push(fn); };
  Node.prototype.appendChild = function (child) {
    if (child.parentNode) {
      child.parentNode.children = child.parentNode.children.filter((node) => node !== child);
    }
    child.parentNode = this;
    this.children = this.children.filter((node) => node !== child);
    this.children.push(child);
    child.isConnected = true;
    return child;
  };
  Object.defineProperty(Node.prototype, "lastChild", { get() { return this.children[this.children.length - 1] || null; } });
  const documentElement = new Node("html");
  documentElement.isConnected = true;
  const stack = new Node("span");
  stack.setAttribute("data-wr-todo-stack", "native");
  documentElement.appendChild(stack);
  const doc = {
    documentElement: null,
    visibilityState: "visible",
    createElement: (tag) => new Node(tag),
    getElementById: (id) => (ids.has(id) ? { id } : null),
    querySelector: (sel) => (doc.documentElement && sel.includes("data-wr-todo-stack") ? stack : null),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  };
  const target = {
    __WHATRUST_SYNC_TEST: true,
    __WR_LANG: "en",
    document: doc,
    navigator: { onLine: true },
    WPP: liveSocket(),
    addEventListener() {},
    Object,
    String,
    Promise,
    Array,
    setTimeout(fn, ms) { timeouts.push({ fn, ms }); },
    setInterval() {},
    __whatrustRecoverConnection() { calls.push("recover"); },
    __TAURI__: { core: { invoke(cmd, args) {
      calls.push({ cmd, args });
      if (cmd === "report_sync_status") {
        return new Promise((resolve, reject) => pendingReports.push({ resolve, reject }));
      }
      return Promise.resolve();
    } } },
  };
  target.Date = { now: () => clock };
  target.window = target;
  target.globalThis = target;
  target.__wrSyncStatus = null;
  vm.runInNewContext(source, target, { filename: "sync-status.js" });
  const api = target.__wrSyncStatus;
  api.mount(target);
  assert.equal(typeof target.__wrWatchSyncWorker, "function", "the watcher starts before the DOM exists");
  pendingReports.shift().resolve();
  await setImmediate();
  doc.documentElement = documentElement;
  target.__wrSyncRefresh();
  const tab = stack.children.find((child) => child.id === "__whatrust_sync_tab");
  assert.ok(tab, "the sync button joins the shortcut stack");
  assert.equal(stack.lastChild, tab, "it sits last, right above Media");
  assert.equal(tab.hidden, true);
  assert.equal(tab.style.display, "none");
  clock += api.LIMITS.stallMs + 10;
  target.__wrSyncRefresh();
  assert.equal(tab.hidden, true, "still inside the grace period");
  assert.ok(timeouts.some((timer) => timer.ms >= api.LIMITS.graceMs));
  clock += api.LIMITS.graceMs + 50;
  timeouts.at(-1).fn();
  assert.equal(tab.hidden, false);
  assert.equal(tab.style.display, "flex");
  assert.equal(tab.style.position, "relative", "no fixed banner covering the chat");
  assert.equal(tab.getAttribute("aria-label"), "WhatsApp may have stopped syncing. — Reconnect");
  assert.equal(tab.getAttribute("role"), null, "the native button keeps its accessible role");
  assert.equal(tab.style.background, "#f0bd68");
  const evidence = calls.find((call) => call.cmd === "dlog" && call.args.msg.startsWith("sync: evidence"));
  assert.match(evidence.args.msg, /status=stale socket=live browser=online banner=no visibility=visible/);
  assert.match(evidence.args.msg, /stall_s=180 stall=paused traffic_age_s=none workers=0 ports=0/);
  tab.listeners.click.forEach((fn) => fn({ stopPropagation() {} }));
  assert.ok(calls.includes("recover"));

  const statusCalls = () => calls.filter((call) => call.cmd === "report_sync_status").map((call) => call.args.status);
  assert.deepEqual(statusCalls(), ["online", "stale"]);
  tab.listeners.contextmenu.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  assert.equal(tab.hidden, true);
  assert.deepEqual(statusCalls(), ["online", "stale"], "wait for the pending report before clearing it");
  pendingReports.shift().resolve();
  await setImmediate();
  assert.deepEqual(statusCalls(), ["online", "stale", "online"], "dismissing a suspicion clears the tray too");
  pendingReports.shift().reject(new Error("temporary failure"));
  await setImmediate();
  target.__wrSyncRefresh();
  assert.deepEqual(statusCalls(), ["online", "stale", "online", "online"], "retry a failed report on the next check");
  pendingReports.shift().resolve();
  await setImmediate();

  target.WPP = liveSocket({ state: 2 });
  target.__wrSyncRefresh();
  clock += api.LIMITS.holdMs;
  target.__wrSyncRefresh();
  assert.equal(tab.getAttribute("aria-label"), "WhatsApp is offline. — Reconnect");
  assert.equal(tab.style.background, "#d34545");
  assert.equal(statusCalls().at(-1), "offline");
  tab.listeners.contextmenu.forEach((fn) => fn({ preventDefault() {}, stopPropagation() {} }));
  assert.equal(tab.hidden, true);
  assert.equal(statusCalls().at(-1), "offline", "dismissing the button keeps a real disconnection on the tray");
  pendingReports.shift().resolve();
  await setImmediate();

  function withEmitters() {
    const wpp = liveSocket();
    wpp.events = {};
    wpp.on = (event, fn) => { (wpp.events[event] ||= []).push(fn); };
    const socket = wpp.whatsapp.Socket;
    socket.events = {};
    socket.on = (event, fn) => { (socket.events[event] ||= []).push(fn); };
    return wpp;
  }
  const first = withEmitters(), second = withEmitters();
  target.WPP = first;
  target.__wrSyncRefresh();
  assert.equal(first.events["conn.online"].length, 1);
  assert.equal(first.whatsapp.Socket.events["change:state"].length, 1);
  target.WPP = second;
  target.__wrSyncRefresh();
  assert.equal(second.events["conn.online"].length, 1, "a replacement WPP gets connection listeners");
  assert.equal(second.whatsapp.Socket.events["change:state"].length, 1, "a replacement socket gets listeners");
  const replacement = withEmitters().whatsapp.Socket;
  second.whatsapp.Socket = replacement;
  target.__wrSyncRefresh();
  assert.equal(replacement.events["change:state"].length, 1, "a socket replaced independently is watched");
  replacement.state = 2;
  replacement.events["change:state"][0]();
  assert.equal(target.__wrSyncInspect().state.reading.live, false, "the new socket event refreshes the reading");
  target.WPP = first;
  target.__wrSyncRefresh();
  assert.equal(first.events["conn.online"].length, 1, "revisiting an emitter does not duplicate listeners");
  assert.equal(first.whatsapp.Socket.events["change:state"].length, 1);

  // The ports can miss traffic that WhatsApp itself reports.
  const emit = (name, value) => first.events[name].forEach((fn) => fn(value));
  const trafficAt = () => target.__wrSyncInspect().state.trafficAt;
  clock += api.LIMITS.stallMs;
  target.__wrSyncRefresh();
  clock += api.LIMITS.graceMs;
  target.__wrSyncRefresh();
  assert.equal(target.__wrSyncInspect().shown, "stale");
  emit("chat.new_message", { id: { fromMe: true } });
  assert.equal(trafficAt(), null, "our own message proves nothing");
  emit("chat.new_message", { id: { fromMe: false } });
  assert.equal(trafficAt(), clock);
  assert.equal(target.__wrSyncInspect().shown, "hidden", "a received message clears the warning");

  const flaky = withEmitters();
  const addConnection = flaky.on, addSocket = flaky.whatsapp.Socket.on;
  let connectionFails = true, socketFails = true;
  flaky.on = (event, fn) => {
    if (event === "conn.online" && connectionFails) { connectionFails = false; throw new Error("not ready"); }
    addConnection(event, fn);
  };
  flaky.whatsapp.Socket.on = (event, fn) => {
    if (event === "change:state" && socketFails) { socketFails = false; throw new Error("not ready"); }
    addSocket(event, fn);
  };
  target.WPP = flaky;
  target.__wrSyncRefresh();
  assert.equal(flaky.events["conn.online"], undefined);
  assert.equal(flaky.events["conn.stream_info_changed"].length, 1);
  target.__wrSyncRefresh();
  assert.equal(flaky.events["conn.online"].length, 1, "failed connection listeners are retried");
  assert.equal(flaky.whatsapp.Socket.events["change:state"].length, 1, "failed socket listeners are retried");
  assert.equal(flaky.events["conn.stream_info_changed"].length, 1, "successful listeners are not duplicated");
});

test("a hidden page that kept running with a live socket is not suspected", () => {
  const api = load();
  const limits = api.LIMITS;
  const hide = (reading) => {
    let state = api.noteLoggedIn(api.initialState(), true);
    state = api.noteVisibility(state, true, 0, limits.hiddenStallMs);
    for (let now = 0; now <= limits.hiddenStallMs; now += 60_000) {
      state = api.noteReading(api.noteTick(state, now, limits.stallMs), reading, now);
    }
    return api.noteVisibility(state, false, limits.hiddenStallMs + 1000, limits.hiddenStallMs);
  };
  assert.equal(hide({ live: true, pending: false }).wakeAt, null);
  assert.notEqual(hide({ live: true, pending: false, networkDown: true }).wakeAt, null);
  assert.notEqual(hide({ live: false, pending: true }).wakeAt, null);
});

test("time spent paused does not count as time offline", () => {
  const api = load();
  const limits = api.LIMITS;
  const down = { live: false, pending: false, networkDown: true };
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteReading(api.noteTick(state, 0, limits.stallMs), down, 0);
  const wake = 8 * 60 * 60 * 1000;
  state = api.noteReading(api.noteTick(state, wake, limits.stallMs), down, wake);
  assert.equal(api.assess(state, wake, limits), "hidden", "the network gets a moment to return");
  assert.equal(api.assess(state, wake + limits.holdMs, limits), "stale");
});

test("a proved session forgets the pause, but an unproved one does not", () => {
  const api = load();
  const limits = api.LIMITS;
  const live = { live: true, pending: false };
  let state = api.noteLoggedIn(api.initialState(), true);
  state = api.noteReading(api.noteTick(state, 0, limits.stallMs), live, 0);
  const wake = 218_000;
  state = api.noteReading(api.noteTick(state, wake, limits.stallMs), live, wake);
  assert.equal(api.settleStall(state, limits).wakeAt, wake, "no traffic yet");
  state = api.noteTraffic(state, wake + limits.trafficSettleMs);
  state = api.settleStall(state, limits);
  assert.equal(state.wakeAt, null);
  const later = wake + 60 * 60 * 1000;
  state = api.noteReading(state, { live: false, pending: false }, later);
  assert.equal(api.assess(state, later, limits), "hidden", "a momentary dip is not a stall");
  assert.equal(api.assess(state, later + limits.holdMs, limits), "offline", "a socket that stays down still warns");
});

test("a momentary socket dip hours after a pause raises no warning in the page", () => {
  let clock = 1_000_000, check, handlers = {};
  const lines = [], wpp = liveSocket();
  wpp.on = (name, fn) => { handlers[name] = fn; };
  const node = () => ({ style: {}, setAttribute() {}, addEventListener() {}, appendChild() {} });
  const target = {
    Object, String, Promise, WeakMap, WeakSet, Set, Math, Reflect, Proxy, Date: { now: () => clock },
    location: { origin: "https://web.whatsapp.com" }, WPP: wpp, addEventListener() {}, setTimeout: () => 1, setInterval: () => 1,
    document: { visibilityState: "hidden", documentElement: node(), createElement: node, addEventListener() {},
      getElementById: (id) => (id === "pane-side" ? {} : null), querySelector: () => null, querySelectorAll: () => [] },
    __TAURI__: { core: { invoke: async (name, args) => { if (args?.msg) lines.push(args.msg); } } },
  };
  target.window = target;
  vm.runInNewContext(source, target, { filename: "sync-status.js" });
  check = target.__wrSyncRefresh;
  check();
  clock += 218_000; check();
  clock += 3_000; handlers["chat.new_message"]({ id: { fromMe: false } });
  for (let i = 0; i < 60; i++) { clock += 60_000; check(); }
  wpp.whatsapp.Socket.state = 2; check();
  clock += 500; wpp.whatsapp.Socket.state = 1; check();
  assert.deepEqual(lines, []);
  clock += 60_000; wpp.whatsapp.Socket.state = 2; check();
  clock += 13_000; check();
  assert.match(lines[0], /shown \(offline\)/, "a lasting drop still warns");
});

// A mounted page with a clock, whose socket can be taken down.
function reconnectPage(session = {}) {
  let clock = 1_000_000;
  const lines = [], listeners = {}, wpp = liveSocket(), page = { reachable: true, reloads: 0, nodes: [], asked: 0 };
  const node = () => ({ style: {}, setAttribute() {}, addEventListener() {}, appendChild() {} });
  const target = {
    Object, String, Promise, Number, WeakMap, WeakSet, Set, Math, Reflect, Proxy, Date: { now: () => clock },
    location: { origin: "https://web.whatsapp.com" }, WPP: wpp, setTimeout: () => 1, setInterval: () => 1,
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    navigator: { onLine: true, mediaDevices: { getUserMedia: async () => page.stream } },
    sessionStorage: { getItem: (key) => session[key] ?? null, setItem: (key, value) => { session[key] = value; }, removeItem: (key) => { delete session[key]; } },
    document: { visibilityState: "hidden", documentElement: node(), createElement: node, addEventListener() {},
      getElementById: (id) => (id === "pane-side" ? {} : null), querySelector: () => null,
      querySelectorAll: (selector) => (selector.startsWith("audio") ? page.nodes : []) },
    __whatrustRecoverConnection: () => { page.reloads++; },
    __TAURI__: { core: { invoke: async (name, args) => {
      if (name === "whatsapp_reachable") { page.asked++; return page.reachable; }
      if (args?.msg) lines.push(args.msg);
    } } },
  };
  target.window = target;
  vm.runInNewContext(source, target, { filename: "sync-status.js" });
  return Object.assign(page, { target, lines, session, listeners, socket: wpp.whatsapp.Socket, wpp,
    async run(minutes, step = 30_000) {
      for (let left = minutes * 60_000; left > 0; left -= step) { clock += step; target.__wrSyncRefresh(); await setImmediate(); }
    } });
}

test("a session that stays down reconnects by itself, and waits longer each time", async () => {
  const page = reconnectPage();
  await page.run(60);
  assert.equal(page.reloads, 0, "a live session is left alone");
  page.socket.state = 2;
  await page.run(5); assert.equal(page.reloads, 0);
  await page.run(1); assert.equal(page.reloads, 1);
  assert.match(page.lines.at(-1), /reconnecting after 300s offline, attempt 1/);
  const next = reconnectPage(page.session);
  next.socket.state = 2;
  await next.run(14); assert.equal(next.reloads, 0);
  await next.run(2); assert.equal(next.reloads, 1);
  const cured = reconnectPage(page.session);
  await cured.run(5);
  assert.equal(cured.session["whatrust.autoReconnects"], "2", "a brief connection does not count");
  await cured.run(6);
  assert.deepEqual(cured.session, {}, "a working session forgets the attempts");
});

test("a frozen page still reconnects once it is checked again", async () => {
  const page = reconnectPage();
  page.socket.state = 2;
  await page.run(1);
  await page.run(100, 100 * 60_000); assert.equal(page.reloads, 0, "WhatsApp gets a minute first");
  await page.run(1.5); assert.equal(page.reloads, 1);
});

test("no reload without a network, during a handshake, or when WhatsApp is open elsewhere", async () => {
  const cut = reconnectPage(); cut.reachable = false; cut.socket.state = 2;
  await cut.run(30); assert.equal(cut.reloads, 0);
  assert.ok(cut.asked > 5 && cut.asked < 30, `asked about once a minute, not ${cut.asked} times`);
  cut.reachable = true; await cut.run(2); assert.equal(cut.reloads, 1);
  for (const state of [3, 4]) {
    const page = reconnectPage(); page.socket.state = state;
    await page.run(120); assert.equal(page.reloads, 0);
  }
  const offline = reconnectPage(); offline.socket.state = 2; offline.target.navigator.onLine = false;
  await offline.run(120); assert.equal(offline.reloads, 0);
});

test("a reload never interrupts what the user is doing", async () => {
  const live = { getTracks: () => [{ readyState: "live" }] };
  const cases = {
    lock: (page) => { page.target.__whatrustLocked = true; return () => { page.target.__whatrustLocked = false; }; },
    call: (page) => { page.wpp.whatsapp.CallStore = { activeCall: {} }; return () => { page.wpp.whatsapp.CallStore = {}; }; },
    video: (page) => { page.target.__wrVideoPopoutOpen = () => true; return () => { page.target.__wrVideoPopoutOpen = () => false; }; },
    reader: (page) => { page.target.__wrNewsPlaying = () => true; return () => { page.target.__wrNewsPlaying = () => false; }; },
    draft: (page) => { page.nodes = [{ textContent: "half a reply" }]; return () => { page.nodes = [{ textContent: "" }]; }; },
    voice: (page) => { page.target.document.querySelector = (selector) => (/audio-pause/.test(selector) ? {} : null);
      return () => { page.target.document.querySelector = () => null; }; },
    detached: (page) => { let on = true; page.target.__wrMediaInterruption = { voicePlaying: () => on }; return () => { on = false; }; },
    playback: (page) => { page.nodes = [{ paused: false }]; return () => { page.nodes = [{ paused: true }]; }; },
    listening: (page) => { page.target.__wrNewsListening = () => true; return () => { page.target.__wrNewsListening = () => false; }; },
    microphone: (page) => { page.stream = live; page.target.navigator.mediaDevices.getUserMedia(); return () => { live.getTracks = () => [{ readyState: "ended" }]; }; },
  };
  for (const [name, start] of Object.entries(cases)) {
    const page = reconnectPage(), stop = start(page);
    page.socket.state = 2;
    await page.run(60); assert.equal(page.reloads, 0, name);
    stop();
    await page.run(2); assert.equal(page.reloads, 1, `${name} ended`);
  }
  const typing = reconnectPage(); typing.socket.state = 2;
  for (let i = 0; i < 20; i++) { await typing.run(1); typing.listeners.keydown.forEach((fn) => fn()); }
  assert.equal(typing.reloads, 0);
  await typing.run(3); assert.equal(typing.reloads, 1);
  const reading = reconnectPage(); reading.socket.state = 2;
  for (let i = 0; i < 20; i++) { await reading.run(1); reading.listeners.wheel.forEach((fn) => fn()); }
  assert.equal(reading.reloads, 0, "scrolling");
  await reading.run(3); assert.equal(reading.reloads, 1);
});

test("a page without WA-JS asks for it on every check until it is there", async () => {
  const page = reconnectPage(); let asked = 0;
  page.target.__wrWajsCheck = () => { asked++; };
  await page.run(1); assert.equal(asked, 0);
  page.target.WPP = undefined;
  await page.run(2); assert.equal(asked, 4);
});
