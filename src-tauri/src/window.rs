use crate::accounts::{self, Account, ActiveAccount};
use crate::i18n::{tr, trf};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::{NewWindowFeatures, NewWindowResponse};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

/// Recent desktop Chrome UA (Linux, Windows). WhatsApp Web rejects the default
/// WebKitGTK UA. Bump the major version occasionally, and keep it in sync with the
/// client-hints shim in `resources/bridge.js` (brands/fullVersionList/uaFullVersion).
///
/// Per-OS variants: on Windows WebView2 exposes REAL Chromium client hints with
/// platform "Windows", so each OS claims the Chrome build that actually matches
/// its platform token. macOS is different, see [`user_agent`].
///
/// NOTE (Linux): setting this alone is NOT enough — WebKitGTK's site-specific
/// quirks override the embedder UA for web.whatsapp.com with a fake macOS Safari
/// string. `enable_webview_media` turns quirks off so this UA actually reaches
/// the site.
#[cfg(target_os = "linux")]
pub const CHROME_UA: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
#[cfg(target_os = "windows")]
pub const CHROME_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

/// The user agent an account window presents.
///
/// macOS (issue #15): the engine is WKWebView, i.e. Safari's WebKit. Claiming to
/// be Chrome there made WhatsApp pick its Chromium calling path, which WebKit
/// can't run ("Your browser doesn't support calling") even though WebRTC is
/// present — with a Safari UA calls work. Safari is a browser WhatsApp Web
/// supports, and it is what the engine really is, so present the Safari release
/// that ships with the running macOS.
#[cfg(not(target_os = "macos"))]
fn user_agent() -> String {
    CHROME_UA.to_string()
}

#[cfg(target_os = "macos")]
fn user_agent() -> String {
    use objc2_foundation::NSProcessInfo;
    let major = NSProcessInfo::processInfo()
        .operatingSystemVersion()
        .majorVersion;
    safari_ua(major.max(0) as u64)
}

/// Safari's UA for a macOS major version. Safari freezes the OS token at
/// `10_15_7`; its own version is the OS major + 3 up to macOS 15 (Safari 18), and
/// equal to it from macOS 26 on, when both moved to year-based numbering.
#[cfg(any(target_os = "macos", test))]
fn safari_ua(macos_major: u64) -> String {
    let safari = if macos_major >= 26 {
        macos_major
    } else {
        macos_major.max(11) + 3
    };
    format!(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/{safari}.0 Safari/605.1.15"
    )
}

const BRIDGE_JS: &str = include_str!("../resources/bridge.js");
/// Hides WhatsApp's "get the desktop app" prompts (issue #83, upsell.js).
const UPSELL_JS: &str = include_str!("../resources/upsell.js");
/// Opens WhatsApp's socket-worker bootstrap as a classic worker. As a module
/// worker it dies on importScripts and the chat list never leaves the splash.
const CLASSIC_WORKER_JS: &str = include_str!("../resources/classic-worker.js");
/// Opens (or closes) the privacy blur panel in an account page (privacy.js).
#[cfg(windows)]
pub(crate) const PRIVACY_PANEL_JS: &str =
    "window.__whatrustPrivacy&&window.__whatrustPrivacy.panel()";
/// Linux only: makes attaching a video work on WebKitGTK (see the file header).
const MEDIA_JS: &str = if cfg!(target_os = "linux") {
    include_str!("../resources/media.js")
} else {
    ""
};

/// WebView2 arguments that keep a minimized or hidden WhatsApp page on its
/// normal timer cadence. Chromium otherwise clamps timers to one a second,
/// then to one a minute after about five minutes, and the socket goes quiet.
///
/// This replaces wry's defaults, so the smart-screen flags and the autoplay
/// policy wry would have passed are included here. One `--disable-features`
/// list: Chromium keeps the last copy of that switch and drops the earlier one.
pub(crate) const WEBVIEW2_SYNC_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,IntensiveWakeUpThrottling,CalculateNativeWinOcclusion --disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --autoplay-policy=no-user-gesture-required";

/// WebKit feature ids whose default slows timers the longer a hidden page sits
/// unused. The public id drops a trailing `Enabled`.
#[cfg(any(target_os = "linux", test))]
fn suspends_hidden_sync(id: &str) -> bool {
    matches!(
        id,
        "HiddenPageDOMTimerThrottling"
            | "HiddenPageDOMTimerThrottlingEnabled"
            | "HiddenPageDOMTimerThrottlingAutoIncreases"
            | "PageVisibilityBasedProcessSuppression"
            | "PageVisibilityBasedProcessSuppressionEnabled"
    )
}

/// Tell open WhatsApp pages whether to show the source-device icon.
/// `device.js` installs `window.__whatrustDevicePrefs`.
pub(crate) fn push_device_icons(app: &AppHandle, enabled: bool) {
    let script = format!("window.__whatrustDevicePrefs&&window.__whatrustDevicePrefs({enabled})");
    for (label, view) in app.webviews() {
        if label.starts_with("wa-") {
            let _ = view.eval(&script);
        }
    }
}

/// PDF.js for the scheduled-attachment preview. It is close to 2 MB of source,
/// so a page gets it on the first PDF instead of at every load. The event
/// tells schedule-pdf-preview.js that it has run.
const PDF_PREVIEW_JS: &str = concat!(
    include_str!("../resources/schedule-pdf-vendor.js"),
    "\n;window.dispatchEvent(new Event(\"whatrust-pdf-ready\"));"
);

#[tauri::command]
pub fn load_pdf_preview(window: tauri::Webview, app: AppHandle) -> Result<(), String> {
    crate::integration::remote(&window)?;
    crate::lock::require_unlocked(&app)?;
    window.eval(PDF_PREVIEW_JS).map_err(|err| err.to_string())
}

pub(crate) fn push_message_actions(app: &AppHandle, enabled: bool) {
    let script = format!("window.__wrMessageActionsPrefs?.({enabled})");
    for (label, view) in app.webviews() {
        if label.starts_with("wa-") {
            let _ = view.eval(&script);
        }
    }
}

fn news_video_frames_script(enabled: bool) -> String {
    format!("window.__wrNewsPrefs?.({enabled})")
}

pub(crate) fn push_news_video_frames(app: &AppHandle, enabled: bool) {
    let script = news_video_frames_script(enabled);
    for (label, view) in app.webviews() {
        if label.starts_with("wa-") {
            let _ = view.eval(&script);
        }
    }
}

/// WA-JS at document start breaks WhatsApp's login page (the QR never paints).
/// wajs-start.js runs it once the chat list exists.
fn wajs_when_ready() -> String {
    let mut script = String::from(include_str!("../resources/wajs-start.js"));
    script.push_str("\nwindow.__wrWajsStart(function(){\n");
    script.push_str(include_str!("../resources/wppconnect-wa.js"));
    // conn.main_init is listened for, not replayed. A second account often
    // reaches main ready while this script is still evaluating, so isReady
    // stays false and every feature waiting on it (voice included) never arms.
    // The chat API is already on the page once the loader has injected.
    script.push_str(
        r#"
},function(){
window.__wrScheduleDeliveryStart?.();
(function releaseStuckLoader(){
  try{
    var w=window.WPP;
    if(w&&w.loader&&w.isInjected&&!w.isReady&&w.conn&&typeof w.conn.isMainReady==="function"&&w.conn.isMainReady()){
      w.loader.isReady=true;
      var t=window.__TAURI__;
      if(t&&t.core&&typeof t.core.invoke==="function")t.core.invoke("dlog",{msg:"wajs: released stuck loader"}).catch(function(){});
    }
  }catch(e){}
  try{if(window.WPP&&window.WPP.isReady){window.dispatchEvent(new Event("whatrust-calendar-source-ready"));return;}}catch(e){}
  setTimeout(releaseStuckLoader,500);
})();
});"#,
    );
    script
}

/// Platform routing keeps the existing non-Windows account-window flow.
pub fn open_account_window(app: &AppHandle, account: &Account, hidden: bool) -> tauri::Result<()> {
    take_over_scheduled_account(app, &accounts::window_label(&account.id));
    #[cfg(windows)]
    {
        crate::sessions::open_account(app, account, hidden)
    }
    #[cfg(not(windows))]
    {
        if crate::sessions::enabled() {
            crate::sessions::open_account(app, account, hidden)
        } else {
            build_account_window(app, account, hidden).map(|_| ())
        }
    }
}

#[derive(Default)]
pub(crate) struct ScheduledAccountViews(std::sync::Mutex<std::collections::HashSet<String>>);

pub(crate) fn is_scheduled_account(app: &AppHandle, label: &str) -> bool {
    app.try_state::<ScheduledAccountViews>()
        .is_some_and(|views| crate::lock::guard(&views.0).contains(label))
}

pub(crate) fn take_over_scheduled_account(app: &AppHandle, label: &str) -> bool {
    app.try_state::<ScheduledAccountViews>()
        .is_some_and(|views| crate::lock::guard(&views.0).remove(label))
}

/// Called from the scheduler worker. A temporary view uses the normal account
/// profile but never becomes the selected account during its background load.
pub(crate) fn scheduler_open_account(app: &AppHandle, id: &str) -> bool {
    let _accounts = accounts::lock_mutations();
    let label = accounts::window_label(id);
    if !crate::lock::is_unlocked(app) || app.get_webview(&label).is_some() {
        return false;
    }
    let Some(account) = accounts::load(app)
        .accounts
        .into_iter()
        .find(|a| a.id == id)
    else {
        return false;
    };
    crate::lock::guard(&app.state::<ScheduledAccountViews>().0).insert(label.clone());
    let opened = if crate::sessions::enabled() {
        crate::sessions::warm_account(app, &account)
    } else {
        build_account_window(app, &account, true).map(|_| ())
    };
    if let Err(err) = opened {
        crate::dlog::log(&format!("scheduled account: background load failed: {err}"));
        scheduler_release_account(app, id);
        return false;
    }
    true
}

pub(crate) fn scheduler_release_account(app: &AppHandle, id: &str) {
    let label = accounts::window_label(id);
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if take_over_scheduled_account(&handle, &label) {
            release_account_webview(&handle, &label);
        }
    });
}

// Keep navigation, injection and download hooks identical across platform builders.
macro_rules! account_webview {
    ($builder:expr, $app:ident, $label:ident, $settings:ident) => {{
        // Proxy (issue #52): every account webview gets the same proxy, so no
        // account bypasses it and WebView2 sees identical browser arguments on
        // every webview that shares an environment.
        let builder = match crate::proxy::webview_url(&$settings) {
            Some(url) => $builder.proxy_url(url),
            None => $builder,
        };
        builder
            .user_agent(&user_agent())
            // Keep WhatsApp syncing while the window is hidden, minimized, or
            // left alone. WebKit's default suspends an inactive WKWebView, and
            // `Throttle` still lengthens timers the longer the page stays
            // unused, until the socket's heartbeat no longer fires. `Disabled`
            // leaves scheduling alone. Only macOS 14+ honours it.
            .background_throttling(BackgroundThrottlingPolicy::Disabled)
            // Zoom is ours (settings + bridge.js shortcuts). Keep WebView2's own
            // Ctrl+wheel / Ctrl+plus zoom and wry's WebKitGTK hotkey script off,
            // so the two never stack or drift apart.
            .zoom_hotkeys_enabled(false)
            .initialization_script(crate::i18n::init_script())
            .initialization_script(
                if cfg!(debug_assertions)
                    && std::env::var("WHATRUST_ASR_SMOKE").as_deref() == Ok("1")
                {
                    "window.__WHATRUST_AUDIO_SMOKE=true;"
                } else {
                    ""
                },
            )
            .initialization_script(crate::lock::INITIAL_LOCK_SCRIPT)
            .initialization_script(if cfg!(windows) {
                format!(
                    "window.__WHATRUST_WINDOWS__=true;window.__whatrustNotificationEpoch={};",
                    $app.state::<crate::notify::Recent>().epoch()
                )
            } else if crate::sessions::enabled() {
                // Linux/macOS single-window mode: header switcher instead of
                // the legacy in-page one; notifications keep their own path.
                "window.__WHATRUST_SINGLE__=true;".to_string()
            } else {
                String::new()
            })
            .initialization_script(if crate::settings::load($app).page_overlays {
                ""
            } else {
                // Issue #95: keep the page's header untouched.
                "window.__WHATRUST_NO_OVERLAY=true;"
            })
            // bridge.js mutes WhatsApp's own alert tones and reads this before
            // the page's sound modules create their Audio elements.
            .initialization_script(format!(
                "window.__whatrustSound={};",
                sound_on($app, &$label)
            ))
            .initialization_script(CLASSIC_WORKER_JS)
            // One page observer for the scripts below. See the file header.
            .initialization_script(include_str!("../resources/page-watch.js"))
            .initialization_script(include_str!("../resources/integration.js"))
            .initialization_script(BRIDGE_JS)
            // Opt-in: block only automatic page chimes, not native OS notifications.
            .initialization_script(
                if crate::settings::load($app).suppress_web_notification_sounds {
                    include_str!("../resources/suppress-web-notification-sounds.js")
                } else {
                    ""
                },
            )
            .initialization_script(include_str!("../resources/sync-status.js"))
            // Offline detection (above) offers Reconnect; this turns a
            // reconnect into the messages that were missed while the socket
            // was dead, read back from WhatsApp's own store.
            .initialization_script(include_str!("../resources/gap-recovery.js"))
            .initialization_script(MEDIA_JS)
            .initialization_script(include_str!("../resources/media-interruption.js"))
            .initialization_script(include_str!("../resources/video-viewer.js"))
            .initialization_script(include_str!("../resources/video-resume.js"))
            .initialization_script(if cfg!(target_os = "macos") {
                include_str!("../resources/macos-video-playback.js")
            } else {
                ""
            })
            .initialization_script(include_str!("../resources/privacy.js"))
            // WA-JS v4.8.6 (Apache-2.0) reads WhatsApp's own media loader so a voice
            // note can be transcribed without pressing play. voice.js renders
            // the transcript under the bubble. See resources/wppconnect-wa.LICENSE.
            // Compatibility patch (scripts/patch-wppconnect-wa.mjs): the upstream
            // bundle's prepareLinkPreview module replaces WhatsApp's compose
            // genMinimalLinkPreview with a remote fetch whose result shape makes
            // the card throw and unmounts #main. We neuter just that onFullReady
            // hook, leaving every chat/conn/media helper we use intact.
            .initialization_script(include_str!("../resources/schedule-delivery.js"))
            .initialization_script(wajs_when_ready())
            .initialization_script(include_str!("../resources/media-storage-core.js"))
            .initialization_script(include_str!("../resources/media-storage-navigation.js"))
            .initialization_script(include_str!("../resources/bookmarks.js"))
            // Chats read as news: stories with their own read marks.
            .initialization_script(format!(
                "window.__WR_NEWS_VIDEO_FRAMES={};",
                crate::settings::load($app).news_video_frames
            ))
            .initialization_script(include_str!("../resources/news.js"))
            .initialization_script(include_str!("../resources/media-storage.js"))
            .initialization_script(include_str!("../resources/voice.js"))
            // Source-device icon beside the message time. The flag is the saved
            // setting; device.js reads it at startup and live via __whatrustDevicePrefs.
            .initialization_script(format!(
                "window.__WHATRUST_DEVICE={};",
                crate::settings::load($app).show_message_device
            ))
            .initialization_script(include_str!("../resources/device.js"))
            .initialization_script(format!(
                "window.__WR_MESSAGE_ACTIONS={};",
                crate::settings::load($app).message_actions
            ))
            .initialization_script(format!(
                "window.__wrCalendarLinks={};",
                cfg!(any(windows, target_os = "macos"))
            ))
            .initialization_script(include_str!("../resources/calendar-chrono.js"))
            .initialization_script(include_str!("../resources/calendar-actions.js"))
            .initialization_script(include_str!("../resources/context-menu-bounds.js"))
            .initialization_script(include_str!("../resources/message-actions.js"))
            .initialization_script(include_str!("../resources/quick-reply.js"))
            // To-do list: a button under the account switcher, message capture,
            // and reminders. todo.js reads the account from this webview's label
            // via the todo_* commands.
            .initialization_script(include_str!("../resources/todo.js"))
            .initialization_script(include_str!("../resources/auto-translate.js"))
            .initialization_script(include_str!("../resources/attention.js"))
            .initialization_script(include_str!("../resources/transcript-search.js"))
            .initialization_script(include_str!("../resources/autoreply.js"))
            .initialization_script(include_str!("../resources/schedule-recorder.js"))
            .initialization_script(include_str!("../resources/schedule-pdf-preview.js"))
            .initialization_script(include_str!("../resources/schedule-ui.js"))
            .initialization_script(include_str!("../resources/summary.js"))
            .initialization_script(crate::mention::boot_script($app, &$label))
            .initialization_script(include_str!("../resources/mention-chime.js"))
            .initialization_script(include_str!("../resources/mention.js"))
            .initialization_script(if crate::settings::load($app).hide_app_banner {
                UPSELL_JS
            } else {
                ""
            })
            .initialization_script(include_str!("../resources/video-popout.js"))
            // WKWebView shares these user scripts with its call pop-out.
            .initialization_script(if cfg!(target_os = "macos") {
                include_str!("../resources/macos-call-popout.js")
            } else {
                ""
            })
            // Drag-and-drop is done by capturing the OS drop in Rust and streaming the file
            // into the page (see `register_drop_handler` + bridge.js `__whatrustDropFeed`).
            // We deliberately KEEP Tauri's drag-drop handler enabled (except on Windows, see
            // below): on Linux/webkit2gtk the
            // native webview never delivers a file drop into the page DOM (broken on Wayland;
            // on X11 the GTK drop is accepted — the "+" cursor shows — but it still never
            // reaches WhatsApp Web), so relying on in-page HTML5 drop simply does not work
            // there. The handler is what hands us the dropped paths via `WindowEvent::DragDrop`.
            // Belt-and-braces: cancel any `file://` navigation so a stray drop can never
            // navigate the window away and tear down the live WhatsApp session.
            .on_navigation(|url| url.scheme() != "file")
            .on_page_load(|view, page| {
                // Every new document starts locked. Send the current state on
                // both events, in case the first runs before the init scripts.
                // Lock changes also happen on this thread, so evals stay ordered.
                let locked = !crate::lock::is_unlocked(view.app_handle());
                let _ = view.eval(crate::lock::lock_state_script(locked));
                // The initialization script still has the choice from when this
                // webview was made.
                let frames = crate::settings::load(view.app_handle()).news_video_frames;
                let _ = view.eval(news_video_frames_script(frames));
                if page.event() == tauri::webview::PageLoadEvent::Started {
                    // A previous document may have disabled masking. Protect
                    // notifications until the new document reports its own
                    // saved privacy setting.
                    view.app_handle()
                        .state::<crate::notify::Recent>()
                        .reset_privacy(view.label());
                    crate::media_interruption::abandon_view(view.label());
                    crate::scheduled_messages::forget_view(view.app_handle(), view.label());
                    // What was drawn into them went with the old document.
                    let mut popups = video_popouts(view.app_handle(), view.label());
                    popups.extend(news_popouts(view.app_handle(), view.label()));
                    if !popups.is_empty() {
                        let _ = view.app_handle().run_on_main_thread(move || {
                            for popup in popups {
                                let _ = popup.destroy();
                            }
                        });
                    }
                } else {
                    let _ = view.eval("window.__wrScheduleDeliveryRefresh?.(true)");
                }
            })
            // Chat links go to the appropriate app or browser (issue #30).
            // A call popout needs a real window linked to its opener.
            .on_new_window({
                let app = $app.clone();
                let label = $label.clone();
                move |url, features| route_new_window(&app, &label, url, features)
            })
            // Downloads: with NO handler registered, wry never wires up the platform's
            // download machinery at all — on Linux nobody answers WebKit's
            // `decide-destination` and the engine cancels every download, so WhatsApp's
            // "Download" button (videos, images, documents) silently did nothing.
            // Let the user choose each Windows destination. Other platforms retain
            // their existing Downloads-folder flow.
            .on_download(|webview, event| {
                let app = webview.app_handle();
                let downloads = app.state::<crate::downloads::Downloads>();
                match event {
                    tauri::webview::DownloadEvent::Requested { url, destination } => {
                        #[cfg(windows)]
                        {
                            let suggested = destination
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("download");
                            // Issue #123: `photo.jpg.jpeg` -> `photo.jpg`.
                            let suggested = crate::downloads::drop_alias_extension(suggested);
                            // Issue #122: no dialog inside this callback (from the second
                            // download on it produced no file). Download into a staging
                            // folder; the Save As dialog runs once it has finished.
                            *destination = crate::downloads::stage_destination(suggested);
                        }
                        #[cfg(not(windows))]
                        {
                            // A custom folder (issue #40), if it is still usable; otherwise
                            // the OS Downloads folder, as before.
                            let custom_dir = crate::downloads::configured_dir(
                                crate::settings::load(app).download_dir.as_deref(),
                            );
                            let base = app.path().download_dir().ok();
                            ensure_download_destination(destination, base.clone());
                            // Issue #92: WebKitGTK gives blob: downloads no name.
                            crate::downloads::name_unnamed(
                                destination,
                                &base.unwrap_or_else(std::env::temp_dir),
                                &crate::downloads::timestamp_name(
                                    std::time::SystemTime::now()
                                        .duration_since(std::time::UNIX_EPOCH)
                                        .map(|d| d.as_secs())
                                        .unwrap_or(0),
                                ),
                            );
                            // Issue #123: `photo.jpg.jpeg` -> `photo.jpg`.
                            crate::downloads::fix_alias_extension(destination);
                            if let Some(dir) = &custom_dir {
                                crate::downloads::place_in(dir, destination);
                            }
                        }
                        #[cfg(windows)]
                        downloads.requested_staged(url.as_str(), destination);
                        #[cfg(not(windows))]
                        downloads.requested(url.as_str(), destination);
                        // Log routing only — never the file name (matches dlog's no-PII rule).
                        crate::dlog::log(&format!(
                            "download: requested scheme={} dest_abs={}",
                            url.scheme(),
                            destination.is_absolute()
                        ));
                    }
                    tauri::webview::DownloadEvent::Finished { url, path, success } => {
                        crate::dlog::log(&format!(
                            "download: finished success={success} path_known={}",
                            path.is_some()
                        ));
                        #[cfg(windows)]
                        {
                            let staged = downloads.take_staged(url.as_str(), path.as_deref());
                            crate::dlog::log(&format!(
                                "download: windows staging resolved={}",
                                staged.is_some()
                            ));
                            if success {
                                if let Some(staged) = staged {
                                    // Issue #122 / #151: ask where to save only now, off the engine's callback.
                                    let (webview, url, owner) = (
                                        webview.clone(),
                                        url.clone(),
                                        webview.window().hwnd().ok().map(|h| h.0 as isize),
                                    );
                                    std::thread::spawn(move || {
                                        let app = webview.app_handle().clone();
                                        let staged = crate::downloads::add_sniffed_extension(staged);
                                        let chosen = save_staged_download(&app, &staged, owner);
                                        if chosen.is_none() {
                                            crate::dlog::log("download: save dialog cancelled");
                                            crate::downloads::discard_staged(&staged);
                                        }
                                        match chosen {
                                            Some(path) => {
                                                finish_download(&webview, &url, true, Some(path), false)
                                            }
                                            None => finish_download(&webview, &url, false, None, true),
                                        }
                                    });
                                    return true;
                                }
                            } else if let Some(staged) = staged {
                                crate::downloads::discard_staged(&staged);
                            }
                        }
                        finish_download(&webview, &url, success, path.clone(), false);
                    }
                    _ => {}
                }
                true
            })
    }};
}

