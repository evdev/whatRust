//! Connection status reported by each open WhatsApp account.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, Debug, Default, Eq, Ord, PartialEq, PartialOrd, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncStatus {
    #[default]
    Online,
    Stale,
    Offline,
}

#[derive(Default)]
pub struct SyncHealth(Mutex<HashMap<String, SyncStatus>>);

fn apply_report(
    accounts: &mut HashMap<String, SyncStatus>,
    label: &str,
    status: SyncStatus,
) -> bool {
    let previous = match status {
        SyncStatus::Online => accounts.remove(label),
        _ => accounts.insert(label.to_string(), status),
    };
    previous.unwrap_or_default() != status
}

/// Drop a closed account, or every account when the shared window goes away.
fn forget_label(accounts: &mut HashMap<String, SyncStatus>, label: &str) -> bool {
    if label == "main" {
        let had = !accounts.is_empty();
        accounts.clear();
        had
    } else {
        accounts.remove(label).is_some()
    }
}

fn highest_status(accounts: &HashMap<String, SyncStatus>) -> SyncStatus {
    accounts.values().copied().max().unwrap_or_default()
}

pub fn status(app: &AppHandle) -> SyncStatus {
    let Some(state) = app.try_state::<SyncHealth>() else {
        return SyncStatus::Online;
    };
    let mut accounts = crate::lock::guard(&state.0);
    accounts.retain(|label, _| app.get_webview(label).is_some());
    highest_status(&accounts)
}

pub fn forget(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<SyncHealth>() else {
        return;
    };
    let changed = {
        let mut accounts = crate::lock::guard(&state.0);
        forget_label(&mut accounts, label)
    };
    if changed {
        refresh_tray(app);
    }
}

fn refresh_tray(app: &AppHandle) {
    let ui = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::tray::rebuild_menu(&ui);
        let total = ui
            .try_state::<crate::accounts::UnreadMap>()
            .map(|map| crate::accounts::aggregate_unread(&crate::lock::guard(&map)))
            .unwrap_or(0);
        crate::tray::update_badge(&ui, total);
    });
}

/// Page-side recovery. Falls back to a plain navigation when the hook from
/// `bridge.js` is not on the page yet.
const RECONNECT_JS: &str = "if(typeof window.__whatrustRecoverConnection==='function')window.__whatrustRecoverConnection();else window.location.reload()";

pub fn reconnect_view(view: &tauri::Webview) {
    if view.eval(RECONNECT_JS).is_err() {
        let _ = view.reload();
    }
}

/// Reconnect the accounts that still report a sync problem.
pub fn reconnect_from_tray(app: &AppHandle) {
    let labels: Vec<String> = {
        let Some(state) = app.try_state::<SyncHealth>() else {
            return;
        };
        let accounts = crate::lock::guard(&state.0);
        accounts.keys().cloned().collect()
    };
    for label in labels {
        if let Some(view) = app.get_webview(&label) {
            reconnect_view(&view);
        }
    }
}

#[derive(serde::Deserialize)]
pub struct RecoveredChat {
    /// Kept so the sweep is auditable and a malformed report can be rejected;
    /// the summary itself names conversations, not ids.
    #[serde(default)]
    chat_id: String,
    #[serde(default)]
    chat_name: String,
    #[serde(default)]
    count: u32,
    #[serde(default)]
    senders: Vec<String>,
    #[serde(default)]
    latest_at: u64,
    /// True when this chat is known only from a grown unread count, so it has
    /// no message timestamp and must not be dropped by a time-based cap.
    #[serde(default)]
    count_only: bool,
}

/// Bound and order a page's report. Pure, so the "the newest conversation
/// survives the trim" rule is testable without a live webview.
struct PreparedReport {
    chats: Vec<crate::notify::RecoveredChat>,
    extra_chats: usize,
    extra_messages: u64,
}

