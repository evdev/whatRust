//! Scheduling, status and UI plumbing around the update engine (`updater.rs`):
//! a background check shortly after start and then every six hours, a native
//! notification and a tray item when a newer release exists, optional automatic
//! installation, and the status the Settings → Updates page shows.
//!
//! Two switches in Settings control it: "Check for updates automatically" (on
//! by default) and "Install updates automatically" (on by default, but it only
//! acts where no password is needed: AppImages are replaced in place; macOS
//! updates and Windows installers are downloaded and verified in the background
//! and applied when the user clicks "Restart and install").
//!
//! The default feed and assets come from GitHub Releases, through the proxy
//! chosen in Settings → Network. An explicit feed override can use other URLs.

use crate::i18n::{tr, trf};
use crate::updater::{self, AssetKind, Kind, Method, Outcome, Relaunch, Release, Staged};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

const FIRST_CHECK_DELAY: Duration = Duration::from_secs(60);
/// With `WHATRUST_UPDATE_FEED` set (tests, local end-to-end runs) nobody waits a minute.
const FIRST_CHECK_DELAY_OVERRIDDEN: Duration = Duration::from_secs(3);
const CHECK_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
const TICK: Duration = Duration::from_secs(5 * 60);

// ---- persisted bookkeeping --------------------------------------------------------------------

/// Small file next to `settings.json`, kept apart so a settings save from the UI can
/// never overwrite it.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
struct Persisted {
    last_check_ms: i64,
    /// the newest version the user was already told about
    notified: String,
    /// A verified update waiting for "Restart and install". Kept on disk so a
    /// quit, crash, or logout does not silently discard a downloaded update.
    staged: Option<PersistedStaged>,
}

/// The on-disk form of a staged update. The path is re-hashed before it is
/// used, so a file swapped on disk cannot be installed unverified.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedStaged {
    path: String,
    name: String,
    kind: String,
    cleanup: Option<String>,
    version: String,
    release: String,
}

fn state_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    app.path()
        .app_config_dir()
        .ok()
        .map(|d| d.join("update-state.json"))
}

fn load_persisted(app: &AppHandle) -> Persisted {
    load_persisted_at(state_path(app).as_deref())
}

fn load_persisted_at(path: Option<&std::path::Path>) -> Persisted {
    use crate::jsonfile::Loaded;
    let Some(p) = path else {
        return Persisted::default();
    };
    match crate::jsonfile::read::<Persisted>(p) {
        Loaded::Ok(s) | Loaded::Recovered(s) => s,
        _ => Persisted::default(),
    }
}

fn edit_persisted_at<R>(
    path: Option<&std::path::Path>,
    edit: impl FnOnce(&mut Persisted) -> R,
) -> R {
    static PERSISTED_LOCK: Mutex<()> = Mutex::new(());
    let _guard = crate::lock::guard(&PERSISTED_LOCK);
    let mut state = load_persisted_at(path);
    let result = edit(&mut state);
    if let Some(p) = path {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = crate::jsonfile::save(p, &state);
    }
    result
}

/// Remember a verified update so it survives a quit or crash before install.
fn remember_staged(app: &AppHandle, staged: &Staged, rel: &Release) {
    let record = PersistedStaged {
        path: staged.path.display().to_string(),
        name: staged.name.clone(),
        kind: staged.kind.id().to_string(),
        cleanup: staged.cleanup.as_ref().map(|p| p.display().to_string()),
        version: rel.version.to_string(),
        release: serde_json::to_string(rel).unwrap_or_default(),
    };
    edit_persisted_at(state_path(app).as_deref(), |state| {
        state.staged = Some(record);
    });
}

fn forget_staged(app: &AppHandle) {
    edit_persisted_at(state_path(app).as_deref(), |state| {
        state.staged = None;
    });
}

impl PersistedStaged {
    fn staged(&self) -> Staged {
        Staged {
            path: std::path::PathBuf::from(&self.path),
            name: self.name.clone(),
            kind: AssetKind::from_id(&self.kind).unwrap_or(AssetKind::MacTar),
            cleanup: self.cleanup.as_ref().map(std::path::PathBuf::from),
        }
    }
}

/// What to do with a record left by a previous run.
enum Judged {
    Offer(Box<Release>),
    Discard,
    /// could not be verified now: neither offer nor delete it
    Keep,
}

