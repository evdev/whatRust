use crate::i18n::trf;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub close_to_tray: bool,
    pub start_minimized: bool,
    pub autostart: bool,
    pub hotkey_enabled: bool,
    pub hotkey: String,
    /// Global shortcut that toggles the privacy blur in every account window.
    /// Off by default: a new global shortcut must not grab a key combination
    /// (Ctrl+Shift+B is the browsers' bookmarks bar) from users who never asked.
    pub blur_hotkey_enabled: bool,
    pub blur_hotkey: String,
    pub notifications: bool,
    /// Pause other media while WhatsApp voice messages or videos are playing.
    pub pause_external_media: bool,
    /// Play WhatsApp's own message alert tones and give the native toasts a
    /// sound. Off silences both; calls still ring. On by default.
    pub notification_sound: bool,
    /// Windows: a sound file (WAV, MP3, M4A, WMA…) played instead of Windows'
    /// own toast sound. `None` keeps Windows' sound. Toasts of an unpackaged
    /// app cannot point at a file, so the toast goes silent and whatRust plays
    /// the file itself (see `sound`). A file that has gone away falls back to
    /// Windows' sound.
    pub notification_sound_file: Option<String>,
    pub notify_when_focused: bool,
    pub notify_active_chat: bool,
    pub respect_muted: bool,
    /// Older builds stored one mention alert for the whole app. These four
    /// fields are read only while [`Settings::mention_accounts`] is absent,
    /// then copied onto each account that already exists. @everyone stayed off.
    pub mention_alert: bool,
    /// Distinct sound for a qualifying message in an older settings file.
    pub mention_alert_sound: bool,
    /// Reply popup for a qualifying message in an older settings file.
    pub mention_alert_popup: bool,
    /// Shared copied sound from an older settings file, for example
    /// `mention-alert.mp3`. Migration copies it onto each existing account
    /// and then clears this.
    pub mention_alert_sound_file: Option<String>,
    /// Per-account mention alert. `None` means this file has not been migrated
    /// from the four fields above. An empty map has been migrated and simply
    /// has no accounts yet.
    pub mention_accounts: Option<HashMap<String, MentionAccountPrefs>>,
    /// Opt-in: suppress auto-played WhatsApp Web notification chimes.
    pub suppress_web_notification_sounds: bool,
    /// macOS only: the app lives in the menu bar, no Dock icon and no
    /// standard window. The open account stays connected while its panel is
    /// hidden; other accounts load when opened. Off by default. Ignored
    /// elsewhere.
    pub menubar_only: bool,
    /// Linux/macOS: host accounts in one window with a switcher instead of one
    /// window per account. An account loads only when opened, and opening
    /// another does not close the first. Off by default; applies after a
    /// restart. Windows always uses a single window. Menu-bar-only mode wins
    /// if both are on.
    pub single_window: bool,
    /// macOS only: hide the Dock icon but keep the normal main window. The
    /// menu bar icon is forced on, since it becomes the way back to the app.
    pub hide_dock_icon: bool,
    /// Display zoom for the WhatsApp webview, 1.0 = the site's own sizing.
    pub zoom: f64,
    /// Icon beside a message's time when its id indicates an Apple device,
    /// Android, or a computer. On by default.
    pub show_message_device: bool,
    pub message_actions: bool,
    /// News chats: download videos of up to 16 MB while scrolling, to show a
    /// sharp first frame. Off, only videos WhatsApp already has get one.
    pub news_video_frames: bool,
    /// Star newly created message-linked tasks and follow-ups.
    pub auto_star_todos: bool,
    /// macOS only (issue #44): show the icon in the menu bar. With it off, the
    /// Dock icon brings a hidden window back. Windows and Linux always show the
    /// tray icon, since there it is the only way back to a hidden window.
    pub menu_bar_icon: bool,
    /// Interface language: `en` by default, or `pt-BR` when selected.
    pub language: String,
    /// Transcribe WhatsApp voice notes with the local FluidVoice API.
    pub voice_transcribe: bool,
    /// Transcribe WhatsApp videos with the local FluidVoice API.
    /// Off until the user turns it on, including settings saved by an older build.
    pub video_transcribe: bool,
    /// Where audio is transcribed: `local`, or a provider in [`crate::cloud_asr`].
    /// Local until the user picks a provider, since a provider receives the audio.
    pub transcribe_backend: String,
    /// When voice notes started going to a provider, or 0. Set on save, never by
    /// the form. Older voice notes are sent only when the user asks.
    pub transcribe_cloud_since_ms: u64,
    pub transcribe_model_openrouter: String,
    pub transcribe_model_openai: String,
    pub transcribe_model_gemini: String,
    /// Empty picks the lowest-cost model the program offers that takes audio.
    pub transcribe_model_antigravity: String,
    /// FluidVoice local API port. `47733` is FluidVoice's own default.
    pub fluidvoice_port: u16,
    /// Retained for compatibility with older settings; automatic transcript translation is retired.
    pub translate_enabled: bool,
    /// Show available translations in place of the original message text.
    pub translate_replace_original: bool,
    /// Language name passed to the model, for example `English` or `português`.
    pub translate_target_lang: String,
    /// `openrouter`, `gemini` or `anthropic`.
    pub ai_provider: String,
    /// Optional CLI for translation and summaries. Empty uses the API provider.
    pub ai_cli_backend: String,
    /// Translation model for each provider. Summaries use the `summary_model_*`
    /// fields and fall back to these when a summary model has not been chosen.
    pub ai_model_openrouter: String,
    pub ai_model_gemini: String,
    pub ai_model_anthropic: String,
    pub ai_model_claude_cli: String,
    pub ai_model_codex_cli: String,
    pub ai_model_antigravity_cli: String,
    /// `None` means the field was absent, so the translation model is used.
    pub summary_model_openrouter: Option<String>,
    pub summary_model_gemini: Option<String>,
    pub summary_model_anthropic: Option<String>,
    pub summary_model_claude_cli: String,
    pub summary_model_codex_cli: String,
    pub summary_model_antigravity_cli: String,
    /// Master switch for the per-chat stand-in. Off until the user turns it on.
    pub standin_enabled: bool,
    pub standin_canned_default: String,
    /// Provider ID, or `api` to use the saved API provider.
    pub standin_backend: String,
    /// Optional stand-in model for each API provider. Empty uses the summary model.
    pub standin_model_openrouter: Option<String>,
    pub standin_model_gemini: Option<String>,
    pub standin_model_anthropic: Option<String>,
    /// Older settings stored one model for every program. Kept so that value can
    /// move onto the program that was selected, then cleared.
    pub standin_cli_model: String,
    /// Optional model id for each command-line program. Empty lets that program
    /// choose its own default.
    pub standin_model_claude: String,
    pub standin_model_grok: String,
    pub standin_model_codex: String,
    pub standin_model_antigravity: String,
    /// Shared CLI paths. Empty means look on PATH and the usual install locations.
    pub standin_claude_bin: String,
    pub standin_grok_bin: String,
    pub standin_codex_bin: String,
    pub standin_antigravity_bin: String,
    /// Seconds to wait after the last incoming message before one reply.
    pub standin_delay_secs: u16,
    /// Stand-in replies allowed in one chat during a rolling hour.
    pub standin_hourly_limit: u16,
    /// Hermes gateway on this network, for example `http://192.168.1.20:8642`.
    /// A public host is cleared. The bearer key is not stored here.
    pub standin_hermes_url: String,
    /// How long an agent run may take, in seconds.
    pub standin_agent_timeout_secs: u16,
    /// Agent runs in one chat during a rolling hour. Skipped runs count.
    pub standin_agent_runs_per_hour: u16,
    /// Folder downloads are saved to (issue #40). `None` keeps the OS Downloads
    /// folder. Checked when saved and again before each download; a folder that
    /// has gone away or is no longer writable falls back to Downloads.
    pub download_dir: Option<String>,
    /// Use the PNG copied into the config dir as the app icon (issue #54).
    pub custom_icon: bool,
    /// Network proxy for the WhatsApp webviews: `off`, `socks5` or `http`
    /// (issue #52). Applied when a webview is created, so changes need a restart.
    pub proxy_mode: String,
    pub proxy_host: String,
    pub proxy_port: u32,
    /// Look for a newer release on GitHub shortly after start and every six
    /// hours (api.github.com). On by default.
    pub auto_update_check: bool,
    /// Download and install a newer release without asking, where that needs no
    /// password (AppImage, macOS app: replaced in place; Windows: downloaded and
    /// verified, installed on a click). On by default; never for .deb or Flatpak.
    pub auto_update_install: bool,
    /// The user allowed chat summaries to send the selected messages to the
    /// configured AI provider. Set from the chat after the notice, cleared
    /// only from Settings. `set_settings` does not change it.
    #[serde(default)]
    pub chat_summary_consent: bool,
    /// The provider that approval was given for. Another provider asks again.
    #[serde(default)]
    pub chat_summary_consent_provider: String,
    /// Linux: window title bar. `auto` hides it on tiling window managers
    /// (Hyprland, Sway, i3, ...) where the compositor draws none and GTK's
    /// fallback buttons do nothing useful; `show` / `hide` force it.
    /// Ignored on macOS and Windows. See `decorations`.
    pub title_bar: String,
    /// Theme: `system` (default, follows WhatsApp and the OS), `light` or
    /// `dark`. Applies immediately. See `theme`.
    pub theme: String,
    /// Linux: `auto` uses the GPU, except on GPUs too old for WebKit's GPU
    /// compositor; `software` always renders in software (issue #87). Read at
    /// startup, so a change applies after a restart. See `gpu`.
    pub rendering: String,
    /// Hide WhatsApp's "get the Windows/Mac app" prompts (issue #83). Read when
    /// an account page is created, so a change applies after a restart. On by
    /// default: both people in the issue asked for it.
    pub hide_app_banner: bool,
    /// Show whatRust's own controls (account switcher, settings gear) inside
    /// WhatsApp's header (issue #95). Off leaves the page's DOM and CSS alone.
    /// Read when an account page is created, so a change applies after a
    /// restart. On by default.
    pub page_overlays: bool,
    /// Show unread counts: on the tray icon, the dock/taskbar badge, the window
    /// title and in the app's own account lists (issue #100). Notifications are
    /// unaffected. On by default.
    pub show_unread_counts: bool,
    /// With more than one account, start on the profile picker instead of
    /// opening the startup account at once (issue #102). Single-window mode
    /// only; read at startup. Off by default, so an update does not change
    /// what opens first; turn it on in Settings.
    pub show_profile_picker: bool,
    /// Unload an account page that has not been opened for this many hours
    /// (0 = never). It reloads when switched to; asleep, it gets no messages.
    pub sleep_idle_hours: u32,
    /// Do Not Disturb: no whatRust notifications between `quiet_start` and
    /// `quiet_end` (local time, "HH:MM"; the window may cross midnight).
    pub quiet_hours: bool,
    pub quiet_start: String,
    pub quiet_end: String,
}

pub const FLUIDVOICE_PORT_DEFAULT: u16 = 47_733;
pub const DEFAULT_MODEL_OPENROUTER: &str = "google/gemini-3.5-flash-lite";
pub const DEFAULT_MODEL_GEMINI: &str = "gemini-3.5-flash-lite";
/// The defaults before those. OpenRouter has no provider for it any more, and
/// Google closed it to new users. Settings files hold it as if it were chosen.
const RETIRED_MODEL_OPENROUTER: &str = "google/gemini-2.5-flash";
const RETIRED_MODEL_GEMINI: &str = "gemini-2.5-flash";
pub const DEFAULT_MODEL_ANTHROPIC: &str = "claude-haiku-4-5";

