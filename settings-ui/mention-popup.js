const invoke = window.__TAURI__
  ? window.__TAURI__.core.invoke
  : () => Promise.reject(new Error("WhatsApp is still opening. Try again."));

function initials(name) {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean).slice(0, 2);
  const letters = parts.map((part) => part[0]).join("");
  return (letters || "?").toUpperCase();
}

function when(at) {
  const date = new Date(Number(at) || 0);
  if (!at || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function showError(message) {
  const node = document.getElementById("error");
  node.removeAttribute("data-success");
  node.textContent = message || "";
}

// The reply box shows its rows and grows with what is typed. Past the
// stylesheet's max-height it scrolls.
function fitReply() {
  const box = document.getElementById("text");
  if (box.hidden) return;
  const content = document.querySelector(".message-content");
  const scrolled = content.scrollTop;
  box.style.height = "";
  if (box.scrollHeight > box.clientHeight) box.style.height = `${box.scrollHeight}px`;
  content.scrollTop = scrolled;
}

// Measure the content at the current width, including controls outside the
// scroll area. Native code applies the screen limit and respects manual sizes.
let resizeFrame = 0;
let resizeTimer = 0;
function schedulePopupResize() {
  if (resizeFrame) cancelAnimationFrame(resizeFrame);
  if (resizeTimer) clearTimeout(resizeTimer);
  const measure = () => {
    if (resizeFrame) cancelAnimationFrame(resizeFrame);
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeFrame = 0;
    resizeTimer = 0;
    fitReply();
    const content = document.querySelector(".message-content");
    const card = document.querySelector(".card");
    const children = Array.from(content.children).filter((child) => child.getClientRects().length);
    const gap = parseFloat(getComputedStyle(content).rowGap) || 0;
    const video = document.getElementById("incoming-video");
    const player = document.getElementById("video-player");
    let naturalVideoHeight = 0;
    if (!player.hidden && !video.hidden) {
      const available = Math.max(1, content.clientHeight);
      video.style.maxHeight = `${Math.min(180, available)}px`;
      naturalVideoHeight = Math.min(180, video.videoWidth && video.videoHeight
        ? content.clientWidth * video.videoHeight / video.videoWidth : 180);
    }
    let contentHeight = children.reduce((sum, child) => sum + child.offsetHeight, 0)
      + Math.max(0, children.length - 1) * gap;
    if (naturalVideoHeight) contentHeight += Math.max(0, naturalVideoHeight - video.offsetHeight);
    const fixedHeight = window.innerHeight - content.clientHeight
      + Math.max(0, card.scrollHeight - card.clientHeight);
    // Keep the reply controls and a small message area visible even when
    // recording, attachments, or wrapped button labels make the form taller.
    const minimumHeight = Math.ceil(fixedHeight + 44);
    invoke("mention_resize", { height: Math.ceil(fixedHeight + contentHeight), minimumHeight }).catch(() => {});
  };
  resizeFrame = requestAnimationFrame(measure);
  // WebKit may suspend animation frames for a background popup even though
  // transcript polling continues. Do not leave the window at its old size.
  resizeTimer = setTimeout(measure, 100);
}
window.__whatrustResizeMention = schedulePopupResize;

let loadSequence = 0;
let interruptionVideoActive = false;
let interruptionVideoId = "";
let interruptionVideoSerial = 0;
let interruptionVideoTransfer = null;
function releaseInlineVideoInterruption() {
  if (!interruptionVideoActive) return;
  const id = interruptionVideoId;
  interruptionVideoActive = false;
  interruptionVideoId = "";
  if (interruptionVideoTransfer?.id === id) {
    // The new window may take ownership. Only release this source if that
    // transfer fails; otherwise its close event will release the new source.
    interruptionVideoTransfer.releaseOnFailure = true;
  } else {
    invoke("media_interruption_event", { event: "end", id }).catch(() => {});
  }
}
async function load() {
  const sequence = ++loadSequence;
  const card = await invoke("mention_card");
  if (sequence !== loadSequence) return false;
  if (currentMessage && currentMessage !== card.msg_id && heardStarting && !voiceContinuing) return false;
  currentSelectionRevision = card.selection_revision || 0;
  const selectionChanged = currentMessage !== card.msg_id;
  if (selectionChanged) {
    pendingVoiceReveal = null;
    releaseInlineVideoInterruption();
    if (!voiceContinuing) voiceGeneration += 1;
    currentMessage = card.msg_id;
    showError("");
    const video = document.getElementById("incoming-video");
    video.pause();
    video.removeAttribute("src");
    video.hidden = true;
    video.playbackRate = 1;
    document.getElementById("video-speed").value = "1";
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    videoUrl = "";
    if (videoRequest) invoke("mention_video_release", { request: videoRequest }).catch(() => {});
    videoRequest = "";
    videoLoading = false;
    videoLoadPromise = null;
    document.getElementById("video-load").disabled = false;
    document.getElementById("video-popout").disabled = false;
    document.getElementById("video-load").hidden = false;
    document.getElementById("video-load-label").textContent = window.t ? window.t("Play video") : "Play video";
    const audio = document.getElementById("heard-audio");
    audio.pause();
    if (!voiceContinuing) heardSpeedIndex = 0;
    audio.playbackRate = SPEEDS[heardSpeedIndex];
    document.getElementById("heard-speed").textContent = SPEEDS[heardSpeedIndex].toFixed(1) + "x";
    audio.removeAttribute("src");
    if (heardUrl) URL.revokeObjectURL(heardUrl);
    heardUrl = "";
    heardLoading = false;
    clearTimeout(transcriptTimer);
    transcriptWatchId += 1;
    transcriptTries = 0;
    transcriptPlaceholder = false;
    document.getElementById("heard-transcript").textContent = "";
    document.getElementById("heard-transcript").hidden = true;
    document.getElementById("heard-play").classList.remove("playing");
    document.getElementById("heard-play").disabled = false;
  }
  const history = document.getElementById("history");
  const laterHistory = document.getElementById("later-history");
  history.replaceChildren();
  laterHistory.replaceChildren();
  for (const item of card.history || []) {
    const row = document.createElement("div");
    row.className = "earlier-message";
    const who = document.createElement("strong");
    who.textContent = [item.sender_name || "WhatsApp", when(item.at_ms)].filter(Boolean).join(" · ");
    row.appendChild(who);
    if (item.preview) {
      const image = document.createElement("img");
      image.src = item.preview;
      image.alt = "Photo";
      row.appendChild(image);
    }
    const text = document.createElement("span");
    text.textContent = item.body || (item.voice || item.preview ? "" : item.video ? "Video" : "New message");
    row.appendChild(text);
    if (item.voice || item.video) row.appendChild(earlierPlayer(item));
    if (item.voice) row.appendChild(earlierTranscript(item));
    const select = document.createElement("button");
    select.type = "button";
    select.className = "select-message";
    select.textContent = item.voice || item.video ? "Reply" : "Select to reply";
    select.addEventListener("click", () => selectMessage(item.msg_id));
    row.appendChild(select);
    (item.later ? laterHistory : history).appendChild(row);
  }
  const sender = card.sender_name || "WhatsApp";
  document.getElementById("sender").textContent = sender;
  document.getElementById("avatar").textContent = initials(sender);
  const meta = [card.chat_name, when(card.at_ms), card.account_name].filter(Boolean);
  document.getElementById("meta").textContent = meta.join(" · ");
  const picture = document.getElementById("incoming");
  const text = document.getElementById("body-text");
  if (card.preview && !card.video) {
    picture.hidden = false;
    picture.onerror = () => {
      picture.hidden = true;
      picture.removeAttribute("src");
      if (!text.textContent) text.textContent = "Photo";
    };
    picture.src = card.preview;
  } else {
    picture.hidden = true;
    picture.removeAttribute("src");
  }
  const poster = document.getElementById("video-poster");
  poster.hidden = !card.preview;
  if (card.preview) poster.src = card.preview; else poster.removeAttribute("src");
  document.getElementById("video-player").hidden = !card.video;
  text.textContent = card.body || (card.preview || card.voice || card.video ? "" : "New message");
  document.getElementById("body").hidden = !!((card.voice || card.video) && !card.body && (!card.preview || card.video));
  document.getElementById("heard").hidden = !card.voice;
  if (card.voice) {
    showHeard(card);
    if (selectionChanged) pendingVoiceReveal = revealSelectedVoice();
  }
  schedulePopupResize();
  return true;
}

async function selectMessage(msgId) {
  voiceGeneration += 1;
  heardStarting = false;
  voiceContinuing = false;
  try {
    await invoke("mention_select", { msgId });
    await load();
    return currentMessage === msgId;
  } catch (error) {
    showError(String(error));
    return false;
  }
}

// A recording that is not the selected message keeps its own play button. One
// press selects it and starts it in the full player, which takes its place.
function earlierPlayer(item) {
  const player = document.createElement("div");
  player.className = "earlier-player";
  const play = document.createElement("button");
  play.type = "button";
  play.className = "round-play";
  play.setAttribute("aria-label", item.voice ? "Play the voice note" : "Play video");
  play.appendChild(document.querySelector("#heard-play .icon-play").cloneNode(true));
  play.addEventListener("click", async () => {
    play.disabled = true;
    if (await selectMessage(item.msg_id)) {
      if (item.voice) await playHeard(false);
      else await loadIncomingVideo(true);
    }
    play.disabled = false;
  });
  player.appendChild(play);
  const length = document.createElement("span");
  length.className = "earlier-length";
  length.textContent = item.seconds ? clockText(item.seconds) : "";
  player.appendChild(length);
  return player;
}

// Rows are rebuilt whenever a message arrives, so finished text is kept.
const earlierTranscripts = new Map();
function earlierTranscript(item) {
  const node = document.createElement("p");
  node.className = "earlier-transcript";
  node.textContent = earlierTranscripts.get(item.msg_id) || "";
  node.hidden = !node.textContent;
  // The row joins the page after this returns.
  if (node.hidden) setTimeout(() => watchEarlierTranscript(item.msg_id, node, 0), 0);
  return node;
}

async function watchEarlierTranscript(msgId, node, tries) {
  if (!node.isConnected) return;
  let view = null;
  try { view = await invoke("mention_transcript", { msgId }); } catch {}
  if (!node.isConnected || view?.status === "disabled") return;
  if (view?.status !== "ready") {
    setTimeout(() => watchEarlierTranscript(msgId, node, tries + 1), view && tries < 20 ? 2000 : 15000);
    return;
  }
  const text = transcriptText(view);
  earlierTranscripts.set(msgId, text);
  const content = document.querySelector(".message-content");
  const atNote = pendingVoiceReveal !== null && Math.abs(content.scrollTop - pendingVoiceReveal) < 1;
  const before = content.scrollHeight;
  node.textContent = text;
  node.hidden = false;
  // Text added above must not push what is being read out of view.
  if (atNote) pendingVoiceReveal = revealSelectedVoice();
  else if (content.scrollTop > 0 && node.closest("#history")) content.scrollTop += content.scrollHeight - before;
  schedulePopupResize();
}

function transcriptText(view) {
  const text = String(view.text || "").trim();
  const translation = String(view.translation || "").trim();
  return text ? (translation ? text + "\n" + translation : text) : "No speech recognized.";
}

window.__whatrustRefreshMention = () => load().catch((error) => showError(String(error)));

let heardUrl = "";
let videoUrl = "";
let videoLoading = false;
let videoRequest = "";
let videoLoadPromise = null;
let currentMessage = "";
window.__whatrustMentionTarget = () => currentMessage;
let heardLoading = false;
let heardStarting = false;
let voiceContinuing = false;
let voiceGeneration = 0;
let currentSelectionRevision = 0;
let voiceStopPromise = Promise.resolve();
let heardSeconds = 0;
let transcriptTries = 0;
let transcriptPlaceholder = false;
let transcriptTimer = 0;
let transcriptWatchId = 0;
let pendingVoiceReveal = null;

function showHeard(card) {
  heardSeconds = Number(card.seconds) || 0;
  document.getElementById("heard").hidden = false;
  document.getElementById("heard-duration").textContent = clockText(heardSeconds);
  clearTimeout(transcriptTimer);
  watchTranscript(++transcriptWatchId);
}

function revealSelectedVoice() {
  const content = document.querySelector(".message-content");
  const heard = document.getElementById("heard");
  // Earlier messages precede the selected note. Start at the note so both its
  // player and the beginning of its transcript are visible without scrolling.
  content.scrollTop += heard.getBoundingClientRect().top - content.getBoundingClientRect().top;
  return content.scrollTop;
}

function paintHeard() {
  const audio = document.getElementById("heard-audio");
  const decoded = Number.isFinite(audio.duration) && audio.duration ? audio.duration : 0;
  const duration = decoded || heardSeconds;
  const ratio = duration ? Math.min(1, (audio.currentTime || 0) / duration) : 0;
  document.querySelector("#heard-progress i").style.width = (ratio * 100) + "%";
  const at = !decoded || (audio.paused && audio.currentTime < 0.2) ? duration : audio.currentTime;
  document.getElementById("heard-duration").textContent = clockText(at);
}

function setTranscript(text, placeholder) {
  const node = document.getElementById("heard-transcript");
  transcriptPlaceholder = placeholder;
  node.textContent = text;
  node.hidden = false;
  if (pendingVoiceReveal !== null) {
    const content = document.querySelector(".message-content");
    if (Math.abs(content.scrollTop - pendingVoiceReveal) < 1) {
      pendingVoiceReveal = revealSelectedVoice();
    } else {
      pendingVoiceReveal = null;
    }
    if (!placeholder) pendingVoiceReveal = null;
  }
  schedulePopupResize();
}

async function watchTranscript(watchId) {
  const message = currentMessage;
  let view;
  try { view = await invoke("mention_transcript"); }
  catch {
    if (message === currentMessage && watchId === transcriptWatchId) {
      transcriptTimer = setTimeout(() => watchTranscript(watchId), 15000);
    }
    return;
  }
  if (message !== currentMessage || watchId !== transcriptWatchId) return;
  const node = document.getElementById("heard-transcript");
  if (!view || view.status === "disabled") {
    if (transcriptPlaceholder || !node.textContent) node.hidden = true;
    return;
  }
  if (view.status === "ready") {
    setTranscript(transcriptText(view), false);
    return;
  }
  if (view.status === "error") {
    // It is sent again only from the chat, so stop saying it is on its way.
    if (transcriptPlaceholder) {
      node.hidden = true;
      schedulePopupResize();
    }
    transcriptTimer = setTimeout(() => watchTranscript(watchId), 15000);
    return;
  }
  // Keep looking while the popup is open: long notes can take more than 40
  // seconds. Back off after the initial wait and hide the temporary label.
  if (transcriptTries < 20 && (transcriptPlaceholder || !node.textContent)) {
    setTranscript("Transcribing…", true);
  } else if (transcriptTries >= 20 && transcriptPlaceholder) {
    node.hidden = true;
    schedulePopupResize();
  }
  transcriptTries += 1;
  transcriptTimer = setTimeout(() => watchTranscript(watchId), transcriptTries <= 20 ? 2000 : 15000);
}

const openButton = document.getElementById("open");
const markReadButton = document.getElementById("mark-read");
const sendButton = document.getElementById("send");

function setActionPending(pending) {
  openButton.disabled = pending;
  markReadButton.disabled = pending;
  sendButton.disabled = pending;
  document.getElementById("react").disabled = pending;
  // Closing the window while a reply is in flight would leave the user with a
  // send whose outcome they cannot see. The native close button is blocked the
  // same way on the Rust side.
  const close = document.getElementById("close");
  if (close) close.disabled = pending;
  updateEmojiAvailability();
}

window.__whatrustMentionReact = async function (emoji, targetMsgId) {
  if (sendButton.disabled) return;
  setActionPending(true);
  showError("");
  try {
    const confirmed = await invoke("mention_reply", { text: emoji, kind: "reaction", targetMsgId });
    const status = confirmed === false ? "Reaction submitted." : "Reaction sent.";
    showError(window.t ? window.t(status) : status);
    document.getElementById("error").setAttribute("data-success", "");
  } catch (error) {
    showError(String(error?.message || error));
  } finally {
    setActionPending(false);
  }
};

async function chatAction(command) {
  if (sendButton.disabled) return;
  setActionPending(true);
  showError("");
  try {
    await invoke(command);
  } catch (error) {
    showError(String(error));
  } finally {
    setActionPending(false);
  }
}

const FILE_MAX = 8 * 1024 * 1024;
const VOICE_WAV_MAX = 8 * 1024 * 1024;
const VOICE_RATE = 16000;
const SPEEDS = [1, 1.5, 2];
let speedIndex = 0;
let heardSpeedIndex = 0;
let attached = null;
let attachmentUrl = "";
let voiceBlob = null;
let voiceUrl = "";
let voiceSeconds = 0;
let recorder = null;
let recordStream = null;

function bytesToBase64(bytes) {
  let binary = "";
  const step = 0x2000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

let voiceEpoch = 0;
let voiceStarting = false;

function updateEmojiAvailability() {
  document.getElementById("emoji").disabled = sendButton.disabled || voiceStarting || !!voiceBlob
    || !!(recorder && recorder.state === "recording");
  syncDraft();
}

// The native side keeps the selected message, and the popup itself, while
// something here is unsent.
let reportedDraft = null;
function syncDraft() {
  const active = voiceStarting || !!voiceBlob || !!attached || !!(recorder && recorder.state === "recording")
    || !!document.getElementById("text").value?.trim();
  if (active === reportedDraft) return;
  reportedDraft = active;
  invoke("mention_draft", { active }).catch(() => { reportedDraft = null; });
}

function clearVoice() {
  voiceEpoch += 1;
  stopMeters();
  if (recorder && recorder.state === "recording") recorder.stop();
  if (recordStream) recordStream.getTracks().forEach((track) => track.stop());
  recordStream = null;
  recorder = null;
  voiceBlob = null;
  voiceSeconds = 0;
  resetPlayer();
  if (voiceUrl) URL.revokeObjectURL(voiceUrl);
  voiceUrl = "";
  const button = document.getElementById("voice");
  button.classList.remove("recording");
  button.setAttribute("aria-label", "Record a voice note");
  document.getElementById("text").hidden = false;
  updateEmojiAvailability();
}

function imageMime(file) {
  const type = file.type || "";
  if (type.startsWith("image/")) return type;
  const name = String(file.name || "").toLowerCase();
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".gif")) return "image/gif";
  if (name.endsWith(".webp")) return "image/webp";
  if (name.endsWith(".bmp")) return "image/bmp";
  if (name.endsWith(".heic")) return "image/heic";
  if (name.endsWith(".heif")) return "image/heif";
  if (name.endsWith(".avif")) return "image/avif";
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  return "";
}

function clearAttachmentPreview() {
  const img = document.getElementById("attachment-preview");
  img.onload = null;
  img.onerror = null;
  img.hidden = true;
  img.removeAttribute("src");
  if (attachmentUrl) URL.revokeObjectURL(attachmentUrl);
  attachmentUrl = "";
}

function clearFile() {
  attached = null;
  document.getElementById("file").value = "";
  document.getElementById("attachment").hidden = true;
  document.getElementById("attachment-name").textContent = "";
  clearAttachmentPreview();
  syncDraft();
}

function wavBytes(samples, rate) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const view = new DataView(buf);
  const mark = (at, text) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i));
  };
  mark(0, "RIFF");
  view.setUint32(4, 36 + n * 2, true);
  mark(8, "WAVE");
  mark(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  mark(36, "data");
  view.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    let sample = samples[i];
    if (sample > 1) sample = 1;
    if (sample < -1) sample = -1;
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

async function voiceWav(blob) {
  let ctx;
  try {
    ctx = new AudioContext();
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    const frames = Math.max(1, Math.ceil(decoded.duration * VOICE_RATE));
    const offline = new OfflineAudioContext(1, frames, VOICE_RATE);
    const mixed = offline.createBuffer(1, decoded.length, decoded.sampleRate);
    const target = mixed.getChannelData(0);
    const count = decoded.numberOfChannels || 1;
    for (let c = 0; c < count; c++) {
      const src = decoded.getChannelData(c);
      for (let i = 0; i < src.length; i++) target[i] += src[i] / count;
    }
    const source = offline.createBufferSource();
    source.buffer = mixed;
    source.connect(offline.destination);
    source.start();
    const rendered = await offline.startRendering();
    return wavBytes(rendered.getChannelData(0), VOICE_RATE);
  } catch (error) {
    throw new Error("The voice note could not be prepared.");
  } finally {
    if (ctx) ctx.close().catch(() => {});
  }
}

async function alreadyOgg(blob) {
  if (!String(blob.type || "").includes("ogg")) return null;
  const head = new Uint8Array(await blob.slice(0, 128).arrayBuffer());
  let text = "";
  for (let i = 0; i < head.length; i++) text += String.fromCharCode(head[i]);
  if (!text.startsWith("OggS") || !text.includes("OpusHead")) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

async function payload() {
  const text = document.getElementById("text").value;
  if (voiceBlob) {
    const ogg = await alreadyOgg(voiceBlob);
    const bytes = ogg || (await voiceWav(voiceBlob));
    if (!bytes.length) throw new Error("The recording was empty. Try again.");
    if (bytes.length > VOICE_WAV_MAX) throw new Error("The voice note is too long.");
    return {
      text: "",
      kind: "voice",
      filename: ogg ? "voice.ogg" : "voice.wav",
      mime: ogg ? "audio/ogg" : "audio/wav",
      data: bytesToBase64(bytes),
    };
  }
  if (attached) {
    if (attached.size > FILE_MAX) throw new Error("The file is larger than 8 MB.");
    const bytes = new Uint8Array(await attached.arrayBuffer());
    return {
      text,
      kind: "file",
      filename: attached.name || "file",
      mime: imageMime(attached) || attached.type || "application/octet-stream",
      data: bytesToBase64(bytes),
    };
  }
  return { text: text.trim(), kind: "text", filename: "", mime: "", data: "" };
}

async function send(event) {
  event.preventDefault();
  if (sendButton.disabled) return;
  // Capture the message on screen now. A new alert can replace the card while
  // a voice note is being decoded, and the reply must stay on this message.
  const target = currentMessage;
  setActionPending(true);
  showError("");
  const text = document.getElementById("text");
  try {
    if (recorder && recorder.state === "recording") await finishRecording();
    const body = await payload();
    if (body.kind === "text" && !body.text) throw new Error("Write a reply.");
    await invoke("mention_reply", { ...body, targetMsgId: target });
    // The popup stays open when more arrived during the send.
    clearVoice();
    clearFile();
    text.value = "";
    fitReply();
    syncDraft();
    setActionPending(false);
    await load().catch(() => {});
  } catch (error) {
    showError(String(error?.message || error));
    setActionPending(false);
    text.focus();
  }
}

document.getElementById("file").addEventListener("change", () => {
  const file = document.getElementById("file").files[0];
  if (!file) return;
  clearVoice();
  attached = file;
  clearAttachmentPreview();
  document.getElementById("attachment-name").textContent = file.name;
  document.getElementById("attachment").hidden = false;
  syncDraft();
  const mime = imageMime(file);
  if (!mime) return;
  attachmentUrl = URL.createObjectURL(file);
  const img = document.getElementById("attachment-preview");
  img.onload = () => { img.hidden = false; };
  img.onerror = () => {
    img.hidden = true;
    img.removeAttribute("src");
  };
  img.src = attachmentUrl;
});
document.getElementById("attachment-clear").addEventListener("click", clearFile);
document.getElementById("attach").addEventListener("click", () => {
  document.getElementById("file").click();
});
const WAVE_BARS = 28;
let audioCtx = null;
let meterSource = null;
let analyser = null;
let waveLevels = [];
let waveTimer = 0;
let clockTimer = 0;
let recordStarted = 0;

function micError(error) {
  const name = error && error.name;
  if (name === "NotAllowedError" || name === "SecurityError") {
    showError("Allow microphone access for whatRust in System Settings, then try again.");
  } else if (name === "NotFoundError" || name === "OverconstrainedError") {
    showError("No microphone was found.");
  } else {
    showError("The microphone is not available.");
  }
}

function ensureWave() {
  const wave = document.getElementById("voice-wave");
  if (wave.childElementCount) return;
  for (let i = 0; i < WAVE_BARS; i++) {
    wave.appendChild(document.createElement("i"));
  }
}

function paintWave() {
  const bars = document.getElementById("voice-wave").children;
  for (let i = 0; i < bars.length; i++) {
    const level = waveLevels[i] || 0;
    bars[i].style.height = (4 + Math.round(level * 18)) + "px";
  }
}

function sampleLevel() {
  if (!analyser) return 0.12;
  const data = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i++) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.max(0.08, Math.min(1, Math.sqrt(sum / data.length) * 4));
}

function startMeters(stream) {
  ensureWave();
  waveLevels = Array(WAVE_BARS).fill(0.12);
  paintWave();
  stopMeters();
  try {
    audioCtx = new AudioContext();
    meterSource = audioCtx.createMediaStreamSource(stream);
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    meterSource.connect(analyser);
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch (error) {
    analyser = null;
  }
  recordStarted = Date.now();
  document.getElementById("voice-time").textContent = "0:00";
  document.getElementById("voice-status").hidden = false;
  document.getElementById("text").hidden = true;
  clockTimer = setInterval(() => {
    const secs = Math.floor((Date.now() - recordStarted) / 1000);
    const min = Math.floor(secs / 60);
    const sec = String(secs % 60).padStart(2, "0");
    document.getElementById("voice-time").textContent = min + ":" + sec;
  }, 200);
  waveTimer = setInterval(() => {
    waveLevels.push(sampleLevel());
    if (waveLevels.length > WAVE_BARS) waveLevels.shift();
    paintWave();
  }, 90);
}

function stopMeters() {
  if (clockTimer) clearInterval(clockTimer);
  if (waveTimer) clearInterval(waveTimer);
  clockTimer = 0;
  waveTimer = 0;
  if (meterSource) {
    try { meterSource.disconnect(); } catch (error) {}
    meterSource = null;
  }
  if (analyser) {
    try { analyser.disconnect(); } catch (error) {}
  }
  analyser = null;
  const ctx = audioCtx;
  audioCtx = null;
  // Closing the context in the same turn as stopping the microphone kills
  // this webview on macOS. The popup would then reload and drop the take.
  if (ctx) setTimeout(() => { ctx.close().catch(() => {}); }, 400);
  const status = document.getElementById("voice-status");
  if (status) status.hidden = true;
}

function finishRecording() {
  if (!recorder || recorder.state !== "recording") return Promise.resolve();
  return new Promise((resolve) => {
    const rec = recorder;
    const previous = rec.onstop;
    rec.onstop = (event) => {
      if (typeof previous === "function") previous(event);
      resolve();
    };
    try { rec.stop(); }
    catch (error) { resolve(); }
  });
}

function voiceMime() {
  if (!window.MediaRecorder || typeof MediaRecorder.isTypeSupported !== "function") return "";
  if (MediaRecorder.isTypeSupported("audio/ogg;codecs=opus")) return "audio/ogg;codecs=opus";
  if (MediaRecorder.isTypeSupported("audio/webm;codecs=opus")) return "audio/webm;codecs=opus";
  if (MediaRecorder.isTypeSupported("audio/mp4")) return "audio/mp4";
  return "";
}

document.getElementById("voice").addEventListener("click", async () => {
  if (voiceStarting) return;
  if (recorder && recorder.state === "recording") {
    recorder.stop();
    return;
  }
  if (voiceBlob) {
    clearVoice();
    return;
  }
  clearFile();
  voiceStarting = true;
  updateEmojiAvailability();
  const epoch = voiceEpoch;
  let stream;
  try {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      throw new Error("no-mic");
    }
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (error) {
    voiceStarting = false;
    updateEmojiAvailability();
    micError(error);
    return;
  }
  voiceStarting = false;
  updateEmojiAvailability();
  if (epoch !== voiceEpoch) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }
  recordStream = stream;
  const mime = voiceMime();
  let rec;
  try {
    rec = new MediaRecorder(recordStream, mime ? { mimeType: mime } : undefined);
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    recordStream = null;
    micError(error);
    return;
  }
  recorder = rec;
  const chunks = [];
  rec.ondataavailable = (event) => {
    if (event.data && event.data.size) chunks.push(event.data);
  };
  rec.onstop = () => {
    stopMeters();
    if (recordStream) recordStream.getTracks().forEach((track) => track.stop());
    recordStream = null;
    const button = document.getElementById("voice");
    button.classList.remove("recording");
    document.getElementById("text").hidden = false;
    if (epoch !== voiceEpoch) return;
    const blob = new Blob(chunks, { type: rec.mimeType || mime || "audio/webm" });
    if (!blob.size) {
      showError("The recording was empty. Try again.");
      button.setAttribute("aria-label", "Record a voice note");
      updateEmojiAvailability();
      return;
    }
    voiceBlob = blob;
    updateEmojiAvailability();
    voiceSeconds = Math.max(1, Math.round((Date.now() - recordStarted) / 1000));
    if (voiceUrl) URL.revokeObjectURL(voiceUrl);
    voiceUrl = URL.createObjectURL(voiceBlob);
    showVoicePlayer();
    button.setAttribute("aria-label", "Cancel the recording");
  };
  try {
    rec.start(250);
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    recordStream = null;
    recorder = null;
    micError(error);
    return;
  }
  startMeters(stream);
  updateEmojiAvailability();
  document.getElementById("voice").classList.add("recording");
  document.getElementById("voice").setAttribute("aria-label", "Stop recording");
  showError("");
});

function clockText(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
}

function resetPlayer() {
  speedIndex = 0;
  const audio = document.getElementById("voice-preview");
  audio.pause();
  audio.playbackRate = SPEEDS[0];
  audio.removeAttribute("src");
  const play = document.getElementById("voice-play");
  play.classList.remove("playing");
  play.setAttribute("aria-label", "Play the voice note");
  document.getElementById("voice-speed").textContent = SPEEDS[0].toFixed(1) + "x";
  document.querySelector("#voice-progress i").style.width = "0";
  document.getElementById("voice-duration").textContent = "";
  document.getElementById("voice-player").hidden = true;
}

function showVoicePlayer() {
  speedIndex = 0;
  document.getElementById("voice-speed").textContent = SPEEDS[0].toFixed(1) + "x";
  const play = document.getElementById("voice-play");
  play.classList.remove("playing");
  play.setAttribute("aria-label", "Play the voice note");
  document.querySelector("#voice-progress i").style.width = "0";
  document.getElementById("voice-duration").textContent = clockText(voiceSeconds);
  document.getElementById("voice-player").hidden = false;
}

function paintPlayback() {
  const audio = document.getElementById("voice-preview");
  const decoded = Number.isFinite(audio.duration) && audio.duration ? audio.duration : 0;
  const duration = decoded || voiceSeconds;
  const ratio = duration ? Math.min(1, (audio.currentTime || 0) / duration) : 0;
  document.querySelector("#voice-progress i").style.width = (ratio * 100) + "%";
  const shown = !decoded || (audio.paused && audio.currentTime < 0.2) ? duration : audio.currentTime;
  document.getElementById("voice-duration").textContent = clockText(shown);
}

document.getElementById("voice-play").addEventListener("click", async () => {
  const audio = document.getElementById("voice-preview");
  const play = document.getElementById("voice-play");
  if (!voiceUrl) return;
  if (!audio.getAttribute("src")) {
    audio.preload = "auto";
    audio.src = voiceUrl;
  }
  if (audio.paused) {
    try { await audio.play(); } catch (error) { return; }
    play.classList.add("playing");
    play.setAttribute("aria-label", "Pause the voice note");
  } else {
    audio.pause();
    play.classList.remove("playing");
    play.setAttribute("aria-label", "Play the voice note");
  }
  paintPlayback();
});
document.getElementById("voice-speed").addEventListener("click", () => {
  speedIndex = (speedIndex + 1) % SPEEDS.length;
  const rate = SPEEDS[speedIndex];
  document.getElementById("voice-preview").playbackRate = rate;
  document.getElementById("voice-speed").textContent = rate.toFixed(1) + "x";
});
document.getElementById("voice-progress").addEventListener("click", (event) => {
  const audio = document.getElementById("voice-preview");
  const bar = event.currentTarget;
  if (!Number.isFinite(audio.duration) || !audio.duration) return;
  const rect = bar.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  audio.currentTime = ratio * audio.duration;
  paintPlayback();
});
const preview = document.getElementById("voice-preview");
preview.addEventListener("timeupdate", paintPlayback);
preview.addEventListener("loadedmetadata", paintPlayback);
preview.addEventListener("ended", () => {
  preview.currentTime = 0;
  const play = document.getElementById("voice-play");
  play.classList.remove("playing");
  play.setAttribute("aria-label", "Play the voice note");
  paintPlayback();
});

function base64ToBytes(data) {
  const binary = atob(data || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function loadIncomingVideo(autoplay) {
  if (videoRequest) return Promise.resolve(true);
  if (videoLoading) return videoLoadPromise;
  const message = currentMessage;
  const button = document.getElementById("video-load");
  const popout = document.getElementById("video-popout");
  const label = document.getElementById("video-load-label");
  const video = document.getElementById("incoming-video");
  const fallback = "Could not play this video. Open the chat to watch it.";
  videoLoading = true;
  button.disabled = true;
  popout.disabled = true;
  label.textContent = window.t ? window.t("Loading video…") : "Loading video…";
  showError("");
  videoLoadPromise = (async () => {
  let info, keep = false;
  try {
    info = await invoke("mention_video_load");
    const parts = [];
    for (let offset = 0; offset < info.size; offset += 384 * 1024) {
      if (message !== currentMessage) return false;
      const data = await invoke("mention_video_chunk", { request: info.request, offset });
      const bytes = base64ToBytes(data);
      if (!bytes.length) throw new Error(fallback);
      parts.push(bytes);
    }
    if (message !== currentMessage) return false;
    videoUrl = URL.createObjectURL(new Blob(parts, { type: info.mime }));
    video.src = videoUrl;
    video.playbackRate = Number(document.getElementById("video-speed").value) || 1;
    videoRequest = info.request;
    keep = true;
    video.hidden = false;
    button.hidden = true;
    schedulePopupResize();
    // A browser may require another click after the asynchronous download;
    // the native video controls remain available in that case.
    if (autoplay) { try { await video.play(); } catch (_) {} }
    return true;
  } catch (error) {
    if (message === currentMessage) {
      const messageText = String((error && error.message) || error || fallback).replace(/^Error:\s*/, "");
      showError(window.t ? window.t(messageText) : messageText);
    }
    return false;
  } finally {
    if (!keep && info && info.request) invoke("mention_video_release", { request: info.request }).catch(() => {});
    if (message === currentMessage) {
      videoLoading = false;
      videoLoadPromise = null;
      button.disabled = false;
      popout.disabled = false;
      label.textContent = window.t ? window.t("Play video") : "Play video";
    }
  }
  })();
  return videoLoadPromise;
}
document.getElementById("video-load").addEventListener("click", () => { loadIncomingVideo(true); });
document.getElementById("video-speed").addEventListener("change", (event) => {
  document.getElementById("incoming-video").playbackRate = Number(event.target.value);
});
document.getElementById("incoming-video").addEventListener("loadedmetadata", schedulePopupResize);
async function popOutVideo(snapshot) {
  const message = currentMessage;
  const alreadyLoaded = !!videoRequest;
  if (!await loadIncomingVideo(false) || message !== currentMessage) return;
  const video = document.getElementById("incoming-video");
  const button = document.getElementById("video-popout");
  const movedInterruption = interruptionVideoActive ? interruptionVideoId : null;
  const transfer = movedInterruption ? { id: movedInterruption, releaseOnFailure: false } : null;
  interruptionVideoTransfer = transfer;
  button.disabled = true;
  try {
    await invoke("mention_video_popout", {
      request: videoRequest, position: snapshot?.position ?? (video.currentTime || 0),
      playing: snapshot?.playing ?? (alreadyLoaded ? !video.paused : true),
      rate: snapshot?.rate ?? video.playbackRate, volume: snapshot?.volume ?? video.volume,
      muted: snapshot?.muted ?? video.muted,
      interruptionId: movedInterruption,
    });
    if (message === currentMessage) {
      if (movedInterruption && interruptionVideoId === movedInterruption) {
        interruptionVideoActive = false;
        interruptionVideoId = "";
      }
      video.pause();
    }
  } catch (_) {
    if (transfer?.releaseOnFailure) {
      invoke("media_interruption_event", { event: "end", id: transfer.id }).catch(() => {});
    }
    if (message === currentMessage) {
      const error = "Could not open the video window.";
      showError(window.t ? window.t(error) : error);
    }
  } finally {
    if (interruptionVideoTransfer === transfer) interruptionVideoTransfer = null;
    if (message === currentMessage) button.disabled = false;
  }
}
let videoPopoutPending = false;
async function requestVideoPopout(snapshot) {
  if (videoPopoutPending) return;
  videoPopoutPending = true;
  try { await popOutVideo(snapshot); } finally { videoPopoutPending = false; }
}
document.getElementById("video-popout").addEventListener("click", () => requestVideoPopout());
const inlineVideo = document.getElementById("incoming-video");
inlineVideo.addEventListener("playing", () => {
  if (!interruptionVideoActive) {
    interruptionVideoActive = true;
    interruptionVideoId = `video-${++interruptionVideoSerial}`;
  }
  invoke("media_interruption_event", { event: "begin", id: interruptionVideoId }).catch(() => {});
});
function videoPlaybackSnapshot() {
  return { position: inlineVideo.currentTime || 0, playing: !inlineVideo.paused,
    rate: inlineVideo.playbackRate, volume: inlineVideo.volume, muted: inlineVideo.muted };
}
inlineVideo.addEventListener("webkitpresentationmodechanged", () => {
  if (inlineVideo.webkitPresentationMode !== "picture-in-picture") return;
  const snapshot = videoPlaybackSnapshot();
  inlineVideo.webkitSetPresentationMode("inline");
  requestVideoPopout(snapshot);
});
inlineVideo.addEventListener("enterpictureinpicture", () => {
  const snapshot = videoPlaybackSnapshot();
  if (document.pictureInPictureElement === inlineVideo) document.exitPictureInPicture().catch(() => {});
  requestVideoPopout(snapshot);
});
document.getElementById("incoming-video").addEventListener("error", () => {
  const video = document.getElementById("incoming-video");
  if (!video.getAttribute("src")) return;
  video.hidden = true;
  video.removeAttribute("src");
  if (videoUrl) URL.revokeObjectURL(videoUrl);
  videoUrl = "";
  if (videoRequest) invoke("mention_video_release", { request: videoRequest }).catch(() => {});
  videoRequest = "";
  document.getElementById("video-load").hidden = false;
  const error = "Could not play this video. Open the chat to watch it.";
  showError(window.t ? window.t(error) : error);
  schedulePopupResize();
});

async function playHeard(claimed, generation) {
  const audio = document.getElementById("heard-audio");
  const play = document.getElementById("heard-play");
  if (heardLoading) return;
  const message = currentMessage;
  const run = generation ?? ++voiceGeneration;
  heardLoading = true;
  heardStarting = !claimed;
  play.disabled = true;
  showError("");
  try {
    if (!claimed) {
      await voiceStopPromise;
      if (message !== currentMessage || run !== voiceGeneration) return;
      await invoke("mention_voice_begin", { msgId: message, revision: currentSelectionRevision });
      if (message !== currentMessage || run !== voiceGeneration) return;
      heardStarting = false;
      await load();
      if (message !== currentMessage || run !== voiceGeneration) return;
    }
    if (!audio.getAttribute("src")) {
      const media = await invoke("mention_listen");
      if (message !== currentMessage || run !== voiceGeneration) return;
      const bytes = base64ToBytes(media.data || "");
      if (!bytes.length) throw new Error("Could not play the voice note.");
      if (heardUrl) URL.revokeObjectURL(heardUrl);
      heardUrl = URL.createObjectURL(new Blob([bytes], { type: media.mime || "audio/wav" }));
      audio.src = heardUrl;
    }
    await audio.play();
    if (message !== currentMessage || run !== voiceGeneration) return;
    play.classList.add("playing");
    play.setAttribute("aria-label", "Pause the voice note");
    paintHeard();
  } catch (error) {
    if (message === currentMessage && run === voiceGeneration) {
      const detail = String((error && error.message) || error || "");
      showError(detail.replace(/^Error:\s*/, "") || "Could not play the voice note.");
      voiceStopPromise = invoke("mention_voice_stop", { msgId: message }).catch(() => {});
    }
  } finally {
    if (message === currentMessage && run === voiceGeneration) {
      heardStarting = false;
      heardLoading = false;
      play.disabled = false;
    }
  }
}

document.getElementById("heard-play").addEventListener("click", () => {
  const audio = document.getElementById("heard-audio");
  const play = document.getElementById("heard-play");
  if (heardLoading) return;
  if (audio.getAttribute("src") && !audio.paused) {
    voiceGeneration += 1;
    voiceContinuing = false;
    audio.pause();
    voiceStopPromise = invoke("mention_voice_stop", { msgId: currentMessage }).catch(() => {});
    play.classList.remove("playing");
    play.setAttribute("aria-label", "Play the voice note");
    paintHeard();
    return;
  }
  playHeard(false);
});
document.getElementById("heard-speed").addEventListener("click", () => {
  heardSpeedIndex = (heardSpeedIndex + 1) % SPEEDS.length;
  const rate = SPEEDS[heardSpeedIndex];
  document.getElementById("heard-audio").playbackRate = rate;
  document.getElementById("heard-speed").textContent = rate.toFixed(1) + "x";
});
document.getElementById("heard-progress").addEventListener("click", (event) => {
  const audio = document.getElementById("heard-audio");
  const bar = event.currentTarget;
  if (!Number.isFinite(audio.duration) || !audio.duration) return;
  const rect = bar.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  audio.currentTime = ratio * audio.duration;
  paintHeard();
});
const heardAudio = document.getElementById("heard-audio");
let interruptionVoiceActive = false;
heardAudio.addEventListener("playing", () => {
  interruptionVoiceActive = true;
  invoke("media_interruption_event", { event: "begin", id: "voice" }).catch(() => {});
});
heardAudio.addEventListener("pause", () => {
  if (interruptionVoiceActive && heardAudio.paused && !heardAudio.ended) {
    invoke("media_interruption_event", { event: "pause", id: "voice" }).catch(() => {});
  }
});
window.addEventListener("pagehide", () => {
  if (interruptionVoiceActive) {
    invoke("media_interruption_event", { event: "abandon", id: "voice" }).catch(() => {});
  }
});
heardAudio.addEventListener("timeupdate", paintHeard);
heardAudio.addEventListener("loadedmetadata", paintHeard);
heardAudio.addEventListener("ended", async () => {
  const message = currentMessage;
  const run = voiceGeneration;
  heardAudio.currentTime = 0;
  const play = document.getElementById("heard-play");
  play.classList.remove("playing");
  play.setAttribute("aria-label", "Play the voice note");
  paintHeard();
  voiceContinuing = true;
  play.disabled = true;
  let nextMessage = null;
  try {
    const next = nextMessage = await invoke("mention_voice_advance", { msgId: message });
    if (run !== voiceGeneration || (currentMessage !== message && currentMessage !== next)) return;
    if (!next) return;
    // A concurrent refresh can supersede this one; re-read the selected card.
    for (let attempt = 0; attempt < 3 && currentMessage !== next && run === voiceGeneration; attempt++) await load();
    if (run !== voiceGeneration) return;
    if (currentMessage !== next) {
      voiceStopPromise = invoke("mention_voice_stop", { msgId: next }).catch(() => {});
      const error = "Could not continue voice playback. Select the next note to play it.";
      showError(window.t ? window.t(error) : error);
      return;
    }
    voiceContinuing = false;
    await playHeard(true, run);
  } catch (error) {
    if (run === voiceGeneration && (message === currentMessage || nextMessage === currentMessage)) {
      voiceStopPromise = invoke("mention_voice_stop", { msgId: nextMessage || message }).catch(() => {});
      const detail = String((error && error.message) || error || "Could not continue voice playback.");
      showError(window.t ? window.t(detail) : detail);
    }
  } finally {
    if (run === voiceGeneration) {
      voiceContinuing = false;
      if (!heardLoading) play.disabled = false;
      if (interruptionVoiceActive && heardAudio.paused) {
        interruptionVoiceActive = false;
        invoke("media_interruption_event", { event: "end", id: "voice" }).catch(() => {});
      }
    }
  }
});

openButton.addEventListener("click", () => chatAction("mention_open"));
document.getElementById("body").addEventListener("click", () => chatAction("mention_open"));
markReadButton.addEventListener("click", () => chatAction("mention_mark_read"));
const close = document.getElementById("close");
close.hidden = window.__MENTION_NATIVE_FRAME === true;
close.addEventListener("click", () => {
  invoke("mention_dismiss").catch(() => {});
});
document.getElementById("reply").addEventListener("submit", send);
document.getElementById("text").addEventListener("keydown", (event) => {
  // Enter that confirms an input method composition is not a send.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    document.getElementById("reply").requestSubmit();
  }
});
document.getElementById("text").addEventListener("input", () => {
  syncDraft();
  fitReply();
  schedulePopupResize();
});
syncDraft();
const resizeObserver = new ResizeObserver(schedulePopupResize);
for (const selector of ["#history", "#later-history", "#body-text", "#incoming", "#video-player", ".message-content", "#heard", "#reply"]) {
  resizeObserver.observe(document.querySelector(selector));
}
window.addEventListener("resize", schedulePopupResize);
load().catch((error) => showError(String(error)));
