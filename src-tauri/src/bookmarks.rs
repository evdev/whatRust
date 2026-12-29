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
    /// LID stores already imported into this phone account.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    imported_lids: Vec<String>,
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
    /// Other ids the page knows for this direct chat (`@lid` / `@c.us`).
    #[serde(default)]
    chat_aliases: Vec<String>,
}

pub(crate) fn profile(window: &Webview, app: &AppHandle) -> Result<String, String> {
    integration::remote(window)?;
    lock::require_unlocked(app)?;
    let id = accounts::id_from_label(window.label())
        .filter(|id| crate::todo::valid_account_id(id))
        .ok_or("forbidden")?;
    require_profile(id, accounts::load_checked(app))?;
    Ok(id.to_owned())
}

fn require_profile(
    id: &str,
    accounts: Result<accounts::AccountsFile, String>,
) -> Result<(), String> {
    if !accounts?.accounts.iter().any(|a| a.id == id) {
        return Err("forbidden".into());
    }
    Ok(())
}

pub(crate) async fn identity(window: &Webview) -> Result<(String, Option<String>), String> {
    identity_from(window, "(() => { const a=window.__wrMediaAccountIdentity?.() || ''; const lid=window.__wrLegacyAccountIdentity?.() || ''; return a && a === window.__wrMediaAccountIdentity?.() ? a+'|'+lid : ''; })()").await
}

/// The news reader's account, which is also known while WhatsApp is offline.
/// Only for its own stories and marks: everything else uses `identity`.
pub(crate) async fn news_identity(window: &Webview) -> Result<(String, Option<String>), String> {
    identity_from(
        window,
        "(() => { const a=window.__wrNewsAccountIdentity?.() || ''; return a ? a+'|' : ''; })()",
    )
    .await
}

