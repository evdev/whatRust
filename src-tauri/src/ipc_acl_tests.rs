//! Which window, from which origin, may call which whatRust command.
//!
//! Tauri refuses a custom command from a remote origin unless a capability with
//! a matching `remote` URL grants it. whatRust had no app permission manifest,
//! so nothing could grant `notify`/`set_unread`/`dlog` to web.whatsapp.com: every
//! call from the injected bridge was rejected, and bridge.js swallows the
//! rejection — no message notifications and no unread badge (issues #3, #32).
//! These tests run the real capability files through Tauri's ACL with the mock
//! runtime, so a capability or build.rs change that breaks either direction
//! (the page losing its bridge, or gaining account/lock commands) fails here.

use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{WebviewUrl, WebviewWindowBuilder};

const PAGE: &str = "https://web.whatsapp.com/";

/// The commands the WhatsApp page's bridge.js needs.
const PAGE_COMMANDS: &[&str] = &[
    "notify",
    "notification_icon",
    "set_notification_privacy",
    "set_unread",
    "dlog",
    "open_download",
    "reveal_download",
    "switcher_accounts",
    "switch_account",
    "reload_account_page",
    "whatsapp_reachable",
    "report_sync_status",
    "gap_recovery_report",
    "close_video_popout",
    "open_video_popout",
    "news_popout",
    "media_interruption_event",
    "zoom_step",
    "voice_prefs",
    "voice_lookup",
    "voice_transcript_text",
    "voice_saved_view",
    "message_lifetimes",
    "matching_translation",
    "message_translations",
    "translate_message",
    "preview_voice_wav",
    "transcribe_voice",
    "transcribe_video",
    "summarize_voice",
    "summarize_message",
    "message_summaries",
    "voice_transcripts",
    "search_transcripts",
    "chat_summary_consent",
    "chat_summary_token_count",
    "summarize_chat",
    "chat_summary_save",
    "chat_summaries",
    "chat_summary_delete",
    "bookmarks",
    "news",
    "news_email",
    "news_listen",
    "news_speak",
    "attention_list",
    "attention_bind_identity",
    "attention_suspend",
    "attention_checks",
    "attention_ingest",
    "attention_action",
    "attention_matches",
    "attention_move",
    "todo_list",
    "todo_bind_identity",
    "todo_add",
    "todo_star_state",
    "todo_update",
    "todo_toggle_done",
    "todo_delete",
    "todo_snooze",
    "todo_dismiss_alarm",
    "todo_clear_done",
    "schedule_snapshot",
    "schedule_save",
    "schedule_cancel",
    "schedule_decide",
    "schedule_stage_begin",
    "schedule_stage_chunk",
    "schedule_stage_discard",
    "load_pdf_preview",
    "schedule_report",
    "schedule_delivery_chunk",
    "schedule_delivery_prepare",
    "schedule_delivery_result",
    "autoreply_state",
    "autoreply_bind_identity",
    "autoreply_suspend",
    "autoreply_set_chat",
    "autoreply_set_access",
    "autoreply_set_reply_mode",
    "autoreply_get_chat_doc",
    "autoreply_save_chat_doc",
    "autoreply_reset_chat_doc",
    "autoreply_open_chat_doc",
    "autoreply_turn",
    "autoreply_send_state",
    "autoreply_record_sent",
    "autoreply_record_outside_hours",
    "autoreply_pause_self",
    "mention_event",
    "mention_pending",
    "mention_sent",
    "mention_chat_action_done",
    "mention_settled",
    "mention_filter",
    "mention_media",
    "mention_heard",
    "mention_voice_next_done",
    "mention_video_feed",
    "paste_clipboard",
];
/// Commands only the local settings window may use.
const SETTINGS_COMMANDS: &[&str] = &[
    "get_settings",
    "set_settings",
    "pick_download_dir",
    "pick_notification_sound",
    "choose_app_icon",
    "reset_app_icon",
    "choose_mention_sound",
    "reset_mention_sound",
    "preview_mention_sound",
    "set_account_photo",
    "remove_account_photo",
    "open_contributor",
    "restart_app",
    "export_backup",
    "import_backup",
    "list_accounts",
    "add_account",
    "remove_account",
    "rename_account",
    "set_account_notifications",
    "open_account",
    "open_media_storage",
    "get_media_cleanup",
    "set_media_cleanup",
    "set_default_account",
    "get_lock_status",
    "set_app_lock_password",
    "change_app_lock_password",
    "disable_app_lock",
    "set_app_lock_options",
    "set_biometric_enabled",
    "lock_app",
    "fluidvoice_status",
    "test_cloud_transcription",
    "setup_transcription",
    "claim_transcription_offer",
    "complete_transcription_offer",
    "open_fluidvoice_windows",
    "geniex_download",
    "geniex_test",
    "set_ai_key",
    "list_ai_models",
    "clear_chat_summary_consent",
    "attention_settings",
    "attention_configure",
    "attention_set_key",
    "autoreply_get_persona",
    "autoreply_save_persona",
    "autoreply_reset_persona",
    "autoreply_open_persona",
    "list_standin_cli_models",
    "standin_cli_status",
    "set_standin_secret",
    "standin_agent_status",
    "get_update_status",
    "check_for_updates",
    "install_update",
    "reinstall_update",
    "restart_to_update",
    "open_release_page",
    "set_activity_recording",
    "clear_activity_log",
];
/// Commands only the lock screen may use.
const LOCK_COMMANDS: &[&str] = &[
    "get_lock_status",
    "unlock_password",
    "unlock_biometric",
    "reset_app_lock",
];

