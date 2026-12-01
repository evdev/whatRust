//! Connection status reported by each open WhatsApp account.

use std::collections::HashMap;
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
}

/// Bound and order a page's report. Pure, so the "the newest conversation
/// survives the trim" rule is testable without a live webview.
fn prepare_report(chats: Vec<RecoveredChat>) -> Vec<crate::notify::RecoveredChat> {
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
        })
        .collect();
    // Newest first *before* trimming, so the conversation that moved most
    // recently is never the one the cap drops.
    out.sort_by_key(|chat| std::cmp::Reverse(chat.latest_at));
    out.truncate(40);
    out
}

/// Messages that arrived while an account's socket was dead, gathered by
/// `gap-recovery.js` once the connection came back.
///
/// What WhatsApp wrote to its own store after the socket came back, plus chats
/// whose unread count grew but whose messages are not stored yet. The sweep
/// does not open those chats: opening them marks them read. One summary is
/// raised per recovery, not per message.
#[tauri::command]
pub fn gap_recovery_report(
    window: tauri::Webview,
    app: tauri::AppHandle,
    scope: u64,
    chats: Vec<RecoveredChat>,
) -> Result<(), String> {
    crate::integration::remote(&window)?;
    crate::lock::require_unlocked(&app)?;
    let label = window.label().to_string();
    if crate::accounts::id_from_label(&label).is_none() {
        return Err("forbidden".into());
    }
    // The page computes the summary; keep it to what the page can legitimately
    // have seen so a compromised page cannot forge an unbounded notice.
    let chats = prepare_report(chats);
    if chats.is_empty() {
        return Ok(());
    }
    let total: u32 = chats.iter().map(|chat| chat.count).sum();
    // Counts only. Chat names are the user's contacts, and the diagnostic log
    // does not keep those.
    crate::dlog::log(&format!(
        "sync: recovered {total} message(s) in {} chat(s) after {scope}",
        chats.len(),
    ));
    crate::notify::recovered(&app, &label, &chats, scope);
    Ok(())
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
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::SyncStatus::*;
    use super::{apply_report, forget_label, highest_status, prepare_report, RecoveredChat};
    use std::collections::HashMap;

    fn report(id: &str, at: u64) -> RecoveredChat {
        RecoveredChat {
            chat_id: id.into(),
            chat_name: id.into(),
            count: 1,
            senders: Vec::new(),
            latest_at: at,
        }
    }

    #[test]
    fn the_newest_conversation_survives_the_cap() {
        // Sent oldest-last on purpose: the cap must not drop the newest chat
        // just because the page listed it last.
        let chats = (0..50)
            .map(|i| report(&format!("chat-{i}"), 100 - i))
            .collect();
        let out = prepare_report(chats);
        assert_eq!(out.len(), 40, "bounded");
        assert_eq!(out[0].chat_name, "chat-0", "newest first");
        assert!(
            out.iter().any(|chat| chat.chat_name == "chat-0"),
            "the newest conversation must never be the one trimmed"
        );
    }

    #[test]
    fn a_repeated_report_names_each_conversation_once() {
        let out = prepare_report(vec![
            report("a@c.us", 2),
            report("a@c.us", 2),
            report("b@c.us", 1),
        ]);
        assert_eq!(out.len(), 2);
    }

    #[test]
    fn a_malformed_or_empty_report_produces_no_notice() {
        assert!(prepare_report(Vec::new()).is_empty());
        let mut blank = report("", 5);
        blank.chat_id.clear();
        assert!(prepare_report(vec![blank]).is_empty());
        let mut none = report("c@c.us", 5);
        none.count = 0;
        assert!(prepare_report(vec![none]).is_empty());
    }

    #[test]
    fn a_huge_count_is_bounded_before_it_reaches_the_notice() {
        let mut chat = report("c@c.us", 5);
        chat.count = 100_000;
        assert_eq!(prepare_report(vec![chat])[0].count, 999);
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
