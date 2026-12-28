//! Reads news stories aloud with the voices of the operating system.
//!
//! The web engines do not offer the better system voices, and speech they play
//! can be neither rewound nor shown in the system's media controls. So the
//! speech is made here, as an ordinary WAV, and the page plays that like any
//! other recording. Nothing leaves the computer.
use crate::{jsonfile, lock};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::PathBuf, time::Duration};
use tauri::{AppHandle, Manager, Webview};

/// The page sends a story in parts of a few sentences, so that it can start
/// reading before the whole is ready.
const MAX_TEXT: usize = 20_000;
/// Speech is made much faster than it is spoken. A voice that delivers nothing
/// for this long has stopped working.
#[cfg_attr(windows, allow(dead_code))]
const STALLED: Duration = Duration::from_secs(30);

/// How good a voice is, by the system's own account of it.
#[cfg_attr(target_os = "linux", allow(dead_code))]
const PREMIUM: u8 = 3;
const NOVELTY: u8 = 0;

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Voice {
    id: String,
    name: String,
    /// As in `en-US`.
    lang: String,
    quality: u8,
}

/// Shared by all accounts and kept apart from the settings file, which the
/// Settings window writes as a whole.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Prefs {
    rate: f64,
    auto_next: bool,
    /// The chosen voice for each language, such as `en`.
    voices: BTreeMap<String, String>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            rate: 1.0,
            auto_next: false,
            voices: BTreeMap::new(),
        }
    }
}

impl Prefs {
    fn sane(mut self) -> Self {
        self.rate = if self.rate.is_finite() {
            self.rate.clamp(0.5, 3.0)
        } else {
            1.0
        };
        self.voices
            .retain(|lang, id| lang.len() <= 8 && id.len() <= 400);
        while self.voices.len() > 100 {
            self.voices.pop_last();
        }
        self
    }
}

#[derive(Serialize)]
pub struct Listening {
    lang: String,
    /// Voices for the language of this text, best first.
    voices: Vec<Voice>,
    /// The one that will read it. Empty if none can.
    voice: String,
    prefs: Prefs,
}