/// `latest` is what a check in this run already found, if any.
fn judge_staged(
    record: &PersistedStaged,
    current: &semver::Version,
    latest: Option<&semver::Version>,
    net: Result<updater::Net, updater::UErr>,
) -> Judged {
    let Some(kind) = AssetKind::from_id(&record.kind) else {
        return Judged::Discard;
    };
    let Ok(rel) = serde_json::from_str::<Release>(&record.release) else {
        return Judged::Discard;
    };
    // The copy may have been updated by other means since this was staged
    // (offering an older archive would be a downgrade), or a newer release
    // may have replaced it.
    if rel.version <= *current || latest.is_some_and(|v| *v > rel.version) {
        return Judged::Discard;
    }
    let path = std::path::Path::new(&record.path);
    if !path.is_file() {
        return Judged::Discard;
    }
    let Ok(net) = net else {
        return Judged::Keep;
    };
    match updater::verify_staged(&rel, path, &record.name, kind, &net) {
        updater::StagedCheck::Verified => Judged::Offer(Box::new(rel)),
        updater::StagedCheck::Rejected => Judged::Discard,
        updater::StagedCheck::Unverified => Judged::Keep,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Restore {
    Done,
    /// offline, bad proxy or updater busy: try again later
    Later,
}

/// Restore a staged update recorded by a previous run. The file is re-hashed
/// against the release's `SHA256SUMS` before it is offered again. Uses the
/// network, so it must not run on the main thread.
fn restore_staged(app: &AppHandle) -> Restore {
    let Some(record) = load_persisted(app).staged else {
        return Restore::Done;
    };
    if let Some(dir) = &record.cleanup {
        updater::adopt_private(std::path::Path::new(dir));
    }
    // Holding BUSY keeps an install from replacing the record meanwhile.
    if BUSY.swap(true, Ordering::SeqCst) {
        return Restore::Later;
    }
    let result = restore_claimed(app);
    BUSY.store(false, Ordering::SeqCst);
    publish(app);
    result
}

fn restore_claimed(app: &AppHandle) -> Restore {
    let Some(record) = load_persisted(app).staged else {
        return Restore::Done;
    };
    let (state, latest) = {
        let s = crate::lock::guard(status());
        (s.state, s.latest.as_ref().map(|r| r.version.clone()))
    };
    if matches!(state, "staged" | "ready" | "handoff") {
        return Restore::Done;
    }
    let net = updater::Net::from_settings(&crate::settings::load(app));
    match judge_staged(&record, &updater::current_version(), latest.as_ref(), net) {
        Judged::Offer(rel) => {
            set(|s| {
                s.state = "staged";
                s.error.clear();
                s.staged = Some(record.staged());
                s.latest = Some(*rel);
            });
            Restore::Done
        }
        Judged::Discard => {
            record.staged().discard();
            forget_staged(app);
            Restore::Done
        }
        Judged::Keep => Restore::Later,
    }
}

/// A new download replaces whatever an earlier run left waiting.
fn drop_superseded(app: &AppHandle, new: &Staged) {
    let old = edit_persisted_at(state_path(app).as_deref(), |state| {
        state
            .staged
            .take_if(|r| std::path::Path::new(&r.path) != new.path)
    });
    if let Some(old) = old {
        old.staged().discard();
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---- shared state -----------------------------------------------------------------------------

#[derive(Default)]
struct Status {
    /// idle | checking | current | available | downloading | staged | installing | ready | handoff | opened | error
    state: &'static str,
    latest: Option<Release>,
    received: u64,
    total: u64,
    error: String,
    restart: Option<Relaunch>,
    staged: Option<Staged>,
    /// a file saved for the user (Flatpak bundle, disk image, .deb without pkexec)
    opened: String,
    note: String,
}

fn status() -> &'static Mutex<Status> {
    static S: OnceLock<Mutex<Status>> = OnceLock::new();
    S.get_or_init(|| {
        Mutex::new(Status {
            state: "idle",
            ..Default::default()
        })
    })
}

fn set(f: impl FnOnce(&mut Status)) {
    f(&mut crate::lock::guard(status()));
}

static BUSY: AtomicBool = AtomicBool::new(false);

/// How this copy was installed (decided once; a package upgrade replaces the
/// executable on disk, so it must not be re-detected later).
pub fn method() -> &'static Method {
    static M: OnceLock<Method> = OnceLock::new();
    M.get_or_init(|| updater::detect(&updater::Env::current()))
}

/// The version of a newer release that was found, if any.
pub fn available_version() -> Option<String> {
    let s = crate::lock::guard(status());
    match s.state {
        "available" | "downloading" | "staged" | "error" => s
            .latest
            .as_ref()
            .filter(|r| r.version > updater::current_version())
            .map(|r| r.version.to_string()),
        _ => None,
    }
}

fn downloads_dir(app: &AppHandle) -> std::path::PathBuf {
    let s = crate::settings::load(app);
    crate::downloads::configured_dir(s.download_dir.as_deref())
        .or_else(|| app.path().download_dir().ok())
        .unwrap_or_else(std::env::temp_dir)
}

// ---- status for the Updates page ----------------------------------------------------------------

pub fn status_json(app: &AppHandle) -> Value {
    let p = load_persisted(app);
    let m = method();
    let s = crate::lock::guard(status());
    let planned = s
        .latest
        .as_ref()
        .and_then(|r| updater::plan(m, r, updater::Arch::current(), std::path::Path::new("")).ok());
    json!({
        "current": env!("CARGO_PKG_VERSION"),
        "state": s.state,
        "newer": s.latest.as_ref().is_some_and(|r| r.version > updater::current_version()),
        "sameVersion": s.latest.as_ref().is_some_and(|r| r.version == updater::current_version()),
        "latest": s.latest.as_ref().map(|r| json!({
            "version": r.version.to_string(),
            "name": r.name,
            "notes": r.notes,
            "url": r.url,
            "published": r.published,
        })),
        "received": s.received,
        "total": s.total,
        "error": s.error,
        "restart": s.restart.is_some(),
        "staged": s.staged.is_some(),
        "opened": s.opened,
        "note": s.note,
        "lastCheck": p.last_check_ms,
        "method": {
            "id": m.id(),
            "label": m.label(),
            "canInstall": m.asset_kind(true).is_some(),
            "assetAvailable": s.latest.is_none() || planned.is_some(),
            "opensDiskImage": planned.as_ref().is_some_and(|p| p.kind == updater::AssetKind::MacDmg),
            "needsPassword": m.needs_password(),
            "autoInstall": m.auto_install_default(),
            "howTo": m.how_to(),
            "flatpakCommand": if matches!(m, Method::Flatpak) { updater::flatpak_command() } else { String::new() },
        },
        "releasesUrl": format!("https://github.com/{}/releases", updater::REPO),
    })
}

/// Tell the Updates page (and the tray) that something changed.
fn publish(app: &AppHandle) {
    let _ = app.emit("whatrust-update-status", status_json(app));
    let a = app.clone();
    let _ = app.run_on_main_thread(move || crate::tray::rebuild_menu(&a));
}

fn record_check_error(s: &mut Status, e: updater::UErr) {
    s.state = "error";
    if e.kind == Kind::NoAsset {
        s.latest = None;
    }
    s.error = e.msg;
}

// ---- checking -----------------------------------------------------------------------------------

/// Distinguish a deferred check from an attempted check that failed.
enum CheckResult {
    Busy,
    Finished(Option<Release>),
}

/// Ask GitHub for the newest release. Returns it only if the check succeeds.
fn check(app: &AppHandle) -> CheckResult {
    if BUSY.swap(true, Ordering::SeqCst) {
        return CheckResult::Busy;
    }
    let keep = crate::lock::guard(status()).state;
    let busy_with_install = matches!(keep, "downloading" | "staged" | "ready" | "handoff");
    set(|s| {
        if !busy_with_install {
            s.state = "checking";
            s.error.clear();
        }
    });
    publish(app);
    let result = crate::updater::Net::from_settings(&crate::settings::load(app))
        .and_then(|net| updater::fetch_latest(&net));
    let mut found = None;
    match result {
        Ok(rel) => {
            let newer = rel.version > updater::current_version();
            crate::dlog::log(&format!(
                "update: check ok, latest {} ({})",
                rel.version,
                if newer { "newer" } else { "current" }
            ));
            found = Some(rel.clone());
            set(|s| {
                if !busy_with_install {
                    s.state = if newer { "available" } else { "current" };
                    s.latest = Some(rel);
                }
            });
        }
        Err(e) => {
            crate::dlog::log(&format!("update: check failed ({:?})", e.kind));
            set(|s| {
                if !busy_with_install {
                    record_check_error(s, e);
                }
            });
        }
    }
    edit_persisted_at(state_path(app).as_deref(), |p| p.last_check_ms = now_ms());
    BUSY.store(false, Ordering::SeqCst);
    publish(app);
    CheckResult::Finished(found)
}

/// Tell the user once per version.
fn announce(app: &AppHandle, rel: &Release) {
    let newly_notified = edit_persisted_at(state_path(app).as_deref(), |p| {
        let version = rel.version.to_string();
        if p.notified == version {
            false
        } else {
            p.notified = version;
            true
        }
    });
    if !newly_notified {
        return;
    }
    crate::notify::show_update(
        app,
        &trf("whatRust {0} está disponível", &[&rel.version]),
        &tr("Abra Configurações → Atualizações para ver as novidades e instalar."),
    );
}

/// "Check now": runs on its own thread.
pub fn check_now(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        if let CheckResult::Finished(Some(rel)) = check(&app) {
            if rel.version > updater::current_version() {
                announce(&app, &rel);
            }
        }
    });
}

