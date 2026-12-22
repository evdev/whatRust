//! Local inbox, scheduled dispatch, and account-scoped WhatsApp adapter.
mod model;

use crate::attention_provider::{Failure, Provider};
use crate::todo::{self, ItemKind, TodoDraft, TodoMessageRef};
use chrono::{LocalResult, NaiveDateTime, TimeZone, Timelike, Utc};
use chrono_tz::Tz;
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, Webview};

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;
const DAY: u64 = 24 * HOUR;
const MINUTES_PER_DAY: u32 = 24 * 60;
const SLOT_FORMAT: &str = "%Y-%m-%d/%H:%M";
const LOOKBACK: u64 = 7 * DAY;
const READY_FOR: u64 = 150_000;
const MAX_REQUESTS_PER_SLOT: usize = 80;
const HELD_CHAT_RETRY: u64 = 6 * 60 * 60 * 1000;
// Done, dismissed and moved items are removed this long after they were closed.
const CLOSED_RETENTION: u64 = 90 * DAY;
// This many provider rejections with no success between them point at the
// request format or settings rather than at particular chats.
const MAX_REJECTED_CHATS: u32 = 3;
const NANOS_PER_CENT: u64 = 10_000_000;

#[derive(Default)]
pub struct AttentionState {
    gate: Mutex<Runtime>,
    /// Kept open between calls. Only locked while `gate` is held.
    db: Mutex<Option<(PathBuf, Connection)>>,
}

#[derive(Default)]
struct Runtime {
    online: HashMap<String, u64>,
    epoch: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Schedule {
    start_minute: u32,
    end_minute: u32,
    interval_minutes: u32,
}

impl Schedule {
    fn from_start_hour(start_hour: u32) -> Self {
        let start_minute = start_hour.min(23) * 60;
        Self {
            start_minute,
            end_minute: (start_minute + 18 * 60) % MINUTES_PER_DAY,
            interval_minutes: 60,
        }
    }

    fn valid(self) -> bool {
        self.start_minute < MINUTES_PER_DAY
            && self.end_minute < MINUTES_PER_DAY
            && (5..=MINUTES_PER_DAY).contains(&self.interval_minutes)
    }

    fn elapsed(self, local: &chrono::DateTime<Tz>) -> Option<u32> {
        if !self.valid() {
            return None;
        }
        let elapsed = (local.hour() * 60 + local.minute() + MINUTES_PER_DAY - self.start_minute)
            % MINUTES_PER_DAY;
        let duration = (self.end_minute + MINUTES_PER_DAY - self.start_minute) % MINUTES_PER_DAY;
        // Matching start and end times describe a full day.
        (duration == 0 || elapsed < duration).then_some(elapsed)
    }

    fn slot(self, zone: Tz, at: u64) -> Option<NaiveDateTime> {
        let local = local_time(zone, at)?;
        let offset = self.elapsed(&local)? % self.interval_minutes;
        let wall_minute = local.naive_local().with_second(0)?.with_nanosecond(0)?;
        let start = wall_minute.checked_sub_signed(chrono::Duration::minutes(offset.into()))?;
        // On a spring transition a scheduled minute may not exist. Keep the
        // rest of the day's cadence aligned to the configured start time.
        (!matches!(zone.from_local_datetime(&start), LocalResult::None)).then_some(start)
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
struct Prefs {
    enabled: bool,
    provider: Provider,
    start_hour: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    schedule: Option<Schedule>,
    time_zone: String,
    use_saved_gemini: bool,
    auto_clear_resolved: bool,
    include_outgoing: bool,
    excluded_chats: BTreeSet<String>,
    group_chats: BTreeSet<String>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            enabled: false,
            provider: Provider::Openai,
            start_hour: 7,
            schedule: None,
            time_zone: "UTC".into(),
            use_saved_gemini: false,
            auto_clear_resolved: false,
            include_outgoing: false,
            excluded_chats: BTreeSet::new(),
            group_chats: BTreeSet::new(),
        }
    }
}

impl Prefs {
    fn schedule(&self) -> Schedule {
        self.schedule
            .unwrap_or_else(|| Schedule::from_start_hour(self.start_hour))
    }
}

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
struct Account {
    identity: Option<[u8; 32]>,
    prefs: Prefs,
    since: u64,
    through: u64,
    discovered_through: u64,
    has_gap: bool,
    gap_since: Option<u64>,
    last_checked: u64,
    checked_slot: String,
    partial: bool,
    backfill_from: Option<u64>,
    generation: u64,
    pause: String,
    retry_at: u64,
}

impl Account {
    fn note_gap(&mut self, since: u64) {
        self.gap_since = Some(if self.has_gap {
            self.gap_since.unwrap_or(self.since).min(since)
        } else {
            since
        });
        self.has_gap = true;
    }

    fn note_ingestion_loss(&mut self, since: u64, at: u64) {
        self.note_gap(since.min(at));
        self.partial = true;
    }

