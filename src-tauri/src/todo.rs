//! Per-account to-do list. The WhatsApp page can add a message, edit it, and set
//! a reminder; a background thread raises one native notification when it comes due.
//!
//! Files live in `app_data_dir()/todos/<account-id>.json`, not under `profiles/`.
//! On macOS the profile directory is owned by WebKit and `delete_profile` is a
//! no-op, and the default account has no `profiles/default` directory on any OS.
//! `app_data_dir` is removed wholesale by a factory reset.

use crate::i18n::{tr, trf};
use crate::jsonfile::Loaded;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

pub const MAX_TODOS: usize = 2_000;
pub const DAY_MS: u64 = 86_400_000;
const WEEK_MS: u64 = DAY_MS * 7;
/// How often the idle scheduler looks for a reminder that came due on its own.
const IDLE_TICK: Duration = Duration::from_secs(30);
/// After launch or unlock the page needs a moment to see replies that arrived
/// while it could not save. Watch reminders wait this out; tasks do not.
const UNLOCK_GRACE_MS: u64 = 20_000;
/// 2000-01-01T00:00:00Z, and a point in 2100. Rejects 0 and millisecond typos.
const MIN_TIME: u64 = 946_684_800_000;
const MAX_TIME: u64 = 4_102_444_800_000;

pub struct TodoState {
    gate: Mutex<()>,
    poke: Mutex<bool>,
    wake: Condvar,
    tz: Mutex<i32>,
    /// The next unlocked pass summarizes reminders that are already due, so a
    /// launch or an unlock does not raise one banner per missed item.
    summarize_next: AtomicBool,
    /// Watch reminders are held until this instant so a reply that arrived
    /// while the app was locked can clear them first.
    grace_until: AtomicU64,
}