impl Default for Settings {
    fn default() -> Self {
        Self {
            close_to_tray: true,
            start_minimized: false,
            autostart: false,
            hotkey_enabled: true,
            hotkey: "CmdOrCtrl+Shift+W".to_string(),
            blur_hotkey_enabled: false,
            blur_hotkey: "CmdOrCtrl+Shift+B".to_string(),
            notifications: true,
            pause_external_media: true,
            notification_sound: true,
            notification_sound_file: None,
            notify_when_focused: true,
            notify_active_chat: true,
            respect_muted: true,
            mention_alert: false,
            mention_alert_sound: true,
            mention_alert_popup: true,
            mention_alert_sound_file: None,
            mention_accounts: None,
            suppress_web_notification_sounds: false,
            menubar_only: false,
            single_window: false,
            hide_dock_icon: false,
            zoom: 1.0,
            show_message_device: true,
            message_actions: true,
            news_video_frames: false,
            auto_star_todos: true,
            menu_bar_icon: true,
            language: crate::i18n::EN.to_string(),
            voice_transcribe: true,
            video_transcribe: false,
            transcribe_backend: crate::cloud_asr::LOCAL.into(),
            transcribe_cloud_since_ms: 0,
            transcribe_model_openrouter: crate::cloud_asr::DEFAULT_OPENROUTER.into(),
            transcribe_model_openai: crate::cloud_asr::DEFAULT_OPENAI.into(),
            transcribe_model_gemini: crate::cloud_asr::DEFAULT_GEMINI.into(),
            transcribe_model_antigravity: String::new(),
            fluidvoice_port: FLUIDVOICE_PORT_DEFAULT,
            translate_enabled: false,
            translate_replace_original: false,
            translate_target_lang: "English".into(),
            ai_provider: "openrouter".into(),
            ai_cli_backend: String::new(),
            ai_model_openrouter: DEFAULT_MODEL_OPENROUTER.into(),
            ai_model_gemini: DEFAULT_MODEL_GEMINI.into(),
            ai_model_anthropic: DEFAULT_MODEL_ANTHROPIC.into(),
            ai_model_claude_cli: String::new(),
            ai_model_codex_cli: String::new(),
            ai_model_antigravity_cli: String::new(),
            summary_model_openrouter: None,
            summary_model_gemini: None,
            summary_model_anthropic: None,
            summary_model_claude_cli: String::new(),
            summary_model_codex_cli: String::new(),
            summary_model_antigravity_cli: String::new(),
            standin_enabled: false,
            standin_canned_default:
                "Thanks for your message! I’m away right now and will get back to you when I can."
                    .into(),
            standin_backend: "api".into(),
            standin_model_openrouter: None,
            standin_model_gemini: None,
            standin_model_anthropic: None,
            standin_cli_model: String::new(),
            standin_model_claude: String::new(),
            standin_model_grok: String::new(),
            standin_model_codex: String::new(),
            standin_model_antigravity: String::new(),
            standin_claude_bin: String::new(),
            standin_grok_bin: String::new(),
            standin_codex_bin: String::new(),
            standin_antigravity_bin: String::new(),
            standin_delay_secs: 10,
            standin_hourly_limit: 12,
            standin_hermes_url: String::new(),
            standin_agent_timeout_secs: 150,
            standin_agent_runs_per_hour: 20,
            download_dir: None,
            custom_icon: false,
            proxy_mode: crate::proxy::MODE_OFF.to_string(),
            proxy_host: String::new(),
            proxy_port: 0,
            auto_update_check: true,
            auto_update_install: true,
            chat_summary_consent: false,
            chat_summary_consent_provider: String::new(),
            title_bar: crate::decorations::AUTO.to_string(),
            theme: crate::theme::SYSTEM.to_string(),
            rendering: RENDERING_AUTO.to_string(),
            hide_app_banner: true,
            page_overlays: true,
            show_unread_counts: true,
            show_profile_picker: false,
            sleep_idle_hours: 0,
            quiet_hours: false,
            quiet_start: "22:00".to_string(),
            quiet_end: "08:00".to_string(),
        }
    }
}

/// One WhatsApp account's mention alert. Types choose which messages qualify.
/// Sound and popup choose what a qualifying message does. A new account starts
/// with every type off, so nothing alerts until the user opts in, and with
/// sound and popup on so the first enabled type is heard and shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct MentionAccountPrefs {
    pub mentions: bool,
    pub replies: bool,
    pub direct: bool,
    pub everyone: bool,
    pub sound: bool,
    pub popup: bool,
    /// `mention-alert.{accountId}.{ext}`, or `None` for this account's built-in.
    pub sound_file: Option<String>,
}

impl Default for MentionAccountPrefs {
    fn default() -> Self {
        Self {
            mentions: false,
            replies: false,
            direct: false,
            everyone: false,
            sound: true,
            popup: true,
            sound_file: None,
        }
    }
}

/// Which categories a live message matched. A message alerts when any matched
/// category is enabled for that account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MentionMatch {
    pub mentions: bool,
    pub replies: bool,
    pub direct: bool,
    pub everyone: bool,
}

/// What a qualifying message should do.
///
/// A type that is off does not qualify. With no qualifying type, or with both
/// delivery switches off, nothing happens and the ordinary notification is
/// unchanged. Popup on suppresses that notification. Sound on without the
/// popup plays the chime and leaves the ordinary notification alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MentionAlertPlan {
    pub popup: bool,
    pub sound: bool,
    pub suppress_ordinary: bool,
}

impl MentionAlertPlan {
    pub const fn none() -> Self {
        Self {
            popup: false,
            sound: false,
            suppress_ordinary: false,
        }
    }
}

pub fn prefs_for(settings: &Settings, account_id: &str) -> MentionAccountPrefs {
    if let Some(map) = &settings.mention_accounts {
        return map.get(account_id).cloned().unwrap_or_default();
    }
    legacy_mention_prefs(settings)
}

/// The global switches, applied as mentions, replies, and direct messages.
/// @everyone stays off, which is what the old alert did.
pub fn legacy_mention_prefs(settings: &Settings) -> MentionAccountPrefs {
    MentionAccountPrefs {
        mentions: settings.mention_alert,
        replies: settings.mention_alert,
        direct: settings.mention_alert,
        everyone: false,
        sound: settings.mention_alert_sound,
        popup: settings.mention_alert_popup,
        sound_file: settings.mention_alert_sound_file.clone(),
    }
}

pub fn mention_alert_plan(prefs: &MentionAccountPrefs, matched: MentionMatch) -> MentionAlertPlan {
    let enabled = (matched.mentions && prefs.mentions)
        || (matched.replies && prefs.replies)
        || (matched.direct && prefs.direct)
        || (matched.everyone && prefs.everyone);
    if !enabled {
        return MentionAlertPlan::none();
    }
    if prefs.popup {
        return MentionAlertPlan {
            popup: true,
            sound: prefs.sound,
            suppress_ordinary: true,
        };
    }
    if prefs.sound {
        return MentionAlertPlan {
            popup: false,
            sound: true,
            suppress_ordinary: false,
        };
    }
    MentionAlertPlan::none()
}

pub fn insert_mention_account(settings: &mut Settings, account_id: &str) {
    if !crate::mention_sound::is_account_id(account_id) {
        return;
    }
    let map = settings.mention_accounts.get_or_insert_with(HashMap::new);
    map.insert(account_id.to_string(), MentionAccountPrefs::default());
}

pub fn remove_mention_account(settings: &mut Settings, account_id: &str) {
    if let Some(map) = settings.mention_accounts.as_mut() {
        map.remove(account_id);
    }
}

/// Keep a sound pointer only when that account's file is still on disk.
/// A form that does not name a file keeps the stored one: Reset deletes the
/// file itself, and a settings page opened before migration must not wipe the
/// copy that migration just wrote. This does not delete files.
pub fn reconcile_mention_files(app: &tauri::AppHandle, incoming: &mut Settings, stored: &Settings) {
    let Some(map) = incoming.mention_accounts.as_mut() else {
        return;
    };
    for (id, prefs) in map.iter_mut() {
        let stored_name = stored
            .mention_accounts
            .as_ref()
            .and_then(|accounts| accounts.get(id))
            .and_then(|prefs| prefs.sound_file.clone());
        prefs.sound_file = resolved_sound_file(
            prefs.sound_file.as_deref(),
            stored_name.as_deref(),
            id,
            |name| crate::mention_sound::is_present(app, name),
        );
    }
}

fn sound_name_ok(name: &str, account_id: &str) -> bool {
    crate::mention_sound::account_of_sound(name) == Some(account_id)
}

fn resolved_sound_file(
    incoming: Option<&str>,
    stored: Option<&str>,
    account_id: &str,
    present: impl Fn(&str) -> bool,
) -> Option<String> {
    if let Some(name) = incoming {
        if sound_name_ok(name, account_id) && present(name) {
            return Some(name.to_string());
        }
    }
    // A missing or legacy name is not a request to clear the sound. Reset
    // removes the file first, so a stored name that is still present is kept.
    if let Some(name) = stored {
        if sound_name_ok(name, account_id) && present(name) {
            return Some(name.to_string());
        }
    }
    None
}

/// Copy the old global alert onto every existing account, including a separate
/// copy of a custom sound. Returns false when a copy failed and the original
/// file is still the only copy; the caller must leave `mention_accounts` unset
/// so the next load tries again. Safe to call only while that field is `None`.
pub fn migrate_mention_accounts(app: &tauri::AppHandle, settings: &mut Settings) -> bool {
    let Ok(accounts) = crate::accounts::load_checked(app) else {
        return false;
    };
    let ids: Vec<String> = accounts
        .accounts
        .into_iter()
        .map(|account| account.id)
        .filter(|id| crate::mention_sound::is_account_id(id))
        .collect();
    let legacy_file = settings.mention_alert_sound_file.clone();
    let mut failed = false;
    let mut map = HashMap::new();
    for id in &ids {
        let mut prefs = legacy_mention_prefs(settings);
        prefs.sound_file = None;
        if let Some(name) = legacy_file.as_deref() {
            match crate::mention_sound::copy_legacy(app, name, id) {
                crate::mention_sound::CopyLegacy::Stored(stored) => {
                    prefs.sound_file = Some(stored);
                }
                crate::mention_sound::CopyLegacy::Missing => {}
                crate::mention_sound::CopyLegacy::Failed => failed = true,
            }
        }
        map.insert(id.clone(), prefs);
    }
    if failed {
        crate::dlog::log(
            "mention: the saved sound could not be copied; the original file was kept",
        );
        return false;
    }
    // Keep the shared file: saving these settings may fail, and the settings
    // backup can still reference it even after a successful migration.
    settings.mention_alert_sound_file = None;
    settings.mention_accounts = Some(map);
    true
}

/// A Flatpak build cannot see the host's `claude`, `grok`, or `codex` binaries.
pub fn cli_backends_allowed() -> bool {
    #[cfg(target_os = "linux")]
    {
        flatpak_id().is_none()
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

pub fn sanitize_standin_backend(value: &str, cli_ok: bool) -> String {
    if matches!(value, "hermes" | "grok_bot") {
        return value.to_string();
    }
    if cli_ok && crate::llm::CliBackend::parse(value).is_some() {
        value.to_string()
    } else {
        "api".into()
    }
}

pub(crate) fn sanitize_bin(value: &str) -> String {
    let value = value.trim();
    if value.is_empty() || value.len() > 300 || value.chars().any(char::is_control) {
        return String::new();
    }
    if std::path::Path::new(value).is_absolute() {
        value.to_string()
    } else {
        String::new()
    }
}

pub fn sanitize_delay(value: u16) -> u16 {
    value.clamp(5, 60)
}

pub fn sanitize_hourly(value: u16) -> u16 {
    if value == 0 {
        12
    } else {
        value.clamp(1, 60)
    }
}

pub fn sanitize_agent_timeout(value: u16) -> u16 {
    if value == 0 {
        150
    } else {
        value.clamp(30, 300)
    }
}

pub fn sanitize_agent_runs(value: u16) -> u16 {
    if value == 0 {
        20
    } else {
        value.clamp(1, 60)
    }
}

/// Settings → Rendering values (Linux; see `gpu`).
pub const RENDERING_AUTO: &str = "auto";
pub const RENDERING_SOFTWARE: &str = "software";

/// Unknown rendering values fall back to `auto`.
pub fn sanitize_rendering(value: &str) -> String {
    match value {
        RENDERING_SOFTWARE => value.to_string(),
        _ => RENDERING_AUTO.to_string(),
    }
}

/// Do two accelerator strings name the same key combination? Compared after
/// parsing, so "CmdOrCtrl+Shift+B" and "Shift+CmdOrCtrl+B" match. Unparseable
/// strings never match (registration reports those separately).
#[cfg(desktop)]
pub fn same_shortcut(a: &str, b: &str) -> bool {
    use tauri_plugin_global_shortcut::Shortcut;
    match (a.trim().parse::<Shortcut>(), b.trim().parse::<Shortcut>()) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

/// Is `pressed` the privacy-blur shortcut (enabled, valid, and distinct from
/// the show/hide shortcut, which always wins a tie)?
#[cfg(desktop)]
pub fn is_blur_shortcut(s: &Settings, pressed: &tauri_plugin_global_shortcut::Shortcut) -> bool {
    s.blur_hotkey_enabled
        && !same_shortcut(&s.blur_hotkey, &s.hotkey)
        && s.blur_hotkey
            .trim()
            .parse::<tauri_plugin_global_shortcut::Shortcut>()
            .is_ok_and(|b| &b == pressed)
}

pub fn start_hidden(preference: bool, args: &[String]) -> bool {
    if args.iter().any(|a| a == "--show") {
        return false;
    }
    if cfg!(windows) {
        // A manual launch from Start or a desktop shortcut has no startup flag
        // and should always show the window. Apply the preference only to OS
        // startup. Accept --minimized for older Run entries, but still respect
        // the saved preference; new entries use the explicit flag below.
        preference
            && args
                .iter()
                .any(|a| a == "--autostart" || a == "--minimized")
    } else {
        preference || args.iter().any(|a| a == "--minimized")
    }
}

/// Zoom bounds. The settings UI only offers four presets inside this range; the
/// clamp exists so a hand-edited settings.json cannot leave the app at a zoom
/// level from which the settings window is unreadable.
pub const ZOOM_MIN: f64 = 0.5;
pub const ZOOM_MAX: f64 = 2.0;

/// Levels the zoom shortcuts step through (Ctrl +/-, Ctrl+wheel), all inside
/// `ZOOM_MIN..=ZOOM_MAX`. They include the four presets of the Display size
/// control, so shortcut and dropdown agree where they overlap.
pub const ZOOM_STEPS: [f64; 10] = [0.5, 0.67, 0.75, 0.85, 1.0, 1.15, 1.25, 1.5, 1.75, 2.0];

/// What a zoom shortcut asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ZoomAction {
    In,
    Out,
    Reset,
}

impl ZoomAction {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "in" => Some(Self::In),
            "out" => Some(Self::Out),
            "reset" => Some(Self::Reset),
            _ => None,
        }
    }
}