/// Toast + system notification after a download ends. `quiet` (the user
/// cancelled the Save As dialog) records the request as failed without telling
/// anyone.
fn finish_download(
    webview: &tauri::Webview,
    url: &tauri::Url,
    success: bool,
    path: Option<std::path::PathBuf>,
    quiet: bool,
) {
    let app = webview.app_handle();
    let downloads = app.state::<crate::downloads::Downloads>();
    if quiet {
        downloads.failed(url.as_str());
        return;
    }
    // Issue #21: confirm in the window itself, with Open / Show in
    // folder, like a browser. macOS reports no path; the
    // destination recorded at request time stands in for it.
    let done = if success {
        downloads.finished(url.as_str(), path)
    } else {
        downloads.failed(url.as_str());
        None
    };
    let shown = webview
        .eval(crate::downloads::toast_js(
            done.as_ref().map(|(id, p)| (*id, p.as_path())),
        ))
        .is_ok();
    // Nobody is looking at the window (hidden to the tray, or in
    // the background): say it with a system notification too.
    #[cfg(windows)]
    let focused = crate::sessions::account_focused(app, webview.label());
    #[cfg(not(windows))]
    let focused = if crate::sessions::enabled() {
        crate::sessions::account_focused(app, webview.label())
    } else {
        webview.window().is_focused().unwrap_or(false)
    };
    if !shown || !focused {
        if success {
            let body = match done.as_ref().and_then(|(_, p)| p.file_name()) {
                Some(n) => trf("{0} — salvo no local escolhido.", &[&n.to_string_lossy()]),
                None => tr("Arquivo salvo no local escolhido.").into_owned(),
            };
            crate::notify::show_for_account(
                app,
                webview.label(),
                tr("Download concluído").as_ref(),
                &body,
            );
        } else {
            crate::notify::show_for_account(
                app,
                webview.label(),
                tr("Falha no download").as_ref(),
                tr("Não foi possível baixar o arquivo. Tente novamente.").as_ref(),
            );
        }
    }
}

/// Windows (issue #122): Save As for a download that finished in the staging
/// folder, then move it there. `None` when the user cancelled (the staged file
/// is the caller's to delete). If the move fails the file stays staged and is
/// returned, so it can still be opened.
#[cfg(windows)]
fn save_staged_download(
    app: &AppHandle,
    staged: &std::path::Path,
    owner: Option<isize>,
) -> Option<std::path::PathBuf> {
    let suggested = staged
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("download");
    let custom_dir =
        crate::downloads::configured_dir(crate::settings::load(app).download_dir.as_deref());
    let chosen = choose_download_destination(
        suggested,
        custom_dir
            .or_else(|| app.path().download_dir().ok())
            .as_deref(),
        owner.map(|h| windows::Win32::Foundation::HWND(h as *mut core::ffi::c_void)),
    )?;
    match crate::downloads::move_staged(staged, &chosen) {
        Ok(()) => Some(chosen),
        Err(e) => {
            crate::dlog::log(&format!("download: move from staging failed: {e}"));
            Some(staged.to_path_buf())
        }
    }
}

fn checked_account_settings(app: &AppHandle) -> tauri::Result<crate::settings::Settings> {
    let settings = crate::settings::load_checked(app).map_err(std::io::Error::other)?;
    crate::accounts::load_checked(app).map_err(std::io::Error::other)?;
    Ok(settings)
}

/// Open (or focus, if it already exists) the window for `account`. The label is
/// `wa-<id>`; everything the single-account window carried is preserved (user agent,
/// `bridge.js`, app icon, sizes, close-to-tray), plus per-account session isolation
/// for non-default accounts.
#[cfg_attr(windows, allow(dead_code))]
pub(crate) fn build_account_window(
    app: &AppHandle,
    account: &Account,
    start_hidden: bool,
) -> tauri::Result<WebviewWindow> {
    let label = accounts::window_label(&account.id);

    // Reuse the existing window if it is already open.
    if let Some(w) = app.get_webview_window(&label) {
        return Ok(w);
    }
    let settings = checked_account_settings(app)?;
    crate::proxy::check_platform(&settings)?;

    let url = "https://web.whatsapp.com/".parse().expect("valid url");
    let icon = crate::appicon::for_account(app, &account.id);

    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title(format!("whatRust — {}", account.name))
        .inner_size(1100.0, 800.0)
        .min_inner_size(560.0, 480.0)
        .decorations(crate::decorations::show(app))
        .icon(icon.clone())?;
    let builder = account_webview!(builder, app, label, settings)
        .additional_browser_args(WEBVIEW2_SYNC_ARGS)
        .visible(!start_hidden);

    // macOS: WKWebView can deliver Finder drops directly to WhatsApp's own drop
    // zone. Tauri's handler consumes them before the page sees a drag event, then
    // our bridge has to locate WhatsApp's changing/localized attachment controls.
    // A QUEUED ack only confirms receipt of bytes; that injection can still fail
    // silently without ever opening the attachment preview. Let WebKit deliver
    // the original drag events and File objects, as it does in Safari.
    //
    // Windows (issue #31): WebView2 is Chromium and delivers OS file drops to the
    // page natively, so WhatsApp's own drop zone works exactly as in Chrome. With
    // Tauri's handler enabled, wry instead turns WebView2's external drops OFF and
    // registers its own IDropTarget on the webview's child windows — enumerated
    // once, at creation. Current WebView2 runtimes create those child windows
    // later, so nothing got registered and every drop was silently swallowed.
    // Let WebView2 handle drops; `register_drop_handler` stays wired but inert
    // here, and the `file://` navigation guard above still applies.
    #[cfg(any(windows, target_os = "macos"))]
    let builder = builder.disable_drag_drop_handler();

    let builder = apply_isolation(builder, account, app);
    // The store wry is about to use must already carry the master-key
    // delegate. Doing it afterwards races WhatsApp's first crypto call.
    #[cfg(target_os = "macos")]
    crate::webcrypto::attach(account.store_uuid);
    let win = builder.build()?;
    ensure_webview_on_screen(app, &win);
    recheck_on_screen_later(app.clone(), label.clone());
    crate::appicon::set_taskbar_icon(&win.as_ref().window(), &icon);
    // Issue #73: covers windows created after startup too (no-op once done).
    #[cfg(target_os = "macos")]
    crate::keyfix::install();
    crate::dlog::log("account window: WebView created");
    if !start_hidden {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }

    // Close-to-tray (reads the live setting so the toggle takes effect without a restart).
    let app_handle = app.clone();
    let label_for_close = label.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            // Another account the user opened stays up. Closing this window
            // drops only this account's browser process. The last window still
            // follows close-to-tray, so hiding the app does not sign it out.
            if !crate::menubar::enabled(&app_handle)
                && another_account_is_open(&app_handle, &label_for_close)
            {
                api.prevent_close();
                release_account_webview(&app_handle, &label_for_close);
                return;
            }
            if crate::settings::load(&app_handle).close_to_tray {
                let lc = crate::applock::load(&app_handle);
                if lc.should_lock_on_hide() {
                    crate::lock::lock_on_hide(&app_handle);
                } else if let Some(w) = app_handle.get_webview_window(&label_for_close) {
                    let _ = w.hide();
                }
                api.prevent_close();
            }
        }
    });

    apply_zoom(&win, crate::settings::load(app).zoom);
    register_focus_listener(app, &win);
    register_drop_handler(&win);
    enable_webview_media(win.as_ref());
    Ok(win)
}

/// Single-window views are children from birth. Reparenting a WebviewWindow does
/// not change Wry's non-child sizing behavior and can leave stale client bounds.
pub(crate) fn build_account_view(
    app: &AppHandle,
    parent: &tauri::Window,
    account: &Account,
    background: bool,
) -> tauri::Result<tauri::Webview> {
    let label = accounts::window_label(&account.id);
    let settings = checked_account_settings(app)?;
    crate::proxy::check_platform(&settings)?;
    let builder = tauri::WebviewBuilder::new(
        &label,
        WebviewUrl::External("https://web.whatsapp.com/".parse().expect("valid url")),
    );
    let builder =
        account_webview!(builder, app, label, settings).additional_browser_args(WEBVIEW2_SYNC_ARGS);
    let builder = if background {
        builder.focused(false)
    } else {
        builder
    };
    // Windows/macOS let the engine deliver file drops to the page itself. On
    // Linux the page never receives them, so Tauri's handler stays on and
    // `register_view_drop_handler` streams them into the visible account.
    #[cfg(any(windows, target_os = "macos"))]
    let builder = builder.disable_drag_drop_handler();
    #[cfg(windows)]
    let builder = {
        let mut builder = builder;
        if account.id != "default" {
            builder = builder.data_directory(accounts::profile_dir(app, &account.id)?);
        }
        builder
    };
    #[cfg(not(windows))]
    let builder = apply_view_isolation(builder, account, app);
    // The store wry is about to use must already carry the master-key
    // delegate. Doing it afterwards races WhatsApp's first crypto call.
    // Single-window accounts are child webviews, so this is the path that
    // creates them on macOS when that mode is on.
    #[cfg(target_os = "macos")]
    crate::webcrypto::attach(account.store_uuid);
    // Keep the temporary view outside the client area until the session host
    // can hide it. It still gets a normal viewport during the login check.
    let left = if background { -1100. } else { 0. };
    let view = parent.add_child(
        builder,
        tauri::LogicalPosition::new(left, 0.),
        tauri::LogicalSize::new(1100., 800.),
    )?;
    view.set_auto_resize(false)?;
    crate::sessions::prepare_view(&view);
    let _ = view.set_zoom(crate::settings::sanitize_zoom(
        crate::settings::load(app).zoom,
    ));
    #[cfg(windows)]
    {
        let handle = app.clone();
        let view_label = label.clone();
        view.with_webview(move |platform| enable_media_windows(platform, handle, view_label))?;
    }
    #[cfg(not(windows))]
    {
        enable_webview_media(&view);
        #[cfg(target_os = "linux")]
        register_view_drop_handler(app, &view);
    }
    crate::dlog::log("account view: native child created");
    Ok(view)
}

/// Same isolation rules as [`apply_isolation`], for a child webview builder.
#[cfg(not(windows))]
fn apply_view_isolation(
    builder: tauri::webview::WebviewBuilder<tauri::Wry>,
    account: &Account,
    app: &AppHandle,
) -> tauri::webview::WebviewBuilder<tauri::Wry> {
    if account.id == "default" {
        return builder;
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(dir) = accounts::profile_dir(app, &account.id) {
            let _ = std::fs::create_dir_all(&dir);
            return builder.data_directory(dir);
        }
        builder
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        let uuid = account.store_uuid.unwrap_or_else(accounts::gen_store_uuid);
        builder.data_store_identifier(uuid)
    }
}

/// Native Windows Save As dialog. Returning `None` means the user cancelled,
/// which the WebView download callback treats as a cancellation.
#[cfg(windows)]
fn choose_download_destination(
    suggested_name: &str,
    initial_dir: Option<&std::path::Path>,
    owner: Option<windows::Win32::Foundation::HWND>,
) -> Option<std::path::PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::System::Com::{
        CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Controls::Dialogs::{
        CommDlgExtendedError, GetSaveFileNameW, OFN_EXPLORER, OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT,
        OFN_PATHMUSTEXIST, OPENFILENAMEW,
    };

    struct ComGuard(bool);
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe { CoUninitialize() };
            }
        }
    }
    // Save dialog shell extensions require STA COM on worker threads (same pattern as opener.rs).
    let _com = ComGuard(
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }.is_ok(),
    );

    let mut buffer = vec![0u16; 32_768];
    let max_units = buffer.len() - 1;
    for (slot, unit) in buffer[..max_units]
        .iter_mut()
        .zip(suggested_name.encode_utf16())
    {
        *slot = unit;
    }
    // Issue #90: our own strings follow the app language (the dialog's buttons
    // follow Windows'). Filter is "<label>\0*.*\0\0"; title is NUL-terminated.
    let filter: Vec<u16> = format!("{}\0*.*\0\0", crate::i18n::tr("Todos os arquivos"))
        .encode_utf16()
        .collect();
    let title: Vec<u16> = format!("{}\0", crate::i18n::tr("Salvar arquivo"))
        .encode_utf16()
        .collect();
    // The dialog opens in the configured download folder (issue #40) or else
    // the user's Downloads folder; without an initial dir Windows falls back to
    // the process folder (System32 when launched from autostart, issue #90).
    let initial: Vec<u16> = {
        use std::os::windows::ffi::OsStrExt;
        initial_dir
            .map(|d| d.as_os_str().encode_wide().chain(Some(0)).collect())
            .unwrap_or_default()
    };
    let mut dialog = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner.unwrap_or_default(),
        lpstrFilter: PCWSTR(filter.as_ptr()),
        lpstrFile: PWSTR(buffer.as_mut_ptr()),
        nMaxFile: buffer.len() as u32,
        lpstrTitle: PCWSTR(title.as_ptr()),
        lpstrInitialDir: if initial.is_empty() {
            PCWSTR::null()
        } else {
            PCWSTR(initial.as_ptr())
        },
        Flags: OFN_EXPLORER | OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR,
        ..Default::default()
    };
    if !unsafe { GetSaveFileNameW(&mut dialog) }.as_bool() {
        let err = unsafe { CommDlgExtendedError() };
        if err.0 != 0 {
            crate::dlog::log(&format!("download: save dialog error code=0x{:x}", err.0));
        }
        return None;
    }
    let end = buffer.iter().position(|unit| *unit == 0)?;
    Some(std::ffi::OsString::from_wide(&buffer[..end]).into())
}