async fn identity_from(window: &Webview, script: &str) -> Result<(String, Option<String>), String> {
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    window
        .eval_with_callback(script, move |value| {
            let _ = tx.try_send(value);
        })
        .map_err(|_| "identity_unavailable")?;
    let raw = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .map_err(|_| "identity_unavailable")?
        .ok_or("identity_unavailable")?;
    let text: String = serde_json::from_str(&raw).map_err(|_| "identity_unavailable")?;
    let (phone, lid) = text.split_once('|').ok_or("identity_unavailable")?;
    if phone.len() > 100
        || !phone.ends_with("@c.us")
        || crate::todo::identity_digest(phone).is_err()
    {
        return Err("identity_unavailable".into());
    }
    let lid = if lid.is_empty() {
        None
    } else {
        crate::todo::legacy_lid_digest(phone, Some(lid))?;
        Some(lid.to_string())
    };
    Ok((phone.to_string(), lid))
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

fn load_file(path: &std::path::Path) -> Result<File, String> {
    match jsonfile::read(path) {
        jsonfile::Loaded::Ok(file) | jsonfile::Loaded::Recovered(file) => Ok(file),
        jsonfile::Loaded::Missing => Ok(File::default()),
        jsonfile::Loaded::Corrupt => Err("bookmark_storage_corrupt".into()),
    }
}

fn import_legacy_lid(
    root: &std::path::Path,
    account: &str,
    phone: &str,
    lid: Option<&str>,
    file: &mut File,
) -> Result<bool, String> {
    let Some(lid) = lid else { return Ok(false) };
    crate::todo::legacy_lid_digest(phone, Some(lid))?;
    let marker = format!("{:x}", Sha256::digest(lid.as_bytes()));
    if file.imported_lids.contains(&marker) {
        return Ok(false);
    }
    let path = store_path(root, account, lid);
    let old = match jsonfile::read::<File>(&path) {
        jsonfile::Loaded::Ok(file) | jsonfile::Loaded::Recovered(file) => file,
        jsonfile::Loaded::Missing => return Ok(false),
        jsonfile::Loaded::Corrupt => return Err("bookmark_storage_corrupt".into()),
    };
    for item in old.items {
        if !file
            .items
            .iter()
            .any(|have| have.chat_id == item.chat_id && have.msg_token == item.msg_token)
        {
            file.items.push(item);
        }
    }
    // Keep the old file as a recovery copy, but never re-import deleted items.
    file.imported_lids.push(marker);
    Ok(true)
}

fn canonical_chat(chat: &str) -> Option<String> {
    let canonical = crate::todo::canonical_chat_id(chat)?;
    Some(
        canonical
            .strip_suffix("@s.whatsapp.net")
            .map_or(canonical.clone(), |local| format!("{local}@c.us")),
    )
}
/// Only a direct chat has a second id, and it is the other kind: phone or LID.
/// Aliases only widen the lookup inside the verified identity's own store.
fn direct_aliases(chat_id: &str, aliases: &[String]) -> Vec<String> {
    let other = if chat_id.ends_with("@c.us") {
        "@lid"
    } else if chat_id.ends_with("@lid") {
        "@c.us"
    } else {
        return Vec::new();
    };
    aliases
        .iter()
        .take(4)
        .filter_map(|alias| canonical_chat(alias))
        .filter(|alias| alias.ends_with(other))
        .collect()
}

fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 160
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[allow(clippy::too_many_arguments)]
fn apply_change(
    file: &mut File,
    action: &str,
    chat_id: &str,
    aliases: &[String],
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
        .position(|item| item.chat_id == chat_id && item.msg_token == token)
        .or_else(|| {
            file.items
                .iter()
                .position(|item| aliases.contains(&item.chat_id) && item.msg_token == token)
        });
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
                                canonical_chat(chat)
                                    .is_some_and(|chat| chat == chat_id || aliases.contains(&chat))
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
    let generation = lock::unlocked_generation(&app)?;
    let BookmarkRequest {
        action,
        chat_id,
        expected_identity,
        msg_token,
        msg_id,
        name,
        sent_at,
        chat_aliases,
    } = request;
    let account = profile(&window, &app)?;
    let (who, lid) = identity(&window).await?;
    if who != expected_identity
        || profile(&window, &app)? != account
        || identity(&window).await? != (who.clone(), lid.clone())
    {
        return Err("bad_request".into());
    }
    let chat_id = canonical_chat(&chat_id).ok_or("bad_request")?;
    let aliases = direct_aliases(&chat_id, &chat_aliases);
    let _guard = crate::lock::guard(&GATE);
    lock::require_generation(&app, generation)?;
    if profile(&window, &app)? != account {
        return Err("forbidden".into());
    }
    let path = path(&app, &account, &who)?;
    let mut file = load_file(&path)?;
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    if import_legacy_lid(&root, &account, &who, lid.as_deref(), &mut file)? {
        jsonfile::save(&path, &file).map_err(|e| e.to_string())?;
    }
    if action != "list" {
        apply_change(
            &mut file, &action, &chat_id, &aliases, msg_token, msg_id, name, sent_at,
        )?;
        jsonfile::save(&path, &file).map_err(|e| e.to_string())?;
    }
    let mut items: Vec<_> = file
        .items
        .into_iter()
        .filter(|item| item.chat_id == chat_id || aliases.contains(&item.chat_id))
        .collect();
    items.sort_by(|a, b| {
        b.created_at
            .cmp(&a.created_at)
            .then_with(|| a.msg_token.cmp(&b.msg_token))
    });
    Ok(items)
}

fn delete_account_data(root: &std::path::Path, account: &str) -> Result<(), String> {
    if !crate::todo::valid_account_id(account) {
        return Err("bad_account".into());
    }
    let path = root.join("bookmarks").join(account);
    match std::fs::remove_dir_all(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!(
            "Could not remove bookmarks {}: {error}",
            path.display()
        )),
    }
}

