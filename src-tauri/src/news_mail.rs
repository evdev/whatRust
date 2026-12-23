//! Emails a news story with its photo, video or file.
//!
//! A `mailto:` link carries only text. On macOS, Apple Mail and Outlook accept
//! a draft with attachments through the system's share service. Any other mail
//! app, such as Gmail in a browser, gets the file through the clipboard: the
//! page opens the usual draft and the person pastes the file into it.
use crate::{downloads, lock, opener, voice};
use serde::Deserialize;
use std::{
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
use tauri::{ipc::Request, AppHandle, Manager, Webview};

/// Gmail and most mail services refuse more than this.
const MAX_FILE: usize = 25 * 1024 * 1024;
const MAX_HEAD: usize = 512 * 1024;
/// A draft can stay open for a while and still need its file.
const KEEP: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Deserialize, PartialEq)]
struct Head {
    subject: String,
    body: String,
    /// The same draft as a link, for a story without a file.
    #[serde(default)]
    url: String,
    #[serde(default)]
    name: String,
}

/// A little-endian length, that many bytes of JSON, then the file.
fn split(bytes: &[u8]) -> Result<(Head, &[u8]), String> {
    let (size, rest) = bytes.split_first_chunk::<4>().ok_or("bad_request")?;
    let size = u32::from_le_bytes(*size) as usize;
    if size > MAX_HEAD || size > rest.len() {
        return Err("bad_request".into());
    }
    let (head, file) = rest.split_at(size);
    if file.len() > MAX_FILE {
        return Err("too_large".into());
    }
    let head = serde_json::from_slice(head).map_err(|_| "bad_request")?;
    Ok((head, file))
}

fn folder(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?
        .join("news-mail"))
}

/// Remove files whose drafts are long finished.
fn clean(root: &Path, now: SystemTime) {
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|at| now.duration_since(at).is_ok_and(|age| age > KEEP));
        if old {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

pub fn clean_old(app: &AppHandle) {
    if let Ok(root) = folder(app) {
        clean(&root, SystemTime::now());
    }
}

/// Nothing says which account a file came from, so all of them go.
pub fn delete_all(app: &AppHandle) {
    if let Ok(root) = folder(app) {
        let _ = std::fs::remove_dir_all(root);
    }
}

fn save(root: &Path, name: &str, file: &[u8]) -> Result<PathBuf, String> {
    let fail = |error: std::io::Error| format!("news_mail: {error}");
    std::fs::create_dir_all(root).map_err(fail)?;
    let own = tempfile::Builder::new()
        .prefix("story-")
        .tempdir_in(root)
        .map_err(fail)?
        .keep();
    let path = own.join(downloads::sanitize_stage_filename(name));
    std::fs::write(&path, file).map_err(fail)?;
    Ok(path)
}

/// Returns `attached` when a draft with the file is opening, `copied` when the
/// file is on the clipboard and the page should open the link next, and `text`
/// when the link was opened without a file.
#[tauri::command]
pub async fn news_email(
    window: Webview,
    app: AppHandle,
    request: Request<'_>,
) -> Result<&'static str, String> {
    crate::integration::remote(&window)?;
    let generation = lock::unlocked_generation(&app)?;
    let bytes = voice::payload_limited(request.body(), MAX_FILE + MAX_HEAD)?;
    let (head, file) = split(&bytes)?;
    if file.is_empty() {
        let url = tauri::Url::parse(&head.url).map_err(|_| "bad_request")?;
        if url.scheme() != "mailto" {
            return Err("bad_request".into());
        }
        opener::open_url(&app, url);
        return Ok("text");
    }
    clean_old(&app);
    let path = save(&folder(&app)?, &head.name, file)?;
    lock::require_generation(&app, generation)?;
    let handed = hand_over(&app, head, path.clone()).await;
    if handed.is_err() {
        if let Some(own) = path.parent() {
            let _ = std::fs::remove_dir_all(own);
        }
    }
    handed
}

#[cfg(target_os = "macos")]
async fn hand_over(app: &AppHandle, head: Head, path: PathBuf) -> Result<&'static str, String> {
    let (done, result) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = done.send(mac::hand_over(&head.subject, &head.body, &path));
    })
    .map_err(|error| error.to_string())?;
    result.await.map_err(|error| error.to_string())?
}

#[cfg(not(target_os = "macos"))]
async fn hand_over(_: &AppHandle, _: Head, _: PathBuf) -> Result<&'static str, String> {
    Err("unsupported".into())
}

#[cfg(target_os = "macos")]
mod mac {
    use objc2::{
        msg_send,
        rc::Retained,
        runtime::{AnyClass, AnyObject, Bool},
    };
    use objc2_foundation::NSString;
    use std::path::Path;