fn prepare_report(chats: Vec<RecoveredChat>) -> PreparedReport {
    let mut seen = std::collections::BTreeSet::new();
    let mut out: Vec<crate::notify::RecoveredChat> = chats
        .into_iter()
        // A repeated report (a retried sweep) must not name a chat twice.
        .filter(|chat| {
            !chat.chat_id.is_empty() && chat.count > 0 && seen.insert(chat.chat_id.clone())
        })
        .map(|chat| crate::notify::RecoveredChat {
            chat_name: chat.chat_name.chars().take(160).collect(),
            count: chat.count.min(999),
            senders: chat
                .senders
                .into_iter()
                .take(3)
                .map(|name| name.chars().take(48).collect())
                .collect(),
            latest_at: chat.latest_at,
            count_only: chat.count_only,
        })
        .collect();
    // Chats known only from a grown unread count are named first: they have no
    // timestamp, so sorting by time alone would drop them at the cap. Within
    // each group the most recently moved chat comes first.
    out.sort_by_key(|chat| (!chat.count_only, std::cmp::Reverse(chat.latest_at)));
    let extra_chats = out.len().saturating_sub(40);
    let extra_messages = out.iter().skip(40).fold(0u64, |total, chat| {
        total.saturating_add(u64::from(chat.count))
    });
    out.truncate(40);
    PreparedReport {
        chats: out,
        extra_chats,
        extra_messages,
    }
}

/// Messages that arrived while an account's socket was dead, gathered by
/// `gap-recovery.js` once the connection came back.
///
/// What WhatsApp wrote to its own store after the socket came back, plus chats
/// whose unread count grew but whose messages are not stored yet. The sweep
/// does not open those chats: opening them marks them read. One summary is
/// raised per recovery, not per message.
#[tauri::command]
pub async fn gap_recovery_report(
    window: tauri::Webview,
    app: tauri::AppHandle,
    scope: u64,
    identity: String,
    chats: Vec<RecoveredChat>,
) -> Result<(), String> {
    crate::integration::remote(&window)?;
    let generation = crate::lock::unlocked_generation(&app)?;
    let label = window.label().to_string();
    drop(window);
    let Some(account_id) = crate::accounts::id_from_label(&label) else {
        return Err("forbidden".into());
    };
    if !crate::accounts::load_checked(&app)?
        .accounts
        .iter()
        .any(|account| account.id == account_id)
    {
        return Err("forbidden".into());
    }
    if !crate::scheduled_messages::view_matches_identity(&app, &label, &identity) {
        return Err("identity_changed".into());
    }
    // The page computes the summary; keep it to what the page can legitimately
    // have seen so a compromised page cannot forge an unbounded notice.
    let report = prepare_report(chats);
    if report.chats.is_empty() {
        return Ok(());
    }
    let total = report
        .chats
        .iter()
        .fold(report.extra_messages, |total, chat| {
            total.saturating_add(u64::from(chat.count))
        });
    // Counts only. Chat names are the user's contacts, and the diagnostic log
    // does not keep those.
    // `scope` is when the gap began, in milliseconds.
    let began = std::time::UNIX_EPOCH + std::time::Duration::from_millis(scope);
    let lasted = began.elapsed().unwrap_or_default().as_secs();
    crate::dlog::log(&format!(
        "sync: recovered {total} message(s) in {} chat(s) after {lasted}s",
        report.chats.len().saturating_add(report.extra_chats),
    ));
    let submission = crate::notify::recovered(
        &app,
        crate::notify::RecoveryScope {
            label: &label,
            login: &identity,
            lock_generation: generation,
            gap: scope,
        },
        &report.chats,
        report.extra_chats,
        report.extra_messages,
    );
    let submitted = wait_for_submission(submission, std::time::Duration::from_secs(5)).await;
    if !submitted {
        return Err("notification_unavailable".into());
    }
    crate::lock::require_generation(&app, generation)?;
    if !crate::accounts::load_checked(&app)?
        .accounts
        .iter()
        .any(|account| account.id == account_id)
    {
        return Err("forbidden".into());
    }
    if !crate::scheduled_messages::view_matches_identity(&app, &label, &identity) {
        return Err("identity_changed".into());
    }
    Ok(())
}

async fn wait_for_submission(
    submission: crate::notify::Submission,
    timeout: std::time::Duration,
) -> bool {
    match submission {
        crate::notify::Submission::Complete(submitted) => submitted,
        crate::notify::Submission::Pending(receiver) => {
            tauri::async_runtime::spawn_blocking(move || {
                receiver.recv_timeout(timeout).unwrap_or(false)
            })
            .await
            .unwrap_or(false)
        }
    }
}