/// The zoom after one shortcut step. Steps to the next level strictly beyond
/// the current value, so an off-grid value (hand-edited, or from an older
/// build) lands on a level instead of skipping one; at the ends it stays put.
pub fn step_zoom(current: f64, action: ZoomAction) -> f64 {
    let cur = sanitize_zoom(current);
    const EPS: f64 = 1e-6;
    match action {
        ZoomAction::Reset => 1.0,
        ZoomAction::In => ZOOM_STEPS
            .iter()
            .copied()
            .find(|z| *z > cur + EPS)
            .unwrap_or(ZOOM_MAX),
        ZoomAction::Out => ZOOM_STEPS
            .iter()
            .rev()
            .copied()
            .find(|z| *z < cur - EPS)
            .unwrap_or(ZOOM_MIN),
    }
}

/// Minutes after midnight for a "HH:MM" string, if valid.
pub fn parse_hhmm(v: &str) -> Option<u32> {
    let (h, m) = v.trim().split_once(':')?;
    let (h, m) = (h.parse::<u32>().ok()?, m.parse::<u32>().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

/// Is `now` (minutes after midnight) inside the quiet window? A window whose
/// end is before its start crosses midnight; start == end means never.
pub fn in_quiet_window(start: u32, end: u32, now: u32) -> bool {
    if start <= end {
        (start..end).contains(&now)
    } else {
        now >= start || now < end
    }
}

/// True while Do Not Disturb is on and the local time is inside its window.
pub fn quiet_now(s: &Settings) -> bool {
    use chrono::Timelike;
    let (Some(start), Some(end)) = (parse_hhmm(&s.quiet_start), parse_hhmm(&s.quiet_end)) else {
        return false;
    };
    let now = chrono::Local::now();
    s.quiet_hours && in_quiet_window(start, end, now.hour() * 60 + now.minute())
}

/// Bring a zoom factor into range. A non-finite value (a `null` or a string in
/// the JSON deserialises to the default, but arithmetic in an older build could
/// still have written a NaN) falls back to 1.0 rather than to a bound.
pub fn sanitize_zoom(zoom: f64) -> f64 {
    if zoom.is_finite() {
        zoom.clamp(ZOOM_MIN, ZOOM_MAX)
    } else {
        1.0
    }
}

pub fn sanitize_port(port: u16) -> u16 {
    if port == 0 {
        FLUIDVOICE_PORT_DEFAULT
    } else {
        port
    }
}

pub fn sanitize_provider(provider: &str) -> String {
    match provider {
        "gemini" | "anthropic" => provider.to_string(),
        _ => "openrouter".into(),
    }
}

fn sanitize_model(model: &str, fallback: &str) -> String {
    let model = model.trim();
    if model.is_empty() || model.len() > 120 || model.chars().any(char::is_control) {
        fallback.to_string()
    } else {
        model.to_string()
    }
}

fn sanitize_label(value: &str, fallback: &str) -> String {
    let value = value.trim();
    if value.is_empty() || value.len() > 40 || value.chars().any(char::is_control) {
        fallback.to_string()
    } else {
        value.to_string()
    }
}

impl Settings {
    pub fn text_provider(&self) -> &str {
        if self.ai_cli_backend.is_empty() {
            &self.ai_provider
        } else {
            &self.ai_cli_backend
        }
    }

    fn replace_retired_models(&mut self) {
        let openrouter = [
            Some(&mut self.ai_model_openrouter),
            self.summary_model_openrouter.as_mut(),
            self.standin_model_openrouter.as_mut(),
        ];
        for model in openrouter.into_iter().flatten() {
            if model.trim() == RETIRED_MODEL_OPENROUTER {
                *model = DEFAULT_MODEL_OPENROUTER.into();
            }
        }
        let gemini = [
            Some(&mut self.ai_model_gemini),
            self.summary_model_gemini.as_mut(),
            self.standin_model_gemini.as_mut(),
        ];
        for model in gemini.into_iter().flatten() {
            if model.trim() == RETIRED_MODEL_GEMINI {
                *model = DEFAULT_MODEL_GEMINI.into();
            }
        }
    }

    pub fn translation_model(&self) -> &str {
        match self.ai_cli_backend.as_str() {
            "claude_cli" => &self.ai_model_claude_cli,
            "codex_cli" => &self.ai_model_codex_cli,
            "antigravity_cli" => &self.ai_model_antigravity_cli,
            _ => self.ai_model(),
        }
    }

    pub fn text_summary_model(&self) -> &str {
        match self.ai_cli_backend.as_str() {
            "claude_cli" => &self.summary_model_claude_cli,
            "codex_cli" => &self.summary_model_codex_cli,
            "antigravity_cli" => &self.summary_model_antigravity_cli,
            _ => self.summary_model(),
        }
    }

    /// Model used by the selected cloud transcription provider.
    pub fn transcribe_model(&self) -> &str {
        match self.transcribe_backend.as_str() {
            crate::cloud_asr::OPENAI => &self.transcribe_model_openai,
            crate::cloud_asr::GEMINI => &self.transcribe_model_gemini,
            crate::cloud_asr::ANTIGRAVITY => &self.transcribe_model_antigravity,
            _ => &self.transcribe_model_openrouter,
        }
    }

    pub fn cli_bin(&self, backend: crate::llm::CliBackend) -> &str {
        match backend {
            crate::llm::CliBackend::Claude => &self.standin_claude_bin,
            crate::llm::CliBackend::Grok => &self.standin_grok_bin,
            crate::llm::CliBackend::Codex => &self.standin_codex_bin,
            crate::llm::CliBackend::Antigravity => &self.standin_antigravity_bin,
        }
    }

    /// Translation model for the selected API provider.
    pub fn ai_model(&self) -> &str {
        match self.ai_provider.as_str() {
            "gemini" => self.ai_model_gemini.as_str(),
            "anthropic" => self.ai_model_anthropic.as_str(),
            _ => self.ai_model_openrouter.as_str(),
        }
    }

    /// Summary model for the selected API provider.
    pub fn summary_model(&self) -> &str {
        let chosen = match self.ai_provider.as_str() {
            "gemini" => self.summary_model_gemini.as_deref(),
            "anthropic" => self.summary_model_anthropic.as_deref(),
            _ => self.summary_model_openrouter.as_deref(),
        };
        chosen
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .unwrap_or_else(|| self.ai_model())
    }

    /// Model id passed to the selected command-line program. Empty lets the
    /// program use its own default.
    pub fn standin_program_model(&self) -> &str {
        match self.standin_backend.as_str() {
            "claude_cli" => self.standin_model_claude.as_str(),
            "grok_cli" => self.standin_model_grok.as_str(),
            "codex_cli" => self.standin_model_codex.as_str(),
            "antigravity_cli" => self.standin_model_antigravity.as_str(),
            _ => "",
        }
    }

    /// Model used when the stand-in calls the configured API provider.
    pub fn standin_model(&self) -> &str {
        let chosen = match self.ai_provider.as_str() {
            "gemini" => self.standin_model_gemini.as_deref(),
            "anthropic" => self.standin_model_anthropic.as_deref(),
            _ => self.standin_model_openrouter.as_deref(),
        };
        chosen
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .unwrap_or_else(|| self.summary_model())
    }

    /// Repair values an older or hand-edited settings.json can carry.
    pub fn chat_summary_consented(&self) -> bool {
        self.chat_summary_consent && self.chat_summary_consent_provider == self.text_provider()
    }

    pub fn sanitized(mut self) -> Self {
        self.zoom = sanitize_zoom(self.zoom);
        self.mention_alert_sound_file = self
            .mention_alert_sound_file
            .take()
            .map(|name| name.trim().to_string())
            .filter(|name| crate::mention_sound::is_legacy_name(name));
        if let Some(map) = self.mention_accounts.as_mut() {
            map.retain(|id, _| crate::mention_sound::is_account_id(id));
            for (id, prefs) in map.iter_mut() {
                let ok = prefs.sound_file.as_deref().is_some_and(|name| {
                    crate::mention_sound::account_of_sound(name) == Some(id.as_str())
                });
                if !ok {
                    prefs.sound_file = None;
                }
            }
        }
        self.language = crate::i18n::sanitize_code(&self.language);
        self.fluidvoice_port = sanitize_port(self.fluidvoice_port);
        self.transcribe_backend = crate::cloud_asr::sanitize_backend(&self.transcribe_backend);
        self.transcribe_model_openrouter = sanitize_model(
            &self.transcribe_model_openrouter,
            crate::cloud_asr::DEFAULT_OPENROUTER,
        );
        self.transcribe_model_openai = sanitize_model(
            &self.transcribe_model_openai,
            crate::cloud_asr::DEFAULT_OPENAI,
        );
        self.transcribe_model_gemini = sanitize_model(
            &self.transcribe_model_gemini,
            crate::cloud_asr::DEFAULT_GEMINI,
        );
        self.transcribe_model_antigravity = sanitize_model(&self.transcribe_model_antigravity, "");
        self.translate_target_lang = sanitize_label(&self.translate_target_lang, "English");
        self.ai_provider = sanitize_provider(&self.ai_provider);
        if !cli_backends_allowed()
            || !matches!(
                self.ai_cli_backend.as_str(),
                "claude_cli" | "codex_cli" | "antigravity_cli"
            )
        {
            self.ai_cli_backend.clear();
        }
        self.replace_retired_models();
        self.ai_model_openrouter =
            sanitize_model(&self.ai_model_openrouter, DEFAULT_MODEL_OPENROUTER);
        self.ai_model_gemini = sanitize_model(&self.ai_model_gemini, DEFAULT_MODEL_GEMINI);
        self.ai_model_anthropic = sanitize_model(&self.ai_model_anthropic, DEFAULT_MODEL_ANTHROPIC);
        self.ai_model_claude_cli = sanitize_model(&self.ai_model_claude_cli, "");
        self.ai_model_codex_cli = sanitize_model(&self.ai_model_codex_cli, "");
        self.ai_model_antigravity_cli = sanitize_model(&self.ai_model_antigravity_cli, "");
        self.summary_model_openrouter = Some(sanitize_model(
            self.summary_model_openrouter.as_deref().unwrap_or(""),
            &self.ai_model_openrouter,
        ));
        self.summary_model_gemini = Some(sanitize_model(
            self.summary_model_gemini.as_deref().unwrap_or(""),
            &self.ai_model_gemini,
        ));
        self.summary_model_anthropic = Some(sanitize_model(
            self.summary_model_anthropic.as_deref().unwrap_or(""),
            &self.ai_model_anthropic,
        ));
        self.summary_model_claude_cli = sanitize_model(&self.summary_model_claude_cli, "");
        self.summary_model_codex_cli = sanitize_model(&self.summary_model_codex_cli, "");
        self.summary_model_antigravity_cli =
            sanitize_model(&self.summary_model_antigravity_cli, "");
        self.standin_model_claude = sanitize_model(&self.standin_model_claude, "");
        self.standin_model_grok = sanitize_model(&self.standin_model_grok, "");
        self.standin_model_codex = sanitize_model(&self.standin_model_codex, "");
        self.standin_model_antigravity = sanitize_model(&self.standin_model_antigravity, "");
        let legacy = sanitize_model(&self.standin_cli_model, "");
        match self.standin_backend.as_str() {
            "claude_cli" => {
                if self.standin_model_claude.is_empty() {
                    self.standin_model_claude = legacy;
                }
                self.standin_cli_model.clear();
            }
            "grok_cli" => {
                if self.standin_model_grok.is_empty() {
                    self.standin_model_grok = legacy;
                }
                self.standin_cli_model.clear();
            }
            "codex_cli" => {
                if self.standin_model_codex.is_empty() {
                    self.standin_model_codex = legacy;
                }
                self.standin_cli_model.clear();
            }
            _ => self.standin_cli_model = legacy,
        }
        self.standin_backend =
            sanitize_standin_backend(&self.standin_backend, cli_backends_allowed());
        // Blank stays blank. `standin_model` follows the summary model at call
        // time, so a later summary change still applies.
        self.standin_model_openrouter = Some(sanitize_model(
            self.standin_model_openrouter.as_deref().unwrap_or(""),
            "",
        ));
        self.standin_model_gemini = Some(sanitize_model(
            self.standin_model_gemini.as_deref().unwrap_or(""),
            "",
        ));
        self.standin_model_anthropic = Some(sanitize_model(
            self.standin_model_anthropic.as_deref().unwrap_or(""),
            "",
        ));
        self.standin_claude_bin = sanitize_bin(&self.standin_claude_bin);
        self.standin_grok_bin = sanitize_bin(&self.standin_grok_bin);
        self.standin_codex_bin = sanitize_bin(&self.standin_codex_bin);
        self.standin_antigravity_bin = sanitize_bin(&self.standin_antigravity_bin);
        self.standin_delay_secs = sanitize_delay(self.standin_delay_secs);
        self.standin_hourly_limit = sanitize_hourly(self.standin_hourly_limit);
        self.standin_hermes_url =
            crate::agents::normalize_hermes_url(&self.standin_hermes_url).unwrap_or_default();
        self.standin_agent_timeout_secs = sanitize_agent_timeout(self.standin_agent_timeout_secs);
        self.standin_agent_runs_per_hour = sanitize_agent_runs(self.standin_agent_runs_per_hour);
        self.download_dir = self.download_dir.filter(|d| !d.trim().is_empty());
        self.notification_sound_file = self
            .notification_sound_file
            .filter(|f| !f.trim().is_empty());
        self.title_bar = crate::decorations::sanitize(&self.title_bar);
        self.theme = crate::theme::sanitize(&self.theme);
        self.rendering = sanitize_rendering(&self.rendering);
        self.sleep_idle_hours = self.sleep_idle_hours.min(24 * 7);
        if parse_hhmm(&self.quiet_start).is_none() {
            self.quiet_start = "22:00".into();
        }
        if parse_hhmm(&self.quiet_end).is_none() {
            self.quiet_end = "08:00".into();
        }
        // Menu-bar-only mode needs WKWebView's inactive-scheduling policy
        // (macOS 14+). Dropping the flag here means a settings file or an
        // older build can never leave the app in a mode it cannot sustain.
        #[cfg(target_os = "macos")]
        if !crate::menubar::supported() {
            self.menubar_only = false;
        }
        self
    }
}

use std::path::PathBuf;
use tauri::{AppHandle, Manager};

#[cfg(target_os = "linux")]
fn is_valid_flatpak_id(id: &str) -> bool {
    id.len() <= 255
        && id.split('.').count() >= 3
        && id.split('.').all(|part| {
            let mut chars = part.chars();
            chars
                .next()
                .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
                && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        })
}

#[cfg(target_os = "linux")]
pub(crate) fn flatpak_id() -> Option<String> {
    std::env::var("FLATPAK_ID")
        .ok()
        .filter(|id| is_valid_flatpak_id(id))
}

#[cfg(target_os = "linux")]
fn flatpak_autostart_entry(flatpak_id: &str) -> String {
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Version=1.0\n\
         Name=whatRust\n\
         Comment=Start whatRust minimized\n\
         Exec=flatpak run --command=whatrust {flatpak_id} --minimized\n\
         Icon={flatpak_id}\n\
         Terminal=false\n\
         X-GNOME-Autostart-enabled=true\n\
         X-Flatpak={flatpak_id}\n"
    )
}

#[cfg(target_os = "linux")]
fn apply_flatpak_autostart(flatpak_id: &str, enabled: bool) -> std::io::Result<()> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "HOME is not set"))?;
    let dir = home.join(".config/autostart");
    let path = dir.join(format!("{flatpak_id}.desktop"));
    if enabled {
        std::fs::create_dir_all(&dir)?;
        std::fs::write(path, flatpak_autostart_entry(flatpak_id))
    } else if path.exists() {
        std::fs::remove_file(path)
    } else {
        Ok(())
    }
}

