//! Private, device-local bookmarks for WhatsApp messages.
use crate::{accounts, integration, jsonfile, lock};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, Webview};

static GATE: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bookmark {
    pub chat_id: String,
    pub msg_token: String,
    pub msg_id: String,
    pub name: String,
    pub created_at: u64,
    #[serde(default)]
    pub sent_at: Option<u64>,
}

#[derive(Default, Serialize, Deserialize)]
struct File {
    items: Vec<Bookmark>,
}

#[derive(Deserialize)]
pub struct BookmarkRequest {
    action: String,
    chat_id: String,
    expected_identity: String,
    msg_token: Option<String>,
    msg_id: Option<String>,
    name: Option<String>,
    sent_at: Option<u64>,
}

fn profile(window: &Webview, app: &AppHandle) -> Result<String, String> {
    integration::remote(window)?;
    lock::require_unlocked(app)?;
    let id = accounts::id_from_label(window.label())
        .filter(|id| crate::todo::valid_account_id(id))
        .ok_or("forbidden")?;
    if !accounts::load(app).accounts.iter().any(|a| a.id == id) {
        return Err("forbidden".into());
    }
    Ok(id.to_owned())
}

async fn identity(window: &Webview) -> Result<String, String> {
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    window
        .eval_with_callback("window.__wrMediaAccountIdentity?.() || ''", move |value| {
            let _ = tx.try_send(value);
        })
        .map_err(|_| "identity_unavailable")?;
    let raw = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .map_err(|_| "identity_unavailable")?
        .ok_or("identity_unavailable")?;
    let id: String = serde_json::from_str(&raw).map_err(|_| "identity_unavailable")?;
    if id.is_empty() || id.len() > 100 {
        return Err("identity_unavailable".into());
    }
    Ok(id)
}

fn store_path(root: &std::path::Path, account: &str, identity: &str) -> PathBuf {
    let digest = Sha256::digest(identity.as_bytes());
    root.join("bookmarks")
        .join(account)
        .join(format!("{digest:x}.json"))
}

fn path(app: &AppHandle, account: &str, identity: &str) -> Result<PathBuf, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let path = store_path(&root, account, identity);
    std::fs::create_dir_all(path.parent().ok_or("bad_path")?).map_err(|e| e.to_string())?;
    Ok(path)
}

fn canonical_chat(chat: &str) -> Option<String> {
    let canonical = crate::todo::canonical_chat_id(chat)?;
    Some(
        canonical
            .strip_suffix("@s.whatsapp.net")
            .map_or(canonical.clone(), |local| format!("{local}@c.us")),
    )
}
fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 160
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn apply_change(
    file: &mut File,
    action: &str,
    chat_id: &str,
    msg_token: Option<String>,
    msg_id: Option<String>,
    name: Option<String>,
    sent_at: Option<u64>,
) -> Result<(), String> {
    let token = msg_token
        .as_deref()
        .filter(|s| valid_token(s))
        .ok_or("bad_request")?;
    let existing = file
        .items
        .iter()
        .position(|item| item.chat_id == chat_id && item.msg_token == token);
    match action {
        "add" | "rename" => {
            let name = name.as_deref().unwrap_or("").trim();
            if name.is_empty() || name.chars().count() > 100 || name.chars().any(char::is_control) {
                return Err("bad_request".into());
            }
            if action == "rename" {
                file.items
                    .get_mut(existing.ok_or("not_found")?)
                    .ok_or("not_found")?
                    .name = name.to_owned();
            } else {
                if existing.is_some() {
                    return Err("already_bookmarked".into());
                }
                let id = msg_id.unwrap_or_default();
                if id.len() > 512 || id.chars().any(char::is_whitespace) {
                    return Err("bad_request".into());
                }
                if id != token {
                    let valid_id = ["true_", "false_"].iter().any(|prefix| {
                        id.strip_prefix(prefix)
                            .and_then(|rest| rest.split_once('_'))
                            .is_some_and(|(chat, rest)| {
                                canonical_chat(chat) == Some(chat_id.to_owned())
                                    && (rest == token
                                        || rest.strip_prefix(token).is_some_and(|suffix| {
                                            suffix == "_out"
                                                || (suffix.starts_with('_') && suffix.contains('@'))
                                        }))
                            })
                    });
                    if !valid_id {
                        return Err("bad_request".into());
                    }
                }
                let created_at = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis() as u64;
                file.items.push(Bookmark {
                    chat_id: chat_id.to_owned(),
                    msg_token: token.to_owned(),
                    msg_id: id,
                    name: name.to_owned(),
                    created_at,
                    sent_at: sent_at.filter(|time| *time > 0 && *time <= 253_402_300_799_999),
                });
            }
        }
        "remove" => {
            file.items.remove(existing.ok_or("not_found")?);
        }
        _ => return Err("bad_request".into()),
    }
    Ok(())
}