fn primary(lang: &str) -> String {
    let code = lang
        .split(['-', '_'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    // Some systems use another name for these.
    match code.as_str() {
        "cmn" => "zh".into(),
        "fil" => "tl".into(),
        "no" => "nb".into(),
        _ => code,
    }
}

/// The language as voices name it. `home` is used for text too short to tell.
fn language(text: &str, home: &str) -> String {
    use whatlang::Lang;
    let Some(info) = whatlang::detect(text) else {
        return primary(home);
    };
    // The script alone settles these, however short the text.
    let certain = info.is_reliable() || !matches!(info.script(), whatlang::Script::Latin);
    if !certain {
        return primary(home);
    }
    match info.lang() {
        Lang::Eng => "en",
        Lang::Por => "pt",
        Lang::Spa => "es",
        Lang::Fra => "fr",
        Lang::Deu => "de",
        Lang::Ita => "it",
        Lang::Nld => "nl",
        Lang::Rus => "ru",
        Lang::Ukr => "uk",
        Lang::Pol => "pl",
        Lang::Ces => "cs",
        Lang::Slk => "sk",
        Lang::Slv => "sl",
        Lang::Hrv => "hr",
        Lang::Ron => "ro",
        Lang::Hun => "hu",
        Lang::Bul => "bg",
        Lang::Ell => "el",
        Lang::Tur => "tr",
        Lang::Ara => "ar",
        Lang::Heb => "he",
        Lang::Yid => "yi",
        Lang::Pes => "fa",
        Lang::Hin => "hi",
        Lang::Ben => "bn",
        Lang::Tam => "ta",
        Lang::Tel => "te",
        Lang::Urd => "ur",
        Lang::Cmn => "zh",
        Lang::Jpn => "ja",
        Lang::Kor => "ko",
        Lang::Tha => "th",
        Lang::Vie => "vi",
        Lang::Ind => "id",
        Lang::Dan => "da",
        Lang::Swe => "sv",
        Lang::Nob => "nb",
        Lang::Fin => "fi",
        Lang::Cat => "ca",
        Lang::Epo => "eo",
        Lang::Kat => "ka",
        Lang::Amh => "am",
        Lang::Jav => "jv",
        Lang::Bel => "be",
        Lang::Mar => "mr",
        Lang::Kan => "kn",
        Lang::Srp => "sr",
        Lang::Mkd => "mk",
        Lang::Lit => "lt",
        Lang::Lav => "lv",
        Lang::Est => "et",
        Lang::Guj => "gu",
        Lang::Uzb => "uz",
        Lang::Pan => "pa",
        Lang::Aze => "az",
        Lang::Mal => "ml",
        Lang::Ori => "or",
        Lang::Mya => "my",
        Lang::Nep => "ne",
        Lang::Sin => "si",
        Lang::Khm => "km",
        Lang::Tuk => "tk",
        Lang::Aka => "ak",
        Lang::Zul => "zu",
        Lang::Sna => "sn",
        Lang::Afr => "af",
        Lang::Lat => "la",
        Lang::Tgl => "tl",
        Lang::Hye => "hy",
        Lang::Cym => "cy",
    }
    .to_string()
}

/// Voices that can read this language, the best first. Among equals, those of
/// the person's own country come first.
fn ranked(all: Vec<Voice>, lang: &str, home: &str) -> Vec<Voice> {
    let home = home.replace('_', "-").to_ascii_lowercase();
    // Voices that people tend to like, for systems where all rate the same.
    const LIKED: [&str; 8] = [
        "ava", "zoe", "evan", "allison", "samantha", "aria", "jenny", "luciana",
    ];
    let mut fit: Vec<Voice> = all
        .into_iter()
        .filter(|voice| primary(&voice.lang) == lang)
        .collect();
    if fit.iter().any(|voice| voice.quality > NOVELTY) {
        fit.retain(|voice| voice.quality > NOVELTY);
    }
    // With no country of their own to go by, most readers of English expect
    // the American voices.
    let near = if primary(&home) == lang {
        home
    } else if lang == "en" {
        "en-us".into()
    } else {
        String::new()
    };
    fit.sort_by_cached_key(|voice| {
        let name = voice.name.to_lowercase();
        (
            std::cmp::Reverse(voice.quality),
            voice.lang.replace('_', "-").to_ascii_lowercase() != near,
            LIKED
                .iter()
                .position(|liked| name.starts_with(liked))
                .unwrap_or(LIKED.len()),
            name,
            voice.id.clone(),
        )
    });
    fit
}

/// 16-bit mono PCM as a WAV file.
#[cfg_attr(windows, allow(dead_code))]
fn wav(rate: u32, samples: &[i16]) -> Vec<u8> {
    let size = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend(b"RIFF");
    out.extend((36 + size).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(rate.to_le_bytes());
    out.extend((rate * 2).to_le_bytes());
    out.extend(2u16.to_le_bytes());
    out.extend(16u16.to_le_bytes());
    out.extend(b"data");
    out.extend(size.to_le_bytes());
    samples
        .iter()
        .for_each(|sample| out.extend(sample.to_le_bytes()));
    out
}

fn prefs_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("news-listen.json"))
}

fn load_prefs(app: &AppHandle) -> Prefs {
    match prefs_path(app).map(|path| jsonfile::read::<Prefs>(&path)) {
        Ok(jsonfile::Loaded::Ok(prefs) | jsonfile::Loaded::Recovered(prefs)) => prefs.sane(),
        _ => Prefs::default(),
    }
}

/// The voices for a text and how to play it. With `save`, keeps new
/// preferences first.
#[tauri::command]
pub async fn news_listen(
    window: Webview,
    app: AppHandle,
    text: String,
    save: Option<Prefs>,
) -> Result<Listening, String> {
    crate::integration::remote(&window)?;
    lock::require_unlocked(&app)?;
    if text.len() > MAX_TEXT {
        return Err("bad_request".into());
    }
    if let Some(prefs) = save {
        jsonfile::save(&prefs_path(&app)?, &prefs.sane()).map_err(|error| error.to_string())?;
    }
    let (all, home) = tauri::async_runtime::spawn_blocking(|| (system::voices(), system::home()))
        .await
        .map_err(|error| error.to_string())?;
    let lang = language(&text, &home);
    let prefs = load_prefs(&app);
    let voices = ranked(all, &lang, &home);
    let voice = prefs
        .voices
        .get(&lang)
        .and_then(|id| voices.iter().find(|voice| &voice.id == id))
        .or(voices.first())
        .map(|voice| voice.id.clone())
        .unwrap_or_default();
    Ok(Listening {
        lang,
        voices,
        voice,
        prefs,
    })
}

/// One story at a time: the voices share one engine.
static SPEAKING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The text as spoken by this voice: a WAV in base64, which is how binary data
/// travels to a remote page (see `clipboard::paste_clipboard`).
#[tauri::command]
pub async fn news_speak(
    window: Webview,
    app: AppHandle,
    text: String,
    voice: String,
) -> Result<String, String> {
    crate::integration::remote(&window)?;
    let generation = lock::unlocked_generation(&app)?;
    if text.trim().is_empty() || text.len() > MAX_TEXT || voice.is_empty() || voice.len() > 400 {
        return Err("bad_request".into());
    }
    let _turn = SPEAKING.lock().await;
    lock::require_generation(&app, generation)?;
    let started = std::time::Instant::now();
    let made = system::speak(&app, text, voice).await;
    crate::dlog::log(&match &made {
        Ok(file) => format!(
            "news: speech ok=true kb={} ms={}",
            file.len() / 1024,
            started.elapsed().as_millis()
        ),
        Err(_) => "news: speech ok=false".into(),
    });
    let file = made?;
    lock::require_generation(&app, generation)?;
    tauri::async_runtime::spawn_blocking(move || crate::window::base64_encode(&file))
        .await
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "macos")]
mod system {
    use super::{wav, Voice, NOVELTY, PREMIUM, STALLED};
    use block2::RcBlock;
    use objc2::{
        define_class, msg_send,
        rc::Retained,
        runtime::{AnyClass, AnyObject, NSObject},
        AnyThread, DefinedClass,
    };
    use objc2_foundation::NSString;
    use std::{
        cell::RefCell,
        sync::{Arc, Mutex},
    };
    use tauri::AppHandle;
    use tokio::sync::mpsc::UnboundedSender;