fn settings_path(app: &AppHandle) -> tauri::Result<PathBuf> {
    let dir = app.path().app_config_dir()?;
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("settings.json");
    crate::llm::follow_proxy_setting(&path);
    Ok(path)
}

static MENTION_MIGRATE: Mutex<()> = Mutex::new(());
static SETTINGS_WRITE: Mutex<()> = Mutex::new(());

pub fn load(app: &AppHandle) -> Settings {
    load_checked(app).unwrap_or_else(|_| unavailable_defaults())
}

fn unavailable_defaults() -> Settings {
    Settings {
        notifications: false,
        notification_sound: false,
        pause_external_media: false,
        auto_star_todos: false,
        voice_transcribe: false,
        auto_update_check: false,
        auto_update_install: false,
        ..Settings::default()
    }
}

/// Read settings without mistaking an unreadable file for a new install.
pub fn load_checked(app: &AppHandle) -> Result<Settings, String> {
    use crate::jsonfile::Loaded;
    let path = settings_path(app).map_err(|error| error.to_string())?;
    match crate::jsonfile::read_cached::<Settings>(&path) {
        Loaded::Ok(s) | Loaded::Recovered(s) => {
            let mut settings = s.sanitized();
            if settings.mention_accounts.is_none() {
                let _guard = MENTION_MIGRATE
                    .lock()
                    .unwrap_or_else(|err| err.into_inner());
                // Another caller may have finished the copy while we waited.
                if let Some(fresh) = read_sanitized(&path) {
                    if fresh.mention_accounts.is_some() {
                        return Ok(fresh);
                    }
                    settings = fresh;
                }
                let source = settings.clone();
                if migrate_mention_accounts(app, &mut settings) {
                    settings = commit_mention_migration_at(&path, &source, &settings)
                        .unwrap_or_else(|_| read_sanitized(&path).unwrap_or(source));
                }
            }
            Ok(settings)
        }
        Loaded::Missing => Ok(Settings::default()),
        Loaded::Corrupt => {
            crate::jsonfile::preserve_corrupt(&path);
            Err(settings_corrupt().to_string())
        }
    }
}

fn settings_corrupt() -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        crate::i18n::tr(
            "Não foi possível ler as configurações salvas. Os arquivos foram preservados.",
        )
        .into_owned(),
    )
}

fn read_for_update(path: &std::path::Path) -> std::io::Result<Settings> {
    match crate::jsonfile::read::<Settings>(path) {
        crate::jsonfile::Loaded::Ok(settings) | crate::jsonfile::Loaded::Recovered(settings) => {
            Ok(settings.sanitized())
        }
        crate::jsonfile::Loaded::Missing => Ok(Settings::default()),
        crate::jsonfile::Loaded::Corrupt => {
            crate::jsonfile::preserve_corrupt(path);
            Err(settings_corrupt())
        }
    }
}

fn read_sanitized(path: &std::path::Path) -> Option<Settings> {
    use crate::jsonfile::Loaded;
    match crate::jsonfile::read::<Settings>(path) {
        Loaded::Ok(s) | Loaded::Recovered(s) => Some(s.sanitized()),
        Loaded::Missing | Loaded::Corrupt => None,
    }
}

fn commit_mention_migration_at(
    path: &std::path::Path,
    source: &Settings,
    migrated: &Settings,
) -> std::io::Result<Settings> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let Some(mut current) = read_sanitized(path) else {
        return Err(std::io::Error::other(
            "settings changed during alert migration",
        ));
    };
    if current.mention_accounts.is_some()
        || current.mention_alert != source.mention_alert
        || current.mention_alert_sound != source.mention_alert_sound
        || current.mention_alert_popup != source.mention_alert_popup
        || current.mention_alert_sound_file != source.mention_alert_sound_file
    {
        return Ok(current);
    }
    current.mention_accounts = migrated.mention_accounts.clone();
    current.mention_alert_sound_file = migrated.mention_alert_sound_file.clone();
    crate::jsonfile::save(path, &current)?;
    Ok(current)
}

/// An existing settings file with no per-account map still needs migration.
pub fn mention_migration_pending(app: &AppHandle, settings: &Settings) -> bool {
    settings.mention_accounts.is_none()
        && (settings.mention_alert
            || settings.mention_alert_sound_file.is_some()
            || settings_path(app).map_or(true, |path| path.exists()))
}

/// A settings save round-trips the whole file. Consent is recorded from the
/// chat and cleared by its own command, so a save must not put back the value
/// the settings window loaded earlier.
pub fn preserve_chat_summary_consent(incoming: &mut Settings, stored: &Settings) {
    incoming.chat_summary_consent = stored.chat_summary_consent;
    incoming
        .chat_summary_consent_provider
        .clone_from(&stored.chat_summary_consent_provider);
}

/// Keep the time voice notes started going to a provider, or record it when this
/// save starts that. Changing from one provider to another keeps the time.
fn stamp_cloud_start(incoming: &mut Settings, stored: &Settings) {
    let sends =
        |s: &Settings| s.voice_transcribe && s.transcribe_backend != crate::cloud_asr::LOCAL;
    incoming.transcribe_cloud_since_ms = if !sends(incoming) {
        0
    } else if sends(stored) && stored.transcribe_cloud_since_ms > 0 {
        stored.transcribe_cloud_since_ms
    } else {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(1, |since| since.as_millis() as u64)
    };
}

fn save_preserving_consent(path: &std::path::Path, incoming: &Settings) -> std::io::Result<()> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let stored = read_for_update(path)?;
    let mut updated = incoming.clone();
    preserve_chat_summary_consent(&mut updated, &stored);
    stamp_cloud_start(&mut updated, &stored);
    crate::jsonfile::save(path, &updated)
}

// Keep the settings snapshot stable while restore merges it and commits both
// files. The caller rolls the account file back if saving settings fails.
pub(crate) fn restore_transaction_at<R>(
    path: &std::path::Path,
    transaction: impl FnOnce(
        &Settings,
        &mut dyn FnMut(&Settings) -> Result<(), String>,
    ) -> Result<R, String>,
) -> Result<(R, bool), String> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    // A user-selected backup may repair an unreadable settings file. Keep the
    // damaged original before merging the backup with safe defaults.
    let current = match read_for_update(path) {
        Ok(settings) => settings,
        Err(error) if error.kind() == std::io::ErrorKind::InvalidData => Settings::default(),
        Err(error) => return Err(error.to_string()),
    };
    let mut cancel_media = false;
    let mut save = |incoming: &Settings| {
        let mut updated = incoming.clone();
        preserve_chat_summary_consent(&mut updated, &current);
        stamp_cloud_start(&mut updated, &current);
        crate::jsonfile::save(path, &updated).map_err(|error| error.to_string())?;
        cancel_media = !updated.pause_external_media;
        Ok(())
    };
    let result = transaction(&current, &mut save)?;
    Ok((result, cancel_media))
}