/// Where a new-window request from an account webview goes.
#[derive(Debug, PartialEq, Eq)]
enum NewWindowRoute {
    /// The active call moves into a native window with the same opener.
    CallPopout,
    /// The WhatsApp video floater renders into a separate desktop window.
    VideoPopout(String),
    /// The news reader moves into a window of its own.
    NewsPopout(String),
    /// A WhatsApp link: load the mapped WhatsApp Web page in the same window.
    InApp(tauri::Url),
    /// An ordinary link: the system's default browser / mail / phone handler.
    External(tauri::Url),
    /// Nothing safe to do (`about:blank` popups, `javascript:`, `file:`, …).
    Ignore,
}

fn new_window_route(url: &tauri::Url) -> NewWindowRoute {
    if let Some(id) = video_popout_id(url) {
        NewWindowRoute::VideoPopout(id.to_owned())
    } else if let Some(id) = news_popout_id(url) {
        NewWindowRoute::NewsPopout(id.to_owned())
    } else if is_whatsapp_origin(url.as_str())
        && matches!(url.path(), "/call/popout" | "/call/popout/")
    {
        NewWindowRoute::CallPopout
    } else if let Some(target) = crate::links::whatsapp_web_url(url.as_str()) {
        NewWindowRoute::InApp(target)
    } else if crate::opener::is_openable_external(url) {
        NewWindowRoute::External(url.clone())
    } else {
        NewWindowRoute::Ignore
    }
}

fn route_new_window(
    app: &AppHandle,
    label: &str,
    url: tauri::Url,
    features: NewWindowFeatures,
) -> NewWindowResponse<tauri::Wry> {
    match new_window_route(&url) {
        NewWindowRoute::VideoPopout(id) => {
            if app.get_webview(label).is_some_and(|view| {
                crate::integration::remote(&view).is_ok()
                    && view.url().is_ok_and(|url| is_whatsapp_origin(url.as_str()))
            }) && crate::lock::is_unlocked(app)
                && !has_video_popout(app, label)
            {
                match build_video_popout(app, label, id, features) {
                    Ok(window) => {
                        if crate::lock::is_unlocked(app) && window.show().is_ok() {
                            return NewWindowResponse::Create { window };
                        }
                        let _ = window.destroy();
                    }
                    Err(_) => crate::dlog::log("video: could not create popout window"),
                }
            }
        }
        NewWindowRoute::NewsPopout(id) => {
            if app.get_webview(label).is_some_and(|view| {
                crate::integration::remote(&view).is_ok()
                    && view.url().is_ok_and(|url| is_whatsapp_origin(url.as_str()))
            }) && crate::lock::is_unlocked(app)
                && !has_news_popout(app, label)
            {
                match build_news_popout(app, label, id, features) {
                    Ok(window) => {
                        if crate::lock::is_unlocked(app) && window.show().is_ok() {
                            return NewWindowResponse::Create { window };
                        }
                        let _ = window.destroy();
                    }
                    Err(_) => crate::dlog::log("news: could not create reader window"),
                }
            }
        }
        NewWindowRoute::CallPopout => {
            let from_whatsapp = app
                .get_webview(label)
                .and_then(|view| view.url().ok())
                .is_some_and(|url| is_whatsapp_origin(url.as_str()));
            if from_whatsapp && crate::lock::is_unlocked(app) {
                match build_call_popout(app, label, features) {
                    Ok(window) => {
                        if let Some(opener) = app.get_webview(label) {
                            let popup = window.clone();
                            opener.window().on_window_event(move |event| {
                                if matches!(event, tauri::WindowEvent::Destroyed) {
                                    let _ = popup.destroy();
                                }
                            });
                        }
                        if crate::lock::is_unlocked(app) && window.show().is_ok() {
                            return NewWindowResponse::Create { window };
                        }
                        let _ = window.destroy();
                    }
                    Err(_) => crate::dlog::log("call: could not create popout window"),
                }
            }
        }
        NewWindowRoute::InApp(target) => {
            crate::dlog::log("links: WhatsApp link clicked, opening in-app");
            if let Some(w) = app.get_webview(label) {
                let _ = w.navigate(target);
            }
        }
        NewWindowRoute::External(url) => crate::opener::open_url(app, url),
        NewWindowRoute::Ignore => {
            crate::dlog::log(&format!("links: ignored new window ({})", url.scheme()))
        }
    }
    NewWindowResponse::Deny
}

const CALL_POPOUT_PREFIX: &str = "call-popout-";
const VIDEO_POPOUT_PREFIX: &str = "video-popout-";
const VIDEO_POPOUT_URL_PREFIX: &str = "about:blank#whatrust-video-popout-";
const NEWS_POPOUT_PREFIX: &str = "news-popout-";
const NEWS_POPOUT_URL_PREFIX: &str = "about:blank#whatrust-news-popout-";

pub(crate) fn is_call_popout_window(label: &str) -> bool {
    label.starts_with(CALL_POPOUT_PREFIX)
}

fn call_popout_belongs_to(label: &str, opener_label: &str) -> bool {
    label
        .strip_prefix(CALL_POPOUT_PREFIX)
        .and_then(|rest| rest.rsplit_once('-'))
        .is_some_and(|(opener, id)| {
            opener == opener_label && !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())
        })
}

pub(crate) fn has_call_popout(app: &AppHandle, opener_label: &str) -> bool {
    app.webview_windows()
        .keys()
        .any(|label| call_popout_belongs_to(label, opener_label))
}

pub(crate) fn is_video_popout_window(label: &str) -> bool {
    label.starts_with(VIDEO_POPOUT_PREFIX)
}

fn valid_video_popout_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn video_popout_id(url: &tauri::Url) -> Option<&str> {
    let id = url.as_str().strip_prefix(VIDEO_POPOUT_URL_PREFIX)?;
    valid_video_popout_id(id).then_some(id)
}

fn video_popout_label(opener_label: &str, id: &str) -> String {
    format!("{VIDEO_POPOUT_PREFIX}{opener_label}-{id}")
}

fn video_popout_belongs_to(label: &str, opener_label: &str) -> bool {
    label
        .strip_prefix(VIDEO_POPOUT_PREFIX)
        .and_then(|tail| tail.rsplit_once('-'))
        .is_some_and(|(opener, id)| opener == opener_label && valid_video_popout_id(id))
}

fn video_popouts(app: &AppHandle, opener_label: &str) -> Vec<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter_map(|(label, popup)| video_popout_belongs_to(&label, opener_label).then_some(popup))
        .collect()
}

pub(crate) fn has_video_popout(app: &AppHandle, opener_label: &str) -> bool {
    app.webview_windows()
        .keys()
        .any(|label| video_popout_belongs_to(label, opener_label))
}

pub(crate) fn destroy_video_popout(app: &AppHandle, opener_label: &str) {
    for window in video_popouts(app, opener_label) {
        let _ = window.destroy();
    }
}

#[tauri::command]
pub fn close_video_popout(
    window: tauri::Webview,
    app: AppHandle,
    id: String,
) -> Result<(), String> {
    crate::integration::remote(&window)?;
    if !valid_video_popout_id(&id) {
        return Err("invalid video popout id".into());
    }
    if let Some(popup) = app.get_webview_window(&video_popout_label(window.label(), &id)) {
        app.run_on_main_thread(move || {
            let _ = popup.destroy();
        })
        .map_err(|err| err.to_string())?;
    }
    Ok(())
}

/// Let the page open its pop-out window when no click led to it directly.
/// WebKit blocks `window.open` then, but allows it in a script the app runs.
#[tauri::command]
pub fn open_video_popout(window: tauri::Webview, app: AppHandle) -> Result<(), String> {
    crate::integration::remote(&window)?;
    crate::lock::require_unlocked(&app)?;
    window
        .eval("window.__wrVideoPopoutRetry?.()")
        .map_err(|err| err.to_string())
}

fn build_video_popout(
    app: &AppHandle,
    opener_label: &str,
    id: String,
    features: NewWindowFeatures,
) -> tauri::Result<WebviewWindow> {
    let popup_url = format!("{VIDEO_POPOUT_URL_PREFIX}{id}");
    let builder = WebviewWindowBuilder::new(
        app,
        video_popout_label(opener_label, &id),
        WebviewUrl::External("about:blank".parse().expect("valid URL")),
    )
    .title(crate::i18n::tr("Vídeo do WhatsApp"))
    .visible(false)
    .window_features(features)
    .background_throttling(BackgroundThrottlingPolicy::Disabled)
    .on_navigation(move |url| url.as_str() == "about:blank" || url.as_str() == popup_url)
    .on_new_window(|_, _| NewWindowResponse::Deny);
    // After window_features, whose size would win otherwise.
    let (builder, opening) = crate::video_placement::VIDEO.restore(app, builder);
    let window = builder.build()?;
    crate::video_placement::VIDEO.track(app, &window, opening);

    let handle = app.clone();
    let opener_label = opener_label.to_owned();
    let notify_close = format!("window.__wrVideoPopoutClosed?.('{id}')");
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            if let Some(opener) = handle.get_webview(&opener_label) {
                let _ = opener.eval(&notify_close);
            }
        }
    });
    Ok(window)
}

pub(crate) fn is_news_popout_window(label: &str) -> bool {
    label.starts_with(NEWS_POPOUT_PREFIX)
}

fn news_popout_id(url: &tauri::Url) -> Option<&str> {
    let id = url.as_str().strip_prefix(NEWS_POPOUT_URL_PREFIX)?;
    valid_video_popout_id(id).then_some(id)
}

fn news_popout_label(opener_label: &str, id: &str) -> String {
    format!("{NEWS_POPOUT_PREFIX}{opener_label}-{id}")
}

fn news_popout_belongs_to(label: &str, opener_label: &str) -> bool {
    label
        .strip_prefix(NEWS_POPOUT_PREFIX)
        .and_then(|tail| tail.rsplit_once('-'))
        .is_some_and(|(opener, id)| opener == opener_label && valid_video_popout_id(id))
}

fn news_popouts(app: &AppHandle, opener_label: &str) -> Vec<WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter_map(|(label, popup)| news_popout_belongs_to(&label, opener_label).then_some(popup))
        .collect()
}

pub(crate) fn has_news_popout(app: &AppHandle, opener_label: &str) -> bool {
    app.webview_windows()
        .keys()
        .any(|label| news_popout_belongs_to(label, opener_label))
}

/// Close the windows an account's page draws into, before that page goes.
pub(crate) fn destroy_page_popouts(app: &AppHandle, opener_label: &str) {
    destroy_video_popout(app, opener_label);
    for window in news_popouts(app, opener_label) {
        let _ = window.destroy();
    }
}

/// What the page can't do itself for the news reader's own window: open it when
/// no click led to it directly (see [`open_video_popout`]), bring it to the
/// front, close it, or show the account's chats again.
#[tauri::command]
pub fn news_popout(
    window: tauri::Webview,
    app: AppHandle,
    action: String,
    id: String,
) -> Result<(), String> {
    crate::integration::remote(&window)?;
    if action != "close" {
        crate::lock::require_unlocked(&app)?;
    }
    let label = window.label().to_owned();
    match action.as_str() {
        "open" => window.eval("window.__wrNewsPopoutRetry?.()"),
        "chats" => {
            let handle = app.clone();
            app.run_on_main_thread(move || show_account(&handle, &label))
        }
        "front" | "close" => {
            if !valid_video_popout_id(&id) {
                return Err("invalid news popout id".into());
            }
            let Some(popup) = app.get_webview_window(&news_popout_label(&label, &id)) else {
                return Ok(());
            };
            app.run_on_main_thread(move || {
                if action == "close" {
                    let _ = popup.destroy();
                } else {
                    let _ = popup.unminimize();
                    let _ = popup.show();
                    let _ = popup.set_focus();
                }
            })
        }
        _ => return Err("invalid news popout action".into()),
    }
    .map_err(|err| err.to_string())
}

fn build_news_popout(
    app: &AppHandle,
    opener_label: &str,
    id: String,
    features: NewWindowFeatures,
) -> tauri::Result<WebviewWindow> {
    let popup_url = format!("{NEWS_POPOUT_URL_PREFIX}{id}");
    let links = app.clone();
    let link_opener = opener_label.to_owned();
    let builder = WebviewWindowBuilder::new(
        app,
        news_popout_label(opener_label, &id),
        WebviewUrl::External("about:blank".parse().expect("valid URL")),
    )
    .title(crate::i18n::tr("Notícias"))
    .visible(false)
    .window_features(features)
    .background_throttling(BackgroundThrottlingPolicy::Disabled)
    .on_navigation(move |url| url.as_str() == "about:blank" || url.as_str() == popup_url)
    // The page names the window after the chat being read.
    .on_document_title_changed(|window, title| {
        if !title.is_empty() && !title.starts_with("about:") {
            let _ = window.set_title(&title);
        }
    })
    // Links in a story go where they go from the chats, and nothing else opens.
    .on_new_window(move |url, features| match new_window_route(&url) {
        NewWindowRoute::External(_) | NewWindowRoute::InApp(_) => {
            route_new_window(&links, &link_opener, url, features)
        }
        _ => NewWindowResponse::Deny,
    });
    // After window_features, whose size would win otherwise.
    let (builder, opening) = crate::video_placement::NEWS.restore(app, builder);
    let window = builder.build()?;
    apply_zoom(&window, crate::settings::load(app).zoom);
    crate::video_placement::NEWS.track(app, &window, opening);

    let handle = app.clone();
    let opener_label = opener_label.to_owned();
    let notify_close = format!("window.__wrNewsPopoutClosed?.('{id}')");
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            if let Some(opener) = handle.get_webview(&opener_label) {
                let _ = opener.eval(&notify_close);
            }
        }
    });
    Ok(window)
}

fn build_call_popout(
    app: &AppHandle,
    opener_label: &str,
    features: NewWindowFeatures,
) -> tauri::Result<WebviewWindow> {
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    // Let the engine perform the first navigation so window.open retains its
    // WindowProxy and the opener's profile (WebView2 environment or WebKit configuration).
    let window = WebviewWindowBuilder::new(
        app,
        format!("{CALL_POPOUT_PREFIX}{opener_label}-{id}"),
        WebviewUrl::External("about:blank".parse().expect("valid URL")),
    )
    .title("WhatsApp")
    .inner_size(640.0, 480.0)
    .visible(false)
    .window_features(features)
    .user_agent(&user_agent())
    .background_throttling(BackgroundThrottlingPolicy::Disabled)
    .on_navigation(|url| url.as_str() == "about:blank" || is_whatsapp_origin(url.as_str()))
    .on_new_window(|_, _| NewWindowResponse::Deny)
    .build()?;

    #[cfg(windows)]
    {
        let native_window = window.as_ref().window();
        if let Err(err) =
            window.with_webview(move |webview| wire_call_popout_windows(webview, native_window))
        {
            let _ = window.destroy();
            return Err(err);
        }
    }
    Ok(window)
}

/// Whether a URL belongs to WhatsApp Web's HTTPS origin.
fn is_whatsapp_origin(uri: &str) -> bool {
    uri == "https://web.whatsapp.com" || uri.starts_with("https://web.whatsapp.com/")
}

/// Set the display zoom on one account webview.
///
/// This is a page zoom rather than a font-size override, because WhatsApp Web
/// sizes nearly everything in px: scaling the page is what moves the chat list
/// and the conversation pane together. Zooming out is also what buys back
/// horizontal space on a high-DPI display, where the chat list otherwise takes a
/// disproportionate share of the window.
fn apply_zoom(win: &WebviewWindow, zoom: f64) {
    // Unsupported below macOS 11; there the window keeps the site's own sizing.
    let _ = win.set_zoom(crate::settings::sanitize_zoom(zoom));
}

/// Re-apply the display zoom to every open account window, so changing the
/// setting takes effect immediately instead of at the next launch.
pub fn apply_zoom_all(app: &AppHandle, zoom: f64) {
    for a in accounts::load(app).accounts {
        if let Some(w) = app.get_webview(&accounts::window_label(&a.id)) {
            let _ = w.set_zoom(crate::settings::sanitize_zoom(zoom));
        }
        for popup in news_popouts(app, &accounts::window_label(&a.id)) {
            apply_zoom(&popup, zoom);
        }
    }
}

/// Whether WhatsApp's alert tones may play in this account's page: the global
/// Notification sound setting and the account's own Notifications switch.
fn sound_on(app: &AppHandle, label: &str) -> bool {
    crate::settings::load(app).notification_sound
        && accounts::notifications_on(&accounts::load(app), label)
}

/// Apply the notification-sound setting to every open account page, so the
/// toggle in Settings takes effect without reloading WhatsApp. Pages that are
/// not open read the same value from their initialization script. An account
/// with notifications off stays silent whatever the global value is.
pub fn apply_notification_sound(app: &AppHandle, global: bool) {
    for a in accounts::load(app).accounts {
        let on = global && a.notifications;
        if let Some(v) = app.get_webview(&accounts::window_label(&a.id)) {
            let _ = v.eval(format!(
                "window.__whatrustSetNotificationSound&&window.__whatrustSetNotificationSound({on});"
            ));
        }
    }
}

/// Largest single dropped file we will inline-inject into the page. The page must
/// hold the decoded bytes to build the `File`, so keep it bounded; larger files are
/// skipped (with a user-visible toast) rather than risking an OOM. Raised now that
/// the page-side decode is asynchronous and doesn't block the UI — the old 100 MB
/// ceiling existed for the synchronous-eval transport.
const MAX_DROP_FILE_BYTES: u64 = 500 * 1024 * 1024; // 500 MB
/// Aggregate raw-byte budget for ONE drop. The page must hold the accepted File data
/// and WhatsApp may copy it again; keeping the batch at one maximum-size file avoids
/// the multi-GiB peak caused by several 500 MB files in one commit.
const MAX_DROP_TOTAL_BYTES: u64 = 500 * 1024 * 1024; // 500 MB
/// Cap how many files one drop can inject, counted over files that actually pass
/// the checks (a folder or an oversized file does not use up a slot).
const MAX_DROP_FILES: usize = 200;
/// Raw bytes per base64 stanza. MUST be a multiple of 3 so every non-final stanza
/// base64-encodes standalone without interior padding (padding mid-stream breaks the
/// parity oracle and corrupts the file). 8 MiB rounded down to a multiple of 3.
const DROP_CHUNK_BYTES: usize = 8 * 1024 * 1024 - ((8 * 1024 * 1024) % 3); // 8_388_606
/// Two ~8 MiB stanzas become ~21.3 MiB of ASCII JS source (~42.7 MiB as UTF-16),
/// keeping each eval well below Chromium/WebView2's 128 MiB IPC ceiling while still
/// cutting cross-process eval round-trips roughly 4x versus the old ~4 MiB transport.
const CHUNKS_PER_EVAL: usize = 2;