fn allowed(app: &tauri::App<tauri::test::MockRuntime>, label: &str, url: &str, cmd: &str) -> bool {
    use tauri::Manager;
    let window = match app.get_webview_window(label) {
        Some(w) => w,
        None => WebviewWindowBuilder::new(app, label, WebviewUrl::External(url.parse().unwrap()))
            .build()
            .unwrap(),
    };
    let request = InvokeRequest {
        cmd: cmd.into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: url.parse().unwrap(),
        body: InvokeBody::default(),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    match get_ipc_response(&window, request) {
        Ok(_) => true,
        Err(e) => {
            let msg = e.to_string();
            assert!(
                msg.contains("not allowed"),
                "{cmd} failed for another reason: {msg}"
            );
            false
        }
    }
}

fn app() -> tauri::App<tauri::test::MockRuntime> {
    mock_builder()
        // Answers every command: the ACL decides by command name before any
        // handler runs, so a catch-all proves the decision without app state.
        .invoke_handler(|invoke| {
            invoke.resolver.resolve(());
            true
        })
        .build(tauri::generate_context!())
        .expect("mock app")
}

#[test]
fn the_whatsapp_page_reaches_its_bridge_commands_in_every_account() {
    let app = app();
    for label in ["wa-default", "wa-acct-2"] {
        for cmd in PAGE_COMMANDS {
            assert!(
                allowed(&app, label, PAGE, cmd),
                "{label} must be allowed {cmd}"
            );
        }
    }
}

/// The WhatsApp page loads in whatever `wa-<id>` window presents it, including the
/// macOS menu-bar panel. A `main-remote` change that swaps the `wa-*` glob for concrete
/// labels would silently kill notifications for every account not spelled out.
#[test]
fn the_remote_capability_matches_every_wa_label_the_page_may_load_in() {
    // (a) straight from the manifest: `webviews` must stay a `wa-*` glob, not a
    // list of concrete labels, so any account the app opens is covered.
    let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities/main-remote.json");
    let capability: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(manifest).unwrap()).unwrap();
    let webviews = capability["webviews"]
        .as_array()
        .expect("main-remote.json must list `webviews`");
    assert!(
        webviews
            .iter()
            .filter_map(|w| w.as_str())
            .any(|w| w.starts_with("wa-") && w.ends_with('*')),
        "the `webviews` field must keep a `wa-*` glob: {webviews:?}"
    );

    // (b) through the ACL, with labels beyond the ones the other tests use.
    let app = app();
    for label in ["wa-default", "wa-acct-42", "wa-2e6f9a1b7c4d"] {
        for cmd in PAGE_COMMANDS {
            assert!(
                allowed(&app, label, PAGE, cmd),
                "{label} must be allowed {cmd}"
            );
        }
    }
}

#[test]
fn the_whatsapp_page_cannot_reach_settings_or_lock_commands() {
    let app = app();
    for cmd in SETTINGS_COMMANDS
        .iter()
        .chain(LOCK_COMMANDS)
        .chain(&["open_settings"])
    {
        assert!(
            !allowed(&app, "wa-default", PAGE, cmd),
            "the page must not reach {cmd}"
        );
    }
    // Nor plugin commands that would bypass whatRust's lock-aware `notify`.
    assert!(!allowed(
        &app,
        "wa-default",
        PAGE,
        "plugin:notification|notify"
    ));
}

#[test]
fn the_notification_plugins_permission_query_is_answered() {
    // The plugin's init script asks this on every page load; refusing it left an
    // unhandled promise rejection in WhatsApp's page (found testing v0.6.5). The
    // mock app doesn't register the plugin, so getting past the ACL shows up as
    // "plugin notification not found" rather than "not allowed".
    let app = app();
    let window = WebviewWindowBuilder::new(
        &app,
        "wa-default",
        WebviewUrl::External(PAGE.parse().unwrap()),
    )
    .build()
    .unwrap();
    let request = InvokeRequest {
        cmd: "plugin:notification|is_permission_granted".into(),
        callback: CallbackFn(0),
        error: CallbackFn(1),
        url: PAGE.parse().unwrap(),
        body: InvokeBody::default(),
        headers: Default::default(),
        invoke_key: INVOKE_KEY.to_string(),
    };
    let err = get_ipc_response(&window, request).unwrap_err().to_string();
    assert!(
        !err.contains("not allowed"),
        "the ACL must let it through: {err}"
    );
}