pub fn restore_transaction<R>(
    app: &AppHandle,
    transaction: impl FnOnce(
        &Settings,
        &mut dyn FnMut(&Settings) -> Result<(), String>,
    ) -> Result<R, String>,
) -> Result<R, String> {
    let path = settings_path(app).map_err(|error| error.to_string())?;
    let (result, cancel_media) = restore_transaction_at(&path, transaction)?;
    if cancel_media {
        crate::media_interruption::cancel_pending();
    }
    Ok(result)
}

// The settings form can remain open while a native sound picker saves a new
// file. Sound pointers are controlled by the picker/reset commands, not the
// form, so merge them from the current file under the same write lock.
fn save_form_at(
    path: &std::path::Path,
    incoming: &mut Settings,
    known_ids: impl FnOnce() -> Option<std::collections::HashSet<String>>,
) -> std::io::Result<()> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let stored = read_for_update(path)?;
    preserve_chat_summary_consent(incoming, &stored);
    stamp_cloud_start(incoming, &stored);
    // The icon is controlled by its picker/reset commands, never by the form.
    incoming.custom_icon = stored.custom_icon;
    if let Some(accounts) = incoming.mention_accounts.as_mut() {
        for (id, prefs) in accounts.iter_mut() {
            prefs.sound_file = stored
                .mention_accounts
                .as_ref()
                .and_then(|m| m.get(id))
                .and_then(|prefs| prefs.sound_file.clone())
                .filter(|name| {
                    sound_name_ok(name, id)
                        && path.parent().is_some_and(|dir| dir.join(name).is_file())
                });
        }
        if let Some(stored_accounts) = &stored.mention_accounts {
            for (id, prefs) in stored_accounts {
                accounts.entry(id.clone()).or_insert_with(|| prefs.clone());
            }
        }
    } else {
        incoming.mention_accounts = stored.mention_accounts.clone();
    }
    if let (Some(accounts), Some(ids)) = (incoming.mention_accounts.as_mut(), known_ids()) {
        accounts.retain(|id, _| ids.contains(id));
    }
    crate::jsonfile::save(path, incoming)
}

pub fn save_form(app: &AppHandle, incoming: &mut Settings) -> tauri::Result<()> {
    save_form_at(&settings_path(app)?, incoming, || {
        crate::accounts::known_account_ids(app)
    })?;
    if !incoming.pause_external_media {
        crate::media_interruption::cancel_pending();
    }
    Ok(())
}

fn update_mention_account_at(path: &std::path::Path, id: &str, add: bool) -> std::io::Result<()> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let mut current = read_for_update(path)?;
    if add {
        insert_mention_account(&mut current, id);
    } else {
        remove_mention_account(&mut current, id);
    }
    crate::jsonfile::save(path, &current)
}

pub fn update_mention_account(app: &AppHandle, id: &str, add: bool) -> tauri::Result<()> {
    update_mention_account_at(&settings_path(app)?, id, add)?;
    Ok(())
}

fn set_mention_sound_at(
    path: &std::path::Path,
    id: &str,
    name: Option<&str>,
) -> std::io::Result<()> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let mut current = read_for_update(path)?;
    if let Some(name) = name {
        current
            .mention_accounts
            .get_or_insert_with(Default::default)
            .entry(id.to_owned())
            .or_default()
            .sound_file = Some(name.to_owned());
    } else if let Some(prefs) = current
        .mention_accounts
        .as_mut()
        .and_then(|m| m.get_mut(id))
    {
        prefs.sound_file = None;
    }
    crate::jsonfile::save(path, &current)
}

pub fn set_mention_sound(app: &AppHandle, id: &str, name: Option<&str>) -> tauri::Result<()> {
    set_mention_sound_at(&settings_path(app)?, id, name)?;
    Ok(())
}

fn set_custom_icon_at(path: &std::path::Path, enabled: bool) -> std::io::Result<()> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let mut current = read_for_update(path)?;
    if current.custom_icon != enabled {
        current.custom_icon = enabled;
        crate::jsonfile::save(path, &current)?;
    }
    Ok(())
}

pub fn set_custom_icon(app: &AppHandle, enabled: bool) -> tauri::Result<()> {
    set_custom_icon_at(&settings_path(app)?, enabled)?;
    Ok(())
}

fn step_zoom_at(path: &std::path::Path, action: ZoomAction) -> std::io::Result<f64> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let mut current = read_for_update(path)?;
    let zoom = step_zoom(current.zoom, action);
    if zoom != current.zoom {
        current.zoom = zoom;
        crate::jsonfile::save(path, &current)?;
    }
    Ok(zoom)
}

pub fn step_zoom_saved(app: &AppHandle, action: ZoomAction) -> tauri::Result<f64> {
    Ok(step_zoom_at(&settings_path(app)?, action)?)
}

fn record_chat_summary_consent_at(path: &std::path::Path, provider: &str) -> Result<(), String> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let mut settings = read_for_update(path).map_err(|error| error.to_string())?;
    settings.chat_summary_consent = true;
    settings.chat_summary_consent_provider = provider.to_string();
    crate::jsonfile::save(path, &settings).map_err(|err| err.to_string())
}

/// Call only after the user approved `provider` in a native dialog.
pub fn record_chat_summary_consent(app: &AppHandle, provider: &str) -> Result<(), String> {
    let path = settings_path(app).map_err(|err| err.to_string())?;
    record_chat_summary_consent_at(&path, provider)
}

fn clear_chat_summary_consent_at(path: &std::path::Path) -> std::io::Result<()> {
    let _guard = SETTINGS_WRITE.lock().unwrap_or_else(|err| err.into_inner());
    let mut settings = read_for_update(path)?;
    settings.chat_summary_consent = false;
    settings.chat_summary_consent_provider.clear();
    // A backup with the revoked approval must not be able to resurrect it.
    crate::jsonfile::save_without_history(path, &settings)
}

pub fn clear_chat_summary_consent(app: &AppHandle) -> Result<(), String> {
    let path = settings_path(app).map_err(|err| err.to_string())?;
    clear_chat_summary_consent_at(&path).map_err(|err| err.to_string())
}

pub fn save(app: &AppHandle, s: &Settings) -> tauri::Result<()> {
    let path = settings_path(app)?;
    save_preserving_consent(&path, s)?;
    if !s.pause_external_media {
        crate::media_interruption::cancel_pending();
    }
    Ok(())
}

/// Redraw every place that shows an unread count after the setting flipped.
fn refresh_unread_display(app: &AppHandle) {
    let total = {
        let state = app.state::<crate::accounts::UnreadMap>();
        let map = crate::lock::guard(&state);
        crate::accounts::aggregate_unread(&map)
    };
    crate::tray::update_badge(app, total);
    crate::tray::rebuild_menu(app);
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || crate::sessions::refresh_titles(&ui));
    crate::integration::broadcast(app);
}