// ---- installing ---------------------------------------------------------------------------------

fn quit(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    crate::menubar::restore_all(app);
    app.exit(0);
}

fn fail(app: &AppHandle, e: updater::UErr) {
    crate::dlog::log(&format!("update: install failed ({:?})", e.kind));
    set(|s| {
        s.state = if e.kind == Kind::Cancelled {
            "available"
        } else {
            "error"
        };
        s.error = e.msg;
        s.staged = None;
    });
    BUSY.store(false, Ordering::SeqCst);
    publish(app);
}

fn finish(app: &AppHandle, rel: &Release, outcome: Outcome, auto: bool) {
    // Only an applied update is "installed"; a bundle handed to the user is not.
    crate::dlog::log(&match &outcome {
        Outcome::Restart(_) => format!("update: installed {}", rel.version),
        Outcome::Handoff => format!("update: installer for {} started", rel.version),
        Outcome::OpenFile(p) => format!("update: {} saved, opened {}", rel.version, p.display()),
        Outcome::Manual { path, .. } => {
            format!(
                "update: {} saved at {}, not installed",
                rel.version,
                path.display()
            )
        }
    });
    match outcome {
        Outcome::Restart(r) => {
            set(|s| {
                s.state = "ready";
                s.restart = Some(r);
                s.staged = None;
            });
            if auto {
                crate::notify::show_update(
                    app,
                    &trf("whatRust {0} foi instalado", &[&rel.version]),
                    &tr("Reinicie o whatRust para usar a nova versão (Configurações → Atualizações)."),
                );
            }
        }
        Outcome::Handoff => {
            set(|s| {
                s.state = "handoff";
                s.staged = None;
            });
            publish(app);
            BUSY.store(false, Ordering::SeqCst);
            // Exit promptly so the installer can replace the executable without
            // needing permission to terminate this process.
            quit(app);
            return;
        }
        Outcome::OpenFile(path) => {
            set(|s| {
                s.state = "opened";
                s.opened = path.display().to_string();
                s.staged = None;
            });
            crate::opener::open_file(app, path);
        }
        Outcome::Manual { path, message } => {
            set(|s| {
                s.state = "opened";
                s.opened = path.display().to_string();
                s.note = message;
                s.staged = None;
            });
            crate::opener::reveal_file(app, path);
        }
    }
    BUSY.store(false, Ordering::SeqCst);
    publish(app);
}