impl Default for TodoState {
    fn default() -> Self {
        Self {
            gate: Mutex::new(()),
            poke: Mutex::new(false),
            wake: Condvar::new(),
            tz: Mutex::new(0),
            summarize_next: AtomicBool::new(true),
            grace_until: AtomicU64::new(now_ms().saturating_add(UNLOCK_GRACE_MS)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ItemKind {
    #[default]
    Task,
    Waiting,
    Owe,
}

impl ItemKind {
    fn is_watch(self) -> bool {
        matches!(self, Self::Waiting | Self::Owe)
    }

    fn same_class(self, other: Self) -> bool {
        self.is_watch() == other.is_watch()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    Low,
    #[default]
    Normal,
    High,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RepeatRule {
    #[default]
    None,
    Daily,
    Weekly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct TodoMessageRef {
    #[serde(default)]
    pub msg_id: String,
    #[serde(default)]
    pub msg_token: String,
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub chat_name: String,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub snippet: String,
    #[serde(default)]
    pub msg_timestamp: Option<String>,
    #[serde(default)]
    pub kind: String,
    /// When the message was sent, in milliseconds. A later chat message is
    /// compared against this and against when the watch was marked.
    #[serde(default)]
    pub msg_epoch: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoItem {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub message: Option<TodoMessageRef>,
    #[serde(default)]
    pub priority: Priority,
    #[serde(default)]
    pub due_at: Option<u64>,
    #[serde(default)]
    pub remind_at: Option<u64>,
    #[serde(default)]
    pub snooze_until: Option<u64>,
    #[serde(default)]
    pub repeat: RepeatRule,
    /// Original local clock time for repeats, in milliseconds after midnight.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repeat_clock_ms: Option<u32>,
    /// The current `effective_remind_at` has come due.
    #[serde(default)]
    pub fired: bool,
    /// Persisted until a due reminder has been handed to the notification UI.
    #[serde(default, skip_serializing_if = "is_false")]
    pub notification_pending: bool,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub completed_at: Option<u64>,
    /// `task` is a to-do. `waiting` and `owe` are reply watches and stay off
    /// the to-do page.
    #[serde(default)]
    pub kind: ItemKind,
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// Durable ownership and membership for automatic WhatsApp stars.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TodoStar {
    pub message: TodoMessageRef,
    pub item_ids: Vec<String>,
    /// pending, adding, owned, or existing (a personal star).
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct TodoFile {
    #[serde(default)]
    pub next_seq: u64,
    #[serde(default)]
    pub items: Vec<TodoItem>,
    #[serde(default)]
    pub stars: Vec<TodoStar>,
    /// WhatsApp login currently associated with this local profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    message_identity: Option<[u8; 32]>,
    /// Owners survive item deletion while a star still needs cleanup.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    message_owners: BTreeMap<String, [u8; 32]>,
    // Keep receipts after completion or deletion. A recovered transfer must
    // find the same destination even when it is no longer in the list.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    attention_receipts: BTreeMap<String, AttentionReceipt>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct AttentionReceipt {
    pub destination_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<[u8; 32]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created_fingerprint: Option<[u8; 32]>,
    pub undone: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    undo_result: Option<AttentionUndo>,
}

impl AttentionReceipt {
    pub(crate) fn belongs_to(&self, identity: [u8; 32]) -> bool {
        self.identity.is_none_or(|owner| owner == identity)
    }
}

#[derive(Debug, Clone, Serialize)]
pub(crate) struct AttentionDestination {
    pub id: String,
    pub title: String,
    pub kind: ItemKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AttentionUndo {
    Kept,
    Removed,
    AlreadyAbsent,
}

#[derive(Debug, Clone, Serialize)]
pub struct TodoAlarm {
    pub id: String,
    pub title: String,
    pub chat_name: String,
    pub kind: ItemKind,
    pub chat_id: String,
    #[serde(skip)]
    reminder_at: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TodoSnapshot {
    pub items: Vec<TodoItem>,
    pub overdue_count: u32,
    pub today_count: u32,
    pub open_count: u32,
    pub alarms: Vec<TodoAlarm>,
    pub reply_open_count: u32,
    pub stars: Vec<TodoStar>,
    pub message_identity: Option<[u8; 32]>,
    pub message_owners: BTreeMap<String, [u8; 32]>,
}

#[derive(Debug, Deserialize)]
pub struct TodoDraft {
    pub title: Option<String>,
    pub note: Option<String>,
    pub priority: Option<Priority>,
    pub due_at: Option<u64>,
    pub remind_at: Option<u64>,
    pub repeat: Option<RepeatRule>,
    #[serde(default)]
    pub repeat_clock_ms: Option<u32>,
    pub message: Option<TodoMessageRef>,
    #[serde(default)]
    pub kind: Option<ItemKind>,
    /// Other ids the page knows for the message's chat (`@lid` / `@c.us`).
    #[serde(default)]
    pub chat_aliases: Vec<String>,
    /// Set only when undoing a delete: the state `todo_add` cannot derive.
    #[serde(default)]
    pub restore: Option<TodoRestore>,
}

#[derive(Debug, Deserialize)]
pub struct TodoRestore {
    pub id: String,
    #[serde(default)]
    pub created_at: u64,
    #[serde(default)]
    pub done: bool,
    #[serde(default)]
    pub fired: bool,
    #[serde(default)]
    pub completed_at: Option<u64>,
    #[serde(default)]
    pub snooze_until: Option<u64>,
}

#[derive(Debug, Deserialize)]
pub struct TodoPatch {
    pub id: String,
    pub title: Option<String>,
    pub note: Option<String>,
    pub priority: Option<Priority>,
    pub due_at: Option<u64>,
    pub remind_at: Option<u64>,
    pub repeat: Option<RepeatRule>,
    pub clear_due: Option<bool>,
    pub clear_remind: Option<bool>,
    #[serde(default)]
    pub kind: Option<ItemKind>,
}

#[derive(Debug, Deserialize)]
pub struct WatchGuard {
    pub created_at: u64,
    pub kind: ItemKind,
    pub msg_id: String,
    pub msg_epoch: Option<u64>,
    #[serde(default)]
    pub identity: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum EditError {
    Invalid,
    Full,
    Missing,
    StaleWatch,
    IdentityChanged,
}

impl EditError {
    fn message(self) -> String {
        match self {
            Self::Invalid => tr("Dados da tarefa inválidos.").into_owned(),
            Self::Full => tr("A lista de tarefas está cheia.").into_owned(),
            Self::Missing => tr("Tarefa não encontrada.").into_owned(),
            Self::StaleWatch => "stale_watch".into(),
            Self::IdentityChanged => "identity_changed".into(),
        }
    }
}

pub fn on_lock(app: &AppHandle) {
    if let Some(state) = app.try_state::<TodoState>() {
        state.summarize_next.store(true, Ordering::SeqCst);
    }
}

pub fn on_unlock(app: &AppHandle) {
    if let Some(state) = app.try_state::<TodoState>() {
        state.summarize_next.store(true, Ordering::SeqCst);
        state
            .grace_until
            .store(now_ms().saturating_add(UNLOCK_GRACE_MS), Ordering::SeqCst);
    }
    poke(app);
}

pub fn poke(app: &AppHandle) {
    let Some(state) = app.try_state::<TodoState>() else {
        return;
    };
    {
        let mut flag = crate::lock::guard(&state.poke);
        *flag = true;
    }
    state.wake.notify_one();
}

/// Looks for due reminders immediately, then every half minute. Every panel
/// action pokes the scheduler, so a change shows up at once; the idle tick is
/// only there for reminders that come due on their own. Thirty seconds keeps
/// that from reading every account's list off disk all day, and a reminder can
/// still be up to half a minute late, which is fine for a to-do item.
/// A poke during a scan is remembered on `poke` so the wakeup is not lost.
/// Exits with the process.
pub fn scheduler(app: AppHandle) {
    loop {
        scan(&app);
        let state = app.state::<TodoState>();
        let wait = next_wait(&state);
        let mut guard = crate::lock::guard(&state.poke);
        if !*guard {
            let waited = state.wake.wait_timeout(guard, wait);
            guard = match waited {
                Ok(pair) => pair.0,
                Err(poisoned) => poisoned.into_inner().0,
            };
        }
        *guard = false;
    }
}

pub fn delete_account(app: &AppHandle, id: &str) -> Result<(), String> {
    if !valid_account_id(id) {
        return Err("bad_account".into());
    }
    let path = account_path(app, id)?;
    let state = app.try_state::<TodoState>();
    let _gate = state.as_ref().map(|state| crate::lock::guard(&state.gate));
    delete_account_file(&path)
}

fn delete_account_file(path: &Path) -> Result<(), String> {
    // Sidecars are removed before the list itself. Removing the main file
    // first and then failing on a backup would leave an account whose to-do
    // list is gone while its recovery copy still sits next to it.
    let mut files = crate::jsonfile::sidecar_paths(path);
    files.push(path.to_path_buf());
    for file in files {
        if let Err(error) = std::fs::remove_file(&file) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(format!(
                    "Could not remove to-do data {}: {error}",
                    file.display()
                ));
            }
        }
    }
    Ok(())
}

fn scan(app: &AppHandle) {
    let Ok(generation) = crate::lock::unlocked_generation(app) else {
        return;
    };
    let state = app.state::<TodoState>();
    let summarize = state.summarize_next.swap(false, Ordering::SeqCst);
    let now = now_ms();
    let mut pending = Vec::new();
    {
        let _gate = crate::lock::guard(&state.gate);
        let Ok(accounts) = crate::accounts::load_checked(app) else {
            if summarize {
                state.summarize_next.store(true, Ordering::SeqCst);
            }
            return;
        };
        if crate::lock::require_generation(app, generation).is_err() {
            state.summarize_next.store(true, Ordering::SeqCst);
            return;
        }
        for account in &accounts.accounts {
            let Ok(path) = account_path(app, &account.id) else {
                continue;
            };
            let Ok(mut file) = read_file(&path) else {
                continue;
            };
            let grace = state.grace_until.load(Ordering::SeqCst);
            let alarms = take_due(&mut file, now, grace);
            if alarms.is_empty() {
                if summarize {
                    pending.push((account.id.clone(), alarms));
                }
                continue;
            }
            if write_file(&path, &file).is_err() {
                crate::dlog::log("todo: could not save a due reminder");
                continue;
            }
            pending.push((account.id.clone(), alarms));
        }
    }
    for (id, alarms) in pending {
        let _account_guard = crate::accounts::lock_mutations();
        if crate::accounts::load_checked(app)
            .and_then(|accounts| require_registered_account(&accounts, &id))
            .is_err()
        {
            continue;
        }
        if crate::lock::require_generation(app, generation).is_err() {
            state.summarize_next.store(true, Ordering::SeqCst);
            return;
        }
        let Ok(path) = account_path(app, &id) else {
            continue;
        };
        let alarms = {
            let _gate = crate::lock::guard(&state.gate);
            if crate::lock::require_generation(app, generation).is_err() {
                state.summarize_next.store(true, Ordering::SeqCst);
                return;
            }
            // Discard reminders changed since they were staged.
            let Ok(file) = read_file(&path) else {
                continue;
            };
            still_pending(&file, &alarms, now_ms())
        };
        let delivered = if alarms.is_empty() {
            Vec::new()
        } else {
            announce(app, &id, &alarms, summarize)
        };
        // If locking interrupted delivery, leave the staged reminders
        // pending so the next unlocked scan can retry them.
        if crate::lock::require_generation(app, generation).is_err() {
            state.summarize_next.store(true, Ordering::SeqCst);
            return;
        }
        let (snapshot, current) = {
            let _gate = crate::lock::guard(&state.gate);
            let Ok(mut file) = read_file(&path) else {
                continue;
            };
            let current = still_pending(&file, &delivered, now_ms());
            if !current.is_empty() {
                acknowledge_alarms(&mut file, &current);
                if write_file(&path, &file).is_err() {
                    crate::dlog::log("todo: could not acknowledge delivered reminders");
                }
            }
            let offset = *crate::lock::guard(&state.tz);
            (snapshot_of(&file, now_ms(), offset), current)
        };
        if !current.is_empty() {
            push_alarm(app, &id, &current, summarize);
        }
        publish(app, &id, &snapshot);
    }
}

fn next_wait(state: &TodoState) -> Duration {
    let grace = state.grace_until.load(Ordering::SeqCst);
    let now = now_ms();
    if grace > now {
        let remain = grace.saturating_sub(now).saturating_add(50);
        return Duration::from_millis(remain.min(IDLE_TICK.as_millis() as u64));
    }
    IDLE_TICK
}

fn announce(
    app: &AppHandle,
    account_id: &str,
    alarms: &[TodoAlarm],
    summarize: bool,
) -> Vec<TodoAlarm> {
    let label = crate::accounts::window_label(account_id);
    if (summarize || alarms.len() > 3) && alarms.len() > 1 {
        let watch_count = alarms.iter().filter(|alarm| alarm.kind.is_watch()).count();
        let watches = watch_count == alarms.len();
        let mixed = watch_count > 0 && !watches;
        let title = if watches {
            trf(
                "Você tem {0} lembretes de resposta pendentes.",
                &[&alarms.len()],
            )
        } else if mixed {
            trf("Você tem {0} lembretes pendentes.", &[&alarms.len()])
        } else {
            trf(
                "Você tem {0} lembretes pendentes na lista de tarefas.",
                &[&alarms.len()],
            )
        };
        let body = if watches {
            tr("Abra Respostas para vê-los.")
        } else if mixed {
            tr("Abra a lista de tarefas e Respostas para vê-los.")
        } else {
            tr("Abra a lista de tarefas para vê-los.")
        };
        return if crate::notify::show_for_account_confirmed(
            app,
            &label,
            &clip_chars(&title, 180),
            body.as_ref(),
        ) {
            alarms.to_vec()
        } else {
            Vec::new()
        };
    }
    // Same rule as message notices: a masked (or not yet reported) account
    // must not put chat names or message text on screen.
    let masked = app.state::<crate::notify::Recent>().privacy_masked(&label);
    let mut delivered = Vec::new();
    for alarm in alarms {
        if masked {
            let (title, body) = masked_notice(alarm.kind);
            if crate::notify::show_for_account_confirmed(app, &label, &title, &body) {
                delivered.push(alarm.clone());
            }
            continue;
        }
        if alarm.kind.is_watch() {
            let title = watch_notice(alarm);
            let snippet = alarm.title.trim();
            let body = if snippet.is_empty() {
                tr("Abra a conversa.").into_owned()
            } else {
                clip_chars(snippet, 160)
            };
            if crate::notify::show_for_account_confirmed(app, &label, &title, &body) {
                delivered.push(alarm.clone());
            }
            continue;
        }
        let title = trf("Lembrete: {0}", &[&clip_chars(&alarm.title, 120)]);
        let body = {
            let chat = alarm.chat_name.trim();
            if chat.is_empty() {
                tr("Toque para ver o item na lista de tarefas.").into_owned()
            } else {
                clip_chars(chat, 160)
            }
        };
        if crate::notify::show_for_account_confirmed(app, &label, &title, &body) {
            delivered.push(alarm.clone());
        }
    }
    delivered
}

fn masked_notice(kind: ItemKind) -> (String, String) {
    let body = if kind.is_watch() {
        tr("Abra a conversa.")
    } else {
        tr("Toque para ver o item na lista de tarefas.")
    };
    (trf("Lembrete: {0}", &[&"WhatsApp"]), body.into_owned())
}

fn watch_notice(alarm: &TodoAlarm) -> String {
    let chat = {
        let name = alarm.chat_name.trim();
        if name.is_empty() {
            tr("essa conversa").into_owned()
        } else {
            clip_chars(name, 80)
        }
    };
    match alarm.kind {
        ItemKind::Waiting => trf("Ainda sem resposta: {0}", &[&chat]),
        ItemKind::Owe => trf("Você ainda deve uma resposta em {0}", &[&chat]),
        ItemKind::Task => trf("Lembrete: {0}", &[&clip_chars(&alarm.title, 120)]),
    }
}

fn push_alarm(app: &AppHandle, account_id: &str, alarms: &[TodoAlarm], summary: bool) {
    let Ok(json) = serde_json::to_string(&serde_json::json!({
        "alarms": alarms,
        "summary": summary,
    })) else {
        return;
    };
    eval_account(
        app,
        account_id,
        &format!("window.__whatrustTodoAlarm&&window.__whatrustTodoAlarm({json})"),
    );
}

fn publish(app: &AppHandle, account_id: &str, snapshot: &TodoSnapshot) {
    let Ok(json) = serde_json::to_string(snapshot) else {
        return;
    };
    eval_account(
        app,
        account_id,
        &format!("window.__whatrustTodoState&&window.__whatrustTodoState({json})"),
    );
}

fn eval_account(app: &AppHandle, account_id: &str, script: &str) {
    let Some(view) = app.get_webview(&crate::accounts::window_label(account_id)) else {
        return;
    };
    let _ = view.eval(script);
}

fn account_of(window: &tauri::Webview, app: &AppHandle) -> Result<String, String> {
    crate::integration::remote(window)?;
    crate::lock::require_unlocked(app)?;
    crate::accounts::id_from_label(window.label())
        .filter(|id| valid_account_id(id))
        .map(str::to_string)
        .ok_or_else(|| "forbidden".into())
}

fn remember_tz(app: &AppHandle, tz: Option<i32>) -> i32 {
    let state = app.state::<TodoState>();
    let mut slot = crate::lock::guard(&state.tz);
    if let Some(tz) = tz {
        *slot = tz.clamp(-14 * 60, 14 * 60);
    }
    *slot
}

fn with_file<T>(
    app: &AppHandle,
    account_id: &str,
    edit: impl FnOnce(&mut TodoFile) -> Result<T, EditError>,
) -> Result<(T, TodoSnapshot), String> {
    let state = app.state::<TodoState>();
    let _gate = crate::lock::guard(&state.gate);
    let offset = *crate::lock::guard(&state.tz);
    let path = account_path(app, account_id)?;
    edit_registered(
        &crate::accounts::load_checked(app)?,
        account_id,
        &path,
        offset,
        edit,
    )
}

fn require_registered_account(
    accounts: &crate::accounts::AccountsFile,
    id: &str,
) -> Result<(), String> {
    if accounts.accounts.iter().any(|account| account.id == id) {
        Ok(())
    } else {
        Err("account_unavailable".into())
    }
}

fn edit_registered<T>(
    accounts: &crate::accounts::AccountsFile,
    account_id: &str,
    path: &Path,
    offset: i32,
    edit: impl FnOnce(&mut TodoFile) -> Result<T, EditError>,
) -> Result<(T, TodoSnapshot), String> {
    require_registered_account(accounts, account_id)?;
    let mut file = read_file(path)?;
    let value = edit(&mut file).map_err(EditError::message)?;
    write_file(path, &file)?;
    let snapshot = snapshot_of(&file, now_ms(), offset);
    Ok((value, snapshot))
}

fn finish(
    app: &AppHandle,
    account_id: &str,
    snapshot: TodoSnapshot,
) -> Result<TodoSnapshot, String> {
    publish(app, account_id, &snapshot);
    poke(app);
    Ok(snapshot)
}

pub(crate) fn identity_digest(identity: &str) -> Result<[u8; 32], String> {
    if crate::autoreply::direct_chat(identity).as_deref() != Some(identity) {
        return Err("identity_unavailable".into());
    }
    Ok(Sha256::digest(identity.as_bytes()).into())
}

pub(crate) fn legacy_lid_digest(
    identity: &str,
    legacy: Option<&str>,
) -> Result<Option<[u8; 32]>, String> {
    let Some(legacy) = legacy else {
        return Ok(None);
    };
    if !identity.ends_with("@c.us") || !legacy.ends_with("@lid") {
        return Err("identity_unavailable".into());
    }
    Ok(Some(identity_digest(legacy)?))
}

fn migrate_lid_owners(file: &mut TodoFile, identity: [u8; 32], legacy: Option<[u8; 32]>) {
    let Some(legacy) = legacy else { return };
    for owner in file.message_owners.values_mut() {
        if *owner == legacy {
            *owner = identity;
        }
    }
    for receipt in file.attention_receipts.values_mut() {
        if receipt.identity == Some(legacy) {
            receipt.identity = Some(identity);
        }
    }
    if file.message_identity == Some(legacy) {
        file.message_identity = Some(identity);
    }
}

fn bind_identity(file: &mut TodoFile, identity: [u8; 32]) {
    // Legacy files belong to the login present at migration. Do this only on
    // the first bind; unowned records created later must never be adopted by a
    // different login automatically.
    if file.message_identity.is_none() {
        for item in &file.items {
            if item.message.is_some() {
                file.message_owners
                    .entry(item.id.clone())
                    .or_insert(identity);
            }
        }
        for star in &file.stars {
            for id in &star.item_ids {
                file.message_owners.entry(id.clone()).or_insert(identity);
            }
        }
    }
    file.message_identity = Some(identity);
}

fn require_identity(file: &TodoFile, expected: Option<[u8; 32]>) -> Result<(), EditError> {
    if file.message_identity.is_some() && file.message_identity != expected {
        return Err(EditError::IdentityChanged);
    }
    Ok(())
}

fn require_message_owner(
    file: &TodoFile,
    id: &str,
    expected: Option<[u8; 32]>,
) -> Result<(), EditError> {
    require_identity(file, expected)?;
    if file.message_identity.is_some() && file.message_owners.get(id) != expected.as_ref() {
        return Err(EditError::IdentityChanged);
    }
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_bind_identity(
    window: tauri::Webview,
    app: AppHandle,
    identity: String,
    legacy_identity: Option<String>,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let digest = identity_digest(&identity)?;
    let legacy = legacy_lid_digest(&identity, legacy_identity.as_deref())?;
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        migrate_lid_owners(file, digest, legacy);
        bind_identity(file, digest);
        Ok(())
    })?;
    finish(&app, &account_id, snapshot)
}

// The page sends snake_case keys. Tauri otherwise requires camelCase.
#[tauri::command(rename_all = "snake_case")]
pub fn todo_list(
    window: tauri::Webview,
    app: AppHandle,
    tz_offset_minutes: Option<i32>,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let state = app.state::<TodoState>();
    let _gate = crate::lock::guard(&state.gate);
    require_registered_account(&crate::accounts::load_checked(&app)?, &account_id)?;
    let offset = remember_tz(&app, tz_offset_minutes);
    let path = account_path(&app, &account_id)?;
    let file = read_file(&path)?;
    Ok(snapshot_of(&file, now_ms(), offset))
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_add(
    window: tauri::Webview,
    app: AppHandle,
    draft: TodoDraft,
    tz_offset_minutes: Option<i32>,
    identity: Option<String>,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    remember_tz(&app, tz_offset_minutes);
    let now = now_ms();
    let enabled = crate::settings::load(&app).auto_star_todos;
    let expected = identity.as_deref().map(identity_digest).transpose()?;
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        if draft.message.is_some() {
            require_identity(file, expected)?;
        }
        let previous_seq = file.next_seq;
        add_item(file, draft, now)?;
        if enabled && file.next_seq != previous_seq {
            enroll_star(file);
        }
        Ok(())
    })?;
    finish(&app, &account_id, snapshot)
}

pub(crate) fn attention_linked_messages(
    app: &AppHandle,
    account_id: &str,
    identity: [u8; 32],
) -> Result<Vec<TodoMessageRef>, String> {
    let state = app.state::<TodoState>();
    let _gate = crate::lock::guard(&state.gate);
    crate::lock::require_unlocked(app)?;
    require_registered_account(&crate::accounts::load_checked(app)?, account_id)?;
    let file = read_file(&account_path(app, account_id)?)?;
    require_identity(&file, Some(identity)).map_err(EditError::message)?;
    Ok(linked_messages_for_identity(&file, identity))
}

fn linked_messages_for_identity(file: &TodoFile, identity: [u8; 32]) -> Vec<TodoMessageRef> {
    file.items
        .iter()
        .filter(|item| file.message_owners.get(&item.id) == Some(&identity))
        .filter_map(|item| item.message.clone())
        .collect()
}

pub(crate) fn same_linked_message(a: &TodoMessageRef, b: &TodoMessageRef) -> bool {
    let normalize_chat =
        |value: &str| canonical_chat_id(value).map(|id| id.replace("@s.whatsapp.net", "@c.us"));
    let a_chat = a.chat_id.as_deref().and_then(normalize_chat);
    let b_chat = b.chat_id.as_deref().and_then(normalize_chat);
    if a_chat.is_none() || a_chat != b_chat {
        return false;
    }
    if !a.msg_id.is_empty()
        && a.msg_id.replace("@s.whatsapp.net", "@c.us")
            == b.msg_id.replace("@s.whatsapp.net", "@c.us")
    {
        return true;
    }
    let a_token = if a.msg_token.is_empty() {
        message_token(&a.msg_id)
    } else {
        a.msg_token.clone()
    };
    let b_token = if b.msg_token.is_empty() {
        message_token(&b.msg_id)
    } else {
        b.msg_token.clone()
    };
    !a_token.is_empty()
        && a_token == b_token
        && (!a.msg_id.contains('_') || !b.msg_id.contains('_'))
}

pub(crate) fn attention_destinations(
    app: &AppHandle,
    account_id: &str,
    source: &TodoMessageRef,
    kind: ItemKind,
    identity: Option<[u8; 32]>,
) -> Result<Vec<AttentionDestination>, String> {
    let source = sanitize_message(source.clone()).map_err(EditError::message)?;
    let state = app.state::<TodoState>();
    let _gate = crate::lock::guard(&state.gate);
    crate::lock::require_unlocked(app)?;
    require_registered_account(&crate::accounts::load_checked(app)?, account_id)?;
    let file = read_file(&account_path(app, account_id)?)?;
    require_identity(&file, identity).map_err(EditError::message)?;
    Ok(file
        .items
        .iter()
        .filter(|item| is_attention_destination(&file, item, &source, kind))
        .map(|item| AttentionDestination {
            id: item.id.clone(),
            title: item.title.clone(),
            kind: item.kind,
        })
        .collect())
}

pub(crate) fn attention_transfer_receipt(
    app: &AppHandle,
    account_id: &str,
    operation_id: &str,
    identity: [u8; 32],
) -> Result<Option<AttentionReceipt>, String> {
    Ok(attention_transfer_receipts(app, account_id, identity)?.remove(operation_id))
}

pub(crate) fn attention_transfer_receipts(
    app: &AppHandle,
    account_id: &str,
    identity: [u8; 32],
) -> Result<BTreeMap<String, AttentionReceipt>, String> {
    let state = app.state::<TodoState>();
    let _gate = crate::lock::guard(&state.gate);
    crate::lock::require_unlocked(app)?;
    require_registered_account(&crate::accounts::load_checked(app)?, account_id)?;
    let file = read_file(&account_path(app, account_id)?)?;
    require_identity(&file, Some(identity)).map_err(EditError::message)?;
    Ok(file.attention_receipts)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn attention_transfer(
    app: &AppHandle,
    account_id: &str,
    operation_id: &str,
    source: TodoMessageRef,
    kind: ItemKind,
    title: String,
    due_at: Option<u64>,
    remind_at: Option<u64>,
    existing_id: Option<&str>,
    identity: Option<[u8; 32]>,
) -> Result<String, String> {
    crate::lock::require_unlocked(app)?;
    let draft = TodoDraft {
        title: Some(title),
        note: None,
        priority: None,
        due_at,
        remind_at,
        repeat: None,
        repeat_clock_ms: None,
        message: Some(source),
        kind: Some(kind),
        chat_aliases: Vec::new(),
        restore: None,
    };
    let auto_star = crate::settings::load(app).auto_star_todos;
    let (id, snapshot) = with_file(app, account_id, |file| {
        if !crate::lock::is_unlocked(app) {
            return Err(EditError::Invalid);
        }
        require_identity(file, identity)?;
        transfer_item(file, operation_id, draft, existing_id, auto_star, now_ms())
    })?;
    finish(app, account_id, snapshot)?;
    Ok(id)
}

pub(crate) fn attention_transfer_undo(
    app: &AppHandle,
    account_id: &str,
    operation_id: &str,
    identity: [u8; 32],
) -> Result<AttentionUndo, String> {
    crate::lock::require_unlocked(app)?;
    let (result, snapshot) = with_file(app, account_id, |file| {
        if !crate::lock::is_unlocked(app) {
            return Err(EditError::Invalid);
        }
        undo_transfer_for_identity(file, operation_id, identity)
    })?;
    finish(app, account_id, snapshot)?;
    Ok(result)
}

fn enroll_star(file: &mut TodoFile) {
    let Some(item) = file.items.last() else {
        return;
    };
    let Some(message) = item.message.as_ref() else {
        return;
    };
    if message.msg_id.is_empty() && message.msg_token.is_empty() {
        return;
    }
    let id = item.id.clone();
    // A restored item is still listed on the star it had before the delete.
    if file.stars.iter().any(|star| star.item_ids.contains(&id)) {
        return;
    }
    let message = message.clone();
    let owner = file.message_owners.get(&id);
    if let Some(star) = file.stars.iter_mut().find(|star| {
        star.item_ids
            .first()
            .and_then(|id| file.message_owners.get(id))
            == owner
            && ((!message.msg_id.is_empty() && star.message.msg_id == message.msg_id)
                || (!message.msg_token.is_empty()
                    && star.message.msg_token == message.msg_token
                    && star.message.chat_id == message.chat_id))
    }) {
        star.item_ids.push(id);
    } else {
        file.stars.push(TodoStar {
            message,
            item_ids: vec![id],
            state: "pending".into(),
        });
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_star_state(
    window: tauri::Webview,
    app: AppHandle,
    item_id: String,
    state: String,
    identity: Option<String>,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let expected = identity.as_deref().map(identity_digest).transpose()?;
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        require_message_owner(file, &item_id, expected)?;
        let star = file
            .stars
            .iter_mut()
            .find(|s| s.item_ids.contains(&item_id))
            .ok_or(EditError::Missing)?;
        let valid = matches!(
            (star.state.as_str(), state.as_str()),
            ("pending", "adding")
                | ("pending", "existing")
                | ("adding", "owned")
                | ("owned", "pending")
                | ("adding", "pending")
                | ("existing", "pending")
                | ("pending", "pending")
        );
        if !valid {
            return Err(EditError::Invalid);
        }
        star.state = state;
        file.stars.retain(|s| {
            s.state != "pending"
                || s.item_ids
                    .iter()
                    .any(|id| file.items.iter().any(|i| &i.id == id))
        });
        Ok(())
    })?;
    finish(&app, &account_id, snapshot)
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_update(
    window: tauri::Webview,
    app: AppHandle,
    patch: TodoPatch,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let (_, snapshot) = with_file(&app, &account_id, |file| update_item(file, patch))?;
    finish(&app, &account_id, snapshot)
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_toggle_done(
    window: tauri::Webview,
    app: AppHandle,
    id: String,
    done: Option<bool>,
    watch_guard: Option<WatchGuard>,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let now = now_ms();
    let expected = watch_guard
        .as_ref()
        .and_then(|guard| guard.identity.as_deref())
        .map(identity_digest)
        .transpose()?;
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        if watch_guard.is_some() {
            require_message_owner(file, &id, expected)?;
        }
        let item = find_mut(file, &id)?;
        let done = done.unwrap_or(!item.done);
        set_done_checked(item, done, watch_guard.as_ref(), now)
    })?;
    finish(&app, &account_id, snapshot)
}

fn set_done_checked(
    item: &mut TodoItem,
    done: bool,
    guard: Option<&WatchGuard>,
    now: u64,
) -> Result<(), EditError> {
    if let Some(guard) = guard {
        if !done || !watch_matches(item, guard) {
            return Err(EditError::StaleWatch);
        }
    }
    set_done(item, done, now);
    Ok(())
}

fn watch_matches(item: &TodoItem, guard: &WatchGuard) -> bool {
    let msg = item.message.as_ref();
    !item.done
        && item.kind.is_watch()
        && item.kind == guard.kind
        && item.created_at == guard.created_at
        && msg.map(|value| value.msg_id.as_str()).unwrap_or("") == guard.msg_id
        && msg.and_then(|value| value.msg_epoch) == guard.msg_epoch
}

fn set_done(item: &mut TodoItem, done: bool, now: u64) {
    let was_done = item.done;
    item.done = done;
    if done {
        item.completed_at = Some(now);
        item.fired = true;
        item.notification_pending = false;
    } else {
        item.completed_at = None;
        // Reopening a reply watch starts a new observation window. Without
        // this, catch-up immediately clears it again using the old reply.
        if was_done && item.kind.is_watch() {
            item.created_at = now.max(item.created_at.saturating_add(1));
        }
        if effective_remind_at(item).is_some_and(|t| t > now) {
            item.fired = false;
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_delete(
    window: tauri::Webview,
    app: AppHandle,
    id: String,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        let before = file.items.len();
        file.items.retain(|item| item.id != id);
        if file.items.len() == before {
            Err(EditError::Missing)
        } else {
            Ok(())
        }
    })?;
    finish(&app, &account_id, snapshot)
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_snooze(
    window: tauri::Webview,
    app: AppHandle,
    id: String,
    until_ms: u64,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let now = now_ms();
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        if !valid_time(until_ms) || until_ms <= now {
            return Err(EditError::Invalid);
        }
        let item = find_mut(file, &id)?;
        item.snooze_until = Some(until_ms);
        item.fired = false;
        item.notification_pending = false;
        Ok(())
    })?;
    finish(&app, &account_id, snapshot)
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_dismiss_alarm(
    window: tauri::Webview,
    app: AppHandle,
    id: String,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let now = now_ms();
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        let item = find_mut(file, &id)?;
        dismiss_alarm(item, now);
        Ok(())
    })?;
    finish(&app, &account_id, snapshot)
}

#[tauri::command(rename_all = "snake_case")]
pub fn todo_clear_done(
    window: tauri::Webview,
    app: AppHandle,
    kind: Option<ItemKind>,
) -> Result<TodoSnapshot, String> {
    let account_id = account_of(&window, &app)?;
    let watches = kind.is_some_and(ItemKind::is_watch);
    let (_, snapshot) = with_file(&app, &account_id, |file| {
        clear_done(file, watches);
        Ok(())
    })?;
    finish(&app, &account_id, snapshot)
}

pub fn valid_account_id(id: &str) -> bool {
    if id == "default" {
        return true;
    }
    let Some(rest) = id.strip_prefix("acct-") else {
        return false;
    };
    let bytes = rest.as_bytes();
    !bytes.is_empty() && bytes.len() <= 12 && bytes.iter().all(|c| c.is_ascii_digit())
}

pub fn message_token(value: &str) -> String {
    if let Some(rest) = value
        .strip_prefix("true_")
        .or_else(|| value.strip_prefix("false_"))
    {
        if let Some((chat, rest)) = rest.split_once('_') {
            if is_jid(chat) {
                if let Some((msg, participant)) = rest.rsplit_once('_') {
                    if !msg.is_empty() && is_jid(participant) {
                        return msg.to_string();
                    }
                }
                return rest.to_string();
            }
        }
    }
    if (16..=80).contains(&value.len()) && value.bytes().all(|c| c.is_ascii_alphanumeric()) {
        return value.to_string();
    }
    String::new()
}

fn is_jid(value: &str) -> bool {
    let Some((local, host)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !host.is_empty()
        && !local.contains('_')
        && !local.contains('@')
        && !host.contains('_')
        && !host.contains('@')
}

pub fn day_start(now_ms: u64, offset_minutes: i32) -> u64 {
    let offset = i64::from(offset_minutes.clamp(-14 * 60, 14 * 60)) * 60_000;
    let local = now_ms as i64 + offset;
    let start_local = local - local.rem_euclid(DAY_MS as i64);
    (start_local - offset).max(0) as u64
}

pub fn advance(from: u64, now: u64, repeat: RepeatRule) -> Option<u64> {
    let step = match repeat {
        RepeatRule::None => return None,
        RepeatRule::Daily => DAY_MS,
        RepeatRule::Weekly => WEEK_MS,
    };
    if from > now {
        return Some(from);
    }
    let steps = (now - from) / step + 1;
    steps
        .checked_mul(step)
        .and_then(|delta| from.checked_add(delta))
}

fn local_clock<T: chrono::TimeZone>(timestamp: u64, zone: &T) -> Option<u32> {
    use chrono::Timelike;
    let utc = chrono::DateTime::from_timestamp_millis(i64::try_from(timestamp).ok()?)?;
    let time = utc.with_timezone(zone).time();
    Some(time.num_seconds_from_midnight() * 1_000 + time.nanosecond() / 1_000_000)
}

fn local_occurrence<T: chrono::TimeZone>(
    zone: &T,
    local: chrono::NaiveDateTime,
) -> Option<chrono::DateTime<T>> {
    use chrono::{LocalResult, Offset};
    match zone.from_local_datetime(&local) {
        LocalResult::Single(value) => Some(value),
        LocalResult::Ambiguous(first, second) => Some(first.min(second)),
        LocalResult::None => {
            // Preserve minutes through a gap (02:30 becomes 03:30 for a
            // one-hour jump), including the rare skipped calendar day.
            let mut before = None;
            let mut after = None;
            for minutes in 1..=26 * 60 {
                let delta = chrono::Duration::minutes(minutes);
                if before.is_none() {
                    before = local
                        .checked_sub_signed(delta)
                        .and_then(|time| zone.from_local_datetime(&time).earliest());
                }
                if after.is_none() {
                    after = local
                        .checked_add_signed(delta)
                        .and_then(|time| zone.from_local_datetime(&time).earliest());
                }
                if before.is_some() && after.is_some() {
                    break;
                }
            }
            let gap =
                after?.offset().fix().local_minus_utc() - before?.offset().fix().local_minus_utc();
            if gap <= 0 {
                return None;
            }
            let shifted = local.checked_add_signed(chrono::Duration::seconds(i64::from(gap)))?;
            zone.from_local_datetime(&shifted).earliest()
        }
    }
}

fn local_day_bounds<T: chrono::TimeZone>(now: u64, zone: &T) -> Option<(u64, u64)> {
    let utc = chrono::DateTime::from_timestamp_millis(i64::try_from(now).ok()?)?;
    let date = utc.with_timezone(zone).date_naive();
    let next = date.checked_add_days(chrono::Days::new(1))?;
    let start = local_occurrence(zone, date.and_hms_opt(0, 0, 0)?)?.timestamp_millis();
    let end = local_occurrence(zone, next.and_hms_opt(0, 0, 0)?)?.timestamp_millis();
    Some((u64::try_from(start).ok()?, u64::try_from(end).ok()?))
}

fn advance_in_timezone<T: chrono::TimeZone>(
    from: u64,
    now: u64,
    repeat: RepeatRule,
    clock_ms: u32,
    zone: &T,
) -> Option<u64> {
    let step = match repeat {
        RepeatRule::None => return None,
        RepeatRule::Daily => 1u64,
        RepeatRule::Weekly => 7u64,
    };
    if from > now {
        return Some(from);
    }
    let from_utc = chrono::DateTime::from_timestamp_millis(i64::try_from(from).ok()?)?;
    let now_utc = chrono::DateTime::from_timestamp_millis(i64::try_from(now).ok()?)?;
    let start = from_utc.with_timezone(zone).date_naive();
    let today = now_utc.with_timezone(zone).date_naive();
    let elapsed = u64::try_from((today - start).num_days().max(0)).ok()?;
    let mut index = (elapsed / step).max(1);
    let time = chrono::NaiveTime::from_num_seconds_from_midnight_opt(
        clock_ms / 1_000,
        (clock_ms % 1_000) * 1_000_000,
    )?;
    for _ in 0..3 {
        let date = start.checked_add_days(chrono::Days::new(index.checked_mul(step)?))?;
        let due = local_occurrence(zone, date.and_time(time))?.timestamp_millis();
        let due = u64::try_from(due).ok()?;
        if due > now {
            return Some(due);
        }
        index = index.checked_add(1)?;
    }
    None
}

fn remember_repeat_clock(item: &mut TodoItem) {
    remember_repeat_clock_in_timezone(item, &chrono::Local);
}

fn remember_repeat_clock_in_timezone<T: chrono::TimeZone>(item: &mut TodoItem, zone: &T) {
    if item
        .repeat_clock_ms
        .is_some_and(|clock| clock >= DAY_MS as u32)
    {
        item.repeat_clock_ms = None;
    }
    if item.repeat != RepeatRule::None && item.repeat_clock_ms.is_none() {
        item.repeat_clock_ms = item.remind_at.and_then(|at| local_clock(at, zone));
    }
}

fn effective_remind_at(item: &TodoItem) -> Option<u64> {
    if item.done {
        return None;
    }
    item.snooze_until.or(item.remind_at)
}

fn dismiss_alarm(item: &mut TodoItem, now: u64) {
    dismiss_alarm_in_timezone(item, now, &chrono::Local);
}

fn dismiss_alarm_in_timezone<T: chrono::TimeZone>(item: &mut TodoItem, now: u64, zone: &T) {
    item.notification_pending = false;
    if item.repeat == RepeatRule::None {
        item.remind_at = None;
        item.snooze_until = None;
        item.fired = true;
        return;
    }
    let base = item.remind_at.or(item.snooze_until).unwrap_or(now);
    remember_repeat_clock_in_timezone(item, zone);
    item.remind_at = item
        .repeat_clock_ms
        .and_then(|clock| advance_in_timezone(base, now, item.repeat, clock, zone))
        .or_else(|| advance(base, now, item.repeat));
    item.snooze_until = None;
    item.fired = false;
}

/// More missed occurrences than this are caught up over several scans.
const MAX_MISSED_REPEATS: usize = 5_000;

/// A repeating reminder that rang and was left alone rings again at its next
/// occurrence. Missed occurrences collapse into the latest one, so a week away
/// raises one notice rather than seven. A snooze still pending wins.
fn roll_repeat_in_timezone<T: chrono::TimeZone>(item: &mut TodoItem, now: u64, zone: &T) {
    let repeat = item.repeat;
    if repeat == RepeatRule::None || !item.fired || item.done {
        return;
    }
    let Some(base) = item.remind_at else { return };
    let mut after = base.max(item.snooze_until.unwrap_or(0));
    if after > now {
        return;
    }
    remember_repeat_clock_in_timezone(item, zone);
    let clock = item.repeat_clock_ms;
    let mut latest = base;
    for _ in 0..MAX_MISSED_REPEATS {
        let next = clock
            .and_then(|clock| advance_in_timezone(latest, after, repeat, clock, zone))
            .or_else(|| advance(latest, after, repeat));
        match next {
            Some(at) if at <= now => {
                latest = at;
                after = at;
            }
            _ => break,
        }
    }
    if latest != base {
        item.remind_at = Some(latest);
        item.snooze_until = None;
        item.fired = false;
        item.notification_pending = false;
    }
}

/// A message item saved under another WhatsApp login of this profile. It stays
/// on disk, but is not listed or announced until that login returns.
fn foreign_item(
    item: &TodoItem,
    identity: Option<[u8; 32]>,
    owners: &BTreeMap<String, [u8; 32]>,
) -> bool {
    item.message.is_some()
        && identity
            .is_some_and(|current| owners.get(&item.id).is_some_and(|owner| *owner != current))
}

fn take_due(file: &mut TodoFile, now: u64, grace_until: u64) -> Vec<TodoAlarm> {
    let mut alarms = Vec::new();
    let identity = file.message_identity;
    let owners = &file.message_owners;
    for item in &mut file.items {
        if foreign_item(item, identity, owners) {
            continue;
        }
        roll_repeat_in_timezone(item, now, &chrono::Local);
        if item.done || (item.fired && !item.notification_pending) {
            continue;
        }
        if item.kind.is_watch() && now < grace_until {
            continue;
        }
        let Some(at) = effective_remind_at(item) else {
            continue;
        };
        if at <= now {
            item.fired = true;
            item.notification_pending = true;
            alarms.push(alarm_of(item));
        }
    }
    alarms
}

fn alarm_of(item: &TodoItem) -> TodoAlarm {
    let message = item.message.as_ref();
    TodoAlarm {
        id: item.id.clone(),
        title: item.title.clone(),
        chat_name: message.map(|msg| msg.chat_name.clone()).unwrap_or_default(),
        kind: item.kind,
        chat_id: message
            .and_then(|msg| msg.chat_id.clone())
            .unwrap_or_default(),
        reminder_at: effective_remind_at(item).unwrap_or_default(),
    }
}

fn still_pending(file: &TodoFile, alarms: &[TodoAlarm], now: u64) -> Vec<TodoAlarm> {
    alarms
        .iter()
        .filter_map(|alarm| {
            file.items
                .iter()
                .find(|item| {
                    item.id == alarm.id
                        && !foreign_item(item, file.message_identity, &file.message_owners)
                        && !item.done
                        && item.fired
                        && item.notification_pending
                        && effective_remind_at(item) == Some(alarm.reminder_at)
                        && alarm.reminder_at <= now
                })
                .map(alarm_of)
        })
        .collect()
}

fn acknowledge_alarms(file: &mut TodoFile, alarms: &[TodoAlarm]) {
    for item in &mut file.items {
        if item.notification_pending
            && alarms.iter().any(|alarm| {
                item.id == alarm.id && effective_remind_at(item) == Some(alarm.reminder_at)
            })
        {
            item.notification_pending = false;
        }
    }
}

fn clear_done(file: &mut TodoFile, watches: bool) {
    let identity = file.message_identity;
    let owners = &file.message_owners;
    file.items.retain(|item| {
        !item.done || item.kind.is_watch() != watches || foreign_item(item, identity, owners)
    });
}

fn snapshot_of(file: &TodoFile, now: u64, offset_minutes: i32) -> TodoSnapshot {
    let (start, end) = local_day_bounds(now, &chrono::Local).unwrap_or_else(|| {
        let start = day_start(now, offset_minutes);
        (start, start.saturating_add(DAY_MS))
    });
    snapshot_in_bounds(file, now, start, end)
}

fn snapshot_in_bounds(file: &TodoFile, now: u64, start: u64, end: u64) -> TodoSnapshot {
    let mut overdue_count = 0;
    let mut today_count = 0;
    let mut open_count = 0;
    let mut reply_open_count = 0;
    let mut alarms = Vec::new();
    let items: Vec<TodoItem> = file
        .items
        .iter()
        .filter(|item| !foreign_item(item, file.message_identity, &file.message_owners))
        .cloned()
        .collect();
    for item in &items {
        if item.done {
            continue;
        }
        if item.kind.is_watch() {
            reply_open_count += 1;
        } else {
            open_count += 1;
            if let Some(due) = item.due_at {
                if due < start {
                    overdue_count += 1;
                } else if due < end {
                    today_count += 1;
                }
            }
        }
        if item.fired && effective_remind_at(item).is_some_and(|t| t <= now) {
            alarms.push(alarm_of(item));
        }
    }
    TodoSnapshot {
        items,
        overdue_count,
        today_count,
        open_count,
        alarms,
        reply_open_count,
        stars: file.stars.clone(),
        message_identity: file.message_identity,
        message_owners: file.message_owners.clone(),
    }
}

fn add_item(file: &mut TodoFile, draft: TodoDraft, now: u64) -> Result<(), EditError> {
    // A restored item is its own record, even beside a newer one on the message.
    let merge = draft.restore.is_none();
    save_item(file, draft, now, merge)
}

fn save_item(
    file: &mut TodoFile,
    draft: TodoDraft,
    now: u64,
    merge_matching: bool,
) -> Result<(), EditError> {
    let TodoDraft {
        title,
        note,
        priority,
        due_at,
        remind_at,
        repeat,
        repeat_clock_ms,
        message,
        kind,
        chat_aliases,
        restore,
    } = draft;
    let kind = kind.unwrap_or_default();
    let message = match message {
        Some(raw) => Some(sanitize_message(raw)?),
        None => None,
    };
    // A watch has no due date. Ignore that field instead of rejecting the mark
    // when a caller still sends one.
    let due_at = if kind.is_watch() {
        None
    } else {
        checked_time(due_at)?
    };
    let remind_at = checked_time(remind_at)?;
    if repeat_clock_ms.is_some_and(|clock| clock >= DAY_MS as u32) {
        return Err(EditError::Invalid);
    }
    if let Some(msg) = message.as_ref().filter(|_| merge_matching) {
        let receipts = &file.attention_receipts;
        if let Some(existing) = file.items.iter_mut().find(|item| {
            !item.done
                && item.kind.same_class(kind)
                && same_message(item, msg, &chat_aliases)
                && file.message_owners.get(&item.id) == file.message_identity.as_ref()
                && !attention_owns_destination(receipts, &item.id)
        }) {
            // A second "add" of the same message keeps the title the user gave
            // it. Only an untitled item takes the message's first line.
            // Marking the other reply kind switches the open watch.
            if kind.is_watch() {
                if existing.kind != kind {
                    existing.created_at = now.max(existing.created_at.saturating_add(1));
                }
                existing.kind = kind;
            }
            if existing.title.trim().is_empty() {
                let fallback = title
                    .as_deref()
                    .map(|title| one_line(title, 300))
                    .filter(|title| !title.is_empty());
                existing.title = fallback.unwrap_or_else(|| default_title(msg));
            }
            if !kind.is_watch() {
                if let Some(due) = due_at {
                    existing.due_at = Some(due);
                }
            }
            if let Some(remind) = remind_at {
                existing.remind_at = Some(remind);
                existing.snooze_until = None;
                existing.fired = false;
                existing.notification_pending = false;
                existing.repeat_clock_ms = if existing.repeat == RepeatRule::None {
                    None
                } else {
                    repeat_clock_ms
                };
            }
            // A second "add" of the same message refreshes the link. It must
            // not clear a note, priority, or repeat the user already set.
            let incoming = msg.clone();
            let previous = existing.message.take();
            existing.message = Some(match previous {
                Some(previous) => merge_message(previous, incoming),
                None => incoming,
            });
            remember_repeat_clock(existing);
            return Ok(());
        }
    }
    if kind.is_watch()
        && message
            .as_ref()
            .and_then(|msg| msg.chat_id.as_ref())
            .is_none()
    {
        return Err(EditError::Invalid);
    }
    if file.items.len() >= MAX_TODOS {
        return Err(EditError::Full);
    }
    let title = title
        .as_deref()
        .map(|title| one_line(title, 300))
        .filter(|title| !title.is_empty());
    let title = if let Some(title) = title {
        title
    } else if let Some(msg) = &message {
        default_title(msg)
    } else {
        return Err(EditError::Invalid);
    };
    file.next_seq = file.next_seq.saturating_add(1);
    let mut item = TodoItem {
        id: format!("todo-{}-{}", file.next_seq, now % 1_000_000_000),
        title,
        note: clean(note.as_deref().unwrap_or(""), 4_000),
        message,
        priority: if kind.is_watch() {
            Priority::Normal
        } else {
            priority.unwrap_or_default()
        },
        due_at,
        remind_at,
        snooze_until: None,
        repeat: if kind.is_watch() {
            RepeatRule::None
        } else {
            repeat.unwrap_or_default()
        },
        repeat_clock_ms: if kind.is_watch() || repeat.unwrap_or_default() == RepeatRule::None {
            None
        } else {
            repeat_clock_ms
        },
        fired: false,
        notification_pending: false,
        done: false,
        created_at: now,
        completed_at: None,
        kind,
    };
    if let Some(restore) = restore {
        if valid_todo_id(&restore.id) && !file.items.iter().any(|have| have.id == restore.id) {
            item.id = restore.id;
        }
        item.created_at = restore.created_at;
        item.done = restore.done;
        item.fired = restore.fired;
        item.completed_at = restore.completed_at.filter(|_| restore.done);
        item.snooze_until = checked_time(restore.snooze_until)?;
    }
    remember_repeat_clock(&mut item);
    if item.message.is_some() {
        if let Some(identity) = file.message_identity {
            file.message_owners.insert(item.id.clone(), identity);
        }
    }
    file.items.push(item);
    Ok(())
}

fn attention_owns_destination(
    receipts: &BTreeMap<String, AttentionReceipt>,
    item_id: &str,
) -> bool {
    receipts.values().any(|receipt| {
        !receipt.undone
            && receipt.created_fingerprint.is_some()
            && receipt.destination_id == item_id
    })
}

fn is_attention_destination(
    file: &TodoFile,
    item: &TodoItem,
    source: &TodoMessageRef,
    kind: ItemKind,
) -> bool {
    if item.done
        || !item.kind.same_class(kind)
        || source.chat_id.is_none()
        || file.message_owners.get(&item.id) != file.message_identity.as_ref()
    {
        return false;
    }
    let Some(message) = &item.message else {
        return false;
    };
    // Older records can use a bare ID. Only fall back to the token when the
    // chat matches and either side lacks the full message identity.
    message.chat_id == source.chat_id
        && (message.msg_id == source.msg_id
            || ((!message.msg_id.contains('_') || !source.msg_id.contains('_'))
                && message.msg_token == source.msg_token))
        && !attention_owns_destination(&file.attention_receipts, &item.id)
}

fn item_fingerprint(item: &TodoItem) -> Result<[u8; 32], EditError> {
    let bytes = serde_json::to_vec(item).map_err(|_| EditError::Invalid)?;
    Ok(Sha256::digest(bytes).into())
}

fn transfer_item(
    file: &mut TodoFile,
    operation_id: &str,
    draft: TodoDraft,
    existing_id: Option<&str>,
    auto_star: bool,
    now: u64,
) -> Result<String, EditError> {
    if operation_id.len() != 32 || !operation_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(EditError::Invalid);
    }
    if let Some(receipt) = file.attention_receipts.get(operation_id) {
        return if receipt.undone {
            Err(EditError::Invalid)
        } else {
            Ok(receipt.destination_id.clone())
        };
    }
    let kind = draft.kind.unwrap_or_default();
    let source = sanitize_message(draft.message.clone().ok_or(EditError::Invalid)?)?;
    if source.chat_id.is_none() {
        return Err(EditError::Invalid);
    }
    let (destination_id, created_fingerprint) = if let Some(id) = existing_id {
        let item = file
            .items
            .iter()
            .find(|item| item.id == id && is_attention_destination(file, item, &source, kind))
            .ok_or(EditError::Missing)?;
        (item.id.clone(), None)
    } else {
        save_item(file, draft, now, false)?;
        if auto_star {
            enroll_star(file);
        }
        let item = file.items.last().ok_or(EditError::Missing)?;
        (item.id.clone(), Some(item_fingerprint(item)?))
    };
    file.attention_receipts.insert(
        operation_id.into(),
        AttentionReceipt {
            destination_id: destination_id.clone(),
            identity: file.message_identity,
            created_fingerprint,
            undone: false,
            undo_result: None,
        },
    );
    Ok(destination_id)
}

fn undo_transfer_for_identity(
    file: &mut TodoFile,
    operation_id: &str,
    identity: [u8; 32],
) -> Result<AttentionUndo, EditError> {
    require_identity(file, Some(identity))?;
    let receipt = file
        .attention_receipts
        .get(operation_id)
        .ok_or(EditError::Missing)?;
    if !receipt.belongs_to(identity) {
        return Err(EditError::IdentityChanged);
    }
    let destination = receipt.destination_id.clone();
    if file.items.iter().any(|item| item.id == destination) {
        require_message_owner(file, &destination, Some(identity))?;
    }
    undo_transfer(file, operation_id)
}

fn undo_transfer(file: &mut TodoFile, operation_id: &str) -> Result<AttentionUndo, EditError> {
    let receipt = file
        .attention_receipts
        .get_mut(operation_id)
        .ok_or(EditError::Missing)?;
    if let Some(result) = receipt.undo_result {
        return Ok(result);
    }
    let destination = file
        .items
        .iter()
        .position(|item| item.id == receipt.destination_id);
    let result = if let Some(index) = destination {
        if let Some(fingerprint) = receipt.created_fingerprint {
            if item_fingerprint(&file.items[index])? == fingerprint {
                file.items.remove(index);
                AttentionUndo::Removed
            } else {
                AttentionUndo::Kept
            }
        } else {
            AttentionUndo::Kept
        }
    } else {
        AttentionUndo::AlreadyAbsent
    };
    receipt.created_fingerprint = None;
    receipt.undone = true;
    receipt.undo_result = Some(result);
    Ok(result)
}

fn update_item(file: &mut TodoFile, patch: TodoPatch) -> Result<(), EditError> {
    let item = find_mut(file, &patch.id)?;
    if let Some(kind) = patch.kind {
        if item.kind.is_watch() && kind.is_watch() {
            if item.kind != kind {
                item.created_at = now_ms().max(item.created_at.saturating_add(1));
            }
            item.kind = kind;
        } else if kind != item.kind {
            return Err(EditError::Invalid);
        }
    }
    let watch = item.kind.is_watch();
    if let Some(title) = patch.title.as_deref() {
        let title = one_line(title, 300);
        if title.is_empty() {
            return Err(EditError::Invalid);
        }
        item.title = title;
    }
    if let Some(note) = patch.note {
        item.note = clean(&note, 4_000);
    }
    if !watch {
        if let Some(priority) = patch.priority {
            item.priority = priority;
        }
        if patch.clear_due.unwrap_or(false) {
            item.due_at = None;
        } else if let Some(due) = checked_time(patch.due_at)? {
            item.due_at = Some(due);
        }
    }
    if patch.clear_remind.unwrap_or(false) {
        item.remind_at = None;
        item.snooze_until = None;
        item.fired = true;
        item.notification_pending = false;
        item.repeat_clock_ms = None;
    } else if let Some(remind) = checked_time(patch.remind_at)? {
        item.remind_at = Some(remind);
        item.snooze_until = None;
        item.fired = false;
        item.notification_pending = false;
        item.repeat_clock_ms = None;
    }
    if let Some(repeat) = patch.repeat.filter(|_| !watch) {
        item.repeat = repeat;
        if repeat == RepeatRule::None {
            item.repeat_clock_ms = None;
        }
    }
    remember_repeat_clock(item);
    Ok(())
}

fn find_mut<'a>(file: &'a mut TodoFile, id: &str) -> Result<&'a mut TodoItem, EditError> {
    file.items
        .iter_mut()
        .find(|item| item.id == id)
        .ok_or(EditError::Missing)
}

fn merge_message(previous: TodoMessageRef, incoming: TodoMessageRef) -> TodoMessageRef {
    let mut merged = incoming;
    // Prefer the compound id, which carries the chat, so Jump can open the
    // exact message even if the page later reports only the bare token.
    if chat_from_compound(&merged.msg_id).is_none()
        && chat_from_compound(&previous.msg_id).is_some()
    {
        merged.msg_id = previous.msg_id;
    }
    if merged.snippet.is_empty() {
        merged.snippet = previous.snippet;
    }
    if merged.chat_name.is_empty() {
        merged.chat_name = previous.chat_name;
    }
    if merged.sender.is_empty() {
        merged.sender = previous.sender;
    }
    if merged.chat_id.is_none() {
        merged.chat_id = previous.chat_id;
    }
    if merged.msg_timestamp.is_none() {
        merged.msg_timestamp = previous.msg_timestamp;
    }
    if merged.kind == "other" && previous.kind != "other" {
        merged.kind = previous.kind;
    }
    if merged.msg_epoch.is_none() {
        merged.msg_epoch = previous.msg_epoch;
    }
    merged
}

/// The same message in the same chat. A broadcast reaches several chats with
/// one id token, so the token alone does not identify a message.
fn same_message(item: &TodoItem, msg: &TodoMessageRef, chat_aliases: &[String]) -> bool {
    let Some(existing) = &item.message else {
        return false;
    };
    let same_id = !msg.msg_id.is_empty() && existing.msg_id == msg.msg_id;
    let same_token = !msg.msg_token.is_empty() && existing.msg_token == msg.msg_token;
    let normalize =
        |id: &str| canonical_chat_id(id).map(|id| id.replace("@s.whatsapp.net", "@c.us"));
    match (
        existing.chat_id.as_deref().and_then(normalize),
        msg.chat_id.as_deref().and_then(normalize),
    ) {
        (Some(saved), Some(incoming)) => {
            (same_id || same_token)
                && (saved == incoming
                    || chat_aliases
                        .iter()
                        .any(|alias| normalize(alias).as_deref() == Some(saved.as_str())))
        }
        _ => same_id,
    }
}

pub(crate) fn schedule_message_ref(
    raw: TodoMessageRef,
    chat: &str,
) -> Result<TodoMessageRef, String> {
    let message = sanitize_message(raw).map_err(EditError::message)?;
    let normalize =
        |id: &str| canonical_chat_id(id).map(|id| id.replace("@s.whatsapp.net", "@c.us"));
    let chat = normalize(chat).ok_or("invalid_chat")?;
    if message.chat_id.as_deref().and_then(normalize).as_deref() != Some(chat.as_str())
        || chat_from_compound(&message.msg_id)
            .and_then(|id| normalize(&id))
            .is_some_and(|id| id != chat)
    {
        return Err("invalid_message".into());
    }
    Ok(message)
}

fn sanitize_message(raw: TodoMessageRef) -> Result<TodoMessageRef, EditError> {
    let msg_id = one_line(&raw.msg_id, 180);
    if !valid_stored_msg_id(&msg_id) {
        return Err(EditError::Invalid);
    }
    let derived = message_token(&msg_id);
    let token = if !derived.is_empty() {
        derived
    } else {
        message_token(raw.msg_token.trim())
    };
    if token.is_empty() {
        return Err(EditError::Invalid);
    }
    let chat_id = raw
        .chat_id
        .as_deref()
        .and_then(canonical_chat_id)
        .or_else(|| chat_from_compound(&msg_id));
    let timestamp = raw
        .msg_timestamp
        .as_deref()
        .map(|value| one_line(value, 64))
        .filter(|value| !value.is_empty());
    let msg_epoch = raw.msg_epoch.filter(|time| valid_time(*time));
    Ok(TodoMessageRef {
        msg_id,
        msg_token: token,
        chat_id,
        chat_name: one_line(&raw.chat_name, 160),
        sender: one_line(&raw.sender, 160),
        snippet: clean(&raw.snippet, 1_000),
        msg_timestamp: timestamp,
        kind: normalize_kind(&raw.kind),
        msg_epoch,
    })
}

fn valid_stored_msg_id(id: &str) -> bool {
    if id.is_empty() || id.len() > 180 {
        return false;
    }
    // `:` is the device suffix on a participant jid (`1555:14@lid`).
    if !id
        .bytes()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'@' | b'.' | b'_' | b'-' | b'+' | b':'))
    {
        return false;
    }
    if id.starts_with("true_") || id.starts_with("false_") {
        let mut bare = id.to_string();
        bare.retain(|c| c != ':');
        return crate::voice::valid_message_id(&bare);
    }
    (16..=80).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_alphanumeric())
}

/// `1555:14@lid` and `1555@lid` are the same chat. Status broadcasts are not chats.
pub(crate) fn canonical_chat_id(id: &str) -> Option<String> {
    let id = id.trim();
    if id.is_empty() || id.len() > 120 {
        return None;
    }
    let (local, host) = id.split_once('@')?;
    let local = local.split_once(':').map(|(user, _)| user).unwrap_or(local);
    let host = host.to_ascii_lowercase();
    if host == "broadcast" || host.contains(':') {
        return None;
    }
    let chat = format!("{local}@{host}");
    valid_chat_id(&chat).then_some(chat)
}

fn valid_chat_id(id: &str) -> bool {
    id.len() <= 120
        && is_jid(id)
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'@' | b'.' | b'_' | b'-' | b'+'))
}

pub(crate) fn chat_from_compound(id: &str) -> Option<String> {
    let rest = id
        .strip_prefix("true_")
        .or_else(|| id.strip_prefix("false_"))?;
    let (chat, _) = rest.split_once('_')?;
    canonical_chat_id(chat)
}

fn normalize_kind(kind: &str) -> String {
    match kind {
        "text" | "voice" | "image" | "video" | "document" => kind.to_string(),
        _ => "other".to_string(),
    }
}

fn default_title(msg: &TodoMessageRef) -> String {
    let line = msg.snippet.lines().next().unwrap_or("").trim();
    if !line.is_empty() {
        return one_line(line, 300);
    }
    tr("Mensagem do WhatsApp").into_owned()
}

fn checked_time(value: Option<u64>) -> Result<Option<u64>, EditError> {
    match value {
        Some(time) if !valid_time(time) => Err(EditError::Invalid),
        other => Ok(other),
    }
}

fn valid_time(time: u64) -> bool {
    (MIN_TIME..=MAX_TIME).contains(&time)
}

fn valid_todo_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("todo-") else {
        return false;
    };
    !rest.is_empty() && rest.len() <= 40 && rest.bytes().all(|c| c.is_ascii_digit() || c == b'-')
}