/// Capture OS file drops and inject them into WhatsApp Web.
///
/// On Linux the webview never delivers the drop into the page DOM, so Tauri's
/// drag-drop handler (kept enabled in the builder) is our only source of the dropped
/// paths. macOS and Windows disable the handler and let WKWebView/WebView2 deliver
/// drops to the page directly. A dedicated FIFO worker per account window reads and
/// streams drops off the UI thread in OS event order, so a later small drop cannot
/// commit before an earlier large one. Messages reach the page-side
/// `__whatrustDropFeed` (bridge.js) as begin/chunk/end operations keyed by a
/// process-unique drop id, then committed; bridge.js rebuilds the `File`s and hands
/// them to WhatsApp's own attach flow. The commit runs through `eval_with_callback`,
/// so "the page actually executed the handler" is confirmed instead of assumed, and
/// every skipped file is surfaced to the user as a toast (not just a log line).
fn run_drop_queue<F>(rx: std::sync::mpsc::Receiver<(u64, Vec<std::path::PathBuf>)>, mut handle: F)
where
    F: FnMut(u64, &[std::path::PathBuf]),
{
    while let Ok((drop_id, paths)) = rx.recv() {
        handle(drop_id, &paths);
    }
}

/// Process-wide drop id: lets the page key concurrent streams from several
/// windows/drops without guessing by file name or content.
static DROP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

type DropTx = std::sync::mpsc::Sender<(u64, Vec<std::path::PathBuf>)>;

/// One worker per webview is deliberate: independent threads can finish out of
/// order, allowing a later small drop to overtake an earlier large drop. The event
/// callback only enqueues paths, so it stays non-blocking while FIFO order is exact.
fn spawn_drop_worker(view: tauri::Webview) -> DropTx {
    let (drop_tx, drop_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        run_drop_queue(drop_rx, |drop_id, paths| stream_drop(&view, drop_id, paths));
    });
    drop_tx
}

/// Enqueue one OS drop for streaming into `view`.
fn enqueue_drop(
    app: &AppHandle,
    drop_tx: &DropTx,
    paths: &[std::path::PathBuf],
    position: &tauri::PhysicalPosition<f64>,
) {
    let drop_id = DROP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    crate::dlog::log(&format!(
        "dragdrop: drop #{drop_id}: {} path(s) at ({:.0},{:.0})",
        paths.len(),
        position.x,
        position.y
    ));
    if paths.is_empty() {
        // Seen on macOS for promise-only drag sources (e.g. dragging straight out
        // of Photos.app): wry reads only NSFilenamesPboardType, so the drop lands
        // with zero paths. Tell the user instead of silently doing nothing.
        crate::notify::show(
            app,
            tr("Nenhum arquivo foi anexado").as_ref(),
            tr("Não é possível arrastar esse item diretamente. Arraste o arquivo pelo Explorador de Arquivos ou use o botão de anexo (+).").as_ref(),
        );
        return;
    }
    if drop_tx.send((drop_id, paths.to_vec())).is_err() {
        crate::dlog::log(&format!(
            "dragdrop: drop #{drop_id}: per-window worker unavailable"
        ));
        crate::notify::show(
            app,
            tr("Arquivos não anexados").as_ref(),
            tr("Não foi possível processar os arquivos. Tente novamente.").as_ref(),
        );
    }
}

/// Stream files the user copied in a file manager and pasted into `view`
/// (clipboard.rs) exactly as if they had been dropped on it: same caps, MIME
/// routing, composer queue and toasts. Blocks while streaming, so call it off
/// the main thread and off the async workers.
pub(crate) fn stream_pasted_files(view: &tauri::Webview, paths: &[std::path::PathBuf]) {
    let drop_id = DROP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    stream_drop(view, drop_id, paths);
}

/// Per-account windows. Listen on the WEBVIEW, not the window: with tauri's
/// `unstable` feature (needed for child webviews) a WebviewWindow's webview is
/// created as a window child, so wry reports drops as `WebviewEvent::DragDrop`
/// and `WindowEvent::DragDrop` never fires. Listening on the window is what
/// silently broke Linux drag-and-drop in 0.6.9 and 0.6.10.
fn register_drop_handler(win: &WebviewWindow) {
    let drop_tx = spawn_drop_worker(win.as_ref().clone());
    let app = win.app_handle().clone();
    win.on_webview_event(move |event| {
        let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) = event
        else {
            return;
        };
        enqueue_drop(&app, &drop_tx, paths, position);
    });
}

/// Single-window mode (Linux): each account's child webview gets its own drop
/// target and worker. A drop is only streamed when this view is the account the
/// user is looking at; a hidden account never receives one.
#[cfg(target_os = "linux")]
fn register_view_drop_handler(app: &AppHandle, view: &tauri::Webview) {
    let drop_tx = spawn_drop_worker(view.clone());
    let app = app.clone();
    let label = view.label().to_string();
    view.on_webview_event(move |event| {
        let tauri::WebviewEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) = event
        else {
            return;
        };
        if !crate::sessions::drop_target(&app, &label) {
            crate::dlog::log(&format!(
                "dragdrop: drop ignored, {label} is not the visible account view"
            ));
            return;
        }
        crate::dlog::log(&format!(
            "dragdrop: drop routed to visible account view {label}"
        ));
        enqueue_drop(&app, &drop_tx, paths, position);
    });
}

/// Why a file in a drop was skipped. Counters only — never file names (the summary
/// feeds a toast and the no-PII diagnostic log).
#[derive(Default, Debug, PartialEq, Eq)]
struct DropSkips {
    too_large: usize,
    over_budget: usize,
    over_count: usize,
    not_file: usize,
    unreadable: usize,
    changed: usize,
}

impl DropSkips {
    fn total(&self) -> usize {
        self.too_large
            + self.over_budget
            + self.over_count
            + self.not_file
            + self.unreadable
            + self.changed
    }
}

/// One accepted file of a drop, decided by [`plan_drop`] before any bytes move.
struct PlannedFile {
    path: std::path::PathBuf,
    name: String,
    mime: &'static str,
    len: u64,
}

/// Decide which dropped paths are injectable, applying the per-file cap, the batch
/// byte budget, and the file-count cap — counting only files that actually qualify
/// (30 unreadable paths must not starve a valid 31st). Pure planning: no page I/O.
fn plan_drop(paths: &[std::path::PathBuf]) -> (Vec<PlannedFile>, DropSkips) {
    let mut planned = Vec::new();
    let mut skips = DropSkips::default();
    let mut budget = MAX_DROP_TOTAL_BYTES;
    for (idx, p) in paths.iter().enumerate() {
        if planned.len() == MAX_DROP_FILES {
            skips.over_count += 1;
            continue;
        }
        let meta = match std::fs::metadata(p) {
            Ok(m) => m,
            Err(e) => {
                crate::dlog::log(&format!("dragdrop: file {idx}: stat failed: {e}"));
                skips.unreadable += 1;
                continue;
            }
        };
        if !meta.is_file() {
            crate::dlog::log(&format!("dragdrop: file {idx}: skip, not a regular file"));
            skips.not_file += 1;
            continue;
        }
        let len = meta.len();
        if len > MAX_DROP_FILE_BYTES {
            crate::dlog::log(&format!(
                "dragdrop: file {idx}: skip, {len} bytes over the {MAX_DROP_FILE_BYTES} cap"
            ));
            skips.too_large += 1;
            continue;
        }
        if len > budget {
            crate::dlog::log(&format!(
                "dragdrop: file {idx}: skip, {len} bytes over the remaining batch budget"
            ));
            skips.over_budget += 1;
            continue;
        }
        budget -= len;
        // to_string_lossy (not to_str+"file"): a name with invalid Unicode keeps its
        // (usually ASCII) extension, so MIME routing still works.
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "file".into());
        let mime = mime_for(&name);
        planned.push(PlannedFile {
            path: p.clone(),
            name,
            mime,
            len,
        });
    }
    (planned, skips)
}

/// Human summary of skipped files for the toast. Counts and reasons only — no names.
fn summarize_skips(s: &DropSkips) -> String {
    let mut parts: Vec<String> = Vec::new();
    let plural = |n: usize| {
        if n == 1 {
            tr("arquivo")
        } else {
            tr("arquivos")
        }
    };
    if s.too_large > 0 {
        parts.push(trf(
            "{0} {1} acima do limite de 500 MB",
            &[&s.too_large, &plural(s.too_large)],
        ));
    }
    if s.over_budget > 0 {
        parts.push(trf(
            "{0} {1} acima do total de 500 MB por envio",
            &[&s.over_budget, &plural(s.over_budget)],
        ));
    }
    if s.over_count > 0 {
        parts.push(trf(
            "{0} {1} acima do limite de 200 arquivos",
            &[&s.over_count, &plural(s.over_count)],
        ));
    }
    if s.not_file > 0 {
        parts.push(trf("pastas ou arquivos especiais: {0}", &[&s.not_file]));
    }
    if s.unreadable > 0 {
        parts.push(trf(
            "{0} {1} sem permissão de leitura",
            &[&s.unreadable, &plural(s.unreadable)],
        ));
    }
    if s.changed > 0 {
        parts.push(trf(
            "{0} {1} alterados durante a leitura",
            &[&s.changed, &plural(s.changed)],
        ));
    }
    trf("Não anexados: {0}.", &[&parts.join(", ")])
}

/// Why streaming one file to the page stopped.
enum StreamAbort {
    /// The file could not be read.
    Io(std::io::Error),
    /// The file's size changed between planning and reading (TOCTOU guard) — a
    /// truncated or overgrown snapshot would inject a corrupt file, so it is dropped.
    Changed,
    /// `eval` into the webview failed; the whole drop is abandoned.
    Eval(tauri::Error),
}

// --- page-message builders (pure, unit-tested) ---

fn drop_msg_begin(drop_id: u64, idx: usize, name: &str, mime: &str, len: u64) -> String {
    let name_json = serde_json::to_string(name).unwrap_or_else(|_| "\"file\"".into());
    format!(
        "window.__whatrustDropFeed&&window.__whatrustDropFeed({{op:\"begin\",drop:{drop_id},file:{idx},name:{name_json},type:\"{mime}\",size:{len}}});"
    )
}

fn drop_msg_chunk_prefix_parts(drop_id: u64, idx: usize) -> String {
    format!("window.__whatrustDropFeed&&window.__whatrustDropFeed({{op:\"chunk\",drop:{drop_id},file:{idx},parts:[")
}

const DROP_MSG_CHUNK_SUFFIX_PARTS: &str = "]});";

fn drop_msg_end(drop_id: u64, idx: usize) -> String {
    format!(
        "window.__whatrustDropFeed&&window.__whatrustDropFeed({{op:\"end\",drop:{drop_id},file:{idx}}});"
    )
}

fn drop_msg_abort(drop_id: u64, idx: usize) -> String {
    format!(
        "window.__whatrustDropFeed&&window.__whatrustDropFeed({{op:\"abort\",drop:{drop_id},file:{idx}}});"
    )
}

fn drop_msg_commit(drop_id: u64, files: usize) -> String {
    // Ternary (not &&) so a missing handler yields a distinguishable "NOHANDLER"
    // ack through eval_with_callback instead of silently evaluating to undefined.
    format!(
        "window.__whatrustDropFeed?window.__whatrustDropFeed({{op:\"commit\",drop:{drop_id},files:{files}}}):\"NOHANDLER\""
    )
}

fn drop_ack_failed(ack: &str) -> bool {
    ["NOHANDLER", "EMPTY", "ERR"]
        .iter()
        .any(|marker| ack.contains(marker))
}

/// Read exactly `expected` bytes from `r`, emitting batches of base64 stanzas. Each
/// stanza is [`DROP_CHUNK_BYTES`] raw bytes (final one shorter, padded), so each
/// base64-encodes standalone; the callback receives a Vec of stanzas so the caller
/// can join them into one eval. Returns [`StreamAbort::Changed`] if the stream ends
/// early or still has data past `expected` — the size was validated at plan time, so
/// a mismatch means the file was modified in between and its snapshot cannot be trusted.
fn stream_chunks<R: std::io::Read>(
    r: &mut R,
    expected: u64,
    mut emit: impl FnMut(Vec<String>) -> Result<(), StreamAbort>,
) -> Result<(), StreamAbort> {
    let mut buf = [0u8; 48 * 1024];
    let mut chunk: Vec<u8> = Vec::with_capacity(DROP_CHUNK_BYTES.min(expected as usize + 2));
    let mut b64 = String::new();
    let mut batch: Vec<String> = Vec::with_capacity(CHUNKS_PER_EVAL);
    let mut total: u64 = 0;
    loop {
        let want = std::cmp::min(buf.len() as u64, expected - total) as usize;
        if want == 0 {
            break;
        }
        let n = r.read(&mut buf[..want]).map_err(StreamAbort::Io)?;
        if n == 0 {
            return Err(StreamAbort::Changed); // shrank below the planned size
        }
        total += n as u64;
        chunk.extend_from_slice(&buf[..n]);
        while chunk.len() > DROP_CHUNK_BYTES {
            b64.clear();
            base64_encode_into(&mut b64, &chunk[..DROP_CHUNK_BYTES]);
            batch.push(std::mem::take(&mut b64));
            chunk.drain(..DROP_CHUNK_BYTES);
            if batch.len() == CHUNKS_PER_EVAL {
                emit(std::mem::take(&mut batch))?;
            }
        }
    }
    // One extra read probes for growth past the planned size.
    if r.read(&mut buf[..1]).map_err(StreamAbort::Io)? != 0 {
        return Err(StreamAbort::Changed);
    }
    // Flush a trailing partial stanza (< DROP_CHUNK_BYTES) only if the last stanza
    // wasn't exactly at a boundary; an exact-boundary remainder would be a 1-byte
    // (or empty) padded stanza that breaks the parity oracle and sends a corrupt file.
    if !chunk.is_empty() {
        b64.clear();
        base64_encode_into(&mut b64, &chunk);
        batch.push(std::mem::take(&mut b64));
    } else if expected == 0 {
        // Zero-length file: emit one empty stanza so the page still gets an end marker.
        batch.push(String::new());
    }
    if !batch.is_empty() {
        emit(batch)?;
    }
    Ok(())
}

/// Stream one planned file to the page as begin + chunk(s) + end.
fn stream_one_file(
    w: &tauri::Webview,
    drop_id: u64,
    idx: usize,
    f: &PlannedFile,
) -> Result<(), StreamAbort> {
    let mut file = std::fs::File::open(&f.path).map_err(StreamAbort::Io)?;
    // fstat on the open handle: the authoritative size for the bytes we will read
    // (the plan-time stat raced against renames/writes).
    let len = file.metadata().map_err(StreamAbort::Io)?.len();
    if len != f.len || len > MAX_DROP_FILE_BYTES {
        return Err(StreamAbort::Changed);
    }
    w.eval(drop_msg_begin(drop_id, idx, &f.name, f.mime, len))
        .map_err(StreamAbort::Eval)?;
    let prefix = drop_msg_chunk_prefix_parts(drop_id, idx);
    let result = stream_chunks(&mut file, len, |stanzas| {
        // Build one JS source string per batch: the parts array as quoted base64 stanzas.
        let mut js = String::with_capacity(
            prefix.len()
                + stanzas.iter().map(|s| s.len() + 3).sum::<usize>()
                + DROP_MSG_CHUNK_SUFFIX_PARTS.len(),
        );
        js.push_str(&prefix);
        for (i, s) in stanzas.iter().enumerate() {
            if i > 0 {
                js.push(',');
            }
            js.push('"');
            js.push_str(s); // base64 alphabet needs no JS-string escaping
            js.push('"');
        }
        js.push_str(DROP_MSG_CHUNK_SUFFIX_PARTS);
        w.eval(js).map_err(StreamAbort::Eval)
    });
    match result {
        Ok(()) => w
            .eval(drop_msg_end(drop_id, idx))
            .map_err(StreamAbort::Eval),
        Err(e) => {
            // Best-effort: tell the page to discard the partial file.
            if !matches!(e, StreamAbort::Eval(_)) {
                let _ = w.eval(drop_msg_abort(drop_id, idx));
            }
            Err(e)
        }
    }
}

/// Plan, stream, and commit one OS drop, then surface the outcome to the user.
fn stream_drop(w: &tauri::Webview, drop_id: u64, paths: &[std::path::PathBuf]) {
    let (planned, mut skips) = plan_drop(paths);
    let planned_total: u64 = planned.iter().map(|f| f.len).sum();
    // For big drops (which now legitimately happen with the raised caps) the old silent
    // multi-second transfer is indistinguishable from a hang. Tell the user up front so a
    // 500 MB video reads as "in progress" rather than "dead window". The skip-summary toast
    // at the end already covers partial failures.
    if planned_total > 32 * 1024 * 1024 {
        let (count, mb) = (planned.len(), planned_total as f64 / (1024.0 * 1024.0));
        crate::notify::show(
            w.app_handle(),
            "Attaching files",
            &format!("Streaming {count} file(s), {mb:.0} MB — large videos take a moment. The window stays usable."),
        );
    }
    let mut streamed = 0usize;
    for (idx, f) in planned.iter().enumerate() {
        match stream_one_file(w, drop_id, idx, f) {
            Ok(()) => {
                crate::dlog::log(&format!(
                    "dragdrop: drop #{drop_id} file {idx}: streamed {} bytes ({})",
                    f.len, f.mime
                ));
                streamed += 1;
            }
            Err(StreamAbort::Io(e)) => {
                crate::dlog::log(&format!(
                    "dragdrop: drop #{drop_id} file {idx}: read failed: {e}"
                ));
                skips.unreadable += 1;
            }
            Err(StreamAbort::Changed) => {
                crate::dlog::log(&format!(
                    "dragdrop: drop #{drop_id} file {idx}: skip, changed while reading"
                ));
                skips.changed += 1;
            }
            Err(StreamAbort::Eval(e)) => {
                crate::dlog::log(&format!(
                    "dragdrop: drop #{drop_id}: eval failed, abandoning drop: {e}"
                ));
                crate::notify::show(
                    w.app_handle(),
                    tr("Arquivos não anexados").as_ref(),
                    tr("Não foi possível enviar os arquivos ao WhatsApp. Tente novamente.")
                        .as_ref(),
                );
                return;
            }
        }
    }
    if streamed > 0 {
        // eval_with_callback: the ack proves the page-side handler actually ran —
        // a plain eval() Ok only means "queued", which used to be logged as success
        // even when injection never happened.
        let app = w.app_handle().clone();
        let commit = drop_msg_commit(drop_id, streamed);
        let res = w.eval_with_callback(commit, move |ack| {
            let ack = ack.trim().to_string();
            crate::dlog::log(&format!("dragdrop: drop #{drop_id} commit ack: {ack}"));
            // NOHANDLER: bridge.js isn't loaded (page mid-navigation). EMPTY: the
            // page received no complete file (chunks lost). ERR: incremental decode
            // failed before attachment. Every case means nothing attached.
            if drop_ack_failed(&ack) {
                crate::notify::show(
                    &app,
                    tr("Arquivos não anexados").as_ref(),
                    tr("O WhatsApp ainda não estava pronto para receber os arquivos. Tente novamente.").as_ref(),
                );
            }
        });
        match res {
            Ok(()) => crate::dlog::log(&format!(
                "dragdrop: drop #{drop_id}: committed {streamed} file(s), awaiting ack"
            )),
            Err(e) => crate::dlog::log(&format!(
                "dragdrop: drop #{drop_id}: commit eval failed: {e}"
            )),
        }
    }
    if skips.total() > 0 {
        crate::notify::show(
            w.app_handle(),
            tr("Alguns arquivos não foram anexados").as_ref(),
            &summarize_skips(&skips),
        );
    }
}

