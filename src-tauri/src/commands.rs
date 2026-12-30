#[cfg(not(windows))]
use crate::accounts::ActiveAccount;
use crate::accounts::{self, UnreadMap};
use crate::applock::{self, AppLockConfig};
use crate::i18n::{tr, trf};
use crate::lock;
use crate::settings::Settings;
use serde::Serialize;
use tauri::Manager;

/// Account-management commands must NOT be reachable from a remote WhatsApp page.
/// Account windows carry the `wa-<id>` label; the trusted local `settings` window
/// does not. Tauri injects the calling `window`; the remote page cannot forge its
/// label. WhatsApp pages keep `notify`/`set_unread` (they need them) but are denied
/// every account-management command.
fn is_remote(window: &tauri::Webview) -> bool {
    is_remote_label(window.label()) || !crate::integration::trusted_local(window)
}

/// Pure predicate behind `is_remote`, broken out so it can be unit-tested without a
/// live `tauri::Webview`.
fn is_remote_label(label: &str) -> bool {
    label.starts_with("wa-")
}

/// `icon` is the sender's picture as a small base64 PNG (bridge.js), when
/// WhatsApp gave one and it could be loaded.
#[tauri::command(async)]
pub fn notify(
    window: tauri::Webview,
    app: tauri::AppHandle,
    title: String,
    body: String,
    icon: Option<String>,
    epoch: Option<u64>,
) {
    if crate::integration::remote(&window).is_err() {
        return;
    }
    // issue #3 diagnostics: confirm the command is actually reached from the
    // injected bridge. No message content is logged (PII).
    crate::dlog::log("commands::notify invoked");
    crate::notify::from_page(&app, window.label(), &title, &body, icon.as_deref(), epoch);
}

/// Synchronize the account page privacy setting with native notification delivery.
#[tauri::command]
pub fn set_notification_privacy(window: tauri::Webview, app: tauri::AppHandle, masked: bool) {
    if crate::integration::remote(&window).is_ok() {
        app.state::<crate::notify::Recent>()
            .set_privacy(window.label(), masked);
        if masked {
            crate::mention::drop_account(&app, window.label());
        }
    }
}

/// The sender's picture for a notification WebView2 raised itself (Windows
/// native path). bridge.js converts WhatsApp's `blob:`/`https:` icon to a small
/// PNG, which Rust cannot fetch, and sends it here; it is paired with the held
/// `NotificationReceived` toast by (webview, title, body). `icon: None` means
/// the page could not get one. Same origin rule as `notify`.
#[tauri::command(async)]
pub fn notification_icon(
    window: tauri::Webview,
    app: tauri::AppHandle,
    title: String,
    body: String,
    icon: Option<String>,
) {
    if crate::integration::remote(&window).is_err() {
        return;
    }
    let icon = icon.filter(|i| i.len() <= crate::native_icon::MAX_ICON_B64);
    #[cfg(windows)]
    crate::notify::native_icon_arrived(&app, window.label(), &title, &body, icon);
    #[cfg(not(windows))]
    let _ = (app, title, body, icon);
}

/// Diagnostic breadcrumb from the injected page script (bridge.js) into the same
/// file log as the Rust side, so a drag-drop failure can be traced end-to-end on a
/// build with no console. Allowed from the WhatsApp page; it only appends a short,
/// length-capped string we author in bridge.js — no page-controlled PII.
#[tauri::command]
pub fn dlog(webview: tauri::Webview, msg: String) {
    let msg: String = msg.chars().take(300).collect();
    crate::dlog::log(&format!("js: [{}] {msg}", webview.label()));
}

/// "Open" on the download toast (issue #21). The page names a download only by
/// the id we gave it; a program or installer is shown in its folder instead of
/// run (see downloads.rs).
#[tauri::command]
pub fn open_download(app: tauri::AppHandle, id: u64) -> Result<(), String> {
    lock::require_unlocked(&app)?;
    let path = app
        .state::<crate::downloads::Downloads>()
        .path(id)
        .ok_or_else(|| tr("Download não encontrado").into_owned())?;
    if crate::downloads::is_risky(&path) {
        crate::dlog::log("download: open refused for a program, revealing instead");
        crate::opener::reveal_file(&app, path);
    } else {
        crate::opener::open_file(&app, path);
    }
    Ok(())
}

/// "Show in folder" on the download toast.
#[tauri::command]
pub fn reveal_download(app: tauri::AppHandle, id: u64) -> Result<(), String> {
    lock::require_unlocked(&app)?;
    let path = app
        .state::<crate::downloads::Downloads>()
        .path(id)
        .ok_or_else(|| tr("Download não encontrado").into_owned())?;
    crate::opener::reveal_file(&app, path);
    Ok(())
}

#[tauri::command(async)]
pub fn set_unread(
    window: tauri::Webview,
    app: tauri::AppHandle,
    title: String,
    settled: Option<bool>,
) {
    if crate::integration::remote(&window).is_err() {
        return;
    }
    let count = crate::unread::parse_unread(&title);
    // A menu-bar panel carries its account's own `wa-<id>` label, so the
    // count is attributed to that account.
    let Some(id) = accounts::id_from_label(window.label()) else {
        return;
    };

    // Update the per-account count and compute the aggregate, then drop all
    // UnreadMap guards BEFORE calling tray::rebuild_menu (which re-locks the map)
    // to avoid a deadlock.
    let (previous, total) = {
        let state = app.state::<UnreadMap>();
        let mut map = crate::lock::guard(&state);
        let previous = map.insert(id.to_string(), count);
        (previous, accounts::aggregate_unread(&map))
    };

    // A locked app keeps the WhatsApp pages running. Keep the map current, but
    // do not paint account names or counts on the tray or dock, which are
    // visible without unlocking. The tray is rebuilt on unlock.
    if !crate::lock::is_unlocked(&app) {
        return;
    }
    crate::tray::update_badge(&app, total);
    crate::tray::rebuild_menu(&app);
    if previous != Some(count) {
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || crate::sessions::refresh_titles(&ui));
    }
    crate::integration::broadcast(&app);

    // A new unread chat while the window is in the background: make sure the
    // user hears about it even when WhatsApp raises its own notification where
    // whatRust can't see it (issue #3). Covered by a real notification, this
    // stays silent; see notify::unread_increased.
    let focused = account_in_front(&app, &window);
    if !cfg!(windows)
        && crate::notify::fallback_due(previous, count, focused, settled.unwrap_or(false))
    {
        crate::notify::unread_increased(&app, window.label(), count);
    }
}

/// Whether the account shown in `window` is the one the user is looking at:
/// its window is visible and focused, and in single-window mode it is also the
/// selected account. A dismissed menu-bar panel is a hidden window, so
/// `is_visible()` already rules it out.
pub(crate) fn account_in_front(app: &tauri::AppHandle, window: &tauri::Webview) -> bool {
    if crate::sessions::enabled() {
        crate::sessions::account_focused(app, window.label())
    } else {
        window.window().is_focused().unwrap_or(false)
            && window.window().is_visible().unwrap_or(false)
    }
}

#[derive(Debug, serde::Serialize)]
pub struct SettingsView {
    /// Flattened, so the UI reads the settings fields directly off the response.
    #[serde(flatten)]
    pub settings: Settings,
    /// The OS this build targets ("macos" | "linux" | "windows").
    /// The settings UI shows the platform-only rows only on macOS.
    pub platform: &'static str,
    pub geniex_transcription: bool,
    pub cohere_transcription: bool,
    /// Whether menu-bar-only mode works on this machine (macOS 14+; see
    /// `menubar::supported`). The UI disables the switch elsewhere rather
    /// than letting the user opt into a mode that would drop the session.
    pub menubar_supported: bool,
    /// The tiling window manager this Linux session runs (Hyprland, Sway,
    /// ...), shown next to the title-bar setting; `None` elsewhere.
    pub tiling_wm: Option<String>,
    /// Linux: this run renders in software (Settings → Rendering, or an old GPU).
    pub software_rendering: bool,
    /// Linux: the GPU is too old for WebKit's GPU compositor, so `auto` already
    /// renders in software.
    pub legacy_gpu: bool,
    /// The proxy URL the running webviews were created with (`""` = none). When
    /// it differs from the saved settings, a restart is pending.
    pub proxy_in_use: String,
    /// Whether the webview engine can proxy (false on macOS < 14).
    pub proxy_supported: bool,
    /// Whether this run actually hosts all accounts in one window (the saved
    /// `single_window` only applies after a restart).
    pub single_window_active: bool,
    /// Whether the single-window option is offered (not on Windows, where it is
    /// always on; not on macOS < 14, which stays single-account).
    pub single_window_supported: bool,
    /// Which providers have a key stored. The key itself is never returned.
    pub ai_key_openrouter: bool,
    pub ai_key_gemini: bool,
    pub ai_key_anthropic: bool,
    /// The OpenAI key saved for Needs Attention, which transcription can use.
    pub ai_key_openai: bool,
    /// Masked prefixes for the bundled Settings page.
    pub ai_key_previews: std::collections::BTreeMap<&'static str, String>,
    /// False inside Flatpak, where the host CLIs are not visible.
    pub standin_cli_available: bool,
}

#[tauri::command]
pub fn get_settings(window: tauri::Webview, app: tauri::AppHandle) -> Result<SettingsView, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    Ok(SettingsView {
        ai_key_openrouter: crate::keys::has_key(&app, "openrouter"),
        ai_key_gemini: crate::keys::has_key(&app, "gemini"),
        ai_key_anthropic: crate::keys::has_key(&app, "anthropic"),
        ai_key_openai: crate::keys::has_key(&app, "attention_openai"),
        ai_key_previews: if window.label() == "settings" {
            ["openrouter", "gemini", "anthropic"]
                .into_iter()
                .filter_map(|provider| {
                    crate::keys::preview_for(&app, provider).map(|preview| (provider, preview))
                })
                .collect()
        } else {
            Default::default()
        },
        settings: crate::settings::load_checked(&app)?,
        platform: std::env::consts::OS,
        geniex_transcription: cfg!(all(windows, target_arch = "aarch64")),
        #[cfg(windows)]
        cohere_transcription: cfg!(target_arch = "x86_64") || crate::cohere_asr::configured(&app),
        #[cfg(not(windows))]
        cohere_transcription: false,
        menubar_supported: crate::menubar::supported(),
        tiling_wm: crate::decorations::tiling_wm(),
        #[cfg(target_os = "linux")]
        software_rendering: crate::gpu::software_rendering_active(),
        #[cfg(not(target_os = "linux"))]
        software_rendering: false,
        #[cfg(target_os = "linux")]
        legacy_gpu: crate::gpu::legacy_gpu_detected(),
        #[cfg(not(target_os = "linux"))]
        legacy_gpu: false,
        proxy_in_use: crate::proxy::in_use(),
        proxy_supported: crate::proxy::engine_supported(),
        single_window_active: crate::sessions::enabled(),
        single_window_supported: !cfg!(windows)
            && crate::window::ensure_isolation_supported().is_ok(),
        standin_cli_available: crate::settings::cli_backends_allowed(),
    })
}

