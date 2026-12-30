use crate::i18n::{tr, trf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex, MutexGuard,
};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

/// Runtime lock state. `unlocked == false` means the app is locked.
pub struct LockState {
    pub unlocked: Mutex<bool>,
    /// Labels of windows hidden by `lock_now`, to re-show on `unlock`.
    pub hidden: Mutex<Vec<String>>,
    prompt_requested: AtomicBool,
    generation: AtomicU64,
}

impl LockState {
    pub fn new(unlocked: bool) -> Self {
        Self {
            unlocked: Mutex::new(unlocked),
            hidden: Mutex::new(Vec::new()),
            prompt_requested: AtomicBool::new(false),
            generation: AtomicU64::new(0),
        }
    }

    fn generation_if_unlocked(&self) -> Result<u64, String> {
        let unlocked = guard(&self.unlocked);
        if !*unlocked {
            return Err("locked".into());
        }
        Ok(self.generation.load(Ordering::SeqCst))
    }

    fn mark_locked(&self) -> bool {
        let mut unlocked = guard(&self.unlocked);
        if !*unlocked {
            return false;
        }
        *unlocked = false;
        self.generation.fetch_add(1, Ordering::SeqCst);
        true
    }
}

/// Lock a mutex, recovering the data if another thread panicked while holding
/// it. Release builds use `panic = "abort"`, so a poisoned lock must never turn
/// into a second crash.
pub fn guard<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// Delay after `failures` consecutive wrong passwords: free for the first
/// three, then 2s doubling up to a minute.
pub fn throttle_delay(failures: u32) -> Duration {
    if failures < 3 {
        return Duration::ZERO;
    }
    Duration::from_secs((1u64 << (failures - 2).min(6)).min(60))
}

/// Brute-force limiter for the lock screen. Lives in memory only: restarting the
/// app resets it, which still leaves each attempt costing an Argon2 hash.
#[derive(Default)]
pub struct UnlockThrottle {
    failures: u32,
    blocked_until: Option<Instant>,
}

impl UnlockThrottle {
    /// `Err(seconds_left)` while attempts are blocked.
    pub fn check(&self, now: Instant) -> Result<(), u64> {
        match self.blocked_until {
            Some(t) if t > now => Err((t - now).as_secs() + 1),
            _ => Ok(()),
        }
    }

    pub fn record_failure(&mut self, now: Instant) {
        self.failures = self.failures.saturating_add(1);
        let d = throttle_delay(self.failures);
        self.blocked_until = (!d.is_zero()).then(|| now + d);
    }

    pub fn record_success(&mut self) {
        *self = Self::default();
    }
}

pub static THROTTLE: Mutex<Option<UnlockThrottle>> = Mutex::new(None);

pub const MIN_PASSWORD_LEN: usize = 6;

/// Shared validation for choosing a new app-lock password.
pub fn validate_new_password(new: &str, confirm: &str) -> Result<(), String> {
    if new != confirm {
        return Err(tr("As senhas não coincidem.").into());
    }
    if new.chars().count() < MIN_PASSWORD_LEN {
        return Err(trf(
            "A senha deve ter pelo menos {0} caracteres.",
            &[&MIN_PASSWORD_LEN],
        ));
    }
    Ok(())
}

/// Whether a window label should be hidden behind the lock screen. Pure, unit-tested.
/// The lock window itself is never hidden. Mention popups are parked by
/// `mention::on_lock` instead, so unlocking does not uncover a stale card.
pub fn should_hide(label: &str) -> bool {
    label != "lock"
        && (label.starts_with("wa-")
            || label == "settings"
            || label == "main"
            || crate::window::is_call_popout_window(label)
            || label.starts_with("detached-"))
}

/// Pure predicate behind the lock-window IPC guard.
pub fn is_lock_label(label: &str) -> bool {
    label == "lock"
}

pub fn is_lock_window(window: &tauri::Webview) -> bool {
    is_lock_label(window.label()) && crate::integration::trusted_local(window)
}