/// Best-effort MIME from the file extension, so WhatsApp routes images/videos/docs to
/// the right composer. Unknown types fall back to a generic binary type (still sends).
///
/// Why the image list matters: bridge.js routes anything whose MIME starts with `image/`
/// to the Photos & Videos composer (a photo); anything else goes to the Document composer.
/// A modern phone photo (AVIF, HEIF/HEIC) that fell through to `application/octet-stream`
/// was therefore attached as a *file* instead of a *photo* — covering those extensions
/// fixes the routing. We deliberately do NOT route niche raster formats (TIFF, ICO, APNG)
/// as images: WhatsApp's photo composer may reject them, which would be worse than the
/// current behaviour of sending them as a document — so they stay documents. Non-native
/// video containers also still go as a document (only mp4/3gpp/quicktime are accepted by
/// the media input), but get a correct label rather than a generic one.
fn mime_for(name: &str) -> &'static str {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        // Images (image/* -> routed to the Photos & Videos composer by bridge.js). Limited to
        // formats WhatsApp's photo composer accepts, so nothing regresses to "not supported".
        "png" => "image/png",
        "jpg" | "jpeg" | "jpe" | "jfif" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "heic" => "image/heic",
        "heif" | "hif" => "image/heif",
        // Video. Only mp4/3gpp/quicktime are accepted by WhatsApp's media input (bridge.js
        // NATIVE_VIDEO); the rest still send, as a document, but with a correct label.
        "mp4" | "m4v" => "video/mp4",
        "mov" | "qt" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "3gp" | "3gpp" => "video/3gpp",
        "3g2" | "3gp2" | "3gpp2" => "video/3gpp2",
        "avi" => "video/x-msvideo",
        "mpeg" | "mpg" => "video/mpeg",
        "mts" | "m2ts" => "video/mp2t",
        "ogv" => "video/ogg",
        "flv" => "video/x-flv",
        // Audio (sent as a document; correct labels help WhatsApp render an audio preview).
        "mp3" => "audio/mpeg",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "aac" => "audio/aac",
        "weba" => "audio/webm",
        "amr" => "audio/amr",
        "mid" | "midi" => "audio/midi",
        // Documents / archives / text.
        "pdf" => "application/pdf",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "rtf" => "application/rtf",
        "odt" => "application/vnd.oasis.opendocument.text",
        "ods" => "application/vnd.oasis.opendocument.spreadsheet",
        "odp" => "application/vnd.oasis.opendocument.presentation",
        "epub" => "application/epub+zip",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "json" => "application/json",
        "xml" => "application/xml",
        "zip" => "application/zip",
        "7z" => "application/x-7z-compressed",
        "rar" => "application/vnd.rar",
        "tar" => "application/x-tar",
        "gz" => "application/gzip",
        "apk" => "application/vnd.android.package-archive",
        _ => "application/octet-stream",
    }
}

/// Append the standard base64 (RFC 4648, with `=` padding) of `data` to `out`. Hand-rolled
/// to avoid pulling a crate into this otherwise lean dependency tree.
///
/// Encodes per 3-byte group, padding only a final partial group. Callers that feed data
/// across multiple calls (streaming) MUST pass whole 3-byte groups on every call except the
/// last — otherwise an interior partial group would be padded mid-stream. [`stream_chunks`]
/// upholds that contract by emitting whole [`DROP_CHUNK_BYTES`] (multiple-of-3) chunks.
pub(crate) fn base64_encode_into(out: &mut String, data: &[u8]) {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    out.reserve(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            T[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[(n & 63) as usize] as char
        } else {
            '='
        });
    }
}

/// Standard base64 of `data` as an owned `String`. Thin wrapper over [`base64_encode_into`].
/// Voice transcription uses this for FluidVoice's JSON audio body.
pub(crate) fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    base64_encode_into(&mut out, data);
    out
}

/// Make sure a platform-suggested download `destination` is usable: keep an
/// absolute path with a file name as-is; otherwise rebuild it as
/// `<download_dir>/<file name>` (file name defaulting to "download", directory
/// defaulting to the temp dir if the platform can't name a Downloads folder).
#[cfg(any(not(windows), test))]
fn ensure_download_destination(
    destination: &mut std::path::PathBuf,
    download_dir: Option<std::path::PathBuf>,
) {
    if destination.is_absolute() && destination.file_name().is_some() {
        return;
    }
    let name = destination
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "download".into());
    let mut dir = download_dir.unwrap_or_else(std::env::temp_dir);
    dir.push(name);
    *destination = dir;
}

/// Track the last-focused account window in `ActiveAccount`. Registered once per
/// window inside `open_account_window`, so startup *and* dynamically-added windows
/// get it exactly once.
fn register_focus_listener(app: &AppHandle, win: &WebviewWindow) {
    let app_handle = app.clone();
    let label = win.label().to_string();
    win.on_window_event(move |event| match event {
        tauri::WindowEvent::Focused(true) => {
            take_over_scheduled_account(&app_handle, &label);
            if let Some(active) = app_handle.try_state::<ActiveAccount>() {
                *crate::lock::guard(&active) = label.clone();
            }
            #[cfg(windows)]
            if let Some(w) = app_handle.get_webview_window(&label) {
                focus_webview_windows(&w);
            }
        }
        tauri::WindowEvent::Destroyed => {
            destroy_page_popouts(&app_handle, &label);
            crate::scheduled_messages::forget_view(&app_handle, &label);
            crate::sync_status::forget(&app_handle, &label);
        }
        // Menu-bar mode: losing focus dismisses a presented panel; the
        // webview keeps running while hidden (see `background_throttling`).
        #[cfg(target_os = "macos")]
        tauri::WindowEvent::Focused(false) => {
            crate::menubar::on_focus_lost(&app_handle, &label);
        }
        _ => {}
    });
}

/// Windows (issue #85): activating the window with Alt+Tab focuses the
/// top-level window but not WebView2's child window, so the composer shows a
/// caret yet keys go nowhere until a click. Hand keyboard focus to the webview;
/// WebView2 then restores focus to the element that had it in the page.
#[cfg(windows)]
fn focus_webview_windows(win: &WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC;
    let _ = win.with_webview(|webview| {
        // SAFETY: with_webview runs on the UI thread that owns the controller.
        let _ = unsafe {
            webview
                .controller()
                .MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
        };
    });
}

/// Apply per-account session isolation to a window builder.
///
/// The `default` account uses the default webview store (no override) so the
/// pre-multi-account login is preserved. Additional accounts get an isolated store:
/// `data_directory` on Linux/Windows, `data_store_identifier` (the persisted v4 UUID)
/// on macOS. `data_directory`/`data_store_identifier` compile on every platform in
/// tauri; only *which* one is called is cfg-gated, with a `compile_error!()` catch-all
/// so a future platform can't silently skip isolation.
fn apply_isolation<'a>(
    builder: WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle<tauri::Wry>>,
    account: &Account,
    app: &AppHandle,
) -> WebviewWindowBuilder<'a, tauri::Wry, tauri::AppHandle<tauri::Wry>> {
    // The default account always uses the shared default store.
    if account.id == "default" {
        return builder;
    }

    #[cfg(any(target_os = "linux", windows))]
    {
        let _ = app;
        if let Ok(dir) = accounts::profile_dir(app, &account.id) {
            let _ = std::fs::create_dir_all(&dir);
            return builder.data_directory(dir);
        }
        builder
    }
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        // Non-default accounts carry a persisted, non-nil v4 UUID. Fall back to a
        // freshly generated non-nil UUID rather than risk the nil-UUID exception.
        let uuid = account.store_uuid.unwrap_or_else(accounts::gen_store_uuid);
        builder.data_store_identifier(uuid)
    }
    #[cfg(not(any(target_os = "linux", windows, target_os = "macos")))]
    {
        let _ = (builder, account, app);
        compile_error!("per-account session isolation is not implemented for this platform");
    }
}

/// Whether the platform can isolate additional accounts. macOS needs >= 14 for
/// `data_store_identifier`. Linux/Windows always can. Returns an `Err` message
/// suitable for surfacing in the Accounts UI.
pub fn ensure_isolation_supported() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{NSOperatingSystemVersion, NSProcessInfo};
        // data_store_identifier requires macOS >= 14.
        let required = NSOperatingSystemVersion {
            majorVersion: 14,
            minorVersion: 0,
            patchVersion: 0,
        };
        let ok = NSProcessInfo::processInfo().isOperatingSystemAtLeastVersion(required);
        if ok {
            Ok(())
        } else {
            Err("Multiple accounts require macOS 14 or newer.".into())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(())
    }
}

/// Clear the website data store that holds an account's WhatsApp login. The
/// store is bound to a webview, so a hidden one is opened when the account's
/// window is already gone. macOS only; other platforms delete a profile folder.
///
/// The caller must pass the account as it was before removal: it is already
/// gone from `accounts.json` by the time cleanup runs.
#[cfg(target_os = "macos")]
pub(crate) fn clear_account_data_store(
    app: &AppHandle,
    account: &crate::accounts::Account,
) -> Result<(), String> {
    let label = accounts::window_label(&account.id);
    if let Some(view) = app.get_webview(&label) {
        view.clear_all_browsing_data()
            .map_err(|error| error.to_string())?;
        return Ok(());
    }
    let temp = format!(
        "wa-clear-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let built = {
        let mut builder = tauri::WebviewWindowBuilder::new(
            app,
            &temp,
            tauri::WebviewUrl::App("about:blank".into()),
        )
        .visible(false)
        .skip_taskbar(true)
        .decorations(false);
        builder = apply_isolation(builder, account, app);
        builder.build()
    };
    let result = match built {
        Ok(win) => {
            let cleared = win
                .clear_all_browsing_data()
                .map_err(|error| error.to_string());
            let _ = win.destroy();
            cleared
        }
        Err(error) => Err(format!("Could not open the account store: {error}")),
    };
    result
}

/// The reply popup records a voice note in its own webview. macOS asks with the
/// system microphone prompt. Linux and Windows deny it unless this window asks,
/// and this window only loads our popup page.
pub(crate) fn allow_popup_microphone(win: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::glib::prelude::ObjectExt;
        use webkit2gtk::{PermissionRequestExt, WebViewExt};
        let _ = win.with_webview(|webview| {
            let wv = webview.inner();
            if let Some(settings) = WebViewExt::settings(&wv) {
                settings.set_property("enable-media-stream", true);
            }
            wv.connect_permission_request(|_wv, req| {
                req.allow();
                true
            });
        });
    }
    #[cfg(target_os = "windows")]
    {
        let _ = win.with_webview(allow_popup_microphone_windows);
    }
    #[cfg(target_os = "macos")]
    {
        // The popup records a voice note. Same system prompt as a call.
        let _ = win;
        crate::capture_prompt::install();
    }
}

/// Grant microphone/camera + media settings to WhatsApp Web, and make sure the
/// site actually sees our Chrome UA. The system webview denies getUserMedia by
/// default, which blocks voice messages (the "Allow microphone" prompt). We
/// enable the media settings and auto-approve the webview's permission requests
/// for the WhatsApp window.
///
/// Reality check (verified against webkit2gtk 2.52.3 on this distro): the
/// library is built WITHOUT a WebRTC backend — `RTCPeerConnection` stays
/// undefined even with `enable-webrtc` on (the setting is kept as a harmless
/// forward-compat no-op). Voice/video CALLS therefore cannot work in the Linux
/// system webview no matter what we spoof; WhatsApp's "your browser doesn't
/// support calling" is, on Linux, literally true. Calls can work on Windows
/// (WebView2 is Chromium and ships WebRTC).
fn enable_webview_media(win: &tauri::Webview) {
    #[cfg(target_os = "linux")]
    {
        use webkit2gtk::glib::prelude::ObjectExt;
        use webkit2gtk::{PermissionRequestExt, WebViewExt};
        let _ = win.with_webview(|webview| {
            let wv = webview.inner();
            if let Some(settings) = WebViewExt::settings(&wv) {
                settings.set_property("enable-media-stream", true);
                settings.set_property("enable-mediasource", true);
                settings.set_property("enable-webrtc", true);
                settings.set_property("enable-encrypted-media", true);
                // CRITICAL: WebKitGTK hardcodes per-site UA quirks, and
                // web.whatsapp.com is on the list — with quirks enabled (the
                // default) the engine REPLACES our Chrome UA with a fake macOS
                // Safari string ("... Version/60.5 Safari/605.1.15"), which
                // WhatsApp reads as an ancient Safari and answers by disabling
                // video sending and calling ("please update your browser").
                // Turning quirks off lets CHROME_UA through unmodified.
                settings.set_property("enable-site-specific-quirks", false);
                disable_hidden_timer_throttling(&settings);
                // Opt-in inspector for live diagnosis: run `WHATRUST_DEVTOOLS=1
                // whatrust` and right-click > Inspect Element.
                if std::env::var_os("WHATRUST_DEVTOOLS").is_some() {
                    settings.set_property("enable-developer-extras", true);
                }
            }
            wv.connect_permission_request(|wv, req| {
                // Grant only to WhatsApp itself; any other page that ends up in
                // this webview gets nothing.
                let from_whatsapp = wv
                    .uri()
                    .is_some_and(|u| u.starts_with("https://web.whatsapp.com/"));
                if from_whatsapp {
                    req.allow();
                } else {
                    req.deny();
                }
                true
            });
            // The initial navigation was issued before this callback ran, i.e.
            // with the quirked UA still active. Reload once so the session is
            // consistently Chrome from the very first request WhatsApp sees.
            wv.reload();
            crate::dlog::log(
                "webview: media settings applied, site-specific quirks OFF, reloaded with Chrome UA",
            );
        });
    }
    #[cfg(target_os = "windows")]
    {
        let (app, label) = (win.app_handle().clone(), win.label().to_string());
        let _ = win.with_webview(move |webview| enable_media_windows(webview, app, label));
    }
    #[cfg(target_os = "macos")]
    {
        // Wry grants capture without asking macOS. That skips the system dialog,
        // and a second account's own WebContent process then cannot open the
        // devices. `install` asks AVCaptureDevice first, which is the prompt.
        crate::capture_prompt::install();
        // `background_throttling(Disabled)` covers a webview that WebKit treats as
        // inactive. A minimized or ordered-out window can still be "in a window"
        // and then hit the older hidden-page timer stretch, which grows the
        // longer the page is unused. Turn that off too when this WebKit has it.
        disable_hidden_timer_throttling_macos(win);
    }
}

/// Stop WebKit from lengthening timers on a hidden page (WebKitGTK ≥ 2.42).
#[cfg(target_os = "linux")]
fn disable_hidden_timer_throttling(settings: &webkit2gtk::Settings) {
    use std::ffi::{c_char, c_void, CStr};
    use webkit2gtk::glib::translate::ToGlibPtr;

    #[repr(C)]
    struct FeatureList {
        _private: [u8; 0],
    }

    extern "C" {
        fn webkit_settings_get_all_features() -> *mut FeatureList;
        fn webkit_feature_list_get_length(list: *mut FeatureList) -> usize;
        fn webkit_feature_list_get(list: *mut FeatureList, index: usize) -> *mut c_void;
        fn webkit_feature_list_unref(list: *mut FeatureList);
        fn webkit_feature_get_identifier(feature: *mut c_void) -> *const c_char;
        fn webkit_settings_set_feature_enabled(
            settings: *mut c_void,
            feature: *mut c_void,
            enabled: i32,
        );
    }

    unsafe {
        let list = webkit_settings_get_all_features();
        if list.is_null() {
            return;
        }
        // The pointer type has to be named. Casting `.0` straight to `c_void`
        // leaves the glib translation's pointer parameter unconstrained.
        let stash: webkit2gtk::glib::translate::Stash<
            *mut webkit2gtk::ffi::WebKitSettings,
            webkit2gtk::Settings,
        > = settings.to_glib_none();
        let settings_ptr = stash.0 as *mut c_void;
        let mut turned_off = 0u32;
        for index in 0..webkit_feature_list_get_length(list) {
            let feature = webkit_feature_list_get(list, index);
            if feature.is_null() {
                continue;
            }
            let id_ptr = webkit_feature_get_identifier(feature);
            if id_ptr.is_null() {
                continue;
            }
            let id = CStr::from_ptr(id_ptr).to_string_lossy();
            if suspends_hidden_sync(&id) {
                webkit_settings_set_feature_enabled(settings_ptr, feature, 0);
                turned_off += 1;
            }
        }
        webkit_feature_list_unref(list);
        if turned_off > 0 {
            crate::dlog::log(&format!(
                "webview: hidden-page timer throttling off ({turned_off})"
            ));
        } else {
            crate::dlog::log("webview: hidden-page timer features not found");
        }
    }
}

