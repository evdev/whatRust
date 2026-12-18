const invoke = window.__TAURI__.core.invoke;
const video = document.getElementById("video");
const status = document.getElementById("status");
const speed = document.getElementById("video-speed");
let videoUrl = "";
video.addEventListener("playing", () => {
  invoke("media_interruption_event", { event: "begin", id: "video" }).catch(() => {});
});

function fail() {
  const message = "Could not play this video. Open the chat to watch it.";
  status.textContent = window.t ? window.t(message) : message;
  status.hidden = false;
  video.hidden = true;
}

video.addEventListener("error", fail);
speed.addEventListener("change", () => { video.playbackRate = Number(speed.value); });
window.addEventListener("unload", () => { if (videoUrl) URL.revokeObjectURL(videoUrl); });

async function loadVideo() {
  const info = await invoke("notification_video_info");
  const parts = [];
  for (let offset = 0; offset < info.size; offset += 384 * 1024) {
    const binary = atob(await invoke("notification_video_chunk", { offset }));
    if (!binary.length) throw new Error("empty video chunk");
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    parts.push(bytes);
  }
  videoUrl = URL.createObjectURL(new Blob(parts, { type: info.mime }));
  video.src = videoUrl;
  video.volume = info.volume;
  video.muted = info.muted;
  video.playbackRate = info.rate;
  speed.value = String(info.rate);
  video.addEventListener("loadedmetadata", async () => {
    if (Number.isFinite(info.position) && info.position > 0) {
      try { video.currentTime = Number.isFinite(video.duration) ? Math.min(info.position, video.duration) : info.position; }
      catch (_) {}
    }
    if (info.playing) { try { await video.play(); } catch (_) {} }
  }, { once: true });
  status.hidden = true;
  video.hidden = false;
}
loadVideo().catch(fail);