/// Read the current unlocked flag. Defaults to `true` (unlocked) when the state is
/// not yet managed, so nothing is accidentally gated before setup runs.
pub fn is_unlocked(app: &AppHandle) -> bool {
    app.try_state::<LockState>()
        .map(|s| *guard(&s.unlocked))
        .unwrap_or(true)
}

/// IPC guard for sensitive commands.
pub fn require_unlocked(app: &AppHandle) -> Result<(), String> {
    if is_unlocked(app) {
        Ok(())
    } else {
        Err("locked".into())
    }
}

/// Identify the unlocked session that authorized an asynchronous operation.
pub fn unlocked_generation(app: &AppHandle) -> Result<u64, String> {
    app.try_state::<LockState>()
        .map(|state| state.generation_if_unlocked())
        .unwrap_or(Ok(0))
}

pub fn require_generation(app: &AppHandle, generation: u64) -> Result<(), String> {
    if unlocked_generation(app)? == generation {
        Ok(())
    } else {
        Err("locked".into())
    }
}

/// Document-start value for account pages. Init scripts are fixed when the
/// webview is built and run again on every reload, so they must not capture the
/// lock state of that moment. Pages start locked until `lock_state_script`
/// delivers the current state.
pub(crate) const INITIAL_LOCK_SCRIPT: &str = "window.__whatrustLocked=true;";

/// Tell an account page the lock state and let its features react.
pub(crate) fn lock_state_script(locked: bool) -> String {
    format!(
        "window.__whatrustLocked={locked};window.__wrAutoTranslateLockChanged?.();window.__wrChatSummaryLockChanged?.();window.__wrMediaStorageLockChanged?.();window.__wrMessageActionsLockChanged?.();window.__wrBookmarksLockChanged?.();window.__wrNewsLockChanged?.();window.__wrScheduleDeliveryRefresh?.();window.__wrScheduleChanged?.();window.__whatrustAttentionRefresh?.();window.__wrSyncRefresh?.()"
    )
}

fn sync_scheduled_lock(app: &AppHandle, locked: bool) {
    crate::scheduled_messages::wake(app);
    let script = lock_state_script(locked);
    for (label, view) in app.webviews() {
        if crate::accounts::id_from_label(&label).is_some() {
            let _ = view.eval(&script);
        }
    }
}

/// Lock the app: mark locked, hide every user-facing window (recording which were
/// visible), and show the lock screen.
pub fn lock_now(app: &AppHandle) {
    lock_with_prompt(app, true);
}
pub fn lock_on_hide(app: &AppHandle) {
    lock_with_prompt(app, false);
}
fn lock_with_prompt(app: &AppHandle, prompt: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || lock_on_main(&handle, prompt));
}
fn lock_on_main(app: &AppHandle, prompt: bool) {
    let state = match app.try_state::<LockState>() {
        Some(s) => s,
        None => return, // not yet set up — bail
    };
    if !prompt {
        state.prompt_requested.store(false, Ordering::SeqCst);
        if let Some(w) = app.get_window("lock") {
            let _ = w.hide();
        }
    }
    // Idempotent: if already locked, just ensure the lock screen is up — do NOT
    // re-hide windows or clobber the recorded `hidden` list (which unlock restores).
    if !state.mark_locked() {
        if prompt {
            show_lock_window(app);
        }
        return;
    }
    // The page has to learn it is locked before popup waiters are failed and
    // their windows destroyed. A send already handed to WhatsApp then reports
    // "could not confirm" instead of a hard failure that invites a duplicate.
    sync_scheduled_lock(app, true);
    crate::notify::on_lock(app);
    crate::todo::on_lock(app);
    crate::attention::on_lock(app);
    crate::mention::on_lock(app);
    // A locked app must not keep other apps paused or muted.
    crate::media_interruption::cancel_pending();
    for (label, view) in app.webviews() {
        if label.starts_with("wa-") {
            let _ = view.eval("window.__whatrustCloseTranscriptSearch?.()");
        }
    }
    crate::integration::broadcast(app);
    crate::voice::push_prefs(app, &crate::settings::load(app));
    let mut hidden = Vec::new();
    for (label, w) in app.windows() {
        if crate::window::is_video_popout_window(&label)
            || crate::window::is_news_popout_window(&label)
        {
            let _ = w.destroy();
            continue;
        }
        if should_hide(&label) && w.is_visible().unwrap_or(false) {
            let _ = w.hide();
            if crate::sessions::enabled() && !crate::window::is_call_popout_window(&label) {
                crate::sessions::layout(app, &label);
            }
            hidden.push(label);
        }
    }
    *guard(&state.hidden) = hidden;
    if prompt {
        show_lock_window(app);
    }
}