/// Stop WKWebView from lengthening timers while the window is hidden or minimized.
#[cfg(target_os = "macos")]
fn disable_hidden_timer_throttling_macos(win: &tauri::Webview) {
    use objc2::runtime::{AnyObject, Bool, Sel};
    use objc2::{msg_send, sel};
    let _ = win.with_webview(|webview| unsafe {
        let view = webview.inner() as *mut AnyObject;
        if view.is_null() {
            return;
        }
        let config: *mut AnyObject = msg_send![view, configuration];
        if config.is_null() {
            return;
        }
        let prefs: *mut AnyObject = msg_send![config, preferences];
        if prefs.is_null() {
            return;
        }
        turn_off_pref(prefs, sel!(_setHiddenPageDOMTimerThrottlingEnabled:));
        turn_off_pref(prefs, sel!(_setHiddenPageDOMTimerThrottlingAutoIncreases:));
        turn_off_pref(
            prefs,
            sel!(_setPageVisibilityBasedProcessSuppressionEnabled:),
        );
    });

    unsafe fn turn_off_pref(prefs: *mut AnyObject, selector: Sel) {
        let responds: Bool = msg_send![prefs, respondsToSelector: selector];
        if !responds.as_bool() {
            return;
        }
        // Each selector takes a BOOL and returns void. The three names are
        // spelled out so the message send matches the selector we probed.
        if selector == sel!(_setHiddenPageDOMTimerThrottlingEnabled:) {
            let _: () = msg_send![prefs, _setHiddenPageDOMTimerThrottlingEnabled: Bool::NO];
        } else if selector == sel!(_setHiddenPageDOMTimerThrottlingAutoIncreases:) {
            let _: () = msg_send![prefs, _setHiddenPageDOMTimerThrottlingAutoIncreases: Bool::NO];
        } else if selector == sel!(_setPageVisibilityBasedProcessSuppressionEnabled:) {
            let _: () =
                msg_send![prefs, _setPageVisibilityBasedProcessSuppressionEnabled: Bool::NO];
        }
    }
}

#[cfg(windows)]
struct NativeNotification {
    notification: webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Notification,
    shown: bool,
    clicked: bool,
    closed: bool,
}
#[cfg(windows)]
thread_local! { static NATIVE_NOTIFICATIONS: std::cell::RefCell<std::collections::HashMap<String, NativeNotification>> = std::cell::RefCell::new(std::collections::HashMap::new()); }
#[cfg(windows)]
pub fn native_report(app: &AppHandle, id: &str, action: &str) {
    let id = id.to_string();
    let action = action.to_string();
    let handle = app.clone();
    // Never reenter a WebView2 notification callback, and never keep the
    // RefCell borrowed while invoking COM (which can dispatch page events).
    tauri::async_runtime::spawn_blocking(move || {
        let _ = handle.run_on_main_thread(move || {
            let _health = crate::ui_health::enter("notification lifecycle");
            let item = NATIVE_NOTIFICATIONS.with(|items| items.borrow_mut().remove(&id));
            let Some(mut n) = item else {
                return;
            };
            if action == "discard" {
                return;
            }
            unsafe {
                if action == "shown" && !n.shown && n.notification.ReportShown().is_ok() {
                    n.shown = true;
                }
                if action == "clicked" {
                    n.clicked = true;
                }
                if action == "closed" {
                    n.closed = true;
                }
                if n.shown && n.clicked {
                    let _ = n.notification.ReportClicked();
                    n.clicked = false;
                }
                if n.shown && n.closed {
                    let _ = n.notification.ReportClosed();
                    return;
                }
            }
            NATIVE_NOTIFICATIONS.with(|items| items.borrow_mut().insert(id, n));
        });
    });
}

#[cfg(target_os = "windows")]
fn allow_popup_microphone_windows(webview: tauri::webview::PlatformWebview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2PermissionRequestedEventArgs, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    };
    use webview2_com::PermissionRequestedEventHandler;
    unsafe {
        let controller = webview.controller();
        let core: ICoreWebView2 = match controller.CoreWebView2() {
            Ok(c) => c,
            Err(_) => return,
        };
        let handler = PermissionRequestedEventHandler::create(Box::new(
            move |_wv: Option<ICoreWebView2>,
                  args: Option<ICoreWebView2PermissionRequestedEventArgs>|
                  -> windows_core::Result<()> {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                    args.PermissionKind(&mut kind)?;
                    if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                    } else {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                    }
                }
                Ok(())
            },
        ));
        let mut token: i64 = 0;
        let _ = core.add_PermissionRequested(&handler, &mut token);
    }
}

#[cfg(windows)]
fn wire_call_popout_windows(webview: tauri::webview::PlatformWebview, window: tauri::Window) {
    use webview2_com::WindowCloseRequestedEventHandler;

    // SAFETY: with_webview runs on the controller's UI thread.
    unsafe {
        let Ok(core) = webview.controller().CoreWebView2() else {
            return;
        };
        allow_whatsapp_permissions_windows(&core, false);

        // Wry closes the child HWND on window.close(). Close the outer window too.
        let handler = WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
            let _ = window.close();
            Ok(())
        }));
        let mut token = 0;
        if core.add_WindowCloseRequested(&handler, &mut token).is_err() {
            crate::dlog::log("call: could not register popout close handler");
        }
    }
}

/// Allow microphone and camera requests from WhatsApp Web, including previously
/// blocked requests. The account view also handles desktop notifications.
#[cfg(windows)]
unsafe fn allow_whatsapp_permissions_windows(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    notifications: bool,
) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2PermissionRequestedEventArgs, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_CAMERA, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE,
        COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    };
    use webview2_com::PermissionRequestedEventHandler;

    unsafe {
        let handler = PermissionRequestedEventHandler::create(Box::new(
            move |_wv: Option<ICoreWebView2>,
                  args: Option<ICoreWebView2PermissionRequestedEventArgs>|
                  -> windows_core::Result<()> {
                if let Some(args) = args {
                    let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                    args.PermissionKind(&mut kind)?;
                    let capture = kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE
                        || kind == COREWEBVIEW2_PERMISSION_KIND_CAMERA;
                    if !notifications && !capture {
                        return Ok(());
                    }
                    let mut uri = windows_core::PWSTR::null();
                    args.Uri(&mut uri)?;
                    let uri = webview2_com::take_pwstr(uri);
                    if is_whatsapp_origin(&uri)
                        && (capture || kind == COREWEBVIEW2_PERMISSION_KIND_NOTIFICATIONS)
                    {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                    } else {
                        args.SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)?;
                    }
                }
                Ok(())
            },
        ));
        let mut token: i64 = 0;
        let _ = core.add_PermissionRequested(&handler, &mut token);
    }
}

/// Bridge both page and worker notifications into whatRust's lock-aware toasts
/// (issue #3). The injected page bridge only sees page notifications.
#[cfg(windows)]
fn enable_media_windows(webview: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2, ICoreWebView2NotificationReceivedEventArgs, ICoreWebView2_24,
        COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
        COREWEBVIEW2_PHYSICAL_KEY_STATUS,
    };
    use webview2_com::NotificationReceivedEventHandler;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT};
    use windows_core::Interface;

    // SAFETY: with_webview runs on the controller's UI thread.
    unsafe {
        let controller = webview.controller();
        let Ok(core) = controller.CoreWebView2() else {
            return;
        };
        allow_whatsapp_permissions_windows(&core, true);

        // Issue #80: Ctrl+Shift+P is a WebView2 browser accelerator ("print with
        // the system dialog"). WebView2 handles it before the page, so the
        // privacy panel's own keydown listener never saw it on Windows and the
        // print dialog opened instead. Claim the combination here and open the
        // panel ourselves; every other accelerator keeps its normal behaviour.
        let keys_app = app.clone();
        let keys_label = label.clone();
        let keys = webview2_com::AcceleratorKeyPressedEventHandler::create(Box::new(
            move |_controller, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                let mut vk = 0u32;
                args.VirtualKey(&mut vk)?;
                let held = |k: u16| GetKeyState(k as i32) < 0;
                if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    && vk == u32::from(b'P')
                    && held(VK_CONTROL.0)
                    && held(VK_SHIFT.0)
                    && !held(VK_MENU.0)
                {
                    args.SetHandled(true)?;
                    let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
                    args.PhysicalKeyStatus(&mut status)?;
                    // A held key repeats; toggle once per press.
                    if !status.WasKeyDown.as_bool() {
                        if let Some(v) = keys_app.get_webview(&keys_label) {
                            let _ = v.eval(PRIVACY_PANEL_JS);
                        }
                    }
                }
                Ok(())
            },
        ));
        let mut keys_token: i64 = 0;
        let _ = controller.add_AcceleratorKeyPressed(&keys, &mut keys_token);

        // NotificationReceived needs ICoreWebView2_24 (WebView2 runtime 1.0.2895+).
        let Ok(core24) = core.cast::<ICoreWebView2_24>() else {
            crate::dlog::log("webview2: NotificationReceived unavailable (runtime too old)");
            return;
        };
        let native_label = label.clone();
        let native_app = app.clone();
        let handler = NotificationReceivedEventHandler::create(Box::new(
            move |_wv: Option<ICoreWebView2>,
                  args: Option<ICoreWebView2NotificationReceivedEventArgs>|
                  -> windows_core::Result<()> {
                let Some(args) = args else { return Ok(()) };
                let notification = args.Notification()?;
                let mut title = windows_core::PWSTR::null();
                let mut body = windows_core::PWSTR::null();
                notification.Title(&mut title)?;
                notification.Body(&mut body)?;
                let (title, body) = (
                    webview2_com::take_pwstr(title),
                    webview2_com::take_pwstr(body),
                );
                // The sender's picture: a PNG data URI is read here; blob:/https:
                // ones need the page (notification_icon), see native_icon.rs.
                let mut icon_uri = windows_core::PWSTR::null();
                let icon_uri = match notification.IconUri(&mut icon_uri) {
                    Ok(()) => webview2_com::take_pwstr(icon_uri),
                    Err(_) => String::new(),
                };
                let icon_uri = crate::native_icon::classify(&icon_uri);
                // Ours to show: WebView2 draws nothing itself.
                args.SetHandled(true)?;
                let identity = crate::notify::event_id();
                let close_app = app.clone();
                let close_identity = identity.clone();
                let close = webview2_com::NotificationCloseRequestedEventHandler::create(Box::new(
                    move |_, _| {
                        crate::notify::cancel_native(&close_app, &close_identity);
                        Ok(())
                    },
                ));
                let mut close_token = 0;
                let _ = notification.add_CloseRequested(&close, &mut close_token);
                NATIVE_NOTIFICATIONS.with(|items| {
                    let mut items = items.borrow_mut();
                    if items.len() >= 256 {
                        if let Some(key) = items.keys().next().cloned() {
                            items.remove(&key);
                        }
                    }
                    items.insert(
                        identity.clone(),
                        NativeNotification {
                            notification,
                            shown: false,
                            clicked: false,
                            closed: false,
                        },
                    );
                });
                let icon = match icon_uri {
                    crate::native_icon::IconUri::NeedsPage => {
                        crate::notify::native_hold(
                            &app,
                            crate::native_icon::Held {
                                label: native_label.clone(),
                                title,
                                body,
                                identity,
                            },
                        );
                        return Ok(());
                    }
                    crate::native_icon::IconUri::Png(png) => Some(png),
                    crate::native_icon::IconUri::None => None,
                };
                crate::notify::from_event(
                    &app,
                    &native_label,
                    &title,
                    &body,
                    icon.as_deref(),
                    crate::notify::Source::WebView2,
                    &identity,
                    false,
                    None,
                );
                Ok(())
            },
        ));
        let mut token: i64 = 0;
        match core24.add_NotificationReceived(&handler, &mut token) {
            Ok(()) => {
                native_app
                    .state::<crate::notify::Recent>()
                    .set_native(&label, true);
                crate::dlog::log("webview2: NotificationReceived handler installed");
            }
            Err(e) => crate::dlog::log(&format!("webview2: NotificationReceived failed: {e}")),
        }
    }
}

/// Create the account webview if it was released or never opened. Hidden so
/// the caller can present it (panel, child view, or normal window).
fn ensure_account_webview(app: &AppHandle, label: &str) -> bool {
    if app.get_webview(label).is_some() {
        return true;
    }
    let Some(id) = accounts::id_from_label(label) else {
        return false;
    };
    let Some(account) = accounts::load(app)
        .accounts
        .into_iter()
        .find(|account| account.id == id)
    else {
        return false;
    };
    open_account_window(app, &account, true).is_ok() && app.get_webview(label).is_some()
}

/// Destroy one account's browser process. Close the web view first: that is
/// what owns the process, and `destroy` is posted separately. `destroy` skips
/// close-to-tray, which would hide the window and leave the process running.
/// The window handle has to be taken before `close`, because closing removes
/// the view from the manager and a later lookup cannot find the window.
/// Child views in single-window mode are closed without taking the parent
/// window with them.
pub(crate) fn release_account_webview(app: &AppHandle, label: &str) {
    if accounts::id_from_label(label).is_none() {
        return;
    }
    crate::media_interruption::abandon_view(label);
    if crate::sessions::enabled() {
        if let Some(id) = accounts::id_from_label(label) {
            let _ = crate::sessions::close_account_view(app, id);
        }
        return;
    }
    destroy_page_popouts(app, label);
    crate::scheduled_messages::forget_view(app, label);
    #[cfg(target_os = "macos")]
    crate::menubar::forget_window(label);
    let window = app.get_webview_window(label);
    if let Some(view) = app.get_webview(label) {
        let _ = view.close();
    }
    if let Some(win) = window {
        let _ = win.destroy();
    }
}

fn another_account_is_open(app: &AppHandle, except: &str) -> bool {
    app.webviews()
        .keys()
        // A view the scheduler warmed is hidden; the user never opened it.
        .any(|label| {
            accounts::id_from_label(label).is_some()
                && label != except
                && !is_scheduled_account(app, label)
        })
}

/// A newly opened account shares the main window until this runs. Move it out
/// so the account already on screen stays where it is.
pub(crate) fn separate_if_sharing_main(app: &AppHandle, label: &str) {
    // Linux and macOS reach the shared window only through "Show all accounts
    // in one window", where opening an account must not give it its own.
    if !cfg!(windows) || !another_account_is_open(app, label) {
        return;
    }
    let Some(view) = app.get_webview(label) else {
        return;
    };
    if view.window().label() != "main" {
        return;
    }
    if let Some(id) = accounts::id_from_label(label) {
        let _ = crate::sessions::detach(app, id);
    }
}

/// Physical-pixel rectangle for monitor math. All Tauri monitor and window
/// geometry used here is physical, so the two stay in the same space.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

/// Minimum visible share (percent) for a restored window to be left alone.
/// Below this the window is effectively lost (e.g. a position saved on a
/// monitor that is no longer connected) and gets moved on-screen.
const MIN_VISIBLE_PERCENT: i64 = 15;

/// Width of a title-bar strip (physical px) considered grabbable. A window
/// showing at least this much of its title bar stays put even when the rest
/// of it is off-screen, so a window being dragged is never yanked away.
const TITLE_GRAB_PX: i64 = 200;

/// Where to move a window rect that is essentially invisible on `monitors`
/// (primary monitor first), or `None` when enough of it is already visible
/// to grab. `top_reserve` is the physical-pixel strip kept clear at the top
/// of the target monitor (menu bar plus title bar); callers pass a
/// scale-aware value so the title bar never lands under the menu bar.
/// Picks the monitor with the largest overlap so a window straddling two
/// screens stays where it is; ties (including no overlap anywhere) land on
/// the primary monitor. A window larger than the monitor pins to the cleared
/// corner instead of centering off both edges.
/// Diagnostics for [`clamp_offscreen`]: the destination plus the visible
/// area percent and the on-screen title-bar width the decision used.
pub fn offscreen_debug(
    window: IRect,
    monitors: &[IRect],
    top_reserve: i32,
) -> (Option<(i32, i32)>, i64, i64) {
    let area = window.w.max(0) as i64 * window.h.max(0) as i64;
    if area <= 0 {
        return (None, 100, 0);
    }
    let mut visible: i64 = 0;
    let mut title: i64 = 0;
    let mut best: i64 = 0;
    let mut target = 0usize;
    let strip_h = window.h.min(40);
    for (i, m) in monitors.iter().enumerate() {
        let iw = (window.x + window.w).min(m.x + m.w) - window.x.max(m.x);
        let ih = (window.y + window.h).min(m.y + m.h) - window.y.max(m.y);
        let overlap = iw.max(0) as i64 * ih.max(0) as i64;
        if overlap > best {
            best = overlap;
            target = i;
        }
        visible += overlap;
        let strip_ih = (window.y + strip_h).min(m.y + m.h) - window.y.max(m.y);
        if strip_ih > 0 {
            title += iw.max(0) as i64;
        }
    }
    let pct = visible * 100 / area;
    if visible * 100 >= area * MIN_VISIBLE_PERCENT {
        return (None, pct, title);
    }
    if title >= (window.w.max(0) as i64).min(TITLE_GRAB_PX) {
        return (None, pct, title);
    }
    let m = match monitors.get(target) {
        Some(m) => m,
        None => return (None, pct, title),
    };
    let lo_x = m.x + 8;
    let hi_x = (m.x + m.w - 8 - window.w).max(lo_x);
    let lo_y = m.y + top_reserve.max(8);
    let hi_y = (m.y + m.h - 8 - window.h).max(lo_y);
    (
        Some((window.x.clamp(lo_x, hi_x), window.y.clamp(lo_y, hi_y))),
        pct,
        title,
    )
}

pub fn clamp_offscreen(window: IRect, monitors: &[IRect], top_reserve: i32) -> Option<(i32, i32)> {
    offscreen_debug(window, monitors, top_reserve).0
}

/// Move `window` on-screen when a restored position left it essentially
/// invisible (unplugged monitor, changed layout). Windows that are at least
/// partly visible — including intentionally parked ones — are never touched,
/// nor are minimized, maximized, or fullscreen windows.
pub fn ensure_on_screen(app: &AppHandle, window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }
    if window.is_maximized().unwrap_or(false) {
        return;
    }
    if window.is_fullscreen().unwrap_or(false) {
        return;
    }
    let Ok(pos) = window.outer_position() else {
        return;
    };
    let Ok(size) = window.outer_size() else {
        return;
    };
    let Ok(all) = app.available_monitors() else {
        return;
    };
    if all.is_empty() {
        return;
    }
    let mut monitors: Vec<IRect> = Vec::with_capacity(all.len());
    if let Ok(Some(primary)) = app.primary_monitor() {
        monitors.push(IRect {
            x: primary.position().x,
            y: primary.position().y,
            w: primary.size().width as i32,
            h: primary.size().height as i32,
        });
    }
    for m in &all {
        let rect = IRect {
            x: m.position().x,
            y: m.position().y,
            w: m.size().width as i32,
            h: m.size().height as i32,
        };
        if !monitors.contains(&rect) {
            monitors.push(rect);
        }
    }
    let win = IRect {
        x: pos.x,
        y: pos.y,
        w: size.width as i32,
        h: size.height as i32,
    };
    // macOS: keep menu bar plus title bar clear (~64pt) so the moved window
    // stays grabbable; elsewhere a plain 8px margin is enough.
    let scale = window.scale_factor().unwrap_or(1.0);
    let top_reserve = if cfg!(target_os = "macos") {
        (64.0 * scale).round() as i32
    } else {
        8
    };
    if let Some((x, y)) = clamp_offscreen(win, &monitors, top_reserve) {
        if (x, y) != (pos.x, pos.y) {
            crate::dlog::log(&format!(
                "window {} was off-screen at {},{}; moved to {},{}",
                window.label(),
                pos.x,
                pos.y,
                x,
                y
            ));
            let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
        }
    }
}

