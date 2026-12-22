//! Narrow page adapter API. Never grant account/password management to WhatsApp.
use crate::i18n::tr;
use crate::{accounts, notify};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Webview};
/// Process start, for the "chat list ready" startup timing in the log.
pub static STARTED: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
static FIRST_CHAT_LIST: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[derive(Default)]
pub struct Integration(pub Mutex<HashMap<String, Adapter>>);
#[derive(Clone, Default, Serialize)]
pub struct Adapter {
    pub mounted: bool,
    pub detector: bool,
    /// The chat list (`#pane-side`) is on screen: WhatsApp finished loading.
    pub loaded: bool,
    pub theme: Option<String>,
    #[serde(skip)]
    pub last_signal: Option<Instant>,
    #[serde(skip)]
    pub signals: u32,
}
pub fn local_url(u: &tauri::Url) -> bool {
    matches!(
        (u.scheme(), u.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    )
}
pub fn trusted_local(v: &Webview) -> bool {
    (matches!(v.label(), "settings" | "lock") || v.label().starts_with("shell-"))
        && v.url().is_ok_and(|u| local_url(&u))
}
fn local(v: &Webview, app: &AppHandle) -> Result<(), String> {
    if !trusted_local(v) || !v.url().is_ok_and(|u| local_url(&u)) {
        return Err("forbidden".into());
    }
    crate::lock::require_unlocked(app)
}
pub fn remote(v: &Webview) -> Result<(), String> {
    if !v.label().starts_with("wa-")
        || !v
            .url()
            .is_ok_and(|u| u.scheme() == "https" && u.host_str() == Some("web.whatsapp.com"))
    {
        return Err("forbidden".into());
    }
    Ok(())
}
#[derive(Clone, Serialize)]
pub struct DisplayAccount {
    pub id: String,
    pub name: String,
    pub unread: u32,
    pub detached: bool,
    pub is_default: bool,
}
pub fn display_accounts(app: &AppHandle) -> Vec<DisplayAccount> {
    let f = accounts::load(app);
    let counts = app.state::<accounts::UnreadMap>().lock().unwrap().clone();
    let startup = accounts::startup_account(&f).map(|a| a.id.clone());
    let mut list = f.accounts.clone();
    list.sort_by_key(|a| a.order);
    list.into_iter()
        .map(|a| DisplayAccount {
            id: a.id.clone(),
            name: a.name,
            unread: crate::unread::visible(counts.get(&a.id).copied().unwrap_or(0)),
            detached: cfg!(windows)
                && app
                    .get_webview(&accounts::window_label(&a.id))
                    .is_some_and(|v| v.window().label().starts_with("detached-")),
            is_default: startup.as_deref() == Some(&a.id),
        })
        .collect()
}
#[derive(Serialize)]
pub struct BridgeState {
    pub accounts: Vec<DisplayAccount>,
    pub current_id: String,
    pub native_notifications: bool,
    pub notification_epoch: u64,
    pub notifications_locked: bool,
    pub windows: bool,
}
/// The accounts a page may show: none while the app is locked.
fn shown_accounts(app: &AppHandle) -> Vec<DisplayAccount> {
    if crate::lock::is_unlocked(app) {
        display_accounts(app)
    } else {
        vec![]
    }
}
fn bridge_state(app: &AppHandle, label: &str, accounts: Vec<DisplayAccount>) -> BridgeState {
    BridgeState {
        accounts,
        current_id: accounts::id_from_label(label).unwrap_or("").into(),
        native_notifications: app.state::<notify::Recent>().native_ready(label),
        notification_epoch: app.state::<notify::Recent>().epoch(),
        notifications_locked: !crate::lock::is_unlocked(app),
        windows: cfg!(windows),
    }
}
#[tauri::command]
pub fn integration_state(window: Webview, app: AppHandle) -> Result<BridgeState, String> {
    remote(&window)?;
    Ok(bridge_state(&app, window.label(), shown_accounts(&app)))
}
pub fn broadcast(app: &AppHandle) {
    let accounts = shown_accounts(app);
    for (label, v) in app.webviews() {
        if label.starts_with("wa-") {
            if let Ok(json) = serde_json::to_string(&bridge_state(app, &label, accounts.clone())) {
                let _ = v.eval(format!(
                    "window.__whatrustState && window.__whatrustState({json})"
                ));
            }
        } else if label == "settings" {
            let _ = v.eval("typeof loadAccounts === 'function' && !accountsBusy && loadAccounts()");
        } else if label.starts_with("shell-") {
            let current = crate::sessions::selected(app, v.window().label())
                .and_then(|label| accounts::id_from_label(&label).map(str::to_owned));
            if let Ok(json) = serde_json::to_string(&current) {
                let _ = v.eval(format!("window.refresh && window.refresh({json})"));
            }
        }
    }
}
#[tauri::command(async)]
pub fn report_integration(
    window: Webview,
    app: AppHandle,
    mounted: bool,
    detector: bool,
    loaded: Option<bool>,
    theme: Option<String>,
) -> Result<(), String> {
    let loaded = loaded.unwrap_or(false);
    remote(&window)?;
    app.state::<Integration>()
        .0
        .lock()
        .unwrap()
        .entry(window.label().into())
        .or_default()
        .clone_from(&Adapter {
            mounted,
            detector,
            loaded,
            theme: theme.filter(|t| matches!(t.as_str(), "dark" | "light")),
            last_signal: None,
            signals: 0,
        });
    // Fallback chrome only when the chat list loaded but our controls could not
    // attach; while WhatsApp is still loading the window keeps a single title bar.
    crate::sessions::integration_changed(&app, window.label(), mounted || !loaded);
    crate::dlog::log(&format!(
        "integration: layout completed controls_mounted={mounted} detector={detector}"
    ));
    if loaded && !FIRST_CHAT_LIST.swap(true, std::sync::atomic::Ordering::SeqCst) {
        if let Some(t) = STARTED.get() {
            crate::dlog::log(&format!(
                "startup: first chat list ready after {:.1}s",
                t.elapsed().as_secs_f64()
            ));
        }
    }
    Ok(())
}
#[derive(Deserialize)]
pub struct MessageSignal {
    pub id: String,
    pub active: bool,
    pub muted: Option<bool>,
}
#[tauri::command]
pub fn report_message_signal(
    window: Webview,
    app: AppHandle,
    signal: MessageSignal,
) -> Result<(), String> {
    remote(&window)?;
    if !cfg!(windows) {
        return Ok(());
    }
    if signal.id.is_empty() || signal.id.len() > 180 {
        return Err("invalid signal".into());
    }
    let state = app.state::<Integration>();
    let mut m = state.0.lock().unwrap();
    let a = m.entry(window.label().into()).or_default();
    // Bound abusive/faulty adapters independently of the JavaScript limiter.
    if a.last_signal
        .is_none_or(|t| t.elapsed() > Duration::from_secs(60))
    {
        a.last_signal = Some(Instant::now());
        a.signals = 0;
    }
    if a.signals >= 600 {
        return Ok(());
    }
    a.signals += 1;
    drop(m);
    notify::visual_signal(
        &app,
        window.label(),
        &signal.id,
        signal.active,
        signal.muted,
    );
    Ok(())
}
#[tauri::command]
pub async fn open_app_panel(window: Webview, app: AppHandle) -> Result<(), String> {
    if window.label().starts_with("wa-") {
        remote(&window)?;
    } else {
        local(&window, &app)?;
    }
    if crate::sessions::enabled() {
        crate::sessions::open_panel(&app, Some(window.window().label()))
            .map_err(|e| e.to_string())?;
    } else {
        crate::window::open_settings_window(&app);
    }
    Ok(())
}
#[tauri::command]
pub fn close_app_panel(window: Webview, app: AppHandle) -> Result<(), String> {
    local(&window, &app)?;
    crate::sessions::close_panel(&app);
    Ok(())
}

#[tauri::command]
pub async fn open_media_storage(window: Webview, app: AppHandle, id: String) -> Result<(), String> {
    if window.label() != "settings" {
        return Err("forbidden".into());
    }
    local(&window, &app)?;
    let (label, name) = {
        let _guard = accounts::lock_mutations();
        let account = accounts::load_checked(&app)?
            .accounts
            .into_iter()
            .find(|account| account.id == id)
            .ok_or_else(|| tr("Conta não encontrada").to_string())?;
        let label = accounts::window_label(&account.id);
        if app.get_webview(&label).is_none() {
            crate::window::open_account_window(&app, &account, true).map_err(|e| e.to_string())?;
        }
        (
            label,
            serde_json::to_string(&account.name).map_err(|e| e.to_string())?,
        )
    };
    let account_id = serde_json::to_string(&id).map_err(|e| e.to_string())?;
    let script = format!("window.__whatrustOpenMediaStorage?.({name}, {account_id}) === true");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    while tokio::time::Instant::now() < deadline {
        crate::lock::require_unlocked(&app)?;
        if let Some(view) = app.get_webview(&label).filter(|view| remote(view).is_ok()) {
            let (tx, mut rx) = tokio::sync::mpsc::channel(1);
            let dispatched = view.eval_with_callback(script.clone(), move |value| {
                let _ = tx.try_send(value);
            });
            if dispatched.is_ok()
                && tokio::time::timeout(Duration::from_millis(900), rx.recv())
                    .await
                    .is_ok_and(|value| value.as_deref() == Some("true"))
            {
                if crate::sessions::enabled() {
                    crate::sessions::close_panel(&app);
                }
                crate::window::show_account(&app, &label);
                return Ok(());
            }
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Err(
        tr("Não foi possível abrir a mídia local. Abra a conta do WhatsApp e tente novamente.")
            .to_string(),
    )
}
#[tauri::command]
pub async fn detach_account(window: Webview, app: AppHandle, id: String) -> Result<(), String> {
    local(&window, &app)?;
    let _g = accounts::lock_mutations();
    #[cfg(windows)]
    {
        crate::sessions::detach(&app, &id)?;
        broadcast(&app);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = id;
        Err(tr("Disponível no Windows").into())
    }
}
#[tauri::command]
pub async fn attach_account(window: Webview, app: AppHandle, id: String) -> Result<(), String> {
    local(&window, &app)?;
    let _g = accounts::lock_mutations();
    #[cfg(windows)]
    {
        crate::sessions::attach(&app, &id)?;
        broadcast(&app);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = id;
        Err(tr("Disponível no Windows").into())
    }
}
#[tauri::command(async)]
pub fn reorder_accounts(window: Webview, app: AppHandle, ids: Vec<String>) -> Result<(), String> {
    local(&window, &app)?;
    let _g = accounts::lock_mutations();
    let mut f = accounts::load_checked(&app)?;
    accounts::reorder(&mut f, &ids)?;
    accounts::save(&app, &f).map_err(|e| e.to_string())?;
    broadcast(&app);
    crate::tray::rebuild_menu(&app);
    Ok(())
}
#[derive(Serialize)]
pub struct Diagnostics {
    pub version: String,
    pub accounts: Vec<DisplayAccount>,
    pub adapters: HashMap<String, Adapter>,
    pub native: HashMap<String, bool>,
    pub recent: Vec<notify::Notice>,
    /// False while the activity log is paused.
    pub recording: bool,
}
/// Pause or resume the "Activity this session" log (issue #99). Local settings
/// window only; paused events are dropped, not queued.
#[tauri::command]
pub fn set_activity_recording(
    window: Webview,
    app: AppHandle,
    enabled: bool,
) -> Result<(), String> {
    local(&window, &app)?;
    app.state::<notify::Recent>().set_recording(enabled);
    Ok(())
}
/// Forget the entries already in the "Activity this session" log.
#[tauri::command]
pub fn clear_activity_log(window: Webview, app: AppHandle) -> Result<(), String> {
    local(&window, &app)?;
    app.state::<notify::Recent>().clear_records();
    Ok(())
}
#[tauri::command]
pub fn notification_diagnostics(window: Webview, app: AppHandle) -> Result<Diagnostics, String> {
    local(&window, &app)?;
    let accounts = display_accounts(&app);
    let native = accounts
        .iter()
        .map(|a| {
            (
                a.id.clone(),
                app.state::<notify::Recent>()
                    .native_ready(&accounts::window_label(&a.id)),
            )
        })
        .collect();
    Ok(Diagnostics {
        version: app.package_info().version.to_string(),
        accounts,
        adapters: app.state::<Integration>().0.lock().unwrap().clone(),
        native,
        recent: app.state::<notify::Recent>().records(),
        recording: app.state::<notify::Recent>().recording(),
    })
}
#[tauri::command]
pub fn test_notification(window: Webview, app: AppHandle) -> Result<String, String> {
    local(&window, &app)?;
    if !crate::settings::load(&app).notifications {
        return Err(tr("Ative as notificações antes do teste.").into());
    }
    let label = app
        .state::<accounts::ActiveAccount>()
        .lock()
        .unwrap()
        .clone();
    notify::from_account(
        &app,
        &label,
        tr("Teste do whatRust").as_ref(),
        tr("Se você está vendo este aviso, o Windows exibiu o teste.").as_ref(),
        None,
        notify::Source::Test,
    );
    Ok(tr("Teste solicitado. Confira o banner e a central do Windows; aceitação não confirma exibição.").into_owned())
}
/// System Settings URL for one allowlisted permission pane.
/// `macos_major` chooses the Monterey URLs (12) or the Ventura-and-later
/// extension URLs (13+). The bundle id is appended to the notifications pane
/// only when it is a plain reverse-DNS token, so a caller cannot inject a URL.
#[cfg_attr(all(not(test), not(target_os = "macos")), allow(dead_code))]
fn settings_pane_url(pane: &str, macos_major: i64, bundle_id: &str) -> Result<String, String> {
    let modern = macos_major >= 13;
    let privacy = |anchor: &str| {
        if modern {
            format!(
                "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?{anchor}"
            )
        } else {
            format!("x-apple.systempreferences:com.apple.preference.security?{anchor}")
        }
    };
    let url = match pane {
        "notifications" => {
            let mut url = if modern {
                String::from("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
            } else {
                String::from("x-apple.systempreferences:com.apple.preference.notifications")
            };
            if modern && safe_bundle_id(bundle_id) {
                url.push_str("?id=");
                url.push_str(bundle_id);
            }
            url
        }
        // Monterey keeps Do Not Disturb inside Notifications.
        "focus" if !modern => {
            String::from("x-apple.systempreferences:com.apple.preference.notifications")
        }
        "focus" => String::from("x-apple.systempreferences:com.apple.Focus-Settings.extension"),
        "camera" => privacy("Privacy_Camera"),
        "microphone" => privacy("Privacy_Microphone"),
        "automation" => privacy("Privacy_Automation"),
        // System audio joined Screen Recording in macOS 14.
        "audio" if macos_major >= 14 => privacy("Privacy_AudioCapture"),
        "audio" => privacy("Privacy_ScreenCapture"),
        _ => return Err(tr("Não foi possível abrir os Ajustes do Sistema").into()),
    };
    Ok(url)
}

#[cfg_attr(all(not(test), not(target_os = "macos")), allow(dead_code))]
fn safe_bundle_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        && id.contains('.')
}

#[tauri::command]
pub fn open_notification_settings(
    window: Webview,
    app: AppHandle,
    pane: Option<String>,
) -> Result<(), String> {
    local(&window, &app)?;
    #[cfg(windows)]
    {
        let _ = pane;
        use windows::core::w;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                w!("ms-settings:notifications"),
                None,
                None,
                SW_SHOWNORMAL,
            )
        };
        if result.0 as isize <= 32 {
            return Err(tr("Não foi possível abrir as configurações do Windows").into());
        }
    }
    #[cfg(target_os = "macos")]
    {
        let pane = pane.as_deref().unwrap_or("");
        let major = objc2_foundation::NSProcessInfo::processInfo()
            .operatingSystemVersion()
            .majorVersion;
        let url = settings_pane_url(pane, major as i64, &app.config().identifier)?;
        let status = std::process::Command::new("/usr/bin/open")
            .arg(&url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|_| String::from(tr("Não foi possível abrir os Ajustes do Sistema")))?;
        if !status.success() {
            return Err(tr("Não foi possível abrir os Ajustes do Sistema").into());
        }
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = (pane, &app);
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_origin_allowlist_is_exact() {
        for u in [
            "http://tauri.localhost/index.html",
            "tauri://localhost/index.html",
        ] {
            assert!(local_url(&u.parse().unwrap()));
        }
        for u in [
            "https://web.whatsapp.com",
            "http://localhost:8080",
            "https://tauri.localhost.evil.test",
        ] {
            assert!(!local_url(&u.parse().unwrap()));
        }
    }

    #[test]
    fn settings_panes_use_versioned_urls_and_reject_unknown_ids() {
        let bundle = "com.karem.whatrust";
        assert_eq!(
            settings_pane_url("camera", 12, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Camera"
        );
        assert_eq!(
            settings_pane_url("microphone", 13, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone"
        );
        assert_eq!(
            settings_pane_url("automation", 14, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Automation"
        );
        assert_eq!(
            settings_pane_url("audio", 13, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture"
        );
        assert_eq!(
            settings_pane_url("audio", 14, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_AudioCapture"
        );
        assert_eq!(
            settings_pane_url("audio", 12, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        );
        assert_eq!(
            settings_pane_url("focus", 12, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.preference.notifications"
        );
        assert_eq!(
            settings_pane_url("focus", 15, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.Focus-Settings.extension"
        );
        assert_eq!(
            settings_pane_url("notifications", 12, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.preference.notifications"
        );
        assert_eq!(
            settings_pane_url("notifications", 14, bundle).unwrap(),
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=com.karem.whatrust"
        );
        assert_eq!(
            settings_pane_url("notifications", 14, "com.karem.whatrust?Privacy_Camera").unwrap(),
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension"
        );
        assert_eq!(
            settings_pane_url("notifications", 14, "https://evil.test").unwrap(),
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension"
        );
        assert!(settings_pane_url("notifications&x=1", 14, bundle).is_err());
        assert!(settings_pane_url("https://evil.test", 14, bundle).is_err());
    }
}