/// Download, verify and (unless `auto` on a type that restarts the app) apply
/// the release found by the last check.
#[derive(Clone, Copy)]
enum InstallIntent {
    AutomaticUpdate,
    ManualUpdate,
    Reinstall,
}

fn version_allowed(
    intent: InstallIntent,
    release: &semver::Version,
    current: &semver::Version,
) -> bool {
    match intent {
        InstallIntent::AutomaticUpdate | InstallIntent::ManualUpdate => release > current,
        InstallIntent::Reinstall => release == current,
    }
}

fn wait_for_restart(auto: bool, method: &Method, kind: updater::AssetKind) -> bool {
    auto && (matches!(method, Method::WindowsNsis)
        || matches!(
            (method, kind),
            (Method::MacApp(_), updater::AssetKind::MacTar)
        ))
}

fn claim_install(
    s: &Status,
    intent: InstallIntent,
    method: &Method,
    current: &semver::Version,
    busy: &AtomicBool,
) -> Option<Release> {
    // An existing verified or applied update must not be replaced by a new request.
    if matches!(s.state, "staged" | "ready" | "handoff") {
        return None;
    }
    let rel = s.latest.as_ref()?;
    if !version_allowed(intent, &rel.version, current)
        || (matches!(intent, InstallIntent::Reinstall) && matches!(method, Method::WindowsMsi))
        || busy.swap(true, Ordering::SeqCst)
    {
        return None;
    }
    Some(rel.clone())
}