#[tauri::command(rename_all = "snake_case")]
pub async fn bookmarks(
    window: Webview,
    app: AppHandle,
    request: BookmarkRequest,
) -> Result<Vec<Bookmark>, String> {
    let BookmarkRequest {
        action,
        chat_id,
        expected_identity,
        msg_token,
        msg_id,
        name,
        sent_at,
    } = request;
    let account = profile(&window, &app)?;
    let who = identity(&window).await?;
    if who != expected_identity
        || profile(&window, &app)? != account
        || identity(&window).await? != who
    {
        return Err("bad_request".into());
    }
    let chat_id = canonical_chat(&chat_id).ok_or("bad_request")?;
    let _guard = crate::lock::guard(&GATE);
    if profile(&window, &app)? != account {
        return Err("forbidden".into());
    }
    let path = path(&app, &account, &who)?;
    let mut file: File = match jsonfile::read(&path) {
        jsonfile::Loaded::Ok(f) | jsonfile::Loaded::Recovered(f) => f,
        jsonfile::Loaded::Missing => File::default(),
        jsonfile::Loaded::Corrupt => return Err("bookmark_storage_corrupt".into()),
    };
    if action != "list" {
        apply_change(
            &mut file, &action, &chat_id, msg_token, msg_id, name, sent_at,
        )?;
        jsonfile::save(&path, &file).map_err(|e| e.to_string())?;
    }
    let mut items: Vec<_> = file
        .items
        .into_iter()
        .filter(|item| item.chat_id == chat_id)
        .collect();
    items.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| a.msg_token.cmp(&b.msg_token))
    });
    Ok(items)
}

fn delete_account_data(root: &std::path::Path, account: &str) {
    if !crate::todo::valid_account_id(account) {
        return;
    }
    let _ = std::fs::remove_dir_all(root.join("bookmarks").join(account));
}