fn clean(value: &str, max_chars: usize) -> String {
    value
        .chars()
        .filter(|ch| *ch == '\n' || *ch == '\t' || !ch.is_control())
        .take(max_chars)
        .collect()
}

fn one_line(value: &str, max_chars: usize) -> String {
    clean(value, max_chars)
        .replace(['\n', '\r', '\t'], " ")
        .trim()
        .to_string()
}

fn clip_chars(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn account_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if !valid_account_id(id) {
        return Err(tr("Dados da tarefa inválidos.").into());
    }
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|err| err.to_string())?
        .join("todos")
        .join(format!("{id}.json")))
}

fn read_file(path: &Path) -> Result<TodoFile, String> {
    match crate::jsonfile::read_cached(path) {
        Loaded::Ok(mut file) | Loaded::Recovered(mut file) => {
            normalize(&mut file);
            Ok(file)
        }
        Loaded::Missing => Ok(TodoFile::default()),
        Loaded::Corrupt => {
            crate::jsonfile::preserve_corrupt(path);
            crate::dlog::log("todo: unreadable file and backup");
            Err("todo_storage_corrupt".into())
        }
    }
}

fn write_file(path: &Path, file: &TodoFile) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|err| err.to_string())?;
    }
    crate::jsonfile::save(path, file).map_err(|err| err.to_string())
}