#[tauri::command]
pub fn set_settings(
    window: tauri::Webview,
    app: tauri::AppHandle,
    settings: Settings,
) -> Result<Option<String>, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let requested_hermes = settings.standin_hermes_url.clone();
    let mut settings = settings.sanitized();
    let stored = crate::settings::load_checked(&app)?;
    if settings.mention_accounts.is_none() {
        settings.mention_accounts = stored.mention_accounts.clone();
    }
    crate::settings::reconcile_mention_files(&app, &mut settings, &stored);
    // A newly chosen download folder must work now. An unchanged one is not
    // re-checked: if it has since gone away, downloads fall back to Downloads
    // (see downloads::configured_dir) and other settings must still save.
    if settings.download_dir != stored.download_dir {
        if let Some(dir) = &settings.download_dir {
            crate::downloads::validate_dir(std::path::Path::new(dir))?;
        }
    }
    if settings.notification_sound_file != stored.notification_sound_file {
        if let Some(file) = &settings.notification_sound_file {
            if !crate::sound::usable(std::path::Path::new(file)) {
                return Err(tr("Esse arquivo de som não pode ser usado.").into());
            }
        }
    }
    // The icon is only switched through choose_app_icon / reset_app_icon.
    settings.custom_icon = stored.custom_icon;
    // Recorded from the chat after the notice, cleared by clear_chat_summary_consent.
    crate::settings::preserve_chat_summary_consent(&mut settings, &stored);
    crate::proxy::validate(&mut settings)?;
    crate::settings::save_form(&app, &mut settings).map_err(|e| e.to_string())?;
    let mut warning = crate::settings::apply(&app, &settings);
    if !requested_hermes.trim().is_empty() && settings.standin_hermes_url.is_empty() {
        let msg = tr("That address is not on this network.").into_owned();
        warning = Some(match warning {
            Some(other) => format!("{msg} {other}"),
            None => msg,
        });
    }
    crate::voice::push_prefs(&app, &settings);
    crate::autoreply::push_prefs(&app, &settings);
    crate::mention::push_prefs(&app, &settings);
    crate::window::push_device_icons(&app, settings.show_message_device);
    crate::window::push_message_actions(&app, settings.message_actions);
    crate::window::push_news_video_frames(&app, settings.news_video_frames);
    Ok(warning)
}

/// A whatRust settings backup: preferences and the account list (names and
/// order). Never logins, chats or the app-lock password.
#[derive(Serialize, serde::Deserialize)]
struct Backup {
    app: String,
    format: u32,
    settings: serde_json::Value,
    accounts: Vec<BackupAccount>,
    startup_account: Option<String>,
}
#[derive(Serialize, serde::Deserialize)]
struct BackupAccount {
    id: String,
    name: String,
    order: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    notifications: Option<bool>,
}
impl From<&accounts::Account> for BackupAccount {
    fn from(account: &accounts::Account) -> Self {
        Self {
            id: account.id.clone(),
            name: account.name.clone(),
            order: account.order,
            notifications: Some(account.notifications),
        }
    }
}
const BACKUP_APP: &str = "whatRust";
const BACKUP_MAX_BYTES: u64 = 1 << 20;
const ACCOUNT_NAME_MAX: usize = 64;

fn restore_account_choice(
    result: tauri_plugin_dialog::MessageDialogResult,
    create_label: &str,
    merge_label: &str,
) -> Option<bool> {
    use tauri_plugin_dialog::MessageDialogResult;
    match result {
        MessageDialogResult::Custom(value) if value == create_label => Some(false),
        MessageDialogResult::Custom(value) if value == merge_label => Some(true),
        // The first action creates accounts; the second updates matching IDs.
        MessageDialogResult::Yes => Some(false),
        MessageDialogResult::No => Some(true),
        _ => None,
    }
}

fn read_backup_bytes(reader: impl std::io::Read) -> std::io::Result<Option<Vec<u8>>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    reader.take(BACKUP_MAX_BYTES + 1).read_to_end(&mut bytes)?;
    Ok((bytes.len() as u64 <= BACKUP_MAX_BYTES).then_some(bytes))
}

fn backup_settings(settings: &Settings) -> Result<serde_json::Value, String> {
    let mut value = serde_json::to_value(settings).map_err(|error| error.to_string())?;
    if let Some(object) = value.as_object_mut() {
        object.remove("chat_summary_consent");
        object.remove("chat_summary_consent_provider");
    }
    Ok(value)
}

/// Save settings + account list to a JSON file the user picks. `false` = cancelled.
#[tauri::command]
pub async fn export_backup(window: tauri::Webview, app: tauri::AppHandle) -> Result<bool, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let generation = lock::unlocked_generation(&app)?;
    use tauri_plugin_dialog::DialogExt;
    let Some(path) = app
        .dialog()
        .file()
        .set_title(tr("Salvar backup do whatRust"))
        .add_filter("JSON", &["json"])
        .set_file_name("whatrust-backup.json")
        .set_parent(&window.window())
        .blocking_save_file()
    else {
        return Ok(false);
    };
    lock::require_generation(&app, generation)?;
    // Take the account list and per-account settings together after the picker
    // closes, so account changes made while it was open are reflected.
    let backup = {
        let _guard = accounts::lock_mutations();
        lock::require_generation(&app, generation)?;
        let accounts = accounts::load_checked(&app)?;
        Backup {
            app: BACKUP_APP.into(),
            format: 1,
            settings: backup_settings(&crate::settings::load_checked(&app)?)?,
            accounts: accounts.accounts.iter().map(BackupAccount::from).collect(),
            startup_account: accounts.startup_account.clone(),
        }
    };
    let path = path.into_path().map_err(|e| e.to_string())?;
    let json = serde_json::to_vec_pretty(&backup).map_err(|e| e.to_string())?;
    lock::require_generation(&app, generation)?;
    std::fs::write(path, json).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Apply a backup to `stored` settings and `f`: returns the settings to save and
/// how many accounts were added. Matching IDs are merged only when the user
/// chose that explicitly; newly added profiles need a QR login.
fn merge_backup(
    backup: Backup,
    stored: &Settings,
    f: &mut accounts::AccountsFile,
    merge_matching_ids: bool,
) -> Result<(Settings, usize), String> {
    if backup.app != BACKUP_APP || backup.format != 1 {
        return Err(tr("Este arquivo não é um backup do whatRust.").into());
    }
    let mut raw = backup.settings;
    let object = raw
        .as_object_mut()
        .ok_or_else(|| tr("Este arquivo não é um backup do whatRust.").into_owned())?;
    let has_mention_accounts = object.contains_key("mention_accounts");
    let local = serde_json::to_value(stored).map_err(|e| e.to_string())?;
    // Old and upstream backups have no fork-specific fields: retain local values.
    const FORK_FIELDS: &[&str] = &[
        "pause_external_media",
        "mention_alert",
        "mention_alert_sound",
        "mention_alert_popup",
        "mention_alert_sound_file",
        "mention_accounts",
        "show_message_device",
        "message_actions",
        "news_video_frames",
        "auto_star_todos",
        "voice_transcribe",
        "video_transcribe",
        "transcribe_model_openrouter",
        "transcribe_model_openai",
        "transcribe_model_gemini",
        "transcribe_model_antigravity",
        "fluidvoice_port",
        "translate_enabled",
        "translate_replace_original",
        "translate_target_lang",
        "ai_provider",
        "ai_cli_backend",
        "ai_model_openrouter",
        "ai_model_gemini",
        "ai_model_anthropic",
        "ai_model_claude_cli",
        "ai_model_codex_cli",
        "ai_model_antigravity_cli",
        "summary_model_openrouter",
        "summary_model_gemini",
        "summary_model_anthropic",
        "summary_model_claude_cli",
        "summary_model_codex_cli",
        "summary_model_antigravity_cli",
        "standin_enabled",
        "standin_canned_default",
        "standin_backend",
        "standin_model_openrouter",
        "standin_model_gemini",
        "standin_model_anthropic",
        "standin_cli_model",
        "standin_model_claude",
        "standin_model_grok",
        "standin_model_codex",
        "standin_model_antigravity",
        "standin_claude_bin",
        "standin_grok_bin",
        "standin_codex_bin",
        "standin_antigravity_bin",
        "standin_delay_secs",
        "standin_hourly_limit",
        "standin_hermes_url",
        "standin_agent_timeout_secs",
        "standin_agent_runs_per_hour",
        "chat_summary_consent",
        "chat_summary_consent_provider",
    ];
    for key in FORK_FIELDS {
        if !object.contains_key(*key) {
            if let Some(value) = local.get(*key) {
                object.insert((*key).into(), value.clone());
            }
        }
    }
    let mut settings: Settings = serde_json::from_value(raw)
        .map_err(|_| tr("Este arquivo não é um backup do whatRust.").into_owned())?;
    settings = settings.sanitized();
    // Approval to send chat contents is granted and revoked locally, never by
    // restoring a file from this or another installation.
    crate::settings::preserve_chat_summary_consent(&mut settings, stored);
    // The same goes for sending audio to a provider.
    settings
        .transcribe_backend
        .clone_from(&stored.transcribe_backend);
    // Sound files are local assets; never use a filename from another machine.
    settings.mention_alert_sound_file = stored.mention_alert_sound_file.clone();
    // Machine-specific: keep this computer's icon and download folder.
    settings.custom_icon = stored.custom_icon;
    settings.download_dir = stored.download_dir.clone();
    settings.notification_sound_file = stored.notification_sound_file.clone();
    let mut list = backup.accounts;
    list.sort_by_key(|a| a.order);
    let mut order: Vec<String> = Vec::new();
    let mut added = 0;
    let mut id_map = std::collections::HashMap::new();
    let existing_ids: std::collections::HashSet<String> =
        f.accounts.iter().map(|a| a.id.clone()).collect();
    for a in list {
        let name: String = a.name.trim().chars().take(ACCOUNT_NAME_MAX).collect();
        if name.is_empty() {
            continue;
        }
        let source_id = a.id.clone();
        if id_map.contains_key(&source_id) {
            continue;
        }
        let id = if merge_matching_ids && existing_ids.contains(&a.id) {
            accounts::rename(f, &a.id, &name)?;
            a.id
        } else {
            added += 1;
            accounts::add(f, &name).id
        };
        if let Some(notifications) = a.notifications {
            accounts::set_notifications(f, &id, notifications)?;
        }
        id_map.insert(source_id, id.clone());
        if !order.contains(&id) {
            order.push(id);
        }
    }
    if has_mention_accounts {
        if let Some(prefs) = settings.mention_accounts.take() {
            let mut remapped = stored.mention_accounts.clone().unwrap_or_default();
            // An omitted entry means the default preferences for a restored account.
            // Keep preferences for accounts that exist only on this computer.
            for id in id_map.values() {
                let local_sound = remapped.get(id).and_then(|p| p.sound_file.clone());
                remapped.insert(
                    id.clone(),
                    crate::settings::MentionAccountPrefs {
                        sound_file: local_sound,
                        ..Default::default()
                    },
                );
            }
            for (source, mut pref) in prefs {
                if let Some(id) = id_map.get(&source) {
                    pref.sound_file = stored
                        .mention_accounts
                        .as_ref()
                        .and_then(|m| m.get(id))
                        .and_then(|p| p.sound_file.clone());
                    remapped.insert(id.clone(), pref);
                }
            }
            settings.mention_accounts = Some(remapped);
        } else {
            settings.mention_accounts = stored.mention_accounts.clone();
        }
    }
    // Accounts only on this computer keep their place after the restored ones.
    for a in &f.accounts {
        if !order.contains(&a.id) {
            order.push(a.id.clone());
        }
    }
    accounts::reorder(f, &order)?;
    if let Some(id) = backup
        .startup_account
        .and_then(|id| id_map.get(&id).cloned())
        .filter(|id| f.accounts.iter().any(|a| &a.id == id))
    {
        accounts::set_startup_account(f, &id)?;
    }
    Ok((settings, added))
}

