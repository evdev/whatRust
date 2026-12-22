//! Weekly pruning of cached attachments in an already-open WhatsApp profile.
use crate::i18n::tr;
use crate::{accounts, integration, jsonfile, lock};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::PathBuf, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, Webview};

pub(crate) const FILE: &str = "media-cleanup.json";
const DAY_MS: i64 = 86_400_000;
const WEEK_MS: i64 = 7 * DAY_MS;
const RETRY_MS: i64 = 60 * 60 * 1000;
static RULES: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Photo,
    Video,
    Voice,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub(crate) struct Options {
    enabled: bool,
    retention_days: u16,
    kinds: Vec<Kind>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            enabled: false,
            retention_days: 30,
            kinds: vec![],
        }
    }
}

impl Options {
    fn validated(mut self) -> Result<Self, String> {
        self.kinds.sort_unstable();
        self.kinds.dedup();
        if ![30, 60, 90, 180, 365].contains(&self.retention_days)
            || (self.enabled && self.kinds.is_empty())
        {
            return Err(tr("Escolha a idade e pelo menos um tipo de mídia.").into_owned());
        }
        Ok(self)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(crate) struct Schedule {
    #[serde(flatten)]
    options: Options,
    next_run_ms: Option<i64>,
    last_run: Option<LastRun>,
}

#[derive(Serialize)]
pub(crate) struct ScheduleStatus {
    #[serde(flatten)]
    schedule: Schedule,
    account_available: bool,
    needs_rebind: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct LastRun {
    at_ms: i64,
    removed: u32,
    failed: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Rule {
    schedule: Schedule,
    // A local profile can be signed out and linked to another WhatsApp account.
    // Bind consent to the original identity without storing the account's phone number here.
    identity: Option<[u8; 32]>,
    revision: u64,
}

impl Rule {
    fn replace(old: Option<&Self>, options: Options, identity: Option<[u8; 32]>, now: i64) -> Self {
        let same_account = old.is_some_and(|previous| previous.identity == identity);
        let next_run_ms = if options.enabled {
            old.filter(|previous| same_account && previous.schedule.options.enabled)
                .and_then(|previous| previous.schedule.next_run_ms)
                .or(Some(now + WEEK_MS))
        } else {
            None
        };
        let last_run = old
            .filter(|_| same_account)
            .and_then(|previous| previous.schedule.last_run.clone());
        Self {
            schedule: Schedule {
                options,
                next_run_ms,
                last_run,
            },
            identity,
            revision: old.map_or(1, |previous| previous.revision.saturating_add(1)),
        }
    }

    fn due(&self, now: i64) -> bool {
        self.schedule.options.enabled
            && self.identity.is_some()
            && self.schedule.options.clone().validated().is_ok()
            && self.schedule.next_run_ms.is_some_and(|next| next <= now)
    }

    fn record(&mut self, now: i64, removed: u32, failed: u32) {
        self.schedule.last_run = Some(LastRun {
            at_ms: now,
            removed,
            failed,
        });
        self.schedule.next_run_ms = Some(now + if failed == 0 { WEEK_MS } else { RETRY_MS });
    }

    /// A run that never finished has no result to show, only a later attempt.
    fn postpone(&mut self, now: i64) {
        self.schedule.next_run_ms = Some(now + RETRY_MS);
    }
}

type Rules = BTreeMap<String, Rule>;

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(FILE))
}

fn read(path: &std::path::Path) -> Result<Rules, String> {
    match jsonfile::read(path) {
        jsonfile::Loaded::Ok(rules) => Ok(rules),
        jsonfile::Loaded::Missing => Ok(Rules::new()),
        // A previous backup might contain an enabled rule the user since disabled.
        _ => Err("Could not read media cleanup schedules; the saved files were preserved.".into()),
    }
}

fn check_settings(window: &Webview, app: &AppHandle, id: &str) -> Result<(), String> {
    if window.label() != "settings" || !integration::trusted_local(window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(app)?;
    if !accounts::load_checked(app)?
        .accounts
        .iter()
        .any(|account| account.id == id)
    {
        return Err(tr("Conta não encontrada").into_owned());
    }
    Ok(())
}

fn account_view(app: &AppHandle, id: &str) -> Option<Webview> {
    app.get_webview(&accounts::window_label(id))
        .filter(|view| integration::remote(view).is_ok())
}

type EvalResult = tokio::sync::mpsc::Receiver<String>;

fn dispatch(view: &Webview, script: String) -> Option<EvalResult> {
    let (tx, rx) = tokio::sync::mpsc::channel(1);
    view.eval_with_callback(script, move |value| {
        let _ = tx.try_send(value);
    })
    .ok()?;
    Some(rx)
}

async fn reply<T: serde::de::DeserializeOwned>(call: Option<EvalResult>) -> Option<T> {
    let mut rx = call?;
    let value = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .ok()??;
    serde_json::from_str(&value).ok()
}

async fn account_identity(view: &Webview) -> Option<String> {
    let value: String = reply(dispatch(
        view,
        "window.__wrMediaAccountIdentity?.() || ''".into(),
    ))
    .await?;
    (!value.is_empty() && value.len() <= 100).then_some(value)
}

fn fingerprint(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

#[tauri::command]
pub(crate) async fn get_media_cleanup(
    window: Webview,
    app: AppHandle,
    id: String,
) -> Result<ScheduleStatus, String> {
    check_settings(&window, &app, &id)?;
    let generation = lock::unlocked_generation(&app)?;
    let rule = {
        let _guard = RULES.lock().unwrap_or_else(|e| e.into_inner());
        read(&path(&app)?)?.remove(&id)
    };
    let mut account_available = false;
    let mut needs_rebind = false;
    let schedule = if let Some(rule) = rule {
        if rule.schedule.options.enabled {
            if let Some(view) = account_view(&app, &id) {
                if let Some(identity) = account_identity(&view).await {
                    account_available = true;
                    needs_rebind = rule.identity != Some(fingerprint(&identity));
                }
            }
            lock::require_generation(&app, generation)?;
        }
        rule.schedule
    } else {
        Schedule::default()
    };
    Ok(ScheduleStatus {
        schedule,
        account_available,
        needs_rebind,
    })
}

#[tauri::command]
pub(crate) async fn set_media_cleanup(
    window: Webview,
    app: AppHandle,
    id: String,
    options: Options,
) -> Result<Schedule, String> {
    check_settings(&window, &app, &id)?;
    let generation = lock::unlocked_generation(&app)?;
    let options = options.validated()?;
    let view = account_view(&app, &id);
    let identity = if options.enabled {
        let instruction =
            || tr("Abra esta conta do WhatsApp antes de ativar a limpeza semanal.").into_owned();
        let identity = account_identity(view.as_ref().ok_or_else(instruction)?)
            .await
            .ok_or_else(instruction)?;
        Some(fingerprint(&identity))
    } else {
        None
    };
    // Account removal and the final save must be serialized: a rule may not
    // be recreated for a profile that disappeared while identity was read.
    let _profile_guard = accounts::lock_mutations();
    check_settings(&window, &app, &id)?;
    lock::require_generation(&app, generation)?;
    let _guard = RULES.lock().unwrap_or_else(|e| e.into_inner());
    let path = path(&app)?;
    let mut rules = read(&path)?;
    let old = rules.get(&id);
    let identity = identity.or_else(|| old.and_then(|rule| rule.identity));
    let rule = Rule::replace(old, options, identity, now());
    let schedule = rule.schedule.clone();
    rules.insert(id, rule);
    jsonfile::save(&path, &rules).map_err(|e| e.to_string())?;
    if let Some(view) = view {
        let _ = view.eval("window.__wrCancelMediaCleanup?.()");
    }
    Ok(schedule)
}

fn remove_rule(path: &std::path::Path, id: &str) -> Result<(), String> {
    let mut rules = read(path)?;
    if rules.remove(id).is_some() {
        jsonfile::save(path, &rules).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn remove_account(app: &AppHandle, id: &str) -> Result<(), String> {
    let _guard = RULES.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(view) = account_view(app, id) {
        let _ = view.eval("window.__wrCancelMediaCleanup?.()");
    }
    path(app).and_then(|path| remove_rule(&path, id))
}

fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Progress {
    Running,
    Done { removed: u32, failed: u32 },
    Paused,
}

fn dispatch_allowed(
    accounts: &accounts::AccountsFile,
    id: &str,
    latest: &Rule,
    expected: &Rule,
    now: i64,
) -> bool {
    accounts.accounts.iter().any(|account| account.id == id)
        && latest.revision == expected.revision
        && latest.identity == expected.identity
        && latest.schedule.options == expected.schedule.options
        && latest.due(now)
}

fn checked_dispatch_allowed(
    accounts: Result<accounts::AccountsFile, String>,
    rules: Result<Rules, String>,
    id: &str,
    expected: &Rule,
    now: i64,
) -> bool {
    match (accounts, rules) {
        (Ok(accounts), Ok(rules)) => rules
            .get(id)
            .is_some_and(|latest| dispatch_allowed(&accounts, id, latest, expected, now)),
        _ => false,
    }
}

/// Update the rule that started a run, unless it was edited meanwhile.
fn update_rule(path: &std::path::Path, id: &str, revision: u64, change: impl FnOnce(&mut Rule)) {
    let _guard = RULES.lock().unwrap_or_else(|e| e.into_inner());
    let Ok(mut rules) = read(path) else { return };
    if let Some(latest) = rules
        .get_mut(id)
        .filter(|latest| latest.revision == revision)
    {
        change(latest);
        if let Err(error) = jsonfile::save(path, &rules) {
            crate::dlog::log(&format!(
                "media cleanup: could not save run result: {error}"
            ));
        }
    }
}

// Queue authorization and cancellation in the same order as changes to the rule.
fn dispatch_if_due(
    path: &std::path::Path,
    id: &str,
    rule: &Rule,
    view: &Webview,
    script: String,
) -> Option<EvalResult> {
    let _guard = RULES.lock().unwrap_or_else(|e| e.into_inner());
    let due = checked_dispatch_allowed(
        accounts::load_checked(view.app_handle()),
        read(path),
        id,
        rule,
        now(),
    );
    if due {
        dispatch(view, script)
    } else {
        None
    }
}

async fn run(app: &AppHandle, path: &std::path::Path, id: &str, rule: &Rule) {
    let Ok(generation) = lock::unlocked_generation(app) else {
        return;
    };
    let Some(view) = account_view(app, id) else {
        return;
    };
    let Some(identity) = account_identity(&view).await else {
        return;
    };
    if rule.identity != Some(fingerprint(&identity))
        || lock::require_generation(app, generation).is_err()
    {
        return;
    }
    let token = format!("{id}-{}-{}", rule.revision, now());
    let args = serde_json::json!({
        "id": token, "identity": identity, "kinds": rule.schedule.options.kinds,
        "cutoff": now() - i64::from(rule.schedule.options.retention_days) * DAY_MS,
    });
    let token = serde_json::to_string(&token).expect("string serialization");
    let cancel = format!("window.__wrCancelMediaCleanup?.({token})");
    let start = dispatch_if_due(
        path,
        id,
        rule,
        &view,
        format!("window.__wrStartMediaCleanup?.({args}) === true"),
    );
    if reply::<bool>(start).await != Some(true) {
        let _ = view.eval(&cancel);
        return;
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(600);
    while tokio::time::Instant::now() < deadline {
        if integration::remote(&view).is_err() || lock::require_generation(app, generation).is_err()
        {
            break;
        }
        let status = dispatch_if_due(
            path,
            id,
            rule,
            &view,
            format!("window.__wrMediaCleanupStatus?.({token}) ?? null"),
        );
        match reply(status).await {
            Some(Progress::Running) => tokio::time::sleep(Duration::from_secs(2)).await,
            Some(Progress::Done { removed, failed }) => {
                if lock::require_generation(app, generation).is_err() {
                    break;
                }
                update_rule(path, id, rule.revision, |latest| {
                    latest.record(now(), removed, failed);
                });
                return;
            }
            Some(Progress::Paused) | None => break,
        }
    }
    // Without a retry time a run that always times out restarts immediately.
    if tokio::time::Instant::now() >= deadline {
        update_rule(path, id, rule.revision, |latest| latest.postpone(now()));
    }
    let _ = view.eval(&cancel);
}

pub(crate) fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Ok(path) = path(&app) else { return };
        loop {
            tokio::time::sleep(Duration::from_secs(45)).await;
            if !lock::is_unlocked(&app) || !path.is_file() {
                continue;
            }
            let rules = {
                let _guard = RULES.lock().unwrap_or_else(|e| e.into_inner());
                read(&path)
            };
            let Ok(rules) = rules else { continue };
            let Ok(accounts) = accounts::load_checked(&app) else {
                continue;
            };
            for (id, rule) in rules {
                if rule.due(now()) && accounts.accounts.iter().any(|account| account.id == id) {
                    run(&app, &path, &id, &rule).await;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enabled() -> Options {
        Options {
            enabled: true,
            retention_days: 60,
            kinds: vec![Kind::Photo],
        }
    }

    #[test]
    fn weekly_schedule_preserves_due_time_for_edits_and_rebinds_on_account_change() {
        let rule = Rule::replace(None, enabled(), Some(fingerprint("first")), 1);
        assert!(!rule.due(WEEK_MS));
        assert!(rule.due(WEEK_MS + 1));
        let edited = Rule::replace(Some(&rule), enabled(), rule.identity, 20);
        assert_eq!(edited.schedule.next_run_ms, Some(WEEK_MS + 1));
        let rebound = Rule::replace(Some(&rule), enabled(), Some(fingerprint("second")), 20);
        assert_eq!(rebound.schedule.next_run_ms, Some(WEEK_MS + 20));
        let disabled = Rule::replace(Some(&rule), Options::default(), rule.identity, 20);
        assert!(!disabled.due(WEEK_MS + 21));
    }

    #[test]
    fn rejects_empty_and_unsupported_rules_and_retries_a_failed_run() {
        let mut options = enabled();
        options.kinds.clear();
        assert!(options.validated().is_err());
        let mut options = enabled();
        options.retention_days = 1;
        assert!(options.validated().is_err());
        let mut rule = Rule::replace(None, enabled(), Some(fingerprint("first")), 1);
        rule.record(WEEK_MS + 10, 2, 1);
        assert_eq!(rule.schedule.next_run_ms, Some(WEEK_MS + 10 + RETRY_MS));
        assert_eq!(rule.schedule.last_run.unwrap().removed, 2);
    }

    #[test]
    fn a_timed_out_run_waits_before_retrying_without_claiming_a_result() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("media-cleanup.json");
        let mut rules = Rules::new();
        let rule = Rule::replace(None, enabled(), Some(fingerprint("first")), 1);
        rules.insert("default".into(), rule.clone());
        jsonfile::save(&path, &rules).unwrap();
        update_rule(&path, "default", rule.revision + 1, |r| r.postpone(WEEK_MS));
        assert!(read(&path).unwrap()["default"].due(WEEK_MS + 1));
        update_rule(&path, "default", rule.revision, |r| r.postpone(WEEK_MS + 1));
        let saved = read(&path).unwrap().remove("default").unwrap();
        assert!(!saved.due(WEEK_MS + 1));
        assert!(saved.due(WEEK_MS + 1 + RETRY_MS));
        assert!(saved.schedule.last_run.is_none());
    }

    #[test]
    fn removing_a_profile_forgets_only_its_cleanup_rule() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("media-cleanup.json");
        let mut rules = Rules::new();
        rules.insert(
            "acct-1".into(),
            Rule::replace(None, enabled(), Some(fingerprint("first")), 1),
        );
        rules.insert(
            "acct-2".into(),
            Rule::replace(None, enabled(), Some(fingerprint("second")), 1),
        );
        jsonfile::save(&path, &rules).unwrap();
        remove_rule(&path, "acct-1").unwrap();
        let remaining = read(&path).unwrap();
        assert!(!remaining.contains_key("acct-1"));
        assert_eq!(remaining["acct-2"].identity, Some(fingerprint("second")));
        remove_rule(&path, "acct-1").unwrap();
        assert_eq!(read(&path).unwrap().len(), 1);

        // The old backup may contain the removed rule; a damaged main file
        // must never silently restore that enabled cleanup schedule.
        std::fs::write(&path, "broken").unwrap();
        assert!(read(&path).is_err());
    }

    #[test]
    fn removed_profile_cannot_dispatch_even_if_rule_removal_failed() {
        let mut accounts = accounts::AccountsFile::default();
        let account = accounts::add(&mut accounts, "Second");
        let rule = Rule::replace(None, enabled(), Some(fingerprint("first")), 1);
        assert!(dispatch_allowed(
            &accounts,
            &account.id,
            &rule,
            &rule,
            WEEK_MS + 1
        ));
        accounts::remove(&mut accounts, &account.id).unwrap();
        assert!(!dispatch_allowed(
            &accounts,
            &account.id,
            &rule,
            &rule,
            WEEK_MS + 1
        ));
    }

    #[test]
    fn unreadable_accounts_or_rules_cannot_authorize_cleanup() {
        let accounts = accounts::AccountsFile::default();
        let rule = Rule::replace(None, enabled(), Some(fingerprint("first")), 1);
        let mut rules = Rules::new();
        rules.insert("default".into(), rule.clone());
        assert!(checked_dispatch_allowed(
            Ok(accounts.clone()),
            Ok(rules.clone()),
            "default",
            &rule,
            WEEK_MS + 1
        ));
        assert!(!checked_dispatch_allowed(
            Err("corrupt".into()),
            Ok(rules),
            "default",
            &rule,
            WEEK_MS + 1
        ));
        assert!(!checked_dispatch_allowed(
            Ok(accounts),
            Err("corrupt".into()),
            "default",
            &rule,
            WEEK_MS + 1
        ));
    }

    #[test]
    fn corrupt_rules_are_not_replaced_during_account_removal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("media-cleanup.json");
        let mut rules = Rules::new();
        rules.insert(
            "default".into(),
            Rule::replace(None, enabled(), Some(fingerprint("first")), 1),
        );
        jsonfile::save(&path, &rules).unwrap();
        jsonfile::save(&path, &rules).unwrap();
        let backup = std::fs::read(jsonfile::backup_path(&path)).unwrap();
        std::fs::write(&path, b"corrupt").unwrap();
        assert!(remove_rule(&path, "default").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"corrupt");
        assert_eq!(std::fs::read(jsonfile::backup_path(&path)).unwrap(), backup);
    }
}