fn normalize(file: &mut TodoFile) {
    file.items.retain(|item| valid_todo_id(&item.id));
    let used: std::collections::HashSet<&str> = file
        .items
        .iter()
        .map(|item| item.id.as_str())
        .chain(
            file.stars
                .iter()
                .flat_map(|star| star.item_ids.iter().map(String::as_str)),
        )
        .collect();
    file.message_owners
        .retain(|id, _| used.contains(id.as_str()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_account_deletion_keeps_the_todo_list() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("default.json");
        std::fs::create_dir(&path).unwrap();
        let backup = crate::jsonfile::backup_path(&path);
        std::fs::write(&backup, b"recovery data").unwrap();
        let error = delete_account_file(&path).unwrap_err();
        assert!(error.contains(&path.display().to_string()));
        // The backup is removed first, so a failure on the list itself never
        // leaves an account whose list is gone but whose backup remains.
        assert!(!backup.exists());
        assert!(path.exists());
    }

    #[test]
    fn verified_lid_migration_preserves_message_and_star_ownership() {
        let phone = identity_digest("111@c.us").unwrap();
        let lid = legacy_lid_digest("111@c.us", Some("999@lid"))
            .unwrap()
            .unwrap();
        let unrelated = identity_digest("222@c.us").unwrap();
        let mut file = TodoFile {
            message_identity: Some(lid),
            ..Default::default()
        };
        file.message_owners.insert("old".into(), lid);
        file.message_owners.insert("other".into(), unrelated);
        file.attention_receipts.insert(
            "operation".into(),
            AttentionReceipt {
                destination_id: "old".into(),
                identity: Some(lid),
                created_fingerprint: None,
                undone: false,
                undo_result: None,
            },
        );
        migrate_lid_owners(&mut file, phone, Some(lid));
        bind_identity(&mut file, phone);
        assert_eq!(file.message_identity, Some(phone));
        assert_eq!(file.message_owners["old"], phone);
        assert_eq!(file.attention_receipts["operation"].identity, Some(phone));
        assert_eq!(file.message_owners["other"], unrelated);
        assert!(legacy_lid_digest("111@lid", Some("999@lid")).is_err());
        assert!(legacy_lid_digest("111@c.us", Some("222@c.us")).is_err());
        assert_eq!(legacy_lid_digest("111@c.us", None).unwrap(), None);
    }

    #[test]
    fn migration_and_relink_keep_message_owners_and_stars_separate() {
        let now = 1_700_000_100_000;
        let source = format!("false_15551212@c.us_{}", "A".repeat(20));
        let mut file = TodoFile::default();
        let mut legacy = draft_message(&source);
        legacy.kind = Some(ItemKind::Waiting);
        add_item(&mut file, legacy, now).unwrap();
        enroll_star(&mut file);
        let first_id = file.items[0].id.clone();
        let fingerprint_before = item_fingerprint(&file.items[0]).unwrap();

        bind_identity(&mut file, [1; 32]);
        assert_eq!(file.message_owners.get(&first_id), Some(&[1; 32]));
        assert_eq!(
            item_fingerprint(&file.items[0]).unwrap(),
            fingerprint_before
        );
        let serialized = serde_json::to_string(&file).unwrap();
        let mut file: TodoFile = serde_json::from_str(&serialized).unwrap();
        bind_identity(&mut file, [2; 32]);
        let mut second = draft_message(&source);
        second.kind = Some(ItemKind::Waiting);
        add_item(&mut file, second, now + 1).unwrap();
        enroll_star(&mut file);
        let second_id = file.items[1].id.clone();
        assert_eq!(file.message_owners.get(&first_id), Some(&[1; 32]));
        assert_eq!(file.message_owners.get(&second_id), Some(&[2; 32]));
        assert_eq!(file.stars.len(), 2);
        assert_eq!(
            require_message_owner(&file, &first_id, Some([1; 32])),
            Err(EditError::IdentityChanged)
        );
        assert_eq!(
            require_message_owner(&file, &first_id, Some([2; 32])),
            Err(EditError::IdentityChanged)
        );
        assert_eq!(
            require_message_owner(&file, &second_id, Some([2; 32])),
            Ok(())
        );
        let message = file.items[0].message.clone().unwrap();
        assert!(!is_attention_destination(
            &file,
            &file.items[0],
            &message,
            ItemKind::Waiting
        ));
        assert!(is_attention_destination(
            &file,
            &file.items[1],
            &message,
            ItemKind::Waiting
        ));

        file.items.retain(|item| item.id != first_id);
        normalize(&mut file);
        assert_eq!(
            file.message_owners.get(&first_id),
            Some(&[1; 32]),
            "pending star cleanup keeps its owner"
        );
        file.stars.retain(|star| !star.item_ids.contains(&first_id));
        normalize(&mut file);
        assert!(!file.message_owners.contains_key(&first_id));
    }

    #[test]
    fn a_late_reply_cannot_clear_a_reopened_or_changed_watch() {
        let now = 1_700_000_100_000;
        let mut file = TodoFile::default();
        let mut draft = draft_message(&format!("false_15551212@c.us_{}", "F".repeat(20)));
        draft.kind = Some(ItemKind::Waiting);
        add_item(&mut file, draft, now).unwrap();
        let item = &mut file.items[0];
        let guard = WatchGuard {
            created_at: item.created_at,
            kind: item.kind,
            msg_id: item.message.as_ref().unwrap().msg_id.clone(),
            msg_epoch: item.message.as_ref().unwrap().msg_epoch,
            identity: None,
        };
        set_done(item, true, now);
        set_done(item, false, now);
        assert!(item.created_at > guard.created_at);
        assert_eq!(
            set_done_checked(item, true, Some(&guard), now),
            Err(EditError::StaleWatch)
        );
        assert!(!item.done);
        let fresh = WatchGuard {
            created_at: item.created_at,
            ..guard
        };
        assert!(set_done_checked(item, true, Some(&fresh), now).is_ok());
        set_done(item, false, now);
        item.kind = ItemKind::Owe;
        assert_eq!(
            set_done_checked(item, true, Some(&fresh), now),
            Err(EditError::StaleWatch)
        );
    }

    #[test]
    fn staged_reminder_is_retried_after_an_interruption_until_acknowledged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("todos.json");
        let now = 1_700_000_100_000;
        let mut file = TodoFile::default();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("Call".into()),
                note: None,
                priority: None,
                due_at: None,
                remind_at: Some(now - 1_000),
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            now - DAY_MS,
        )
        .unwrap();
        let staged = take_due(&mut file, now, 0);
        assert_eq!(staged.len(), 1);
        write_file(&path, &file).unwrap();

        // Simulate a lock or process exit before notification delivery.
        let mut recovered = read_file(&path).unwrap();
        let retry = take_due(&mut recovered, now + 1, 0);
        assert_eq!(retry.len(), 1);
        assert_eq!(retry[0].id, staged[0].id);
        acknowledge_alarms(&mut recovered, &retry);
        write_file(&path, &recovered).unwrap();
        assert!(take_due(&mut read_file(&path).unwrap(), now + 2, 0).is_empty());
    }

    #[test]
    fn a_failed_notification_remains_pending_when_another_was_delivered() {
        let now = 1_700_000_100_000;
        let mut file = TodoFile::default();
        for title in ["First", "Second"] {
            add_item(
                &mut file,
                TodoDraft {
                    title: Some(title.into()),
                    note: None,
                    priority: None,
                    due_at: None,
                    remind_at: Some(now - 1_000),
                    repeat: None,
                    repeat_clock_ms: None,
                    message: None,
                    kind: None,
                    chat_aliases: Vec::new(),
                    restore: None,
                },
                now - DAY_MS,
            )
            .unwrap();
        }
        let staged = take_due(&mut file, now, 0);
        acknowledge_alarms(&mut file, &staged[..1]);
        let retry = take_due(&mut file, now + 1, 0);
        assert_eq!(retry.len(), 1);
        assert_eq!(retry[0].title, "Second");
    }

    #[test]
    fn completed_or_rescheduled_reminders_are_not_delivered_from_a_stale_scan() {
        let now = 1_700_000_100_000;
        let mut file = TodoFile::default();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("Call".into()),
                note: None,
                priority: None,
                due_at: None,
                remind_at: Some(now - 1_000),
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            now - DAY_MS,
        )
        .unwrap();
        let staged = take_due(&mut file, now, 0);
        file.items[0].snooze_until = Some(now + 60_000);
        file.items[0].fired = false;
        file.items[0].notification_pending = false;
        assert!(still_pending(&file, &staged, now).is_empty());
        let new_alarm = take_due(&mut file, now + 60_000, 0);
        acknowledge_alarms(&mut file, &staged);
        assert!(file.items[0].notification_pending);
        set_done(&mut file.items[0], true, now + 60_000);
        assert!(still_pending(&file, &new_alarm, now + 60_000).is_empty());
    }

    #[test]
    fn staged_reminders_use_edits_made_before_delivery() {
        let now = 1_700_000_100_000;
        let mut file = TodoFile::default();
        let mut draft = draft_message(&format!("false_15551212@c.us_{}", "A".repeat(20)));
        draft.title = Some("Old title".into());
        draft.kind = Some(ItemKind::Waiting);
        draft.remind_at = Some(now - 1_000);
        add_item(&mut file, draft, now - DAY_MS).unwrap();
        let staged = take_due(&mut file, now, 0);
        file.items[0].title = "Updated title".into();
        file.items[0].kind = ItemKind::Owe;
        file.items[0].message.as_mut().unwrap().chat_name = "Updated chat".into();
        let current = still_pending(&file, &staged, now);
        assert_eq!(current.len(), 1);
        assert_eq!(current[0].title, "Updated title");
        assert_eq!(current[0].kind, ItemKind::Owe);
        assert_eq!(current[0].chat_name, "Updated chat");
    }

    #[test]
    fn an_old_fired_reminder_is_not_reannounced_during_upgrade() {
        let mut file: TodoFile = serde_json::from_str(
            r#"{"items":[{"id":"todo-1-1","fired":true,"remind_at":1700000000000}]}"#,
        )
        .unwrap();
        assert!(take_due(&mut file, 1_700_000_100_000, 0).is_empty());
    }

    #[test]
    fn late_todo_edit_does_not_recreate_a_removed_account_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut accounts = crate::accounts::AccountsFile::default();
        let account = crate::accounts::add(&mut accounts, "Second");
        let path = dir.path().join("account.json");
        edit_registered(&accounts, &account.id, &path, 0, |file| {
            file.next_seq = 5;
            Ok(())
        })
        .unwrap();
        assert!(path.exists());
        crate::accounts::remove(&mut accounts, &account.id).unwrap();
        std::fs::remove_file(&path).unwrap();
        let mut ran = false;
        let result = edit_registered(&accounts, &account.id, &path, 0, |_| {
            ran = true;
            Ok(())
        });
        assert_eq!(result.err().as_deref(), Some("account_unavailable"));
        assert!(!ran);
        assert!(!path.exists());
    }

    fn scratch(name: &str) -> PathBuf {
        use std::sync::atomic::AtomicU64;
        static N: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "whatrust-todo-{name}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn message(id: &str) -> TodoMessageRef {
        TodoMessageRef {
            msg_id: id.into(),
            msg_token: message_token(id),
            chat_id: None,
            chat_name: "Ada".into(),
            sender: "Ada".into(),
            snippet: "please send the file".into(),
            msg_timestamp: Some("12:41".into()),
            kind: "text".into(),
            msg_epoch: None,
        }
    }

    #[test]
    fn scheduled_link_must_match_the_schedule_chat() {
        let mut source = message("false_123@c.us_ABCDEF1234567890");
        source.chat_id = Some("123@c.us".into());
        assert!(schedule_message_ref(source.clone(), "123@c.us").is_ok());
        assert!(schedule_message_ref(source.clone(), "123@s.whatsapp.net").is_ok());
        assert!(schedule_message_ref(source.clone(), "456@c.us").is_err());
        source.chat_id = Some("456@c.us".into());
        assert!(schedule_message_ref(source, "456@c.us").is_err());
    }

    #[test]
    fn linked_messages_match_only_the_same_chat_and_message() {
        let mut source = message("false_123@c.us_ABCDEF1234567890");
        source.chat_id = Some("123@c.us".into());
        let mut bare = message("ABCDEF1234567890");
        bare.chat_id = source.chat_id.clone();
        assert!(same_linked_message(&source, &bare));
        let mut alias = source.clone();
        alias.chat_id = Some("123@s.whatsapp.net".into());
        alias.msg_id = alias.msg_id.replace("@c.us", "@s.whatsapp.net");
        assert!(same_linked_message(&source, &alias));
        bare.chat_id = Some("456@c.us".into());
        assert!(!same_linked_message(&source, &bare));
        bare.chat_id = source.chat_id.clone();
        bare.msg_id.clear();
        bare.msg_token.clear();
        assert!(!same_linked_message(&source, &bare));
        let mut other = source.clone();
        other.msg_id = "true_123@c.us_ABCDEF1234567890".into();
        assert!(!same_linked_message(&source, &other));
    }

    fn draft_message(id: &str) -> TodoDraft {
        TodoDraft {
            title: Some("please send the file".into()),
            note: None,
            priority: Some(Priority::High),
            due_at: None,
            remind_at: None,
            repeat: None,
            repeat_clock_ms: None,
            message: Some(message(id)),
            kind: None,
            chat_aliases: Vec::new(),
            restore: None,
        }
    }

    #[test]
    fn attention_transfer_reuses_receipt_and_keeps_distinct_items_on_one_message() {
        let mut file = TodoFile::default();
        let source = "false_15551212@c.us_3EB0AAAAAAAAAAAAAAAAAA";
        let quote = "0123456789abcdef0123456789abcdef";
        let invoice = "1123456789abcdef0123456789abcdef";
        let now = 1_700_000_000_000;
        let first =
            transfer_item(&mut file, quote, draft_message(source), None, true, now).unwrap();
        let mut file: TodoFile =
            serde_json::from_slice(&serde_json::to_vec(&file).unwrap()).unwrap();
        let retry =
            transfer_item(&mut file, quote, draft_message(source), None, true, now).unwrap();
        assert_eq!(first, retry);
        let second =
            transfer_item(&mut file, invoice, draft_message(source), None, true, now).unwrap();
        assert_ne!(first, second);
        assert_eq!(file.items.len(), 2);
        assert_eq!(file.stars[0].item_ids, [first.clone(), second.clone()]);
        add_item(&mut file, draft_message(source), now).unwrap();
        assert_eq!(file.items.len(), 3);

        assert_eq!(undo_transfer(&mut file, quote), Ok(AttentionUndo::Removed));
        assert_eq!(undo_transfer(&mut file, quote), Ok(AttentionUndo::Removed));
        assert!(!file.items.iter().any(|item| item.id == first));
        assert_eq!(
            transfer_item(&mut file, quote, draft_message(source), None, true, now),
            Err(EditError::Invalid)
        );
        // A receipt also wins if the user deleted the destination in To-Do.
        file.items.retain(|item| item.id != second);
        let retry =
            transfer_item(&mut file, invoice, draft_message(source), None, true, now).unwrap();
        assert_eq!(second, retry);
        assert_eq!(file.items.len(), 1);
        assert_eq!(
            undo_transfer(&mut file, invoice),
            Ok(AttentionUndo::AlreadyAbsent)
        );
    }

    #[test]
    fn attention_undo_preserves_edits_and_linking_preserves_reply_direction() {
        let mut file = TodoFile::default();
        let source = "false_15551212@c.us_3EB0AAAAAAAAAAAAAAAAAA";
        let operation = "0123456789abcdef0123456789abcdef";
        let link = "1123456789abcdef0123456789abcdef";
        let now = 1_700_000_000_000;
        let mut waiting = draft_message(source);
        waiting.kind = Some(ItemKind::Waiting);
        let id = transfer_item(&mut file, operation, waiting, None, false, now).unwrap();
        find_mut(&mut file, &id).unwrap().title = "Keep my custom title".into();
        assert_eq!(undo_transfer(&mut file, operation), Ok(AttentionUndo::Kept));
        let mut owe = draft_message(source);
        owe.kind = Some(ItemKind::Owe);
        owe.remind_at = Some(now + DAY_MS);
        let original = file.items[0].clone();
        assert_eq!(
            transfer_item(&mut file, link, owe, Some(&id), true, now),
            Ok(id)
        );
        assert_eq!(file.items.as_slice(), std::slice::from_ref(&original));
        assert!(file.stars.is_empty());
        assert_eq!(undo_transfer(&mut file, link), Ok(AttentionUndo::Kept));
        assert_eq!(file.items, [original]);
    }

    #[test]
    fn transfer_undo_never_changes_a_destination_owned_by_another_login() {
        let mut file = TodoFile::default();
        let first = [1; 32];
        let second = [2; 32];
        bind_identity(&mut file, first);
        let operation = "0123456789abcdef0123456789abcdef";
        let source = "false_15551212@c.us_3EB0AAAAAAAAAAAAAAAAAA";
        let id = transfer_item(
            &mut file,
            operation,
            draft_message(source),
            None,
            false,
            1000,
        )
        .unwrap();
        bind_identity(&mut file, second);

        assert_eq!(
            undo_transfer_for_identity(&mut file, operation, first),
            Err(EditError::IdentityChanged)
        );
        assert_eq!(
            undo_transfer_for_identity(&mut file, operation, second),
            Err(EditError::IdentityChanged)
        );
        assert!(file.items.iter().any(|item| item.id == id));
        assert!(!file.attention_receipts[operation].undone);

        let mut deleted = file.clone();
        deleted.items.clear();
        assert_eq!(
            undo_transfer_for_identity(&mut deleted, operation, second),
            Err(EditError::IdentityChanged)
        );
        bind_identity(&mut deleted, first);
        assert_eq!(
            undo_transfer_for_identity(&mut deleted, operation, first),
            Ok(AttentionUndo::AlreadyAbsent)
        );

        bind_identity(&mut file, first);
        assert_eq!(
            undo_transfer_for_identity(&mut file, operation, first),
            Ok(AttentionUndo::Removed)
        );
    }

    #[test]
    fn star_enrollment_shares_message_and_survives_round_trip() {
        let mut file = TodoFile::default();
        let id = format!("false_15551212@c.us_{}", "A".repeat(22));
        add_item(&mut file, draft_message(&id), 1_700_000_000_000).unwrap();
        enroll_star(&mut file);
        let mut watch = draft_message(&id);
        watch.kind = Some(ItemKind::Waiting);
        watch.message.as_mut().unwrap().chat_id = Some("15551212@c.us".into());
        add_item(&mut file, watch, 1_700_000_000_001).unwrap();
        enroll_star(&mut file);
        assert_eq!(file.stars.len(), 1);
        assert_eq!(file.stars[0].item_ids.len(), 2);
        let restored: TodoFile =
            serde_json::from_str(&serde_json::to_string(&file).unwrap()).unwrap();
        assert_eq!(restored, file);
        let old: TodoFile = serde_json::from_str(r#"{"next_seq":0,"items":[]}"#).unwrap();
        assert!(old.stars.is_empty());
    }

    #[test]
    fn account_ids_cannot_escape_the_todo_directory() {
        assert!(valid_account_id("default"));
        assert!(valid_account_id("acct-12"));
        assert!(!valid_account_id("acct-"));
        assert!(!valid_account_id("acct-12a"));
        assert!(!valid_account_id("../default"));
        assert!(!valid_account_id("default/../../x"));
        assert!(!valid_account_id(""));
    }

    #[test]
    fn message_token_matches_both_whatsapp_id_shapes() {
        let web = "3EB0".to_string() + &"A".repeat(18);
        let group = format!("false_15551212@c.us_{web}_5511999@c.us");
        assert_eq!(message_token(&group), web);
        let android = "D".repeat(32);
        assert_eq!(
            message_token(&format!("true_120363@g.us_{android}")),
            android
        );
        assert_eq!(message_token(&web), web);
        assert_eq!(message_token("123456789@c.us"), "");
        assert_eq!(message_token(&format!("false_not-a-jid_{web}")), "");
    }

    #[test]
    fn adding_the_same_message_updates_the_open_item() {
        let mut file = TodoFile::default();
        let id = format!("false_15551212@c.us_{}", "A".repeat(20));
        add_item(&mut file, draft_message(&id), 1_700_000_000_000).unwrap();
        let mut again = draft_message(&id);
        again.remind_at = Some(1_700_000_100_000);
        again.title = Some("the snippet again".into());
        file.items[0].note = "keep this".into();
        file.items[0].repeat = RepeatRule::Weekly;
        file.items[0].title = "call about the invoice".into();
        again.note = Some(String::new());
        again.priority = Some(Priority::Low);
        again.repeat = Some(RepeatRule::None);
        if let Some(msg) = again.message.as_mut() {
            msg.snippet.clear();
            msg.chat_name.clear();
            msg.sender.clear();
            msg.kind = "other".into();
        }
        add_item(&mut file, again, 1_700_000_000_100).unwrap();
        assert_eq!(file.items.len(), 1);
        assert_eq!(file.items[0].title, "call about the invoice");
        assert_eq!(file.items[0].note, "keep this");
        assert_eq!(file.items[0].priority, Priority::High);
        assert_eq!(file.items[0].repeat, RepeatRule::Weekly);
        assert_eq!(file.items[0].remind_at, Some(1_700_000_100_000));
        assert!(!file.items[0].fired);
        let linked = file.items[0].message.as_ref().unwrap();
        assert_eq!(linked.snippet, "please send the file");
        assert_eq!(linked.chat_name, "Ada");
        assert_eq!(linked.sender, "Ada");
        assert_eq!(linked.kind, "text");
        assert_eq!(
            file.items[0].message.as_ref().unwrap().chat_id.as_deref(),
            Some("15551212@c.us")
        );
    }

    #[test]
    fn a_bare_id_never_replaces_the_compound_link() {
        let bare = format!("false_15551212@c.us_{}", "A".repeat(20));
        let token = message_token(&bare);
        let mut compound = message(&bare);
        compound.chat_id = chat_from_compound(&bare);
        let merged = merge_message(compound, message(&token));
        assert_eq!(merged.msg_id, bare);
        assert_eq!(merged.chat_id.as_deref(), Some("15551212@c.us"));
        let filled = merge_message(message(&token), message(&bare));
        assert_eq!(filled.msg_id, bare);
    }

    #[test]
    fn a_full_list_rejects_a_new_manual_task() {
        let mut file = TodoFile::default();
        for n in 0..MAX_TODOS {
            add_item(
                &mut file,
                TodoDraft {
                    title: Some(format!("task {n}")),
                    note: None,
                    priority: None,
                    due_at: None,
                    remind_at: None,
                    repeat: None,
                    repeat_clock_ms: None,
                    message: None,
                    kind: None,
                    chat_aliases: Vec::new(),
                    restore: None,
                },
                1_700_000_000_000 + n as u64,
            )
            .unwrap();
        }
        let err = add_item(
            &mut file,
            TodoDraft {
                title: Some("one more".into()),
                note: None,
                priority: None,
                due_at: None,
                remind_at: None,
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            1_800_000_000_000,
        );
        assert_eq!(err, Err(EditError::Full));
        assert_eq!(file.items.len(), MAX_TODOS);
    }

    #[test]
    fn snooze_overrides_the_reminder_and_dismiss_advances_a_week() {
        let mut item = TodoItem {
            id: "todo-1-1".into(),
            title: "call".into(),
            note: String::new(),
            message: None,
            priority: Priority::Normal,
            due_at: None,
            remind_at: Some(1_700_000_000_000),
            snooze_until: None,
            repeat: RepeatRule::Weekly,
            repeat_clock_ms: None,
            fired: true,
            notification_pending: false,
            done: false,
            created_at: 1_700_000_000_000,
            completed_at: None,
            kind: ItemKind::Task,
        };
        let later = 1_700_000_000_000 + 10 * DAY_MS;
        item.snooze_until = Some(later);
        item.fired = false;
        assert_eq!(effective_remind_at(&item), Some(later));
        let now = 1_700_000_000_000 + 15 * DAY_MS;
        dismiss_alarm(&mut item, now);
        assert_eq!(item.snooze_until, None);
        assert!(!item.fired);
        assert_eq!(item.remind_at, Some(1_700_000_000_000 + 21 * DAY_MS));
    }

    #[test]
    fn dismissing_a_one_shot_reminder_clears_it() {
        let mut item = TodoItem {
            id: "todo-2-2".into(),
            title: "call".into(),
            note: String::new(),
            message: None,
            priority: Priority::Low,
            due_at: Some(1_700_000_000_000),
            remind_at: Some(1_700_000_000_000),
            snooze_until: Some(1_700_000_060_000),
            repeat: RepeatRule::None,
            repeat_clock_ms: None,
            fired: true,
            notification_pending: false,
            done: false,
            created_at: 1,
            completed_at: None,
            kind: ItemKind::Task,
        };
        dismiss_alarm(&mut item, 1_700_000_100_000);
        assert_eq!(item.remind_at, None);
        assert_eq!(item.snooze_until, None);
        assert!(item.fired);
        assert_eq!(item.due_at, Some(1_700_000_000_000));
        let snapshot = snapshot_of(
            &TodoFile {
                next_seq: 2,
                items: vec![item],
                ..Default::default()
            },
            1_700_000_100_000,
            0,
        );
        assert!(snapshot.alarms.is_empty());
    }

    #[test]
    fn repeat_skips_days_spent_offline_instead_of_catching_up_one_by_one() {
        let start = 1_700_000_000_000;
        let now = start + 15 * DAY_MS;
        assert_eq!(
            advance(start, now, RepeatRule::Daily),
            Some(start + 16 * DAY_MS)
        );
        assert_eq!(
            advance(start, start, RepeatRule::Daily),
            Some(start + DAY_MS)
        );
        assert_eq!(advance(start, now, RepeatRule::None), None);
    }

    #[test]
    fn repeats_keep_local_time_across_daylight_saving_changes() {
        let zone: chrono_tz::Tz = "America/New_York".parse().unwrap();
        let utc = |s: &str| {
            chrono::DateTime::parse_from_rfc3339(s)
                .unwrap()
                .timestamp_millis() as u64
        };
        let spring = utc("2026-03-07T14:00:00Z"); // 09:00 EST
        let clock = local_clock(spring, &zone).unwrap();
        let next = advance_in_timezone(spring, spring, RepeatRule::Daily, clock, &zone).unwrap();
        assert_eq!(next, utc("2026-03-08T13:00:00Z")); // 09:00 EDT
        assert_eq!(
            advance_in_timezone(spring, spring, RepeatRule::Weekly, clock, &zone),
            Some(utc("2026-03-14T13:00:00Z"))
        );
        let autumn = utc("2026-10-31T13:00:00Z"); // 09:00 EDT
        assert_eq!(
            advance_in_timezone(autumn, autumn, RepeatRule::Daily, clock, &zone),
            Some(utc("2026-11-01T14:00:00Z")) // 09:00 EST
        );
        assert_eq!(
            advance_in_timezone(
                spring,
                utc("2026-03-10T14:00:00Z"),
                RepeatRule::Daily,
                clock,
                &zone
            ),
            Some(utc("2026-03-11T13:00:00Z"))
        );
    }

    #[test]
    fn repeat_recovers_original_clock_time_after_a_missing_local_hour() {
        let zone: chrono_tz::Tz = "America/New_York".parse().unwrap();
        let utc = |s: &str| {
            chrono::DateTime::parse_from_rfc3339(s)
                .unwrap()
                .timestamp_millis() as u64
        };
        let before_gap = utc("2026-03-07T07:30:00Z"); // 02:30 EST
        let clock = local_clock(before_gap, &zone).unwrap();
        let during_gap =
            advance_in_timezone(before_gap, before_gap, RepeatRule::Daily, clock, &zone).unwrap();
        assert_eq!(during_gap, utc("2026-03-08T07:30:00Z")); // shifted to 03:30 EDT
        assert_eq!(
            advance_in_timezone(during_gap, during_gap, RepeatRule::Daily, clock, &zone),
            Some(utc("2026-03-09T06:30:00Z")) // returns to 02:30 EDT
        );
        let mut legacy: TodoItem = serde_json::from_value(serde_json::json!({
            "id": "todo-1-1", "remind_at": before_gap, "repeat": "daily", "fired": true
        }))
        .unwrap();
        dismiss_alarm_in_timezone(&mut legacy, before_gap, &zone);
        assert_eq!(legacy.remind_at, Some(during_gap));
        assert_eq!(legacy.repeat_clock_ms, Some(clock));
        dismiss_alarm_in_timezone(&mut legacy, during_gap, &zone);
        assert_eq!(legacy.remind_at, Some(utc("2026-03-09T06:30:00Z")));
        // Deleting and undoing a reminder carries its original clock even if
        // the currently displayed occurrence was shifted into the gap.
        let draft: TodoDraft = serde_json::from_value(serde_json::json!({
            "title": "Call", "remind_at": during_gap, "repeat": "daily", "repeat_clock_ms": clock
        }))
        .unwrap();
        let mut restored = TodoFile::default();
        add_item(&mut restored, draft, before_gap).unwrap();
        dismiss_alarm_in_timezone(&mut restored.items[0], during_gap, &zone);
        assert_eq!(
            restored.items[0].remind_at,
            Some(utc("2026-03-09T06:30:00Z"))
        );
        let before_fold = utc("2026-10-31T05:30:00Z"); // 01:30 EDT
        assert_eq!(
            advance_in_timezone(
                before_fold,
                before_fold,
                RepeatRule::Daily,
                5_400_000,
                &zone
            ),
            Some(utc("2026-11-01T05:30:00Z")) // first 01:30
        );
    }

    #[test]
    fn repeats_handle_non_hour_gaps_and_a_skipped_calendar_day() {
        let utc = |s: &str| {
            chrono::DateTime::parse_from_rfc3339(s)
                .unwrap()
                .timestamp_millis() as u64
        };
        let lord_howe: chrono_tz::Tz = "Australia/Lord_Howe".parse().unwrap();
        let before = utc("2026-10-02T15:45:00Z"); // 02:15 local
        let clock = local_clock(before, &lord_howe).unwrap();
        let shifted =
            advance_in_timezone(before, before, RepeatRule::Daily, clock, &lord_howe).unwrap();
        assert_eq!(shifted, utc("2026-10-03T15:45:00Z")); // 02:45 after a 30-minute gap
        assert_eq!(
            advance_in_timezone(shifted, shifted, RepeatRule::Daily, clock, &lord_howe),
            Some(utc("2026-10-04T15:15:00Z"))
        );

        let apia: chrono_tz::Tz = "Pacific/Apia".parse().unwrap();
        let before = utc("2011-12-29T20:00:00Z"); // Dec 29, 10:00 local
        let clock = local_clock(before, &apia).unwrap();
        assert_eq!(
            advance_in_timezone(before, before, RepeatRule::Daily, clock, &apia),
            Some(utc("2011-12-30T20:00:00Z")) // Dec 31, 10:00 after the skipped day
        );
    }

    #[test]
    fn local_day_start_follows_the_offset() {
        let hour = 3_600_000;
        let now = DAY_MS + hour;
        assert_eq!(day_start(now, 0), DAY_MS);
        assert_eq!(day_start(now, -60), now);
        assert_eq!(day_start(now, 60), DAY_MS - hour);
    }

    #[test]
    fn local_day_counts_use_actual_midnights_during_clock_changes() {
        let zone: chrono_tz::Tz = "America/New_York".parse().unwrap();
        let utc = |s: &str| {
            chrono::DateTime::parse_from_rfc3339(s)
                .unwrap()
                .timestamp_millis() as u64
        };
        for (now, start, end) in [
            (
                "2026-03-08T16:00:00Z",
                "2026-03-08T05:00:00Z",
                "2026-03-09T04:00:00Z",
            ),
            (
                "2026-11-01T17:00:00Z",
                "2026-11-01T04:00:00Z",
                "2026-11-02T05:00:00Z",
            ),
        ] {
            let now = utc(now);
            let (start, end) = (utc(start), utc(end));
            assert_eq!(local_day_bounds(now, &zone), Some((start, end)));
            let mut file = TodoFile::default();
            for (name, due) in [
                ("Yesterday", start - 1),
                ("Late today", end - 1),
                ("Tomorrow", end),
            ] {
                add_item(
                    &mut file,
                    TodoDraft {
                        title: Some(name.into()),
                        note: None,
                        priority: None,
                        due_at: Some(due),
                        remind_at: None,
                        repeat: None,
                        repeat_clock_ms: None,
                        message: None,
                        kind: None,
                        chat_aliases: Vec::new(),
                        restore: None,
                    },
                    now,
                )
                .unwrap();
            }
            let snapshot = snapshot_in_bounds(&file, now, start, end);
            assert_eq!(snapshot.overdue_count, 1);
            assert_eq!(snapshot.today_count, 1);
        }
    }

    #[test]
    fn counts_split_overdue_and_today_and_a_fired_alarm() {
        let start = day_start(1_700_000_360_000, 0);
        let mut file = TodoFile::default();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("late".into()),
                note: None,
                priority: None,
                due_at: Some(start - DAY_MS),
                remind_at: Some(start - 1_000),
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            start - DAY_MS,
        )
        .unwrap();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("today".into()),
                note: None,
                priority: None,
                due_at: Some(start + 1_000),
                remind_at: None,
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            start,
        )
        .unwrap();
        file.items[0].fired = true;
        let snapshot = snapshot_in_bounds(&file, start + 1_000, start, start + DAY_MS);
        assert_eq!(snapshot.overdue_count, 1);
        assert_eq!(snapshot.today_count, 1);
        assert_eq!(snapshot.open_count, 2);
        assert_eq!(snapshot.alarms.len(), 1);
        assert_eq!(snapshot.alarms[0].title, "late");
    }

    #[test]
    fn corrupt_todo_storage_is_preserved_and_edits_are_rejected() {
        let dir = scratch("corrupt");
        let path = dir.join("default.json");
        let bad = b"{not json";
        std::fs::write(&path, bad).unwrap();
        std::fs::write(crate::jsonfile::backup_path(&path), b"also broken").unwrap();
        let mut accounts = crate::accounts::AccountsFile::default();
        let account = crate::accounts::add(&mut accounts, "Second");
        let mut ran = false;
        let result = edit_registered(&accounts, &account.id, &path, 0, |_| {
            ran = true;
            Ok(())
        });
        assert_eq!(result.err().as_deref(), Some("todo_storage_corrupt"));
        assert!(!ran);
        assert_eq!(std::fs::read(&path).unwrap(), bad);
        assert_eq!(
            std::fs::read(dir.join("default.json.corrupt")).unwrap(),
            bad
        );
        assert_eq!(
            std::fs::read(crate::jsonfile::backup_path(&path)).unwrap(),
            b"also broken"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_valid_backup_still_recovers_tasks() {
        let dir = scratch("recover");
        let path = dir.join("default.json");
        let mut saved = TodoFile::default();
        add_item(
            &mut saved,
            draft_message(&format!("false_15551212@c.us_{}", "A".repeat(20))),
            1_700_000_000_000,
        )
        .unwrap();
        write_file(&path, &saved).unwrap();
        write_file(&path, &saved).unwrap();
        std::fs::write(&path, b"broken").unwrap();
        assert_eq!(read_file(&path).unwrap().items[0].id, saved.items[0].id);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn round_trip_keeps_a_message_link() {
        let dir = scratch("round");
        let path = dir.join("acct-3.json");
        let mut file = TodoFile::default();
        let id = format!("true_120363@g.us_{}", "B".repeat(20));
        add_item(&mut file, draft_message(&id), 1_700_000_000_000).unwrap();
        write_file(&path, &file).unwrap();
        let loaded = read_file(&path).unwrap();
        assert_eq!(loaded.items.len(), 1);
        assert_eq!(loaded.items[0].message.as_ref().unwrap().msg_id, id);
        assert_eq!(loaded.items[0].priority, Priority::High);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn control_characters_and_huge_notes_are_cut() {
        let mut file = TodoFile::default();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("hello\u{0000} there".into()),
                note: Some("x".repeat(5_000)),
                priority: None,
                due_at: None,
                remind_at: Some(10),
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            1_700_000_000_000,
        )
        .unwrap_err();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("hello\u{0000} there".into()),
                note: Some(format!("{}\n{}", "x".repeat(5_000), "kept")),
                priority: None,
                due_at: None,
                remind_at: None,
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            1_700_000_000_000,
        )
        .unwrap();
        assert_eq!(file.items[0].title, "hello there");
        assert_eq!(file.items[0].note.chars().count(), 4_000);
        assert!(!file.items[0].note.contains('\u{0000}'));
    }

    #[test]
    fn an_old_file_without_kind_loads_as_tasks() {
        let raw = r#"{"next_seq":1,"items":[{"id":"todo-1-1","title":"call","created_at":1700000000000}]}"#;
        let file: TodoFile = serde_json::from_str(raw).unwrap();
        assert_eq!(file.items[0].kind, ItemKind::Task);
        assert!(file.items[0].message.is_none());
    }

    #[test]
    fn a_watch_and_a_task_on_one_message_stay_separate() {
        let mut file = TodoFile::default();
        let id = format!("false_15551212@c.us_{}", "A".repeat(20));
        add_item(&mut file, draft_message(&id), 1_700_000_000_000).unwrap();
        let mut watch = draft_message(&id);
        watch.kind = Some(ItemKind::Waiting);
        watch.priority = Some(Priority::Low);
        watch.due_at = Some(1_700_000_500_000);
        watch.repeat = Some(RepeatRule::Daily);
        add_item(&mut file, watch, 1_700_000_000_100).unwrap();
        assert_eq!(file.items.len(), 2);
        assert_eq!(file.items[0].kind, ItemKind::Task);
        assert_eq!(file.items[1].kind, ItemKind::Waiting);
        assert_eq!(file.items[1].priority, Priority::Normal);
        assert_eq!(file.items[1].due_at, None);
        assert_eq!(file.items[1].repeat, RepeatRule::None);
        assert_eq!(
            file.items[1].message.as_ref().unwrap().chat_id.as_deref(),
            Some("15551212@c.us")
        );
    }

    #[test]
    fn marking_the_other_kind_switches_the_open_watch() {
        let mut file = TodoFile::default();
        let id = format!("true_15551212@c.us_{}", "B".repeat(20));
        let mut waiting = draft_message(&id);
        waiting.kind = Some(ItemKind::Waiting);
        waiting.remind_at = Some(1_700_000_100_000);
        add_item(&mut file, waiting, 1_700_000_000_000).unwrap();
        file.items[0].title = "keep the question".into();
        let mut owe = draft_message(&id);
        owe.kind = Some(ItemKind::Owe);
        owe.title = Some("ignored".into());
        add_item(&mut file, owe, 1_700_000_000_100).unwrap();
        assert_eq!(file.items.len(), 1);
        assert_eq!(file.items[0].kind, ItemKind::Owe);
        assert_eq!(file.items[0].created_at, 1_700_000_000_100);
        assert_eq!(file.items[0].title, "keep the question");
        assert_eq!(file.items[0].remind_at, Some(1_700_000_100_000));
    }

    #[test]
    fn reopening_a_watch_starts_a_new_observation_window() {
        let mut file = TodoFile::default();
        let mut draft = draft_message(&format!("false_15551212@c.us_{}", "A".repeat(20)));
        draft.kind = Some(ItemKind::Waiting);
        add_item(&mut file, draft, 1_700_000_000_000).unwrap();
        let item = &mut file.items[0];
        set_done(item, true, 1_700_000_010_000);
        set_done(item, false, 1_700_000_020_000);
        assert_eq!(item.created_at, 1_700_000_020_000);
        set_done(item, false, 1_700_000_030_000);
        assert_eq!(item.created_at, 1_700_000_020_000);
    }

    #[test]
    fn a_device_jid_marks_the_chat_without_the_suffix() {
        let mut file = TodoFile::default();
        let token = "A".repeat(20);
        let id = format!("false_15551212:14@lid_{token}_1555999:14@lid");
        let mut draft = draft_message(&id);
        draft.kind = Some(ItemKind::Waiting);
        if let Some(msg) = draft.message.as_mut() {
            msg.chat_id = Some("15551212:14@lid".into());
        }
        add_item(&mut file, draft, 1_700_000_000_000).unwrap();
        let linked = file.items[0].message.as_ref().unwrap();
        assert_eq!(linked.chat_id.as_deref(), Some("15551212@lid"));
        assert_eq!(linked.msg_token, token);
        assert_eq!(file.items[0].kind, ItemKind::Waiting);
    }

    #[test]
    fn a_watch_without_a_chat_is_rejected() {
        let mut file = TodoFile::default();
        let mut draft = draft_message(&"C".repeat(20));
        draft.kind = Some(ItemKind::Waiting);
        assert_eq!(
            add_item(&mut file, draft, 1_700_000_000_000),
            Err(EditError::Invalid)
        );
        assert!(file.items.is_empty());
    }

    #[test]
    fn task_counts_and_clear_done_ignore_the_other_kind() {
        let start = day_start(1_700_000_360_000, 0);
        let mut file = TodoFile::default();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("late".into()),
                note: None,
                priority: None,
                due_at: Some(start - DAY_MS),
                remind_at: None,
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            start - DAY_MS,
        )
        .unwrap();
        let id = format!("false_15551212@c.us_{}", "D".repeat(20));
        let mut watch = draft_message(&id);
        watch.kind = Some(ItemKind::Owe);
        add_item(&mut file, watch, start).unwrap();
        file.items[0].done = true;
        file.items[1].done = true;
        let other = format!("false_15551212@c.us_{}", "E".repeat(20));
        let mut open_watch = draft_message(&other);
        open_watch.kind = Some(ItemKind::Waiting);
        open_watch.remind_at = Some(start - 1_000);
        add_item(&mut file, open_watch, start).unwrap();
        file.items[2].fired = true;
        let snapshot = snapshot_in_bounds(&file, start + 1_000, start, start + DAY_MS);
        assert_eq!(snapshot.open_count, 0);
        assert_eq!(snapshot.overdue_count, 0);
        assert_eq!(snapshot.reply_open_count, 1);
        assert_eq!(snapshot.alarms.len(), 1);
        assert_eq!(snapshot.alarms[0].kind, ItemKind::Waiting);
        assert_eq!(snapshot.alarms[0].chat_id, "15551212@c.us");
        clear_done(&mut file, false);
        assert_eq!(file.items.len(), 2);
        assert!(file.items.iter().all(|item| item.kind.is_watch()));
        clear_done(&mut file, true);
        assert!(file.items.iter().all(|item| !item.done));
        assert_eq!(file.items.len(), 1);
    }

    #[test]
    fn a_watch_reminder_waits_out_the_unlock_grace() {
        let now = 1_700_000_100_000;
        let id = format!("false_15551212@c.us_{}", "F".repeat(20));
        let mut file = TodoFile::default();
        let mut watch = draft_message(&id);
        watch.kind = Some(ItemKind::Waiting);
        watch.remind_at = Some(now - 1_000);
        add_item(&mut file, watch, now - DAY_MS).unwrap();
        add_item(
            &mut file,
            TodoDraft {
                title: Some("call".into()),
                note: None,
                priority: None,
                due_at: None,
                remind_at: Some(now - 1_000),
                repeat: None,
                repeat_clock_ms: None,
                message: None,
                kind: None,
                chat_aliases: Vec::new(),
                restore: None,
            },
            now - DAY_MS,
        )
        .unwrap();
        let held = take_due(&mut file, now, now + UNLOCK_GRACE_MS);
        assert_eq!(held.len(), 1);
        assert_eq!(held[0].kind, ItemKind::Task);
        assert!(!file.items[0].fired);
        assert!(file.items[1].fired);
        acknowledge_alarms(&mut file, &held);
        let due = take_due(&mut file, now, now);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].kind, ItemKind::Waiting);
        assert_eq!(due[0].chat_id, "15551212@c.us");
    }

    #[test]
    fn an_ignored_repeating_reminder_rings_again_once() {
        let zone = chrono::Utc;
        let first = 1_700_000_000_000;
        let mut file = TodoFile::default();
        let mut draft = draft_message("false_15551212@c.us_3EB0AAAAAAAAAAAAAAAAAA");
        draft.remind_at = Some(first);
        draft.repeat = Some(RepeatRule::Daily);
        draft.repeat_clock_ms = local_clock(first, &zone);
        add_item(&mut file, draft, first - DAY_MS).unwrap();
        let item = &mut file.items[0];
        item.fired = true;
        roll_repeat_in_timezone(item, first + DAY_MS - 1, &zone);
        assert!(item.fired);
        roll_repeat_in_timezone(item, first + 3 * DAY_MS + 5, &zone);
        assert_eq!(item.remind_at, Some(first + 3 * DAY_MS));
        assert!(!item.fired);
        item.fired = true;
        item.snooze_until = Some(first + 10 * DAY_MS);
        roll_repeat_in_timezone(item, first + 5 * DAY_MS, &zone);
        assert_eq!(item.snooze_until, Some(first + 10 * DAY_MS));
    }

    #[test]
    fn another_login_is_hidden_but_kept() {
        let now = 1_700_000_100_000;
        let mut file = TodoFile::default();
        bind_identity(&mut file, [1; 32]);
        let mut draft = draft_message("false_15551212@c.us_3EB0AAAAAAAAAAAAAAAAAA");
        draft.remind_at = Some(now - 1_000);
        add_item(&mut file, draft, now - DAY_MS).unwrap();
        bind_identity(&mut file, [2; 32]);
        assert!(snapshot_of(&file, now, 0).items.is_empty());
        assert!(take_due(&mut file, now, 0).is_empty());
        set_done(&mut file.items[0], true, now);
        clear_done(&mut file, false);
        assert_eq!(file.items.len(), 1);
        bind_identity(&mut file, [1; 32]);
        assert_eq!(snapshot_of(&file, now, 0).items.len(), 1);
    }

    #[test]
    fn the_same_token_in_another_chat_is_another_message() {
        let token = "3EB0AAAAAAAAAAAAAAAAAA";
        let mut file = TodoFile::default();
        let first = draft_message(&format!("false_15551212@c.us_{token}"));
        add_item(&mut file, first, 1_700_000_000_000).unwrap();
        let other = draft_message(&format!("false_15553434@c.us_{token}"));
        add_item(&mut file, other, 1_700_000_000_001).unwrap();
        assert_eq!(file.items.len(), 2);
        let mut alias = draft_message(&format!("false_999@lid_{token}"));
        alias.chat_aliases = vec!["15551212@c.us".into()];
        add_item(&mut file, alias, 1_700_000_000_002).unwrap();
        assert_eq!(file.items.len(), 2);
    }

    #[test]
    fn restoring_a_deleted_item_keeps_its_state() {
        let now = 1_700_000_100_000;
        let mut file = TodoFile::default();
        let mut draft = draft_message("false_15551212@c.us_3EB0AAAAAAAAAAAAAAAAAA");
        draft.restore = Some(TodoRestore {
            id: "todo-7-7".into(),
            created_at: now - DAY_MS,
            done: true,
            fired: true,
            completed_at: Some(now),
            snooze_until: Some(now + DAY_MS),
        });
        add_item(&mut file, draft, now + 1).unwrap();
        let item = &file.items[0];
        assert_eq!(item.id, "todo-7-7");
        assert_eq!(item.created_at, now - DAY_MS);
        assert_eq!(item.completed_at, Some(now));
        assert_eq!(item.snooze_until, Some(now + DAY_MS));
        assert!(item.done && item.fired);
    }
}