// Roll back the account list if the subsequent settings save fails. Preserve the
// consumed sequence numbers so a future account cannot reuse a restored ID.
fn save_restored_state(
    previous: &accounts::AccountsFile,
    restored: &accounts::AccountsFile,
    mut save_accounts: impl FnMut(&accounts::AccountsFile) -> Result<(), String>,
    save_settings: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    save_accounts(restored)?;
    if let Err(error) = save_settings() {
        let mut rollback = previous.clone();
        rollback.next_seq = rollback.next_seq.max(restored.next_seq);
        // The first rollback leaves the failed restore in accounts.json.bak.
        // Save the rolled-back state again so recovery cannot resurrect it.
        return match save_accounts(&rollback).and_then(|()| save_accounts(&rollback)) {
            Ok(()) => Err(error),
            Err(rollback_error) => Err(format!(
                "{error}; account rollback failed: {rollback_error}"
            )),
        };
    }
    Ok(())
}

/// Restore a backup file the user picks. Returns `None` if cancelled, else the
/// number of accounts added (they open after a restart).
#[tauri::command]
pub async fn import_backup(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<Option<usize>, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let generation = lock::unlocked_generation(&app)?;
    use tauri_plugin_dialog::DialogExt;
    let Some(path) = app
        .dialog()
        .file()
        .set_title(tr("Restaurar backup do whatRust"))
        .add_filter("JSON", &["json"])
        .set_parent(&window.window())
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    lock::require_generation(&app, generation)?;
    let path = path.into_path().map_err(|e| e.to_string())?;
    let not_backup = || tr("Este arquivo não é um backup do whatRust.").into_owned();
    let file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
    let bytes = read_backup_bytes(file)
        .map_err(|e| e.to_string())?
        .ok_or_else(not_backup)?;
    let backup: Backup = serde_json::from_slice(&bytes).map_err(|_| not_backup())?;
    if backup.app != BACKUP_APP || backup.format != 1 || !backup.settings.is_object() {
        return Err(not_backup());
    }
    let local = accounts::load_checked(&app)?;
    let collisions: Vec<_> = backup
        .accounts
        .iter()
        .filter_map(|source| {
            if source.name.trim().is_empty() {
                return None;
            }
            local
                .accounts
                .iter()
                .find(|account| account.id == source.id)
                .map(|account| (source, account))
        })
        .collect();
    let merge_matching_ids = if !collisions.is_empty() {
        use tauri_plugin_dialog::MessageDialogButtons;
        let display_name = |name: &str| {
            name.trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(ACCOUNT_NAME_MAX)
                .collect::<String>()
        };
        let pairs = collisions
            .iter()
            .take(10)
            .map(|(source, local)| {
                format!(
                    "{} → {}",
                    display_name(&source.name),
                    display_name(&local.name)
                )
            })
            .collect::<Vec<_>>()
            .join("\n");
        let omitted = collisions.len().saturating_sub(10);
        let suffix = if omitted > 0 {
            format!("\n… (+{omitted})")
        } else {
            String::new()
        };
        let message = format!("{}\n\n{}\n{pairs}{suffix}",
            tr("Os identificadores de algumas contas do backup já existem neste computador, mas podem pertencer a contas diferentes. Crie contas separadas para entrar novamente ou atualize as contas com identificadores iguais."),
            tr("Backup → este computador:"));
        let create = tr("Criar contas separadas").into_owned();
        let merge = tr("Atualizar contas iguais").into_owned();
        let cancel = tr("Cancelar restauração").into_owned();
        let choice = app
            .dialog()
            .message(message)
            .title(tr("Restaurar backup do whatRust"))
            .parent(&window.window())
            .buttons(MessageDialogButtons::YesNoCancelCustom(
                create.clone(),
                merge.clone(),
                cancel,
            ))
            .blocking_show_with_result();
        lock::require_generation(&app, generation)?;
        let Some(merge) = restore_account_choice(choice, &create, &merge) else {
            return Ok(None);
        };
        merge
    } else {
        false
    };
    let _guard = accounts::lock_mutations();
    lock::require_generation(&app, generation)?;
    let mut f = accounts::load_checked(&app)?;
    if !collisions.is_empty() && f != local {
        return Err(
            tr("As contas mudaram durante a restauração. Escolha o backup novamente.").into(),
        );
    }
    let previous = f.clone();
    // Complete legacy migration before taking the settings write lock.
    let _ = crate::settings::load(&app);
    let added = crate::settings::restore_transaction(&app, |stored, save_settings| {
        let (mut settings, added) = merge_backup(backup, stored, &mut f, merge_matching_ids)?;
        crate::settings::reconcile_mention_files(&app, &mut settings, stored);
        if added > 0 {
            crate::window::ensure_isolation_supported()?;
        }
        crate::proxy::validate(&mut settings)?;
        lock::require_generation(&app, generation)?;
        save_restored_state(
            &previous,
            &f,
            |accounts| accounts::save(&app, accounts).map_err(|error| error.to_string()),
            || save_settings(&settings),
        )?;
        Ok(added)
    })?;
    // Window, menu and shortcut changes belong on the UI thread (set_settings
    // runs there as a sync command); this command is async for the dialog.
    let ui = app.clone();
    app.run_on_main_thread(move || {
        // Another settings or account change can land before this callback runs.
        let settings = crate::settings::load(&ui);
        let muted_accounts: Vec<_> = accounts::load(&ui)
            .accounts
            .into_iter()
            .filter(|account| !account.notifications)
            .map(|account| accounts::window_label(&account.id))
            .collect();
        crate::settings::apply(&ui, &settings);
        crate::voice::push_prefs(&ui, &settings);
        crate::autoreply::push_prefs(&ui, &settings);
        crate::mention::push_prefs(&ui, &settings);
        for label in &muted_accounts {
            crate::mention::drop_account(&ui, label);
        }
        crate::window::push_device_icons(&ui, settings.show_message_device);
        crate::window::push_message_actions(&ui, settings.message_actions);
        crate::window::push_news_video_frames(&ui, settings.news_video_frames);
        crate::integration::broadcast(&ui);
        crate::tray::rebuild_menu(&ui);
    })
    .map_err(|e| e.to_string())?;
    Ok(Some(added))
}

/// Relaunch the app (the proxy applies when webviews are created). Local
/// settings window only, and not while locked.
#[tauri::command]
pub fn restart_app(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    app.restart();
}

/// Everything Settings → Updates shows. Local settings window only, and not while locked.
#[tauri::command]
pub fn get_update_status(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<serde_json::Value, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    Ok(crate::update_service::status_json(&app))
}

/// "Check now": answers at once, the result arrives as a status event.
#[tauri::command]
pub fn check_for_updates(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    crate::update_service::check_now(&app);
    Ok(())
}

/// "Download and install" / "Restart and install".
#[tauri::command]
pub fn install_update(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    crate::update_service::install_now(&app);
    Ok(())
}

/// Reinstall the currently installed version from the latest release.
#[tauri::command]
pub fn reinstall_update(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    crate::update_service::reinstall_now(&app);
    Ok(())
}

/// "Restart now" after an update replaced the app in place.
#[tauri::command]
pub fn restart_to_update(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    crate::update_service::restart(&app)
}

/// Open the release page of the newest version in the browser (the address
/// is never taken from the page).
#[tauri::command]
pub fn open_release_page(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    if let Some(url) = crate::update_service::release_page_url(&app) {
        crate::opener::open_url(&app, url);
    }
    Ok(())
}