    #[link(name = "AVFAudio", kind = "framework")]
    extern "C" {}

    fn class(name: &std::ffi::CStr) -> Option<&'static AnyClass> {
        AnyClass::get(name)
    }

    unsafe fn text(object: &AnyObject, which: Field) -> String {
        let value: Option<Retained<NSString>> = match which {
            Field::Id => msg_send![object, identifier],
            Field::Name => msg_send![object, name],
            Field::Lang => msg_send![object, language],
        };
        value.map(|value| value.to_string()).unwrap_or_default()
    }

    enum Field {
        Id,
        Name,
        Lang,
    }

    pub fn voices() -> Vec<Voice> {
        // SAFETY: each selector takes and returns the types named here.
        unsafe {
            let Some(kind) = class(c"AVSpeechSynthesisVoice") else {
                return Vec::new();
            };
            let list: Option<Retained<AnyObject>> = msg_send![kind, speechVoices];
            let Some(list) = list else {
                return Vec::new();
            };
            let count: usize = msg_send![&*list, count];
            (0..count)
                .filter_map(|at| {
                    let voice: Option<Retained<AnyObject>> = msg_send![&*list, objectAtIndex: at];
                    let voice = voice?;
                    let quality: isize = msg_send![&*voice, quality];
                    let id = text(&voice, Field::Id);
                    // Joke voices and the robotic ones for screen readers.
                    let novelty = id.starts_with("com.apple.speech.synthesis.voice.")
                        || id.starts_with("com.apple.eloquence.");
                    Some(Voice {
                        name: text(&voice, Field::Name),
                        lang: text(&voice, Field::Lang),
                        quality: if novelty {
                            NOVELTY
                        } else {
                            quality.clamp(1, PREMIUM as isize) as u8
                        },
                        id,
                    })
                })
                .collect()
        }
    }

    /// The language and country the person uses, such as `en-US`.
    pub fn home() -> String {
        // SAFETY: a class method without arguments that returns a string.
        unsafe {
            class(c"AVSpeechSynthesisVoice")
                .and_then(|kind| {
                    let code: Option<Retained<NSString>> = msg_send![kind, currentLanguageCode];
                    code
                })
                .map(|code| code.to_string())
                .unwrap_or_else(|| "en-US".into())
        }
    }

    #[derive(Default)]
    struct Recording {
        rate: u32,
        samples: Vec<i16>,
        failed: bool,
    }

    /// What the main thread reports while it speaks.
    enum Heard {
        Sound,
        End,
        Failed,
    }

    define_class!(
        // SAFETY: NSObject asks nothing of its subclasses, and this has no Drop.
        #[unsafe(super(NSObject))]
        #[name = "WhatRustNewsSpeechEnd"]
        #[ivars = UnboundedSender<Heard>]
        struct Listener;

        impl Listener {
            #[unsafe(method(speechSynthesizer:didFinishSpeechUtterance:))]
            fn finished(&self, _: &AnyObject, _: &AnyObject) {
                let _ = self.ivars().send(Heard::End);
            }

            #[unsafe(method(speechSynthesizer:didCancelSpeechUtterance:))]
            fn cancelled(&self, _: &AnyObject, _: &AnyObject) {
                let _ = self.ivars().send(Heard::Failed);
            }
        }
    );

    impl Listener {
        fn new(heard: UnboundedSender<Heard>) -> Retained<Self> {
            let this = Self::alloc().set_ivars(heard);
            // SAFETY: the plain initializer of NSObject.
            unsafe { msg_send![super(this), init] }
        }
    }

    /// Adds one buffer. An empty one means nothing: several arrive partway
    /// through a text, so only the delegate knows when it has ended.
    unsafe fn add(recording: &mut Recording, buffer: &AnyObject) {
        let frames: u32 = msg_send![buffer, frameLength];
        if frames == 0 {
            return;
        }
        let format: Option<Retained<AnyObject>> = msg_send![buffer, format];
        let Some(format) = format else {
            recording.failed = true;
            return;
        };
        let rate: f64 = msg_send![&*format, sampleRate];
        recording.rate = rate as u32;
        // Samples of one channel are this far apart.
        let step: usize = msg_send![buffer, stride];
        let whole: *const *const i16 = msg_send![buffer, int16ChannelData];
        let real: *const *const f32 = msg_send![buffer, floatChannelData];
        let frames = frames as usize;
        recording.samples.reserve(frames);
        if !whole.is_null() {
            let from = *whole;
            recording
                .samples
                .extend((0..frames).map(|at| *from.add(at * step)));
        } else if !real.is_null() {
            let from = *real;
            recording.samples.extend(
                (0..frames).map(|at| {
                    ((*from.add(at * step)).clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16
                }),
            );
        } else {
            recording.failed = true;
        }
    }

    thread_local! {
        /// Lives on the main thread for as long as it speaks. The synthesizer
        /// does not keep its delegate alive by itself.
        static VOICE: RefCell<Option<(Retained<AnyObject>, Retained<Listener>)>> =
            const { RefCell::new(None) };
    }

    pub async fn speak(app: &AppHandle, text: String, voice: String) -> Result<Vec<u8>, String> {
        let recording = Arc::new(Mutex::new(Recording::default()));
        let (heard, mut news) = tokio::sync::mpsc::unbounded_channel();
        let kept = recording.clone();
        // The speech arrives on the main thread, whichever one asks for it.
        app.run_on_main_thread(move || {
            let failed = heard.clone();
            // SAFETY: each selector takes and returns the types named here. The
            // synthesizer copies the block and stays alive in VOICE.
            let started = unsafe {
                (|| -> Option<()> {
                    let chosen: Option<Retained<AnyObject>> = msg_send![
                        class(c"AVSpeechSynthesisVoice")?,
                        voiceWithIdentifier: &*NSString::from_str(&voice)
                    ];
                    let words: Option<Retained<AnyObject>> = msg_send![
                        class(c"AVSpeechUtterance")?,
                        speechUtteranceWithString: &*NSString::from_str(&text)
                    ];
                    let words = words?;
                    let _: () = msg_send![&*words, setVoice: &*chosen?];
                    let synthesizer: Option<Retained<AnyObject>> =
                        msg_send![class(c"AVSpeechSynthesizer")?, new];
                    let synthesizer = synthesizer?;
                    let listener = Listener::new(heard.clone());
                    let _: () = msg_send![&*synthesizer, setDelegate: &*listener];
                    let take = RcBlock::new(move |buffer: *mut AnyObject| {
                        if let Some(buffer) = buffer.as_ref() {
                            add(&mut crate::lock::guard(&kept), buffer);
                        }
                        let _ = heard.send(Heard::Sound);
                    });
                    let _: () = msg_send![
                        &*synthesizer,
                        writeUtterance: &*words,
                        toBufferCallback: &*take
                    ];
                    VOICE.set(Some((synthesizer, listener)));
                    Some(())
                })()
            };
            if started.is_none() {
                let _ = failed.send(Heard::Failed);
            }
        })
        .map_err(|error| error.to_string())?;
        let finished = loop {
            match tokio::time::timeout(STALLED, news.recv()).await {
                Ok(Some(Heard::Sound)) => {}
                Ok(Some(Heard::End)) => break true,
                _ => break false,
            }
        };
        // Letting go of the synthesizer is also what stops an unfinished one.
        let _ = app.run_on_main_thread(|| VOICE.set(None));
        let recording = std::mem::take(&mut *crate::lock::guard(&recording));
        if !finished || recording.failed || recording.samples.is_empty() {
            return Err("speech_failed".into());
        }
        Ok(wav(recording.rate, &recording.samples))
    }
}