fn run_install(app: &AppHandle, intent: InstallIntent) {
    let rel = {
        let s = crate::lock::guard(status());
        claim_install(&s, intent, method(), &updater::current_version(), &BUSY)
    };
    let Some(rel) = rel else { return };
    let auto = matches!(intent, InstallIntent::AutomaticUpdate);
    set(|s| {
        s.state = "downloading";
        s.received = 0;
        s.total = 0;
        s.error.clear();
        s.note.clear();
        s.opened.clear();
    });
    publish(app);
    let m = method();
    let prepared = updater::Net::from_settings(&crate::settings::load(app)).and_then(|net| {
        let downloads = downloads_dir(app);
        let plan = updater::plan(m, &rel, updater::Arch::current(), &downloads)?;
        let mut last = std::time::Instant::now();
        let handle = app.clone();
        let mut progress = |got: u64, total: u64| {
            set(|s| {
                s.received = got;
                s.total = total;
            });
            if last.elapsed() > Duration::from_millis(200) {
                last = std::time::Instant::now();
                publish(&handle);
            }
        };
        updater::fetch(&plan, &rel, &net, &mut progress)
    });
    let staged = match prepared {
        Ok(s) => s,
        Err(e) => return fail(app, e),
    };
    drop_superseded(app, &staged);
    // Replacing a running macOS bundle can disconnect AppKit services from the
    // process. Keep the verified archive staged until the user can restart.
    if wait_for_restart(auto, m, staged.kind) {
        remember_staged(app, &staged, &rel);
        set(|s| {
            s.state = "staged";
            s.staged = Some(staged);
        });
        BUSY.store(false, Ordering::SeqCst);
        publish(app);
        crate::notify::show_update(
            app,
            &trf("whatRust {0} está pronto para instalar", &[&rel.version]),
            &tr("Abra Configurações → Atualizações e clique em Reiniciar e instalar."),
        );
        return;
    }
    apply_staged(app, &rel, staged, auto);
}

fn apply_staged(app: &AppHandle, rel: &Release, staged: Staged, auto: bool) {
    // The staged record is consumed by this install; a leftover entry would be
    // restored after a restart and offer an update that was already applied.
    forget_staged(app);
    // `Env::current().exe` survives a package upgrade replacing the file (" (deleted)" is stripped).
    let ctx = updater::ApplyCtx::current(downloads_dir(app), updater::Env::current().exe);
    set(|s| s.state = "installing");
    publish(app);
    let restart_mac = matches!(
        (method(), staged.kind),
        (Method::MacApp(_), updater::AssetKind::MacTar)
    );
    match updater::apply(method(), &staged, &ctx) {
        Ok(o) => {
            finish(app, rel, o, auto);
            // If launching fails, `ready` remains visible for a manual restart.
            if restart_mac {
                if let Err(e) = restart(app) {
                    crate::dlog::log(&format!("update: restart failed: {e}"));
                }
            }
        }
        Err(e) => fail(app, e),
    }
}

/// Claim a staged update only after reserving the updater. A check can hold the
/// reservation while leaving the staged status visible.
fn claim_staged(s: &mut Status, busy: &AtomicBool) -> Option<(Staged, Release)> {
    if s.state != "staged" || s.staged.is_none() || s.latest.is_none() {
        return None;
    }
    if busy
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return None;
    }
    Some((s.staged.take().unwrap(), s.latest.clone().unwrap()))
}

/// A check can briefly hold BUSY while leaving a verified update on screen.
/// Keep the user's install request pending until that check releases it.
fn wait_for_staged(
    state: &Mutex<Status>,
    busy: &AtomicBool,
    expected: &Staged,
) -> Option<(Staged, Release)> {
    loop {
        {
            let mut s = crate::lock::guard(state);
            if s.state != "staged" || s.staged.as_ref() != Some(expected) || s.latest.is_none() {
                return None;
            }
            if let Some(claimed) = claim_staged(&mut s, busy) {
                return Some(claimed);
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// "Download and install" (or, with a verified installer waiting, "Restart and install").
pub fn install_now(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let (was_staged, expected, waiting) = {
            let mut s = crate::lock::guard(status());
            let was_staged = s.state == "staged";
            let expected = was_staged.then(|| s.staged.clone()).flatten();
            (was_staged, expected, claim_staged(&mut s, &BUSY))
        };
        let waiting = waiting
            .or_else(|| expected.and_then(|staged| wait_for_staged(status(), &BUSY, &staged)));
        if let Some((staged, rel)) = waiting {
            apply_staged(&app, &rel, staged, false);
        } else if !was_staged {
            run_install(&app, InstallIntent::ManualUpdate);
        }
    });
}

/// Refresh the release metadata before reinstalling, so replaced assets are picked up.
pub fn reinstall_now(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        if let CheckResult::Finished(Some(rel)) = check(&app) {
            if version_allowed(
                InstallIntent::Reinstall,
                &rel.version,
                &updater::current_version(),
            ) {
                run_install(&app, InstallIntent::Reinstall);
            }
        }
    });
}