/// [`ensure_on_screen`] for account/settings windows.
pub fn ensure_webview_on_screen(app: &AppHandle, window: &WebviewWindow) {
    ensure_on_screen(app, &window.as_ref().window());
}

/// Re-clamp shortly after creation. The window-state plugin restores the
/// saved position when the webview is ready, which lands after `build()` and
/// can move the window back off-screen. Only ever moves invisible windows,
/// so a window the user can see is never disturbed.
/// Backstop for late restores and hot-unplugged monitors: every few seconds,
/// move any window that is essentially invisible back on-screen. Only
/// invisible windows ever move, so visible ones — including ones being
/// dragged — are never disturbed.
pub fn start_offscreen_watchdog(app: &AppHandle) {
    let handle = app.clone();
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(3));
        let ui = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            // A window that holds webviews is in both lists. Check it once.
            let mut seen = std::collections::HashSet::new();
            for (label, w) in ui.windows() {
                ensure_on_screen(&ui, &w);
                seen.insert(label);
            }
            for (_, view) in ui.webviews() {
                let parent = view.window();
                if seen.insert(parent.label().to_string()) {
                    ensure_on_screen(&ui, &parent);
                }
            }
        });
    });
}

pub(crate) fn recheck_on_screen_later(app: AppHandle, label: String) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(2500));
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = ui.get_window(&label) {
                ensure_on_screen(&ui, &w);
            } else if let Some(w) = ui.get_webview_window(&label) {
                ensure_on_screen(&ui, &w.as_ref().window());
            }
        });
    });
}

/// Show + unminimize + focus an account window by its `wa-<id>` label.
/// On macOS a restyled window first gets its standard presentation back, and in
/// menu-bar-only mode it opens as a panel. Accounts the user already opened
/// stay open.
pub fn show_account(app: &AppHandle, label: &str) {
    // A restored position can be off-screen (unplugged monitor). Clamp before
    // revealing so the window never opens invisibly.
    if crate::sessions::enabled() {
        if let Some(w) = app.get_window("main") {
            ensure_on_screen(app, &w);
        }
    } else if let Some(w) = app.get_webview_window(label) {
        ensure_webview_on_screen(app, &w);
    }
    if !crate::lock::is_unlocked(app) {
        // Single-window activation remembers the account and restores it on
        // unlock. A bare lock screen would forget a notification click.
        if crate::sessions::enabled() {
            crate::sessions::activate(app, label);
        } else {
            crate::lock::show_lock_window(app);
        }
        return;
    }
    let warmed = take_over_scheduled_account(app, label);
    let existed = app.get_webview(label).is_some();
    let ready = ensure_account_webview(app, label);
    // The first time an account is opened while another is already open, give
    // it its own window. Switching back to one that is already open only
    // focuses it.
    if crate::sessions::enabled() && ready && (!existed || warmed) {
        // Detach waits on the UI thread. The tray calls this from that thread,
        // so the move onto its own window happens in the background.
        let app = app.clone();
        let label = label.to_string();
        std::thread::spawn(move || separate_if_sharing_main(&app, &label));
    }
    if crate::sessions::enabled() {
        crate::sessions::activate(app, label);
    }
    #[cfg(not(windows))]
    if !crate::sessions::enabled() {
        #[cfg(target_os = "macos")]
        {
            if crate::menubar::enabled(app) {
                crate::menubar::reveal(app, Some(label), None);
            } else {
                show_account_legacy(app, label);
            }
        }
        #[cfg(not(target_os = "macos"))]
        show_account_legacy(app, label);
    }
    if ready {
        if let Some(active) = app.try_state::<ActiveAccount>() {
            *crate::lock::guard(&active) = label.to_string();
        }
    }
}

#[cfg(not(windows))]
fn show_account_legacy(app: &AppHandle, label: &str) {
    if !crate::lock::is_unlocked(app) {
        crate::lock::show_lock_window(app);
        return;
    }
    if app.get_webview_window(label).is_none() {
        // Not built yet by the staggered startup: build it (hidden) now.
        let account = accounts::id_from_label(label).and_then(|id| {
            accounts::load(app)
                .accounts
                .into_iter()
                .find(|a| a.id == id)
        });
        if let Some(account) = account {
            let _ = build_account_window(app, &account, true);
        }
    }
    #[cfg(target_os = "macos")]
    if crate::menubar::enabled(app) {
        crate::menubar::reveal(app, Some(label), None);
        return;
    }
    #[cfg(target_os = "macos")]
    crate::menubar::restore_window(app, label);
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Show the active (last-focused) account window. Falls back to the first existing
/// account window, then the settings window.
pub fn show_active(app: &AppHandle) {
    // If the app is locked, any "reveal" request shows the lock screen, never an
    // account window. Covers tray click, global shortcut, single-instance, macOS Reopen.
    if !crate::lock::is_unlocked(app) {
        crate::lock::show_lock_window(app);
        return;
    }
    // Menu-bar mode: the panel is the app.
    #[cfg(target_os = "macos")]
    if crate::menubar::enabled(app) {
        crate::menubar::reveal(app, None, None);
        return;
    }
    if let Some(active) = app.try_state::<ActiveAccount>() {
        let label = crate::lock::guard(&active).clone();
        if app.get_webview(&label).is_some() {
            show_account(app, &label);
            return;
        }
    }
    // Fall back to any account window.
    if let Some(label) = app
        .webviews()
        .keys()
        .find(|l| l.starts_with("wa-"))
        .cloned()
    {
        show_account(app, &label);
        return;
    }
    // Last resort: the settings window.
    if let Some(w) = app.get_webview_window("settings") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Backwards-compatible shim: single-instance + macOS Reopen call this; it now
/// targets the active account.
pub fn show_main(app: &AppHandle) {
    show_active(app);
}

/// What a toggle should do given the active window's visibility.
#[cfg(any(not(windows), test))]
#[derive(Debug, PartialEq, Eq)]
pub enum ToggleAct {
    Hide,
    Show,
}

/// Pure toggle decision: a visible active window is hidden; anything else (a hidden
/// window, or no active window at all → `None`) is shown.
#[cfg(any(not(windows), test))]
pub fn toggle_decision(active_visible: Option<bool>) -> ToggleAct {
    match active_visible {
        Some(true) => ToggleAct::Hide,
        _ => ToggleAct::Show,
    }
}

/// Flip the privacy blur in every account webview (not settings/lock).
pub fn toggle_privacy_blur(app: &AppHandle) {
    for (label, view) in app.webviews() {
        if crate::accounts::id_from_label(&label).is_some() {
            let _ = view.eval("window.__whatrustPrivacy&&window.__whatrustPrivacy.toggle()");
        }
    }
}

/// Toggle the active account window: hide it if visible, otherwise show + focus it.
/// The "show" path goes through `show_active`, which defers to the lock screen when
/// the app is locked — so a toggle (e.g. an OS-bound `whatrust --toggle` on Wayland,
/// where in-process global hotkeys can't fire) can NEVER reveal an account window
/// while locked. The "hide" path only triggers when an account window is visible,
/// which cannot happen while locked.
pub fn toggle_active(app: &AppHandle) {
    #[cfg(windows)]
    {
        crate::sessions::toggle(app);
    }
    #[cfg(not(windows))]
    {
        if crate::sessions::enabled() {
            crate::sessions::toggle(app);
        } else {
            toggle_active_legacy(app);
        }
    }
}

#[cfg(not(windows))]
fn toggle_active_legacy(app: &AppHandle) {
    // Menu-bar mode: the shortcut toggles the panel.
    #[cfg(target_os = "macos")]
    if crate::menubar::enabled(app) {
        crate::menubar::toggle(app);
        return;
    }
    let label = app
        .try_state::<ActiveAccount>()
        .map(|a| crate::lock::guard(&a).clone());
    let visible = label
        .as_ref()
        .and_then(|l| app.get_webview_window(l))
        .map(|w| w.is_visible().unwrap_or(false));
    match toggle_decision(visible) {
        ToggleAct::Hide => {
            if let Some(l) = label {
                if let Some(w) = app.get_webview_window(&l) {
                    let _ = w.hide();
                }
            }
        }
        ToggleAct::Show => show_active(app),
    }
}

/// Opens (or focuses) the local settings window.
pub fn open_settings_window(app: &AppHandle) {
    // Tray/menu callbacks can also deadlock WebView2 when they construct a
    // window synchronously. Serialize creation on a blocking worker instead.
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        static CREATE: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = CREATE.lock().unwrap_or_else(|e| e.into_inner());
        open_settings_window_inner(&app);
    });
}

fn open_settings_window_inner(app: &AppHandle) {
    #[cfg(windows)]
    {
        if let Err(e) = crate::sessions::open_panel(app, None) {
            crate::dlog::log(&format!("panel: {e}"));
        }
    }
    #[cfg(not(windows))]
    {
        if crate::sessions::enabled() {
            if let Err(e) = crate::sessions::open_panel(app, None) {
                crate::dlog::log(&format!("panel: {e}"));
            }
        } else {
            open_settings_legacy(app);
        }
    }
}