#[cfg(windows)]
mod system {
    use super::{Voice, PREMIUM};
    use tauri::AppHandle;
    use windows::{
        core::HSTRING,
        Media::SpeechSynthesis::{SpeechSynthesizer, VoiceInformation},
        Storage::Streams::DataReader,
        Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED},
    };

    fn apartment() {
        // SAFETY: called on a thread of the blocking pool. A thread that is
        // already set up reports so and is left as it is.
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    }

    fn described(voice: &VoiceInformation) -> windows::core::Result<Voice> {
        let name = voice.DisplayName()?.to_string();
        Ok(Voice {
            // Windows rates no voice. Its newer ones say so in their name.
            quality: if name.contains("Natural") { PREMIUM } else { 1 },
            id: voice.Id()?.to_string(),
            lang: voice.Language()?.to_string(),
            name,
        })
    }

    pub fn voices() -> Vec<Voice> {
        apartment();
        SpeechSynthesizer::AllVoices()
            .map(|all| {
                all.into_iter()
                    .filter_map(|voice| described(&voice).ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn home() -> String {
        apartment();
        SpeechSynthesizer::DefaultVoice()
            .and_then(|voice| voice.Language())
            .map(|lang| lang.to_string())
            .unwrap_or_else(|_| "en-US".into())
    }

    fn record(text: &str, id: &str) -> windows::core::Result<Vec<u8>> {
        let synthesizer = SpeechSynthesizer::new()?;
        for voice in SpeechSynthesizer::AllVoices()? {
            if voice.Id()? == id {
                synthesizer.SetVoice(&voice)?;
                break;
            }
        }
        // Already a WAV file.
        let stream = synthesizer
            .SynthesizeTextToStreamAsync(&HSTRING::from(text))?
            .join()?;
        let size = stream.Size()? as u32;
        let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
        reader.LoadAsync(size)?.join()?;
        let mut file = vec![0; size as usize];
        reader.ReadBytes(&mut file)?;
        let _ = synthesizer.Close();
        Ok(file)
    }

    pub async fn speak(_: &AppHandle, text: String, voice: String) -> Result<Vec<u8>, String> {
        tauri::async_runtime::spawn_blocking(move || {
            apartment();
            record(&text, &voice).map_err(|_| "speech_failed".to_string())
        })
        .await
        .map_err(|error| error.to_string())?
    }
}

#[cfg(target_os = "linux")]
mod system {
    use super::{wav, Voice, STALLED};
    use std::{
        io::{Read, Write},
        process::{Command, Stdio},
    };
    use tauri::AppHandle;

    /// Linux has no voices of its own. This is the engine distributions ship.
    const ENGINES: [&str; 2] = ["espeak-ng", "espeak"];

    fn engine() -> Option<&'static str> {
        ENGINES.into_iter().find(|name| {
            Command::new(name)
                .arg("--version")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .is_ok_and(|status| status.success())
        })
    }

    /// Columns: priority, language, age and gender, name, file.
    pub(super) fn parse(list: &str) -> Vec<Voice> {
        list.lines()
            .skip(1)
            .filter_map(|line| {
                let mut columns = line.split_whitespace().skip(1);
                let lang = columns.next()?.to_string();
                let name = columns.nth(1)?.replace('_', " ");
                Some(Voice {
                    id: lang.clone(),
                    name,
                    lang,
                    quality: 1,
                })
            })
            .collect()
    }

    pub fn voices() -> Vec<Voice> {
        engine()
            .and_then(|name| Command::new(name).arg("--voices").output().ok())
            .map(|out| parse(&String::from_utf8_lossy(&out.stdout)))
            .unwrap_or_default()
    }

    pub fn home() -> String {
        std::env::var("LANG")
            .ok()
            .and_then(|lang| lang.split('.').next().map(|lang| lang.replace('_', "-")))
            .filter(|lang| lang.len() > 1 && lang != "POSIX")
            .unwrap_or_else(|| "en-US".into())
    }

    /// The engine writes its WAV before it knows how long that will be, so the
    /// sizes in it are wrong and the header has to be made again.
    pub(super) fn repair(file: &[u8]) -> Option<Vec<u8>> {
        if file.len() <= 44 || !file.starts_with(b"RIFF") {
            return None;
        }
        let rate = u32::from_le_bytes(file[24..28].try_into().ok()?);
        let samples: Vec<i16> = file[44..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|two| i16::from_le_bytes(*two))
            .collect();
        Some(wav(rate, &samples))
    }

    pub(super) fn record(text: &str, voice: &str) -> Option<Vec<u8>> {
        if voice.starts_with('-') {
            return None;
        }
        let mut child = Command::new(engine()?)
            .args(["-v", voice, "--stdin", "--stdout"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let (mut input, text) = (child.stdin.take()?, text.to_string());
        let writer = std::thread::spawn(move || input.write_all(text.as_bytes()));
        let mut file = Vec::new();
        let read = child.stdout.take()?.read_to_end(&mut file);
        let _ = writer.join();
        let done = child.wait().ok()?;
        (read.is_ok() && done.success())
            .then(|| repair(&file))
            .flatten()
    }

    pub async fn speak(_: &AppHandle, text: String, voice: String) -> Result<Vec<u8>, String> {
        let work = tauri::async_runtime::spawn_blocking(move || record(&text, &voice));
        match tokio::time::timeout(STALLED * 4, work).await {
            Ok(Ok(Some(file))) => Ok(file),
            _ => Err("speech_failed".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn voice(name: &str, lang: &str, quality: u8) -> Voice {
        Voice {
            id: format!("{name}/{lang}"),
            name: name.into(),
            lang: lang.into(),
            quality,
        }
    }

    fn names(all: Vec<Voice>, lang: &str, home: &str) -> Vec<String> {
        ranked(all, lang, home)
            .into_iter()
            .map(|voice| voice.name)
            .collect()
    }

    #[test]
    fn the_best_voice_of_the_language_comes_first() {
        let all = vec![
            voice("Bells", "en-US", NOVELTY),
            voice("Daniel", "en-GB", 1),
            voice("Samantha", "en-US", 1),
            voice("Serena", "en-GB", PREMIUM),
            voice("Zoe", "en-US", PREMIUM),
            voice("Ava", "en-US", 2),
            voice("Carmit", "he-IL", 1),
        ];
        assert_eq!(
            names(all.clone(), "en", "en-US"),
            ["Zoe", "Serena", "Ava", "Samantha", "Daniel"]
        );
        assert_eq!(names(all.clone(), "en", "en_GB")[0], "Serena");
        // An account of another country still gets the usual English.
        assert_eq!(names(all.clone(), "en", "pt-BR")[0], "Zoe");
        assert_eq!(names(all.clone(), "he", "en-US"), ["Carmit"]);
        assert!(names(all, "yi", "en-US").is_empty());
        // A joke voice is better than silence.
        assert_eq!(
            names(vec![voice("Bells", "en-US", NOVELTY)], "en", "en-US"),
            ["Bells"]
        );
    }

    #[test]
    fn the_language_comes_from_the_text_unless_it_is_too_short() {
        let long = "The harbor bridge reopened this morning after three weeks of repairs, and officials expect traffic to return to normal.";
        assert_eq!(language(long, "pt-BR"), "en");
        assert_eq!(language("OK", "pt-BR"), "pt");
        assert_eq!(language("", "en-US"), "en");
        assert_eq!(
            language(
                "ראש הממשלה הודיע הערב כי הממשלה תתכנס מחר בבוקר לדיון מיוחד בנושא התקציב",
                "en-US"
            ),
            "he"
        );
        assert_eq!(language("Губернатор объявил о новых мерах", "en-US"), "ru");
    }

    #[test]
    fn every_language_is_named_as_voices_name_it() {
        for (text, code, spoken) in [
            ("ಇಂದು ಬೆಂಗಳೂರಿನಲ್ಲಿ ಭಾರೀ ಮಳೆ", "kn", "kn-IN"),
            (
                "Vyriausybė šiandien paskelbė naują biudžeto projektą, kuris bus svarstomas Seime kitą savaitę.",
                "lt",
                "lt-LT",
            ),
            ("政府今天宣布了新的预算方案，议会将于下周审议。", "zh", "cmn"),
        ] {
            assert_eq!(language(text, "en-US"), code);
            assert_eq!(names(vec![voice("V", spoken, 1)], code, "en-US"), ["V"]);
        }
    }

    #[test]
    fn preferences_survive_bad_values() {
        let read: Prefs = serde_json::from_str(r#"{"rate":99,"later":1}"#).unwrap();
        let read = read.sane();
        assert_eq!((read.rate, read.auto_next), (3.0, false));
        let odd = Prefs {
            rate: f64::NAN,
            voices: [("en".into(), "x".repeat(500))].into(),
            ..Default::default()
        };
        assert_eq!(odd.sane(), Prefs::default());
    }

    #[test]
    fn a_wav_states_its_rate_and_size() {
        let file = wav(22_050, &[0, 1, -1]);
        assert_eq!(file.len(), 50);
        assert_eq!(&file[24..28], 22_050u32.to_le_bytes());
        assert_eq!(&file[40..44], 6u32.to_le_bytes());
        assert_eq!(&file[44..], [0, 0, 1, 0, 255, 255]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_linux_engine_is_understood() {
        let list = "Pty Language       Age/Gender VoiceName          File                 Other Languages\n 5  en-us           --/M      English_(America)  gmw/en-US            (en 3)\n";
        let voices = system::parse(list);
        assert_eq!(
            (&*voices[0].lang, &*voices[0].name),
            ("en-us", "English (America)")
        );
        let mut file = wav(22_050, &[5, 6]);
        file[40..44].copy_from_slice(&0x7fff_f000u32.to_le_bytes());
        assert_eq!(system::repair(&file).unwrap(), wav(22_050, &[5, 6]));
        assert!(system::repair(b"RIFF").is_none());
    }

    /// Needs `espeak-ng`, which not every machine has.
    #[cfg(target_os = "linux")]
    #[test]
    fn linux_speaks_when_it_can() {
        let voices = ranked(system::voices(), "en", "en-US");
        let Some(best) = voices.first() else {
            return;
        };
        assert_eq!(best.lang, "en-us");
        let file = system::record("The bridge is open again.", &best.id).unwrap();
        assert!(file.len() > 20_000);
        assert!(system::record("Hello", "--version").is_none());
    }
}