/// Restart into the version that was replaced in place.
pub fn restart(app: &AppHandle) -> Result<(), String> {
    let plan = crate::lock::guard(status()).restart.clone();
    let Some(plan) = plan else {
        return Err(tr("Não há atualização instalada para reiniciar.").into_owned());
    };
    if !updater::relaunch(&plan) {
        return Err(tr("Não foi possível reiniciar o whatRust. Abra-o manualmente.").into_owned());
    }
    quit(app);
    Ok(())
}

// ---- opening the page -----------------------------------------------------------------------------

/// Settings → Updates (tray item, notification click).
pub fn open_updates(app: &AppHandle) {
    crate::window::open_settings_window(app);
    let app = app.clone();
    std::thread::spawn(move || {
        // The page may still be loading; clicking the nav link is idempotent.
        for ms in [300u64, 700, 1200, 2000, 3500] {
            std::thread::sleep(Duration::from_millis(ms));
            if let Some(v) = app.get_webview("settings") {
                let _ = v.eval(
                    "(function(){var a=document.querySelector('a[href=\"#sec-atualizacoes\"]');if(a)a.click();})()",
                );
            }
        }
    });
}

/// Release notes are opened from a link we vouch for.
pub fn release_page_url(app: &AppHandle) -> Option<tauri::Url> {
    let url = crate::lock::guard(status())
        .latest
        .as_ref()
        .map(|r| r.url.clone())
        .filter(|u| u.starts_with(&format!("https://github.com/{}/", updater::REPO)))
        .unwrap_or_else(|| format!("https://github.com/{}/releases", updater::REPO));
    let _ = app;
    tauri::Url::parse(&url).ok()
}

// ---- background loop ------------------------------------------------------------------------------

/// Whether a background check is due: never checked this run, or six hours ago.
fn due(last: Option<std::time::Instant>) -> bool {
    last.is_none_or(|t| t.elapsed() >= CHECK_EVERY)
}

fn first_delay(feed_overridden: bool) -> Duration {
    if feed_overridden {
        FIRST_CHECK_DELAY_OVERRIDDEN
    } else {
        FIRST_CHECK_DELAY
    }
}

fn background_result(
    last: &mut Option<std::time::Instant>,
    outcome: CheckResult,
    enabled: bool,
    current: &semver::Version,
) -> Option<Release> {
    match outcome {
        CheckResult::Busy => None,
        CheckResult::Finished(release) => {
            *last = Some(std::time::Instant::now());
            release.filter(|r| enabled && r.version > *current)
        }
    }
}