#[test]
fn bridge_commands_are_refused_from_any_other_site() {
    let app = app();
    assert!(!allowed(
        &app,
        "wa-default",
        "https://evil.example/",
        "notify"
    ));
}

#[test]
fn schedule_commands_are_limited_to_whatsapp_account_views() {
    let app = app();
    for &command in PAGE_COMMANDS
        .iter()
        .filter(|cmd| cmd.starts_with("schedule_"))
    {
        assert!(!allowed(
            &app,
            "wa-default",
            "https://other.example/",
            command
        ));
        assert!(!allowed(&app, "settings", "tauri://localhost/", command));
        assert!(!allowed(&app, "other", PAGE, command));
    }
}

#[test]
fn local_windows_keep_exactly_their_own_commands() {
    let app = app();
    let local = "tauri://localhost/";
    for cmd in SETTINGS_COMMANDS {
        assert!(
            allowed(&app, "settings", local, cmd),
            "settings must be allowed {cmd}"
        );
    }
    for cmd in LOCK_COMMANDS {
        assert!(
            allowed(&app, "lock", local, cmd),
            "lock must be allowed {cmd}"
        );
    }
    for cmd in [
        "unlock_password",
        "reset_app_lock",
        "notify",
        "todo_list",
        "todo_add",
        "todo_delete",
        "autoreply_turn",
        "autoreply_send_state",
        "autoreply_record_sent",
    ] {
        assert!(
            !allowed(&app, "settings", local, cmd),
            "settings must not reach {cmd}"
        );
    }
    for cmd in [
        "get_settings",
        "add_account",
        "disable_app_lock",
        "notify",
        "set_ai_key",
        "list_ai_models",
        "fluidvoice_status",
        "test_cloud_transcription",
        "setup_transcription",
        "claim_transcription_offer",
        "complete_transcription_offer",
        "geniex_download",
        "geniex_test",
        "todo_list",
        "todo_delete",
        "mention_event",
        "mention_reply",
    ] {
        assert!(
            !allowed(&app, "lock", local, cmd),
            "lock must not reach {cmd}"
        );
    }
    for cmd in [
        "mention_reply",
        "mention_card",
        "mention_resize",
        "mention_video_load",
        "mention_video_chunk",
        "mention_video_release",
        "mention_video_popout",
        "mention_listen",
        "mention_voice_begin",
        "mention_voice_stop",
        "mention_voice_advance",
        "mention_transcript",
        "mention_open",
        "mention_mark_read",
        "mention_dismiss",
        "mention_draft",
    ] {
        assert!(
            !allowed(&app, "wa-default", PAGE, cmd),
            "the page must not reach {cmd}"
        );
        assert!(
            allowed(&app, "mention-3", local, cmd),
            "a reply popup must be allowed {cmd}"
        );
    }
    assert!(!allowed(&app, "mention-3", local, "mention_event"));
    assert!(!allowed(
        &app,
        "mention-3",
        local,
        "mention_chat_action_done"
    ));
    assert!(!allowed(&app, "mention-3", local, "mention_media"));
    assert!(!allowed(&app, "mention-3", local, "mention_heard"));
    assert!(!allowed(
        &app,
        "mention-3",
        local,
        "mention_voice_next_done"
    ));
    assert!(allowed(&app, "wa-default", PAGE, "mention_voice_next_done"));
    assert!(!allowed(&app, "mention-3", local, "mention_video_feed"));
    assert!(allowed(&app, "wa-default", PAGE, "mention_video_feed"));
    for cmd in ["notification_video_info", "notification_video_chunk"] {
        assert!(allowed(&app, "video-popout-notification-1", local, cmd));
        assert!(!allowed(&app, "mention-3", local, cmd));
        assert!(!allowed(&app, "wa-default", PAGE, cmd));
    }
    assert!(allowed(
        &app,
        "mention-3",
        local,
        "media_interruption_event"
    ));
    assert!(allowed(
        &app,
        "video-popout-notification-1",
        local,
        "media_interruption_event"
    ));
    assert!(!allowed(
        &app,
        "settings",
        local,
        "media_interruption_event"
    ));
    assert!(!allowed(
        &app,
        "wa-default",
        "https://other.example/",
        "media_interruption_event"
    ));
    assert!(!allowed(
        &app,
        "video-popout-notification-1",
        local,
        "mention_video_popout"
    ));
    assert!(allowed(&app, "wa-default", PAGE, "mention_heard"));
    assert!(!allowed(&app, "settings", local, "mention_reply"));
    assert!(!allowed(&app, "settings", local, "mention_mark_read"));
}