/// Unlock the app: mark unlocked, destroy the lock window, and restore the windows
/// that were visible when we locked (or fall back to the active account). In
/// menu-bar mode a dismissed panel was never visible, so unlocking leaves the
/// app in its normal state: no window, the menu bar waits for the tray.
pub fn unlock(app: &AppHandle) {
    // Password IPC may execute inside this very WebView's callback. Always
    // return from that callback before destroying its WebView2 controller.
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ui = handle.clone();
        let _ = handle.run_on_main_thread(move || unlock_on_main(&ui));
    });
}

fn unlock_on_main(app: &AppHandle) {
    let state = match app.try_state::<LockState>() {
        Some(s) => s,
        None => return, // not yet set up — bail
    };
    state.prompt_requested.store(false, Ordering::SeqCst);
    crate::notify::on_unlock(app);
    *guard(&state.unlocked) = true;
    #[cfg(windows)]
    crate::transcription_setup::schedule_offer(app);
    sync_scheduled_lock(app, false);
    crate::todo::on_unlock(app);
    crate::voice::push_prefs(app, &crate::settings::load(app));
    if let Some(w) = app.get_webview_window("lock") {
        let _ = w.destroy();
    }
    let hidden = std::mem::take(&mut *guard(&state.hidden));
    let unreadable =
        crate::settings::load_checked(app).is_err() || crate::accounts::load_checked(app).is_err();
    // Windows hidden by the lock come back even when a saved file is unreadable.
    for label in &hidden {
        // A menu-bar window goes back to how it was: presented panel or dismissed.
        #[cfg(target_os = "macos")]
        if crate::menubar::restore_after_lock(app, label) {
            continue;
        }
        if let Some(w) = app.get_window(label) {
            let _ = w.show();
            if crate::sessions::enabled() && !crate::window::is_call_popout_window(label) {
                crate::sessions::layout(app, label);
            }
        }
    }
    if unreadable {
        crate::window::open_settings_window(app);
        return;
    }
    if hidden.is_empty() {
        // A dismissed menu-bar panel (or a launch straight into locked
        // menu-bar mode) must not pop open on unlock; the tray icon is the
        // app's entry point there.
        #[cfg(target_os = "macos")]
        if crate::menubar::enabled(app) {
            return;
        }
        crate::window::show_active(app);
    }
    if crate::sessions::enabled() {
        crate::sessions::restore_pending(app);
    }
    crate::integration::broadcast(app);
    crate::mention::on_unlock(app);
    // Unread counts kept updating while locked but were not shown. Paint the
    // tray now so it reflects what arrived during the lock.
    let total = {
        let state = app.state::<crate::accounts::UnreadMap>();
        let map = guard(&state);
        crate::accounts::aggregate_unread(&map)
    };
    crate::tray::update_badge(app, total);
    crate::tray::rebuild_menu(app);
}

/// Create-or-show the dedicated lock window. `content_protected` blocks screen
/// capture of the lock screen; `prevent_close` while locked stops the X from
/// relaunching into an unlocked state.
pub fn show_lock_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<LockState>() {
        state.prompt_requested.store(true, Ordering::SeqCst);
    }
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        static CREATE: Mutex<()> = Mutex::new(());
        let _guard = CREATE.lock().unwrap_or_else(|e| e.into_inner());
        if !is_unlocked(&app)
            && app
                .state::<LockState>()
                .prompt_requested
                .load(Ordering::SeqCst)
        {
            show_lock_window_inner(&app);
        }
    });
}

