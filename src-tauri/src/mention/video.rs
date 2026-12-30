//! On-demand video transfer for a single selected notification message.
use super::{decode_base64, local_popup, popups};
use crate::{integration, lock};
use serde::Serialize;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::oneshot;

const CHUNK: usize = 384 * 1024;
const MAX_VIDEO: usize = 64 * 1024 * 1024;
const ERROR: &str = "Could not play this video. Open the chat to watch it.";
const TOO_LARGE: &str = "This video is too large to play here. Open the chat to watch it.";

pub(super) struct VideoTransfer {
    account: String,
    message: String,
    request: String,
    bytes: Vec<u8>,
    ready: Option<Arc<Vec<u8>>>,
    index: usize,
    mime: Option<&'static str>,
    done: Option<oneshot::Sender<Result<(), String>>>,
}

pub(super) struct VideoWindow {
    bytes: Arc<Vec<u8>>,
    mime: &'static str,
    position: f64,
    playing: bool,
    rate: f64,
    volume: f64,
    muted: bool,
}

#[derive(Serialize)]
pub struct VideoWindowInfo {
    size: usize,
    mime: &'static str,
    position: f64,
    playing: bool,
    rate: f64,
    volume: f64,
    muted: bool,
}

impl VideoTransfer {
    fn accepts(&self, account: &str, request: &str, current: Option<(&str, &str, bool)>) -> bool {
        self.account == account
            && self.request == request
            && current == Some((self.account.as_str(), self.message.as_str(), true))
    }

    fn receive(
        &mut self,
        index: usize,
        data: &str,
        done: bool,
        error: Option<&str>,
    ) -> Result<bool, String> {
        if let Some(code) = error {
            return Err(if code == "too_large" {
                TOO_LARGE
            } else {
                ERROR
            }
            .into());
        }
        if index != self.index || data.len() > CHUNK / 3 * 4 + 8 {
            return Err(ERROR.into());
        }
        if !data.is_empty() {
            let bytes = decode_base64(data).map_err(|_| ERROR)?;
            if bytes.is_empty()
                || bytes.len() > CHUNK
                || self.bytes.len().saturating_add(bytes.len()) > MAX_VIDEO
            {
                return Err(TOO_LARGE.into());
            }
            self.bytes.extend_from_slice(&bytes);
            self.index += 1;
        }
        if done {
            self.mime = video_mime(&self.bytes);
            if self.mime.is_none() {
                return Err(ERROR.into());
            }
            self.ready = Some(Arc::new(std::mem::take(&mut self.bytes)));
        }
        Ok(done)
    }
}

#[derive(Serialize)]
pub struct VideoInfo {
    request: String,
    size: usize,
    mime: &'static str,
}

fn video_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
        Some("video/mp4")
    } else if bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) {
        Some("video/webm")
    } else {
        None
    }
}

pub(super) fn clear(app: &AppHandle, label: &str) {
    let state = popups(app);
    if let Some(mut transfer) = lock::guard(&state.video).remove(label) {
        if let Some(done) = transfer.done.take() {
            let _ = done.send(Err(ERROR.into()));
        }
    };
}

pub(super) fn clear_windows(app: &AppHandle) {
    lock::guard(&popups(app).video_windows).clear();
}

fn clear_request(app: &AppHandle, label: &str, request: &str) {
    let state = popups(app);
    let mut transfers = lock::guard(&state.video);
    if transfers.get(label).is_some_and(|t| t.request == request) {
        transfers.remove(label);
    }
}

