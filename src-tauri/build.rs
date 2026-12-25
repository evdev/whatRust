fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let output = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap())
            .join("libwhatrust_now_playing.dylib");
        let status = std::process::Command::new("clang")
            .args([
                "-arch",
                "arm64",
                "-dynamiclib",
                "-fobjc-arc",
                "-fblocks",
                "-framework",
                "Foundation",
                "-framework",
                "AppKit",
                "-framework",
                "CoreAudio",
                "vendor/stop-please/perl_helper.m",
                "-o",
            ])
            .arg(&output)
            .status()
            .expect("could not run clang for macOS media helper");
        assert!(status.success(), "could not build macOS media helper");
        let out_dir = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
        let object = out_dir.join("whatrust_media_mute.o");
        let archive = out_dir.join("libwhatrust_media_mute.a");
        let status = std::process::Command::new("clang")
            .args([
                "-arch",
                "arm64",
                "-fobjc-arc",
                "-fblocks",
                "-c",
                "vendor/minsolo/mute.m",
                "-o",
            ])
            .arg(&object)
            .status()
            .expect("could not compile macOS media mute");
        assert!(status.success(), "could not compile macOS media mute");
        let status = std::process::Command::new("ar")
            .arg("crs")
            .arg(&archive)
            .arg(&object)
            .status()
            .expect("could not archive macOS media mute");
        assert!(status.success(), "could not archive macOS media mute");
        println!("cargo:rustc-link-search=native={}", out_dir.display());
        println!("cargo:rustc-link-lib=static=whatrust_media_mute");
        for framework in ["Foundation", "AppKit", "CoreAudio"] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
        println!("cargo:rerun-if-changed=vendor/minsolo/mute.m");
        println!("cargo:rerun-if-changed=vendor/stop-please/perl_helper.m");
        println!("cargo:rerun-if-changed=vendor/stop-please/perl_helper.pl");
    }
    // An app permission manifest: every whatRust command gets `allow-<command>` /
    // `deny-<command>` permissions, and the files in `capabilities/` grant each
    // window exactly the commands it uses. Without it no capability could grant
    // a command to the remote WhatsApp page, and Tauri rejects every custom
    // command from a remote origin — which silently killed notifications and
    // the unread badge (issues #3, #32). See src/ipc_acl_tests.rs.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            // WhatsApp page (bridge.js)
            "integration_state",
            "report_integration",
            "report_message_signal",
            "open_app_panel",
            "close_app_panel",
            "detach_account",
            "attach_account",
            "reorder_accounts",
            "notification_diagnostics",
            "test_notification",
            "set_activity_recording",
            "clear_activity_log",
            "open_notification_settings",
            "notify",
            "notification_icon",
            "set_notification_privacy",
            "set_unread",
            "dlog",
            "open_download",
            "calendar_event",
            "reveal_download",
            "switcher_accounts",
            "switch_account",
            "reload_account_page",
            "whatsapp_reachable",
            "report_sync_status",
            "gap_recovery_report",
            "close_video_popout",
            "open_video_popout",
            "media_interruption_event",
            "zoom_step",
            "voice_prefs",
            "voice_lookup",
            "voice_transcript_text",
            "voice_saved_view",
            "message_lifetimes",
            "preview_voice_wav",
            "transcribe_voice",
            "transcribe_video",
            "summarize_voice",
            "summarize_message",
            "translate_message",
            "message_translations",
            "matching_translation",
            "auto_translate_state",
            "auto_translate_chats",
            "auto_translate_cursor",
            "auto_translate_set",
            "auto_translate_message",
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
            "todo_list",
            "todo_bind_identity",
            "attention_bind_identity",
            "attention_suspend",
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
            "autoreply_get_persona",
            "autoreply_save_persona",
            "autoreply_reset_persona",
            "autoreply_open_persona",
            "list_standin_cli_models",
            "standin_cli_status",
            "set_standin_secret",
            "standin_agent_status",
            "paste_clipboard",
            // settings window
            "get_settings",
            "setup_transcription",
            "claim_transcription_offer",
            "complete_transcription_offer",
            "set_settings",
            "restart_app",
            "export_backup",
            "import_backup",
            "open_settings",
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
            "set_app_lock_password",
            "change_app_lock_password",
            "disable_app_lock",
            "set_app_lock_options",
            "set_biometric_enabled",
            "lock_app",
            "get_update_status",
            "check_for_updates",
            "install_update",
            "reinstall_update",
            "restart_to_update",
            "open_release_page",
            // settings window and lock screen
            "get_lock_status",
            // lock screen
            "unlock_password",
            "unlock_biometric",
            "reset_app_lock",
            "fluidvoice_status",
            "open_fluidvoice_windows",
            "geniex_download",
            "geniex_test",
            "set_ai_key",
            "list_ai_models",
            "clear_chat_summary_consent",
            "mention_event",
            "mention_card",
            "mention_resize",
            "mention_video_load",
            "mention_video_feed",
            "mention_video_chunk",
            "mention_video_release",
            "mention_video_popout",
            "notification_video_info",
            "notification_video_chunk",
            "mention_select",
            "mention_draft",
            "mention_listen",
            "mention_voice_begin",
            "mention_voice_stop",
            "mention_voice_advance",
            "mention_voice_next_done",
            "mention_heard",
            "mention_transcript",
            "mention_reply",
            "mention_pending",
            "mention_sent",
            "mention_open",
            "mention_mark_read",
            "mention_chat_action_done",
            "mention_dismiss",
            "mention_settled",
            "mention_filter",
            "mention_media",
        ]),
    ))
    .expect("failed to run tauri-build");
}