/// Ask for a download folder with the system's folder picker. Returns the
/// chosen path (already checked as writable), or `None` if cancelled. The UI
/// saves it with the other settings. In the Flatpak the picker is the
/// xdg-desktop-portal one, so the folder is exported into the sandbox.
#[tauri::command]
pub async fn pick_download_dir(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<Option<String>, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app.dialog().file().set_title(tr("Pasta de downloads"));
    if let Some(dir) = app.path().download_dir().ok().filter(|d| d.is_dir()) {
        dialog = dialog.set_directory(dir);
    }
    let Some(picked) = dialog.set_parent(&window.window()).blocking_pick_folder() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    crate::downloads::validate_dir(&path)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Ask for a notification sound file (Windows). Returns the chosen path, or
/// `None` if cancelled, and plays it once so the choice can be heard. The UI
/// saves it with the other settings.
#[tauri::command]
pub async fn pick_notification_sound(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<Option<String>, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let generation = lock::unlocked_generation(&app)?;
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = app
        .dialog()
        .file()
        .set_title(tr("Som do aviso"))
        .add_filter(tr("Áudio"), crate::sound::EXTENSIONS);
    let stored = crate::settings::load(&app).notification_sound_file;
    if let Some(dir) = stored
        .as_deref()
        .and_then(|f| std::path::Path::new(f).parent())
        .filter(|d| d.is_dir())
    {
        dialog = dialog.set_directory(dir);
    }
    let Some(picked) = dialog.set_parent(&window.window()).blocking_pick_file() else {
        return Ok(None);
    };
    lock::require_generation(&app, generation)?;
    let path = picked.into_path().map_err(|e| e.to_string())?;
    if !crate::sound::usable(&path) {
        return Err(tr("Esse arquivo de som não pode ser usado.").into());
    }
    let path = path.to_string_lossy().into_owned();
    crate::sound::play(&path);
    Ok(Some(path))
}

static APP_ICON_CHANGE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn apply_current_app_icon(app: &tauri::AppHandle) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        let custom = crate::settings::load(&ui).custom_icon;
        crate::appicon::apply(&ui, custom, true);
    });
}

/// Pick a PNG, validate it, keep a copy and use it as the app icon.
/// `false` means the picker was cancelled.
#[tauri::command]
pub async fn choose_app_icon(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<bool, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let generation = lock::unlocked_generation(&app)?;
    use tauri_plugin_dialog::DialogExt;
    let Some(picked) = app
        .dialog()
        .file()
        .set_title(tr("Ícone do aplicativo"))
        .add_filter("PNG", &["png"])
        .set_parent(&window.window())
        .blocking_pick_file()
    else {
        return Ok(false);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let bytes = crate::appicon::read_icon_file(&path)?;
    let guard = lock::guard(&APP_ICON_CHANGE);
    lock::require_generation(&app, generation)?;
    crate::settings::load_checked(&app)?;
    crate::appicon::set_custom(&app, &bytes)?;
    crate::settings::set_custom_icon(&app, true).map_err(|e| e.to_string())?;
    drop(guard);
    apply_current_app_icon(&app);
    Ok(true)
}

/// Store a profile photo for an account. The settings page sends a small square
/// PNG it made from the user's PNG/JPEG; it is validated again here.
#[tauri::command(async)]
pub fn set_account_photo(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
    png: Vec<u8>,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let _guard = accounts::lock_mutations();
    if !accounts::load_checked(&app)?
        .accounts
        .iter()
        .any(|a| a.id == id)
    {
        return Err("unknown account".into());
    }
    crate::accountphoto::set(&app, &id, &png)?;
    crate::appicon::apply_account(&app, &id);
    Ok(())
}

#[tauri::command(async)]
pub fn remove_account_photo(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let _guard = accounts::lock_mutations();
    if !accounts::load_checked(&app)?
        .accounts
        .iter()
        .any(|a| a.id == id)
    {
        return Err("unknown account".into());
    }
    crate::accountphoto::clear(&app, &id);
    crate::appicon::apply_account(&app, &id);
    Ok(())
}

/// Open `https://github.com/<login>` in the browser (About page credits). The
/// address is built here from a validated login, never taken from the page.
#[tauri::command]
pub fn open_contributor(
    window: tauri::Webview,
    app: tauri::AppHandle,
    login: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let valid = !login.is_empty()
        && login.len() <= 39
        && login.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !valid {
        return Err("invalid login".into());
    }
    let url =
        tauri::Url::parse(&format!("https://github.com/{login}")).map_err(|e| e.to_string())?;
    crate::opener::open_url(&app, url);
    Ok(())
}

/// Go back to the built-in icon and delete the stored copy.
#[tauri::command]
pub fn reset_app_icon(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let guard = lock::guard(&APP_ICON_CHANGE);
    lock::require_unlocked(&app)?;
    crate::settings::set_custom_icon(&app, false).map_err(|e| e.to_string())?;
    crate::appicon::clear_custom(&app);
    drop(guard);
    apply_current_app_icon(&app);
    Ok(())
}

/// Copy a wav, mp3, ogg, m4a, aac, or flac file (up to 5 MB) and use it as this
/// account's mention chime. `None` means the picker was cancelled.
#[tauri::command]
pub async fn choose_mention_sound(
    window: tauri::Webview,
    app: tauri::AppHandle,
    account_id: String,
) -> Result<Option<String>, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let generation = lock::unlocked_generation(&app)?;
    if !crate::mention_sound::is_account_id(&account_id) {
        return Err(trf("Conta não encontrada: {0}", &[&account_id]));
    }
    use tauri_plugin_dialog::DialogExt;
    let Some(picked) = app
        .dialog()
        .file()
        .set_title(tr("Som do alerta"))
        .add_filter("Audio", &["wav", "mp3", "ogg", "m4a", "aac", "flac"])
        .set_parent(&window.window())
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|err| err.to_string())?;
    let (ext, bytes) = crate::mention_sound::validate_picked(&path)?;
    // The picker can stay open while the account is removed or the app locks.
    let _account_guard = accounts::lock_mutations();
    lock::require_generation(&app, generation)?;
    if !accounts::load_checked(&app)?
        .accounts
        .iter()
        .any(|account| account.id == account_id)
    {
        return Err(trf("Conta não encontrada: {0}", &[&account_id]));
    }
    // Migrate the shared legacy sound before installing the chosen file, so
    // migration cannot overwrite the user's new selection.
    let settings = crate::settings::load_checked(&app)?;
    if crate::settings::mention_migration_pending(&app, &settings) {
        return Err(
            tr("Não foi possível atualizar as preferências de alerta. Tente novamente.")
                .into_owned(),
        );
    }
    let name = crate::mention_sound::install_chosen(&app, &account_id, &ext, &bytes, |name| {
        crate::settings::set_mention_sound(&app, &account_id, Some(name))
            .map_err(|err| err.to_string())
    })?;
    Ok(Some(name))
}

#[tauri::command(async)]
pub fn reset_mention_sound(
    window: tauri::Webview,
    app: tauri::AppHandle,
    account_id: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    if !crate::mention_sound::is_account_id(&account_id) {
        return Err(trf("Conta não encontrada: {0}", &[&account_id]));
    }
    // Serialize resets with account removal and sound selection.
    let _account_guard = accounts::lock_mutations();
    lock::require_unlocked(&app)?;
    if !accounts::load_checked(&app)?
        .accounts
        .iter()
        .any(|account| account.id == account_id)
    {
        return Err(trf("Conta não encontrada: {0}", &[&account_id]));
    }
    // Trigger legacy migration before updating the current account.
    let settings = crate::settings::load_checked(&app)?;
    if crate::settings::mention_migration_pending(&app, &settings) {
        return Err(
            tr("Não foi possível atualizar as preferências de alerta. Tente novamente.")
                .into_owned(),
        );
    }
    crate::settings::set_mention_sound(&app, &account_id, None).map_err(|err| err.to_string())?;
    crate::mention_sound::clear_account(&app, &account_id);
    Ok(())
}

#[tauri::command]
pub fn preview_mention_sound(
    window: tauri::Webview,
    app: tauri::AppHandle,
    account_id: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    if !crate::mention_sound::is_account_id(&account_id) {
        return Err(trf("Conta não encontrada: {0}", &[&account_id]));
    }
    crate::mention_sound::play(&app, &account_id);
    Ok(())
}

// Commands that build a window are `async`. Tauri runs a synchronous command
// inside WebView2's IPC callback, and creating another WebView2 there deadlocks
// on Windows (wry#583); an async command runs on the async runtime instead.
// Keep every window-creating command async.
#[tauri::command]
pub async fn open_settings(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    crate::window::open_settings_window(&app);
    Ok(())
}

// ---------------------------------------------------------------------------
// Account-management commands (local-only).
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct AccountView {
    pub id: String,
    pub name: String,
    pub order: u32,
    pub unread: u32,
    pub open: bool,
    pub is_default: bool,
    pub detached: bool,
    /// Profile photo as a `data:` URL, when the user picked one.
    pub photo: Option<String>,
    /// Whether this account may raise OS notifications and play alert tones.
    pub notifications: bool,
}

fn account_views(app: &tauri::AppHandle) -> Result<Vec<AccountView>, String> {
    let f = accounts::load_checked(app)?;
    let map = app.state::<UnreadMap>();
    let map = crate::lock::guard(&map);
    let mut views: Vec<AccountView> = f
        .accounts
        .iter()
        .map(|a| AccountView {
            id: a.id.clone(),
            name: a.name.clone(),
            order: a.order,
            unread: crate::unread::visible(map.get(&a.id).copied().unwrap_or(0)),
            open: app.get_webview(&accounts::window_label(&a.id)).is_some(),
            detached: cfg!(windows)
                && app
                    .get_webview(&accounts::window_label(&a.id))
                    .is_some_and(|v| v.window().label().starts_with("detached-")),
            is_default: accounts::startup_account(&f).is_some_and(|startup| startup.id == a.id),
            photo: crate::accountphoto::data_url(app, &a.id),
            notifications: a.notifications,
        })
        .collect();
    views.sort_by_key(|v| v.order);
    Ok(views)
}

/// Small account list for the WhatsApp-window switcher. Remote windows may only
/// read display data and request focusing one configured account.
#[derive(Debug, Clone, Serialize)]
pub struct SwitcherAccount {
    pub id: String,
    pub name: String,
    pub unread: u32,
}