pub fn delete_account(app: &AppHandle, account: &str) -> Result<(), String> {
    let _guard = crate::lock::guard(&GATE);
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    delete_account_data(&dir, account)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_check_rejects_unreadable_and_removed_profiles() {
        assert_eq!(
            require_profile("default", Err("accounts_corrupt".into())),
            Err("accounts_corrupt".into())
        );
        assert!(require_profile("default", Ok(accounts::AccountsFile::default())).is_ok());
        assert_eq!(
            require_profile("acct-unknown", Ok(accounts::AccountsFile::default())),
            Err("forbidden".into())
        );
    }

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
            &[],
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
            &[],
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
    fn a_bookmark_saved_under_the_other_direct_id_is_found() {
        let aliases = direct_aliases(
            "456@c.us",
            &["999@lid".into(), "1@g.us".into(), "777@c.us".into()],
        );
        assert_eq!(aliases, vec!["999@lid".to_string()]);
        assert!(direct_aliases("1@g.us", &["999@lid".into()]).is_empty());
        let mut file = File::default();
        let token = "ABCDEFGHIJKLMNOP";
        edit(&mut file, "add", "999@lid", token, token, "Old").unwrap();
        apply_change(
            &mut file,
            "remove",
            "456@c.us",
            &aliases,
            Some(token.into()),
            None,
            None,
            None,
        )
        .unwrap();
        assert!(file.items.is_empty());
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
    fn legacy_lid_bookmarks_import_once_without_overwriting_phone_bookmarks() {
        let dir =
            std::env::temp_dir().join(format!("whatrust-bookmarks-lid-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let old_path = store_path(&dir, "default", "999@lid");
        std::fs::create_dir_all(old_path.parent().unwrap()).unwrap();
        let mut old = File::default();
        edit(&mut old, "add", "456@c.us", "SHARED", "SHARED", "old name").unwrap();
        edit(
            &mut old,
            "add",
            "456@c.us",
            "OLDONLY",
            "OLDONLY",
            "old bookmark",
        )
        .unwrap();
        jsonfile::save(&old_path, &old).unwrap();
        let mut current = File::default();
        edit(
            &mut current,
            "add",
            "456@c.us",
            "SHARED",
            "SHARED",
            "current name",
        )
        .unwrap();
        assert!(
            import_legacy_lid(&dir, "default", "111@c.us", Some("999@lid"), &mut current).unwrap()
        );
        assert_eq!(current.items.len(), 2);
        assert_eq!(
            current
                .items
                .iter()
                .find(|item| item.msg_token == "SHARED")
                .unwrap()
                .name,
            "current name"
        );
        let phone_path = store_path(&dir, "default", "111@c.us");
        jsonfile::save(&phone_path, &current).unwrap();
        let mut reloaded = load_file(&phone_path).unwrap();
        edit(&mut reloaded, "remove", "456@c.us", "OLDONLY", "", "").unwrap();
        assert!(
            !import_legacy_lid(&dir, "default", "111@c.us", Some("999@lid"), &mut reloaded)
                .unwrap()
        );
        assert_eq!(reloaded.items.len(), 1);
        assert!(
            old_path.exists(),
            "the original remains available for recovery"
        );
        assert!(
            import_legacy_lid(&dir, "default", "111@c.us", Some("222@c.us"), &mut reloaded)
                .is_err()
        );
        let _ = std::fs::remove_dir_all(dir);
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
        assert!(delete_account_data(&dir, "../acct-2").is_err());
        assert!(kept.exists());
        delete_account_data(&dir, "acct-1").unwrap();
        assert!(!removed.parent().unwrap().exists());
        assert!(kept.exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn failed_bookmark_cleanup_reports_the_path_and_keeps_data() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bookmarks").join("default");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"saved data").unwrap();
        let error = delete_account_data(dir.path(), "default").unwrap_err();
        assert!(error.contains(&path.display().to_string()));
        assert_eq!(std::fs::read(path).unwrap(), b"saved data");
    }
}