/// Apply side effects of settings (autostart + global shortcut + the macOS menu bar).
/// Returns any non-fatal side-effect failures as one warning string;
/// persisted settings and zoom changes are still applied.
pub fn apply(app: &AppHandle, s: &Settings) -> Option<String> {
    // Zoom is a webview property, so it applies on every platform and takes
    // effect on the open account windows without a reload.
    let lang = crate::i18n::Lang::from_code(&s.language);
    if lang != crate::i18n::current() {
        crate::i18n::set(lang);
        crate::i18n::refresh(app);
    }
    crate::window::apply_zoom_all(app, s.zoom);
    if crate::unread::set_show(s.show_unread_counts) {
        refresh_unread_display(app);
    }
    crate::window::apply_notification_sound(app, s.notification_sound);
    crate::appicon::apply(app, s.custom_icon, false);
    crate::decorations::apply_all(app, &s.title_bar);
    crate::theme::apply(app, &s.theme);

    // Menu-bar mode is only available where a hidden WKWebView keeps running
    // (macOS 14+); elsewhere the setting is ignored rather than dropping every
    // account's session the moment it is enabled.
    #[cfg(target_os = "macos")]
    // Single-window mode keeps its window set for the whole run, so a live
    // menu-bar toggle only takes effect after a restart (menu-bar wins then).
    let menubar_only = s.menubar_only && crate::menubar::supported() && !crate::sessions::enabled();
    #[cfg(target_os = "macos")]
    let hide_dock = menubar_only || s.hide_dock_icon;

    // In menu-bar-only mode the tray icon is the app's only entry point, so
    // it can never be hidden.
    #[cfg(target_os = "macos")]
    crate::tray::apply_visibility(app, s.menu_bar_icon || hide_dock);
    #[cfg(not(target_os = "macos"))]
    crate::tray::apply_visibility(app, s.menu_bar_icon);

    // macOS menu-bar mode: reconcile the live window set with the settings.
    #[cfg(target_os = "macos")]
    {
        if menubar_only {
            crate::menubar::enter_only(app);
        } else if crate::menubar::leave_only(app) {
            // Accounts that were not on screen have been released. Show the
            // active one so the app is never left with no window.
            crate::window::show_active(app);
        }

        // Menu-bar-only apps have no Dock presence.
        let policy = if hide_dock {
            tauri::ActivationPolicy::Accessory
        } else {
            tauri::ActivationPolicy::Regular
        };
        let h = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = h.set_activation_policy(policy);
        });

        // App Nap would suspend the process after the windows have been hidden
        // or left idle, and WhatsApp's socket would die with it. The activity
        // allows the Mac to sleep; it only stops the app itself from being napped.
        crate::menubar::set_keep_alive(true);
        // Menu-bar-only keeps the left click for the panel. Otherwise a click
        // opens the account menu instead of focusing a window over it.
        crate::tray::sync_left_click(app);
    }

    #[cfg(desktop)]
    {
        let mut warnings = Vec::new();

        #[cfg(target_os = "linux")]
        let flatpak_autostart_handled = flatpak_id()
            .map(|id| {
                if let Err(e) = apply_flatpak_autostart(&id, s.autostart) {
                    warnings.push(trf(
                        "Não foi possível atualizar a inicialização automática: {0}",
                        &[&e],
                    ));
                }
                true
            })
            .unwrap_or(false);
        #[cfg(not(target_os = "linux"))]
        let flatpak_autostart_handled = false;

        if !flatpak_autostart_handled {
            use tauri_plugin_autostart::ManagerExt;
            let autostart = app.autolaunch();
            let result = if s.autostart {
                autostart.enable()
            } else {
                // Windows reports NotFound when removing a Run entry that isn't
                // there, so turning off what is already off would warn.
                autostart
                    .is_enabled()
                    .and_then(|on| if on { autostart.disable() } else { Ok(()) })
            };
            if let Err(e) = result {
                warnings.push(trf(
                    "Não foi possível atualizar a inicialização automática: {0}",
                    &[&e],
                ));
            }
        }

        use tauri_plugin_global_shortcut::GlobalShortcutExt;
        let gs = app.global_shortcut();
        let _ = gs.unregister_all();
        if s.hotkey_enabled && !s.hotkey.trim().is_empty() {
            if let Err(e) = gs.register(s.hotkey.as_str()) {
                warnings.push(trf(
                    "Não foi possível registrar o atalho (ele pode estar em uso): {0}",
                    &[&e],
                ));
            }
        }
        if s.blur_hotkey_enabled && !s.blur_hotkey.trim().is_empty() {
            if same_shortcut(&s.blur_hotkey, &s.hotkey) {
                warnings.push(trf(
                    "O atalho para desfocar não pode ser igual ao atalho de mostrar/ocultar: {0}",
                    &[&s.blur_hotkey],
                ));
            } else if let Err(e) = gs.register(s.blur_hotkey.as_str()) {
                warnings.push(trf(
                    "Não foi possível registrar o atalho (ele pode estar em uso): {0}",
                    &[&e],
                ));
            }
        }
        if warnings.is_empty() {
            None
        } else {
            Some(warnings.join("; "))
        }
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, s);
        None
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn unreadable_settings_disable_automatic_features() {
        let settings = super::unavailable_defaults();
        assert!(!settings.notifications);
        assert!(!settings.notification_sound);
        assert!(!settings.pause_external_media);
        assert!(!settings.auto_star_todos);
        assert!(!settings.voice_transcribe);
        assert!(!settings.auto_update_check);
        assert!(!settings.auto_update_install);
    }
    use super::stamp_cloud_start;
    use super::{
        legacy_mention_prefs, mention_alert_plan, resolved_sound_file, sanitize_zoom, step_zoom,
        MentionAccountPrefs, MentionAlertPlan, MentionMatch, Settings, ZoomAction,
        DEFAULT_MODEL_OPENROUTER, FLUIDVOICE_PORT_DEFAULT, ZOOM_MAX, ZOOM_MIN, ZOOM_STEPS,
    };

    #[cfg(target_os = "linux")]
    use super::{flatpak_autostart_entry, is_valid_flatpak_id};

    #[test]
    fn corrupt_settings_are_not_overwritten_by_normal_updates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let backup = crate::jsonfile::backup_path(&path);
        std::fs::write(&path, b"bad settings").unwrap();
        std::fs::write(&backup, b"bad backup").unwrap();
        let mut incoming = Settings::default();
        assert_eq!(
            super::save_preserving_consent(&path, &incoming)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        assert_eq!(
            super::save_form_at(&path, &mut incoming, || None)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        assert_eq!(
            super::update_mention_account_at(&path, "acct-1", true)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        assert_eq!(
            super::set_mention_sound_at(&path, "acct-1", None)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        assert_eq!(
            super::set_custom_icon_at(&path, true).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
        assert_eq!(
            super::step_zoom_at(&path, ZoomAction::In)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        assert!(super::record_chat_summary_consent_at(&path, "gemini").is_err());
        assert_eq!(
            super::clear_chat_summary_consent_at(&path)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"bad settings");
        assert_eq!(std::fs::read(&backup).unwrap(), b"bad backup");
        assert_eq!(
            std::fs::read(dir.path().join("settings.json.corrupt")).unwrap(),
            b"bad settings"
        );
    }

    #[test]
    fn explicit_backup_restore_can_repair_corrupt_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, b"broken").unwrap();
        let restored = Settings {
            notifications: false,
            ..Default::default()
        };
        super::restore_transaction_at(&path, |_, save| save(&restored)).unwrap();
        assert!(!super::read_sanitized(&path).unwrap().notifications);
        assert_eq!(
            std::fs::read(dir.path().join("settings.json.corrupt")).unwrap(),
            b"broken"
        );
    }

    #[test]
    fn automatic_task_stars_default_on_for_existing_settings() {
        let old: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert!(old.auto_star_todos);
        let disabled: Settings = serde_json::from_str(r#"{"auto_star_todos":false}"#).unwrap();
        assert!(!disabled.auto_star_todos);
    }

    #[test]
    fn old_settings_keep_default_download_folder_and_icon() {
        let s: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert_eq!(s.download_dir, None);
        assert!(!s.custom_icon);
        let blank = Settings {
            download_dir: Some("  ".into()),
            ..Settings::default()
        };
        assert_eq!(blank.sanitized().download_dir, None);
    }

    #[test]
    fn old_settings_have_no_chat_summary_consent() {
        let s: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert!(!s.chat_summary_consent);
    }

    #[test]
    fn consent_covers_only_the_approved_provider() {
        let mut settings = Settings {
            chat_summary_consent: true,
            ..Settings::default()
        };
        assert!(
            !settings.chat_summary_consented(),
            "approval saved without a provider is asked again"
        );
        settings.chat_summary_consent_provider = settings.text_provider().to_string();
        assert!(settings.chat_summary_consented());
        settings.chat_summary_consent_provider = "another".into();
        assert!(!settings.chat_summary_consented());
    }

    #[test]
    fn a_settings_save_does_not_change_chat_summary_consent() {
        let stored = Settings {
            chat_summary_consent: true,
            ..Settings::default()
        };
        let mut incoming = Settings::default();
        super::preserve_chat_summary_consent(&mut incoming, &stored);
        assert!(incoming.chat_summary_consent);
        let mut incoming = Settings {
            chat_summary_consent: true,
            ..Settings::default()
        };
        super::preserve_chat_summary_consent(&mut incoming, &Settings::default());
        assert!(!incoming.chat_summary_consent);
    }

    #[test]
    fn stale_settings_saves_cannot_undo_consent_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let initial = Settings {
            zoom: 0.9,
            ..Settings::default()
        };
        crate::jsonfile::save(&path, &initial).unwrap();
        let provider = initial.text_provider().to_string();
        assert!(!initial.chat_summary_consented());
        super::record_chat_summary_consent_at(&path, &provider).unwrap();
        let stale_approved = super::read_sanitized(&path).unwrap();
        assert!(stale_approved.chat_summary_consented());

        let (go, wait) = std::sync::mpsc::channel();
        let writer_path = path.clone();
        let writer = std::thread::spawn(move || {
            wait.recv().unwrap();
            super::save_preserving_consent(&writer_path, &stale_approved).unwrap();
        });
        super::clear_chat_summary_consent_at(&path).unwrap();
        assert!(crate::jsonfile::backup_path(&path).exists());
        let backup: Settings =
            serde_json::from_slice(&std::fs::read(crate::jsonfile::backup_path(&path)).unwrap())
                .unwrap();
        assert!(
            !backup.chat_summary_consent,
            "a backup cannot restore revoked approval"
        );
        go.send(()).unwrap();
        writer.join().unwrap();
        let saved = super::read_sanitized(&path).unwrap();
        assert!(!saved.chat_summary_consent);
        assert_eq!(saved.zoom, 0.9);

        let stale_unapproved = saved;
        super::record_chat_summary_consent_at(&path, &provider).unwrap();
        super::save_preserving_consent(&path, &stale_unapproved).unwrap();
        assert!(super::read_sanitized(&path).unwrap().chat_summary_consent);
        super::clear_chat_summary_consent_at(&path).unwrap();
        std::fs::write(&path, "broken").unwrap();
        let recovered = super::read_sanitized(&path).unwrap();
        assert!(
            !recovered.chat_summary_consent,
            "a corrupt main file must not revive revoked approval from a backup"
        );
        assert_eq!(recovered.zoom, 0.9, "other settings remain recoverable");
    }

    #[test]
    fn unread_counts_default_on_picker_default_off_and_round_trip() {
        let s: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert!(s.show_unread_counts && !s.show_profile_picker);
        let off: Settings =
            serde_json::from_str(r#"{"show_unread_counts":false,"show_profile_picker":false}"#)
                .unwrap();
        let off = off.sanitized();
        assert!(!off.show_unread_counts);
        assert!(!off.show_profile_picker);
    }

    #[test]
    fn sound_picker_and_stale_settings_form_preserve_each_others_changes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let old = "mention-alert.default.old123.wav";
        let new = "mention-alert.default.new123.wav";
        std::fs::write(dir.path().join(old), b"old").unwrap();
        std::fs::write(dir.path().join(new), b"new").unwrap();
        let settings = Settings {
            mention_accounts: Some(std::collections::HashMap::from([(
                "default".into(),
                super::MentionAccountPrefs {
                    sound_file: Some(old.into()),
                    ..Default::default()
                },
            )])),
            ..Default::default()
        };
        crate::jsonfile::save(&path, &settings).unwrap();
        let mut stale_form = settings.clone();
        stale_form.zoom = 0.9;
        super::set_mention_sound_at(&path, "default", Some(new)).unwrap();
        super::save_form_at(&path, &mut stale_form, || None).unwrap();
        let saved = super::read_sanitized(&path).unwrap();
        assert_eq!(saved.zoom, 0.9);
        assert_eq!(
            saved.mention_accounts.unwrap()["default"]
                .sound_file
                .as_deref(),
            Some(new)
        );

        let stale_before_reset = stale_form.clone();
        super::set_mention_sound_at(&path, "default", None).unwrap();
        super::save_form_at(&path, &mut stale_form, || None).unwrap();
        assert!(super::read_sanitized(&path)
            .unwrap()
            .mention_accounts
            .unwrap()["default"]
            .sound_file
            .is_none());
        let mut newer_form = stale_before_reset;
        newer_form.zoom = 1.1;
        super::save_form_at(&path, &mut newer_form, || None).unwrap();
        super::set_mention_sound_at(&path, "default", Some(new)).unwrap();
        let saved = super::read_sanitized(&path).unwrap();
        assert_eq!(saved.zoom, 1.1);
        assert_eq!(
            saved.mention_accounts.unwrap()["default"]
                .sound_file
                .as_deref(),
            Some(new)
        );
    }

    #[test]
    fn zoom_and_icon_updates_do_not_overwrite_other_settings_or_stale_forms() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let original = Settings {
            notifications: false,
            ..Default::default()
        };
        crate::jsonfile::save(&path, &original).unwrap();
        let mut stale_form = original.clone();
        super::set_custom_icon_at(&path, true).unwrap();
        assert_eq!(
            super::step_zoom_at(&path, super::ZoomAction::In).unwrap(),
            1.15
        );
        let saved = super::read_sanitized(&path).unwrap();
        assert!(saved.custom_icon);
        assert!(!saved.notifications);
        assert_eq!(saved.zoom, 1.15);

        stale_form.zoom = 0.9;
        super::save_form_at(&path, &mut stale_form, || None).unwrap();
        assert!(super::read_sanitized(&path).unwrap().custom_icon);
        super::set_custom_icon_at(&path, false).unwrap();
        super::save_form_at(&path, &mut stale_form, || None).unwrap();
        let saved = super::read_sanitized(&path).unwrap();
        assert!(!saved.custom_icon);
        assert_eq!(saved.zoom, 0.9);
    }

    #[test]
    fn account_changes_and_stale_forms_preserve_current_settings() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let mut original = Settings::default();
        super::insert_mention_account(&mut original, "default");
        super::insert_mention_account(&mut original, "acct-1");
        crate::jsonfile::save(&path, &original).unwrap();

        let mut stale_form = original.clone();
        stale_form.zoom = 0.9;
        super::update_mention_account_at(&path, "acct-1", false).unwrap();
        super::save_form_at(&path, &mut stale_form, || Some(["default".into()].into())).unwrap();
        let saved = super::read_sanitized(&path).unwrap();
        assert_eq!(saved.zoom, 0.9);
        assert!(!saved.mention_accounts.unwrap().contains_key("acct-1"));

        super::update_mention_account_at(&path, "acct-2", true).unwrap();
        let saved = super::read_sanitized(&path).unwrap();
        assert_eq!(saved.zoom, 0.9);
        assert!(saved.mention_accounts.unwrap().contains_key("acct-2"));
        super::save_form_at(&path, &mut stale_form, || {
            Some(["default".into(), "acct-2".into()].into())
        })
        .unwrap();
        assert!(super::read_sanitized(&path)
            .unwrap()
            .mention_accounts
            .unwrap()
            .contains_key("acct-2"));
    }

    #[test]
    fn restore_transaction_uses_latest_settings_and_serializes_other_writes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let original = Settings {
            download_dir: Some("/old".into()),
            ..Default::default()
        };
        crate::jsonfile::save(&path, &original).unwrap();
        let latest = Settings {
            download_dir: Some("/new".into()),
            custom_icon: true,
            ..original.clone()
        };
        crate::jsonfile::save(&path, &latest).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let (release, proceed) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let path_ref = &path;
            let restore = scope.spawn(move || {
                super::restore_transaction_at(path_ref, |current, save| {
                    assert_eq!(current.download_dir.as_deref(), Some("/new"));
                    assert!(current.custom_icon);
                    let mut desired = current.clone();
                    desired.zoom = 0.9;
                    tx.send(()).unwrap();
                    proceed.recv().unwrap();
                    save(&desired)?;
                    Ok(())
                })
                .unwrap();
            });
            rx.recv().unwrap();
            let writer = scope.spawn(|| super::set_custom_icon_at(&path, false).unwrap());
            release.send(()).unwrap();
            restore.join().unwrap();
            writer.join().unwrap();
        });
        let saved = super::read_sanitized(&path).unwrap();
        assert_eq!(saved.download_dir.as_deref(), Some("/new"));
        assert_eq!(saved.zoom, 0.9);
        assert!(!saved.custom_icon);
    }

    #[test]
    fn unknown_account_list_does_not_prune_preferences() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let mut form = Settings::default();
        super::insert_mention_account(&mut form, "acct-1");
        super::save_form_at(&path, &mut form, || None).unwrap();
        assert!(super::read_sanitized(&path)
            .unwrap()
            .mention_accounts
            .unwrap()
            .contains_key("acct-1"));
    }

    #[test]
    fn mention_migration_keeps_concurrent_settings_and_retries_changed_legacy_values() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let source = Settings {
            mention_alert: true,
            ..Default::default()
        };
        let mut migrated = source.clone();
        super::insert_mention_account(&mut migrated, "default");
        migrated
            .mention_accounts
            .as_mut()
            .unwrap()
            .get_mut("default")
            .unwrap()
            .mentions = true;
        let mut current = source.clone();
        current.zoom = 0.9;
        crate::jsonfile::save(&path, &current).unwrap();
        let saved = super::commit_mention_migration_at(&path, &source, &migrated).unwrap();
        assert_eq!(saved.zoom, 0.9);
        assert!(saved.mention_accounts.unwrap()["default"].mentions);

        current.mention_alert = false;
        crate::jsonfile::save(&path, &current).unwrap();
        let saved = super::commit_mention_migration_at(&path, &source, &migrated).unwrap();
        assert!(!saved.mention_alert);
        assert!(saved.mention_accounts.is_none());

        super::insert_mention_account(&mut current, "default");
        crate::jsonfile::save(&path, &current).unwrap();
        let saved = super::commit_mention_migration_at(&path, &source, &migrated).unwrap();
        assert!(!saved.mention_accounts.unwrap()["default"].mentions);
    }

    #[test]
    fn page_overlays_default_on_and_round_trips() {
        let s: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert!(s.page_overlays);
        let off: Settings = serde_json::from_str(r#"{"page_overlays":false}"#).unwrap();
        assert!(!off.page_overlays);
        assert!(!off.sanitized().page_overlays);
    }

    #[test]
    fn old_settings_enable_new_notification_preferences() {
        let s: Settings = serde_json::from_str(r#"{"notifications":false}"#).unwrap();
        assert!(!s.notifications);
        assert!(s.notification_sound);
        assert!(s.notify_when_focused && s.notify_active_chat && s.respect_muted);
        assert!(!s.suppress_web_notification_sounds);
    }

    #[test]
    fn a_mention_sound_path_is_only_the_copied_name() {
        let bad: Settings =
            serde_json::from_str(r#"{"mention_alert_sound_file":"../mention-alert.wav"}"#).unwrap();
        assert!(bad.sanitized().mention_alert_sound_file.is_none());
        let good: Settings =
            serde_json::from_str(r#"{"mention_alert_sound_file":"mention-alert.mp3"}"#).unwrap();
        assert_eq!(
            good.sanitized().mention_alert_sound_file.as_deref(),
            Some("mention-alert.mp3")
        );
        let per_account: Settings = serde_json::from_str(
            r#"{"mention_accounts":{"default":{"sound_file":"mention-alert.default.mp3"},"acct-2":{"sound_file":"mention-alert.default.wav"},"nope":{"mentions":true}}}"#,
        )
        .unwrap();
        let clean = per_account.sanitized();
        let map = clean.mention_accounts.unwrap();
        assert_eq!(
            map["default"].sound_file.as_deref(),
            Some("mention-alert.default.mp3")
        );
        assert!(map["acct-2"].sound_file.is_none());
        assert!(!map.contains_key("nope"));
    }

    #[test]
    fn old_settings_leave_the_mention_alert_off() {
        let s: Settings = serde_json::from_str(r#"{"notifications":true}"#).unwrap();
        assert!(s.mention_accounts.is_none());
        assert!(!s.mention_alert);
        assert!(s.mention_alert_sound && s.mention_alert_popup);
        assert!(s.mention_alert_sound_file.is_none());
        let prefs = legacy_mention_prefs(&s);
        assert!(!prefs.mentions && !prefs.replies && !prefs.direct && !prefs.everyone);
        assert_eq!(
            mention_alert_plan(
                &prefs,
                MentionMatch {
                    mentions: true,
                    replies: true,
                    direct: true,
                    everyone: true,
                }
            ),
            MentionAlertPlan::none()
        );
    }

    #[test]
    fn mention_alert_plan_follows_the_truth_table() {
        let matched = MentionMatch {
            mentions: true,
            replies: false,
            direct: false,
            everyone: false,
        };
        let cases = [
            (false, false, false, MentionAlertPlan::none()),
            (false, true, true, MentionAlertPlan::none()),
            (false, true, false, MentionAlertPlan::none()),
            (false, false, true, MentionAlertPlan::none()),
            (
                true,
                true,
                true,
                MentionAlertPlan {
                    popup: true,
                    sound: true,
                    suppress_ordinary: true,
                },
            ),
            (
                true,
                true,
                false,
                MentionAlertPlan {
                    popup: true,
                    sound: false,
                    suppress_ordinary: true,
                },
            ),
            (
                true,
                false,
                true,
                MentionAlertPlan {
                    popup: false,
                    sound: true,
                    suppress_ordinary: false,
                },
            ),
            (true, false, false, MentionAlertPlan::none()),
        ];
        for (mentions, popup, sound, expected) in cases {
            let prefs = MentionAccountPrefs {
                mentions,
                popup,
                sound,
                ..MentionAccountPrefs::default()
            };
            assert_eq!(
                mention_alert_plan(&prefs, matched),
                expected,
                "mentions={mentions} popup={popup} sound={sound}"
            );
        }
        let everyone_off = MentionAccountPrefs {
            mentions: false,
            replies: false,
            direct: false,
            everyone: false,
            sound: true,
            popup: true,
            sound_file: None,
        };
        assert_eq!(
            mention_alert_plan(
                &everyone_off,
                MentionMatch {
                    mentions: false,
                    replies: false,
                    direct: false,
                    everyone: true,
                }
            ),
            MentionAlertPlan::none()
        );
        let everyone_on = MentionAccountPrefs {
            everyone: true,
            ..everyone_off.clone()
        };
        assert!(
            mention_alert_plan(
                &everyone_on,
                MentionMatch {
                    mentions: false,
                    replies: false,
                    direct: false,
                    everyone: true,
                }
            )
            .popup
        );
        let either = MentionAccountPrefs {
            replies: true,
            ..MentionAccountPrefs::default()
        };
        assert!(
            mention_alert_plan(
                &either,
                MentionMatch {
                    mentions: false,
                    replies: true,
                    direct: true,
                    everyone: false,
                }
            )
            .popup
        );
    }

    #[test]
    fn a_stale_form_does_not_drop_a_sound_file_that_is_still_there() {
        let present = |name: &str| name == "mention-alert.default.mp3";
        assert_eq!(
            resolved_sound_file(None, Some("mention-alert.default.mp3"), "default", present)
                .as_deref(),
            Some("mention-alert.default.mp3")
        );
        assert_eq!(
            resolved_sound_file(
                Some("mention-alert.acct-1.wav"),
                Some("mention-alert.default.mp3"),
                "acct-1",
                |name| name == "mention-alert.acct-1.wav"
            )
            .as_deref(),
            Some("mention-alert.acct-1.wav")
        );
        assert_eq!(
            resolved_sound_file(
                Some("mention-alert.mp3"),
                Some("mention-alert.default.mp3"),
                "default",
                present
            )
            .as_deref(),
            Some("mention-alert.default.mp3")
        );
        assert!(
            resolved_sound_file(None, Some("mention-alert.default.mp3"), "default", |_| {
                false
            })
            .is_none()
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn flatpak_id_validation_blocks_path_and_desktop_entry_injection() {
        assert!(is_valid_flatpak_id("io.github.karem505.whatRust"));
        assert!(!is_valid_flatpak_id("../../autostart"));
        assert!(!is_valid_flatpak_id("io.github.karem505.whatRust\nExec=sh"));
        assert!(!is_valid_flatpak_id("io..whatRust"));
        assert!(!is_valid_flatpak_id("io.github.505whatRust"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn flatpak_autostart_entry_reenters_the_sandbox() {
        let entry = flatpak_autostart_entry("io.github.karem505.whatRust");
        assert!(entry.contains(
            "Exec=flatpak run --command=whatrust io.github.karem505.whatRust --minimized"
        ));
        assert!(entry.contains("Icon=io.github.karem505.whatRust"));
        assert!(entry.contains("X-Flatpak=io.github.karem505.whatRust"));
        assert!(!entry.contains("Exec=/app/bin/whatrust"));
    }

    #[test]
    fn defaults_are_sane() {
        let s = Settings::default();
        assert!(s.close_to_tray);
        assert!(s.notifications);
        assert!(!s.mention_alert);
        assert!(s.mention_accounts.is_none());
        assert!(s.mention_alert_sound && s.mention_alert_popup);
        assert!(s.mention_alert_sound_file.is_none());
        assert!(s.notification_sound);
        // The menu-bar mode is opt-in.
        assert!(!s.menubar_only);
        assert_eq!(s.hotkey, "CmdOrCtrl+Shift+W");
        assert!(!s.autostart);
        assert_eq!(s.zoom, 1.0);
        assert!(s.menu_bar_icon);
        assert_eq!(s.language, "en");
    }

    #[test]
    fn zoom_steps_are_in_range_and_ascending() {
        assert!(ZOOM_STEPS.windows(2).all(|w| w[0] < w[1]));
        assert_eq!(ZOOM_STEPS[0], ZOOM_MIN);
        assert_eq!(ZOOM_STEPS[ZOOM_STEPS.len() - 1], ZOOM_MAX);
        assert!(ZOOM_STEPS.contains(&1.0));
    }

    #[test]
    fn zoom_in_and_out_walk_the_levels() {
        assert_eq!(step_zoom(1.0, ZoomAction::In), 1.15);
        assert_eq!(step_zoom(1.0, ZoomAction::Out), 0.85);
        assert_eq!(step_zoom(1.15, ZoomAction::Out), 1.0);
        assert_eq!(step_zoom(0.75, ZoomAction::In), 0.85);
        assert_eq!(step_zoom(1.5, ZoomAction::Reset), 1.0);
    }

    #[test]
    fn zoom_stops_at_the_ends() {
        assert_eq!(step_zoom(ZOOM_MAX, ZoomAction::In), ZOOM_MAX);
        assert_eq!(step_zoom(ZOOM_MIN, ZoomAction::Out), ZOOM_MIN);
    }

    #[test]
    fn off_grid_zoom_lands_on_the_next_level() {
        assert_eq!(step_zoom(1.05, ZoomAction::In), 1.15);
        assert_eq!(step_zoom(1.05, ZoomAction::Out), 1.0);
        assert_eq!(step_zoom(f64::NAN, ZoomAction::In), 1.15);
        assert_eq!(step_zoom(9.0, ZoomAction::Out), 1.75);
    }

    #[test]
    fn zoom_action_parses_only_known_names() {
        assert_eq!(ZoomAction::parse("in"), Some(ZoomAction::In));
        assert_eq!(ZoomAction::parse("sideways"), None);
    }

    #[test]
    fn zoom_presets_survive_sanitizing() {
        for z in [0.75, 0.85, 1.0, 1.15] {
            assert_eq!(sanitize_zoom(z), z);
        }
    }

    #[test]
    fn out_of_range_zoom_is_clamped() {
        assert_eq!(sanitize_zoom(0.01), ZOOM_MIN);
        assert_eq!(sanitize_zoom(9.0), ZOOM_MAX);
        assert_eq!(sanitize_zoom(-1.0), ZOOM_MIN);
    }

    #[test]
    fn non_finite_zoom_falls_back_to_unscaled() {
        assert_eq!(sanitize_zoom(f64::NAN), 1.0);
        assert_eq!(sanitize_zoom(f64::INFINITY), 1.0);
    }

    #[test]
    fn zoom_from_json_is_sanitized() {
        let s: Settings = serde_json::from_str(r#"{"zoom": 12}"#).unwrap();
        assert_eq!(s.sanitized().zoom, ZOOM_MAX);
        // Absent in a settings.json written by an older build.
        let s: Settings = serde_json::from_str(r#"{"autostart": true}"#).unwrap();
        assert_eq!(s.sanitized().zoom, 1.0);
    }

    #[test]
    fn partial_json_fills_defaults() {
        let s: Settings = serde_json::from_str(r#"{"autostart": true}"#).unwrap();
        assert!(s.autostart);
        assert!(s.close_to_tray);
        assert_eq!(s.hotkey, "CmdOrCtrl+Shift+W");
        // Absent in a settings.json written before issue #44: keep the icon.
        assert!(s.menu_bar_icon);
        assert!(s.voice_transcribe);
        assert!(!s.video_transcribe);
        assert!(s.show_message_device);
        assert!(s.message_actions);
        let disabled: Settings = serde_json::from_str(r#"{"message_actions":false}"#).unwrap();
        assert!(!disabled.message_actions);
        assert!(!s.news_video_frames);
        assert_eq!(s.fluidvoice_port, FLUIDVOICE_PORT_DEFAULT);
        assert!(!s.translate_enabled);
        assert!(!s.translate_replace_original);
        assert_eq!(s.ai_provider, "openrouter");
        let on: Settings = serde_json::from_str(r#"{"video_transcribe": true}"#).unwrap();
        assert!(on.video_transcribe);
        let portuguese: Settings = serde_json::from_str(r#"{"language":"pt-BR"}"#).unwrap();
        assert_eq!(portuguese.sanitized().language, "pt-BR");
    }

    #[test]
    fn cloud_transcription_is_off_until_chosen() {
        let old: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(old.transcribe_backend, "local");
        let s: Settings = serde_json::from_str(
            r#"{"transcribe_backend":"openrouter","transcribe_model_openrouter":" cohere/transcribe-2 "}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.transcribe_backend, "openrouter");
        assert_eq!(s.transcribe_model(), "cohere/transcribe-2");
        let s: Settings = serde_json::from_str(r#"{"transcribe_backend":"nope"}"#).unwrap();
        assert_eq!(s.sanitized().transcribe_backend, "local");
    }

    #[test]
    fn the_start_of_cloud_transcription_is_recorded_once() {
        let mut local = Settings::default();
        stamp_cloud_start(&mut local, &Settings::default());
        assert_eq!(local.transcribe_cloud_since_ms, 0);
        let mut cloud = Settings {
            transcribe_backend: "openrouter".into(),
            ..Settings::default()
        };
        stamp_cloud_start(&mut cloud, &local);
        assert!(cloud.transcribe_cloud_since_ms > 1_600_000_000_000);
        cloud.transcribe_cloud_since_ms = 5;
        // The form cannot move it, and another provider keeps it.
        let mut other = Settings {
            transcribe_backend: "gemini".into(),
            transcribe_cloud_since_ms: 1,
            ..Settings::default()
        };
        stamp_cloud_start(&mut other, &cloud);
        assert_eq!(other.transcribe_cloud_since_ms, 5);
        // Voice notes that came while transcription was off are older ones too.
        let mut off = Settings {
            voice_transcribe: false,
            ..other.clone()
        };
        stamp_cloud_start(&mut off, &other);
        assert_eq!(off.transcribe_cloud_since_ms, 0);
        stamp_cloud_start(&mut other, &off);
        assert!(other.transcribe_cloud_since_ms > 5);
    }

    #[test]
    fn a_saved_default_that_was_retired_is_replaced() {
        let s: Settings = serde_json::from_str(
            r#"{"ai_provider":"openrouter","ai_model_openrouter":"google/gemini-2.5-flash","summary_model_openrouter":"google/gemini-2.5-flash","standin_model_openrouter":"openai/gpt-6-luna","ai_model_gemini":"gemini-2.5-flash","standin_model_gemini":"gemini-2.5-flash"}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.ai_model(), DEFAULT_MODEL_OPENROUTER);
        assert_eq!(s.summary_model(), DEFAULT_MODEL_OPENROUTER);
        assert_eq!(s.standin_model(), "openai/gpt-6-luna");
        assert_eq!(s.ai_model_gemini, super::DEFAULT_MODEL_GEMINI);
        assert_eq!(
            s.standin_model_gemini.as_deref(),
            Some(super::DEFAULT_MODEL_GEMINI)
        );
    }

    #[test]
    fn voice_settings_are_repaired() {
        let s: Settings = serde_json::from_str(
            r#"{"fluidvoice_port":0,"ai_provider":"nope","ai_model_gemini":"  gemini-3.8-flash  ","translate_target_lang":"português"}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.fluidvoice_port, FLUIDVOICE_PORT_DEFAULT);
        assert_eq!(s.ai_provider, "openrouter");
        assert_eq!(s.ai_model_gemini, "gemini-3.8-flash");
        assert_eq!(s.translate_target_lang, "português");
        assert_eq!(s.ai_model(), DEFAULT_MODEL_OPENROUTER);
        assert_eq!(s.summary_model_gemini.as_deref(), Some("gemini-3.8-flash"));
        assert_eq!(s.summary_model(), DEFAULT_MODEL_OPENROUTER);
    }

    #[test]
    fn summary_model_can_differ_from_the_translation_model() {
        let s: Settings = serde_json::from_str(
            r#"{"ai_provider":"anthropic","ai_model_anthropic":"claude-haiku-5-5","summary_model_anthropic":"claude-sonnet-5-5"}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.ai_model(), "claude-haiku-5-5");
        assert_eq!(s.summary_model(), "claude-sonnet-5-5");
    }

    #[test]
    fn text_cli_models_are_independent_of_standin_api_settings() {
        let s = Settings {
            ai_provider: "anthropic".into(),
            ai_cli_backend: "codex_cli".into(),
            ai_model_codex_cli: " gpt-5.5 ".into(),
            summary_model_codex_cli: "".into(),
            summary_model_anthropic: Some("claude-sonnet-5-5".into()),
            ..Settings::default()
        }
        .sanitized();
        assert_eq!(s.ai_provider, "anthropic");
        assert_eq!(s.standin_model(), "claude-sonnet-5-5");
        if super::cli_backends_allowed() {
            assert_eq!(s.text_provider(), "codex_cli");
            assert_eq!(s.translation_model(), "gpt-5.5");
            assert_eq!(s.text_summary_model(), "");
        } else {
            assert_eq!(s.text_provider(), "anthropic");
        }
    }

    #[test]
    fn empty_standin_model_follows_the_summary_model() {
        let s: Settings = serde_json::from_str(
            r#"{"ai_provider":"gemini","ai_model_gemini":"gemini-3.8-flash","summary_model_gemini":"gemini-3.8-pro","standin_model_gemini":""}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.standin_model_gemini.as_deref(), Some(""));
        assert_eq!(s.standin_model(), "gemini-3.8-pro");
    }

    #[test]
    fn a_legacy_program_model_stays_with_that_program() {
        let s: Settings = serde_json::from_str(
            r#"{"standin_backend":"grok_cli","standin_cli_model":"grok-4.7"}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.standin_model_grok, "grok-4.7");
        assert_eq!(s.standin_model_claude, "");
        assert_eq!(s.standin_model_codex, "");
        assert_eq!(s.standin_cli_model, "");
    }

    #[test]
    fn standin_model_can_differ_from_the_summary_model() {
        let s: Settings = serde_json::from_str(
            r#"{"ai_provider":"anthropic","summary_model_anthropic":"claude-haiku-5-5","standin_model_anthropic":"claude-sonnet-5-5"}"#,
        )
        .unwrap();
        let s = s.sanitized();
        assert_eq!(s.standin_model(), "claude-sonnet-5-5");
    }

    #[test]
    fn missing_summary_model_follows_the_translation_model() {
        let s: Settings = serde_json::from_str(
            r#"{"ai_provider":"gemini","ai_model_gemini":"gemini-3.8-flash"}"#,
        )
        .unwrap();
        assert!(s.summary_model_gemini.is_none());
        let s = s.sanitized();
        assert_eq!(s.summary_model(), "gemini-3.8-flash");
    }

    #[test]
    fn empty_json_is_all_defaults() {
        let s: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!(s, Settings::default());
    }

    #[test]
    fn an_agent_backend_survives_and_a_public_hermes_address_does_not() {
        let s = Settings {
            standin_backend: "hermes".into(),
            standin_hermes_url: "http://192.168.1.20:8642".into(),
            standin_agent_timeout_secs: 0,
            standin_agent_runs_per_hour: 0,
            ..Default::default()
        };
        let s = s.sanitized();
        assert_eq!(s.standin_backend, "hermes");
        assert_eq!(s.standin_hermes_url, "http://192.168.1.20:8642");
        assert_eq!(s.standin_agent_timeout_secs, 150);
        assert_eq!(s.standin_agent_runs_per_hour, 20);
        let public = Settings {
            standin_backend: "grok_bot".into(),
            standin_hermes_url: "https://example.com".into(),
            ..Default::default()
        };
        let public = public.sanitized();
        assert_eq!(public.standin_backend, "grok_bot");
        assert!(public.standin_hermes_url.is_empty());
    }

    #[test]
    fn roundtrip() {
        let s = Settings {
            autostart: true,
            hotkey: "Ctrl+Alt+W".into(),
            ..Default::default()
        };
        let json = serde_json::to_string(&s).unwrap();
        let back: Settings = serde_json::from_str(&json).unwrap();
        assert_eq!(s, back);
    }
    #[test]
    fn explicit_foreground_launch_overrides_background_preference() {
        let args = |items: &[&str]| items.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(super::start_hidden(true, &args(&[])), !cfg!(windows));
        assert_eq!(
            super::start_hidden(false, &args(&["--minimized"])),
            !cfg!(windows)
        );
        assert!(!super::start_hidden(true, &args(&["--show"])));
        assert!(!super::start_hidden(
            true,
            &args(&["--show", "--minimized"])
        ));
        assert!(!super::start_hidden(false, &args(&[])));
    }

    #[cfg(windows)]
    #[test]
    fn start_minimized_only_affects_system_autostart() {
        assert!(!super::start_hidden(true, &[]));
        assert!(super::start_hidden(true, &["--autostart".into()]));
        assert!(!super::start_hidden(false, &["--autostart".into()]));
        assert!(!super::start_hidden(false, &["--minimized".into()]));
        assert!(!super::start_hidden(
            true,
            &["--autostart".into(), "--show".into()]
        ));
    }
}

#[cfg(all(test, desktop))]
mod blur_shortcut_tests {
    use super::{is_blur_shortcut, same_shortcut, Settings};
    use tauri_plugin_global_shortcut::Shortcut;

    #[test]
    fn blur_shortcut_is_off_by_default() {
        let s = Settings::default();
        assert!(!s.blur_hotkey_enabled);
        let b: Shortcut = s.blur_hotkey.parse().unwrap();
        assert!(!is_blur_shortcut(&s, &b));
    }

    #[test]
    fn enabled_blur_shortcut_matches_only_itself() {
        let s = Settings {
            blur_hotkey_enabled: true,
            ..Settings::default()
        };
        let blur: Shortcut = "CmdOrCtrl+Shift+B".parse().unwrap();
        let toggle: Shortcut = s.hotkey.parse().unwrap();
        assert!(is_blur_shortcut(&s, &blur));
        assert!(!is_blur_shortcut(&s, &toggle));
    }

    #[test]
    fn show_hide_shortcut_wins_a_tie() {
        let s = Settings {
            blur_hotkey_enabled: true,
            blur_hotkey: "Shift+CmdOrCtrl+W".into(),
            ..Settings::default()
        };
        assert!(same_shortcut(&s.blur_hotkey, &s.hotkey));
        let pressed: Shortcut = s.hotkey.parse().unwrap();
        assert!(!is_blur_shortcut(&s, &pressed));
    }

    #[test]
    fn unparseable_shortcuts_never_match() {
        assert!(!same_shortcut("not a key", "not a key"));
    }

    #[test]
    fn quiet_hours_parse_and_window() {
        assert_eq!(crate::settings::parse_hhmm("22:00"), Some(1320));
        assert_eq!(crate::settings::parse_hhmm("7:05"), Some(425));
        assert_eq!(crate::settings::parse_hhmm("24:00"), None);
        assert_eq!(crate::settings::parse_hhmm("ab"), None);
        // Crosses midnight.
        assert!(crate::settings::in_quiet_window(1320, 480, 1380));
        assert!(crate::settings::in_quiet_window(1320, 480, 60));
        assert!(!crate::settings::in_quiet_window(1320, 480, 600));
        // Same day.
        assert!(crate::settings::in_quiet_window(780, 840, 800));
        assert!(!crate::settings::in_quiet_window(780, 840, 840));
        // Empty window.
        assert!(!crate::settings::in_quiet_window(600, 600, 600));
    }

    #[test]
    fn bad_quiet_times_fall_back() {
        let s = Settings {
            quiet_start: "99:99".into(),
            quiet_end: "".into(),
            ..Settings::default()
        }
        .sanitized();
        assert_eq!(
            (s.quiet_start.as_str(), s.quiet_end.as_str()),
            ("22:00", "08:00")
        );
    }
}