#[tauri::command]
pub fn report_sync_status(
    window: tauri::Webview,
    app: tauri::AppHandle,
    status: SyncStatus,
) -> Result<(), String> {
    crate::integration::remote(&window)?;
    crate::lock::require_unlocked(&app)?;
    let label = window.label().to_string();
    if crate::accounts::id_from_label(&label).is_none() {
        return Err("forbidden".into());
    }
    let changed = {
        let state = app.state::<SyncHealth>();
        let mut accounts = crate::lock::guard(&state.0);
        apply_report(&mut accounts, &label, status)
    };
    if changed {
        crate::dlog::log(match status {
            SyncStatus::Online => "sync: account reported online",
            SyncStatus::Stale => "sync: account may have stopped syncing",
            SyncStatus::Offline => "sync: account reported offline",
        });
        refresh_tray(&app);
    }
    if status == SyncStatus::Offline {
        keep_offline_pages_awake(app);
    }
    Ok(())
}

/// The web engine can freeze the timers of a hidden page for an hour or more,
/// and with them the page's own wait before it reconnects. Run its check once a
/// minute for as long as an account is offline.
fn keep_offline_pages_awake(app: AppHandle) {
    static RUNNING: AtomicBool = AtomicBool::new(false);
    if RUNNING.swap(true, Ordering::SeqCst) {
        return;
    }
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(60)).await;
            let labels = {
                let state = app.state::<SyncHealth>();
                let mut accounts = crate::lock::guard(&state.0);
                accounts.retain(|label, _| app.get_webview(label).is_some());
                let labels = offline_labels(&accounts);
                if labels.is_empty() {
                    // Under the lock, so a report that arrives now starts a new loop.
                    RUNNING.store(false, Ordering::SeqCst);
                    return;
                }
                labels
            };
            for label in labels {
                if let Some(view) = app.get_webview(&label) {
                    let _ = view.eval("window.__wrSyncRefresh?.()");
                }
            }
        }
    });
}