#[cfg(not(windows))]
fn open_settings_legacy(app: &AppHandle) {
    if !crate::lock::is_unlocked(app) {
        crate::lock::show_lock_window(app);
        return;
    }
    if let Some(w) = app.get_webview_window("settings") {
        ensure_webview_on_screen(app, &w);
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    match WebviewWindowBuilder::new(app, "settings", WebviewUrl::App("index.html".into()))
        .initialization_script(crate::i18n::init_script())
        .title(tr("whatRust — Configurações"))
        .inner_size(860.0, 720.0)
        .min_inner_size(440.0, 520.0)
        .decorations(crate::decorations::show(app))
        .resizable(true)
        .visible(false)
        .build()
        .inspect(|w| {
            crate::appicon::set_taskbar_icon(&w.as_ref().window(), &crate::appicon::current(app))
        }) {
        Ok(w) if crate::lock::is_unlocked(app) => {
            ensure_webview_on_screen(app, &w);
            recheck_on_screen_later(app.clone(), "settings".to_string());
            let _ = w.show();
            let _ = w.set_focus();
        }
        Ok(_) => crate::lock::show_lock_window(app),
        Err(e) => crate::dlog::log(&format!("settings window creation failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        base64_encode, clamp_offscreen, drop_ack_failed, drop_msg_begin,
        drop_msg_chunk_prefix_parts, drop_msg_commit, drop_msg_end, ensure_download_destination,
        is_whatsapp_origin, mime_for, plan_drop, run_drop_queue, safari_ua, stream_chunks,
        summarize_skips, suspends_hidden_sync, toggle_decision, DropSkips, IRect, StreamAbort,
        ToggleAct, CHUNKS_PER_EVAL, DROP_CHUNK_BYTES, DROP_MSG_CHUNK_SUFFIX_PARTS, MAX_DROP_FILES,
        WEBVIEW2_SYNC_ARGS,
    };
    use crate::i18n::{tr, trf};

    #[test]
    fn hidden_page_timer_features_are_the_ones_that_stop_sync() {
        assert!(suspends_hidden_sync("HiddenPageDOMTimerThrottling"));
        assert!(suspends_hidden_sync("HiddenPageDOMTimerThrottlingEnabled"));
        assert!(suspends_hidden_sync(
            "HiddenPageDOMTimerThrottlingAutoIncreases"
        ));
        assert!(suspends_hidden_sync(
            "PageVisibilityBasedProcessSuppression"
        ));
        assert!(!suspends_hidden_sync("HiddenPageCSSAnimationSuspension"));
        assert!(!suspends_hidden_sync(""));
    }

    #[test]
    fn offscreen_window_moves_onto_the_primary_monitor() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 2560,
            h: 1600,
        };
        // The stale multi-monitor position from the bug report: fully right of
        // the only display (physical pixels). Reserve is macOS @2x: menu plus
        // title bar kept clear.
        let win = IRect {
            x: 4328,
            y: -48,
            w: 1216,
            h: 1968,
        };
        assert_eq!(
            clamp_offscreen(win, &[primary], 128),
            Some((2560 - 8 - 1216, 128))
        );
    }

    #[test]
    fn visible_window_is_left_alone() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 2560,
            h: 1600,
        };
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 100,
                    y: 100,
                    w: 1080,
                    h: 630
                },
                &[primary],
                8
            ),
            None
        );
        // Mostly visible (straddling the right edge) stays put.
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 2000,
                    y: 100,
                    w: 1080,
                    h: 630
                },
                &[primary],
                8
            ),
            None
        );
    }

    #[test]
    fn sliver_of_window_counts_as_lost() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 2560,
            h: 1600,
        };
        // Only a 100px strip still overlaps: under the 15% threshold.
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 2460,
                    y: 100,
                    w: 1080,
                    h: 630
                },
                &[primary],
                8
            ),
            Some((2560 - 8 - 1080, 100))
        );
    }

    #[test]
    fn window_on_secondary_monitor_stays_there() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 2560,
            h: 1600,
        };
        let secondary = IRect {
            x: 2560,
            y: 0,
            w: 1920,
            h: 1080,
        };
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 2700,
                    y: 100,
                    w: 1080,
                    h: 630
                },
                &[primary, secondary],
                8
            ),
            None
        );
    }

    #[test]
    fn lost_window_prefers_the_closest_monitor() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 2560,
            h: 1600,
        };
        let secondary = IRect {
            x: 2560,
            y: 0,
            w: 1920,
            h: 1080,
        };
        // Just past the secondary's right edge: nearer to it than to primary.
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 4460,
                    y: 100,
                    w: 400,
                    h: 300
                },
                &[primary, secondary],
                8
            ),
            Some((2560 + 1920 - 8 - 400, 100))
        );
        // Nowhere near any monitor: clamps onto the primary.
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 9000,
                    y: 9000,
                    w: 400,
                    h: 300
                },
                &[primary, secondary],
                8
            ),
            Some((2560 - 8 - 400, 1600 - 8 - 300))
        );
    }

    #[test]
    fn oversized_window_pins_to_the_cleared_corner() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 1280,
            h: 800,
        };
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 5000,
                    y: 5000,
                    w: 2144,
                    h: 1360
                },
                &[primary],
                8
            ),
            Some((8, 8))
        );
        // With a menu reserve the top pins below it instead of under the menu.
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 5000,
                    y: 5000,
                    w: 2144,
                    h: 1360
                },
                &[primary],
                104
            ),
            Some((8, 104))
        );
    }

    #[test]
    fn grabbable_title_bar_is_left_alone() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 2560,
            h: 1600,
        };
        // Only the title bar peeks above the bottom edge: 4% of the area but
        // grabbable, so it stays.
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 2000,
                    y: 1550,
                    w: 1080,
                    h: 630
                },
                &[primary],
                8
            ),
            None
        );
        // Title bar fully below the screen: lost, moves up.
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 2000,
                    y: 1620,
                    w: 1080,
                    h: 630
                },
                &[primary],
                8
            ),
            Some((1472, 962))
        );
    }

    #[test]
    fn degenerate_input_never_moves() {
        let primary = IRect {
            x: 0,
            y: 0,
            w: 2560,
            h: 1600,
        };
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 5000,
                    y: 5000,
                    w: 0,
                    h: 600
                },
                &[primary],
                8
            ),
            None
        );
        assert_eq!(
            clamp_offscreen(
                IRect {
                    x: 5000,
                    y: 5000,
                    w: 600,
                    h: 600
                },
                &[],
                8
            ),
            None
        );
    }

    #[test]
    fn webview2_sync_args_keep_wry_defaults_and_one_feature_list() {
        assert_eq!(WEBVIEW2_SYNC_ARGS.matches("--disable-features=").count(), 1);
        assert!(WEBVIEW2_SYNC_ARGS.contains("msWebOOUI"));
        assert!(WEBVIEW2_SYNC_ARGS.contains("msPdfOOUI"));
        assert!(WEBVIEW2_SYNC_ARGS.contains("msSmartScreenProtection"));
        assert!(WEBVIEW2_SYNC_ARGS.contains("IntensiveWakeUpThrottling"));
        assert!(WEBVIEW2_SYNC_ARGS.contains("--disable-background-timer-throttling"));
        assert!(WEBVIEW2_SYNC_ARGS.contains("--disable-backgrounding-occluded-windows"));
        assert!(WEBVIEW2_SYNC_ARGS.contains("--disable-renderer-backgrounding"));
        assert!(WEBVIEW2_SYNC_ARGS.contains("--autoplay-policy=no-user-gesture-required"));
    }

    #[test]
    fn per_window_drop_worker_preserves_os_event_order() {
        let (tx, rx) = std::sync::mpsc::channel();
        tx.send((41, vec![std::path::PathBuf::from("first-large.mp4")]))
            .unwrap();
        tx.send((42, vec![std::path::PathBuf::from("second-small.mp4")]))
            .unwrap();
        drop(tx);

        let mut seen = Vec::new();
        run_drop_queue(rx, |drop_id, paths| {
            seen.push((drop_id, paths[0].clone()));
        });

        assert_eq!(
            seen,
            vec![
                (41, std::path::PathBuf::from("first-large.mp4")),
                (42, std::path::PathBuf::from("second-small.mp4")),
            ]
        );
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn chrome_ua_and_bridge_client_hints_agree_on_the_version() {
        // The UA header (Rust) and the client-hints shim (bridge.js) must present the
        // same Chrome major version, or WhatsApp sees an inconsistent browser.
        let major = super::CHROME_UA
            .split("Chrome/")
            .nth(1)
            .and_then(|s| s.split('.').next())
            .expect("CHROME_UA carries a Chrome/<major> token");
        let bridge = include_str!("../resources/bridge.js");
        assert!(
            bridge.contains(&format!("version: \"{major}\"")),
            "bridge.js client hints must advertise Chrome {major}"
        );
        assert!(
            bridge.contains(&format!("uaFullVersion: \"{major}.0.0.0\"")),
            "bridge.js uaFullVersion must advertise Chrome {major}"
        );
    }

    #[test]
    fn macos_presents_the_safari_that_ships_with_it() {
        assert!(safari_ua(15).contains("Version/18.0 Safari/605.1.15"));
        assert!(safari_ua(14).contains("Version/17.0 "));
        assert!(safari_ua(26).contains("Version/26.0 "));
        assert!(safari_ua(27).contains("Version/27.0 "));
        // A Safari UA carries no Chrome token, so bridge.js leaves the Chrome-only
        // shims (client hints, window.chrome) out and the fingerprint stays Safari.
        assert!(!safari_ua(26).contains("Chrome/"));
        assert!(safari_ua(26).starts_with("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"));
    }

    #[test]
    fn absolute_download_destination_is_kept() {
        // A Unix "/..." path is NOT absolute on Windows (no drive letter), so give
        // each platform a path that is genuinely absolute there.
        #[cfg(windows)]
        let abs = "C:\\Users\\user\\Downloads\\video.mp4";
        #[cfg(not(windows))]
        let abs = "/home/user/Downloads/video.mp4";
        let mut d = std::path::PathBuf::from(abs);
        ensure_download_destination(&mut d, Some(std::path::PathBuf::from("/elsewhere")));
        assert_eq!(d, std::path::PathBuf::from(abs));
    }

    #[test]
    fn empty_download_destination_falls_back_to_download_dir() {
        let mut d = std::path::PathBuf::new();
        ensure_download_destination(&mut d, Some(std::path::PathBuf::from("/dl")));
        assert_eq!(d, std::path::PathBuf::from("/dl/download"));
    }

    #[test]
    fn relative_download_destination_moves_into_download_dir() {
        let mut d = std::path::PathBuf::from("clip.mp4");
        ensure_download_destination(&mut d, Some(std::path::PathBuf::from("/dl")));
        assert_eq!(d, std::path::PathBuf::from("/dl/clip.mp4"));
    }

    #[test]
    fn missing_download_dir_falls_back_to_temp() {
        let mut d = std::path::PathBuf::from("clip.mp4");
        ensure_download_destination(&mut d, None);
        assert_eq!(d, std::env::temp_dir().join("clip.mp4"));
    }

    #[test]
    fn base64_matches_rfc4648_vectors() {
        // The canonical RFC 4648 test vectors, including every padding case.
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foob"), "Zm9vYg==");
        assert_eq!(base64_encode(b"fooba"), "Zm9vYmE=");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn base64_handles_high_bytes() {
        assert_eq!(base64_encode(&[0xff, 0xff, 0xff]), "////");
        assert_eq!(base64_encode(&[0x00]), "AA==");
    }

    // Write `bytes` to a unique temp file and return its path. Caller removes it.
    fn write_temp(tag: &str, bytes: &[u8]) -> std::path::PathBuf {
        use std::io::Write;
        let p = std::env::temp_dir().join(format!(
            "whatrust_test_{}_{}_{tag}",
            std::process::id(),
            bytes.len()
        ));
        std::fs::File::create(&p).unwrap().write_all(bytes).unwrap();
        p
    }

    #[test]
    fn stream_chunks_matches_oneshot_encoding() {
        // Sizes covering: below one stanza (every length-mod-3 case), exactly one
        // stanza, just past a stanza boundary, and spanning several batches — stanza
        // concatenation (batches flattened) must equal the one-shot base64 of the whole
        // input (non-final stanzas are unpadded because DROP_CHUNK_BYTES is a multiple of 3).
        for len in [
            0usize,
            1,
            2,
            3,
            48 * 1024 + 1,
            DROP_CHUNK_BYTES - 1,
            DROP_CHUNK_BYTES,
            DROP_CHUNK_BYTES + 1,
            DROP_CHUNK_BYTES + 2,
            2 * DROP_CHUNK_BYTES + 1,
            4 * DROP_CHUNK_BYTES - 1,
            4 * DROP_CHUNK_BYTES,
            4 * DROP_CHUNK_BYTES + 1,
            5 * DROP_CHUNK_BYTES + 2,
        ] {
            let data: Vec<u8> = (0..len)
                .map(|i| (i.wrapping_mul(31).wrapping_add(7)) as u8)
                .collect();
            let mut got = String::new();
            stream_chunks(&mut &data[..], len as u64, |stanzas| {
                for s in &stanzas {
                    got.push_str(s);
                }
                Ok(())
            })
            .unwrap_or_else(|_| panic!("stream failed at len={len}"));
            assert_eq!(got, base64_encode(&data), "mismatch at len={len}");
        }
    }

    #[test]
    fn stream_chunks_rejects_shrunk_and_grown_files() {
        // The reader enforces the planned size: fewer bytes than promised (file
        // truncated mid-read) or extra bytes past it (file grew) must abort with
        // Changed — the old code silently read to EOF, bypassing the size cap.
        let data = [7u8; 100];
        let shrunk = stream_chunks(&mut &data[..], 200, |_| Ok(()));
        assert!(matches!(shrunk, Err(StreamAbort::Changed)), "shrunk file");
        let grown = stream_chunks(&mut &data[..], 50, |_| Ok(()));
        assert!(matches!(grown, Err(StreamAbort::Changed)), "grown file");
    }

    #[test]
    fn plan_drop_applies_per_file_and_total_caps_with_feedback() {
        let small = write_temp("ok.mp4", &[1u8; 32]);
        let dir = std::env::temp_dir();
        let missing = std::path::PathBuf::from("/nonexistent/whatrust/gone.bin");
        let (planned, skips) = plan_drop(&[small.clone(), dir, missing]);
        let _ = std::fs::remove_file(&small);
        assert_eq!(planned.len(), 1);
        assert_eq!(planned[0].mime, "video/mp4");
        assert_eq!(planned[0].len, 32);
        assert_eq!(skips.not_file, 1);
        assert_eq!(skips.unreadable, 1);
        assert_eq!(skips.total(), 2);
        // The toast summary names both reasons, never file names.
        let s = summarize_skips(&skips);
        assert!(
            s.contains(&trf("pastas ou arquivos especiais: {0}", &[&1])),
            "{s}"
        );
        assert!(
            s.contains(&trf(
                "{0} {1} sem permissão de leitura",
                &[&1, &tr("arquivo")]
            )),
            "{s}"
        );
        assert!(!s.contains("ok.mp4"), "{s}");
    }

    #[test]
    fn plan_drop_counts_only_valid_files_toward_the_cap() {
        // 30 invalid paths followed by one valid file: the valid file must still be
        // planned (the old `take(30)` burned slots on the invalid entries).
        let valid = write_temp("late.png", &[9u8; 8]);
        let mut paths: Vec<std::path::PathBuf> = (0..MAX_DROP_FILES)
            .map(|i| std::path::PathBuf::from(format!("/nonexistent/whatrust/{i}.bin")))
            .collect();
        paths.push(valid.clone());
        let (planned, skips) = plan_drop(&paths);
        let _ = std::fs::remove_file(&valid);
        assert_eq!(planned.len(), 1, "valid 31st file must survive");
        assert_eq!(skips.unreadable, MAX_DROP_FILES);
        assert_eq!(skips.over_count, 0);
    }

    #[test]
    fn plan_drop_enforces_the_aggregate_budget() {
        use std::io::Write;
        // Three sparse 200 MB files cross the 500 MB batch budget: the first two
        // fit (400 MB total), while the third is skipped. Use a real-data directory
        // where possible — some tmpfs setups report set_len'd sparse metadata oddly.
        let dir = std::env::var("CARGO_TARGET_TMPDIR")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        std::fs::create_dir_all(&dir).unwrap();
        let mut paths = Vec::new();
        for i in 0..3 {
            let p = dir.join(format!(
                "whatrust_test_{}_budget_{i}.bin",
                std::process::id()
            ));
            let f = std::fs::File::create(&p).unwrap();
            f.set_len(200 * 1024 * 1024).unwrap();
            drop(f);
            std::fs::OpenOptions::new()
                .append(true)
                .open(&p)
                .unwrap()
                .flush()
                .unwrap();
            paths.push(p);
        }
        let (planned, skips) = plan_drop(&paths);
        for p in &paths {
            let _ = std::fs::remove_file(p);
        }
        assert_eq!(planned.len(), 2, "two 200 MB files fit the 500 MB budget");
        assert_eq!(
            skips.over_budget, 1,
            "the third file exceeds the batch budget"
        );
    }

    #[test]
    fn drop_messages_are_well_formed_and_guarded() {
        let begin = drop_msg_begin(7, 0, "a \"quoted\" name.mp4", "video/mp4", 42);
        assert!(begin.starts_with("window.__whatrustDropFeed&&"));
        assert!(
            begin.contains("\\\"quoted\\\""),
            "name must be JSON-escaped"
        );
        assert!(begin.contains("size:42"));
        let prefix = drop_msg_chunk_prefix_parts(7, 0);
        assert!(prefix.ends_with("parts:["));
        assert!(DROP_MSG_CHUNK_SUFFIX_PARTS.starts_with(']'));
        assert!(drop_msg_end(7, 0).contains("\"end\""));
        // Commit uses a ternary so a missing handler acks "NOHANDLER" instead of
        // silently evaluating to undefined.
        let commit = drop_msg_commit(7, 3);
        assert!(commit.contains("?window.__whatrustDropFeed("));
        assert!(commit.ends_with(":\"NOHANDLER\""));
    }

    #[test]
    fn commit_ack_failures_include_page_decode_errors() {
        for ack in ["\"NOHANDLER\"", "\"EMPTY\"", "\"ERR\""] {
            assert!(drop_ack_failed(ack), "{ack}");
        }
        assert!(!drop_ack_failed("\"QUEUED:2\""));
    }

    #[test]
    fn eval_batches_keep_a_cross_platform_ipc_safety_margin() {
        assert_eq!(
            DROP_CHUNK_BYTES % 3,
            0,
            "non-final base64 stanzas must not pad"
        );
        let stanza_b64_chars = DROP_CHUNK_BYTES.div_ceil(3) * 4;
        let batch_utf16_bytes = stanza_b64_chars * CHUNKS_PER_EVAL * 2;
        assert!(
            batch_utf16_bytes < 64 * 1024 * 1024,
            "eval payload should stay under half WebView2's 128 MiB IPC ceiling"
        );
    }

    #[test]
    fn skip_summary_reads_naturally_for_single_reasons() {
        let s = summarize_skips(&DropSkips {
            too_large: 1,
            ..Default::default()
        });
        let detail = trf("{0} {1} acima do limite de 500 MB", &[&1, &tr("arquivo")]);
        assert_eq!(s, trf("Não anexados: {0}.", &[&detail]));
    }

    #[test]
    fn mime_is_extension_and_case_insensitive() {
        assert_eq!(mime_for("Photo.JPG"), "image/jpeg");
        assert_eq!(mime_for("clip.mp4"), "video/mp4");
        assert_eq!(mime_for("doc.pdf"), "application/pdf");
        assert_eq!(mime_for("noext"), "application/octet-stream");
        assert_eq!(mime_for("archive.unknownext"), "application/octet-stream");
    }

    #[test]
    fn modern_image_types_resolve_to_image_so_they_route_as_photos() {
        // The routing fix: bridge.js sends anything `image/*` to the Photos composer. These
        // used to fall through to octet-stream and were mis-attached as documents.
        for n in ["pic.avif", "IMG_1.HEIF", "shot.heic"] {
            assert!(
                mime_for(n).starts_with("image/"),
                "{n} should resolve to an image/* type, got {}",
                mime_for(n)
            );
        }
        // Niche raster formats are deliberately NOT routed as photos (WhatsApp's photo
        // composer may reject them) — they stay documents, which always sends.
        for n in ["scan.tiff", "icon.ico", "frames.apng"] {
            assert_eq!(
                mime_for(n),
                "application/octet-stream",
                "{n} should stay a document"
            );
        }
    }

    #[test]
    fn new_av_and_doc_types_have_specific_labels() {
        assert_eq!(mime_for("song.flac"), "audio/flac");
        assert_eq!(mime_for("clip.aac"), "audio/aac");
        assert_eq!(mime_for("movie.mpeg"), "video/mpeg");
        assert_eq!(mime_for("notes.md"), "text/markdown");
        assert_eq!(mime_for("data.json"), "application/json");
        assert_eq!(mime_for("Archive.7Z"), "application/x-7z-compressed");
        assert_eq!(mime_for("book.epub"), "application/epub+zip");
        // Unknown extensions still fall back so the file always sends.
        assert_eq!(mime_for("mystery.qwerty"), "application/octet-stream");
    }

    #[test]
    fn standard_extension_aliases_route_like_their_canonical_forms() {
        // Aliases straight out of the freedesktop MIME database; these used to fall
        // through to octet-stream and mis-route photos/videos as documents.
        assert_eq!(mime_for("shot.jpe"), "image/jpeg");
        assert_eq!(mime_for("clip.3gpp"), "video/3gpp");
        assert_eq!(mime_for("movie.qt"), "video/quicktime");
        assert_eq!(mime_for("pic.hif"), "image/heif");
        assert_eq!(mime_for("clip.3gp2"), "video/3gpp2");
    }

    #[test]
    fn only_whatsapp_web_call_popouts_get_a_native_window() {
        use super::{new_window_route, NewWindowRoute};
        let route = |url: &str| new_window_route(&url.parse().unwrap());
        for url in [
            "https://web.whatsapp.com/call/popout",
            "https://web.whatsapp.com/call/popout/?mode=video#call",
        ] {
            assert_eq!(route(url), NewWindowRoute::CallPopout);
        }
        for url in [
            "https://web.whatsapp.com/",
            "https://web.whatsapp.com/call/popouts",
            "https://web.whatsapp.com.evil.example/call/popout",
            "https://web.whatsapp.com:8443/call/popout",
            "http://web.whatsapp.com/call/popout",
        ] {
            assert_ne!(route(url), NewWindowRoute::CallPopout);
        }
    }

    #[test]
    fn new_windows_route_whatsapp_links_in_app_and_web_links_out() {
        use super::{new_window_route, NewWindowRoute};
        let route = |u: &str| new_window_route(&u.parse().unwrap());
        assert_eq!(
            route("https://github.com/karem505/whatRust"),
            NewWindowRoute::External("https://github.com/karem505/whatRust".parse().unwrap())
        );
        assert!(matches!(route("mailto:a@b.c"), NewWindowRoute::External(_)));
        assert_eq!(
            route("https://wa.me/15551234567"),
            NewWindowRoute::InApp(
                "https://web.whatsapp.com/send?phone=15551234567"
                    .parse()
                    .unwrap()
            )
        );
        assert_eq!(route("about:blank"), NewWindowRoute::Ignore);
        assert_eq!(route("file:///etc/passwd"), NewWindowRoute::Ignore);
        assert_eq!(route("javascript:alert(1)"), NewWindowRoute::Ignore);
    }

    #[test]
    fn only_the_video_popout_marker_routes_to_a_video_window() {
        use super::{new_window_route, NewWindowRoute, VIDEO_POPOUT_URL_PREFIX};
        let route = |url: &str| new_window_route(&url.parse().unwrap());
        let id = "00112233445566778899aabbccddeeff";
        assert_eq!(
            route(&format!("{VIDEO_POPOUT_URL_PREFIX}{id}")),
            NewWindowRoute::VideoPopout(id.into())
        );
        for other in [
            "about:blank",
            "about:blank#whatrust-video-popout",
            "about:blank#whatrust-video-popout-other",
            "https://web.whatsapp.com/#whatrust-video-popout",
        ] {
            assert!(!matches!(route(other), NewWindowRoute::VideoPopout(_)));
        }
    }

    #[test]
    fn video_popouts_have_distinct_labels_scoped_to_their_account() {
        use super::{video_popout_belongs_to, video_popout_label};
        let old = video_popout_label("wa-account-extra", "00112233445566778899aabbccddeeff");
        let new = video_popout_label("wa-account-extra", "ff112233445566778899aabbccddeeff");
        assert_ne!(old, new);
        assert!(video_popout_belongs_to(&old, "wa-account-extra"));
        assert!(!video_popout_belongs_to(&old, "wa-account"));
    }

    #[test]
    fn the_news_window_has_its_own_marker_and_belongs_to_its_account() {
        use super::{
            is_video_popout_window, new_window_route, news_popout_belongs_to, news_popout_label,
            NewWindowRoute, NEWS_POPOUT_URL_PREFIX,
        };
        let route = |url: &str| new_window_route(&url.parse().unwrap());
        let id = "00112233445566778899aabbccddeeff";
        assert_eq!(
            route(&format!("{NEWS_POPOUT_URL_PREFIX}{id}")),
            NewWindowRoute::NewsPopout(id.into())
        );
        for other in [
            "about:blank#whatrust-news-popout-",
            "about:blank#whatrust-news-popout-other",
            "https://web.whatsapp.com/#whatrust-news-popout-00112233445566778899aabbccddeeff",
        ] {
            assert!(!matches!(route(other), NewWindowRoute::NewsPopout(_)));
        }
        let label = news_popout_label("wa-account-extra", id);
        assert!(news_popout_belongs_to(&label, "wa-account-extra"));
        assert!(!news_popout_belongs_to(&label, "wa-account"));
        assert!(!is_video_popout_window(&label));
    }

    #[test]
    fn call_popouts_are_scoped_to_their_originating_account() {
        use super::call_popout_belongs_to;
        assert!(call_popout_belongs_to(
            "call-popout-wa-account-extra-12",
            "wa-account-extra"
        ));
        assert!(!call_popout_belongs_to(
            "call-popout-wa-account-extra-12",
            "wa-account"
        ));
        assert!(!call_popout_belongs_to(
            "call-popout-wa-account-extra-no",
            "wa-account-extra"
        ));
        assert!(!call_popout_belongs_to(
            "video-popout-wa-account-extra-12",
            "wa-account-extra"
        ));
    }

    #[test]
    fn visible_active_window_is_hidden() {
        assert_eq!(toggle_decision(Some(true)), ToggleAct::Hide);
    }

    #[test]
    fn hidden_active_window_is_shown() {
        assert_eq!(toggle_decision(Some(false)), ToggleAct::Show);
    }

    #[test]
    fn no_active_window_is_shown() {
        assert_eq!(toggle_decision(None), ToggleAct::Show);
    }

    #[test]
    fn permissions_are_granted_to_whatsapp_origin_only() {
        assert!(is_whatsapp_origin("https://web.whatsapp.com/"));
        assert!(is_whatsapp_origin("https://web.whatsapp.com"));
        assert!(!is_whatsapp_origin("https://web.whatsapp.com.evil.test/"));
        assert!(!is_whatsapp_origin("http://web.whatsapp.com/"));
        assert!(!is_whatsapp_origin(
            "https://evil.test/https://web.whatsapp.com/"
        ));
    }
}