#[tauri::command]
pub async fn mention_video_load(
    window: tauri::Webview,
    app: AppHandle,
) -> Result<VideoInfo, String> {
    if !local_popup(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let label = window.label().to_owned();
    let request = popups(&app)
        .next_video
        .fetch_add(1, Ordering::Relaxed)
        .to_string();
    let (tx, rx) = oneshot::channel();
    let (account, message, identity) = {
        let state = popups(&app);
        let inner = lock::guard(&state.inner);
        let card = inner.cards.get(&label).ok_or(ERROR)?;
        if !card.video {
            return Err(ERROR.into());
        }
        let account = card.account_label.clone();
        let message = card.msg_id.clone();
        let mut transfers = lock::guard(&state.video);
        if transfers.contains_key(&label) {
            return Err(ERROR.into());
        }
        transfers.insert(
            label.clone(),
            VideoTransfer {
                account: account.clone(),
                message: message.clone(),
                request: request.clone(),
                bytes: Vec::new(),
                ready: None,
                index: 0,
                mime: None,
                done: Some(tx),
            },
        );
        (account, message, card.identity_address.clone())
    };
    let args = (
        serde_json::to_string(&message).unwrap(),
        serde_json::to_string(&label).unwrap(),
        serde_json::to_string(&request).unwrap(),
        serde_json::to_string(&identity).unwrap(),
    );
    let script = format!(
        "window.__whatrustMentionVideo&&window.__whatrustMentionVideo({},{},{},{})",
        args.0, args.1, args.2, args.3
    );
    let sent = app
        .get_webview(&account)
        .is_some_and(|view| view.eval(script).is_ok());
    if !sent {
        clear_request(&app, &label, &request);
        return Err(ERROR.into());
    }
    match tokio::time::timeout(Duration::from_secs(180), rx).await {
        Ok(Ok(Ok(()))) => {}
        Ok(Ok(Err(e))) => {
            clear_request(&app, &label, &request);
            return Err(e);
        }
        _ => {
            clear_request(&app, &label, &request);
            return Err(ERROR.into());
        }
    }
    let state = popups(&app);
    let transfers = lock::guard(&state.video);
    let t = transfers
        .get(&label)
        .filter(|t| t.request == request)
        .ok_or(ERROR)?;
    Ok(VideoInfo {
        request,
        size: t.ready.as_ref().ok_or(ERROR)?.len(),
        mime: t.mime.ok_or(ERROR)?,
    })
}

/// Each bounded chunk is accepted only from the account and message that own the popup.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // The IPC fields are separate bridge arguments.
pub fn mention_video_feed(
    window: tauri::Webview,
    app: AppHandle,
    label: String,
    request: String,
    index: usize,
    data: String,
    done: bool,
    error: Option<String>,
) -> Result<(), String> {
    integration::remote(&window)?;
    lock::require_unlocked(&app)?;
    let state = popups(&app);
    let current = {
        let inner = lock::guard(&state.inner);
        inner
            .cards
            .get(&label)
            .map(|c| (c.account_label.clone(), c.msg_id.clone(), c.video))
    };
    let mut transfers = lock::guard(&state.video);
    let t = transfers.get_mut(&label).ok_or("closed")?;
    let selected = current
        .as_ref()
        .map(|(account, message, video)| (account.as_str(), message.as_str(), *video));
    if !t.accepts(window.label(), &request, selected) {
        return Err("forbidden".into());
    }
    if t.done.is_none() {
        return Err("closed".into());
    }
    let result = t.receive(index, &data, done, error.as_deref());
    match result {
        Ok(false) => Ok(()),
        Ok(true) => {
            if let Some(tx) = t.done.take() {
                let _ = tx.send(Ok(()));
            }
            Ok(())
        }
        Err(e) => {
            if let Some(tx) = t.done.take() {
                let _ = tx.send(Err(e.clone()));
            }
            Err(e)
        }
    }
}

#[tauri::command]
pub fn mention_video_chunk(
    window: tauri::Webview,
    app: AppHandle,
    request: String,
    offset: usize,
) -> Result<String, String> {
    if !local_popup(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let label = window.label();
    let state = popups(&app);
    let inner = lock::guard(&state.inner);
    let card = inner.cards.get(label).ok_or(ERROR)?;
    let transfers = lock::guard(&state.video);
    let t = transfers
        .get(label)
        .filter(|t| {
            t.request == request
                && t.message == card.msg_id
                && t.account == card.account_label
                && t.mime.is_some()
        })
        .ok_or(ERROR)?;
    let bytes = t.ready.as_ref().ok_or(ERROR)?;
    if offset >= bytes.len() || !offset.is_multiple_of(CHUNK) {
        return Err(ERROR.into());
    }
    Ok(crate::window::base64_encode(
        &bytes[offset..(offset + CHUNK).min(bytes.len())],
    ))
}

#[tauri::command]
pub fn mention_video_release(
    window: tauri::Webview,
    app: AppHandle,
    request: String,
) -> Result<(), String> {
    if !local_popup(&window) {
        return Err("forbidden".into());
    }
    clear_request(&app, window.label(), &request);
    Ok(())
}

/// Open a local player that owns its video independently of the notification.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // The IPC fields are separate player state arguments.
pub async fn mention_video_popout(
    window: tauri::Webview,
    app: AppHandle,
    request: String,
    position: f64,
    playing: bool,
    rate: f64,
    volume: f64,
    muted: bool,
    interruption_id: Option<String>,
) -> Result<(), String> {
    if !local_popup(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    if !position.is_finite() || !rate.is_finite() || !volume.is_finite() {
        return Err(ERROR.into());
    }
    if interruption_id.as_ref().is_some_and(|id| {
        !id.starts_with("video-")
            || id.len() > 128
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    }) {
        return Err(ERROR.into());
    }
    let opener_label = window.label().to_owned();
    let source = {
        let state = popups(&app);
        let inner = lock::guard(&state.inner);
        let card = inner.cards.get(window.label()).ok_or(ERROR)?;
        let transfers = lock::guard(&state.video);
        let t = transfers
            .get(window.label())
            .filter(|t| {
                t.request == request
                    && t.message == card.msg_id
                    && t.account == card.account_label
                    && card.video
            })
            .ok_or(ERROR)?;
        VideoWindow {
            bytes: Arc::clone(t.ready.as_ref().ok_or(ERROR)?),
            mime: t.mime.ok_or(ERROR)?,
            position: position.max(0.0),
            playing,
            rate: rate.clamp(0.5, 2.0),
            volume: volume.clamp(0.0, 1.0),
            muted,
        }
    };
    let id = popups(&app).next_video.fetch_add(1, Ordering::Relaxed);
    let label = format!("video-popout-notification-{id:032x}");
    lock::guard(&popups(&app).video_windows).insert(label.clone(), source);
    let (tx, rx) = oneshot::channel();
    let handle = app.clone();
    let cleanup_label = label.clone();
    if app
        .run_on_main_thread(move || {
            let result = (|| {
                lock::require_unlocked(&handle)?;
                let builder = WebviewWindowBuilder::new(
                    &handle,
                    &label,
                    WebviewUrl::App("notification-video.html".into()),
                )
                .initialization_script(crate::i18n::init_script())
                .title(crate::i18n::tr("Vídeo do WhatsApp"))
                .min_inner_size(300.0, 200.0)
                .decorations(true)
                .resizable(true)
                .visible(false)
                .on_navigation(integration::local_url)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
                let (builder, opening) = crate::video_placement::VIDEO.restore(&handle, builder);
                let win = builder.build().map_err(|_| ERROR.to_string())?;
                crate::video_placement::VIDEO.track(&handle, &win, opening);
                let closed_app = handle.clone();
                let closed_label = label.clone();
                win.on_window_event(move |event| {
                    if matches!(event, WindowEvent::Destroyed) {
                        crate::media_interruption::close_video_view(&closed_label);
                        lock::guard(&popups(&closed_app).video_windows).remove(&closed_label);
                    }
                });
                if !lock::is_unlocked(&handle) || win.show().is_err() {
                    let _ = win.destroy();
                    return Err(ERROR.into());
                }
                if let Some(id) = interruption_id.as_deref() {
                    crate::media_interruption::transfer_video_view(&opener_label, id, &label);
                }
                Ok(())
            })();
            if result.is_err() {
                lock::guard(&popups(&handle).video_windows).remove(&label);
            }
            let _ = tx.send(result);
        })
        .is_err()
    {
        lock::guard(&popups(&app).video_windows).remove(&cleanup_label);
        return Err(ERROR.into());
    }
    rx.await.map_err(|_| ERROR.to_string())?
}

fn local_video_window(window: &tauri::Webview) -> bool {
    window.label().starts_with("video-popout-notification-")
        && window.url().is_ok_and(|url| integration::local_url(&url))
}

#[tauri::command]
pub fn notification_video_info(
    window: tauri::Webview,
    app: AppHandle,
) -> Result<VideoWindowInfo, String> {
    if !local_video_window(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let state = popups(&app);
    let videos = lock::guard(&state.video_windows);
    let video = videos.get(window.label()).ok_or(ERROR)?;
    Ok(VideoWindowInfo {
        size: video.bytes.len(),
        mime: video.mime,
        position: video.position,
        playing: video.playing,
        rate: video.rate,
        volume: video.volume,
        muted: video.muted,
    })
}

#[tauri::command]
pub fn notification_video_chunk(
    window: tauri::Webview,
    app: AppHandle,
    offset: usize,
) -> Result<String, String> {
    if !local_video_window(&window) {
        return Err("forbidden".into());
    }
    lock::require_unlocked(&app)?;
    let state = popups(&app);
    let videos = lock::guard(&state.video_windows);
    let video = videos.get(window.label()).ok_or(ERROR)?;
    if offset >= video.bytes.len() || !offset.is_multiple_of(CHUNK) {
        return Err(ERROR.into());
    }
    Ok(crate::window::base64_encode(
        &video.bytes[offset..(offset + CHUNK).min(video.bytes.len())],
    ))
}

#[cfg(test)]
mod tests {
    use super::{video_mime, VideoTransfer, VideoWindow, CHUNK, MAX_VIDEO};
    use std::sync::Arc;
    #[test]
    fn only_video_containers_are_accepted() {
        assert_eq!(video_mime(b"\0\0\0\x18ftypisom"), Some("video/mp4"));
        assert_eq!(video_mime(&[0x1a, 0x45, 0xdf, 0xa3, 0]), Some("video/webm"));
        assert_eq!(video_mime(b"not a video"), None);
    }

    fn transfer() -> VideoTransfer {
        VideoTransfer {
            account: "wa-a".into(),
            message: "message-a".into(),
            request: "7".into(),
            bytes: Vec::new(),
            ready: None,
            index: 0,
            mime: None,
            done: None,
        }
    }

    #[test]
    fn transfer_is_bound_to_the_account_request_and_selected_message() {
        let t = transfer();
        assert!(t.accepts("wa-a", "7", Some(("wa-a", "message-a", true))));
        assert!(!t.accepts("wa-b", "7", Some(("wa-a", "message-a", true))));
        assert!(!t.accepts("wa-a", "8", Some(("wa-a", "message-a", true))));
        assert!(!t.accepts("wa-a", "7", Some(("wa-a", "message-b", true))));
        assert!(!t.accepts("wa-a", "7", Some(("wa-a", "message-a", false))));
    }

    #[test]
    fn video_chunks_are_ordered_bounded_and_validated() {
        let mut t = transfer();
        let data = crate::window::base64_encode(b"\0\0\0\x18ftypisom");
        assert!(t.receive(1, &data, false, None).is_err());
        assert_eq!(t.receive(0, &data, false, None), Ok(false));
        assert_eq!(t.receive(1, "", true, None), Ok(true));
        assert_eq!(t.mime, Some("video/mp4"));
        let mut bad = transfer();
        assert!(bad.receive(0, "!!!!", false, None).is_err());
        assert!(bad
            .receive(0, &"A".repeat(CHUNK / 3 * 4 + 12), false, None)
            .is_err());
        bad.bytes.resize(MAX_VIDEO, 0);
        assert!(bad.receive(0, "AAAA", false, None).is_err());
    }

    #[test]
    fn popped_out_video_survives_notification_cleanup() {
        let mut transfer = transfer();
        let data = crate::window::base64_encode(b"\0\0\0\x18ftypisom");
        assert_eq!(transfer.receive(0, &data, false, None), Ok(false));
        assert_eq!(transfer.receive(1, "", true, None), Ok(true));
        let window = VideoWindow {
            bytes: Arc::clone(transfer.ready.as_ref().unwrap()),
            mime: transfer.mime.unwrap(),
            position: 2.0,
            playing: true,
            rate: 1.0,
            volume: 1.0,
            muted: false,
        };
        drop(transfer);
        assert_eq!(window.bytes.as_slice(), b"\0\0\0\x18ftypisom");
        assert_eq!(window.mime, "video/mp4");
    }
}