fn offline_labels(accounts: &HashMap<String, SyncStatus>) -> Vec<String> {
    accounts
        .iter()
        .filter(|(_, status)| **status == SyncStatus::Offline)
        .map(|(label, _)| label.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::SyncStatus::*;
    use super::{
        apply_report, forget_label, highest_status, offline_labels, prepare_report,
        wait_for_submission, RecoveredChat,
    };
    use std::collections::HashMap;

    fn report(id: &str, at: u64) -> RecoveredChat {
        RecoveredChat {
            chat_id: id.into(),
            chat_name: id.into(),
            count: 1,
            senders: Vec::new(),
            latest_at: at,
            count_only: false,
        }
    }

    #[test]
    fn only_offline_accounts_are_kept_awake() {
        let accounts = HashMap::from([
            ("wa-one".to_string(), Stale),
            ("wa-two".to_string(), Offline),
        ]);
        assert_eq!(offline_labels(&accounts), ["wa-two"]);
    }

    #[test]
    fn recovery_acknowledges_only_a_successful_native_submission() {
        use crate::notify::Submission;
        use std::time::Duration;
        assert!(tauri::async_runtime::block_on(wait_for_submission(
            Submission::Complete(true),
            Duration::from_millis(20)
        )));
        assert!(!tauri::async_runtime::block_on(wait_for_submission(
            Submission::Complete(false),
            Duration::from_millis(20)
        )));
        let (sender, receiver) = std::sync::mpsc::channel();
        sender.send(true).unwrap();
        assert!(tauri::async_runtime::block_on(wait_for_submission(
            Submission::Pending(receiver),
            Duration::from_millis(20)
        )));
        let (_sender, receiver) = std::sync::mpsc::channel();
        assert!(!tauri::async_runtime::block_on(wait_for_submission(
            Submission::Pending(receiver),
            Duration::from_millis(20)
        )));
        let (sender, receiver) = std::sync::mpsc::channel();
        sender.send(false).unwrap();
        assert!(!tauri::async_runtime::block_on(wait_for_submission(
            Submission::Pending(receiver),
            Duration::from_millis(20)
        )));
    }

    #[test]
    fn the_newest_conversation_survives_the_cap() {
        // Sent oldest-last on purpose: the cap must not drop the newest chat
        // just because the page listed it last.
        let chats = (0..50)
            .map(|i| report(&format!("chat-{i}"), 100 - i))
            .collect();
        let out = prepare_report(chats);
        assert_eq!(out.chats.len(), 40, "bounded");
        assert_eq!(out.extra_chats, 10);
        assert_eq!(out.extra_messages, 10);
        assert_eq!(out.chats[0].chat_name, "chat-0", "newest first");
        assert!(
            out.chats.iter().any(|chat| chat.chat_name == "chat-0"),
            "the newest conversation must never be the one trimmed"
        );
    }

    #[test]
    fn a_count_only_chat_is_never_trimmed_by_the_cap() {
        // 50 chats that moved, all newer than a count-only chat with no
        // timestamp. Time order alone would drop the count-only one.
        let mut chats: Vec<_> = (0..50)
            .map(|i| report(&format!("c{i}@c.us"), 1000 + i))
            .collect();
        let mut growth = report("growth@c.us", 0);
        growth.count_only = true;
        chats.push(growth);
        let out = prepare_report(chats);
        assert_eq!(out.chats.len(), 40);
        assert_eq!(
            out.chats[0].chat_name, "growth@c.us",
            "the chat known only from unread growth is named first"
        );
    }

    #[test]
    fn a_repeated_report_names_each_conversation_once() {
        let out = prepare_report(vec![
            report("a@c.us", 2),
            report("a@c.us", 2),
            report("b@c.us", 1),
        ]);
        assert_eq!(out.chats.len(), 2);
    }

    #[test]
    fn a_malformed_or_empty_report_produces_no_notice() {
        assert!(prepare_report(Vec::new()).chats.is_empty());
        let mut blank = report("", 5);
        blank.chat_id.clear();
        assert!(prepare_report(vec![blank]).chats.is_empty());
        let mut none = report("c@c.us", 5);
        none.count = 0;
        assert!(prepare_report(vec![none]).chats.is_empty());
    }

    #[test]
    fn a_huge_count_is_bounded_before_it_reaches_the_notice() {
        let mut chat = report("c@c.us", 5);
        chat.count = 100_000;
        assert_eq!(prepare_report(vec![chat]).chats[0].count, 999);
    }

    #[test]
    fn a_repeat_report_does_not_count_as_a_change() {
        let mut accounts = HashMap::new();
        assert!(apply_report(&mut accounts, "wa-default", Stale));
        assert!(!apply_report(&mut accounts, "wa-default", Stale));
        assert!(apply_report(&mut accounts, "wa-default", Offline));
        assert!(apply_report(&mut accounts, "wa-default", Online));
        assert!(!apply_report(&mut accounts, "wa-default", Online));
        assert!(accounts.is_empty());
    }

    #[test]
    fn the_tray_is_offline_only_when_at_least_one_account_is_offline() {
        let mut accounts = HashMap::new();
        assert_eq!(highest_status(&accounts), Online);
        apply_report(&mut accounts, "wa-default", Offline);
        apply_report(&mut accounts, "wa-acct-2", Stale);
        assert_eq!(highest_status(&accounts), Offline);
        assert!(apply_report(&mut accounts, "wa-default", Online));
        assert_eq!(highest_status(&accounts), Stale);
    }

    #[test]
    fn closing_the_shared_window_clears_every_account() {
        let mut accounts = HashMap::new();
        apply_report(&mut accounts, "wa-default", Offline);
        apply_report(&mut accounts, "wa-acct-2", Stale);
        assert!(forget_label(&mut accounts, "main"));
        assert!(accounts.is_empty());
        assert!(!forget_label(&mut accounts, "main"));
    }

    #[test]
    fn closing_one_account_leaves_the_other() {
        let mut accounts = HashMap::new();
        apply_report(&mut accounts, "wa-default", Stale);
        apply_report(&mut accounts, "wa-acct-2", Offline);
        assert!(forget_label(&mut accounts, "wa-default"));
        assert!(!forget_label(&mut accounts, "wa-default"));
        assert_eq!(accounts.get("wa-acct-2"), Some(&Offline));
        assert_eq!(accounts.len(), 1);
    }
}