#[tauri::command]
pub fn switcher_accounts(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<Vec<SwitcherAccount>, String> {
    crate::integration::remote(&window)?;
    lock::require_unlocked(&app)?;
    Ok(account_views(&app)?
        .into_iter()
        .map(|account| SwitcherAccount {
            id: account.id,
            name: account.name,
            unread: account.unread,
        })
        .collect())
}

/// Reload the account page that asked. WhatsApp's reconnect button calls
/// `location.reload()`, and the page cancels that while a send is still queued.
/// The button then does nothing until the app is quit. The page asks for this
/// only after that reload has not navigated.
#[tauri::command]
pub fn reload_account_page(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    crate::integration::remote(&window)?;
    lock::require_unlocked(&app)?;
    crate::dlog::log("sync: reconnect reloaded the account page");
    window.reload().map_err(|e| e.to_string())
}

/// Whether WhatsApp's site answers. The page asks before it reloads itself after
/// a long disconnection: its own requests can hang when the web engine's network
/// process is what broke, and a reload without a network leaves a blank page.
#[tauri::command]
pub async fn whatsapp_reachable(window: tauri::Webview) -> Result<bool, String> {
    crate::integration::remote(&window)?;
    tauri::async_runtime::spawn_blocking(|| site_answers("https://web.whatsapp.com/"))
        .await
        .map_err(|e| e.to_string())
}

fn site_answers(url: &str) -> bool {
    let Ok(client) = crate::llm::client_for(url, std::time::Duration::from_secs(10)) else {
        return false;
    };
    // Any status is an answer; only a failed connection is not.
    !matches!(client.head(url).call(), Err(ureq::Error::Transport(_)))
}

/// Zoom shortcuts from the WhatsApp page (Ctrl/Cmd +/-/0, Ctrl+wheel): step the
/// shared display zoom, persist it and apply it to every account webview. The
/// page only names the action; the new level is computed from the saved value,
/// so a burst of requests cannot drift or leave the range.
#[tauri::command]
pub fn zoom_step(
    window: tauri::Webview,
    app: tauri::AppHandle,
    action: String,
) -> Result<f64, String> {
    crate::integration::remote(&window)?;
    lock::require_unlocked(&app)?;
    let action = crate::settings::ZoomAction::parse(&action).ok_or("bad action")?;
    static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _g = lock::guard(&SERIAL);
    let zoom = crate::settings::step_zoom_saved(&app, action).map_err(|e| e.to_string())?;
    crate::window::apply_zoom_all(&app, zoom);
    Ok(zoom)
}

#[tauri::command]
pub async fn switch_account(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
) -> Result<(), String> {
    crate::integration::remote(&window)?;
    lock::require_unlocked(&app)?;
    let _guard = accounts::lock_mutations();
    let f = accounts::load_checked(&app)?;
    let Some(acct) = f.accounts.iter().find(|a| a.id == id) else {
        return Err(tr("Conta não encontrada").into());
    };
    let label = accounts::window_label(&acct.id);
    if app.get_webview(&label).is_none() {
        crate::window::open_account_window(&app, acct, true).map_err(|e| e.to_string())?;
        if crate::sessions::enabled() {
            crate::window::separate_if_sharing_main(&app, &label);
        }
    }
    crate::window::show_account(&app, &label);
    #[cfg(not(windows))]
    if let Some(active) = app.try_state::<ActiveAccount>() {
        *crate::lock::guard(&active) = accounts::window_label(&acct.id);
    }
    Ok(())
}

#[tauri::command]
pub fn list_accounts(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<Vec<AccountView>, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    account_views(&app)
}

#[tauri::command(async)]
pub fn set_default_account(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let _guard = accounts::lock_mutations();
    let mut f = accounts::load_checked(&app)?;
    accounts::set_startup_account(&mut f, &id)?;
    accounts::save(&app, &f).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn add_account(
    window: tauri::Webview,
    app: tauri::AppHandle,
    name: String,
) -> Result<AccountView, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    // macOS < 14 cannot isolate additional accounts (no data_store_identifier).
    crate::window::ensure_isolation_supported()?;

    let name = name.trim();
    if name.is_empty() {
        return Err("Informe um nome para a conta.".into());
    }

    let _guard = accounts::lock_mutations();
    // Migrate the mention alert before this account exists, so a new account
    // does not inherit another account's types or sound file.
    let settings = crate::settings::load_checked(&app)?;
    if crate::settings::mention_migration_pending(&app, &settings) {
        return Err(
            tr("Não foi possível atualizar as preferências de alerta. Tente novamente.")
                .into_owned(),
        );
    }
    let mut f = accounts::load_checked(&app)?;
    let acct = accounts::add(&mut f, name);
    accounts::save(&app, &f).map_err(|e| e.to_string())?;
    if let Err(err) = crate::settings::update_mention_account(&app, &acct.id, true) {
        f.accounts.retain(|a| a.id != acct.id);
        let _ = accounts::save(&app, &f);
        return Err(err.to_string());
    }

    // In menu-bar-only mode the window is created hidden and presented as a
    // panel right after, so no full-size window flashes.
    let start_hidden = crate::menubar::enabled(&app);
    if let Err(e) = crate::window::open_account_window(&app, &acct, start_hidden) {
        // Don't leave an account behind that never got a window. The sequence
        // number stays consumed, so a retry gets a fresh profile id.
        f.accounts.retain(|a| a.id != acct.id);
        accounts::save(&app, &f).map_err(|rollback| {
            trf(
                "{0}; e não foi possível restaurar a conta: {1}",
                &[&e, &rollback],
            )
        })?;
        let _ = crate::settings::update_mention_account(&app, &acct.id, false);
        return Err(e.to_string());
    }
    if crate::sessions::enabled() {
        crate::window::separate_if_sharing_main(&app, &accounts::window_label(&acct.id));
    }
    crate::tray::rebuild_menu(&app);
    crate::integration::broadcast(&app);
    // Opens the new account as a panel: also how the user reaches its QR login.
    #[cfg(target_os = "macos")]
    if start_hidden {
        crate::window::show_account(&app, &accounts::window_label(&acct.id));
    }

    #[cfg(not(windows))]
    if let Some(active) = app.try_state::<ActiveAccount>() {
        *crate::lock::guard(&active) = accounts::window_label(&acct.id);
    }

    let is_default = accounts::startup_account(&f).is_some_and(|startup| startup.id == acct.id);
    Ok(AccountView {
        id: acct.id,
        name: acct.name,
        order: acct.order,
        unread: 0,
        open: true,
        is_default,
        detached: false,
        photo: None,
        notifications: true,
    })
}

// Complete local cleanup even when closing a removed account's view fails.
fn complete_account_removal(
    cleanup: impl FnOnce() -> Result<(), String>,
    close: impl FnOnce() -> Result<(), String>,
    finish: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let errors: Vec<_> = [cleanup().err(), close().err(), finish().err()]
        .into_iter()
        .flatten()
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

#[tauri::command]
pub async fn remove_account(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;

    let _guard = accounts::lock_mutations();
    crate::settings::load_checked(&app)?;
    let mut f = accounts::load_checked(&app)?;
    let removed = accounts::remove(&mut f, &id)?;
    accounts::save(&app, &f).map_err(|e| e.to_string())?;

    let removed_label = accounts::window_label(&removed.id);
    let had_view = app.get_webview(&removed_label).is_some();
    let cleanup_error = complete_account_removal(
        || {
            let summary_cleanup = crate::chat_summary::delete_account(&app, &removed.id);
            let bookmark_cleanup = crate::bookmarks::delete_account(&app, &removed.id);
            let news_cleanup = crate::news::delete_account(&app, &removed.id);
            let standin_cleanup = crate::autoreply::delete_account(&app, &removed.id);
            let schedule_cleanup = crate::scheduled_messages::remove_account(&app, &removed.id);
            let media_cleanup = crate::media_cleanup::remove_account(&app, &removed.id);
            let todo_cleanup = crate::todo::delete_account(&app, &removed.id);
            let attention_cleanup = crate::attention::delete_account(&app, &removed.id);
            let transcript_cleanup = crate::voice::delete_account(&app, &removed.id);
            crate::mention::drop_account(&app, &removed_label);
            crate::mention_sound::clear_account(&app, &removed.id);
            crate::accountphoto::clear(&app, &removed.id);
            let errors: Vec<_> = [
                summary_cleanup,
                bookmark_cleanup,
                news_cleanup,
                standin_cleanup,
                schedule_cleanup,
                media_cleanup,
                todo_cleanup,
                attention_cleanup,
                transcript_cleanup,
            ]
            .into_iter()
            .filter_map(Result::err)
            .collect();
            if errors.is_empty() {
                Ok(())
            } else {
                Err(errors.join("; "))
            }
        },
        || {
            if let Some(view) = app.get_webview(&removed_label) {
                let _ = view.clear_all_browsing_data();
                #[cfg(windows)]
                crate::sessions::remove_view(&app, &removed.id)
                    .map_err(|error| error.to_string())?;
                #[cfg(not(windows))]
                {
                    if crate::sessions::enabled() {
                        crate::sessions::remove_view(&app, &removed.id)
                            .map_err(|error| error.to_string())?;
                    } else {
                        crate::window::release_account_webview(&app, &removed_label);
                    }
                }
            }
            Ok(())
        },
        || {
            let state = app.state::<UnreadMap>();
            crate::lock::guard(&state).remove(&removed.id);
            let profile_cleanup = accounts::delete_profile(&app, &removed);
            let _ = crate::settings::load(&app);
            let settings_cleanup =
                crate::settings::update_mention_account(&app, &removed.id, false)
                    .map_err(|error| error.to_string());
            match (profile_cleanup, settings_cleanup) {
                (Err(first), Err(second)) => Err(format!("{first}; {second}")),
                (Err(error), _) | (_, Err(error)) => Err(error),
                _ => Ok(()),
            }
        },
    )
    .err();

    // If the removed account was the active one, point at a surviving account
    // so toggle/show don't target a window that no longer exists. (On Windows
    // the active view is tracked by sessions.rs instead.)
    #[cfg(not(windows))]
    if let (false, Some(active)) = (crate::sessions::enabled(), app.try_state::<ActiveAccount>()) {
        let mut label = active.lock().unwrap_or_else(|e| e.into_inner());
        if *label == removed_label {
            if let Some(next) = accounts::startup_account(&f) {
                *label = accounts::window_label(&next.id);
            }
        }
    }
    // The removed account was the only live web view. Open the survivor so
    // removing it does not leave the app with no window. Close and destroy
    // are asynchronous, so the removed view may still be listed.
    if had_view {
        let survivor_loaded = app.webviews().keys().any(|label| {
            accounts::id_from_label(label).is_some() && label.as_str() != removed_label
        });
        if !survivor_loaded {
            if let Some(next) = accounts::startup_account(&f) {
                crate::window::show_account(&app, &accounts::window_label(&next.id));
            }
        }
    }

    // Recompute the aggregate badge and the menu.
    let total = {
        let state = app.state::<UnreadMap>();
        let map = crate::lock::guard(&state);
        accounts::aggregate_unread(&map)
    };
    crate::tray::update_badge(&app, total);
    crate::tray::rebuild_menu(&app);
    crate::integration::broadcast(&app);
    match cleanup_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

/// Per-account notifications switch (issues #118, #103). Off: no OS
/// notification and no WhatsApp alert tone from that account. Its unread count
/// still shows.
#[tauri::command]
pub async fn set_account_notifications(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
    on: bool,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let _guard = accounts::lock_mutations();
    let settings = crate::settings::load_checked(&app)?;
    let mut f = accounts::load_checked(&app)?;
    accounts::set_notifications(&mut f, &id, on)?;
    accounts::save(&app, &f).map_err(|e| e.to_string())?;
    crate::window::apply_notification_sound(&app, settings.notification_sound);
    crate::mention::push_prefs(&app, &settings);
    if !on {
        crate::mention::drop_account(&app, &accounts::window_label(&id));
    }
    crate::integration::broadcast(&app);
    Ok(())
}

#[tauri::command]
pub async fn rename_account(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
    name: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let name = name.trim();
    if name.is_empty() {
        return Err("Informe um nome para a conta.".into());
    }

    let _guard = accounts::lock_mutations();
    let mut f = accounts::load_checked(&app)?;
    accounts::rename(&mut f, &id, name)?;
    accounts::save(&app, &f).map_err(|e| e.to_string())?;

    if let Some(w) = app.get_webview(&accounts::window_label(&id)) {
        #[cfg(windows)]
        let visible_account =
            crate::sessions::selected(&app, w.window().label()).as_deref() == Some(w.label());
        #[cfg(not(windows))]
        let visible_account = !crate::sessions::enabled()
            || crate::sessions::selected(&app, w.window().label()).as_deref() == Some(w.label());
        if visible_account {
            crate::sessions::refresh_title(&app, &w.window(), w.label());
        }
    }
    crate::tray::rebuild_menu(&app);
    crate::integration::broadcast(&app);
    Ok(())
}

#[tauri::command]
pub async fn open_account(
    window: tauri::Webview,
    app: tauri::AppHandle,
    id: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let _guard = accounts::lock_mutations();
    let f = accounts::load_checked(&app)?;
    let Some(acct) = f.accounts.iter().find(|a| a.id == id) else {
        return Err(trf("Conta não encontrada: {0}", &[&id]));
    };
    let label = accounts::window_label(&acct.id);
    if app.get_webview(&label).is_none() {
        crate::window::open_account_window(&app, acct, true).map_err(|e| e.to_string())?;
        if crate::sessions::enabled() {
            crate::window::separate_if_sharing_main(&app, &label);
        }
    }
    crate::window::show_account(&app, &label);
    // Track as the active account.
    #[cfg(not(windows))]
    if let Some(active) = app.try_state::<ActiveAccount>() {
        *crate::lock::guard(&active) = accounts::window_label(&acct.id);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// App-lock commands.
// ---------------------------------------------------------------------------

/// Argon2 is deliberately slow; keep it off the thread that pumps UI events.
async fn hash_off_thread(password: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || applock::hash_password(&password))
        .await
        .map_err(|e| e.to_string())?
}

async fn verify_off_thread(password: String, phc: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || applock::verify_password(&password, &phc))
        .await
        .unwrap_or(false)
}

#[derive(Debug, Clone, Serialize)]
pub struct LockStatus {
    pub enabled: bool,
    pub biometric_available: bool,
    pub biometric_enabled: bool,
    pub biometric_label: String,
    pub lock_on_launch: bool,
    pub lock_on_hide: bool,
    pub idle_secs: u32,
}

/// Read-only status for BOTH the settings window and the lock screen. Never returns
/// the password hash. Allowed from any non-remote window, even while locked.
#[tauri::command(async)]
pub fn get_lock_status(
    window: tauri::Webview,
    app: tauri::AppHandle,
) -> Result<LockStatus, String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    let c = applock::load(&app);
    let available = matches!(
        crate::biometric::availability(),
        crate::biometric::Availability::Available
    );
    Ok(LockStatus {
        enabled: c.is_active(),
        biometric_available: available,
        biometric_enabled: c.biometric_enabled && available,
        biometric_label: crate::biometric::label().to_string(),
        lock_on_launch: c.lock_on_launch,
        lock_on_hide: c.lock_on_hide,
        idle_secs: c.idle_secs,
    })
}

/// Enable the lock by setting the first password. Errors if already enabled (use
/// `change_app_lock_password`). Runs only from an unlocked, local window.
#[tauri::command]
pub async fn set_app_lock_password(
    window: tauri::Webview,
    app: tauri::AppHandle,
    new: String,
    confirm: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let mut c = applock::load(&app);
    if c.is_active() {
        return Err(tr("O bloqueio já está ativado.").into());
    }
    lock::validate_new_password(&new, &confirm)?;
    c.password_phc = Some(hash_off_thread(new).await?);
    c.enabled = true;
    applock::save(&app, &c).map_err(|e| e.to_string())?;
    crate::tray::rebuild_menu(&app);
    crate::integration::broadcast(&app);
    Ok(())
}

#[tauri::command]
pub async fn change_app_lock_password(
    window: tauri::Webview,
    app: tauri::AppHandle,
    current: String,
    new: String,
    confirm: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let mut c = applock::load(&app);
    let phc = c
        .password_phc
        .clone()
        .ok_or_else(|| tr("O bloqueio não está ativado.").into_owned())?;
    if !verify_off_thread(current, phc).await {
        return Err(tr("A senha atual está incorreta.").into());
    }
    lock::validate_new_password(&new, &confirm)?;
    c.password_phc = Some(hash_off_thread(new).await?);
    applock::save(&app, &c).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn disable_app_lock(
    window: tauri::Webview,
    app: tauri::AppHandle,
    current: String,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let mut c = applock::load(&app);
    let phc = c
        .password_phc
        .clone()
        .ok_or_else(|| tr("O bloqueio não está ativado.").into_owned())?;
    if !verify_off_thread(current, phc).await {
        return Err(tr("A senha atual está incorreta.").into());
    }
    c = AppLockConfig::default(); // fully reset: disabled, no hash, no biometric, default triggers
    applock::save(&app, &c).map_err(|e| e.to_string())?;
    crate::tray::rebuild_menu(&app);
    crate::integration::broadcast(&app);
    Ok(())
}

#[tauri::command]
pub fn set_app_lock_options(
    window: tauri::Webview,
    app: tauri::AppHandle,
    lock_on_launch: bool,
    lock_on_hide: bool,
    idle_secs: u32,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let mut c = applock::load(&app);
    c.lock_on_launch = lock_on_launch;
    c.lock_on_hide = lock_on_hide;
    c.idle_secs = idle_secs;
    applock::save(&app, &c).map_err(|e| e.to_string())
}

/// Enable/disable biometric. Enabling requires the lock to be set, the platform to
/// report Available, and one successful test authentication.
#[tauri::command(async)]
pub fn set_biometric_enabled(
    window: tauri::Webview,
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let mut c = applock::load(&app);
    if enabled {
        if !c.is_active() {
            return Err(tr("Defina uma senha de bloqueio primeiro.").into());
        }
        if !matches!(
            crate::biometric::availability(),
            crate::biometric::Availability::Available
        ) {
            return Err(
                tr("A autenticação biométrica não está disponível neste dispositivo.").into(),
            );
        }
        if !crate::biometric::authenticate(
            &app,
            tr("Ativar desbloqueio por biometria no whatRust").as_ref(),
        )? {
            return Err(tr("Não foi possível confirmar a biometria.").into());
        }
    }
    c.biometric_enabled = enabled;
    applock::save(&app, &c).map_err(|e| e.to_string())
}

/// Manual "Lock now" from the settings window. Async: it builds the lock window.
#[tauri::command]
pub async fn lock_app(window: tauri::Webview, app: tauri::AppHandle) -> Result<(), String> {
    if is_remote(&window) {
        return Err("forbidden".into());
    }
    if !applock::load(&app).is_active() {
        return Err(tr("O bloqueio não está ativado.").into());
    }
    lock::lock_now(&app);
    Ok(())
}

/// Unlock with the password. Lock-window only; works while locked (no require_unlocked).
/// Wrong guesses are rate-limited, and the Argon2 check runs off the UI thread.
#[tauri::command]
pub async fn unlock_password(
    window: tauri::Webview,
    app: tauri::AppHandle,
    password: String,
) -> Result<bool, String> {
    if !lock::is_lock_window(&window) {
        return Err("forbidden".into());
    }
    let c = applock::load(&app);
    let Some(phc) = c.password_phc else {
        // No lock configured: treat as already unlocked.
        lock::unlock(&app);
        return Ok(true);
    };
    {
        let t = lock::guard(&lock::THROTTLE);
        if let Some(Err(secs)) = t.as_ref().map(|t| t.check(std::time::Instant::now())) {
            return Err(format!("throttled:{secs}"));
        }
    }
    let ok = verify_off_thread(password, phc).await;
    {
        let mut t = lock::guard(&lock::THROTTLE);
        let t = t.get_or_insert_with(Default::default);
        if ok {
            t.record_success();
        } else {
            t.record_failure(std::time::Instant::now());
        }
    }
    if ok {
        lock::unlock(&app);
    }
    Ok(ok)
}

/// Unlock with biometric. Lock-window only; works while locked.
#[tauri::command(async)]
pub fn unlock_biometric(window: tauri::Webview, app: tauri::AppHandle) -> Result<bool, String> {
    if !lock::is_lock_window(&window) {
        return Err("forbidden".into());
    }
    if !applock::load(&app).biometric_enabled {
        return Err(tr("O desbloqueio por biometria não está ativado.").into());
    }
    if crate::biometric::authenticate(&app, tr("Desbloquear o whatRust").as_ref())? {
        lock::unlock(&app);
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Forgot-password reset: wipe ALL account sessions + the app-lock config, then
/// relaunch fresh (logged out, lock disabled). Lock-window only.
#[tauri::command]
pub fn reset_app_lock(
    window: tauri::Webview,
    app: tauri::AppHandle,
    confirmed: bool,
) -> Result<(), String> {
    if !lock::is_lock_window(&window) {
        return Err("forbidden".into());
    }
    if !confirmed {
        return Err(tr("A redefinição precisa ser confirmada.").into());
    }
    crate::applock::request_reset(&app)?;
    app.restart();
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_site_answers_with_any_status_but_not_without_a_server() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 1024]);
            let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
        });
        assert!(super::site_answers(&url));
        server.join().unwrap();
        assert!(!super::site_answers(&url));
    }

    #[test]
    fn failed_backup_settings_save_restores_accounts_without_reusing_ids() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("accounts.json");
        let previous = crate::accounts::AccountsFile::default();
        crate::jsonfile::save(&path, &previous).unwrap();
        let mut restored = previous.clone();
        crate::accounts::rename(&mut restored, "default", "Restored name").unwrap();
        crate::accounts::add(&mut restored, "Restored account");
        let result = super::save_restored_state(
            &previous,
            &restored,
            |accounts| crate::jsonfile::save(&path, accounts).map_err(|error| error.to_string()),
            || Err("settings write failed".into()),
        );
        assert_eq!(result, Err("settings write failed".into()));
        let crate::jsonfile::Loaded::Ok(actual) =
            crate::jsonfile::read::<crate::accounts::AccountsFile>(&path)
        else {
            panic!("accounts were not readable after rollback");
        };
        assert_eq!(actual.accounts, previous.accounts);
        assert_eq!(actual.startup_account, previous.startup_account);
        assert_eq!(actual.next_seq, restored.next_seq);
        std::fs::write(&path, b"damaged").unwrap();
        let crate::jsonfile::Loaded::Recovered(recovered) =
            crate::jsonfile::read::<crate::accounts::AccountsFile>(&path)
        else {
            panic!("accounts backup was not recoverable after rollback");
        };
        assert_eq!(recovered.accounts, previous.accounts);
        assert_eq!(recovered.next_seq, restored.next_seq);
    }

    #[test]
    fn failed_backup_rollback_reports_both_errors() {
        let previous = crate::accounts::AccountsFile::default();
        let mut writes = 0;
        let result = super::save_restored_state(
            &previous,
            &previous,
            |_| {
                writes += 1;
                if writes == 2 {
                    Err("rollback error".into())
                } else {
                    Ok(())
                }
            },
            || Err("settings error".into()),
        );
        let error = result.unwrap_err();
        assert!(error.contains("settings error"));
        assert!(error.contains("rollback error"));
    }

    #[test]
    fn account_cleanup_continues_when_the_view_cannot_close() {
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("account-data");
        let profile = dir.path().join("account-profile");
        std::fs::write(&data, b"private data").unwrap();
        std::fs::write(&profile, b"profile data").unwrap();
        let result = super::complete_account_removal(
            || std::fs::remove_file(&data).map_err(|error| error.to_string()),
            || Err("view close failed".into()),
            || {
                std::fs::remove_file(&profile).unwrap();
                Ok(())
            },
        );
        assert_eq!(result, Err("view close failed".into()));
        assert!(!data.exists());
        assert!(!profile.exists());
    }

    #[test]
    fn account_cleanup_error_does_not_skip_closing_or_final_cleanup() {
        let closed = std::cell::Cell::new(false);
        let finished = std::cell::Cell::new(false);
        let result = super::complete_account_removal(
            || Err("transcript cleanup failed".into()),
            || {
                closed.set(true);
                Ok(())
            },
            || {
                finished.set(true);
                Ok(())
            },
        );
        assert_eq!(result, Err("transcript cleanup failed".into()));
        assert!(closed.get() && finished.get());
    }

    #[test]
    fn account_removal_reports_all_cleanup_failures() {
        let result = super::complete_account_removal(
            || Err("data failed".into()),
            || Err("view failed".into()),
            || Err("settings failed".into()),
        );
        assert_eq!(
            result,
            Err("data failed; view failed; settings failed".into())
        );
    }

    use super::is_remote_label;
    use super::{backup_settings, merge_backup, Backup, BackupAccount, BACKUP_APP};
    use crate::accounts;
    use crate::settings::Settings;

    #[test]
    fn backup_merge_renames_adds_and_keeps_local_paths() {
        let mut f = accounts::AccountsFile::default();
        let stored = Settings {
            download_dir: Some("D:/here".into()),
            ..Settings::default()
        };
        let backup = Backup {
            app: BACKUP_APP.into(),
            format: 1,
            settings: serde_json::to_value(Settings {
                zoom: 0.9,
                download_dir: Some("/elsewhere".into()),
                ..Settings::default()
            })
            .unwrap(),
            accounts: vec![
                BackupAccount {
                    id: "acct-9".into(),
                    name: "Work".into(),
                    order: 0,
                    notifications: None,
                },
                BackupAccount {
                    id: "default".into(),
                    name: "  Home  ".into(),
                    order: 1,
                    notifications: None,
                },
                BackupAccount {
                    id: "x".into(),
                    name: "   ".into(),
                    order: 2,
                    notifications: None,
                },
            ],
            startup_account: Some("default".into()),
        };
        let (s, added) = merge_backup(backup, &stored, &mut f, true).unwrap();
        assert_eq!(added, 1);
        assert_eq!(s.zoom, 0.9);
        assert_eq!(s.download_dir.as_deref(), Some("D:/here"));
        let mut list = f.accounts.clone();
        list.sort_by_key(|a| a.order);
        let names: Vec<_> = list.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["Work", "Home"]);
        assert_eq!(f.startup_account.as_deref(), Some("default"));
    }

    #[test]
    fn backup_restores_account_notification_switches_and_accepts_older_files() {
        let mut f = accounts::AccountsFile::default();
        f.accounts[0].notifications = false;
        let exported = serde_json::to_value(BackupAccount::from(&f.accounts[0])).unwrap();
        assert_eq!(exported["notifications"], false);
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1, "settings": {},
            "accounts": [
                {"id": "default", "name": "Existing", "order": 0, "notifications": true},
                {"id": "acct-99", "name": "New", "order": 1, "notifications": false}
            ], "startup_account": null
        }))
        .unwrap();
        let (_, added) = merge_backup(backup, &Settings::default(), &mut f, true).unwrap();
        assert_eq!(added, 1);
        assert!(
            f.accounts
                .iter()
                .find(|a| a.name == "Existing")
                .unwrap()
                .notifications
        );
        assert!(
            !f.accounts
                .iter()
                .find(|a| a.name == "New")
                .unwrap()
                .notifications
        );

        let older: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1, "settings": {},
            "accounts": [{"id": "default", "name": "Existing", "order": 0}], "startup_account": null
        }))
        .unwrap();
        f.accounts
            .iter_mut()
            .find(|a| a.id == "default")
            .unwrap()
            .notifications = false;
        merge_backup(older, &Settings::default(), &mut f, true).unwrap();
        assert!(
            !f.accounts
                .iter()
                .find(|a| a.id == "default")
                .unwrap()
                .notifications
        );
    }

    #[test]
    fn backup_can_create_separate_profiles_for_colliding_local_ids() {
        let mut f = accounts::AccountsFile::default();
        f.accounts[0].name = "Local".into();
        f.accounts[0].notifications = false;
        let mut prefs = std::collections::HashMap::new();
        prefs.insert(
            "default".into(),
            crate::settings::MentionAccountPrefs {
                mentions: true,
                ..Default::default()
            },
        );
        let stored = Settings {
            mention_accounts: Some(prefs),
            ..Default::default()
        };
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1,
            "settings": {"mention_accounts": {"default": {"direct": true}}},
            "accounts": [{"id": "default", "name": "Imported", "order": 0, "notifications": true}],
            "startup_account": "default"
        }))
        .unwrap();
        let (settings, added) = merge_backup(backup, &stored, &mut f, false).unwrap();
        assert_eq!(added, 1);
        let local = f.accounts.iter().find(|a| a.id == "default").unwrap();
        assert_eq!(local.name, "Local");
        assert!(!local.notifications);
        let imported = f.accounts.iter().find(|a| a.name == "Imported").unwrap();
        assert_ne!(imported.id, local.id);
        assert!(imported.notifications);
        assert_eq!(f.startup_account.as_deref(), Some(imported.id.as_str()));
        let prefs = settings.mention_accounts.unwrap();
        assert!(prefs["default"].mentions);
        assert!(prefs[&imported.id].direct);
    }

    #[test]
    fn restore_account_dialog_maps_both_choices_and_cancel() {
        use tauri_plugin_dialog::MessageDialogResult as Result;
        let choose = |result| super::restore_account_choice(result, "Create", "Update");
        assert_eq!(choose(Result::Custom("Create".into())), Some(false));
        assert_eq!(choose(Result::Custom("Update".into())), Some(true));
        assert_eq!(choose(Result::Yes), Some(false));
        assert_eq!(choose(Result::No), Some(true));
        assert_eq!(choose(Result::Custom("Cancel".into())), None);
        assert_eq!(choose(Result::Cancel), None);
    }

    #[test]
    fn backup_startup_account_must_belong_to_the_restored_list() {
        let mut f = accounts::AccountsFile::default();
        let local = accounts::add(&mut f, "Local");
        f.startup_account = Some(local.id.clone());
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1, "settings": {},
            "accounts": [{"id": "acct-99", "name": "Imported", "order": 0}],
            "startup_account": "default"
        }))
        .unwrap();
        merge_backup(backup, &Settings::default(), &mut f, false).unwrap();
        assert_eq!(f.startup_account.as_deref(), Some(local.id.as_str()));
    }

    #[test]
    fn backup_input_is_bounded_even_when_the_source_grows() {
        let limit = super::BACKUP_MAX_BYTES as usize;
        let exact = vec![b'x'; limit];
        assert_eq!(
            super::read_backup_bytes(exact.as_slice())
                .unwrap()
                .unwrap()
                .len(),
            limit
        );
        let mut larger = std::io::Cursor::new(vec![b'x'; limit + 100]);
        assert!(super::read_backup_bytes(&mut larger).unwrap().is_none());
        assert_eq!(larger.position(), super::BACKUP_MAX_BYTES + 1);
    }

    #[test]
    fn backup_neither_exports_nor_changes_chat_summary_approval() {
        let approved = Settings {
            chat_summary_consent: true,
            zoom: 0.9,
            ..Settings::default()
        };
        let exported = backup_settings(&approved).unwrap();
        assert!(exported.get("chat_summary_consent").is_none());
        assert_eq!(exported["zoom"], 0.9);

        for (local, from_file) in [(false, true), (true, false)] {
            let backup: Backup = serde_json::from_value(serde_json::json!({
                "app": "whatRust", "format": 1,
                "settings": {"chat_summary_consent": from_file},
                "accounts": [], "startup_account": null
            }))
            .unwrap();
            let stored = Settings {
                chat_summary_consent: local,
                ..Settings::default()
            };
            let mut accounts = accounts::AccountsFile::default();
            let (restored, _) = merge_backup(backup, &stored, &mut accounts, true).unwrap();
            assert_eq!(restored.chat_summary_consent, local);
        }
    }

    #[test]
    fn backup_merges_local_only_values_from_the_commit_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let old = Settings {
            download_dir: Some("/old".into()),
            ..Settings::default()
        };
        crate::jsonfile::save(&path, &old).unwrap();
        let latest = Settings {
            download_dir: Some("/new".into()),
            custom_icon: true,
            voice_transcribe: true,
            ..old
        };
        crate::jsonfile::save(&path, &latest).unwrap();
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app":"whatRust", "format":1, "settings":{"zoom":0.9},
            "accounts":[], "startup_account":null
        }))
        .unwrap();
        let mut accounts = accounts::AccountsFile::default();
        crate::settings::restore_transaction_at(&path, |stored, save| {
            let (restored, _) = merge_backup(backup, stored, &mut accounts, false)?;
            save(&restored)
        })
        .unwrap();
        let saved: Settings = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved.download_dir.as_deref(), Some("/new"));
        assert!(saved.custom_icon && saved.voice_transcribe);
        assert_eq!(saved.zoom, 0.9);
    }

    #[test]
    fn backup_preserves_missing_fork_settings_and_remaps_account_preferences() {
        let mut f = accounts::AccountsFile::default();
        let stored = Settings {
            voice_transcribe: false,
            standin_enabled: true,
            pause_external_media: false,
            ..Settings::default()
        };
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1, "settings": {"zoom": 0.9},
            "accounts": [], "startup_account": null
        }))
        .unwrap();
        let (restored, _) = merge_backup(backup, &stored, &mut f, true).unwrap();
        assert!(!restored.voice_transcribe);
        assert!(restored.standin_enabled);
        assert!(!restored.pause_external_media);
        assert_eq!(restored.zoom, 0.9);
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1,
            "settings": {"voice_transcribe": true, "pause_external_media": true, "mention_accounts": {"acct-99": {"mentions": true, "sound_file": "mention-alert.acct-99.mp3"}}},
            "accounts": [{"id": "acct-99", "name": "Work", "order": 0}], "startup_account": "acct-99"
        })).unwrap();
        let (restored, added) = merge_backup(backup, &stored, &mut f, true).unwrap();
        assert_eq!(added, 1);
        assert!(restored.voice_transcribe);
        assert!(restored.pause_external_media);
        let id = f
            .accounts
            .iter()
            .find(|a| a.name == "Work")
            .unwrap()
            .id
            .clone();
        assert_eq!(f.startup_account.as_deref(), Some(id.as_str()));
        let prefs = &restored.mention_accounts.unwrap()[&id];
        assert!(prefs.mentions);
        assert!(prefs.sound_file.is_none());
    }

    #[test]
    fn backup_does_not_confuse_new_ids_with_later_source_ids() {
        let mut f = accounts::AccountsFile::default();
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1,
            "settings": {"mention_accounts": {"acct-99": {"mentions": true}, "acct-1": {"direct": true}}},
            "accounts": [
                {"id": "acct-99", "name": "First", "order": 0},
                {"id": "acct-1", "name": "Second", "order": 1},
                {"id": "acct-99", "name": "Duplicate", "order": 2}
            ], "startup_account": "acct-1"
        })).unwrap();
        let (restored, added) = merge_backup(backup, &Settings::default(), &mut f, true).unwrap();
        assert_eq!(added, 2);
        let first = f.accounts.iter().find(|a| a.name == "First").unwrap();
        let second = f.accounts.iter().find(|a| a.name == "Second").unwrap();
        assert_ne!(first.id, second.id);
        assert_eq!(f.startup_account.as_deref(), Some(second.id.as_str()));
        let prefs = restored.mention_accounts.unwrap();
        assert!(prefs[&first.id].mentions);
        assert!(prefs[&second.id].direct);
    }

    #[test]
    fn upstream_backup_keeps_local_per_account_preferences() {
        let mut f = accounts::AccountsFile::default();
        let mut prefs = std::collections::HashMap::new();
        prefs.insert(
            "default".to_string(),
            crate::settings::MentionAccountPrefs {
                mentions: true,
                sound_file: Some("mention-alert.default.mp3".into()),
                ..Default::default()
            },
        );
        let stored = Settings {
            mention_accounts: Some(prefs.clone()),
            ..Settings::default()
        };
        let backup: Backup = serde_json::from_value(serde_json::json!({
            "app": "whatRust", "format": 1, "settings": {},
            "accounts": [{"id": "default", "name": "Home", "order": 0}], "startup_account": null
        }))
        .unwrap();
        let (restored, _) = merge_backup(backup, &stored, &mut f, true).unwrap();
        assert_eq!(restored.mention_accounts, Some(prefs));
    }

    #[test]
    fn backup_from_another_app_is_refused() {
        let mut f = accounts::AccountsFile::default();
        let backup = Backup {
            app: "other".into(),
            format: 1,
            settings: serde_json::to_value(Settings::default()).unwrap(),
            accounts: vec![],
            startup_account: None,
        };
        assert!(merge_backup(backup, &Settings::default(), &mut f, true).is_err());
    }

    #[test]
    fn is_remote_wa_prefix_is_true() {
        assert!(is_remote_label("wa-default"));
    }

    #[test]
    fn is_remote_wa_acct_is_true() {
        assert!(is_remote_label("wa-acct-2"));
    }

    #[test]
    fn is_remote_settings_is_false() {
        assert!(!is_remote_label("settings"));
    }

    /// A top-level invoke key that contains `_` only arrives if the command
    /// opts into snake_case. Tauri's default is camelCase, and a missing
    /// required key rejects the call.
    #[test]
    fn page_scripts_snake_case_keys_match_the_command() {
        let scripts = [
            include_str!("../resources/autoreply.js"),
            include_str!("../resources/bridge.js"),
            include_str!("../resources/integration.js"),
            include_str!("../resources/todo.js"),
            include_str!("../resources/attention.js"),
            include_str!("../resources/transcript-search.js"),
            include_str!("../resources/voice.js"),
            include_str!("../resources/summary.js"),
            include_str!("../resources/mention.js"),
            include_str!("../../settings-ui/lock.js"),
            include_str!("../../settings-ui/main.js"),
            include_str!("../../settings-ui/panel.js"),
            include_str!("../../settings-ui/shell.js"),
            include_str!("../../settings-ui/updates.js"),
        ];
        let rust = [
            include_str!("autoreply.rs"),
            include_str!("commands.rs"),
            include_str!("integration.rs"),
            include_str!("todo.rs"),
            include_str!("attention.rs"),
            include_str!("voice.rs"),
            include_str!("chat_summary.rs"),
            include_str!("mention.rs"),
        ]
        .join("\n");
        let mut found = 0;
        for script in scripts {
            let mut search = 0;
            while let Some(rel) = script[search..].find("invoke(\"") {
                let start = search + rel;
                let after = &script[start + "invoke(\"".len()..];
                let Some(name_len) = after.find('"') else {
                    break;
                };
                let name = &after[..name_len];
                let after_name = &after[name_len + 1..];
                search = start + 8;
                let Some(body) = top_level_object(after_name) else {
                    continue;
                };
                for key in object_key_spans(body) {
                    if !key.contains('_') {
                        continue;
                    }
                    found += 1;
                    let Some(at) = rust.find(&format!("fn {name}(")) else {
                        panic!("{name} is called from a page script but has no command");
                    };
                    let window = &rust[at.saturating_sub(500)..at];
                    assert!(
                        window.contains("rename_all = \"snake_case\""),
                        "{name} is called with {key}"
                    );
                }
            }
        }
        assert!(
            found >= 8,
            "expected the known snake_case calls, found {found}"
        );
    }

    fn top_level_object(after_name: &str) -> Option<&str> {
        let bytes = after_name.as_bytes();
        let mut i = 0;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b',' {
            return None;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'{' {
            return None;
        }
        let mut depth = 0;
        let mut in_str = None;
        let mut escape = false;
        for (offset, byte) in after_name[i..].bytes().enumerate() {
            if let Some(quote) = in_str {
                if escape {
                    escape = false;
                } else if byte == b'\\' {
                    escape = true;
                } else if byte == quote {
                    in_str = None;
                }
                continue;
            }
            match byte {
                b'\'' | b'"' | b'`' => in_str = Some(byte),
                b'{' => depth += 1,
                b'}' => {
                    depth -= 1;
                    if depth == 0 {
                        return Some(&after_name[i + 1..i + offset]);
                    }
                }
                _ => {}
            }
        }
        None
    }

    fn object_key_spans(body: &str) -> Vec<&str> {
        let mut keys = Vec::new();
        let mut depth = 0;
        let mut in_str = None;
        let mut escape = false;
        let mut start = None;
        let bytes = body.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            let byte = bytes[i];
            if let Some(quote) = in_str {
                if escape {
                    escape = false;
                } else if byte == b'\\' {
                    escape = true;
                } else if byte == quote {
                    in_str = None;
                }
                i += 1;
                continue;
            }
            match byte {
                b'\'' | b'"' | b'`' => in_str = Some(byte),
                b'{' | b'(' | b'[' => {
                    depth += 1;
                    start = None;
                }
                b'}' | b')' | b']' => {
                    if depth > 0 {
                        depth -= 1;
                    }
                }
                b':' if depth == 0 => {
                    if let Some(from) = start {
                        let key = body[from..i].trim().trim_matches(|c| c == '"' || c == '\'');
                        if !key.is_empty()
                            && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                        {
                            keys.push(key);
                        }
                    }
                    start = None;
                }
                b',' if depth == 0 => start = None,
                _ if depth == 0 && !byte.is_ascii_whitespace() && start.is_none() => {
                    start = Some(i);
                }
                _ => {}
            }
            i += 1;
        }
        keys
    }
}