pub fn start(app: &AppHandle) {
    method(); // decide while the executable is still the one we started from
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("update-check".into())
        .spawn(move || {
            // A verified update downloaded by a previous run is offered again
            // instead of being lost when that run quit before installing it.
            let mut restore = restore_staged(&app);
            // After restore_staged has claimed the folder of a waiting installer.
            updater::clean_stale();
            std::thread::sleep(first_delay(
                std::env::var_os(updater::FEED_ENV).is_some_and(|v| !v.is_empty()),
            ));
            let mut last: Option<std::time::Instant> = None;
            loop {
                if restore == Restore::Later {
                    restore = restore_staged(&app);
                }
                let s = crate::settings::load(&app);
                if s.auto_update_check && due(last) {
                    let outcome = check(&app);
                    // Preferences may have changed while the network request was in flight.
                    let s = crate::settings::load(&app);
                    if let Some(rel) = background_result(
                        &mut last,
                        outcome,
                        s.auto_update_check,
                        &updater::current_version(),
                    ) {
                        announce(&app, &rel);
                        if s.auto_update_install && method().auto_install_default() {
                            let downloads = downloads_dir(&app);
                            // A disk image has to be opened for the user. Leave that
                            // to the Install button instead of doing it unattended.
                            let quiet =
                                updater::plan(method(), &rel, updater::Arch::current(), &downloads)
                                    .is_ok_and(|p| p.unattended());
                            if quiet {
                                run_install(&app, InstallIntent::AutomaticUpdate);
                            }
                        }
                    }
                }
                std::thread::sleep(TICK);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release() -> Release {
        Release {
            version: semver::Version::new(9, 0, 0),
            name: "whatRust 9.0.0".into(),
            notes: String::new(),
            url: String::new(),
            published: String::new(),
            assets: Vec::new(),
        }
    }

    #[test]
    fn a_staged_update_is_kept_on_network_errors_and_dropped_when_unusable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".whatrust-update-abc123");
        std::fs::write(&path, b"archive").unwrap();
        let name = "whatRust_9.0.0_aarch64.app.tar.gz";
        let mut rel = release();
        for asset in [name, "SHA256SUMS"] {
            rel.assets.push(updater::Asset {
                name: asset.into(),
                url: format!("{}v9.0.0/{asset}", updater::asset_prefix()),
                size: 0,
            });
        }
        let record = PersistedStaged {
            path: path.display().to_string(),
            name: name.into(),
            kind: AssetKind::MacTar.id().into(),
            cleanup: None,
            version: "9.0.0".into(),
            release: serde_json::to_string(&rel).unwrap(),
        };
        let current = semver::Version::new(1, 0, 0);
        // nothing listens on port 1
        let offline = || {
            Ok(updater::Net {
                proxy: Some("http://127.0.0.1:1".into()),
            })
        };
        assert!(matches!(
            judge_staged(&record, &current, None, offline()),
            Judged::Keep
        ));
        let bad_proxy = Err(updater::UErr {
            kind: Kind::Network,
            msg: "proxy".into(),
        });
        assert!(matches!(
            judge_staged(&record, &current, None, bad_proxy),
            Judged::Keep
        ));
        let newer = semver::Version::new(9, 0, 1);
        assert!(matches!(
            judge_staged(&record, &current, Some(&newer), offline()),
            Judged::Discard
        ));
        assert!(matches!(
            judge_staged(&record, &rel.version, None, offline()),
            Judged::Discard
        ));
        std::fs::remove_file(&path).unwrap();
        assert!(matches!(
            judge_staged(&record, &current, None, offline()),
            Judged::Discard
        ));
    }

    #[test]
    fn a_busy_check_does_not_consume_a_staged_update() {
        let staged = Staged {
            path: "/tmp/update".into(),
            name: "update".into(),
            kind: updater::AssetKind::MacTar,
            cleanup: None,
        };
        let mut s = Status {
            state: "staged",
            latest: Some(release()),
            staged: Some(staged.clone()),
            ..Default::default()
        };
        let busy = AtomicBool::new(true);
        assert!(claim_staged(&mut s, &busy).is_none());
        assert_eq!(s.staged, Some(staged.clone()));
        busy.store(false, Ordering::SeqCst);
        let (claimed, rel) = claim_staged(&mut s, &busy).unwrap();
        assert_eq!(claimed, staged);
        assert_eq!(rel.version, release().version);
        assert!(busy.load(Ordering::SeqCst));
        assert!(s.staged.is_none());
    }

    #[test]
    fn staged_install_waits_for_a_check_and_stops_if_the_update_changes() {
        let staged = Staged {
            path: "/tmp/update".into(),
            name: "update".into(),
            kind: updater::AssetKind::MacTar,
            cleanup: None,
        };
        let state = Mutex::new(Status {
            state: "staged",
            latest: Some(release()),
            staged: Some(staged.clone()),
            ..Default::default()
        });
        let busy = AtomicBool::new(true);
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| wait_for_staged(&state, &busy, &staged));
            busy.store(false, Ordering::SeqCst);
            assert_eq!(waiter.join().unwrap().unwrap().0, staged);
        });
        let replacement = Staged {
            path: "/tmp/other".into(),
            ..staged.clone()
        };
        *crate::lock::guard(&state) = Status {
            state: "staged",
            latest: Some(release()),
            staged: Some(replacement),
            ..Default::default()
        };
        assert!(wait_for_staged(&state, &busy, &staged).is_none());
    }

    #[test]
    fn no_published_release_clears_stale_release_but_network_failure_does_not() {
        let mut s = Status {
            latest: Some(release()),
            ..Default::default()
        };
        record_check_error(
            &mut s,
            updater::UErr {
                kind: Kind::Network,
                msg: "offline".into(),
            },
        );
        assert!(s.latest.is_some());
        record_check_error(
            &mut s,
            updater::UErr {
                kind: Kind::NoAsset,
                msg: "not found".into(),
            },
        );
        assert!(s.latest.is_none());
        assert_eq!(s.state, "error");
    }

    #[test]
    fn a_background_check_is_due_at_first_and_every_six_hours() {
        assert!(due(None));
        assert!(!due(Some(std::time::Instant::now())));
        let long_ago = std::time::Instant::now().checked_sub(CHECK_EVERY + Duration::from_secs(1));
        if let Some(t) = long_ago {
            assert!(due(Some(t)));
        }
        assert_eq!(CHECK_EVERY, Duration::from_secs(21_600));
        assert_eq!(first_delay(false), Duration::from_secs(60));
        assert_eq!(first_delay(true), Duration::from_secs(3));
    }

    #[test]
    fn busy_background_check_is_retried_and_changed_preferences_are_respected() {
        let current = semver::Version::new(1, 0, 0);
        let mut last = None;
        assert!(background_result(&mut last, CheckResult::Busy, true, &current).is_none());
        assert!(due(last));
        assert!(
            background_result(&mut last, CheckResult::Finished(None), true, &current).is_none()
        );
        assert!(!due(last));
        assert!(background_result(
            &mut last,
            CheckResult::Finished(Some(release())),
            false,
            &current
        )
        .is_none());
        assert!(background_result(
            &mut last,
            CheckResult::Finished(Some(release())),
            true,
            &current
        )
        .is_some());
    }

    #[test]
    fn install_claim_reserves_matching_release_without_displacing_pending_updates() {
        let current = semver::Version::new(1, 0, 0);
        let busy = AtomicBool::new(false);
        let mut s = Status {
            state: "available",
            latest: Some(release()),
            ..Default::default()
        };
        assert_eq!(
            claim_install(
                &s,
                InstallIntent::ManualUpdate,
                &Method::Source,
                &current,
                &busy
            )
            .unwrap()
            .version,
            release().version
        );
        assert!(claim_install(
            &s,
            InstallIntent::ManualUpdate,
            &Method::Source,
            &current,
            &busy
        )
        .is_none());
        busy.store(false, Ordering::SeqCst);
        for state in ["staged", "ready", "handoff"] {
            s.state = state;
            assert!(claim_install(
                &s,
                InstallIntent::ManualUpdate,
                &Method::Source,
                &current,
                &busy
            )
            .is_none());
            assert!(!busy.load(Ordering::SeqCst));
        }
    }

    #[test]
    fn concurrent_bookkeeping_edits_preserve_both_fields() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("update-state.json");
        std::thread::scope(|scope| {
            scope.spawn(|| {
                for _ in 0..40 {
                    edit_persisted_at(Some(&path), |p| p.last_check_ms += 1);
                }
            });
            scope.spawn(|| {
                for _ in 0..40 {
                    edit_persisted_at(Some(&path), |p| {
                        let count = p.notified.parse::<u32>().unwrap_or(0);
                        p.notified = (count + 1).to_string();
                    });
                }
            });
        });
        let saved = load_persisted_at(Some(&path));
        assert_eq!(saved.last_check_ms, 40);
        assert_eq!(saved.notified, "40");
    }

    #[test]
    fn persisted_state_tolerates_missing_fields() {
        let p: Persisted = serde_json::from_str("{}").unwrap();
        assert_eq!(p.last_check_ms, 0);
        assert_eq!(p.notified, "");
    }

    #[test]
    fn automatic_mac_archive_and_windows_installer_wait_for_restart() {
        let mac = Method::MacApp("/Applications/whatRust.app".into());
        assert!(wait_for_restart(true, &mac, updater::AssetKind::MacTar));
        assert!(!wait_for_restart(false, &mac, updater::AssetKind::MacTar));
        assert!(!wait_for_restart(true, &mac, updater::AssetKind::MacDmg));
        assert!(wait_for_restart(
            true,
            &Method::WindowsNsis,
            updater::AssetKind::Nsis
        ));
        assert!(!wait_for_restart(
            true,
            &Method::AppImage("/app".into()),
            updater::AssetKind::AppImage
        ));
    }

    #[test]
    fn reinstall_is_explicit_and_never_installs_an_older_or_newer_release() {
        let current = semver::Version::new(1, 2, 3);
        let older = semver::Version::new(1, 2, 2);
        let newer = semver::Version::new(1, 2, 4);
        for intent in [InstallIntent::AutomaticUpdate, InstallIntent::ManualUpdate] {
            assert!(!version_allowed(intent, &older, &current));
            assert!(!version_allowed(intent, &current, &current));
            assert!(version_allowed(intent, &newer, &current));
        }
        assert!(!version_allowed(InstallIntent::Reinstall, &older, &current));
        assert!(version_allowed(
            InstallIntent::Reinstall,
            &current,
            &current
        ));
        assert!(!version_allowed(InstallIntent::Reinstall, &newer, &current));
    }
}