fn show_lock_window_inner(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("lock") {
        crate::window::ensure_webview_on_screen(app, &w);
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    let built = WebviewWindowBuilder::new(app, "lock", WebviewUrl::App("lock.html".into()))
        // Same WebView2 user-data folder as the default account, so the browser
        // arguments have to match or the second environment fails to start.
        .additional_browser_args(crate::window::WEBVIEW2_SYNC_ARGS)
        .initialization_script(crate::i18n::init_script())
        .title(tr("whatRust — Bloqueado"))
        .inner_size(420.0, 540.0)
        .resizable(false)
        .decorations(false)
        .always_on_top(true)
        .content_protected(true)
        .center()
        .focused(true)
        .build();

    if let Ok(win) = built {
        crate::window::ensure_webview_on_screen(app, &win);
        crate::window::recheck_on_screen_later(app.clone(), "lock".to_string());
        crate::appicon::set_taskbar_icon(&win.as_ref().window(), &crate::appicon::current(app));
        // Unlock can race a queued window creation; never leave a stale lock
        // screen on top after authentication has already succeeded.
        if is_unlocked(app)
            || !app
                .state::<LockState>()
                .prompt_requested
                .load(Ordering::SeqCst)
        {
            let _ = win.destroy();
            return;
        }
        let app_handle = app.clone();
        win.on_window_event(move |event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !is_unlocked(&app_handle) {
                    api.prevent_close();
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_generation_invalidates_work_across_lock_and_unlock() {
        let state = LockState::new(true);
        let initial = state.generation_if_unlocked().unwrap();
        assert!(state.mark_locked());
        assert!(state.generation_if_unlocked().is_err());
        assert!(!state.mark_locked(), "relocking is idempotent");
        *guard(&state.unlocked) = true;
        assert_ne!(state.generation_if_unlocked().unwrap(), initial);
    }

    #[test]
    fn pages_start_locked_and_receive_the_current_state() {
        assert_eq!(INITIAL_LOCK_SCRIPT, "window.__whatrustLocked=true;");
        for locked in [true, false] {
            let script = lock_state_script(locked);
            assert!(script.starts_with(&format!("window.__whatrustLocked={locked};")));
            assert!(script.contains("window.__wrScheduleDeliveryRefresh?.()"));
        }
    }

    #[test]
    fn should_hide_covers_accounts_and_settings() {
        assert!(should_hide("wa-default"));
        assert!(should_hide("wa-acct-3"));
        assert!(should_hide("settings"));
        assert!(should_hide("call-popout-1"));
        assert!(!should_hide("mention-1"));
    }

    #[test]
    fn should_hide_never_hides_the_lock_window() {
        assert!(!should_hide("lock"));
        assert!(!should_hide("some-future-internal-panel"));
    }

    #[test]
    fn throttle_delay_grows_then_caps() {
        assert_eq!(throttle_delay(0), Duration::ZERO);
        assert_eq!(throttle_delay(2), Duration::ZERO);
        assert_eq!(throttle_delay(3), Duration::from_secs(2));
        assert_eq!(throttle_delay(4), Duration::from_secs(4));
        assert_eq!(throttle_delay(50), Duration::from_secs(60));
    }

    #[test]
    fn throttle_blocks_after_repeated_failures_and_resets() {
        let t0 = Instant::now();
        let mut t = UnlockThrottle::default();
        for _ in 0..2 {
            t.record_failure(t0);
            assert!(t.check(t0).is_ok());
        }
        t.record_failure(t0);
        assert!(t.check(t0).is_err());
        assert!(t.check(t0 + Duration::from_secs(5)).is_ok());
        t.record_success();
        assert!(t.check(t0).is_ok());
    }

    #[test]
    fn password_validation() {
        assert!(validate_new_password("abcdef", "abcdef").is_ok());
        assert!(validate_new_password("abcdef", "abcdeg").is_err());
        assert!(validate_new_password("abc", "abc").is_err());
    }

    #[test]
    fn is_lock_label_matches_only_lock() {
        assert!(is_lock_label("lock"));
        assert!(!is_lock_label("settings"));
        assert!(!is_lock_label("wa-default"));
    }
}