    /// Mail apps known to take a draft with attachments from the share service.
    const TAKES_FILES: [&str; 2] = ["com.apple.mail", "com.microsoft.Outlook"];

    fn class(name: &std::ffi::CStr) -> Result<&'static AnyClass, String> {
        AnyClass::get(name).ok_or_else(|| "unsupported".to_string())
    }

    /// The app that opens `mailto:` links. Main thread only.
    unsafe fn mail_app() -> Option<String> {
        let link: Option<Retained<AnyObject>> =
            msg_send![class(c"NSURL").ok()?, URLWithString: &*NSString::from_str("mailto:")];
        let workspace: Option<Retained<AnyObject>> =
            msg_send![class(c"NSWorkspace").ok()?, sharedWorkspace];
        let app: Option<Retained<AnyObject>> =
            msg_send![&*workspace?, URLForApplicationToOpenURL: &*link?];
        let bundle: Option<Retained<AnyObject>> =
            msg_send![class(c"NSBundle").ok()?, bundleWithURL: &*app?];
        let id: Option<Retained<NSString>> = msg_send![&*bundle?, bundleIdentifier];
        id.map(|id| id.to_string())
    }

    unsafe fn list(items: &[&AnyObject]) -> Result<Retained<AnyObject>, String> {
        let list: Option<Retained<AnyObject>> = msg_send![class(c"NSMutableArray")?, array];
        let list = list.ok_or("unsupported")?;
        for item in items {
            let _: () = msg_send![&*list, addObject: *item];
        }
        Ok(list)
    }

    /// Main thread only, like everything in AppKit it calls.
    pub fn hand_over(subject: &str, body: &str, path: &Path) -> Result<&'static str, String> {
        let path = path.to_str().ok_or("bad_path")?;
        // SAFETY: each selector takes and returns the types named here, and the
        // caller runs this on the main thread.
        unsafe {
            let file: Option<Retained<AnyObject>> =
                msg_send![class(c"NSURL")?, fileURLWithPath: &*NSString::from_str(path)];
            let file = file.ok_or("bad_path")?;
            if mail_app().is_some_and(|id| TAKES_FILES.iter().any(|x| x.eq_ignore_ascii_case(&id)))
            {
                let service: Option<Retained<AnyObject>> = msg_send![
                    class(c"NSSharingService")?,
                    sharingServiceNamed: &*NSString::from_str("com.apple.share.Mail.compose")
                ];
                if let Some(service) = service {
                    let text = NSString::from_str(body);
                    let items = list(&[&text, &file])?;
                    let able: Bool = msg_send![&*service, canPerformWithItems: &*items];
                    if able.as_bool() {
                        let _: () = msg_send![&*service, setSubject: &*NSString::from_str(subject)];
                        let _: () = msg_send![&*service, performWithItems: &*items];
                        // The draft opens after this returns and still needs it.
                        std::mem::forget(service);
                        return Ok("attached");
                    }
                }
            }
            let board: Option<Retained<AnyObject>> =
                msg_send![class(c"NSPasteboard")?, generalPasteboard];
            let board = board.ok_or("unsupported")?;
            let _: isize = msg_send![&*board, clearContents];
            let wrote: Bool = msg_send![&*board, writeObjects: &*list(&[&file])?];
            if wrote.as_bool() {
                Ok("copied")
            } else {
                Err("clipboard".into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(head: &str, file: &[u8]) -> Vec<u8> {
        let mut out = (head.len() as u32).to_le_bytes().to_vec();
        out.extend(head.as_bytes());
        out.extend(file);
        out
    }

    #[test]
    fn a_draft_and_its_file_are_split_and_bad_sizes_refused() {
        let bytes = frame(r#"{"subject":"S","body":"B","name":"a.jpg"}"#, b"photo");
        let (head, file) = split(&bytes).unwrap();
        assert_eq!(
            (&*head.subject, &*head.name, file),
            ("S", "a.jpg", &b"photo"[..])
        );
        assert!(split(b"abc").is_err());
        assert!(split(&[255, 255, 255, 255, 1]).is_err());
        assert!(split(&frame("{", b"")).is_err());
        let big = frame(r#"{"subject":"","body":""}"#, &vec![0; MAX_FILE + 1]);
        assert_eq!(split(&big).unwrap_err(), "too_large");
    }

    #[test]
    fn files_keep_a_safe_name_and_go_after_a_day() {
        let root = tempfile::tempdir().unwrap();
        let path = save(root.path(), "../../over/there.jpg", b"photo").unwrap();
        assert!(path.starts_with(root.path()));
        assert_eq!(std::fs::read(&path).unwrap(), b"photo");
        clean(root.path(), SystemTime::now());
        assert!(path.exists());
        clean(root.path(), SystemTime::now() + KEEP * 2);
        assert!(!path.exists());
    }
}