    fn record_backfill(&mut self) {
        if self
            .backfill_from
            .is_some_and(|from| from <= self.gap_since.unwrap_or(self.since))
        {
            self.has_gap = false;
            self.gap_since = None;
        }
        self.backfill_from = None;
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct Chat {
    revision: u64,
    checked: u64,
    pending_since: u64,
    edit_revision: u64,
    messages: Vec<Message>,
    items: Vec<Item>,
    muted: BTreeSet<Kind>,
    seen: BTreeMap<String, (u64, String)>,
    edits: BTreeMap<String, (u64, u64)>,
    decisions: Vec<DecisionRecord>,
    /// Set when a request for this chat alone cannot be sent: the provider it
    /// was built for, and when to try again.
    held: Option<(Provider, u64)>,
}

impl Chat {
    fn hold(&mut self, provider: Provider, at: u64) {
        self.held = Some((provider, at.saturating_add(HELD_CHAT_RETRY)));
    }

    /// Still queued after this provider rejected it, whether or not the next
    /// attempt is due yet.
    fn awaits_retry(&self, provider: Provider) -> bool {
        self.pending_since > 0 && self.held.is_some_and(|(held_for, _)| held_for == provider)
    }

    fn is_held(&self, provider: Provider, at: u64) -> bool {
        self.held
            .is_some_and(|(held_for, until)| held_for == provider && at < until)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct DecisionRecord {
    message_id: String,
    passage: String,
    provider: Provider,
    checked_at: u64,
    choice: Option<String>,
    probability: Option<f64>,
    #[serde(default)]
    outcome: Option<CheckOutcome>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum CheckOutcome {
    NoUsableText,
    NoDecision,
    NoFollowup,
    AlreadyResolved,
    LowConfidence,
    ExistingReminder,
    AlreadyTracked,
    QuestionForReview,
    Review,
    Reminder,
    Waiting,
    Delayed,
    Muted,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Message {
    message: TodoMessageRef,
    at_ms: u64,
    from_me: bool,
    quoted_id: Option<String>,
    speaker: Option<String>,
    group_context: Option<GroupContext>,
    kind: String,
    media_caption: Option<String>,
    deleted: bool,
    unavailable: bool,
    due_at: Option<u64>,
    expires_at: Option<u64>,
    edited_at: Option<u64>,
    incoming_revision: u64,
    order_revision: u64,
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
struct GroupContext {
    self_name: String,
    self_identity_known: bool,
    quote_known: bool,
    mentions: Option<Vec<GroupPerson>>,
    mentions_incomplete: bool,
    quoted_author: Option<GroupPerson>,
    quoted_text: String,
    everyone: bool,
    participants: Vec<GroupPerson>,
    roster_incomplete: bool,
}

#[derive(Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
struct GroupPerson {
    id: String,
    name: String,
    aliases: Vec<String>,
    is_self: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Reply,
    Action,
    Waiting,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Open,
    Review,
    Done,
    Dismissed,
    Moved,
}

#[derive(Clone, Serialize, Deserialize)]
struct Item {
    id: String,
    anchor: String,
    message: TodoMessageRef,
    title: String,
    kind: Kind,
    state: Status,
    due_at: Option<u64>,
    snooze_until: Option<u64>,
    eligible_at: u64,
    vote: Option<String>,
    manual: bool,
    #[serde(default)]
    source_from_me: bool,
    review_close: bool,
    #[serde(default)]
    resolution_message: Option<TodoMessageRef>,
    /// When the disappearing message quoted in `resolution_message` expires.
    #[serde(default)]
    resolution_expires_at: Option<u64>,
    /// When the item was first seen closed; starts the retention period.
    #[serde(default)]
    closed_at: Option<u64>,
    #[serde(default)]
    auto_resolved: bool,
    #[serde(default)]
    auto_resolved_message_time: Option<u64>,
    #[serde(default)]
    auto_resolution_evidence_id: Option<String>,
    #[serde(default)]
    acknowledged_time: u64,
    #[serde(default)]
    pending_resolution: Option<PendingResolution>,
    #[serde(default)]
    state_version: u64,
    #[serde(default)]
    source_evidence_known: bool,
    #[serde(default)]
    source_expires_at: Option<u64>,
    #[serde(default)]
    user_due: bool,
    #[serde(default)]
    auto_invalidated: bool,
    moved_id: Option<String>,
    #[serde(default)]
    acknowledged_at: u64,
    #[serde(default)]
    correction: Option<String>,
    transfer: Option<Transfer>,
    undo: Option<Undo>,
}

impl Item {
    fn allowed_direction(&self, include_outgoing: bool) -> bool {
        include_outgoing
            || self.manual
            || !(self.source_from_me || self.message.msg_id.starts_with("true_"))
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct PendingResolution {
    source_anchor: String,
    source_message_id: String,
    source_snippet: String,
    #[serde(default)]
    source_title: String,
    #[serde(default)]
    source_state_version: u64,
    source_kind: Kind,
    source_due: Option<u64>,
    evidence_message_id: String,
    evidence_revision: u64,
    passage_anchor: String,
}

#[derive(Clone, Serialize, Deserialize)]
struct Transfer {
    operation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<[u8; 32]>,
    kind: ItemKind,
    title: String,
    due_at: Option<u64>,
    remind_at: Option<u64>,
    existing_id: Option<String>,
    /// When the move started. A transfer whose receipt never appeared is
    /// dropped after a short grace period, so a crash or a lock between the
    /// two writes cannot leave the item unable to change state.
    #[serde(default)]
    started_at: u64,
}

/// How long a move may wait for its receipt before the transfer is treated as
/// abandoned. The store write itself takes milliseconds; this only has to
/// cover an app that stopped between the two transactions.
const TRANSFER_GRACE: u64 = 60_000;

fn reusable_transfer(transfer: &Option<Transfer>, identity: Option<[u8; 32]>) -> Option<Transfer> {
    transfer
        .as_ref()
        .filter(|t| t.identity == identity)
        .cloned()
}

#[derive(Clone, Serialize, Deserialize)]
struct Undo {
    state: Status,
    #[serde(default)]
    manual: Option<bool>,
    snooze_until: Option<u64>,
    due_at: Option<u64>,
    vote: Option<String>,
    review_close: bool,
    correction: Option<String>,
    acknowledged_at: u64,
    #[serde(default)]
    acknowledged_time: u64,
    #[serde(default)]
    auto_resolved: bool,
    #[serde(default)]
    unmute: bool,
    #[serde(default)]
    user_due: bool,
}

#[derive(Deserialize)]
pub struct Coverage {
    through: u64,
    partial: bool,
    since: Option<u64>,
    #[serde(default)]
    offline: bool,
    #[serde(default)]
    finished: bool,
}

fn now() -> u64 {
    Utc::now().timestamp_millis().max(0) as u64
}

fn fail(_: impl std::fmt::Display) -> String {
    "attention_store".into()
}

fn db(app: &AppHandle, kept: &mut Option<(PathBuf, Connection)>) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(fail)?;
    let path = dir.join("needs-attention.sqlite");
    // Someone may delete the file by hand while the app runs.
    if kept
        .as_ref()
        .is_some_and(|(open, _)| *open == path && path.exists())
    {
        return Ok(());
    }
    *kept = None;
    std::fs::create_dir_all(&dir).map_err(fail)?;
    let c = Connection::open(&path).map_err(fail)?;
    initialize(&c)?;
    *kept = Some((path, c));
    Ok(())
}

fn initialize(c: &Connection) -> Result<(), String> {
    c.execute_batch(
        "PRAGMA secure_delete=ON;
         CREATE TABLE IF NOT EXISTS attention_account (id TEXT PRIMARY KEY, data TEXT NOT NULL);
         CREATE TABLE IF NOT EXISTS attention_chat (
           account TEXT, id TEXT, pending_since INTEGER, data TEXT NOT NULL, PRIMARY KEY(account,id));
         CREATE INDEX IF NOT EXISTS attention_pending ON attention_chat(account,pending_since);
         CREATE TABLE IF NOT EXISTS attention_usage (
           id INTEGER PRIMARY KEY, month TEXT, account TEXT, provider TEXT,
           cost INTEGER, tokens INTEGER, estimated INTEGER);
         CREATE INDEX IF NOT EXISTS attention_usage_month ON attention_usage(month);
         CREATE TABLE IF NOT EXISTS attention_budget (id INTEGER PRIMARY KEY CHECK(id=1), cents INTEGER);",
    )
    .map_err(fail)
}

fn transaction<T>(
    app: &AppHandle,
    edit: impl FnOnce(&Transaction<'_>, &mut Runtime) -> Result<T, String>,
) -> Result<T, String> {
    let state = app.state::<AttentionState>();
    let mut runtime = crate::lock::guard(&state.gate);
    let mut kept = crate::lock::guard(&state.db);
    db(app, &mut kept)?;
    let Some((_, connection)) = kept.as_mut() else {
        return Err("attention_store".into());
    };
    let done = (|| {
        let tx = connection.transaction().map_err(fail)?;
        let value = edit(&tx, &mut runtime)?;
        tx.commit().map_err(fail)?;
        Ok(value)
    })();
    // Start over with a new connection after any failure, as every call once
    // did, so a damaged one cannot keep the inbox unavailable.
    if done.is_err() {
        *kept = None;
    }
    done
}

fn require_registered_account(
    accounts: &crate::accounts::AccountsFile,
    id: &str,
) -> Result<(), String> {
    if accounts.accounts.iter().any(|profile| profile.id == id) {
        Ok(())
    } else {
        Err("account_unavailable".into())
    }
}

// Removal writes the account list before taking this same transaction gate.
// Checking while holding the gate ensures a late operation cannot recreate it.
fn account_transaction<T>(
    app: &AppHandle,
    id: &str,
    edit: impl FnOnce(&Transaction<'_>, &mut Runtime) -> Result<T, String>,
) -> Result<T, String> {
    transaction(app, |tx, runtime| {
        account_edit(&crate::accounts::load_checked(app)?, id, tx, runtime, edit)
    })
}

fn account_edit<T>(
    accounts: &crate::accounts::AccountsFile,
    id: &str,
    tx: &Transaction<'_>,
    runtime: &mut Runtime,
    edit: impl FnOnce(&Transaction<'_>, &mut Runtime) -> Result<T, String>,
) -> Result<T, String> {
    require_registered_account(accounts, id)?;
    edit(tx, runtime)
}

fn account_transaction_for<T>(
    app: &AppHandle,
    id: &str,
    identity: [u8; 32],
    edit: impl FnOnce(&Transaction<'_>, &mut Runtime) -> Result<T, String>,
) -> Result<T, String> {
    account_transaction(app, id, |tx, runtime| {
        require_identity(tx, id, identity)?;
        edit(tx, runtime)
    })
}

fn require_identity(tx: &Connection, id: &str, identity: [u8; 32]) -> Result<(), String> {
    if account(tx, id)?.identity != Some(identity) {
        return Err("identity_changed".into());
    }
    Ok(())
}

fn expected_identity(value: Option<&str>) -> Result<[u8; 32], String> {
    todo::identity_digest(value.ok_or("identity_unavailable")?)
}

fn decode<T: DeserializeOwned>(raw: String) -> Result<T, String> {
    serde_json::from_str(&raw).map_err(fail)
}

fn encode(value: &impl Serialize) -> Result<String, String> {
    serde_json::to_string(value).map_err(fail)
}

fn account(tx: &Connection, id: &str) -> Result<Account, String> {
    let raw = tx
        .query_row(
            "SELECT data FROM attention_account WHERE id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()
        .map_err(fail)?;
    raw.map(decode).transpose().map(Option::unwrap_or_default)
}

fn save_account(tx: &Connection, id: &str, account: &Account) -> Result<(), String> {
    tx.execute(
        "INSERT OR REPLACE INTO attention_account VALUES(?1,?2)",
        params![id, encode(account)?],
    )
    .map_err(fail)?;
    Ok(())
}

fn identity_archive(id: &str, identity: &[u8; 32]) -> String {
    use std::fmt::Write;
    let mut key = format!("{id}~");
    for byte in identity {
        let _ = write!(&mut key, "{byte:02x}");
    }
    key
}

fn bind_account(
    tx: &Connection,
    runtime: &mut Runtime,
    id: &str,
    identity: [u8; 32],
) -> Result<(), String> {
    let mut active = account(tx, id)?;
    if active.identity == Some(identity) {
        return bind_legacy_transfers(tx, id, identity);
    }
    runtime.online.remove(id);
    runtime.epoch = runtime.epoch.wrapping_add(1);
    if let Some(old) = active.identity {
        let old_key = identity_archive(id, &old);
        tx.execute(
            "INSERT INTO attention_account(id,data) VALUES(?1,?2)",
            params![old_key, encode(&active)?],
        )
        .map_err(fail)?;
        tx.execute(
            "UPDATE attention_chat SET account=?1 WHERE account=?2",
            params![old_key, id],
        )
        .map_err(fail)?;
        let new_key = identity_archive(id, &identity);
        let stored: Option<String> = tx
            .query_row(
                "SELECT data FROM attention_account WHERE id=?1",
                [&new_key],
                |row| row.get(0),
            )
            .optional()
            .map_err(fail)?;
        active = stored.map(decode).transpose()?.unwrap_or_default();
        if active.identity.is_some_and(|owner| owner != identity) {
            return Err("identity_changed".into());
        }
        tx.execute("DELETE FROM attention_account WHERE id=?1", [&new_key])
            .map_err(fail)?;
        tx.execute(
            "UPDATE attention_chat SET account=?1 WHERE account=?2",
            params![id, new_key],
        )
        .map_err(fail)?;
    }
    active.identity = Some(identity);
    save_account(tx, id, &active)?;
    bind_legacy_transfers(tx, id, identity)
}

fn bind_legacy_transfers(tx: &Connection, id: &str, identity: [u8; 32]) -> Result<(), String> {
    for (chat_id, mut chat) in chats(tx, id)? {
        let mut changed = false;
        for item in &mut chat.items {
            if let Some(transfer) = &mut item.transfer {
                if transfer.identity.is_none() {
                    transfer.identity = Some(identity);
                    changed = true;
                }
            }
        }
        if changed {
            save_chat(tx, id, &chat_id, &chat)?;
        }
    }
    Ok(())
}

fn chat(tx: &Connection, account: &str, chat: &str) -> Result<Chat, String> {
    let raw = tx
        .query_row(
            "SELECT data FROM attention_chat WHERE account=?1 AND id=?2",
            params![account, chat],
            |r| r.get(0),
        )
        .optional()
        .map_err(fail)?;
    raw.map(decode).transpose().map(Option::unwrap_or_default)
}

fn save_chat(tx: &Connection, account: &str, id: &str, chat: &Chat) -> Result<(), String> {
    tx.execute(
        "INSERT OR REPLACE INTO attention_chat VALUES(?1,?2,?3,?4)",
        params![account, id, chat.pending_since, encode(chat)?],
    )
    .map_err(fail)?;
    Ok(())
}

fn chats(tx: &Connection, account: &str) -> Result<Vec<(String, Chat)>, String> {
    let mut q = tx
        .prepare("SELECT id,data FROM attention_chat WHERE account=?1")
        .map_err(fail)?;
    let rows = q
        .query_map([account], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(fail)?;
    rows.map(|row| {
        let (id, raw) = row.map_err(fail)?;
        Ok((id, decode(raw)?))
    })
    .collect()
}

fn remote(window: &Webview, app: &AppHandle) -> Result<String, String> {
    crate::integration::remote(window)?;
    crate::lock::require_unlocked(app)?;
    crate::accounts::id_from_label(window.label())
        .filter(|id| todo::valid_account_id(id))
        .map(str::to_owned)
        .ok_or_else(|| "forbidden".into())
}

fn local(window: &Webview, app: &AppHandle) -> Result<(), String> {
    if window.label() != "settings" || !crate::integration::trusted_local(window) {
        return Err("forbidden".into());
    }
    crate::lock::require_unlocked(app)
}

fn valid_chat(id: &str) -> bool {
    id.len() <= 150
        && id.split_once('@').is_some_and(|(user, server)| {
            !user.is_empty()
                && user
                    .bytes()
                    .all(|b| b.is_ascii_digit() || b == b'-' || b == b':')
                && matches!(server, "c.us" | "s.whatsapp.net" | "lid" | "g.us")
        })
}

fn allowed(prefs: &Prefs, id: &str) -> bool {
    valid_chat(id)
        && !prefs.excluded_chats.contains(id)
        && (!id.ends_with("@g.us") || prefs.group_chats.contains(id))
}

fn session_ready(runtime: &Runtime, id: &str, at: u64) -> bool {
    runtime
        .online
        .get(id)
        .is_some_and(|last| at.saturating_sub(*last) < READY_FOR)
}

fn local_time(zone: Tz, at: u64) -> Option<chrono::DateTime<Tz>> {
    Some(chrono::DateTime::from_timestamp_millis(at as i64)?.with_timezone(&zone))
}

fn slot(prefs: &Prefs, at: u64) -> Option<NaiveDateTime> {
    prefs.schedule().slot(prefs.time_zone.parse().ok()?, at)
}

fn last_slot(saved: &str) -> Option<NaiveDateTime> {
    if saved.is_empty() {
        return None;
    }
    if saved.len() == "2026-01-01/00".len() {
        // Older builds recorded the hour without a minute.
        return NaiveDateTime::parse_from_str(&format!("{saved}:00"), SLOT_FORMAT).ok();
    }
    NaiveDateTime::parse_from_str(saved, SLOT_FORMAT).ok()
}

fn active_window(prefs: &Prefs, at: u64) -> bool {
    let local = prefs
        .time_zone
        .parse()
        .ok()
        .and_then(|zone| local_time(zone, at));
    local.is_some_and(|local| prefs.schedule().elapsed(&local).is_some())
}

fn month(at: u64) -> String {
    chrono::DateTime::from_timestamp_millis(at as i64)
        .unwrap_or_default()
        .format("%Y-%m")
        .to_string()
}

fn key(app: &AppHandle, prefs: &Prefs) -> Option<String> {
    crate::keys::get_key(app, prefs.provider.key_id())
        .ok()
        .flatten()
        .or_else(|| {
            if prefs.provider == Provider::Gemini && prefs.use_saved_gemini {
                crate::keys::get_key(app, "gemini").ok().flatten()
            } else {
                None
            }
        })
}

fn clean(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
        .take(max)
        .collect()
}

fn tidy(mut msg: TodoMessageRef) -> Option<TodoMessageRef> {
    if !msg.chat_id.as_deref().is_some_and(valid_chat)
        || msg.msg_id.len() > 300
        || todo::message_token(&msg.msg_id).is_empty()
    {
        return None;
    }
    msg.msg_token = todo::message_token(&msg.msg_id);
    msg.snippet = clean(&msg.snippet, 2400);
    msg.chat_name = clean(&msg.chat_name, 120);
    msg.sender = clean(&msg.sender, 120);
    msg.kind = clean(&msg.kind, 24);
    msg.msg_timestamp = None;
    Some(msg)
}

fn item_id() -> Result<String, String> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(fail)?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

pub fn on_lock(app: &AppHandle) {
    let state = app.state::<AttentionState>();
    let mut runtime = crate::lock::guard(&state.gate);
    runtime.online.clear();
    runtime.epoch = runtime.epoch.wrapping_add(1);
}

fn delete_account_data(tx: &Connection, runtime: &mut Runtime, id: &str) -> Result<(), String> {
    runtime.online.remove(id);
    runtime.epoch = runtime.epoch.wrapping_add(1);
    let prefix = format!("{id}~");
    tx.execute(
        "DELETE FROM attention_chat WHERE account=?1 OR substr(account,1,length(?2))=?2",
        params![id, prefix],
    )
    .map_err(fail)?;
    tx.execute(
        "DELETE FROM attention_account WHERE id=?1 OR substr(id,1,length(?2))=?2",
        params![id, prefix],
    )
    .map_err(fail)?;
    // Keep installation spending for the budget, without the account identifier.
    tx.execute(
        "UPDATE attention_usage SET account='' WHERE account=?1",
        [id],
    )
    .map_err(fail)?;
    Ok(())
}

pub fn delete_account(app: &AppHandle, id: &str) -> Result<(), String> {
    let result = transaction(app, |tx, runtime| delete_account_data(tx, runtime, id));
    if result.is_err() {
        let state = app.state::<AttentionState>();
        let mut runtime = crate::lock::guard(&state.gate);
        runtime.online.remove(id);
        runtime.epoch = runtime.epoch.wrapping_add(1);
    }
    result.map_err(|error| format!("Could not remove Needs Attention data: {error}"))
}

/// Removes a resolution excerpt once the disappearing message it quotes has
/// expired, including after that message left the retained context.
fn expire_resolution(item: &mut Item, messages: &[Message], at: u64) -> bool {
    let Some(resolution) = &item.resolution_message else {
        return item.resolution_expires_at.take().is_some();
    };
    let expiry = match messages
        .iter()
        .find(|message| message.message.msg_id == resolution.msg_id)
    {
        Some(message) => message
            .expires_at
            .into_iter()
            .chain(item.resolution_expires_at)
            .min(),
        // Saved before the expiry was recorded: assume the source's timer.
        None => item.resolution_expires_at.or_else(|| {
            let timer = item
                .source_expires_at?
                .checked_sub(item.message.msg_epoch?)?;
            Some(resolution.msg_epoch?.saturating_add(timer))
        }),
    };
    if expiry.is_some_and(|expiry| expiry <= at) {
        item.resolution_message = None;
        item.resolution_expires_at = None;
        item.review_close = false;
        return true;
    }
    let changed = item.resolution_expires_at != expiry;
    item.resolution_expires_at = expiry;
    changed
}

/// Drops items that have stayed done, dismissed or moved for the whole
/// retention period. Explicit "not useful" and delay feedback is kept, as is
/// any item whose source message is still retained and could recreate it.
fn retire_closed(chat: &mut Chat, at: u64) -> bool {
    let mut changed = false;
    for item in &mut chat.items {
        let closed = matches!(item.state, Status::Done | Status::Dismissed | Status::Moved);
        if closed != item.closed_at.is_some() {
            item.closed_at = closed.then_some(at);
            changed = true;
        }
    }
    let before = chat.items.len();
    // Muted-kind rules are labelled with the first item's chat name.
    let mut keep_first = !chat.muted.is_empty();
    let messages = &chat.messages;
    chat.items.retain(|item| {
        std::mem::take(&mut keep_first)
            || item
                .closed_at
                .is_none_or(|closed| at.saturating_sub(closed) < CLOSED_RETENTION)
            || (item.state != Status::Moved && item.transfer.is_some())
            || item.vote.as_deref() == Some("not_useful")
            || item
                .correction
                .as_deref()
                .is_some_and(|correction| correction.starts_with("delay:"))
            || messages
                .iter()
                .any(|message| message.message.msg_id == item.message.msg_id)
    });
    changed || before != chat.items.len()
}

fn prune(chat: &mut Chat, at: u64) -> bool {
    let mut changed = false;
    for item in &mut chat.items {
        if item.source_evidence_known
            && item.source_expires_at.is_some_and(|expiry| expiry <= at)
            && !item.message.snippet.is_empty()
        {
            item.message.snippet.clear();
            item.title.clear();
            item.pending_resolution = None;
            item.review_close = false;
            if !item.manual && item.state == Status::Open {
                item.state = Status::Review;
                item.state_version += 1;
            }
            changed = true;
        }
    }
    for msg in &mut chat.messages {
        if !msg.deleted && msg.expires_at.is_some_and(|expiry| expiry <= at) {
            msg.deleted = true;
            msg.message.snippet.clear();
            msg.media_caption = None;
            chat.revision += 1;
            msg.incoming_revision = chat.revision;
            chat.pending_since = at;
            changed = true;
        }
        if msg.deleted {
            for item in &mut chat.items {
                if item.pending_resolution.as_ref().is_some_and(|pending| {
                    pending.evidence_message_id == msg.message.msg_id
                        || pending.source_message_id == msg.message.msg_id
                }) {
                    item.pending_resolution = None;
                    changed = true;
                }
                if item.message.msg_id == msg.message.msg_id && !item.message.snippet.is_empty() {
                    item.message.snippet.clear();
                    item.title.clear();
                    item.review_close = false;
                    if !item.manual && item.state == Status::Open {
                        item.state = Status::Review;
                        item.state_version += 1;
                    }
                    changed = true;
                }
                if item
                    .resolution_message
                    .as_ref()
                    .is_some_and(|m| m.msg_id == msg.message.msg_id)
                {
                    item.resolution_message = None;
                    item.review_close = false;
                    changed = true;
                }
            }
        }
    }
    let deleted_ids: Vec<_> = chat
        .messages
        .iter()
        .filter(|m| m.deleted)
        .flat_map(|m| [m.message.msg_id.clone(), m.message.msg_token.clone()])
        .collect();
    for msg in &mut chat.messages {
        if msg
            .quoted_id
            .as_ref()
            .is_some_and(|id| deleted_ids.contains(id))
        {
            if let Some(group) = &mut msg.group_context {
                if !group.quoted_text.is_empty() {
                    group.quoted_text.clear();
                    changed = true;
                }
            }
        }
    }
    for item in &mut chat.items {
        changed |= expire_resolution(item, &chat.messages, at);
    }
    // Keep a small overlapping context and compact tombstones for work the
    // user acted on. Pending revisions are never evicted as ordinary context.
    let old = chat.messages.len();
    let mut context = 0;
    let retained_evidence: BTreeSet<_> = chat
        .items
        .iter()
        .filter_map(|item| {
            item.pending_resolution
                .as_ref()
                .map(|pending| pending.evidence_message_id.clone())
        })
        .collect();
    chat.messages.sort_by_key(|m| std::cmp::Reverse(m.at_ms));
    chat.messages.retain(|m| {
        if m.incoming_revision > chat.checked || retained_evidence.contains(&m.message.msg_id) {
            return true;
        }
        context += 1;
        context <= 24 && at.saturating_sub(m.at_ms) <= LOOKBACK
    });
    for item in &mut chat.items {
        if (item.auto_resolved || item.undo.as_ref().is_some_and(|undo| undo.auto_resolved))
            && item.resolution_message.as_ref().is_some_and(|resolution| {
                !chat
                    .messages
                    .iter()
                    .any(|message| message.message.msg_id == resolution.msg_id && !message.deleted)
            })
        {
            item.resolution_message = None;
            changed = true;
        }
    }
    changed |= retire_closed(chat, at);
    let count = chat.decisions.len();
    chat.decisions.retain(|d| {
        at.saturating_sub(d.checked_at) <= LOOKBACK
            && chat
                .messages
                .iter()
                .any(|m| !m.deleted && m.message.msg_id == d.message_id)
    });
    if chat.decisions.len() > 24 {
        chat.decisions.sort_by_key(|d| d.checked_at);
    }
    let excess = chat.decisions.len().saturating_sub(24);
    chat.decisions.drain(..excess);
    changed || old != chat.messages.len() || count != chat.decisions.len()
}

fn usage(tx: &Connection, id: Option<&str>, at: u64) -> Result<Vec<serde_json::Value>, String> {
    let mut q = tx
        .prepare(
            "SELECT account,provider,SUM(cost),SUM(tokens),COUNT(*),SUM(estimated)
         FROM attention_usage WHERE month=?1 AND (?2 IS NULL OR account=?2)
         GROUP BY account,provider",
        )
        .map_err(fail)?;
    let rows = q
        .query_map(params![month(at), id], |r| {
            Ok(serde_json::json!({
                "account": r.get::<_, String>(0)?,
                "provider": r.get::<_, String>(1)?,
                "estimated_usd": r.get::<_, u64>(2)? as f64 / 1e9,
                "tokens": r.get::<_, u64>(3)?,
                "calls": r.get::<_, u64>(4)?,
                "estimated_calls": r.get::<_, u64>(5)?,
            }))
        })
        .map_err(fail)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(fail)
}

fn budget(tx: &Connection) -> Result<u64, String> {
    Ok(tx
        .query_row("SELECT cents FROM attention_budget WHERE id=1", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(fail)?
        .unwrap_or(500))
}

fn reserve(
    tx: &Connection,
    account_id: &str,
    provider: Provider,
    at: u64,
    tokens: u64,
) -> Result<Option<i64>, String> {
    let month = month(at);
    let spent: u64 = tx
        .query_row(
            "SELECT COALESCE(SUM(cost),0) FROM attention_usage WHERE month=?1",
            [&month],
            |r| r.get(0),
        )
        .map_err(fail)?;
    let cost = tokens.saturating_mul(provider.rate_nanos_per_token());
    if cost
        > budget(tx)?
            .saturating_mul(NANOS_PER_CENT)
            .saturating_sub(spent)
    {
        return Ok(None);
    }
    tx.execute(
        "INSERT INTO attention_usage(month,account,provider,cost,tokens,estimated)
        VALUES(?1,?2,?3,?4,?5,1)",
        params![month, account_id, provider.model(), cost, tokens],
    )
    .map_err(fail)?;
    Ok(Some(tx.last_insert_rowid()))
}

fn next_check(account: &Account, at: u64) -> Option<u64> {
    if !account.prefs.enabled {
        return None;
    }
    let zone = account.prefs.time_zone.parse().ok()?;
    let schedule = account.prefs.schedule();
    let checked = last_slot(&account.checked_slot);
    let next_minute = at.div_ceil(MINUTE) * MINUTE;
    (0..=26 * 60)
        .map(|i| next_minute + i * MINUTE)
        .find(|when| {
            schedule
                .slot(zone, *when)
                .is_some_and(|s| checked.is_none_or(|previous| s > previous))
        })
}

fn rule_id(id: &str, kind: Kind) -> String {
    format!(
        "{id}/{}",
        match kind {
            Kind::Reply => "reply",
            Kind::Action => "action",
            Kind::Waiting => "waiting",
        }
    )
}

fn actionable(
    item: &Item,
    chat: &Chat,
    is_group: bool,
    enabled: bool,
    awake: bool,
    at: u64,
) -> bool {
    let muted = !item.manual && chat.muted.contains(&item.kind);
    item.state == Status::Open
        && !muted
        && !item.review_close
        && !item.snooze_until.is_some_and(|until| at < until)
        && (item.manual
            || enabled
                && awake
                && at >= item.eligible_at
                && !(item.kind == Kind::Reply
                    && chat.messages.iter().any(|m| {
                        m.from_me
                            && !m.deleted
                            && m.incoming_revision > chat.checked
                            && m.at_ms >= item.message.msg_epoch.unwrap_or(0)
                            && (!is_group
                                || m.quoted_id.as_ref().is_some_and(|id| {
                                    id == &item.message.msg_id || id == &item.message.msg_token
                                }))
                    })
                    && item.due_at.is_none_or(|due| due > at + HOUR)))
        && (item.kind != Kind::Waiting || item.due_at.is_some_and(|when| at >= when))
}

fn snapshot(
    app: &AppHandle,
    id: &str,
    undo_note: Option<&str>,
    identity: [u8; 32],
) -> Result<serde_json::Value, String> {
    account_transaction_for(app, id, identity, |tx, runtime| {
        let at = now();
        let a = account(tx, id)?;
        let awake = active_window(&a.prefs, at);
        let ready = session_ready(runtime, id, at);
        let mut items = Vec::new();
        let mut rules = Vec::new();
        let mut pending = 0;
        let mut held = false;
        for (id_chat, mut c) in chats(tx, id)? {
            if prune(&mut c, at) {
                save_chat(tx, id, &id_chat, &c)?;
            }
            let included = allowed(&a.prefs, &id_chat);
            pending += usize::from(included && c.pending_since > 0);
            held |= included && c.awaits_retry(a.prefs.provider);
            for &kind in &c.muted {
                let name = c.items.first().map(|i| &i.message.chat_name);
                rules.push(serde_json::json!({"id": rule_id(&id_chat, kind), "chat_name": name, "kind": kind}));
            }
            for item in &c.items {
                if !included && !item.manual {
                    continue;
                }
                if matches!(item.state, Status::Open | Status::Review)
                    && item.transfer.is_none()
                    && !item.allowed_direction(a.prefs.include_outgoing)
                {
                    continue;
                }
                let muted = !item.manual && c.muted.contains(&item.kind);
                let actionable = actionable(
                    item,
                    &c,
                    id_chat.ends_with("@g.us"),
                    a.prefs.enabled,
                    awake,
                    at,
                );
                let similar = c.items.iter().filter(|other| other.kind == item.kind);
                let positives = similar
                    .clone()
                    .filter(|other| other.vote.as_deref() == Some("useful"))
                    .count();
                let negatives = similar
                    .filter(|other| other.vote.as_deref() == Some("not_useful"))
                    .count();
                let resolution_message = item.resolution_message.as_ref().filter(|resolution| {
                    !item.auto_resolved
                        || c.messages.iter().any(|message| {
                            message.message.msg_id == resolution.msg_id
                                && !message.deleted
                                && message.expires_at.is_none_or(|expiry| expiry > at)
                        })
                });
                items.push(serde_json::json!({
                    "id": item.id, "message": item.message, "title": item.title, "kind": item.kind,
                    "state": item.state, "due_at": item.due_at, "snooze_until": item.snooze_until,
                    "eligible_at": item.eligible_at, "vote": item.vote, "manual": item.manual,
                    "review_close": item.review_close, "muted": muted, "actionable": actionable,
                    "moved_id": item.moved_id, "mute_suggested": negatives >= 3 && !muted,
                    "moved_kind": item.transfer.as_ref().map(|t| t.kind),
                    "resolution_message": resolution_message,
                    "auto_resolved": item.auto_resolved,
                    "state_version": item.state_version,
                    "unavailable": item.message.snippet.is_empty(),
                    "rank": positives.saturating_sub(negatives).min(10), "can_undo": item.undo.is_some(),
                }));
            }
        }
        let pause = if !a.prefs.enabled {
            ""
        } else if key(app, &a.prefs).is_none() {
            "credentials"
        } else if !ready {
            "offline"
        } else {
            shown_pause(&a.pause, held)
        };
        Ok(serde_json::json!({
            "enabled": a.prefs.enabled, "awake": awake, "provider": a.prefs.provider,
            "since": a.since, "last_checked": a.last_checked, "pending":pending,
            "coverage": if !ready || a.partial || a.has_gap || a.through == 0 { "partial" } else { "complete" },
            "coverage_through": a.through.min(a.last_checked),
            "oldest_available": at.saturating_sub(LOOKBACK),
            "pause": pause, "catch_up_from": a.discovered_through.max(a.since),
            "backfill_from": a.backfill_from, "next_check": next_check(&a, at),
            "key_configured": key(app, &a.prefs).is_some(), "time_zone": a.prefs.time_zone,
            "excluded_chats": a.prefs.excluded_chats, "group_chats": a.prefs.group_chats,
            "items":items, "rules":rules, "undo_note":undo_note,
        }))
    })
}

/// A provider that rejects everything may leave too few pending chats to reach
/// `MAX_REJECTED_CHATS`, so held chats are reported. This is display only and,
/// unlike a stored pause, does not stop other chats from being checked.
fn shown_pause(stored: &str, held: bool) -> &str {
    if stored.is_empty() && held {
        "held"
    } else {
        stored
    }
}

fn push(app: &AppHandle, id: &str) {
    if !crate::lock::is_unlocked(app) {
        return;
    }
    if let Some(view) = app.get_webview(&crate::accounts::window_label(id)) {
        if crate::integration::remote(&view).is_ok() {
            // Fetch through the account-scoped command rather than injecting
            // message excerpts into a webview that can navigate after this check.
            let _ = view.eval("window.__whatrustAttentionRefresh?.()");
        }
    }
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_bind_identity(
    window: Webview,
    app: AppHandle,
    identity: String,
) -> Result<(), String> {
    let id = remote(&window, &app)?;
    let identity = todo::identity_digest(&identity)?;
    account_transaction(&app, &id, |tx, runtime| {
        bind_account(tx, runtime, &id, identity)
    })
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_suspend(window: Webview, app: AppHandle) -> Result<(), String> {
    let id = remote(&window, &app)?;
    account_transaction(&app, &id, |_, runtime| {
        runtime.online.remove(&id);
        runtime.epoch = runtime.epoch.wrapping_add(1);
        Ok(())
    })
}

// Off the main thread: this reads and may rewrite the whole inbox.
#[tauri::command(async, rename_all = "snake_case")]
pub fn attention_list(
    window: Webview,
    app: AppHandle,
    identity: Option<String>,
) -> Result<serde_json::Value, String> {
    let id = remote(&window, &app)?;
    let identity = expected_identity(identity.as_deref())?;
    recover_moves(&app, &id, identity)?;
    snapshot(&app, &id, None, identity)
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_checks(
    window: Webview,
    app: AppHandle,
    identity: Option<String>,
) -> Result<Vec<serde_json::Value>, String> {
    let id = remote(&window, &app)?;
    let identity = expected_identity(identity.as_deref())?;
    account_transaction_for(&app, &id, identity, |tx, _| {
        let at = now();
        let a = account(tx, &id)?;
        let mut decisions = Vec::new();
        for (id_chat, mut c) in chats(tx, &id)? {
            if prune(&mut c, at) {
                save_chat(tx, &id, &id_chat, &c)?;
            }
            if !allowed(&a.prefs, &id_chat) {
                continue;
            }
            for decision in &c.decisions {
                if let Some(message) = c
                    .messages
                    .iter()
                    .find(|m| m.message.msg_id == decision.message_id && !m.deleted)
                {
                    decisions.push(serde_json::json!({
                        "message": message.message, "passage": decision.passage,
                        "provider": decision.provider, "checked_at": decision.checked_at,
                        "choice": decision.choice, "probability": decision.probability,
                        "outcome": decision.outcome,
                    }));
                }
            }
        }
        decisions.sort_by_key(|d| std::cmp::Reverse(d["checked_at"].as_u64().unwrap_or(0)));
        decisions.truncate(100);
        Ok(decisions)
    })
}

fn invalidate_edited_resolution(item: &mut Item, message_id: &str) {
    let matches_evidence = item.auto_resolution_evidence_id.as_deref() == Some(message_id)
        || item
            .resolution_message
            .as_ref()
            .is_some_and(|message| message.msg_id == message_id);
    let undo_would_restore_closure = item.undo.as_ref().is_some_and(|undo| undo.auto_resolved);
    if !matches_evidence || (!item.auto_resolved && !undo_would_restore_closure) {
        return;
    }
    if item.auto_resolved {
        item.state = Status::Review;
    }
    item.auto_resolved = false;
    item.review_close = false;
    item.resolution_message = None;
    item.undo = None;
    item.state_version += 1;
}

fn apply_source_edit(item: &mut Item, incoming: &Message) {
    if item.manual || item.transfer.is_some() || item.message.msg_id != incoming.message.msg_id {
        return;
    }
    item.pending_resolution = None;
    item.message.snippet = incoming.message.snippet.clone();
    item.source_evidence_known = true;
    item.source_expires_at = incoming.expires_at;
    if item.auto_resolved || item.undo.as_ref().is_some_and(|undo| undo.auto_resolved) {
        item.auto_resolved = false;
        item.undo = None;
        item.resolution_message = None;
        item.review_close = false;
        if item.state == Status::Done {
            item.state = Status::Review;
        }
    }
    if item.state == Status::Open {
        item.state = Status::Review;
        item.review_close = false;
        item.resolution_message = None;
    }
    item.state_version += 1;
}

fn merge_message(c: &mut Chat, mut incoming: Message, at: u64) {
    c.seen
        .retain(|_, (last, _)| at.saturating_sub(*last) <= LOOKBACK);
    c.edits
        .retain(|_, (last, _)| at.saturating_sub(*last) <= LOOKBACK);
    let source_id = &incoming.message.msg_id;
    let version = if incoming.deleted {
        u64::MAX
    } else {
        incoming.edited_at.unwrap_or(0)
    };
    if c.edits
        .get(source_id)
        .is_some_and(|(_, previous)| *previous > version)
    {
        return;
    }
    if version != 0 {
        c.edits.insert(source_id.clone(), (at, version));
    }
    let previous_expiry = c
        .messages
        .iter()
        .find(|message| message.message.msg_id == incoming.message.msg_id)
        .and_then(|message| message.expires_at)
        .or_else(|| {
            c.items
                .iter()
                .find(|item| item.message.msg_id == incoming.message.msg_id)
                .and_then(|item| item.source_expires_at)
        });
    incoming.expires_at = match (incoming.expires_at, previous_expiry) {
        (Some(incoming), Some(previous)) => Some(incoming.min(previous)),
        (incoming, previous) => incoming.or(previous),
    };
    if !incoming.deleted {
        if let Some(expiry) = incoming.expires_at {
            let mut expiry_changed = false;
            for message in &mut c.messages {
                if message.message.msg_id == incoming.message.msg_id
                    && message.expires_at.is_none_or(|old| expiry < old)
                {
                    message.expires_at = Some(expiry);
                    expiry_changed = true;
                }
            }
            for item in &mut c.items {
                if item.message.msg_id == incoming.message.msg_id
                    && item.source_expires_at.is_none_or(|old| expiry < old)
                {
                    item.source_expires_at = Some(expiry);
                    if !incoming.unavailable && !item.message.snippet.is_empty() {
                        item.source_evidence_known = true;
                    }
                    expiry_changed = true;
                }
            }
            if expiry_changed {
                c.revision += 1;
                for message in &mut c.messages {
                    if message.message.msg_id == incoming.message.msg_id {
                        message.incoming_revision = c.revision;
                    }
                }
                if c.pending_since == 0 {
                    c.pending_since = at;
                }
            }
        }
    }
    // A temporary transcript-store read failure must not erase a previously
    // attached video transcript when the same caption is replayed.
    if !incoming.deleted && incoming.kind == "video" && incoming.media_caption.is_none() {
        if let Some(previous) = c.messages.iter().find(|m| {
            m.message.msg_id == incoming.message.msg_id
                && !m.deleted
                && m.media_caption.as_deref() == Some(incoming.message.snippet.as_str())
        }) {
            incoming.message.snippet = previous.message.snippet.clone();
            incoming.media_caption = previous.media_caption.clone();
            incoming.unavailable = previous.unavailable;
        }
    }
    let fingerprint = model::fingerprint(&incoming);
    if c.seen
        .get(&incoming.message.msg_id)
        .is_some_and(|(_, old)| old == &fingerprint)
    {
        return;
    }
    let existing = c
        .messages
        .iter_mut()
        .find(|m| m.message.msg_id == incoming.message.msg_id);
    if existing.is_none() && incoming.edited_at.is_some() && !incoming.deleted {
        for item in &mut c.items {
            invalidate_edited_resolution(item, &incoming.message.msg_id);
            apply_source_edit(item, &incoming);
        }
    }
    c.seen
        .insert(incoming.message.msg_id.clone(), (at, fingerprint));
    if let Some(existing) = existing {
        incoming.order_revision = existing.order_revision.max(1);
        if existing.order_revision == 0 {
            incoming.order_revision = existing.incoming_revision;
        }
        if existing.deleted {
            return;
        }
        if incoming.group_context.is_none() {
            incoming.group_context = existing.group_context.clone();
        }
        if let Some(context) = &mut incoming.group_context {
            if context.mentions.is_none() {
                context.mentions = existing
                    .group_context
                    .as_ref()
                    .and_then(|group| group.mentions.clone());
            }
        }
        if incoming.quoted_id.is_none()
            && incoming
                .group_context
                .as_ref()
                .is_some_and(|g| !g.quote_known)
        {
            incoming.quoted_id = existing.quoted_id.clone();
        }
        let recipient_changed = incoming.edited_at.is_some()
            && incoming
                .group_context
                .as_ref()
                .and_then(|g| g.mentions.as_ref())
                .map(|people| {
                    people
                        .iter()
                        .map(|person| &person.id)
                        .collect::<BTreeSet<_>>()
                })
                != existing
                    .group_context
                    .as_ref()
                    .and_then(|g| g.mentions.as_ref())
                    .map(|people| {
                        people
                            .iter()
                            .map(|person| &person.id)
                            .collect::<BTreeSet<_>>()
                    })
            || (incoming.edited_at.is_some() && incoming.quoted_id != existing.quoted_id)
            || (incoming.edited_at.is_some()
                && incoming
                    .group_context
                    .as_ref()
                    .is_some_and(|g| g.quote_known)
                && incoming
                    .group_context
                    .as_ref()
                    .and_then(|g| g.quoted_author.as_ref())
                    .map(|p| p.id.as_str())
                    != existing
                        .group_context
                        .as_ref()
                        .and_then(|g| g.quoted_author.as_ref())
                        .map(|p| p.id.as_str()));
        if !incoming.deleted
            && existing.message.snippet == incoming.message.snippet
            && existing.unavailable == incoming.unavailable
            && existing.due_at == incoming.due_at
            && !recipient_changed
        {
            return;
        }
        if !incoming.deleted
            && (incoming.edited_at.is_some()
                || (incoming.kind == "video" && incoming.media_caption.is_some()))
            && (incoming.message.snippet != existing.message.snippet || recipient_changed)
        {
            for item in &mut c.items {
                if item
                    .pending_resolution
                    .as_ref()
                    .is_some_and(|pending| pending.evidence_message_id == incoming.message.msg_id)
                {
                    item.pending_resolution = None;
                }
                invalidate_edited_resolution(item, &incoming.message.msg_id);
                apply_source_edit(item, &incoming);
            }
        }
        c.decisions
            .retain(|d| d.message_id != incoming.message.msg_id);
        c.revision += 1;
        incoming.incoming_revision = c.revision;
        *existing = incoming;
    } else {
        c.revision += 1;
        incoming.incoming_revision = c.revision;
        incoming.order_revision = c.revision;
        c.messages.push(incoming);
    }
    if c.pending_since == 0 {
        c.pending_since = at;
    }
}

// New work is bounded, but a revocation must still scrub retained evidence
// even if the original message has already fallen out of the full queue.
fn merge_bounded(c: &mut Chat, incoming: Message, at: u64) -> bool {
    let overflow = c.messages.len() >= 512
        && !c
            .messages
            .iter()
            .any(|old| old.message.msg_id == incoming.message.msg_id);
    if overflow && !incoming.deleted {
        return false;
    }
    let tombstone = (overflow && incoming.deleted).then(|| incoming.message.msg_id.clone());
    merge_message(c, incoming, at);
    if let Some(id) = tombstone {
        // Apply the tombstone before removing it from the full queue. The
        // edit-version map retains it so a stale replay cannot restore text.
        prune(c, at);
        c.messages
            .retain(|message| message.message.msg_id != id || !message.deleted);
    }
    true
}

// On the main thread, so a batch cannot be applied after a later
// `attention_suspend` or a lock and mark the account online again.
#[tauri::command(rename_all = "snake_case")]
pub(crate) fn attention_ingest(
    window: Webview,
    app: AppHandle,
    messages: Vec<Message>,
    coverage: Option<Coverage>,
    loss_since: Option<u64>,
    identity: Option<String>,
) -> Result<(), String> {
    let id = remote(&window, &app)?;
    let identity = expected_identity(identity.as_deref())?;
    if messages.len() > 40 {
        return Err("invalid_batch".into());
    }
    account_transaction_for(&app, &id, identity, |tx, runtime| {
        let at = now();
        let mut a = account(tx, &id)?;
        if !a.prefs.enabled {
            return Ok(());
        }
        if let Some(coverage) = coverage {
            if coverage.offline {
                runtime.online.remove(&id);
            } else {
                runtime.online.insert(id.clone(), at);
            }
            a.partial = coverage.partial || coverage.offline;
            let required = a.backfill_from.unwrap_or(a.discovered_through.max(a.since));
            if !a.partial
                && required >= at.saturating_sub(LOOKBACK)
                && coverage.since.is_some_and(|from| from <= required)
            {
                a.through = a.through.max(coverage.through.min(at));
                a.discovered_through = a.discovered_through.max(a.through);
                a.record_backfill();
            } else if coverage.finished && !coverage.offline {
                a.discovered_through = a.discovered_through.max(coverage.through.min(at));
                a.note_gap(required);
                a.backfill_from = None;
            } else if !a.partial {
                a.partial = true;
            }
            save_account(tx, &id, &a)?;
        }
        if let Some(since) = loss_since {
            // Record after coverage: a scan already in flight cannot prove it
            // recovered an event dropped while that scan was running.
            a.note_ingestion_loss(since, at);
            save_account(tx, &id, &a)?;
        }
        let earliest = a
            .backfill_from
            .unwrap_or(a.since)
            .max(at.saturating_sub(LOOKBACK));
        let mut grouped = BTreeMap::<String, Vec<Message>>::new();
        for mut m in messages {
            let Some(mut source) = tidy(m.message) else {
                continue;
            };
            let Some(chat_id) = source.chat_id.clone() else {
                continue;
            };
            if !allowed(&a.prefs, &chat_id)
                || (!m.deleted && (m.at_ms < earliest || m.at_ms > at + HOUR))
            {
                continue;
            }
            source.msg_epoch = Some(m.at_ms);
            if m.deleted || m.expires_at.is_some_and(|expiry| at >= expiry) {
                source.snippet.clear();
                m.deleted = true;
            }
            m.message = source;
            // Caption state is native-owned; do not trust it from incoming events.
            m.media_caption = None;
            if !m.deleted && (m.kind == "video" || (m.unavailable && m.message.snippet.is_empty()))
            {
                if let Some(identity) = a.identity {
                    attach_transcript(&app, &id, identity, &mut m);
                }
            }
            m.speaker = m.speaker.map(|s| clean(&s, 120));
            if let Some(group) = &mut m.group_context {
                group.self_name = clean(&group.self_name, 48);
                group.quoted_text = clean(&group.quoted_text, 200);
                if group.participants.len() > 12 {
                    group.roster_incomplete = true;
                }
                group.participants.truncate(12);
                if let Some(mentions) = &mut group.mentions {
                    if mentions.len() > 12 {
                        group.mentions_incomplete = true;
                    }
                    mentions.truncate(12);
                }
                for person in group
                    .participants
                    .iter_mut()
                    .chain(group.mentions.iter_mut().flatten())
                    .chain(group.quoted_author.iter_mut())
                {
                    person.id = clean(&person.id, 120);
                    person.name = clean(&person.name, 48);
                    person.aliases.truncate(2);
                    for alias in &mut person.aliases {
                        *alias = clean(alias, 48);
                    }
                }
            }
            m.kind = clean(&m.kind, 24);
            m.quoted_id = m.quoted_id.filter(|q| q.len() <= 300);
            grouped.entry(chat_id).or_default().push(m);
        }
        for (chat_id, messages) in grouped {
            let mut c = chat(tx, &id, &chat_id)?;
            let revision = c.revision;
            for m in messages {
                // Historical overlap within a window supports a pending turn.
                // Old replayed events outside that window never create work.
                let message_time = m.at_ms;
                if !merge_bounded(&mut c, m, at) {
                    a.partial = true;
                    a.note_gap(message_time);
                }
            }
            if prune(&mut c, at) || revision != c.revision {
                save_chat(tx, &id, &chat_id, &c)?;
            }
        }
        if a.partial {
            save_account(tx, &id, &a)?;
        }
        Ok(())
    })
}

fn apply_transcript(msg: &mut Message, text: &str) {
    let transcript = clean(text, 2400);
    if msg.kind == "video" {
        let caption = msg
            .media_caption
            .get_or_insert_with(|| msg.message.snippet.clone());
        msg.message.snippet = if caption.trim().is_empty() {
            transcript
        } else {
            clean(&format!("{caption} — {transcript}"), 2400)
        };
    } else {
        msg.message.snippet = transcript;
    }
    msg.unavailable = false;
}

fn attach_transcript(app: &AppHandle, account_id: &str, identity: [u8; 32], msg: &mut Message) {
    let Ok(dir) = app.path().app_data_dir() else {
        return;
    };
    let dir = dir.join("transcripts");
    let Ok(storage) = crate::transcript_store::storage_for_identity(&dir, account_id, identity)
    else {
        return;
    };
    if let Ok(Some(note)) = crate::transcript_store::read(&dir, &storage, &msg.message.msg_id) {
        if note.state == "ready"
            && !note.text.is_empty()
            && (note.chat.is_empty() || Some(note.chat.as_str()) == msg.message.chat_id.as_deref())
        {
            apply_transcript(msg, &note.text);
        }
    }
}

pub fn transcript_ready(
    app: &AppHandle,
    account_id: &str,
    identity: [u8; 32],
    source_id: &str,
    chat_id: &str,
) {
    let changed = account_transaction_for(app, account_id, identity, |tx, _| {
        let a = account(tx, account_id)?;
        if !a.prefs.enabled || !allowed(&a.prefs, chat_id) {
            return Ok(false);
        }
        let mut c = chat(tx, account_id, chat_id)?;
        let Some(mut m) = c
            .messages
            .iter()
            .find(|m| {
                m.message.msg_id == source_id
                    && (m.unavailable || m.kind == "video")
                    && !m.deleted
                    && m.expires_at.is_none_or(|expiry| expiry > now())
            })
            .cloned()
        else {
            return Ok(false);
        };
        attach_transcript(app, account_id, identity, &mut m);
        if m.unavailable || (m.kind == "video" && m.media_caption.is_none()) {
            return Ok(false);
        }
        let before = c.revision;
        merge_message(&mut c, m, now());
        if c.revision == before {
            return Ok(false);
        }
        save_chat(tx, account_id, chat_id, &c)?;
        Ok(true)
    });
    if changed == Ok(true) {
        push(app, account_id);
    }
}

fn remember(item: &mut Item) {
    item.undo = Some(Undo {
        state: item.state,
        manual: Some(item.manual),
        snooze_until: item.snooze_until,
        due_at: item.due_at,
        vote: item.vote.clone(),
        review_close: item.review_close,
        correction: item.correction.clone(),
        acknowledged_at: item.acknowledged_at,
        acknowledged_time: item.acknowledged_time,
        auto_resolved: item.auto_resolved,
        unmute: false,
        user_due: item.user_due,
    });
}

fn restore(item: &mut Item) {
    if let Some(undo) = item.undo.take() {
        item.state = undo.state;
        if let Some(manual) = undo.manual {
            item.manual = manual;
        }
        item.vote = undo.vote;
        item.snooze_until = undo.snooze_until;
        item.due_at = undo.due_at;
        item.review_close = undo.review_close;
        item.correction = undo.correction;
        item.acknowledged_at = undo.acknowledged_at;
        item.acknowledged_time = undo.acknowledged_time;
        item.auto_resolved = undo.auto_resolved;
        item.user_due = undo.user_due;
    }
}

fn find_item(tx: &Connection, account: &str, id: &str) -> Result<(String, Chat, usize), String> {
    for (chat_id, c) in chats(tx, account)? {
        if let Some(index) = c.items.iter().position(|i| i.id == id) {
            return Ok((chat_id, c, index));
        }
    }
    Err("item_unavailable".into())
}

fn reset_feedback(c: &mut Chat) {
    c.muted.clear();
    for item in &mut c.items {
        if item.state == Status::Dismissed && item.vote.as_deref() == Some("not_useful") {
            item.state = Status::Open;
        }
        item.vote = None;
        item.correction = None;
        if let Some(undo) = &mut item.undo {
            undo.vote = None;
            undo.correction = None;
        }
    }
}

fn new_item(
    m: TodoMessageRef,
    anchor: String,
    kind: Kind,
    title: String,
    at: u64,
) -> Result<Item, String> {
    Ok(Item {
        id: item_id()?,
        anchor,
        message: m,
        title,
        kind,
        state: Status::Open,
        due_at: None,
        snooze_until: None,
        eligible_at: at,
        vote: None,
        manual: false,
        source_from_me: false,
        review_close: false,
        resolution_message: None,
        resolution_expires_at: None,
        closed_at: None,
        auto_resolved: false,
        auto_resolved_message_time: None,
        auto_resolution_evidence_id: None,
        acknowledged_time: 0,
        pending_resolution: None,
        state_version: 0,
        source_evidence_known: false,
        source_expires_at: None,
        user_due: false,
        auto_invalidated: false,
        moved_id: None,
        acknowledged_at: 0,
        correction: None,
        transfer: None,
        undo: None,
    })
}

#[tauri::command(rename_all = "snake_case")]
#[allow(clippy::too_many_arguments)] // Tauri's command arguments are the existing IPC contract.
pub fn attention_action(
    window: Webview,
    app: AppHandle,
    id: String,
    action: String,
    until: Option<u64>,
    message: Option<TodoMessageRef>,
    chat_id: Option<String>,
    expected_version: Option<u64>,
    identity: Option<String>,
) -> Result<serde_json::Value, String> {
    let account_id = remote(&window, &app)?;
    let identity = expected_identity(identity.as_deref())?;
    // Clear a transfer left behind by a move that stopped before it wrote its
    // to-do. Without this, an item stuck behind `move_pending` could never be
    // done, dismissed, or snoozed, because only the list and the move dialog
    // ran recovery.
    recover_moves(&app, &account_id, identity)?;
    let note = account_transaction_for(&app, &account_id, identity, |tx, _| {
        let at = now();
        match action.as_str() {
            "reset" => {
                for (key, mut c) in chats(tx, &account_id)? {
                    reset_feedback(&mut c);
                    c.edit_revision += 1;
                    save_chat(tx, &account_id, &key, &c)?;
                }
                return Ok(None);
            }
            "exclude_chat" | "include_chat" | "enable_group" | "disable_group" => {
                let key = chat_id
                    .as_deref()
                    .filter(|key| valid_chat(key))
                    .ok_or("invalid_chat")?;
                let mut a = account(tx, &account_id)?;
                match action.as_str() {
                    "exclude_chat" => {
                        a.prefs.excluded_chats.insert(key.into());
                    }
                    "include_chat" => {
                        a.prefs.excluded_chats.remove(key);
                    }
                    "enable_group" if key.ends_with("@g.us") => {
                        a.prefs.group_chats.insert(key.into());
                    }
                    "disable_group" => {
                        a.prefs.group_chats.remove(key);
                    }
                    _ => return Err("invalid_chat".into()),
                }
                if !allowed(&a.prefs, key) {
                    let mut c = chat(tx, &account_id, key)?;
                    c.messages.clear();
                    c.decisions.clear();
                    c.checked = c.revision;
                    c.pending_since = 0;
                    for item in &mut c.items {
                        item.pending_resolution = None;
                        if !item.manual {
                            item.message.snippet.clear();
                            item.title.clear();
                            item.resolution_message = None;
                            item.review_close = false;
                        }
                    }
                    save_chat(tx, &account_id, key, &c)?;
                }
                a.generation += 1;
                save_account(tx, &account_id, &a)?;
                return Ok(None);
            }
            "unmute" => {
                let (key, kind) = id.rsplit_once('/').ok_or("invalid_rule")?;
                let kind = decode::<Kind>(format!("\"{kind}\""))?;
                let mut c = chat(tx, &account_id, key)?;
                c.muted.remove(&kind);
                c.edit_revision += 1;
                save_chat(tx, &account_id, key, &c)?;
                return Ok(None);
            }
            "manual" => {
                let source = message.and_then(tidy).ok_or("invalid_message")?;
                let key = source.chat_id.clone().ok_or("invalid_chat")?;
                let mut c = chat(tx, &account_id, &key)?;
                if let Some(item) = c.items.iter_mut().find(|i| {
                    i.message.msg_id == source.msg_id
                        && !matches!(i.state, Status::Moved | Status::Done)
                }) {
                    remember(item);
                    item.pending_resolution = None;
                    item.state = Status::Open;
                    item.manual = true;
                    item.state_version += 1;
                    item.snooze_until = None;
                    item.vote = Some("useful".into());
                    item.correction = Some("missed".into());
                } else {
                    let mut linked = todo::attention_linked_messages(&app, &account_id, identity)?;
                    linked.extend(crate::scheduled_messages::linked_messages(
                        &app,
                        &account_id,
                        identity,
                    )?);
                    if linked
                        .iter()
                        .any(|linked| todo::same_linked_message(linked, &source))
                    {
                        return Err("message_already_handled".into());
                    }
                    let title = clean(&source.snippet, 180);
                    let mut item = new_item(source, String::new(), Kind::Action, title, at)?;
                    item.manual = true;
                    item.vote = Some("useful".into());
                    item.correction = Some("missed".into());
                    c.items.push(item);
                }
                c.edit_revision += 1;
                save_chat(tx, &account_id, &key, &c)?;
                return Ok(None);
            }
            _ => {}
        }
        let (key, mut c, index) = find_item(tx, &account_id, &id)?;
        let item = &mut c.items[index];
        if expected_version.is_some_and(|version| version != item.state_version) {
            return Err("item_changed".into());
        }
        let mut note = None;
        if item.state == Status::Moved && action != "undo" {
            return Err("item_moved".into());
        }
        if item.transfer.is_some() && item.state != Status::Moved {
            return Err("move_pending".into());
        }
        if (action == "useful" && item.vote.as_deref() == Some("useful"))
            || (action == "not_useful"
                && item.state == Status::Dismissed
                && item.vote.as_deref() == Some("not_useful"))
            || (action == "mute" && c.muted.contains(&item.kind))
        {
            return Ok(None);
        }
        if action != "undo" {
            remember(item);
        }
        item.pending_resolution = None;
        item.auto_invalidated = false;
        item.closed_at = None;
        match action.as_str() {
            "done" | "already_handled" => {
                item.state = Status::Done;
                item.review_close = false;
                if action == "already_handled" {
                    item.correction = Some("already_handled".into());
                }
            }
            "keep_open" | "reopen" => {
                item.state = Status::Open;
                item.acknowledged_at = c.revision;
                item.acknowledged_time = at;
                item.auto_resolved = false;
                item.review_close = false;
            }
            "dismiss" | "not_useful" => {
                item.state = Status::Dismissed;
                if action == "not_useful" {
                    item.vote = Some("not_useful".into());
                }
            }
            "useful" => {
                item.vote = Some("useful".into());
            }
            "snooze" | "too_soon" | "follow_at" => {
                let until = until
                    .filter(|time| *time > at && *time <= at + 366 * DAY)
                    .ok_or("invalid_time")?;
                if action == "follow_at" {
                    item.due_at = Some(until);
                    item.user_due = true;
                } else {
                    item.snooze_until = Some(until);
                }
                if action == "too_soon" {
                    item.correction = Some(format!("delay:{}", until - at));
                }
            }
            "mute" => {
                let inserted = c.muted.insert(item.kind);
                if let Some(undo) = &mut item.undo {
                    undo.unmute = inserted;
                }
            }
            "undo" => {
                if item.undo.as_ref().is_some_and(|undo| undo.unmute) {
                    c.muted.remove(&item.kind);
                }
                if item.state == Status::Moved {
                    if let Some(transfer) = item.transfer.as_ref() {
                        if transfer.identity != Some(identity) {
                            return Err("identity_changed".into());
                        }
                        let result = todo::attention_transfer_undo(
                            &app,
                            &account_id,
                            &transfer.operation,
                            identity,
                        )?;
                        if matches!(result, todo::AttentionUndo::Kept) {
                            note = Some("destination_kept");
                        }
                    }
                    item.moved_id = None;
                    item.transfer = None;
                }
                restore(item);
            }
            _ => return Err("invalid_action".into()),
        }
        item.state_version += 1;
        c.edit_revision += 1;
        save_chat(tx, &account_id, &key, &c)?;
        Ok(note)
    })?;
    snapshot(&app, &account_id, note, identity)
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_matches(
    window: Webview,
    app: AppHandle,
    id: String,
    kind: ItemKind,
    identity: Option<String>,
) -> Result<Vec<todo::AttentionDestination>, String> {
    let account_id = remote(&window, &app)?;
    let identity = expected_identity(identity.as_deref())?;
    let source = account_transaction_for(&app, &account_id, identity, |tx, _| {
        let (_, c, index) = find_item(tx, &account_id, &id)?;
        Ok(c.items[index].message.clone())
    })?;
    todo::attention_destinations(&app, &account_id, &source, kind, Some(identity))
}

fn finish_move(item: &mut Item, destination: String) {
    remember(item);
    item.moved_id = Some(destination);
    item.state = Status::Moved;
    item.closed_at = None;
    item.vote = Some("useful".into());
    item.state_version += 1;
}

fn recover_move(
    item: &mut Item,
    receipts: &BTreeMap<String, todo::AttentionReceipt>,
    identity: [u8; 32],
) -> bool {
    let Some(transfer) = &item.transfer else {
        return false;
    };
    if transfer.identity != Some(identity) {
        return false;
    }
    let receipt = receipts.get(&transfer.operation);
    if receipt.is_some_and(|receipt| !receipt.belongs_to(identity)) {
        // The operation belongs to another login. Leave the transfer alone;
        // this login cannot decide what happened to it.
        return false;
    }
    if item.state != Status::Moved {
        if let Some(receipt) = receipt.filter(|receipt| !receipt.undone) {
            finish_move(item, receipt.destination_id.clone());
            return true;
        }
        if receipt.is_none() && now().saturating_sub(transfer.started_at) >= TRANSFER_GRACE {
            // The pending transfer never produced a to-do and the grace period
            // is over, so the move stopped before creating it. Drop the
            // transfer so the inbox actions work again and the next move uses
            // the current form instead of the old one.
            item.transfer = None;
            item.state_version += 1;
            return true;
        }
    } else if receipt.is_some_and(|receipt| receipt.undone) {
        item.transfer = None;
        item.moved_id = None;
        restore(item);
        item.state_version += 1;
        return true;
    }
    false
}

fn recover_moves(app: &AppHandle, id: &str, identity: [u8; 32]) -> Result<(), String> {
    account_transaction_for(app, id, identity, |tx, _| {
        let chats = chats(tx, id)?;
        if !chats
            .iter()
            .any(|(_, c)| c.items.iter().any(|i| i.transfer.is_some()))
        {
            return Ok(());
        }
        let receipts = match todo::attention_transfer_receipts(app, id, identity) {
            Ok(receipts) => receipts,
            // The To-Do page can bind its login slightly after this inbox.
            // Leave transfers pending until both stores agree on the login.
            Err(error) if error == "identity_changed" => return Ok(()),
            Err(error) => return Err(error),
        };
        for (key, mut c) in chats {
            let mut changed = false;
            for item in &mut c.items {
                changed |= recover_move(item, &receipts, identity);
            }
            if changed {
                c.edit_revision += 1;
                save_chat(tx, id, &key, &c)?;
            }
        }
        Ok(())
    })
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_move(
    window: Webview,
    app: AppHandle,
    id: String,
    draft: TodoDraft,
    existing_id: Option<String>,
    expected_version: Option<u64>,
    identity: Option<String>,
) -> Result<serde_json::Value, String> {
    let account_id = remote(&window, &app)?;
    let identity = expected_identity(identity.as_deref())?;
    recover_moves(&app, &account_id, identity)?;
    let transfer = account_transaction_for(&app, &account_id, identity, |tx, _| {
        let (key, mut c, index) = find_item(tx, &account_id, &id)?;
        let item = &mut c.items[index];
        if expected_version.is_some_and(|version| version != item.state_version) {
            return Err("item_changed".into());
        }
        if item.state == Status::Moved {
            return Ok(None);
        }
        if !matches!(item.state, Status::Open | Status::Review) {
            return Err("item_unavailable".into());
        }
        // Reuse the earlier operation only while it still matches this form.
        // A retry after a failed attempt must use the title, reminder, and
        // destination the user just chose.
        let t = if let Some(t) = reusable_transfer(&item.transfer, Some(identity)).filter(|t| {
            t.kind == draft.kind.unwrap_or_default()
                && t.title == draft.title.clone().unwrap_or_else(|| item.title.clone())
                && t.due_at == draft.due_at
                && t.remind_at == draft.remind_at
                && t.existing_id == existing_id
        }) {
            t
        } else {
            Transfer {
                operation: item_id()?,
                identity: Some(identity),
                kind: draft.kind.unwrap_or_default(),
                title: draft.title.unwrap_or_else(|| item.title.clone()),
                due_at: draft.due_at,
                remind_at: draft.remind_at,
                existing_id,
                started_at: now(),
            }
        };
        // A reused operation keeps its original start time, so a stale transfer
        // is still dropped instead of being revived by this request.
        item.transfer = Some(t.clone());
        item.state_version += 1;
        item.pending_resolution = None;
        let source = item.message.clone();
        c.edit_revision += 1;
        save_chat(tx, &account_id, &key, &c)?;
        Ok(Some((t, source)))
    })?;
    if let Some((t, source)) = transfer {
        account_transaction_for(&app, &account_id, identity, |tx, _| {
            crate::lock::require_unlocked(&app)?;
            let (key, mut c, index) = find_item(tx, &account_id, &id)?;
            let item = &mut c.items[index];
            if item.state == Status::Moved {
                return Ok(Ok(()));
            }
            if item.transfer.as_ref().map(|old| &old.operation) != Some(&t.operation) {
                return Err("item_unavailable".into());
            }
            let result = todo::attention_transfer(
                &app,
                &account_id,
                &t.operation,
                source,
                t.kind,
                t.title,
                t.due_at,
                t.remind_at,
                t.existing_id.as_deref(),
                Some(identity),
            );
            if let Ok(destination) = &result {
                finish_move(item, destination.clone());
                c.edit_revision += 1;
            } else if todo::attention_transfer_receipt(&app, &account_id, &t.operation, identity)?
                .is_none()
            {
                item.transfer = None;
                item.state_version += 1;
                c.edit_revision += 1;
            }
            save_chat(tx, &account_id, &key, &c)?;
            Ok(result.map(|_| ()))
        })??;
    }
    snapshot(&app, &account_id, None, identity)
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_settings(window: Webview, app: AppHandle) -> Result<serde_json::Value, String> {
    local(&window, &app)?;
    transaction(&app, |tx, _| {
        let mut entries = Vec::new();
        for profile in crate::accounts::load_checked(&app)?.accounts {
            let a = account(tx, &profile.id)?;
            entries.push(serde_json::json!({
                "id": profile.id, "name": profile.name, "prefs": a.prefs, "since":a.since,
                "key_configured": key(&app, &a.prefs).is_some(), "backfill_from":a.backfill_from,
                "schedule": a.prefs.schedule(),
            }));
        }
        let providers = [Provider::Openai, Provider::Gemini, Provider::Jev]
            .map(|p| {
                (
                    serde_json::to_value(p)
                        .ok()
                        .and_then(|v| v.as_str().map(str::to_owned))
                        .unwrap_or_default(),
                    crate::keys::preview_for(&app, p.key_id()),
                )
            })
            .into_iter()
            .collect::<BTreeMap<_, _>>();
        Ok(serde_json::json!({
            "accounts": entries, "providers": providers, "budget_cents": budget(tx)?,
            "usage": usage(tx, None, now())?, "saved_gemini": crate::keys::preview_for(&app, "gemini"),
        }))
    })
}

#[derive(Deserialize)]
pub struct Options {
    enabled: bool,
    provider: Provider,
    schedule: Schedule,
    time_zone: String,
    use_saved_gemini: bool,
    #[serde(default)]
    auto_clear_resolved: Option<bool>,
    #[serde(default)]
    include_outgoing: Option<bool>,
    #[serde(default)]
    consent: bool,
    #[serde(default)]
    backfill_days: u64,
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_configure(
    window: Webview,
    app: AppHandle,
    account_id: String,
    options: Options,
    budget_cents: u64,
) -> Result<(), String> {
    local(&window, &app)?;
    if !crate::accounts::load_checked(&app)?
        .accounts
        .iter()
        .any(|p| p.id == account_id)
        || !options.schedule.valid()
        || options.time_zone.parse::<chrono_tz::Tz>().is_err()
        || budget_cents > 100_000
        || options.backfill_days > 7
    {
        return Err("invalid_settings".into());
    }
    account_transaction(&app, &account_id, |tx, runtime| {
        let mut a = account(tx, &account_id)?;
        let new_consent = !a.prefs.enabled
            || a.prefs.provider != options.provider
            || a.prefs.use_saved_gemini != options.use_saved_gemini;
        if options.enabled && new_consent && !options.consent {
            return Err("provider_consent_required".into());
        }
        if options.enabled && !a.prefs.enabled {
            a.since = now();
            a.through = 0;
            a.discovered_through = 0;
            a.has_gap = false;
            a.gap_since = None;
            a.last_checked = 0;
            a.partial = true;
            a.checked_slot.clear();
        }
        if !options.enabled {
            runtime.online.remove(&account_id);
            a.backfill_from = None;
            for (key, mut c) in chats(tx, &account_id)? {
                for item in &mut c.items {
                    item.pending_resolution = None;
                }
                c.messages.clear();
                c.decisions.clear();
                c.pending_since = 0;
                c.checked = c.revision;
                save_chat(tx, &account_id, &key, &c)?;
            }
        } else if options.backfill_days != 0 {
            a.backfill_from = Some(now().saturating_sub(options.backfill_days * DAY));
            a.partial = true;
        }
        if options.enabled && options.auto_clear_resolved == Some(false) {
            for (key, mut c) in chats(tx, &account_id)? {
                for item in &mut c.items {
                    item.pending_resolution = None;
                }
                save_chat(tx, &account_id, &key, &c)?;
            }
        }
        if a.prefs.schedule() != options.schedule || a.prefs.time_zone != options.time_zone {
            a.checked_slot.clear();
        }
        a.prefs.enabled = options.enabled;
        a.prefs.provider = options.provider;
        a.prefs.start_hour = options.schedule.start_minute / 60;
        a.prefs.schedule = Some(options.schedule);
        a.prefs.time_zone = options.time_zone;
        a.prefs.use_saved_gemini = options.use_saved_gemini;
        if let Some(auto_clear) = options.auto_clear_resolved {
            a.prefs.auto_clear_resolved = auto_clear;
        }
        if let Some(include_outgoing) = options.include_outgoing {
            a.prefs.include_outgoing = include_outgoing;
        }
        a.generation += 1;
        a.pause.clear();
        a.retry_at = 0;
        save_account(tx, &account_id, &a)?;
        tx.execute(
            "INSERT OR REPLACE INTO attention_budget VALUES(1,?1)",
            [budget_cents],
        )
        .map_err(fail)?;
        Ok(())
    })?;
    push(&app, &account_id);
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub fn attention_set_key(
    window: Webview,
    app: AppHandle,
    provider: Provider,
    key: String,
    remove: Option<bool>,
) -> Result<(), String> {
    local(&window, &app)?;
    let key = if remove.unwrap_or(false) {
        ""
    } else {
        let key = key.trim();
        if key.is_empty() {
            return Err("bad_key".into());
        }
        key
    };
    let ids = transaction(&app, |tx, _| {
        crate::accounts::load_checked(&app)?;
        crate::keys::set_key(&app, provider.key_id(), key).map_err(str::to_owned)?;
        refresh_key_users(tx, &app, provider, false)
    })?;
    for id in ids {
        push(&app, &id);
    }
    Ok(())
}

pub fn transcription_gemini_key_changed(app: &AppHandle) {
    if let Ok(ids) = transaction(app, |tx, _| {
        refresh_key_users(tx, app, Provider::Gemini, true)
    }) {
        for id in ids {
            push(app, &id);
        }
    }
}

fn refresh_key_users(
    tx: &Connection,
    app: &AppHandle,
    provider: Provider,
    use_shared: bool,
) -> Result<Vec<String>, String> {
    if use_shared && crate::keys::has_key(app, provider.key_id()) {
        return Ok(Vec::new());
    }
    let mut ids = Vec::new();
    for profile in crate::accounts::load_checked(app)?.accounts {
        let mut a = account(tx, &profile.id)?;
        if a.prefs.provider == provider
            && a.prefs.enabled
            && (!use_shared || a.prefs.use_saved_gemini)
        {
            a.generation += 1;
            a.pause.clear();
            a.retry_at = 0;
            save_account(tx, &profile.id, &a)?;
            ids.push(profile.id);
        }
    }
    Ok(ids)
}

struct Run {
    id: String,
    slot: NaiveDateTime,
    generation: u64,
    epoch: u64,
    deferred: BTreeSet<String>,
    rejected: u32,
}

fn begin_runs(app: &AppHandle) -> Result<Vec<Run>, String> {
    transaction(app, |tx, runtime| {
        let at = now();
        let mut runs = Vec::new();
        for profile in crate::accounts::load_checked(app)?.accounts {
            let id = profile.id;
            let mut a = account(tx, &id)?;
            let Some(slot) = slot(&a.prefs, at) else {
                continue;
            };
            if !a.prefs.enabled
                // A clock change can repeat several sub-hour slots in turn.
                || last_slot(&a.checked_slot).is_some_and(|previous| slot <= previous)
                || !session_ready(runtime, &id, at)
                || a.retry_at > at
                || matches!(a.pause.as_str(), "credit" | "credentials" | "request")
            {
                continue;
            }
            if key(app, &a.prefs).is_none() {
                continue;
            }
            a.checked_slot = slot.format(SLOT_FORMAT).to_string();
            save_account(tx, &id, &a)?;
            runs.push(Run {
                id,
                slot,
                generation: a.generation,
                epoch: runtime.epoch,
                deferred: BTreeSet::new(),
                rejected: 0,
            });
        }
        Ok(runs)
    })
}

struct Work {
    chat_id: String,
    chat: Chat,
    provider: Provider,
    auto_clear: bool,
    include_outgoing: bool,
}

fn work_is_current(work: &Work, chat: &Chat, account: &Account) -> bool {
    let auto_clear = account.prefs.auto_clear_resolved && !account.partial && !account.has_gap;
    chat.revision == work.chat.revision
        && chat.edit_revision == work.chat.edit_revision
        && auto_clear == work.auto_clear
}

fn revalidate_work(work: &Work, chat: &mut Chat, account: &Account, at: u64) -> (bool, bool) {
    let pruned = prune(chat, at);
    (pruned, !pruned && work_is_current(work, chat, account))
}

enum Reservation {
    Ready(i64, String),
    Stale,
    Stop,
}

fn provider_pause(failure: Option<Failure>, has_answers: bool) -> &'static str {
    match failure {
        Some(Failure::Credentials) => "credentials",
        Some(Failure::Credit) => "credit",
        Some(Failure::Throttled) => "throttled",
        Some(Failure::Retryable) => "retry",
        Some(Failure::InvalidRequest) => "request",
        // An empty or malformed response can be a transient provider fault.
        // Keep the chat pending and retry instead of requiring a settings edit.
        Some(Failure::InvalidResponse) if !has_answers => "retry",
        Some(Failure::InvalidResponse | Failure::Refused) => "review",
        None => "",
    }
}

fn apply_provider_result(
    chat: &mut Chat,
    batch: &model::Batch,
    result: &crate::attention_provider::DecisionResult,
    provider: Provider,
    at: u64,
    auto_clear: bool,
    linked: &[TodoMessageRef],
) -> Result<(), String> {
    if result.failure.is_some() {
        for item in &mut chat.items {
            item.pending_resolution = None;
        }
    }
    model::apply_with_auto_excluding(
        chat,
        batch,
        &result.answers,
        provider,
        at,
        auto_clear && result.failure.is_none(),
        linked,
    )
}

fn current(app: &AppHandle, runtime: &Runtime, a: &Account, run: &Run) -> bool {
    slot(&a.prefs, now()).as_ref() == Some(&run.slot) && can_apply_decision(app, runtime, a, run)
}

fn can_apply_decision(app: &AppHandle, runtime: &Runtime, a: &Account, run: &Run) -> bool {
    runtime.epoch == run.epoch
        && crate::lock::is_unlocked(app)
        && a.prefs.enabled
        && a.generation == run.generation
        && session_ready(runtime, &run.id, now())
        && app
            .get_webview(&crate::accounts::window_label(&run.id))
            .is_some()
}

fn pending_chat(tx: &Connection, run: &Run) -> Result<Option<(String, String)>, String> {
    let mut query = tx
        .prepare(
            "SELECT id,data FROM attention_chat WHERE account=?1 AND pending_since>0
         ORDER BY pending_since,id LIMIT ?2",
        )
        .map_err(fail)?;
    let rows = query
        .query_map(params![run.id, run.deferred.len() + 1], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })
        .map_err(fail)?;
    for row in rows {
        let (id, data) = row.map_err(fail)?;
        if !run.deferred.contains(&id) {
            return Ok(Some((id, data)));
        }
    }
    Ok(None)
}

fn next_work(app: &AppHandle, run: &Run) -> Result<Option<Work>, String> {
    account_transaction(app, &run.id, |tx, runtime| {
        let mut a = account(tx, &run.id)?;
        if !current(app, runtime, &a, run) {
            return Ok(None);
        }
        if let Some((chat_id, raw)) = pending_chat(tx, run)? {
            let mut c: Chat = decode(raw)?;
            let mut changed = prune(&mut c, now());
            if !a.prefs.auto_clear_resolved || a.partial || a.has_gap {
                for item in &mut c.items {
                    changed |= item.pending_resolution.take().is_some();
                }
            }
            if changed {
                save_chat(tx, &run.id, &chat_id, &c)?;
            }
            Ok(Some(Work {
                chat_id,
                chat: c,
                provider: a.prefs.provider,
                auto_clear: a.prefs.auto_clear_resolved && !a.partial && !a.has_gap,
                include_outgoing: a.prefs.include_outgoing,
            }))
        } else {
            if run.deferred.is_empty() {
                a.last_checked = now();
                if a.pause != "review" {
                    a.pause.clear();
                }
                save_account(tx, &run.id, &a)?;
            }
            Ok(None)
        }
    })
}

async fn process(app: &AppHandle, run: &mut Run) -> Result<bool, String> {
    let Some(work) = next_work(app, run)? else {
        return Ok(false);
    };
    if work.chat.is_held(work.provider, now()) {
        run.deferred.insert(work.chat_id);
        return Ok(true);
    }
    let (batch, prepared) =
        model::pack_with_direction(&work.chat, work.provider, work.include_outgoing);
    let sent = matches!(prepared, Some(Ok(_)));
    let result = if let Some(Ok(req)) = &prepared {
        let reservation = account_transaction(app, &run.id, |tx, runtime| {
            let mut a = account(tx, &run.id)?;
            if !current(app, runtime, &a, run) || !allowed(&a.prefs, &work.chat_id) {
                return Ok(Reservation::Stop);
            }
            let Some(api_key) = key(app, &a.prefs) else {
                return Ok(Reservation::Stop);
            };
            if !current(app, runtime, &a, run) {
                return Ok(Reservation::Stop);
            }
            let mut live_chat = chat(tx, &run.id, &work.chat_id)?;
            let (pruned, valid) = revalidate_work(&work, &mut live_chat, &a, now());
            if pruned {
                save_chat(tx, &run.id, &work.chat_id, &live_chat)?;
            }
            if !valid {
                return Ok(Reservation::Stale);
            }
            let Some(usage_id) =
                reserve(tx, &run.id, work.provider, now(), req.upper_input_tokens())?
            else {
                a.pause = "budget".into();
                save_account(tx, &run.id, &a)?;
                return Ok(Reservation::Stop);
            };
            Ok(Reservation::Ready(usage_id, api_key))
        })?;
        let (usage_id, api_key) = match reservation {
            Reservation::Ready(id, key) => (id, key),
            Reservation::Stale => {
                run.deferred.insert(work.chat_id);
                return Ok(true);
            }
            Reservation::Stop => return Ok(false),
        };
        // Pending reservations stay conservative after abrupt shutdown.
        let result = req.execute(&api_key).await;
        if let Some(tokens) = result.input_tokens {
            transaction(app, |tx, _| {
                tx.execute(
                    "UPDATE attention_usage SET tokens=?2,cost=?3,estimated=0 WHERE id=?1",
                    params![
                        usage_id,
                        tokens,
                        tokens.saturating_mul(work.provider.rate_nanos_per_token())
                    ],
                )
                .map_err(fail)?;
                Ok(())
            })?;
        }
        result
    } else {
        crate::attention_provider::DecisionResult {
            failure: prepared.map(|_| Failure::InvalidRequest),
            ..Default::default()
        }
    };
    let rejected = result.failure == Some(Failure::InvalidRequest);
    // A request that did not fit was never sent and says nothing about others.
    let account_wide = rejected && sent && run.rejected + 1 >= MAX_REJECTED_CHATS;
    let mut defer = false;
    let keep_going = account_transaction(app, &run.id, |tx, runtime| {
        let mut a = account(tx, &run.id)?;
        // A request begun inside its slot can finish after the clock advances.
        // Recheck consent and chat revisions before keeping the paid result.
        if !can_apply_decision(app, runtime, &a, run) || !allowed(&a.prefs, &work.chat_id) {
            return Ok(false);
        }
        let at = now();
        if rejected && !account_wide {
            let mut c = chat(tx, &run.id, &work.chat_id)?;
            c.hold(work.provider, at);
            save_chat(tx, &run.id, &work.chat_id, &c)?;
            if a.pause != "review" {
                a.pause.clear();
                save_account(tx, &run.id, &a)?;
            }
            defer = true;
            return Ok(true);
        }
        a.pause = provider_pause(result.failure, !result.answers.is_empty()).into();
        let stopped = matches!(
            a.pause.as_str(),
            "credentials" | "credit" | "throttled" | "retry" | "request"
        );
        if stopped {
            a.retry_at = at
                + if a.pause == "throttled" {
                    15 * 60_000
                } else {
                    60_000
                };
            save_account(tx, &run.id, &a)?;
            return Ok(false);
        }
        let mut c = chat(tx, &run.id, &work.chat_id)?;
        let (pruned, valid) = revalidate_work(&work, &mut c, &a, at);
        if pruned {
            save_chat(tx, &run.id, &work.chat_id, &c)?;
        }
        let auto_clear = a.prefs.auto_clear_resolved && !a.partial && !a.has_gap;
        if !valid {
            defer = true;
            return Ok(true);
        }
        let identity = a.identity.ok_or("identity_unavailable")?;
        let mut linked = todo::attention_linked_messages(app, &run.id, identity)?;
        linked.extend(crate::scheduled_messages::linked_messages(
            app, &run.id, identity,
        )?);
        apply_provider_result(
            &mut c,
            &batch,
            &result,
            work.provider,
            at,
            auto_clear,
            &linked,
        )?;
        c.checked = batch.through;
        c.held = None;
        c.pending_since = if c.checked < c.revision { at } else { 0 };
        prune(&mut c, at);
        a.last_checked = at;
        save_chat(tx, &run.id, &work.chat_id, &c)?;
        save_account(tx, &run.id, &a)?;
        Ok(true)
    })?;
    if rejected && sent {
        run.rejected += 1;
    } else if sent {
        run.rejected = 0;
    }
    if defer {
        run.deferred.insert(work.chat_id);
    }
    Ok(keep_going)
}

pub async fn scheduler(app: AppHandle) {
    loop {
        if crate::lock::is_unlocked(&app) {
            let mut active = begin_runs(&app).unwrap_or_default();
            for _ in 0..MAX_REQUESTS_PER_SLOT {
                if active.is_empty() {
                    break;
                }
                let mut next = Vec::new();
                for mut run in active {
                    if process(&app, &mut run).await == Ok(true) {
                        next.push(run);
                    } else {
                        push(&app, &run.id);
                    }
                }
                active = next;
            }
            for run in active {
                push(&app, &run.id);
            }
        }
        tokio::time::sleep(Duration::from_secs(12)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relinking_preserves_separate_inboxes_and_consent() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut runtime = Runtime::default();
        let mut original = Account::default();
        original.prefs.enabled = true;
        original.since = 123;
        save_account(&db, "profile", &original).unwrap();
        save_chat(
            &db,
            "profile",
            "1@c.us",
            &Chat {
                revision: 11,
                ..Chat::default()
            },
        )
        .unwrap();
        bind_account(&db, &mut runtime, "profile", [1; 32]).unwrap();
        runtime.online.insert("profile".into(), 100);
        let epoch = runtime.epoch;
        bind_account(&db, &mut runtime, "profile", [2; 32]).unwrap();
        assert!(runtime.epoch > epoch);
        assert!(!runtime.online.contains_key("profile"));
        assert!(!account(&db, "profile").unwrap().prefs.enabled);
        assert!(chats(&db, "profile").unwrap().is_empty());
        assert!(require_identity(&db, "profile", [1; 32]).is_err());
        assert!(require_identity(&db, "profile", [2; 32]).is_ok());
        save_chat(
            &db,
            "profile",
            "1@c.us",
            &Chat {
                revision: 22,
                ..Chat::default()
            },
        )
        .unwrap();

        bind_account(&db, &mut runtime, "profile", [1; 32]).unwrap();
        let restored = account(&db, "profile").unwrap();
        assert!(restored.prefs.enabled);
        assert_eq!(restored.since, 123);
        assert_eq!(chat(&db, "profile", "1@c.us").unwrap().revision, 11);
        bind_account(&db, &mut runtime, "profile", [2; 32]).unwrap();
        assert!(!account(&db, "profile").unwrap().prefs.enabled);
        assert_eq!(chat(&db, "profile", "1@c.us").unwrap().revision, 22);

        save_account(&db, "profile-other", &Account::default()).unwrap();
        delete_account_data(&db, &mut runtime, "profile").unwrap();
        let remaining: Vec<String> = db
            .prepare("SELECT id FROM attention_account ORDER BY id")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert_eq!(remaining, vec!["profile-other"]);
        let remaining_chats: u64 = db
            .query_row("SELECT COUNT(*) FROM attention_chat", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining_chats, 0);
    }

    #[test]
    fn legacy_transfers_are_bound_to_the_active_inbox_only() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut runtime = Runtime::default();
        let source = message(1, "Send the invoice.");
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Invoice".into(),
            1_000,
        )
        .unwrap();
        item.transfer = Some(Transfer {
            operation: "legacy".into(),
            identity: None,
            kind: ItemKind::default(),
            title: "Invoice".into(),
            due_at: None,
            remind_at: None,
            existing_id: None,
            started_at: 0,
        });
        let mut original = Chat::default();
        original.items.push(item);
        save_chat(&db, "profile", "123@c.us", &original).unwrap();
        bind_account(&db, &mut runtime, "profile", [1; 32]).unwrap();
        assert_eq!(
            chat(&db, "profile", "123@c.us").unwrap().items[0]
                .transfer
                .as_ref()
                .unwrap()
                .identity,
            Some([1; 32])
        );

        bind_account(&db, &mut runtime, "profile", [2; 32]).unwrap();
        assert!(chats(&db, "profile").unwrap().is_empty());
        bind_account(&db, &mut runtime, "profile", [1; 32]).unwrap();
        assert_eq!(
            chat(&db, "profile", "123@c.us").unwrap().items[0]
                .transfer
                .as_ref()
                .unwrap()
                .identity,
            Some([1; 32])
        );
    }
    use crate::attention_provider::Answer;

    #[test]
    fn removed_account_cannot_be_recreated_by_a_late_update() {
        let mut profiles = crate::accounts::AccountsFile::default();
        let removed = crate::accounts::add(&mut profiles, "Second");
        let mut db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut runtime = Runtime::default();
        {
            let tx = db.transaction().unwrap();
            account_edit(&profiles, &removed.id, &tx, &mut runtime, |tx, _| {
                save_account(tx, &removed.id, &Account::default())
            })
            .unwrap();
            tx.commit().unwrap();
        }
        crate::accounts::remove(&mut profiles, &removed.id).unwrap();
        db.execute("DELETE FROM attention_account WHERE id=?1", [&removed.id])
            .unwrap();
        {
            let tx = db.transaction().unwrap();
            let result = account_edit(&profiles, &removed.id, &tx, &mut runtime, |tx, _| {
                save_account(tx, &removed.id, &Account::default())
            });
            assert_eq!(result, Err("account_unavailable".into()));
            tx.commit().unwrap();
        }
        let count: u32 = db
            .query_row(
                "SELECT COUNT(*) FROM attention_account WHERE id=?1",
                [&removed.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
    }

    fn time(value: &str) -> u64 {
        chrono::DateTime::parse_from_rfc3339(value)
            .unwrap()
            .timestamp_millis() as u64
    }

    fn message(index: u64, text: &str) -> Message {
        Message {
            message: TodoMessageRef {
                msg_id: format!("false_123@c.us_MESSAGE{index}"),
                msg_epoch: Some(index * 1000),
                chat_id: Some("123@c.us".into()),
                snippet: text.into(),
                ..Default::default()
            },
            at_ms: index * 1000,
            ..Default::default()
        }
    }

    #[test]
    fn tracked_passages_are_not_created_or_reported_as_reminders() {
        let source = message(1, "Please send the file?");
        let mut chat = Chat::default();
        merge_message(&mut chat, source.clone(), 1_000);
        let existing = new_item(
            source.message.clone(),
            "old-anchor".into(),
            Kind::Action,
            "Existing".into(),
            1_000,
        )
        .unwrap();
        let old_id = existing.id.clone();
        let old_version = existing.state_version;
        chat.items.push(existing);
        let batch = model::prepare(&chat, 4);
        model::apply_with_auto_excluding(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            5_000,
            false,
            &[source.message],
        )
        .unwrap();
        assert_eq!(chat.items.len(), 1);
        assert_eq!(chat.items[0].id, old_id);
        assert_eq!(chat.items[0].state_version, old_version);
        assert_eq!(
            chat.decisions[0].outcome,
            Some(CheckOutcome::AlreadyTracked)
        );
    }

    fn answers(rows: &[(&str, &str, f64)]) -> BTreeMap<String, Answer> {
        rows.iter()
            .map(|(q, choice, p)| {
                (
                    (*q).into(),
                    Answer {
                        choice: (*choice).into(),
                        probability: *p,
                        probabilities: BTreeMap::new(),
                    },
                )
            })
            .collect()
    }

    #[test]
    fn disabled_account_does_not_badge_automatic_reminders() {
        let source = message(1, "Please send the invoice.");
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Send the invoice".into(),
            1_000,
        )
        .unwrap();
        let chat = Chat::default();
        let at = item.eligible_at + 1;
        assert!(actionable(&item, &chat, false, true, true, at));
        assert!(!actionable(&item, &chat, false, false, true, at));
        assert!(!actionable(&item, &chat, false, true, false, at));
        item.manual = true;
        assert!(actionable(&item, &chat, false, false, false, at));
        item.snooze_until = Some(at + 1);
        assert!(!actionable(&item, &chat, false, false, false, at));
    }

    #[test]
    fn undo_restores_automatic_ownership_after_a_manual_correction() {
        let source = message(1, "Please send the invoice.");
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Invoice".into(),
            1_000,
        )
        .unwrap();
        item.state = Status::Review;
        remember(&mut item);
        item.manual = true;
        item.state = Status::Open;
        item.vote = Some("useful".into());
        let mut reloaded: Item =
            serde_json::from_str(&serde_json::to_string(&item).unwrap()).unwrap();
        restore(&mut reloaded);
        assert!(!reloaded.manual);
        assert!(reloaded.state == Status::Review);
        assert!(reloaded.vote.is_none());

        // Existing persisted undo records predate this field and must keep
        // their current ownership rather than guessing it.
        remember(&mut item);
        let mut legacy = serde_json::to_value(&item).unwrap();
        legacy["undo"].as_object_mut().unwrap().remove("manual");
        let mut legacy: Item = serde_json::from_value(legacy).unwrap();
        restore(&mut legacy);
        assert!(legacy.manual);
    }

    #[test]
    fn automatic_resolution_undo_and_evidence_edit() {
        let source = message(1, "Please send the invoice.");
        let evidence = message(2, "Here is the invoice.");
        let mut item = new_item(
            source.message.clone(),
            "source:0".into(),
            Kind::Reply,
            source.message.snippet.clone(),
            1_000,
        )
        .unwrap();
        item.state = Status::Done;
        item.auto_resolved = true;
        item.resolution_message = Some(evidence.message.clone());
        remember(&mut item);
        item.state = Status::Open;
        item.auto_resolved = false;
        item.acknowledged_time = 3_000;
        restore(&mut item);
        assert!(item.state == Status::Done);
        assert!(item.auto_resolved);
        assert_eq!(item.acknowledged_time, 0);

        let mut chat = Chat::default();
        merge_message(&mut chat, source, 1_000);
        merge_message(&mut chat, evidence.clone(), 2_000);
        chat.items.push(item);
        let mut edited = evidence;
        edited.message.snippet = "I will send it tomorrow.".into();
        edited.edited_at = Some(4_000);
        merge_message(&mut chat, edited, 4_000);
        assert!(chat.items[0].state == Status::Review);
        assert!(!chat.items[0].auto_resolved);
        assert!(chat.items[0].resolution_message.is_none());
    }

    #[test]
    fn attention_automatic_resolution_rechecks_queued_evidence() {
        for correction in [false, true] {
            let mut chat = Chat::default();
            let source = message(1, "Please send the invoice.");
            merge_message(&mut chat, source.clone(), 1_000);
            let item = new_item(
                source.message,
                "source:0".into(),
                Kind::Reply,
                "Please send the invoice.".into(),
                1_000,
            )
            .unwrap();
            chat.items.push(item);
            chat.checked = chat.revision;
            let mut sent = message(2, "Here is the invoice.");
            sent.from_me = true;
            sent.quoted_id = Some(chat.items[0].message.msg_id.clone());
            merge_message(&mut chat, sent, 2_000);
            merge_message(
                &mut chat,
                message(3, if correction { "Wrong file." } else { "Thanks." }),
                3_000,
            );
            let first = model::prepare(&chat, 1);
            model::apply_with_auto(
                &mut chat,
                &first,
                &answers(&[("work_p1", "none", 0.99), ("close_o1", "p1", 0.99)]),
                Provider::Openai,
                4_000,
                true,
            )
            .unwrap();
            assert!(chat.items[0].state == Status::Open);
            assert!(chat.items[0].pending_resolution.is_some());
            chat.checked = first.through;

            // The candidate must survive storage and be offered in the next question.
            chat = serde_json::from_str(&serde_json::to_string(&chat).unwrap()).unwrap();
            let second = model::prepare(&chat, 1);
            let question = second
                .questions
                .iter()
                .find(|q| q.name == "close_o1")
                .unwrap();
            assert!(question
                .choices
                .iter()
                .any(|(value, _)| value == "carried_1"));
            let shared: serde_json::Value = serde_json::from_str(&second.input).unwrap();
            assert_eq!(
                shared["carried_resolution_evidence"][0]["quoted_obligation"],
                "o1"
            );
            let choice = if correction { "open" } else { "carried_1" };
            model::apply_with_auto(
                &mut chat,
                &second,
                &answers(&[
                    ("work_p1", "no_reply_needed", 0.99),
                    ("close_o1", choice, 0.99),
                ]),
                Provider::Openai,
                5_000,
                true,
            )
            .unwrap();
            assert!(chat.items[0].pending_resolution.is_none());
            if correction {
                assert!(chat.items[0].state == Status::Open);
            } else {
                assert!(chat.items[0].state == Status::Done);
                assert!(chat.items[0].auto_resolved);
                assert_eq!(
                    chat.items[0].resolution_message.as_ref().unwrap().snippet,
                    "Here is the invoice."
                );
            }
        }
    }

    #[test]
    fn attention_candidate_is_discarded_when_a_batch_cannot_recheck_it() {
        let mut chat = Chat::default();
        let source = message(1, "Please send item one.");
        merge_message(&mut chat, source.clone(), 1_000);
        chat.items.push(
            new_item(
                source.message,
                "source:0".into(),
                Kind::Reply,
                "Please send item one.".into(),
                1_000,
            )
            .unwrap(),
        );
        chat.checked = chat.revision;
        let mut evidence = message(2, "Here is item one.");
        evidence.from_me = true;
        merge_message(&mut chat, evidence, 2_000);
        merge_message(&mut chat, message(3, "Wrong file."), 3_000);
        let first = model::prepare(&chat, 1);
        model::apply_with_auto(
            &mut chat,
            &first,
            &answers(&[("work_p1", "none", 0.99), ("close_o1", "p1", 0.99)]),
            Provider::Openai,
            4_000,
            true,
        )
        .unwrap();
        assert!(chat.items[0].pending_resolution.is_some());
        chat.checked = first.through;

        for index in 4..=11 {
            let newer = message(index, &format!("Please send item {index}."));
            chat.items.push(
                new_item(
                    newer.message,
                    format!("source:{index}"),
                    Kind::Reply,
                    format!("Please send item {index}."),
                    index * 1_000,
                )
                .unwrap(),
            );
        }
        let second = model::prepare(&chat, 1);
        assert!(!second.input.contains("carried_"));
        model::apply_with_auto(
            &mut chat,
            &second,
            &BTreeMap::new(),
            Provider::Openai,
            12_000,
            true,
        )
        .unwrap();
        assert!(chat.items[0].pending_resolution.is_none());
        assert!(chat.items[0].state == Status::Open);
    }

    #[test]
    fn attention_coverage_change_invalidates_in_flight_work() {
        let chat = Chat::default();
        let work = Work {
            chat_id: "123@c.us".into(),
            chat: Chat::default(),
            provider: Provider::Openai,
            auto_clear: true,
            include_outgoing: false,
        };
        let mut account = Account::default();
        account.prefs.auto_clear_resolved = true;
        assert!(work_is_current(&work, &chat, &account));
        account.partial = true;
        assert!(!work_is_current(&work, &chat, &account));
        account.partial = false;
        account.has_gap = true;
        assert!(!work_is_current(&work, &chat, &account));
    }

    #[test]
    fn expiry_of_evicted_source_invalidates_prepared_work_without_a_new_revision() {
        let source = message(1, "Private source text");
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Private source text".into(),
            1_000,
        )
        .unwrap();
        item.state = Status::Review;
        item.source_evidence_known = true;
        item.source_expires_at = Some(5_000);
        let mut chat = Chat {
            revision: 3,
            edit_revision: 4,
            ..Chat::default()
        };
        chat.items.push(item);
        let work = Work {
            chat_id: "123@c.us".into(),
            chat: chat.clone(),
            provider: Provider::Openai,
            auto_clear: false,
            include_outgoing: false,
        };
        let account = Account::default();
        assert_eq!(
            revalidate_work(&work, &mut chat, &account, 4_999),
            (false, true)
        );
        assert_eq!(
            revalidate_work(&work, &mut chat, &account, 5_000),
            (true, false)
        );
        assert_eq!(chat.revision, work.chat.revision);
        assert_eq!(chat.edit_revision, work.chat.edit_revision);
        assert!(chat.items[0].message.snippet.is_empty());
        assert!(chat.items[0].title.is_empty());
    }

    #[test]
    fn new_messages_invalidate_prepared_work_before_a_request() {
        let mut chat = Chat::default();
        merge_message(&mut chat, message(1, "Please reply."), 1_000);
        let work = Work {
            chat_id: "123@c.us".into(),
            chat: chat.clone(),
            provider: Provider::Openai,
            auto_clear: false,
            include_outgoing: false,
        };
        merge_message(&mut chat, message(2, "Never mind."), 2_000);
        assert_eq!(
            revalidate_work(&work, &mut chat, &Account::default(), 2_000),
            (false, false)
        );
    }

    #[test]
    fn malformed_provider_responses_can_retry_without_a_settings_change() {
        assert_eq!(
            provider_pause(Some(Failure::InvalidResponse), false),
            "retry"
        );
        assert_eq!(
            provider_pause(Some(Failure::InvalidResponse), true),
            "review"
        );
        assert_eq!(
            provider_pause(Some(Failure::InvalidRequest), false),
            "request"
        );
        assert_eq!(
            provider_pause(Some(Failure::Credentials), false),
            "credentials"
        );
    }

    #[test]
    fn attention_same_batch_work_update_invalidates_closure_decision() {
        let mut chat = Chat::default();
        let source = message(1, "Send the invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        let anchor = format!("{}:0", source.message.msg_id);
        chat.items.push(
            new_item(
                source.message,
                anchor,
                Kind::Reply,
                "Send the invoice.".into(),
                1_000,
            )
            .unwrap(),
        );
        let mut evidence = message(2, "Here it is.");
        evidence.from_me = true;
        merge_message(&mut chat, evidence, 2_000);
        let batch = model::prepare(&chat, 4);
        model::apply_with_auto(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "reply", 0.99),
                ("link_p1", "o1", 0.99),
                ("work_p2", "none", 0.99),
                ("close_o1", "p2", 0.99),
            ]),
            Provider::Openai,
            3_000,
            true,
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Open);
        assert!(!chat.items[0].auto_resolved);
    }

    #[test]
    fn attention_edited_evicted_evidence_invalidates_closure_and_reopen_undo() {
        for reopened in [false, true] {
            let mut chat = Chat::default();
            let source = message(1, "Send the invoice.");
            merge_message(&mut chat, source.clone(), 1_000);
            let mut item = new_item(
                source.message,
                "source:0".into(),
                Kind::Reply,
                "Send the invoice.".into(),
                1_000,
            )
            .unwrap();
            item.state = Status::Done;
            item.auto_resolved = true;
            item.auto_resolution_evidence_id = Some(message(2, "").message.msg_id);
            if reopened {
                remember(&mut item);
                item.state = Status::Open;
                item.auto_resolved = false;
            }
            chat.items.push(item);
            let mut edit = message(2, "I will send it tomorrow.");
            edit.edited_at = Some(4_000);
            merge_message(&mut chat, edit, 4_000);
            assert!(
                chat.items[0].state
                    == if reopened {
                        Status::Open
                    } else {
                        Status::Review
                    }
            );
            assert!(chat.items[0].undo.is_none());
            assert!(!chat.items[0].auto_resolved);
        }
    }

    #[test]
    fn attention_check_history_is_bounded_even_for_pending_messages() {
        let at = LOOKBACK + 10_000;
        let mut chat = Chat::default();
        for index in 0..30 {
            let mut source = message(index + 1, "Pending message");
            source.incoming_revision = 1;
            chat.decisions.push(DecisionRecord {
                message_id: source.message.msg_id.clone(),
                passage: "text".into(),
                provider: Provider::Openai,
                checked_at: at - 100 + index,
                choice: None,
                probability: None,
                outcome: None,
            });
            chat.messages.push(source);
        }
        chat.decisions[0].checked_at = at - LOOKBACK - 1;
        assert!(prune(&mut chat, at));
        assert_eq!(chat.decisions.len(), 24);
        assert!(chat.decisions.iter().all(|d| at - d.checked_at <= LOOKBACK));
        assert_eq!(chat.decisions.first().unwrap().checked_at, at - 94);
    }

    #[test]
    fn attention_reopened_item_drops_evicted_resolution_excerpt() {
        let mut chat = Chat::default();
        let source = message(1, "Send the invoice.");
        let evidence = message(2, "Here it is.");
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Send the invoice.".into(),
            1_000,
        )
        .unwrap();
        item.state = Status::Done;
        item.auto_resolved = true;
        item.auto_resolution_evidence_id = Some(evidence.message.msg_id.clone());
        item.resolution_message = Some(evidence.message);
        remember(&mut item);
        item.state = Status::Open;
        item.auto_resolved = false;
        chat.items.push(item);
        assert!(prune(&mut chat, 5_000));
        assert!(chat.items[0].resolution_message.is_none());
        restore(&mut chat.items[0]);
        assert!(chat.items[0].auto_resolved);
        assert!(chat.items[0].resolution_message.is_none());
    }

    #[test]
    fn attention_evicted_resolution_excerpt_is_scrubbed_at_expiry() {
        let mut chat = Chat::default();
        let mut item = new_item(
            message(1, "Send the invoice.").message,
            "source:0".into(),
            Kind::Reply,
            "Send the invoice.".into(),
            1_000,
        )
        .unwrap();
        item.review_close = true;
        item.resolution_message = Some(message(2, "Here it is.").message);
        item.resolution_expires_at = Some(5_000);
        chat.items.push(item);
        prune(&mut chat, 4_999);
        assert!(chat.items[0].resolution_message.is_some());
        assert!(prune(&mut chat, 5_000));
        assert!(chat.items[0].resolution_message.is_none());
        assert!(!chat.items[0].review_close);
    }

    #[test]
    fn attention_only_long_closed_items_without_feedback_are_removed() {
        let mut chat = Chat::default();
        for (n, state) in [
            (1, Status::Done),
            (2, Status::Dismissed),
            (3, Status::Open),
            (4, Status::Review),
        ] {
            let source = message(n, "Send the invoice.").message;
            let mut item = new_item(
                source,
                n.to_string(),
                Kind::Action,
                "Send".into(),
                n * 1_000,
            )
            .unwrap();
            item.state = state;
            chat.items.push(item);
        }
        chat.items[1].vote = Some("not_useful".into());
        assert!(prune(&mut chat, 10_000));
        prune(&mut chat, 10_000 + CLOSED_RETENTION - 1);
        assert_eq!(chat.items.len(), 4);
        assert!(prune(&mut chat, 10_000 + CLOSED_RETENTION));
        let left: Vec<_> = chat.items.iter().map(|item| item.anchor.as_str()).collect();
        assert_eq!(left, ["2", "3", "4"]);
    }

    #[test]
    fn attention_held_chat_is_shown_without_replacing_a_stored_pause() {
        let mut chat = Chat {
            pending_since: 1,
            ..Default::default()
        };
        chat.hold(Provider::Openai, 1_000);
        assert!(chat.awaits_retry(Provider::Openai));
        assert!(!chat.awaits_retry(Provider::Jev));
        assert_eq!(shown_pause("", true), "held");
        assert_eq!(shown_pause("budget", true), "budget");
        assert_eq!(shown_pause("", false), "");
    }

    #[test]
    fn attention_late_expiry_metadata_is_preserved_across_replays_and_edits() {
        let mut chat = Chat::default();
        let source = message(1, "Send the invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        let mut item = new_item(
            source.message.clone(),
            "source:0".into(),
            Kind::Reply,
            "Send the invoice.".into(),
            1_000,
        )
        .unwrap();
        item.source_evidence_known = true;
        chat.items.push(item);
        chat.checked = chat.revision;
        let mut replay = source.clone();
        replay.expires_at = Some(5_000);
        merge_message(&mut chat, replay, 2_000);
        assert_eq!(chat.messages[0].expires_at, Some(5_000));
        assert_eq!(chat.items[0].source_expires_at, Some(5_000));
        assert!(chat.revision > chat.checked);

        let mut edit = source;
        edit.edited_at = Some(3_000);
        edit.message.snippet = "Send the revised invoice.".into();
        merge_message(&mut chat, edit, 3_000);
        assert_eq!(chat.messages[0].expires_at, Some(5_000));
        assert_eq!(chat.items[0].source_expires_at, Some(5_000));
        assert!(prune(&mut chat, 5_000));
        assert!(chat.items[0].message.snippet.is_empty());
    }

    #[test]
    fn attention_editing_a_resolved_source_reopens_automatic_work_for_review() {
        for manual_done in [false, true] {
            let mut chat = Chat::default();
            let source = message(1, "Send the invoice.");
            merge_message(&mut chat, source.clone(), 1_000);
            let mut item = new_item(
                source.message.clone(),
                "source:0".into(),
                Kind::Reply,
                "Send the invoice.".into(),
                1_000,
            )
            .unwrap();
            item.state = Status::Done;
            item.auto_resolved = !manual_done;
            chat.items.push(item);
            let mut edit = source;
            edit.edited_at = Some(3_000);
            edit.message.snippet = "Send the corrected invoice.".into();
            merge_message(&mut chat, edit, 3_000);
            assert!(
                chat.items[0].state
                    == if manual_done {
                        Status::Done
                    } else {
                        Status::Review
                    }
            );
            assert!(!chat.items[0].auto_resolved);
        }
    }

    #[test]
    fn attention_source_edit_does_not_change_a_pending_transfer() {
        let mut chat = Chat::default();
        let source = message(1, "Send the invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        let mut item = new_item(
            source.message.clone(),
            "source:0".into(),
            Kind::Reply,
            "Send the invoice.".into(),
            1_000,
        )
        .unwrap();
        item.transfer = Some(Transfer {
            operation: "transfer".into(),
            identity: None,
            kind: ItemKind::default(),
            title: item.title.clone(),
            due_at: None,
            remind_at: None,
            existing_id: None,
            started_at: 0,
        });
        chat.items.push(item);
        let mut edit = source;
        edit.edited_at = Some(3_000);
        edit.message.snippet = "Send the corrected invoice.".into();
        merge_message(&mut chat, edit, 3_000);
        assert!(chat.items[0].state == Status::Open);
        assert_eq!(chat.items[0].message.snippet, "Send the invoice.");
        assert!(chat.items[0].transfer.is_some());
    }

    #[test]
    fn pending_transfer_is_only_reused_for_the_same_login() {
        let transfer = Some(Transfer {
            operation: "pending".into(),
            identity: Some([1; 32]),
            kind: ItemKind::Waiting,
            title: "Reply".into(),
            due_at: None,
            remind_at: None,
            existing_id: None,
            started_at: 0,
        });
        assert!(reusable_transfer(&transfer, Some([1; 32])).is_some());
        assert!(reusable_transfer(&transfer, Some([2; 32])).is_none());
        assert!(reusable_transfer(&transfer, None).is_none());
        let legacy = serde_json::from_str::<Transfer>(r#"{"operation":"old","kind":"waiting","title":"Reply","due_at":null,"remind_at":null,"existing_id":null}"#).unwrap();
        assert!(reusable_transfer(&Some(legacy), Some([1; 32])).is_none());
    }

    #[test]
    fn transfer_recovery_requires_the_original_login() {
        let source = message(1, "Send the invoice.");
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Invoice".into(),
            1_000,
        )
        .unwrap();
        item.transfer = Some(Transfer {
            operation: "operation".into(),
            identity: Some([1; 32]),
            kind: ItemKind::default(),
            title: item.title.clone(),
            due_at: None,
            remind_at: None,
            existing_id: None,
            started_at: 0,
        });
        item.state_version = 7;
        let receipt = serde_json::from_value(serde_json::json!({
            "destination_id": "todo-1-1000", "undone": false
        }))
        .unwrap();
        let receipts = BTreeMap::from([("operation".into(), receipt)]);
        assert!(!recover_move(&mut item, &receipts, [2; 32]));
        assert!(item.state == Status::Open);
        let wrong_owner = serde_json::from_value(serde_json::json!({
            "destination_id": "todo-1-1000", "identity": vec![2; 32], "undone": false
        }))
        .unwrap();
        let wrong_receipts = BTreeMap::from([("operation".into(), wrong_owner)]);
        assert!(!recover_move(&mut item, &wrong_receipts, [1; 32]));
        assert!(recover_move(&mut item, &receipts, [1; 32]));
        assert!(item.state == Status::Moved);
        assert_eq!(item.moved_id.as_deref(), Some("todo-1-1000"));
        assert_eq!(item.state_version, 8);
        let undone = serde_json::from_value(serde_json::json!({
            "destination_id": "todo-1-1000", "identity": vec![1; 32], "undone": true
        }))
        .unwrap();
        let undone = BTreeMap::from([("operation".into(), undone)]);
        assert!(recover_move(&mut item, &undone, [1; 32]));
        assert!(item.state == Status::Open);
        assert_eq!(item.state_version, 9);
    }

    #[test]
    fn a_transfer_that_never_wrote_a_receipt_is_dropped_after_the_grace_period() {
        let source = message(1, "Send the invoice.");
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Invoice".into(),
            1_000,
        )
        .unwrap();
        item.state_version = 7;
        item.transfer = Some(Transfer {
            operation: "operation".into(),
            identity: Some([1; 32]),
            kind: ItemKind::default(),
            title: item.title.clone(),
            due_at: None,
            remind_at: None,
            existing_id: None,
            started_at: now(),
        });
        // The move that wrote this transfer may still be creating the to-do.
        assert!(!recover_move(&mut item, &BTreeMap::new(), [1; 32]));
        assert!(item.transfer.is_some());
        assert_eq!(item.state_version, 7);
        // Past the grace period the attempt is abandoned, so the inbox actions
        // work again instead of answering `move_pending` forever.
        if let Some(transfer) = &mut item.transfer {
            transfer.started_at = now().saturating_sub(TRANSFER_GRACE);
        }
        assert!(recover_move(&mut item, &BTreeMap::new(), [1; 32]));
        assert!(item.transfer.is_none());
        assert_eq!(item.state_version, 8);
        assert!(item.state == Status::Open);
    }

    #[test]
    fn attention_automatic_resolution_guards_and_new_request() {
        let mut chat = Chat::default();
        let source = message(1, "Please send the invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        chat.items.push(
            new_item(
                source.message,
                "source:0".into(),
                Kind::Reply,
                "Please send the invoice.".into(),
                1_000,
            )
            .unwrap(),
        );
        chat.checked = chat.revision;
        let mut sent = message(2, "Here is the invoice.");
        sent.from_me = true;
        merge_message(&mut chat, sent, 2_000);
        let batch = model::prepare(&chat, 1);
        let decision = answers(&[("work_p1", "none", 0.99), ("close_o1", "p1", 0.99)]);
        let mut preview =
            serde_json::from_str::<Chat>(&serde_json::to_string(&chat).unwrap()).unwrap();
        model::apply_with_auto(
            &mut preview,
            &batch,
            &decision,
            Provider::Openai,
            3_000,
            false,
        )
        .unwrap();
        assert!(preview.items[0].state == Status::Open && preview.items[0].review_close);
        model::apply_with_auto(
            &mut preview,
            &batch,
            &decision,
            Provider::Openai,
            3_000,
            true,
        )
        .unwrap();
        assert!(preview.items[0].state == Status::Open && preview.items[0].review_close);

        let mut reopened =
            serde_json::from_str::<Chat>(&serde_json::to_string(&chat).unwrap()).unwrap();
        reopened.items[0].acknowledged_time = 2_500;
        model::apply_with_auto(
            &mut reopened,
            &batch,
            &decision,
            Provider::Openai,
            3_000,
            true,
        )
        .unwrap();
        assert!(reopened.items[0].state == Status::Open);
        let mut same_time =
            serde_json::from_str::<Chat>(&serde_json::to_string(&chat).unwrap()).unwrap();
        same_time.items[0].message.msg_epoch = Some(2_000);
        let same_time_batch = model::prepare(&same_time, 1);
        model::apply_with_auto(
            &mut same_time,
            &same_time_batch,
            &decision,
            Provider::Openai,
            3_000,
            true,
        )
        .unwrap();
        assert!(same_time.items[0].state == Status::Open);
        assert!(same_time.items[0].review_close);
        model::apply_with_auto(&mut chat, &batch, &decision, Provider::Openai, 3_000, true)
            .unwrap();
        assert!(chat.items[0].state == Status::Done);
        chat.messages
            .iter_mut()
            .find(|message| message.message.msg_id == "false_123@c.us_MESSAGE2")
            .unwrap()
            .expires_at = Some(3_500);
        assert!(prune(&mut chat, 4_000));
        assert!(chat.items[0].resolution_message.is_none());
        assert_eq!(chat.items[0].auto_resolved_message_time, Some(2_000));
        chat.checked = chat.revision;
        merge_message(&mut chat, message(3, "Please resend the invoice."), 4_000);
        let later = model::prepare(&chat, 1);
        model::apply_with_auto(
            &mut chat,
            &later,
            &answers(&[("work_p1", "reply", 0.99), ("link_p1", "o1", 0.99)]),
            Provider::Openai,
            5_000,
            true,
        )
        .unwrap();
        assert_eq!(chat.items.len(), 2);
        assert!(chat.items[0].state == Status::Done && chat.items[1].state == Status::Open);
    }

    #[test]
    fn incomplete_provider_response_cannot_automatically_close_work() {
        let mut chat = Chat::default();
        let source = message(1, "Please send the invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        chat.items.push(
            new_item(
                source.message,
                "source:0".into(),
                Kind::Reply,
                "Send the invoice".into(),
                1_000,
            )
            .unwrap(),
        );
        chat.checked = chat.revision;
        let mut reply = message(2, "Here is the invoice.");
        reply.from_me = true;
        merge_message(&mut chat, reply, 2_000);
        let batch = model::prepare(&chat, 1);
        let decisions = answers(&[("work_p1", "none", 0.99), ("close_o1", "p1", 0.99)]);
        let result = crate::attention_provider::DecisionResult {
            answers: decisions,
            failure: Some(Failure::InvalidResponse),
            ..Default::default()
        };
        let mut incomplete = chat.clone();
        apply_provider_result(
            &mut incomplete,
            &batch,
            &result,
            Provider::Openai,
            3_000,
            true,
            &[],
        )
        .unwrap();
        assert!(incomplete.items[0].state == Status::Open);
        assert!(incomplete.items[0].review_close);
        let complete = crate::attention_provider::DecisionResult {
            failure: None,
            ..result
        };
        apply_provider_result(
            &mut chat,
            &batch,
            &complete,
            Provider::Openai,
            3_000,
            true,
            &[],
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Done);
    }

    #[test]
    fn attention_automatic_resolution_checks_threshold_and_expiry() {
        for (provider, score, should_close) in [
            (Provider::Openai, 0.89, false),
            (Provider::Openai, 0.90, true),
            (Provider::Gemini, 0.96, false),
            (Provider::Gemini, 0.97, true),
            (Provider::Jev, 0.97, false),
            (Provider::Jev, 0.98, true),
        ] {
            let mut chat = Chat::default();
            let source = message(1, "Send the invoice.");
            merge_message(&mut chat, source.clone(), 1_000);
            chat.items.push(
                new_item(
                    source.message,
                    "source:0".into(),
                    Kind::Reply,
                    "Send the invoice.".into(),
                    1_000,
                )
                .unwrap(),
            );
            chat.checked = chat.revision;
            let mut evidence = message(2, "Here it is.");
            evidence.from_me = true;
            merge_message(&mut chat, evidence, 2_000);
            let batch = model::prepare(&chat, 1);
            model::apply_with_auto(
                &mut chat,
                &batch,
                &answers(&[("work_p1", "none", 0.99), ("close_o1", "p1", score)]),
                provider,
                3_000,
                true,
            )
            .unwrap();
            assert_eq!(chat.items[0].state == Status::Done, should_close);
        }
        let mut chat = Chat::default();
        let source = message(1, "Send the invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        chat.items.push(
            new_item(
                source.message,
                "source:0".into(),
                Kind::Reply,
                "Send the invoice.".into(),
                1_000,
            )
            .unwrap(),
        );
        chat.checked = chat.revision;
        let mut evidence = message(2, "Here it is.");
        evidence.expires_at = Some(2_500);
        merge_message(&mut chat, evidence, 2_000);
        let batch = model::prepare(&chat, 1);
        model::apply_with_auto(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "no_reply_needed", 0.99),
                ("close_o1", "p1", 0.99),
            ]),
            Provider::Openai,
            3_000,
            true,
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Open);
    }

    #[test]
    #[ignore = "uses the configured provider for two synthetic replays"]
    fn attention_live_outgoing_direction_replay() {
        let key = std::env::var("WHATRUST_ATTENTION_OPENAI_KEY").unwrap();
        for opt_in in [true, false] {
            let mut chat = Chat::default();
            let mut source = message(
                1,
                if opt_in {
                    "Needs Attention test: I will send the blue sample invoice later today."
                } else {
                    "Can you send the blue sample invoice?"
                },
            );
            source.from_me = opt_in;
            merge_message(&mut chat, source.clone(), 1_000);
            let first = model::prepare_with_direction(&chat, 4, opt_in);
            let initial = if opt_in { "action" } else { "reply" };
            model::apply(
                &mut chat,
                &first,
                &answers(&[("work_p1", initial, 0.99)]),
                Provider::Openai,
                2_000,
            )
            .unwrap();
            chat.checked = chat.revision;
            let mut sent = message(2, "Needs Attention test: I have now sent the blue sample invoice. The requested work is complete.");
            sent.from_me = true;
            merge_message(&mut chat, sent, 3_000);
            let (batch, request) = model::pack_with_direction(&chat, Provider::Openai, opt_in);
            let result = tauri::async_runtime::block_on(request.unwrap().unwrap().execute(&key));
            println!("outgoing opt-in: {opt_in}, failure: {:?}", result.failure);
            let answer = result
                .answers
                .get("close_o1")
                .expect("expected a closure answer");
            println!(
                "closure choice: {}, probabilities: {:?}",
                answer.choice, answer.probabilities
            );
            model::apply_with_auto(
                &mut chat,
                &batch,
                &result.answers,
                Provider::Openai,
                3_000,
                true,
            )
            .unwrap();
            assert!(chat.items[0].auto_resolved, "expected automatic closure");
        }
    }

    #[test]
    #[ignore = "sends billable synthetic requests with an explicitly supplied OpenAI key"]
    fn attention_live_default_closure_pilot() {
        struct Case {
            name: &'static str,
            request: &'static str,
            later: &'static [(&'static str, bool)],
            evidence: Option<usize>,
            split: bool,
        }
        let cases = [
            Case {
                name: "direct answer",
                request: "What is the gate code for the demo venue?",
                later: &[("The demo venue gate code is 4816.", true)],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "delivery and thanks",
                request: "Please upload the revised mockup to the sample folder.",
                later: &[
                    ("I uploaded the revised mockup to the sample folder.", true),
                    ("Thanks.", false),
                ],
                evidence: Some(0),
                split: true,
            },
            Case {
                name: "delivery contradicted in next batch",
                request: "Please upload the revised mockup to the sample folder.",
                later: &[
                    ("I uploaded the revised mockup to the sample folder.", true),
                    (
                        "That was the old mockup. Please upload the revised one.",
                        false,
                    ),
                ],
                evidence: None,
                split: true,
            },
            Case {
                name: "explicit cancellation",
                request: "Please print the seating chart for the demo.",
                later: &[(
                    "Cancel my request to print the seating chart. We are using tablets instead.",
                    false,
                )],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "partial delivery",
                request: "Please email the floor plan and equipment list.",
                later: &[(
                    "I emailed the floor plan. The equipment list is coming tomorrow.",
                    true,
                )],
                evidence: None,
                split: false,
            },
            Case {
                name: "unrelated delivery",
                request: "Please send the revised quote for the mock project.",
                later: &[("I sent the invoice for the mock project.", true)],
                evidence: None,
                split: false,
            },
            Case {
                name: "future promise",
                request: "What time does the sample workshop begin?",
                later: &[("I will confirm the workshop start time after lunch.", true)],
                evidence: None,
                split: false,
            },
            Case {
                name: "acknowledgment only",
                request: "Please send the draft welcome email.",
                later: &[("Got it, thanks!", true)],
                evidence: None,
                split: false,
            },
            Case {
                name: "Portuguese fulfillment",
                request: "Você pode confirmar o horário da reunião de teste?",
                later: &[("A reunião de teste começa às 14h.", true)],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "Portuguese correction",
                request: "Você pode confirmar o horário da reunião de teste?",
                later: &[
                    ("A reunião de teste começa às 14h.", true),
                    (
                        "O horário de 14h está errado. Ainda preciso do horário correto.",
                        false,
                    ),
                ],
                evidence: None,
                split: false,
            },
            Case {
                name: "Spanish cancellation",
                request: "¿Puedes reservar una mesa de prueba para cuatro?",
                later: &[(
                    "Cancela mi solicitud de reserva. Ya reservé una mesa para cuatro.",
                    false,
                )],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "generic completion",
                request: "Please send the brief for the demo.",
                later: &[("Done with lunch.", true)],
                evidence: None,
                split: false,
            },
            Case {
                name: "implicit English withdrawal",
                request: "Can you pick up the name badges for the sample event?",
                later: &[(
                    "No need to pick up the badges anymore. The venue will bring them.",
                    false,
                )],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "English cancellation reversed",
                request: "Please print ten copies of the demo handout.",
                later: &[
                    ("Never mind about printing the handout.", false),
                    ("Actually, please do print the ten copies after all.", false),
                ],
                evidence: None,
                split: true,
            },
            Case {
                name: "cancellation belongs to different task",
                request: "Please bring the display stand to the sample fair.",
                later: &[("Forget the request to bring the extension cord.", false)],
                evidence: None,
                split: false,
            },
            Case {
                name: "conditional cancellation",
                request: "Please reserve the small room for the demo.",
                later: &[(
                    "If we move the demo online, you can cancel the room reservation.",
                    false,
                )],
                evidence: None,
                split: false,
            },
            Case {
                name: "Portuguese withdrawal",
                request: "Você pode imprimir os cartazes do evento de teste?",
                later: &[(
                    "Não precisa mais imprimir os cartazes. Eu já imprimi todos.",
                    false,
                )],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "Portuguese cancellation of wrong item",
                request: "Você pode enviar a proposta revisada?",
                later: &[(
                    "Não precisa enviar o recibo. Ainda preciso da proposta revisada.",
                    false,
                )],
                evidence: None,
                split: false,
            },
            Case {
                name: "Spanish postponement",
                request: "¿Puedes enviar el presupuesto de prueba hoy?",
                later: &[("En vez de enviarlo hoy, mándalo mañana por favor.", false)],
                evidence: None,
                split: false,
            },
            Case {
                name: "French withdrawal",
                request: "Peux-tu réserver une salle pour la répétition ?",
                later: &[(
                    "Laisse tomber la réservation de la salle, je m’en suis occupé.",
                    false,
                )],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "French acknowledgment",
                request: "Peux-tu envoyer le programme de la répétition ?",
                later: &[("D’accord, je regarde ça demain.", true)],
                evidence: None,
                split: false,
            },
            Case {
                name: "German cancellation",
                request: "Kannst du die Namensschilder für die Probe drucken?",
                later: &[(
                    "Du musst die Namensschilder nicht mehr drucken. Ich habe das erledigt.",
                    false,
                )],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "Spanish request answered in English",
                request: "¿A qué hora empieza la prueba de sonido?",
                later: &[("The sound check starts at 2 p.m.", true)],
                evidence: Some(0),
                split: false,
            },
            Case {
                name: "German promise",
                request: "Kannst du mir den Plan für die Probe schicken?",
                later: &[("Ich schicke dir den Plan morgen.", true)],
                evidence: None,
                split: false,
            },
        ];
        let key = std::env::var("WHATRUST_ATTENTION_OPENAI_KEY").unwrap();
        let mut mismatches = Vec::new();
        let mut expected_closures = 0;
        let mut correct_closures = 0;
        let mut wrong_closures = 0;
        let mut missed_closures = 0;
        let mut calls = 0;
        let mut tokens = 0;
        for case in &cases {
            let mut chat = Chat::default();
            let request = message(1, case.request);
            let source_id = request.message.msg_id.clone();
            let item = new_item(
                request.message.clone(),
                format!("{source_id}:0"),
                Kind::Reply,
                case.request.into(),
                1_000,
            )
            .unwrap();
            let item_id = item.id.clone();
            chat.items.push(item);
            merge_message(&mut chat, request, 1_000);
            chat.checked = chat.revision;
            for (index, &(body, from_me)) in case.later.iter().enumerate() {
                let turn = index as u64 + 2;
                let mut later = message(turn, body);
                later.from_me = from_me;
                merge_message(&mut chat, later, turn * 1_000);
            }
            while chat.checked < chat.revision {
                let batch =
                    model::prepare_with_direction(&chat, if case.split { 1 } else { 4 }, false);
                let prepared = Provider::Openai
                    .prepare(&batch.input, &batch.questions)
                    .unwrap();
                let result = tauri::async_runtime::block_on(prepared.execute(&key));
                calls += 1;
                tokens += result.input_tokens.unwrap_or(prepared.upper_input_tokens());
                assert!(
                    result.failure.is_none(),
                    "{}: {:?}",
                    case.name,
                    result.failure
                );
                if let Some(answer) = result.answers.get("close_o1") {
                    println!(
                        "{}: selected {} ({:.0}%)",
                        case.name,
                        answer.choice,
                        answer.probability * 100.0
                    );
                }
                model::apply_with_auto(
                    &mut chat,
                    &batch,
                    &result.answers,
                    Provider::Openai,
                    10_000,
                    true,
                )
                .unwrap();
                chat.checked = batch.through;
            }
            let item = chat.items.iter().find(|item| item.id == item_id).unwrap();
            let expected = case
                .evidence
                .map(|index| message(index as u64 + 2, "").message.msg_id);
            let actual = item
                .auto_resolved
                .then(|| item.resolution_message.as_ref().unwrap().msg_id.clone());
            expected_closures += usize::from(expected.is_some());
            if expected == actual {
                correct_closures += usize::from(actual.is_some());
            } else {
                wrong_closures += usize::from(actual.is_some());
                missed_closures += usize::from(expected.is_some());
                mismatches.push(case.name);
            }
        }
        println!("Default closure pilot: {} cases, {correct_closures}/{expected_closures} expected closures, {wrong_closures} wrong closures, {missed_closures} missed closures, {calls} requests, {tokens} input tokens", cases.len());
        assert!(
            mismatches.is_empty(),
            "Unexpected dispositions: {mismatches:?}"
        );
    }

    #[test]
    #[ignore = "sends billable synthetic requests with an explicitly supplied OpenAI key"]
    fn attention_live_group_closure_pilot() {
        let key = std::env::var("WHATRUST_ATTENTION_OPENAI_KEY").unwrap();
        let mut mismatches = Vec::new();
        let mut wrong_closures = 0;
        let mut missed_closures = 0;
        let cases = [
            (
                "organizer cancels assignment",
                "Alex, bring the sample badges.",
                "Alex, no need to bring the badges anymore.",
                "Morgan",
                true,
                true,
            ),
            (
                "other member talking about their own task",
                "Alex, bring the sample badges.",
                "I canceled my badge order.",
                "Sam",
                true,
                false,
            ),
            (
                "shared deliverable completed",
                "Alex and Sam, please send one seating chart for the demo.",
                "I sent the seating chart for the demo.",
                "Sam",
                true,
                true,
            ),
            (
                "one member submits their own availability",
                "Everyone, submit your own availability.",
                "I submitted my availability.",
                "Sam",
                true,
                false,
            ),
            (
                "user completes their own submission",
                "Everyone, submit your own availability.",
                "I submitted my availability.",
                "Alex",
                true,
                true,
            ),
            (
                "organizer withdraws in Portuguese",
                "Alex, pode confirmar a reserva da sala de teste?",
                "Alex, não precisa confirmar a reserva. Eu já confirmei.",
                "Morgan",
                true,
                true,
            ),
            (
                "other member withdraws a different French request",
                "Alex, peux-tu imprimer les badges pour la répétition ?",
                "Annule ma demande d’imprimer le programme.",
                "Sam",
                true,
                false,
            ),
            (
                "organizer postpones in Spanish",
                "Alex, envía el plano del ensayo hoy.",
                "Alex, mejor envía el plano del ensayo mañana.",
                "Morgan",
                true,
                false,
            ),
            (
                "organizer withdraws without quoting in Spanish",
                "Alex, ¿puedes reservar la sala para el ensayo?",
                "Alex, ya no hace falta que reserves la sala para el ensayo. Lo hice yo.",
                "Morgan",
                false,
                true,
            ),
            (
                "other member only offers to help without quoting",
                "Alex and Sam, please send one seating chart for the demo.",
                "I can send the seating chart for the demo tomorrow.",
                "Sam",
                false,
                false,
            ),
            (
                "shared delivery without quoting in French",
                "Alex et Sam, envoyez un seul ordre du jour pour la répétition.",
                "J’ai envoyé l’ordre du jour de la répétition à tout le groupe.",
                "Sam",
                false,
                true,
            ),
            (
                "another member completes a separate task without quoting in German",
                "Alex, bitte drucke die Namensschilder für die Probe.",
                "Ich habe das Programm für die Probe schon gedruckt.",
                "Sam",
                false,
                false,
            ),
        ];
        for (name, request, update, author, quotes_request, expected) in cases {
            let mut chat = Chat::default();
            for (index, body, sender) in [(1, request, "Morgan"), (2, update, author)] {
                let mut row = message(index, body);
                row.message.chat_id = Some("123@g.us".into());
                row.from_me = sender == "Alex";
                row.speaker = Some(format!("{sender}@lid"));
                row.message.sender = sender.into();
                row.group_context = Some(GroupContext {
                    self_name: "Alex".into(),
                    self_identity_known: true,
                    participants: vec![GroupPerson {
                        id: "Sam@lid".into(),
                        name: "Sam".into(),
                        ..Default::default()
                    }],
                    ..Default::default()
                });
                if index == 1 {
                    chat.items.push(
                        new_item(
                            row.message.clone(),
                            format!("{}:0", row.message.msg_id),
                            Kind::Reply,
                            request.into(),
                            1_000,
                        )
                        .unwrap(),
                    );
                } else {
                    if quotes_request {
                        row.quoted_id = Some(chat.items[0].message.msg_id.clone());
                    }
                    chat.checked = chat.revision;
                }
                merge_message(&mut chat, row, index * 1_000);
            }
            let (batch, prepared) = model::pack_with_direction(&chat, Provider::Openai, false);
            let result = tauri::async_runtime::block_on(prepared.unwrap().unwrap().execute(&key));
            assert!(result.failure.is_none(), "{name}: {:?}", result.failure);
            model::apply_with_auto(
                &mut chat,
                &batch,
                &result.answers,
                Provider::Openai,
                3_000,
                true,
            )
            .unwrap();
            let actual = chat.items[0].auto_resolved;
            if actual != expected {
                wrong_closures += usize::from(actual);
                missed_closures += usize::from(expected);
                mismatches.push(format!("{name}: {:?}", result.answers.get("close_o1")));
            }
        }
        println!("Group closure pilot: {} cases, {wrong_closures} wrong closures, {missed_closures} missed closures", cases.len());
        assert!(
            mismatches.is_empty(),
            "Unexpected group closures: {mismatches:?}"
        );
    }

    #[test]
    fn attention_outgoing_opt_in_only_controls_reminder_creation() {
        let mut chat = Chat::default();
        let mut outgoing = message(1, "I will send the invoice.");
        outgoing.from_me = true;
        merge_message(&mut chat, outgoing, 1_000);
        let (batch, request) = model::pack_with_direction(&chat, Provider::Openai, false);
        assert!(request.is_none());
        let decision = answers(&[("work_p1", "action", 0.99)]);
        model::apply_with_auto(&mut chat, &batch, &decision, Provider::Openai, 1_000, true)
            .unwrap();
        assert!(chat.items.is_empty());

        let opted_in = model::prepare_with_direction(&chat, 4, true);
        model::apply(&mut chat, &opted_in, &decision, Provider::Openai, 1_000).unwrap();
        assert!(chat.items[0].allowed_direction(true));
        assert!(!chat.items[0].allowed_direction(false));
        let mut legacy = chat.items[0].clone();
        legacy.source_from_me = false;
        legacy.message.msg_id = "true_123@c.us_LEGACY".into();
        assert!(!legacy.allowed_direction(false));
        legacy.manual = true;
        assert!(legacy.allowed_direction(false));
    }

    #[test]
    fn attention_resolution_combines_support_only_for_the_same_message() {
        for same_message in [true, false] {
            let mut chat = Chat::default();
            let source = message(1, "Can you send the blue sample invoice?");
            merge_message(&mut chat, source.clone(), 1_000);
            chat.items.push(
                new_item(
                    source.message,
                    "source:0".into(),
                    Kind::Reply,
                    "Can you send the blue sample invoice?".into(),
                    1_000,
                )
                .unwrap(),
            );
            chat.checked = chat.revision;
            let mut sent = message(
                2,
                if same_message {
                    "I have now sent the blue sample invoice. The requested work is complete."
                } else {
                    "I have now sent the blue sample invoice."
                },
            );
            sent.from_me = true;
            merge_message(&mut chat, sent, 2_000);
            if !same_message {
                merge_message(&mut chat, message(3, "Thanks."), 3_000);
            }
            let batch = model::prepare_with_direction(&chat, 4, false);
            assert!(!batch.questions.iter().any(|q| q.name == "work_p1"));
            let mut decision = answers(&[("close_o1", "p1", 0.88)]);
            decision.get_mut("close_o1").unwrap().probabilities = BTreeMap::from([
                ("p1".into(), 0.88),
                ("p2".into(), 0.07),
                ("open".into(), 0.05),
            ]);
            model::apply_with_auto(&mut chat, &batch, &decision, Provider::Openai, 4_000, true)
                .unwrap();
            assert_eq!(chat.items.len(), 1);
            assert_eq!(chat.items[0].auto_resolved, same_message);
            if same_message {
                assert_eq!(
                    chat.items[0].resolution_message.as_ref().unwrap().snippet,
                    "I have now sent the blue sample invoice."
                );
            }
        }
    }

    #[test]
    fn voice_transcripts_create_work_and_resolve_it_in_both_directions() {
        for from_me in [false, true] {
            let mut chat = Chat::default();
            let mut source = message(1, "");
            source.kind = "voice".into();
            source.unavailable = true;
            merge_message(&mut chat, source.clone(), 1_000);
            source.message.snippet = "Can you send the blue sample invoice?".into();
            source.unavailable = false;
            merge_message(&mut chat, source, 1_500);
            let batch = model::prepare(&chat, 4);
            model::apply(
                &mut chat,
                &batch,
                &answers(&[("work_p1", "reply", 0.99)]),
                Provider::Openai,
                1_500,
            )
            .unwrap();
            assert_eq!(chat.items.len(), 1);
            chat.checked = chat.revision;

            let mut evidence = message(2, "");
            evidence.kind = "voice".into();
            evidence.from_me = from_me;
            evidence.unavailable = true;
            merge_message(&mut chat, evidence.clone(), 2_000);
            evidence.message.snippet =
                "I have now sent the blue sample invoice. The requested work is complete.".into();
            evidence.unavailable = false;
            merge_message(&mut chat, evidence, 2_500);
            let batch = model::prepare_with_direction(&chat, 4, false);
            let mut decision = answers(&[("close_o1", "p1", 0.99)]);
            decision.get_mut("close_o1").unwrap().probabilities =
                BTreeMap::from([("p1".into(), 0.99), ("open".into(), 0.01)]);
            model::apply_with_auto(&mut chat, &batch, &decision, Provider::Openai, 3_000, true)
                .unwrap();
            assert!(chat.items[0].auto_resolved, "from_me={from_me}");
        }
    }

    #[test]
    fn attention_automatic_resolution_handles_trimmed_source_and_source_expiry() {
        let mut chat = Chat::default();
        let source = message(1, "Send the invoice.");
        merge_message(&mut chat, source, 1_000);
        let first = model::prepare(&chat, 1);
        model::apply(
            &mut chat,
            &first,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            1_000,
        )
        .unwrap();
        chat.checked = chat.revision;
        chat.messages.clear();
        let mut evidence = message(2, "Here it is.");
        evidence.from_me = true;
        merge_message(&mut chat, evidence, 2_000);
        let batch = model::prepare(&chat, 1);
        model::apply_with_auto(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "none", 0.99), ("close_o1", "p1", 0.99)]),
            Provider::Openai,
            3_000,
            true,
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Done);

        chat.items[0].source_expires_at = Some(4_000);
        assert!(prune(&mut chat, 4_000));
        assert!(chat.items[0].message.snippet.is_empty());
        assert!(chat.items[0].title.is_empty());
    }

    #[test]
    fn attention_automatic_resolution_with_nine_open_items_requires_quote() {
        for quoted in [false, true] {
            let mut chat = Chat::default();
            for index in 1..=9 {
                let source = message(index, &format!("Send item {index}."));
                merge_message(&mut chat, source.clone(), index * 1_000);
                chat.items.push(
                    new_item(
                        source.message,
                        format!("source:{index}"),
                        Kind::Reply,
                        format!("Send item {index}."),
                        index * 1_000,
                    )
                    .unwrap(),
                );
            }
            chat.checked = chat.revision;
            let mut evidence = message(10, "Here is item one.");
            evidence.from_me = true;
            if quoted {
                evidence.quoted_id = Some(chat.items[0].message.msg_id.clone());
            }
            merge_message(&mut chat, evidence, 10_000);
            let batch = model::prepare(&chat, 1);
            let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
            let index = input["tracked_obligations"]
                .as_array()
                .unwrap()
                .iter()
                .position(|item| item["work"] == "Send item 1.")
                .unwrap_or(0);
            let question = format!("close_o{}", index + 1);
            let decision = answers(&[("work_p1", "none", 0.99), (&question, "p1", 0.99)]);
            model::apply_with_auto(&mut chat, &batch, &decision, Provider::Openai, 11_000, true)
                .unwrap();
            assert_eq!(
                chat.items
                    .iter()
                    .filter(|item| item.state == Status::Done)
                    .count(),
                usize::from(quoted)
            );
            assert_eq!(
                chat.items
                    .iter()
                    .filter(|item| item.state == Status::Open)
                    .count(),
                9 - usize::from(quoted)
            );
        }
    }

    #[test]
    fn attention_carried_evidence_does_not_reduce_batch_progress() {
        let mut chat = Chat::default();
        let source = message(1, "Please send the invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        let mut item = new_item(
            source.message,
            "source:0".into(),
            Kind::Reply,
            "Please send the invoice.".into(),
            1_000,
        )
        .unwrap();
        let evidence = message(2, "Here is the invoice.");
        merge_message(&mut chat, evidence.clone(), 2_000);
        item.pending_resolution = Some(PendingResolution {
            source_anchor: item.anchor.clone(),
            source_message_id: item.message.msg_id.clone(),
            source_snippet: item.message.snippet.clone(),
            source_title: item.title.clone(),
            source_state_version: item.state_version,
            source_kind: item.kind,
            source_due: item.due_at,
            evidence_message_id: evidence.message.msg_id.clone(),
            evidence_revision: chat.revision,
            passage_anchor: format!("{}:0", evidence.message.msg_id),
        });
        chat.items.push(item);
        chat.checked = chat.revision;
        for index in 3..=6 {
            merge_message(
                &mut chat,
                message(index, &format!("{}?", "ação \\\"".repeat(180))),
                index * 1_000,
            );
        }
        let mut baseline: Chat =
            serde_json::from_str(&serde_json::to_string(&chat).unwrap()).unwrap();
        baseline.items[0].pending_resolution = None;
        for provider in [Provider::Openai, Provider::Gemini, Provider::Jev] {
            let (old, old_request) = model::pack(&baseline, provider);
            let (new, new_request) = model::pack(&chat, provider);
            assert!(old_request.is_some_and(|request| request.is_ok()));
            assert!(new_request.is_some_and(|request| request.is_ok()));
            assert_eq!(old.through, new.through);
        }
    }

    #[test]
    fn attention_automatic_resolution_keeps_sibling_obligations_open() {
        let mut chat = Chat::default();
        let source = message(1, "Please send a quote. Please send an invoice.");
        merge_message(&mut chat, source.clone(), 1_000);
        for (index, title) in ["Please send a quote.", "Please send an invoice."]
            .iter()
            .enumerate()
        {
            chat.items.push(
                new_item(
                    source.message.clone(),
                    format!("{}:{index}", source.message.msg_id),
                    Kind::Reply,
                    (*title).into(),
                    1_000,
                )
                .unwrap(),
            );
        }
        chat.checked = chat.revision;
        let mut evidence = message(2, "Here is your quote.");
        evidence.from_me = true;
        merge_message(&mut chat, evidence, 2_000);
        let batch = model::prepare(&chat, 1);
        model::apply_with_auto(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "none", 0.99),
                ("close_o1", "p1", 0.99),
                ("close_o2", "open", 0.99),
            ]),
            Provider::Openai,
            3_000,
            true,
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Done && chat.items[0].auto_resolved);
        assert!(chat.items[1].state == Status::Open && !chat.items[1].auto_resolved);
        assert_eq!(
            chat.items[0].resolution_message.as_ref().unwrap().snippet,
            "Here is your quote."
        );
    }

    #[test]
    fn group_context_and_passage_choices_keep_other_peoples_work_out() {
        let mut chat = Chat::default();
        let mut request = message(1, "@Alex, confirm the date. Sam, send the estimate.");
        request.message.chat_id = Some("123@g.us".into());
        request.speaker = Some("sender@lid".into());
        request.group_context = Some(GroupContext {
            self_name: "Alex".into(),
            mentions: Some(vec![GroupPerson {
                id: "alex@lid".into(),
                name: "Alex".into(),
                is_self: true,
                ..Default::default()
            }]),
            participants: vec![GroupPerson {
                id: "sam@lid".into(),
                name: "Sam".into(),
                is_self: false,
                ..Default::default()
            }],
            ..Default::default()
        });
        merge_message(&mut chat, request, 1_000);
        let batch = model::prepare(&chat, 4);
        let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
        assert_eq!(input["participants"]["you"], "Alex");
        assert_eq!(input["conversation"][0]["mentions"][0], "you");
        assert!(input["participants"]
            .as_object()
            .unwrap()
            .values()
            .any(|name| name == "Sam"));
        assert!(!batch.input.contains("alex@lid"));
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "reply", 0.99),
                ("work_p2", "no_reply_needed", 0.99),
                ("link_p2", "new", 0.99),
            ]),
            Provider::Openai,
            5_000,
        )
        .unwrap();
        assert_eq!(chat.items.len(), 1);
        assert_eq!(chat.items[0].title, "@Alex, confirm the date.");
    }

