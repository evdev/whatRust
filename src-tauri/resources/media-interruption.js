// Coordinate external playback with WhatsApp voice messages and videos.
(() => {
  "use strict";
  if (location.origin !== "https://web.whatsapp.com") return;

  const viewerSelector = ':is([data-testid="media-viewer-modal"], [data-animate-media-viewer])';
  const voicePlayingSelector = '[data-icon="audio-pause"], [data-testid="audio-pause"]';
  const watchedAudio = new WeakSet();
  const handledAudioEvents = new WeakSet();
  let voiceActive = false;
  let currentVoiceAudio = null;
  let videoActive = false;
  let popoutOpen = false;
  let voiceEndTimer = 0;
  let videoCloseTimer = 0;
  let pageActive = true;
  let pageEpoch = 0;

  function report(event, id) {
    // A story being read aloud gives way to a message, like any other player.
    if (event === "begin") window.__wrNewsPause?.();
    window.__TAURI__?.core?.invoke("media_interruption_event", { event, id }).catch(() => {});
  }

  function voiceIsPlaying() {
    if (document.querySelector(voicePlayingSelector)) return true;
    // Current WhatsApp can render the pause control without the older icon
    // marker. Its accessible label still identifies the voice-note control.
    return [...document.querySelectorAll('button[aria-label], [role="button"][aria-label]')].some(button => {
      const label = (button.getAttribute("aria-label") || "").toLowerCase();
      return /pause|pausar|pausa/.test(label) &&
        /voice (?:message|note)|audio message|mensagem de (?:voz|áudio)|nota de voz|mensaje de (?:voz|audio)/.test(label);
    });
  }

  function startVoice(audio, playbackEvent = false) {
    if (!pageActive) return false;
    const source = audio.currentSrc || audio.src || "";
    if (!source.startsWith("blob:") || audio.srcObject || audio.paused || audio.ended || !voiceIsPlaying()) return false;
    // A notification or another blob-backed sound can start while a note is
    // playing. It must not replace the note whose end releases playback.
    if (currentVoiceAudio && currentVoiceAudio !== audio && !currentVoiceAudio.paused && !currentVoiceAudio.ended) return false;
    clearTimeout(voiceEndTimer);
    currentVoiceAudio = audio;
    if (!voiceActive || playbackEvent) {
      voiceActive = true;
      report("begin", "voice");
    }
    return true;
  }

  function audioPlaying(event) {
    if (handledAudioEvents.has(event)) return;
    handledAudioEvents.add(event);
    const audio = event.target;
    const epoch = pageEpoch;
    let accepted = false;
    const attempt = () => { if (!accepted && pageActive && epoch === pageEpoch) accepted = startVoice(audio, true); };
    attempt();
    // WhatsApp may update the message control after the audio element starts.
    setTimeout(attempt, 200);
    setTimeout(attempt, 600);
  }

  function watchAudio(audio) {
    if (watchedAudio.has(audio)) return;
    watchedAudio.add(audio);
    audio.addEventListener("playing", audioPlaying);
    audio.addEventListener("pause", () => {
      if (voiceActive && currentVoiceAudio === audio && audio.paused && !audio.ended) {
        report("pause", "voice");
      }
    });
    function finishVoice() {
      if (!voiceActive || currentVoiceAudio !== audio) return;
      clearTimeout(voiceEndTimer);
      voiceEndTimer = setTimeout(() => {
        voiceActive = false;
        currentVoiceAudio = null;
        report("end", "voice");
      }, 900);
    }
    audio.addEventListener("ended", finishVoice);
    audio.addEventListener("error", finishVoice);
    // Replacing or unloading a voice can stop it without an ended event.
    function finishUnloadedVoice() {
      if (audio.paused || audio.ended || !(audio.currentSrc || audio.src)) finishVoice();
    }
    audio.addEventListener("emptied", finishUnloadedVoice);
    audio.addEventListener("abort", finishUnloadedVoice);
  }

  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (...args) {
    if (this instanceof HTMLAudioElement) watchAudio(this);
    return play.apply(this, args);
  };
  document.addEventListener("playing", (event) => {
    if (event.target instanceof HTMLAudioElement) {
      watchAudio(event.target);
      audioPlaying(event);
    } else if (event.target instanceof HTMLVideoElement && event.target.closest(viewerSelector)) {
      startVideo(true);
    }
  }, true);

  function startVideo(playbackEvent = false) {
    if (!pageActive) return;
    clearTimeout(videoCloseTimer);
    videoCloseTimer = 0;
    if (!videoActive || playbackEvent) {
      videoActive = true;
      report("begin", "video");
    }
  }

  function checkVideoClosed() {
    if (!videoActive || popoutOpen || document.querySelector(viewerSelector)) {
      clearTimeout(videoCloseTimer);
      videoCloseTimer = 0;
      return;
    }
    if (videoCloseTimer) return;
    videoCloseTimer = setTimeout(() => {
      videoCloseTimer = 0;
      if (videoActive && !popoutOpen && !document.querySelector(viewerSelector)) {
        videoActive = false;
        report("end", "video");
      }
    }, 700);
  }

  window.__wrMediaInterruption = {
    popoutOpened() { popoutOpen = true; clearTimeout(videoCloseTimer); videoCloseTimer = 0; },
    popoutPlaying() { startVideo(true); },
    popoutClosed() { popoutOpen = false; checkVideoClosed(); },
    // For a story about to be read aloud. Reported at once, so that the story
    // takes over from the note instead of the other way round.
    pauseVoice() {
      if (!currentVoiceAudio || currentVoiceAudio.paused) return;
      report("pause", "voice");
      currentVoiceAudio.pause();
    },
    voicePlaying: () => voiceIsPlaying() || !!(currentVoiceAudio && !currentVoiceAudio.paused && !currentVoiceAudio.ended),
  };
  new MutationObserver(checkVideoClosed).observe(document, { childList: true, subtree: true });
  window.addEventListener("pagehide", () => {
    pageActive = false;
    pageEpoch++;
    clearTimeout(voiceEndTimer);
    clearTimeout(videoCloseTimer);
    voiceEndTimer = 0;
    videoCloseTimer = 0;
    if (voiceActive || videoActive) report("abandon", "view");
    voiceActive = false;
    currentVoiceAudio = null;
    videoActive = false;
    popoutOpen = false;
  });
  window.addEventListener("pageshow", () => { pageActive = true; });
})();