pub fn delete_account(app: &AppHandle, account: &str) {
    let _guard = crate::lock::guard(&GATE);
    if let Ok(dir) = app.path().app_data_dir() {
        delete_account_data(&dir, account);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipc_request_requires_the_captured_account_identity() {
        let request: BookmarkRequest = serde_json::from_value(serde_json::json!({
            "action": "add",
            "chat_id": "456@c.us",
            "expected_identity": "123@c.us",
            "msg_token": "ABCDEFGHIJKLMNOP",
            "msg_id": "ABCDEFGHIJKLMNOP",
            "name": "Name"
        }))
        .unwrap();
        assert_eq!(request.expected_identity, "123@c.us");
        assert!(
            serde_json::from_value::<BookmarkRequest>(serde_json::json!({
                "action": "list",
                "chat_id": "456@c.us"
            }))
            .is_err()
        );
    }

    #[test]
    fn sent_time_is_saved_and_legacy_bookmarks_remain_readable() {
        let mut file = File::default();
        apply_change(
            &mut file,
            "add",
            "456@c.us",
            Some("ABCDEFGHIJKLMNOP".into()),
            Some("ABCDEFGHIJKLMNOP".into()),
            Some("Name".into()),
            Some(1_578_528_000_000),
        )
        .unwrap();
        let saved = serde_json::to_string(&file).unwrap();
        let restored: File = serde_json::from_str(&saved).unwrap();
        assert_eq!(restored.items[0].sent_at, Some(1_578_528_000_000));
        let legacy = r#"{"items":[{"chat_id":"456@c.us","msg_token":"ABCDEFGHIJKLMNOP","msg_id":"ABCDEFGHIJKLMNOP","name":"Old","created_at":100}]}"#;
        let restored: File = serde_json::from_str(legacy).unwrap();
        assert_eq!(restored.items[0].sent_at, None);
    }

    fn edit(
        file: &mut File,
        action: &str,
        chat: &str,
        token: &str,
        id: &str,
        name: &str,
    ) -> Result<(), String> {
        apply_change(
            file,
            action,
            chat,
            Some(token.into()),
            Some(id.into()),
            Some(name.into()),
            None,
        )
    }

    #[test]
    fn one_bookmark_per_message_can_be_renamed_and_removed() {
        let mut file = File::default();
        edit(
            &mut file,
            "add",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "ABCDEFGHIJKLMNOP",
            "  First  ",
        )
        .unwrap();
        assert_eq!(file.items[0].name, "First");
        assert_eq!(
            edit(
                &mut file,
                "add",
                "456@c.us",
                "ABCDEFGHIJKLMNOP",
                "ABCDEFGHIJKLMNOP",
                "Other"
            ),
            Err("already_bookmarked".into())
        );
        edit(
            &mut file,
            "add",
            "789@g.us",
            "ABCDEFGHIJKLMNOP",
            "false_789@g.us_ABCDEFGHIJKLMNOP_123@c.us",
            "First",
        )
        .unwrap();
        edit(
            &mut file,
            "rename",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "",
            "Updated",
        )
        .unwrap();
        assert_eq!(file.items[0].name, "Updated");
        edit(&mut file, "remove", "456@c.us", "ABCDEFGHIJKLMNOP", "", "").unwrap();
        assert_eq!(file.items.len(), 1);
        assert_eq!(file.items[0].chat_id, "789@g.us");
    }

    #[test]
    fn rejects_invalid_names_and_mismatched_message_ids() {
        let mut file = File::default();
        assert!(edit(
            &mut file,
            "add",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "ABCDEFGHIJKLMNOP",
            " "
        )
        .is_err());
        assert!(edit(
            &mut file,
            "add",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "false_789@c.us_ABCDEFGHIJKLMNOP",
            "Name"
        )
        .is_err());
        assert!(edit(
            &mut file,
            "add",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "false_456@c.us_DIFFERENT",
            "Name"
        )
        .is_err());
        assert!(file.items.is_empty());
        assert_eq!(
            canonical_chat("456:2@s.whatsapp.net").as_deref(),
            Some("456@c.us")
        );
        edit(
            &mut file,
            "add",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "false_456@s.whatsapp.net_ABCDEFGHIJKLMNOP",
            "Name",
        )
        .unwrap();
        edit(
            &mut file,
            "add",
            "456@c.us",
            "ANOTHERMESSAGE01",
            "true_456@c.us_ANOTHERMESSAGE01_out",
            "Outgoing",
        )
        .unwrap();
    }

    #[test]
    fn bookmarks_round_trip_through_atomic_json() {
        let dir =
            std::env::temp_dir().join(format!("whatrust-bookmarks-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("bookmarks.json");
        let mut file = File::default();
        edit(
            &mut file,
            "add",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "ABCDEFGHIJKLMNOP",
            "Name",
        )
        .unwrap();
        jsonfile::save(&path, &file).unwrap();
        let loaded: File = match jsonfile::read(&path) {
            jsonfile::Loaded::Ok(file) => file,
            _ => panic!("bookmark file not readable"),
        };
        assert_eq!(loaded.items[0].name, "Name");
        assert_eq!(loaded.items[0].msg_token, "ABCDEFGHIJKLMNOP");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_writes_keep_all_bookmarks() {
        let dir =
            std::env::temp_dir().join(format!("whatrust-bookmarks-race-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("bookmarks.json");
        let threads: Vec<_> = (0..8)
            .map(|index| {
                let path = path.clone();
                std::thread::spawn(move || {
                    let _guard = crate::lock::guard(&GATE);
                    let mut file: File = match jsonfile::read(&path) {
                        jsonfile::Loaded::Ok(file) => file,
                        jsonfile::Loaded::Missing => File::default(),
                        _ => panic!("unexpected storage state"),
                    };
                    let token = format!("MESSAGE{index:016}");
                    edit(&mut file, "add", "456@c.us", &token, &token, "Name").unwrap();
                    jsonfile::save(&path, &file).unwrap();
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        let file: File = match jsonfile::read(&path) {
            jsonfile::Loaded::Ok(file) => file,
            _ => panic!("bookmark file not readable"),
        };
        assert_eq!(file.items.len(), 8);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_relinked_account_uses_a_separate_local_store() {
        let dir = std::env::temp_dir().join(format!(
            "whatrust-bookmarks-identity-{}",
            std::process::id()
        ));
        let first = store_path(&dir, "default", "123@c.us");
        let relinked = store_path(&dir, "default", "999@c.us");
        let other_profile = store_path(&dir, "acct-2", "123@c.us");
        std::fs::create_dir_all(first.parent().unwrap()).unwrap();
        let mut file = File::default();
        edit(
            &mut file,
            "add",
            "456@c.us",
            "ABCDEFGHIJKLMNOP",
            "ABCDEFGHIJKLMNOP",
            "Private",
        )
        .unwrap();
        jsonfile::save(&first, &file).unwrap();
        assert!(matches!(
            jsonfile::read::<File>(&relinked),
            jsonfile::Loaded::Missing
        ));
        assert!(matches!(
            jsonfile::read::<File>(&other_profile),
            jsonfile::Loaded::Missing
        ));
        let original: File = match jsonfile::read(&first) {
            jsonfile::Loaded::Ok(file) => file,
            _ => panic!("original bookmarks missing"),
        };
        assert_eq!(original.items[0].name, "Private");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn removing_an_account_cleans_its_bookmarks_and_preserves_other_accounts() {
        let dir =
            std::env::temp_dir().join(format!("whatrust-bookmarks-cleanup-{}", std::process::id()));
        let removed = store_path(&dir, "acct-1", "123@c.us");
        let kept = store_path(&dir, "acct-2", "456@c.us");
        std::fs::create_dir_all(removed.parent().unwrap()).unwrap();
        std::fs::create_dir_all(kept.parent().unwrap()).unwrap();
        jsonfile::save(&removed, &File::default()).unwrap();
        jsonfile::save(&removed, &File::default()).unwrap();
        jsonfile::save(&kept, &File::default()).unwrap();
        assert!(jsonfile::backup_path(&removed).exists());
        delete_account_data(&dir, "../acct-2");
        assert!(kept.exists());
        delete_account_data(&dir, "acct-1");
        assert!(!removed.parent().unwrap().exists());
        assert!(kept.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