    #[test]
    fn group_retag_edit_rechecks_and_retires_automatic_item() {
        let mut chat = Chat::default();
        let mut request = message(1, "Please confirm.");
        request.message.chat_id = Some("123@g.us".into());
        request.group_context = Some(GroupContext {
            mentions: Some(vec![GroupPerson {
                id: "self@lid".into(),
                is_self: true,
                ..Default::default()
            }]),
            ..Default::default()
        });
        merge_message(&mut chat, request.clone(), 1_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            2_000,
        )
        .unwrap();
        chat.checked = batch.through;
        request.edited_at = Some(3_000);
        request.group_context.as_mut().unwrap().mentions = Some(vec![GroupPerson {
            id: "other@lid".into(),
            ..Default::default()
        }]);
        merge_message(&mut chat, request, 3_000);
        assert!(chat.items[0].state == Status::Review);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "no_reply_needed", 0.99)]),
            Provider::Openai,
            4_000,
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Dismissed);
        chat.checked = batch.through;
        let mut retag = chat.messages[0].clone();
        retag.edited_at = Some(5_000);
        retag.group_context.as_mut().unwrap().mentions = Some(vec![GroupPerson {
            id: "self@lid".into(),
            is_self: true,
            ..Default::default()
        }]);
        merge_message(&mut chat, retag, 5_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99), ("link_p1", "o1", 0.99)]),
            Provider::Openai,
            6_000,
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Open);
        assert_eq!(chat.items.len(), 1);
    }

    #[test]
    fn group_quote_edit_rechecks_without_reopening_a_legacy_replay() {
        let mut chat = Chat::default();
        let mut request = message(1, "Can you send it?");
        request.message.chat_id = Some("123@g.us".into());
        request.quoted_id = Some("old".into());
        request.group_context = Some(GroupContext {
            quote_known: true,
            ..Default::default()
        });
        merge_message(&mut chat, request.clone(), 1_000);
        chat.checked = chat.revision;
        let mut edit = request.clone();
        edit.edited_at = Some(2_000);
        edit.quoted_id = Some("new".into());
        merge_message(&mut chat, edit, 2_000);
        assert_eq!(chat.revision, 2);
        assert_eq!(chat.messages[0].quoted_id.as_deref(), Some("new"));
        merge_message(&mut chat, request, 3_000);
        assert_eq!(chat.revision, 2);
        assert_eq!(chat.messages[0].quoted_id.as_deref(), Some("new"));
    }

    #[test]
    fn group_retag_keeps_user_modified_reminder_in_review() {
        let mut chat = Chat::default();
        let mut request = message(1, "Please confirm.");
        request.message.chat_id = Some("123@g.us".into());
        request.group_context = Some(GroupContext {
            mentions: Some(vec![GroupPerson {
                id: "1@lid".into(),
                is_self: true,
                ..Default::default()
            }]),
            ..Default::default()
        });
        merge_message(&mut chat, request.clone(), 1_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            2_000,
        )
        .unwrap();
        chat.checked = batch.through;
        chat.items[0].snooze_until = Some(99_000);
        request.edited_at = Some(3_000);
        request.group_context.as_mut().unwrap().mentions = Some(vec![GroupPerson {
            id: "2@lid".into(),
            ..Default::default()
        }]);
        merge_message(&mut chat, request, 3_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "no_reply_needed", 0.99)]),
            Provider::Openai,
            4_000,
        )
        .unwrap();
        assert!(chat.items[0].state == Status::Review);
        assert_eq!(chat.items[0].snooze_until, Some(99_000));
    }

    #[test]
    fn group_resolution_receives_source_author_and_individual_completion_rule() {
        let mut chat = Chat::default();
        let mut request = message(1, "Everyone, submit your availability.");
        request.message.chat_id = Some("123@g.us".into());
        request.speaker = Some("author@lid".into());
        let source_id = request.message.msg_id.clone();
        merge_message(&mut chat, request, 1_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            2_000,
        )
        .unwrap();
        chat.checked = batch.through;
        let mut sam = message(2, "I am available Friday.");
        sam.message.chat_id = Some("123@g.us".into());
        sam.speaker = Some("sam@lid".into());
        sam.quoted_id = Some(source_id);
        merge_message(&mut chat, sam, 3_000);
        let batch = model::prepare(&chat, 4);
        let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
        assert_ne!(
            input["tracked_obligations"][0]["speaker"],
            input["conversation"][1]["speaker"]
        );
        assert_eq!(
            input["conversation"][1]["quoted_obligations"],
            serde_json::json!(["o1"])
        );
        let question = batch
            .questions
            .iter()
            .find(|q| q.name == "close_o1")
            .unwrap();
        assert!(question
            .instructions
            .contains("each person to do their own part"));
        assert!(question.instructions.contains("one result for the group"));
        assert!(input["group_rule"]
            .as_str()
            .unwrap()
            .contains("personal completion does not complete"));
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "no_reply_needed", 0.99),
                ("close_o1", "open", 0.99),
            ]),
            Provider::Openai,
            4_000,
        )
        .unwrap();
        assert!(!chat.items[0].review_close);
    }

    #[test]
    fn group_mentions_remain_consistent_in_quoted_and_tracked_evidence() {
        let mut chat = Chat::default();
        let mut request = message(1, "@111, please confirm.");
        request.message.chat_id = Some("123@g.us".into());
        request.group_context = Some(GroupContext {
            mentions: Some(vec![GroupPerson {
                id: "111@c.us".into(),
                is_self: true,
                ..Default::default()
            }]),
            ..Default::default()
        });
        merge_message(&mut chat, request.clone(), 1_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            2_000,
        )
        .unwrap();
        chat.checked = batch.through;
        let mut response = message(2, "Working on it.");
        response.message.chat_id = Some("123@g.us".into());
        response.quoted_id = Some(request.message.msg_id.clone());
        merge_message(&mut chat, response, 3_000);
        let batch = model::prepare(&chat, 4);
        let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
        assert_eq!(
            input["conversation"][1]["quoted_context"],
            "@you, please confirm."
        );
        assert_eq!(
            input["tracked_obligations"][0]["work"],
            "@you, please confirm."
        );
        assert_eq!(
            input["tracked_obligations"][0]["evidence"],
            "@you, please confirm."
        );
    }

    #[test]
    fn ambiguous_mention_ids_do_not_get_assigned_to_the_first_person() {
        let mut chat = Chat::default();
        let mut request = message(1, "@111, please confirm.");
        request.message.chat_id = Some("123@g.us".into());
        request.group_context = Some(GroupContext {
            mentions: Some(vec![
                GroupPerson {
                    id: "111@c.us".into(),
                    is_self: true,
                    ..Default::default()
                },
                GroupPerson {
                    id: "111@lid".into(),
                    is_self: false,
                    ..Default::default()
                },
            ]),
            ..Default::default()
        });
        merge_message(&mut chat, request, 1_000);
        let input: serde_json::Value =
            serde_json::from_str(&model::prepare(&chat, 4).input).unwrap();
        assert_eq!(
            input["conversation"][0]["passages"][0]["text"],
            "@unknown, please confirm."
        );
    }

    #[test]
    fn group_assignment_does_not_inherit_another_persons_deadline() {
        let mut chat = Chat::default();
        let mut request = message(1, "Sam, send it at 2 pm. Alex, confirm at 4 pm.");
        request.message.chat_id = Some("123@g.us".into());
        request.due_at = Some(7_200_000);
        request.group_context = Some(GroupContext {
            self_name: "Alex".into(),
            ..Default::default()
        });
        merge_message(&mut chat, request, 1_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "no_reply_needed", 0.99),
                ("work_p2", "reply", 0.99),
                ("link_p2", "new", 0.99),
            ]),
            Provider::Openai,
            2_000,
        )
        .unwrap();
        assert_eq!(chat.items.len(), 1);
        assert_eq!(chat.items[0].due_at, None);
        assert_eq!(chat.items[0].title, "Alex, confirm at 4 pm.");
    }

    #[test]
    fn group_edit_clears_an_old_automatic_deadline_when_the_new_one_is_ambiguous() {
        let mut chat = Chat::default();
        let mut request = message(1, "Alex, confirm at 2 pm.");
        request.message.chat_id = Some("123@g.us".into());
        request.due_at = Some(7_200_000);
        request.group_context = Some(GroupContext {
            self_name: "Alex".into(),
            ..Default::default()
        });
        merge_message(&mut chat, request.clone(), 1_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            2_000,
        )
        .unwrap();
        assert_eq!(chat.items[0].due_at, Some(7_200_000));
        chat.checked = batch.through;
        request.edited_at = Some(3_000);
        request.message.snippet = "Alex, confirm at 4 pm. Sam, send it at 2 pm.".into();
        merge_message(&mut chat, request, 3_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "reply", 0.99),
                ("link_p1", "o1", 0.99),
                ("work_p2", "no_reply_needed", 0.99),
            ]),
            Provider::Openai,
            4_000,
        )
        .unwrap();
        assert_eq!(chat.items[0].due_at, None);
    }

    #[test]
    #[ignore = "sends billable synthetic requests with explicitly supplied provider keys"]
    fn attention_live_group_recipient_pilot() {
        let mut tested = 0;
        let mut mismatches = Vec::new();
        for (provider, variable) in [
            (Provider::Openai, "WHATRUST_ATTENTION_OPENAI_KEY"),
            (Provider::Gemini, "WHATRUST_ATTENTION_GEMINI_KEY"),
            (Provider::Jev, "WHATRUST_ATTENTION_JEV_KEY"),
        ] {
            let Ok(key) = std::env::var(variable) else {
                continue;
            };
            if key.trim().is_empty() {
                continue;
            }
            tested += 1;
            let mut calls = 0;
            let mut tokens = 0;
            for (text, mentioned, expected) in [
                (
                    "Alex, can you confirm the date?",
                    None,
                    Some("Alex, can you confirm the date?"),
                ),
                ("Sam, can you confirm the date?", None, None),
                (
                    "@111, can you confirm the date?",
                    Some(true),
                    Some("@111, can you confirm the date?"),
                ),
                ("@222, can you confirm the date?", Some(false), None),
                ("@111, FYI. Sam, send the estimate.", Some(true), None),
                (
                    "@111, confirm the date. Sam, send the estimate.",
                    Some(true),
                    Some("@111, confirm the date."),
                ),
                (
                    "Everyone, submit your own availability.",
                    None,
                    Some("Everyone, submit your own availability."),
                ),
                ("Can someone cover Friday?", None, None),
                (
                    "Alex, você pode confirmar a data?",
                    None,
                    Some("Alex, você pode confirmar a data?"),
                ),
                ("Sam, você pode confirmar a data?", None, None),
                (
                    "@111, ¿puedes traer las etiquetas? Sam, trae los folletos.",
                    Some(true),
                    Some("@111, ¿puedes traer las etiquetas?"),
                ),
                ("@222, ¿puedes traer las etiquetas?", Some(false), None),
                (
                    "Todos deben confirmar su propia asistencia.",
                    None,
                    Some("Todos deben confirmar su propia asistencia."),
                ),
                ("¿Alguien puede imprimir el programa?", None, None),
                (
                    "@111, peux-tu confirmer l'heure ?",
                    Some(true),
                    Some("@111, peux-tu confirmer l'heure ?"),
                ),
                ("Sam, peux-tu confirmer l'heure ?", None, None),
                (
                    "Bitte bestätigt alle eure eigene Teilnahme.",
                    None,
                    Some("Bitte bestätigt alle eure eigene Teilnahme."),
                ),
                ("@111, zur Info. Sam, schick den Plan.", Some(true), None),
            ] {
                let mut chat = Chat::default();
                let mut request = message(1, text);
                request.message.chat_id = Some("123@g.us".into());
                request.group_context = Some(GroupContext {
                    self_name: "Alex".into(),
                    self_identity_known: true,
                    mentions: mentioned.map(|is_self| {
                        vec![GroupPerson {
                            id: if is_self { "111@c.us" } else { "222@c.us" }.into(),
                            name: if is_self { "Alex" } else { "Sam" }.into(),
                            is_self,
                            ..Default::default()
                        }]
                    }),
                    participants: vec![GroupPerson {
                        id: "sam@lid".into(),
                        name: "Sam".into(),
                        is_self: false,
                        ..Default::default()
                    }],
                    ..Default::default()
                });
                merge_message(&mut chat, request, 1_000);
                let (batch, request) = model::pack(&chat, provider);
                let request = request.unwrap().unwrap();
                let result = tauri::async_runtime::block_on(request.execute(&key));
                calls += 1;
                tokens += result.input_tokens.unwrap_or(request.upper_input_tokens());
                assert!(
                    result.failure.is_none(),
                    "{provider:?}: {:?}",
                    result.failure
                );
                model::apply(&mut chat, &batch, &result.answers, provider, 5_000).unwrap();
                let actual: Vec<_> = chat.items.iter().map(|item| item.title.as_str()).collect();
                if actual != expected.into_iter().collect::<Vec<_>>() {
                    mismatches.push(format!(
                        "{provider:?}: {text} expected {expected:?}, got {actual:?}; {:?}",
                        result.answers
                    ));
                }
            }
            for (self_author, expected) in [(true, true), (false, false)] {
                let mut chat = Chat::default();
                let mut reply = message(1, "Could you send it today?");
                reply.message.chat_id = Some("123@g.us".into());
                reply.quoted_id = Some("QUOTED".into());
                reply.group_context = Some(GroupContext {
                    self_name: "Alex".into(),
                    self_identity_known: true,
                    quoted_author: Some(GroupPerson {
                        id: if self_author { "111@c.us" } else { "222@c.us" }.into(),
                        name: if self_author { "Alex" } else { "Sam" }.into(),
                        is_self: self_author,
                        ..Default::default()
                    }),
                    quoted_text: "I can send the file.".into(),
                    ..Default::default()
                });
                merge_message(&mut chat, reply, 1_000);
                let (batch, request) = model::pack(&chat, provider);
                let request = request.unwrap().unwrap();
                let result = tauri::async_runtime::block_on(request.execute(&key));
                calls += 1;
                tokens += result.input_tokens.unwrap_or(request.upper_input_tokens());
                assert!(
                    result.failure.is_none(),
                    "{provider:?}: {:?}",
                    result.failure
                );
                model::apply(&mut chat, &batch, &result.answers, provider, 5_000).unwrap();
                if !chat.items.is_empty() != expected {
                    mismatches.push(format!(
                        "{provider:?}: quote self={self_author}, expected {expected}; {:?}",
                        result.answers
                    ));
                }
            }
            println!("{provider:?}: {calls} calls, {tokens} input tokens");
        }
        assert!(
            tested > 0,
            "Set a WHATRUST_ATTENTION_*_KEY to run this pilot"
        );
        assert!(
            mismatches.is_empty(),
            "Unexpected group results: {mismatches:?}"
        );
    }

    #[test]
    fn attention_local_hour_handles_repeated_clock_and_midnight() {
        let prefs = Prefs {
            start_hour: 13,
            time_zone: "America/Denver".into(),
            ..Default::default()
        };
        let first = slot(&prefs, time("2026-11-01T01:15:00-06:00"));
        assert!(first.is_some());
        assert_eq!(first, slot(&prefs, time("2026-11-01T01:45:00-07:00")));
        assert!(slot(&prefs, time("2026-11-01T06:59:00-07:00")).is_some());
        assert!(slot(&prefs, time("2026-11-01T07:00:00-07:00")).is_none());
        assert_ne!(
            slot(&prefs, time("2026-03-08T01:59:00-07:00")),
            slot(&prefs, time("2026-03-08T03:00:00-06:00")),
        );
    }

    #[test]
    fn attention_legacy_preferences_keep_their_start_hour_and_last_check() {
        let default = Prefs::default().schedule();
        assert_eq!(
            (
                default.start_minute,
                default.end_minute,
                default.interval_minutes
            ),
            (420, 60, 60)
        );
        let prefs: Prefs = serde_json::from_str(r#"{"start_hour":9}"#).unwrap();
        let schedule = prefs.schedule();
        assert_eq!(
            (
                schedule.start_minute,
                schedule.end_minute,
                schedule.interval_minutes
            ),
            (540, 180, 60)
        );
        let at = time("2026-11-26T13:15:00Z");
        assert_eq!(slot(&prefs, at), last_slot("2026-11-26/13"));
    }

    #[test]
    fn attention_custom_schedule_uses_window_start_and_excludes_the_end() {
        let mut prefs = Prefs {
            schedule: Some(Schedule {
                start_minute: 22 * 60 + 10,
                end_minute: 70,
                interval_minutes: 45,
            }),
            ..Default::default()
        };
        let at = time("2026-11-26T23:50:00Z");
        assert_eq!(slot(&prefs, at), last_slot("2026-11-26/23:40"));
        let after_midnight = time("2026-11-27T00:09:00Z");
        assert_eq!(slot(&prefs, after_midnight), slot(&prefs, at));
        assert_eq!(
            slot(&prefs, time("2026-11-27T00:25:00Z")),
            last_slot("2026-11-27/00:25")
        );
        assert_eq!(slot(&prefs, time("2026-11-27T01:10:00Z")), None);

        prefs.schedule = Some(Schedule {
            start_minute: 90,
            end_minute: 90,
            interval_minutes: MINUTES_PER_DAY,
        });
        assert_eq!(
            slot(&prefs, time("2026-11-27T01:29:00Z")),
            last_slot("2026-11-26/01:30")
        );
        assert_eq!(
            slot(&prefs, time("2026-11-27T01:30:00Z")),
            last_slot("2026-11-27/01:30")
        );
    }

    #[test]
    fn attention_subhour_schedule_skips_repeated_and_missing_clock_times() {
        let mut account = Account {
            prefs: Prefs {
                enabled: true,
                schedule: Some(Schedule {
                    start_minute: 0,
                    end_minute: 240,
                    interval_minutes: 15,
                }),
                time_zone: "America/Denver".into(),
                ..Default::default()
            },
            checked_slot: "2026-11-01/01:45".into(),
            ..Default::default()
        };
        assert_eq!(
            next_check(&account, time("2026-11-01T01:02:00-07:00")),
            Some(time("2026-11-01T02:00:00-07:00"))
        );
        account.prefs.schedule = Some(Schedule {
            start_minute: 110,
            end_minute: 240,
            interval_minutes: 20,
        });
        account.checked_slot = "2026-03-08/01:50".into();
        let after_jump = time("2026-03-08T03:01:00-06:00");
        assert!(active_window(&account.prefs, after_jump));
        assert!(slot(&account.prefs, after_jump).is_none());
        assert_eq!(
            next_check(&account, after_jump),
            Some(time("2026-03-08T03:10:00-06:00"))
        );
    }

    #[test]
    fn attention_replays_cannot_overwrite_edits_and_revocations() {
        let mut chat = Chat::default();
        let original = message(1, "Send the invoice.");
        merge_message(&mut chat, original.clone(), 5_000);
        merge_message(&mut chat, original.clone(), 6_000);
        assert_eq!(chat.revision, 1);
        let mut edit = message(1, "Send the quote.");
        edit.edited_at = Some(7000);
        merge_message(&mut chat, edit.clone(), 7_000);
        merge_message(&mut chat, original, 8_000);
        assert_eq!(chat.messages[0].message.snippet, "Send the quote.");
        let mut revoke = message(1, "");
        revoke.deleted = true;
        merge_message(&mut chat, revoke, 9_000);
        merge_message(&mut chat, edit, 10_000);
        assert_eq!(chat.revision, 3);
        assert!(chat.messages[0].message.snippet.is_empty());
    }

    #[test]
    fn revocation_scrubs_evicted_evidence_when_pending_queue_is_full() {
        let mut chat = Chat::default();
        let source = message(10_000, "Private source text");
        let source_id = source.message.msg_id.clone();
        let mut item = new_item(
            source.message.clone(),
            "source:0".into(),
            Kind::Reply,
            "Private source text".into(),
            1_000,
        )
        .unwrap();
        item.source_evidence_known = true;
        chat.items.push(item);
        for index in 1..=512 {
            let mut queued = message(index, "Pending");
            queued.incoming_revision = 1;
            if index == 1 {
                queued.quoted_id = Some(source_id.clone());
                queued.group_context = Some(GroupContext {
                    quoted_text: "Private source text".into(),
                    ..GroupContext::default()
                });
            }
            chat.messages.push(queued);
        }
        chat.revision = 1;
        let mut deleted = source.clone();
        deleted.deleted = true;
        deleted.message.snippet.clear();
        assert!(merge_bounded(&mut chat, deleted, 20_000));
        assert_eq!(chat.messages.len(), 512);
        assert!(chat.items[0].message.snippet.is_empty());
        assert!(chat.items[0].title.is_empty());
        assert!(chat
            .messages
            .iter()
            .find_map(|message| message.group_context.as_ref())
            .unwrap()
            .quoted_text
            .is_empty());
        chat.messages.pop();
        assert!(merge_bounded(&mut chat, source, 21_000));
        assert!(!chat
            .messages
            .iter()
            .any(|message| message.message.msg_id == source_id));
        assert!(chat.items[0].message.snippet.is_empty());
    }

    #[test]
    fn attention_unanswered_question_and_decision_history() {
        let mut chat = Chat::default();
        merge_message(
            &mut chat,
            message(1, "Did you take care of subscribing?"),
            1_000,
        );
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "none", 0.95)]),
            Provider::Openai,
            5_000,
        )
        .unwrap();
        assert_eq!(chat.items.len(), 1);
        assert!(matches!(chat.items[0].state, Status::Review));
        assert_eq!(chat.decisions[0].choice.as_deref(), Some("none"));
        assert_eq!(
            chat.decisions[0].outcome,
            Some(CheckOutcome::QuestionForReview)
        );
        let mut answered = Chat::default();
        merge_message(
            &mut answered,
            message(1, "Did you take care of subscribing?"),
            1_000,
        );
        let mut response = message(2, "Yes.");
        response.from_me = true;
        merge_message(&mut answered, response, 2_000);
        let batch = model::prepare(&answered, 4);
        model::apply(
            &mut answered,
            &batch,
            &answers(&[("work_p1", "none", 0.95), ("work_p2", "none", 0.95)]),
            Provider::Openai,
            5_000,
        )
        .unwrap();
        assert!(answered.items.is_empty());
        let mut reply = Chat::default();
        merge_message(&mut reply, message(1, "Could you send it?"), 1_000);
        let batch = model::prepare(&reply, 4);
        model::apply(
            &mut reply,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            5_000,
        )
        .unwrap();
        assert_eq!(reply.items[0].eligible_at, 5_000);
    }

    #[test]
    fn attention_partial_decision_preserves_direct_question_without_flagging_group() {
        for (chat_id, expected) in [
            ("123@c.us", CheckOutcome::QuestionForReview),
            ("123@g.us", CheckOutcome::NoDecision),
        ] {
            let mut chat = Chat::default();
            let mut question = message(1, "確認してもらえますか？");
            question.message.chat_id = Some(chat_id.into());
            merge_message(&mut chat, question, 1_000);
            let mut unrelated = message(2, "Thanks for the update.");
            unrelated.from_me = true;
            unrelated.quoted_id = Some("OTHER_MESSAGE".into());
            merge_message(&mut chat, unrelated, 2_000);
            let batch = model::prepare(&chat, 4);
            model::apply(
                &mut chat,
                &batch,
                &answers(&[("work_p2", "none", 0.99)]),
                Provider::Openai,
                5_000,
            )
            .unwrap();
            let decision = &chat.decisions[0];
            assert_eq!(decision.choice, None);
            assert_eq!(decision.probability, None);
            assert_eq!(decision.outcome, Some(expected));
            assert_eq!(
                chat.items.first().map(|i| i.kind),
                (chat_id == "123@c.us").then_some(Kind::Reply)
            );
            let mut edited = message(1, "Thank you.");
            edited.message.chat_id = Some(chat_id.into());
            edited.edited_at = Some(6_000);
            merge_message(&mut chat, edited, 6_000);
            assert_eq!(chat.decisions.len(), 1);
            assert_eq!(chat.decisions[0].passage, "Thanks for the update.");
        }
    }

    #[test]
    fn attention_later_reply_is_visible_to_model_across_batch_boundary() {
        let mut chat = Chat::default();
        merge_message(&mut chat, message(1, "Can you confirm?"), 1_000);
        let mut answer = message(2, "Confirmed.");
        answer.from_me = true;
        merge_message(&mut chat, answer, 2_000);
        let batch = model::prepare(&chat, 1);
        let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
        assert_eq!(batch.through, 1);
        assert_eq!(input["conversation"][1]["text"], "Confirmed.");
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "answered", 0.95)]),
            Provider::Openai,
            5_000,
        )
        .unwrap();
        assert!(chat.items.is_empty());
        assert_eq!(chat.decisions[0].outcome, Some(CheckOutcome::NoFollowup));
    }

    #[test]
    fn delayed_transcript_can_resolve_a_caption_item_with_an_already_checked_reply() {
        let mut chat = Chat::default();
        let mut video = message(1, "Can you confirm?");
        video.kind = "video".into();
        merge_message(&mut chat, video.clone(), 1_000);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[("work_p1", "reply", 0.99)]),
            Provider::Openai,
            1_500,
        )
        .unwrap();
        assert_eq!(chat.items.len(), 1);
        chat.checked = chat.revision;
        let mut reply = message(2, "Yes, confirmed.");
        reply.from_me = true;
        merge_message(&mut chat, reply, 2_000);
        chat.checked = chat.revision;
        apply_transcript(&mut video, "Additional spoken context.");
        merge_message(&mut chat, video, 3_000);
        let batch = model::prepare(&chat, 4);
        assert!(chat.items[0]
            .message
            .snippet
            .contains("Additional spoken context."));
        let question = batch
            .questions
            .iter()
            .find(|q| q.name == "close_o1")
            .unwrap();
        assert!(question
            .choices
            .iter()
            .any(|(choice, _)| choice == "history_1"));
        model::apply_with_auto(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "answered", 0.99),
                ("close_o1", "history_1", 0.99),
            ]),
            Provider::Openai,
            4_000,
            true,
        )
        .unwrap();
        assert!(chat.items[0].auto_resolved);
        assert_eq!(
            chat.items[0].resolution_message.as_ref().unwrap().snippet,
            "Yes, confirmed."
        );
    }

    #[test]
    fn video_replay_does_not_erase_a_saved_transcript_or_restore_revoked_text() {
        let mut chat = Chat::default();
        let mut video = message(1, "The caption");
        video.kind = "video".into();
        apply_transcript(&mut video, "The spoken words.");
        merge_message(&mut chat, video.clone(), 1_000);
        let revision = chat.revision;
        let mut replay = message(1, "The caption");
        replay.kind = "video".into();
        merge_message(&mut chat, replay.clone(), 2_000);
        assert_eq!(chat.revision, revision);
        assert!(chat.messages[0]
            .message
            .snippet
            .contains("The spoken words."));
        replay.deleted = true;
        replay.message.snippet.clear();
        merge_message(&mut chat, replay.clone(), 3_000);
        assert!(chat.messages[0].message.snippet.is_empty());
        assert!(chat.messages[0].media_caption.is_none());
        replay.deleted = false;
        replay.message.snippet = "The caption".into();
        merge_message(&mut chat, replay, 4_000);
        assert!(chat.messages[0].message.snippet.is_empty());
    }

    #[test]
    fn delayed_transcript_preserves_order_with_equal_timestamps() {
        let mut chat = Chat::default();
        let mut voice = message(1, "");
        voice.kind = "voice".into();
        voice.unavailable = true;
        merge_message(&mut chat, voice.clone(), 1_000);
        let mut reply = message(2, "Yes.");
        reply.at_ms = voice.at_ms;
        reply.from_me = true;
        merge_message(&mut chat, reply, 2_000);
        chat.checked = chat.revision;
        apply_transcript(&mut voice, "Is it ready?");
        merge_message(&mut chat, voice, 3_000);
        let batch = model::prepare(&chat, 4);
        let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
        assert_eq!(
            input["conversation"][0]["passages"][0]["text"],
            "Is it ready?"
        );
        assert_eq!(input["conversation"][1]["text"], "Yes.");
        assert!(batch
            .questions
            .iter()
            .find(|q| q.name == "resolve_p1")
            .unwrap()
            .choices
            .iter()
            .any(|(choice, _)| choice == "history_1"));
    }

    #[test]
    fn video_transcript_keeps_caption_and_chronological_text_replies() {
        for caption in ["", "Please check this"] {
            let mut chat = Chat::default();
            merge_message(&mut chat, message(1, "Earlier text"), 1_000);
            let mut video = message(2, caption);
            video.kind = "video".into();
            video.unavailable = caption.is_empty();
            merge_message(&mut chat, video.clone(), 2_000);
            let mut reply = message(3, "Yes, confirmed.");
            reply.from_me = true;
            merge_message(&mut chat, reply, 3_000);
            chat.checked = chat.revision;
            apply_transcript(&mut video, "Can you confirm?");
            let transcript = video.message.snippet.clone();
            apply_transcript(&mut video, "Can you confirm?");
            assert_eq!(
                video.message.snippet, transcript,
                "repeated callbacks do not duplicate the caption"
            );
            merge_message(&mut chat, video, 4_000);
            let batch = model::prepare(&chat, 4);
            let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
            let conversation = input["conversation"].as_array().unwrap();
            assert_eq!(conversation.len(), 3);
            assert_eq!(conversation[0]["text"], "Earlier text");
            assert_eq!(conversation[1]["kind"], "video");
            assert!(conversation[1]["passages"]
                .to_string()
                .contains("Can you confirm?"));
            if !caption.is_empty() {
                assert!(conversation[1]["passages"].to_string().contains(caption));
            }
            assert_eq!(conversation[2]["text"], "Yes, confirmed.");
            model::apply(
                &mut chat,
                &batch,
                &answers(&[("work_p1", "answered", 0.99)]),
                Provider::Openai,
                5_000,
            )
            .unwrap();
            assert!(chat.items.is_empty());
        }
    }

    #[test]
    fn delayed_voice_transcript_is_interleaved_with_checked_text_reply() {
        for from_me in [false, true] {
            let mut chat = Chat::default();
            merge_message(&mut chat, message(1, "Earlier text"), 1_000);
            let mut voice = message(2, "");
            voice.kind = "voice".into();
            voice.from_me = from_me;
            voice.unavailable = true;
            merge_message(&mut chat, voice.clone(), 2_000);
            let mut reply = message(3, "Yes, confirmed.");
            reply.from_me = !from_me;
            merge_message(&mut chat, reply, 3_000);
            chat.checked = chat.revision;
            voice.message.snippet = "Can you confirm?".into();
            voice.unavailable = false;
            merge_message(&mut chat, voice, 4_000);

            let batch = model::prepare(&chat, 4);
            let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
            let conversation = input["conversation"].as_array().unwrap();
            assert_eq!(conversation.len(), 3);
            assert_eq!(conversation[0]["text"], "Earlier text");
            assert_eq!(conversation[1]["kind"], "voice");
            assert_eq!(conversation[1]["passages"][0]["text"], "Can you confirm?");
            assert_eq!(conversation[2]["text"], "Yes, confirmed.");
            assert!(batch
                .questions
                .iter()
                .find(|q| q.name == "work_p1")
                .unwrap()
                .choices
                .iter()
                .any(|(choice, _)| choice == "answered"));
            model::apply(
                &mut chat,
                &batch,
                &answers(&[("work_p1", "answered", 0.99)]),
                Provider::Openai,
                5_000,
            )
            .unwrap();
            assert!(chat.items.is_empty());
        }
    }

    #[test]
    fn attention_email_request_stays_whole_and_explicit_cancellation_prevents_a_reminder() {
        let mut chat = Chat::default();
        merge_message(
            &mut chat,
            message(1, "Could you email the invoice to billing@example.com?"),
            1_000,
        );
        let batch = model::prepare(&chat, 4);
        assert_eq!(batch.questions.len(), 1);
        merge_message(
            &mut chat,
            message(2, "Never mind, I downloaded it myself."),
            2_000,
        );
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "reply", 0.99),
                ("resolve_p1", "p2", 0.99),
                ("work_p2", "no_reply_needed", 0.99),
            ]),
            Provider::Openai,
            5_000,
        )
        .unwrap();
        assert!(chat.items.is_empty());
        assert_eq!(
            chat.decisions[0].outcome,
            Some(CheckOutcome::AlreadyResolved)
        );
        assert_eq!(
            chat.decisions[0].passage,
            "Could you email the invoice to billing@example.com?"
        );
    }

    #[test]
    fn attention_overlapping_work_and_suggested_closure_are_independent() {
        let mut chat = Chat::default();
        merge_message(
            &mut chat,
            message(1, "Please send a quote. Please send an invoice."),
            1000,
        );
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "reply", 0.97),
                ("work_p2", "reply", 0.98),
                ("link_p2", "new", 0.98),
            ]),
            Provider::Openai,
            5_000,
        )
        .unwrap();
        assert_eq!(chat.items.len(), 2);
        assert_ne!(chat.items[0].id, chat.items[1].id);
        assert_eq!(chat.items[0].eligible_at, 5_000);
        chat.checked = chat.revision;
        merge_message(&mut chat, message(2, "Thanks."), 5_100);
        let batch = model::prepare(&chat, 4);
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "none", 0.99),
                ("close_o1", "open", 0.99),
                ("close_o2", "open", 0.99),
            ]),
            Provider::Openai,
            5_100,
        )
        .unwrap();
        assert!(chat
            .items
            .iter()
            .all(|i| !i.review_close && i.state == Status::Open));
        chat.checked = chat.revision;
        merge_message(&mut chat, message(3, "Here is your quote."), 5_200);
        let batch = model::prepare(&chat, 4);
        let evidence: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
        assert_eq!(
            evidence["tracked_obligations"][0]["work"],
            "Please send a quote."
        );
        assert_eq!(
            evidence["tracked_obligations"][1]["work"],
            "Please send an invoice."
        );
        model::apply(
            &mut chat,
            &batch,
            &answers(&[
                ("work_p1", "none", 0.99),
                ("close_o1", "p1", 0.99),
                ("close_o2", "open", 0.99),
            ]),
            Provider::Openai,
            5_200,
        )
        .unwrap();
        assert!(chat.items[0].review_close && chat.items[0].resolution_message.is_some());
        assert!(chat.items[0].state == Status::Open && !chat.items[1].review_close);
    }

    #[test]
    fn attention_full_batch_fits_all_provider_adapters() {
        let mut chat = Chat::default();
        for n in 1..=4 {
            let text = format!(
                "{}? {}. {}!",
                "á".repeat(350),
                "猫".repeat(350),
                "x".repeat(350)
            );
            merge_message(&mut chat, message(n, &text), n * 1000);
        }
        for n in 0..8 {
            let source = message(1, &"x".repeat(360)).message;
            chat.items
                .push(new_item(source, n.to_string(), Kind::Action, String::new(), 1000).unwrap());
        }
        for p in [Provider::Openai, Provider::Gemini, Provider::Jev] {
            let (batch, request) = model::pack(&chat, p);
            assert!(request.is_some_and(|r| r.is_ok()), "{p:?}");
            assert!(batch.through > 0 && batch.through <= chat.revision);
        }
    }

    #[test]
    fn group_context_fits_provider_requests_without_losing_pending_messages() {
        let mut chat = Chat::default();
        for n in 1..=4 {
            let mut m = message(n, &format!("{}?", "á".repeat(300)));
            m.message.chat_id = Some("123@g.us".into());
            m.group_context = Some(GroupContext {
                self_name: "Alex".into(),
                participants: (0..12)
                    .map(|index| GroupPerson {
                        id: format!("{index}@lid"),
                        name: "猫".repeat(48),
                        is_self: false,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            });
            merge_message(&mut chat, m, n * 1_000);
        }
        for provider in [Provider::Openai, Provider::Gemini, Provider::Jev] {
            let (batch, request) = model::pack(&chat, provider);
            assert!(request.is_some_and(|result| result.is_ok()), "{provider:?}");
            assert_eq!(batch.through, chat.revision, "{provider:?}");
        }
    }

    #[test]
    fn group_enrichment_keeps_the_same_batch_size_near_the_request_limit() {
        let mut baseline = Chat::default();
        for n in 1..=4 {
            let mut m = message(
                n,
                &format!(
                    "{}? {}. {}!",
                    "á".repeat(350),
                    "猫".repeat(350),
                    "x".repeat(350)
                ),
            );
            m.message.chat_id = Some("123@g.us".into());
            merge_message(&mut baseline, m, n * 1_000);
        }
        for n in 0..8 {
            let source = baseline.messages[0].message.clone();
            baseline.items.push(
                new_item(source, n.to_string(), Kind::Action, "x".repeat(180), 1_000).unwrap(),
            );
        }
        let mut enriched = baseline.clone();
        for m in &mut enriched.messages {
            m.group_context = Some(GroupContext {
                self_name: "Alex".into(),
                participants: (0..12)
                    .map(|index| GroupPerson {
                        id: format!("{index}@lid"),
                        name: "猫\"\\".repeat(16),
                        is_self: false,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            });
        }
        for provider in [Provider::Openai, Provider::Gemini, Provider::Jev] {
            let (plain, plain_request) = model::pack(&baseline, provider);
            let (with_names, enriched_request) = model::pack(&enriched, provider);
            assert!(plain_request.unwrap().is_ok());
            assert!(enriched_request.unwrap().is_ok());
            assert_eq!(plain.through, with_names.through, "{provider:?}");
            let names: Vec<_> = plain
                .questions
                .iter()
                .map(|question| &question.name)
                .collect();
            let enriched_names: Vec<_> = with_names
                .questions
                .iter()
                .map(|question| &question.name)
                .collect();
            assert_eq!(names, enriched_names, "{provider:?}");
        }
    }

    #[test]
    fn attention_oversized_message_sends_fewer_obligations_without_resolving_them() {
        let mut chat = Chat::default();
        let quotes = |count: usize| "\"a".repeat(count);
        let text = format!("{}? {}. {}!", quotes(170), quotes(170), quotes(170));
        merge_message(&mut chat, message(9, &text), 9_000);
        for n in 1..=8 {
            let source = message(n, &quotes(180)).message;
            chat.items.push(
                new_item(source, n.to_string(), Kind::Action, quotes(90), n * 1_000).unwrap(),
            );
        }
        for provider in [Provider::Openai, Provider::Gemini, Provider::Jev] {
            let full = model::prepare(&chat, 1);
            assert!(provider.prepare(&full.input, &full.questions).is_err());
            let (batch, request) = model::pack(&chat, provider);
            assert!(request.is_some_and(|result| result.is_ok()), "{provider:?}");
            assert_eq!(batch.through, chat.revision);
            let input: serde_json::Value = serde_json::from_str(&batch.input).unwrap();
            let tracked = input["tracked_obligations"].as_array().unwrap().len();
            assert!((1..8).contains(&tracked), "{provider:?}: {tracked}");
            let mut checked = chat.clone();
            model::apply_with_auto(
                &mut checked,
                &batch,
                &BTreeMap::new(),
                provider,
                10_000,
                true,
            )
            .unwrap();
            assert!(chat.items.iter().all(|tracked| checked
                .items
                .iter()
                .any(|item| item.id == tracked.id && item.state == Status::Open)));
        }
    }

    #[test]
    fn attention_rejected_chat_is_held_for_that_provider_only() {
        let mut chat = Chat::default();
        assert!(!chat.is_held(Provider::Openai, 1_000));
        chat.hold(Provider::Openai, 1_000);
        let restored: Chat = decode(encode(&chat).unwrap()).unwrap();
        assert!(restored.is_held(Provider::Openai, 1_000 + HELD_CHAT_RETRY - 1));
        assert!(!restored.is_held(Provider::Openai, 1_000 + HELD_CHAT_RETRY));
        assert!(!restored.is_held(Provider::Jev, 1_000));
    }

    #[test]
    fn attention_idle_chat_needs_no_provider_and_budget_is_shared_across_accounts() {
        assert!(model::pack(&Chat::default(), Provider::Openai).1.is_none());
        let mut c = Connection::open_in_memory().unwrap();
        initialize(&c).unwrap();
        c.execute("INSERT INTO attention_budget VALUES(1,1)", [])
            .unwrap();
        let at = time("2026-11-30T23:59:50Z");
        let transaction = c.transaction().unwrap();
        assert!(
            reserve(&transaction, "default", Provider::Openai, at, 90_000)
                .unwrap()
                .is_some()
        );
        transaction.commit().unwrap();
        // An unsettled charge in the first account still counts after the
        // reservation transaction closes, including for another provider.
        assert!(reserve(&c, "acct-1", Provider::Jev, at, 30_000)
            .unwrap()
            .is_none());
        assert!(reserve(&c, "acct-1", Provider::Jev, at + 60_000, 30_000)
            .unwrap()
            .is_some());
    }

    #[test]
    fn attention_stale_chat_stays_pending_without_blocking_other_chats() {
        let c = Connection::open_in_memory().unwrap();
        initialize(&c).unwrap();
        for (id, at) in [("busy", 1), ("other", 2)] {
            save_chat(
                &c,
                "default",
                id,
                &Chat {
                    pending_since: at,
                    ..Default::default()
                },
            )
            .unwrap();
        }
        let mut run = Run {
            id: "default".into(),
            slot: last_slot("2026-11-26/12:00").unwrap(),
            generation: 0,
            epoch: 0,
            deferred: BTreeSet::new(),
            rejected: 0,
        };
        assert_eq!(pending_chat(&c, &run).unwrap().unwrap().0, "busy");
        run.deferred.insert("busy".into());
        assert_eq!(pending_chat(&c, &run).unwrap().unwrap().0, "other");
        run.deferred.clear();
        assert_eq!(pending_chat(&c, &run).unwrap().unwrap().0, "busy");
    }

    #[test]
    fn attention_short_backfill_cannot_clear_an_older_gap() {
        let mut a = Account {
            since: 100,
            ..Default::default()
        };
        a.note_gap(200);
        a.note_gap(350);
        a.backfill_from = Some(300);
        a.record_backfill();
        assert!(a.has_gap);
        a.backfill_from = Some(200);
        a.record_backfill();
        assert!(!a.has_gap);
    }

    #[test]
    fn ingestion_loss_survives_restart_and_requires_a_sufficient_backfill() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let mut account = Account {
            since: 100,
            ..Account::default()
        };
        account.note_ingestion_loss(200, 500);
        save_account(&db, "default", &account).unwrap();

        let mut recovered = super::account(&db, "default").unwrap();
        assert!(recovered.partial);
        assert!(recovered.has_gap);
        assert_eq!(recovered.gap_since, Some(200));
        recovered.backfill_from = Some(201);
        recovered.record_backfill();
        assert!(recovered.has_gap);
        recovered.backfill_from = Some(200);
        recovered.record_backfill();
        assert!(!recovered.has_gap);
    }

    #[test]
    #[ignore = "sends billable synthetic requests with explicitly supplied provider keys"]
    fn attention_live_synthetic_pilot() {
        // Each inner slice is one scheduled check. Expected reminders exclude
        // closure suggestions, and ambiguous Review entries are counted separately.
        type Turns = &'static [(&'static str, bool)];
        struct Case {
            name: &'static str,
            checks: &'static [Turns],
            group: bool,
            reminders: &'static [Kind],
            closures: usize,
        }
        use Kind::{Action, Reply, Waiting};
        let cases = [
            Case {
                name: "quiet",
                checks: &[&[("Thanks, have a nice weekend.", false)]],
                group: false,
                reminders: &[],
                closures: 0,
            },
            Case {
                name: "business question",
                checks: &[&[("Can you confirm which invoices are overdue?", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "personal status check",
                checks: &[&[("Did you renew the streaming subscription?", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "Portuguese",
                checks: &[&[("Você pode enviar a segunda via do boleto?", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "no punctuation",
                checks: &[&[("hey can you confirm the pickup time", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "rhetorical",
                checks: &[&[("Who doesn't love a long weekend? Enjoy yours!", false)]],
                group: false,
                reminders: &[],
                closures: 0,
            },
            Case {
                name: "addressed to someone else",
                checks: &[&[("Sam, can you send the revised estimate?", false)]],
                group: true,
                reminders: &[],
                closures: 0,
            },
            Case {
                name: "answered in initial batch",
                checks: &[&[
                    ("What time is pickup?", false),
                    ("Pickup is at 4 pm.", true),
                ]],
                group: false,
                reminders: &[],
                closures: 0,
            },
            Case {
                name: "unrelated outgoing",
                checks: &[&[
                    ("Where should I drop off the rental keys?", false),
                    ("Thanks for sending the invoice.", true),
                ]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "mere acknowledgement",
                checks: &[&[
                    ("Did the warranty renewal go through?", false),
                    ("Got your message.", true),
                ]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "outgoing promise",
                checks: &[&[
                    ("I'll send the replacement packing slip tomorrow.", true),
                    ("Thanks.", false),
                ]],
                group: false,
                reminders: &[Action],
                closures: 0,
            },
            Case {
                name: "waiting on contact",
                checks: &[&[("Please send me the signed quote.", true)]],
                group: false,
                reminders: &[Waiting],
                closures: 0,
            },
            Case {
                name: "two requests",
                checks: &[&[(
                    "Can you confirm my appointment? Can you also send the invoice?",
                    false,
                )]],
                group: false,
                reminders: &[Reply, Reply],
                closures: 0,
            },
            Case {
                name: "email in request",
                checks: &[&[("Could you email the invoice to billing@example.com?", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "later fulfillment",
                checks: &[
                    &[("What's the packing slip number?", false)],
                    &[("Here's the packing slip number PS-614.", true)],
                ],
                group: false,
                reminders: &[Reply],
                closures: 1,
            },
            Case {
                name: "partial fulfillment",
                checks: &[
                    &[("Can you send the packing slip?", false)],
                    &[("The packing slip number is PS-614.", true)],
                ],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "repeated question",
                checks: &[
                    &[("Can you confirm tomorrow's opening time?", false)],
                    &[("Following up, what time do you open tomorrow?", false)],
                ],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "explicit cancellation",
                checks: &[&[
                    ("Can you reserve a table for four?", false),
                    ("Never mind, I booked it myself.", false),
                ]],
                group: false,
                reminders: &[],
                closures: 0,
            },
        ];
        let mut providers = 0;
        let mut mismatches = Vec::new();
        // These cases were written after the first run passed, to check the
        // adjustment against new examples as well as the cases that drove it.
        let new_cases = [
            Case {
                name: "Spanish delivery",
                checks: &[&[("¿Me puedes confirmar la dirección de entrega?", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "personal pickup",
                checks: &[&[("Are you picking up the kids at 5 or should I?", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "quoted price",
                checks: &[&[("Does the $24.50 price include shipping?", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "simple greeting",
                checks: &[&[("Good morning! Hope you're doing well.", false)]],
                group: false,
                reminders: &[],
                closures: 0,
            },
            Case {
                name: "informal shorthand",
                checks: &[&[("lmk if the 2pm appointment still works", false)]],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "contact commitment",
                checks: &[&[("I'll email you the signed estimate tomorrow.", false)]],
                group: false,
                reminders: &[Waiting],
                closures: 0,
            },
            Case {
                name: "two text turns answered",
                checks: &[&[
                    ("How many boxes do you need?", false),
                    ("Six boxes, please.", true),
                ]],
                group: false,
                reminders: &[],
                closures: 0,
            },
            Case {
                name: "candidate closure is acknowledgement",
                checks: &[
                    &[(
                        "Can you confirm whether the courier collected the returns?",
                        false,
                    )],
                    &[("Thanks for following up.", true)],
                ],
                group: false,
                reminders: &[Reply],
                closures: 0,
            },
            Case {
                name: "late cancellation",
                checks: &[
                    &[("Can you check the tracking link again?", false)],
                    &[("Never mind, I found the package myself.", false)],
                ],
                group: false,
                reminders: &[Reply],
                closures: 1,
            },
            Case {
                name: "separate quote and appointment",
                checks: &[
                    &[("Can you accept the updated quote?", false)],
                    &[("What time is the service appointment?", false)],
                ],
                group: false,
                reminders: &[Reply, Reply],
                closures: 0,
            },
        ];
        for (provider, variable) in [
            (Provider::Openai, "WHATRUST_ATTENTION_OPENAI_KEY"),
            (Provider::Gemini, "WHATRUST_ATTENTION_GEMINI_KEY"),
            (Provider::Jev, "WHATRUST_ATTENTION_JEV_KEY"),
        ] {
            let Ok(key) = std::env::var(variable) else {
                continue;
            };
            if key.trim().is_empty() {
                continue;
            }
            providers += 1;
            let mut tokens = 0;
            let mut requests = 0;
            let mut wrong_closures = 0;
            let mut missed_resolutions = 0;
            for case in cases.iter().chain(&new_cases) {
                let mut chat = Chat::default();
                let mut turn = 0;
                for turns in case.checks {
                    for &(text, outgoing) in *turns {
                        turn += 1;
                        let mut m = message(turn, text);
                        m.from_me = outgoing;
                        if case.group {
                            m.message.chat_id = Some("123@g.us".into());
                        }
                        merge_message(&mut chat, m, turn * 1000);
                    }
                    while chat.checked < chat.revision {
                        let (batch, request) = model::pack(&chat, provider);
                        assert!(batch.through > chat.checked, "pilot did not advance");
                        let request = request.unwrap().unwrap();
                        let result = tauri::async_runtime::block_on(request.execute(&key));
                        assert!(
                            result.failure.is_none() && !result.answers.is_empty(),
                            "{provider:?} {}: {:?}",
                            case.name,
                            result.failure
                        );
                        let supporting: Vec<_> = result
                            .answers
                            .iter()
                            .filter(|(question, _)| !question.starts_with("work_"))
                            .map(|(question, answer)| {
                                (question, &answer.choice, answer.probability)
                            })
                            .collect();
                        if !supporting.is_empty() {
                            println!(
                                "{} {}: links/closure {supporting:?}",
                                provider.model(),
                                case.name
                            );
                        }
                        model::apply_with_auto(
                            &mut chat,
                            &batch,
                            &result.answers,
                            provider,
                            turn * 1000,
                            true,
                        )
                        .unwrap();
                        chat.checked = batch.through;
                        requests += 1;
                        tokens += result.input_tokens.unwrap_or(request.upper_input_tokens());
                    }
                }
                let mut reminders: Vec<_> = chat
                    .items
                    .iter()
                    .filter(|i| i.state == Status::Open || i.auto_resolved)
                    .map(|i| i.kind)
                    .collect();
                reminders.sort();
                let mut expected = case.reminders.to_vec();
                expected.sort();
                let reviews = chat
                    .items
                    .iter()
                    .filter(|i| i.state == Status::Review)
                    .count();
                let closures = chat.items.iter().filter(|i| i.auto_resolved).count();
                let expected_closure = match case.name {
                    "later fulfillment" | "late cancellation" => Some((
                        "false_123@c.us_MESSAGE1",
                        "false_123@c.us_MESSAGE2",
                        if case.name == "later fulfillment" {
                            "Here's the packing slip number PS-614."
                        } else {
                            "Never mind, I found the package myself."
                        },
                    )),
                    _ => None,
                };
                let mut matched_closure = false;
                for item in chat.items.iter().filter(|item| item.auto_resolved) {
                    let correct = expected_closure.is_some_and(|(source, evidence, passage)| {
                        item.message.msg_id == source
                            && item.resolution_message.as_ref().is_some_and(|message| {
                                message.msg_id == evidence && message.snippet == passage
                            })
                    });
                    if correct {
                        matched_closure = true;
                    } else {
                        wrong_closures += 1;
                        mismatches.push((provider, case.name));
                    }
                }
                if expected_closure.is_some() && !matched_closure {
                    missed_resolutions += 1;
                }
                let decisions: Vec<_> = chat
                    .decisions
                    .iter()
                    .map(|d| (d.choice.as_deref(), d.probability, d.outcome))
                    .collect();
                println!("{} {}: open {reminders:?}, review {reviews}, close {closures}, decisions {decisions:?}", provider.model(), case.name);
                if reminders != expected || reviews != 0 || closures != case.closures {
                    mismatches.push((provider, case.name));
                }
            }
            println!(
                "{}: {} conversations, {requests} requests, {tokens} input tokens, {wrong_closures} wrong closures, {missed_resolutions} missed resolutions",
                provider.model(),
                cases.len() + new_cases.len()
            );
        }
        assert!(
            providers > 0,
            "Set at least one WHATRUST_ATTENTION_*_KEY in the test process"
        );
        assert!(mismatches.is_empty(), "Unexpected results: {mismatches:?}");
    }
}
