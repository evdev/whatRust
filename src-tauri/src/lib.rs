#[cfg(windows)]
mod accent;
mod accountphoto;
mod accounts;
mod agents;
mod appicon;
mod applock;
#[cfg(target_os = "macos")]
mod appmenu;
mod attention;
mod attention_provider;
mod aumid;
mod autoreply;
mod badge;
mod biometric;
mod bookmarks;
mod calendar_event;
#[cfg(target_os = "macos")]
mod capture_prompt;
mod chat_summary;
mod clipboard;
mod cloud_asr;
#[cfg(windows)]
mod cohere_asr;
mod commands;
mod decorations;
mod dlog;
mod downloads;
#[cfg(windows)]
#[cfg_attr(not(target_arch = "aarch64"), allow(dead_code))]
mod geniex;
#[cfg(target_os = "linux")]
mod gpu;
mod i18n;
mod integration;
mod jsonfile;
#[cfg(target_os = "macos")]
mod keyfix;
mod keys;
mod links;
mod llm;
mod lock;
mod media_cleanup;
#[cfg_attr(not(test), allow(dead_code))]
mod media_interruption;
mod memory;
mod mention;
mod mention_sound;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod menubar;
#[cfg_attr(windows, allow(dead_code))]
mod mp4audio;
mod native_icon;
mod news;
mod news_mail;
mod news_speech;
mod notif_icon;
mod notify;
mod opener;
#[cfg(any(windows, test))]
mod process_wait;
mod proxy;
mod rag;
mod scheduled_messages;
mod scrollbars;
mod sessions;
mod settings;
#[cfg(all(windows, debug_assertions))]
mod smoke;
mod sound;
mod sync_status;
mod theme;
mod todo;
mod transcript_store;
#[cfg(windows)]
mod transcription_setup;
mod tray;
mod ui_health;
mod unread;
mod update_service;
mod updater;
mod video_placement;
#[cfg_attr(windows, allow(dead_code))]
mod voice;
mod voice_ogg;
#[cfg(target_os = "macos")]
mod webcrypto;
mod window;

// Linux only: the capability files are the same on every OS, and a second
// `generate_context!` clashes with the embedded Info.plist on macOS, while the
// mock-runtime test binary lacks the Common Controls manifest on Windows.
#[cfg(all(test, target_os = "linux"))]
mod ipc_acl_tests;

use tauri::Manager;

#[cfg(desktop)]
fn window_state_flags() -> tauri_plugin_window_state::StateFlags {
    tauri_plugin_window_state::StateFlags::all()
        & !tauri_plugin_window_state::StateFlags::VISIBLE
        & !tauri_plugin_window_state::StateFlags::DECORATIONS
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let _ = integration::STARTED.set(std::time::Instant::now());
    // macOS: force overlay scrollers BEFORE any window/webview is created —
    // AppKit caches NSScroller.preferredScrollerStyle on first use, and
    // WKWebView's page scrollers are native, so web CSS cannot fix them.
    // See scrollbars.rs. No-op on other platforms. The outcome is logged in
    // setup, after dlog::init() (re)creates the log file.
    let scrollers_forced = scrollbars::force_overlay_scrollers();
    #[cfg(not(target_os = "macos"))]
    let _ = scrollers_forced;

    // Linux: expose SharedArrayBuffer in the webview. WhatsApp Web's Chrome
    // codepath (which we present ourselves as — see window::CHROME_UA) runs its
    // wasm media/crypto workers on SharedArrayBuffer, and desktop Chrome exposes
    // SAB unconditionally. Distro WebKitGTK ships it OFF even under full
    // cross-origin isolation (verified: crossOriginIsolated=true, SAB still
    // undefined), so video upload/processing hangs on an endless spinner. JSC
    // reads this option from the environment in every web process it spawns;
    // it must be set before the first webview exists. Verified to give real
    // shared-memory semantics (wasm shared Memory + Atomics across workers).
    // Overridable: an already-set value (e.g. =0) is respected.
    #[cfg(target_os = "linux")]
    if std::env::var_os("JSC_useSharedArrayBuffer").is_none() {
        std::env::set_var("JSC_useSharedArrayBuffer", "1");
    }

    // Linux (issue #51): WebKitGTK's DMA-BUF renderer keeps scrolling smooth
    // but has crashed or rendered blank when NVIDIA's proprietary driver drives
    // the display; turn it off only then (not on hybrid Intel/AMD + NVIDIA
    // laptops). A value the user set is respected. See `gpu`.
    #[cfg(target_os = "linux")]
    gpu::apply_webkit_renderer_env();
    // Linux: hardware-decoded video frames come out black on a canvas in
    // WebKitGTK, which breaks WhatsApp's video thumbnails; decode in software.
    #[cfg(target_os = "linux")]
    gpu::apply_gstreamer_env();

    let smoke_mode =
        cfg!(debug_assertions) && std::env::var("WHATRUST_SMOKE").as_deref() == Ok("1");
    let mut context = tauri::generate_context!();
    if smoke_mode {
        context.config_mut().identifier = "com.karem.whatrust.smoke".into();
    }
    // Linux (issue #87): software rendering on GPUs too old for WebKit's GPU
    // compositor (blank window after login), or when Settings → Rendering asks
    // for it. Needs the identifier to find settings.json; still before any
    // webview exists.
    #[cfg(target_os = "linux")]
    gpu::apply_software_rendering(&context.config().identifier);
    let mut builder = tauri::Builder::default();

    // single-instance MUST be registered first.
    #[cfg(desktop)]
    {
        let single_instance = tauri_plugin_single_instance::Builder::<tauri::Wry>::new().callback(
            |app, args, _cwd| {
                // `whatrust --toggle` (bind it to an OS keyboard shortcut — the reliable
                // global-hotkey path on Wayland, where in-process X11 grabs don't fire)
                // toggles the active window. Otherwise a 2nd launch raises it, except an
                // autostart relaunch carrying --minimized (stay hidden in the tray).
                // Both toggle_active and show_main defer to the lock screen when locked,
                // so neither can bypass the app lock.
                if args.iter().any(|a| a == "--settings") {
                    window::open_settings_window(app);
                } else if args.iter().any(|a| a == "--toggle") {
                    window::toggle_active(app);
                } else if let Some(link) = links::link_from_args(&args) {
                    // A whatsapp:// (or wa.me) link handed to a second launch by
                    // the OS scheme handler (issue #23): open it in the running copy.
                    links::open_from_outside(app, &link);
                } else if !settings::start_hidden(
                    cfg!(windows) && settings::load(app).start_minimized,
                    &args,
                ) {
                    window::show_main(app);
                }
            },
        );

        // Flatpak only permits a sandbox to own D-Bus names under its exported
        // application ID. Native packages keep using the stable Tauri identifier.
        #[cfg(target_os = "linux")]
        let single_instance = {
            let mut single_instance = single_instance;
            if let Some(id) = settings::flatpak_id() {
                single_instance = single_instance.dbus_id(id);
            }
            single_instance
        };

        if !smoke_mode {
            builder = builder.plugin(single_instance.build());
        }
    }

    // The Windows toast service is owned by notify.rs. This plugin injects a
    // replacement window.Notification that bypasses that account/lock-aware
    // service and invokes its own forbidden remote IPC command instead.
    #[cfg(not(windows))]
    {
        builder = builder.plugin(tauri_plugin_notification::init());
    }

    // File/folder pickers for Settings. Only Rust calls them (commands::pick_*);
    // no capability grants the plugin's own commands to any page.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_dialog::init());
    }

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(
                // Restore size/position, but NOT visibility — otherwise the plugin
                // force-shows the window on launch and defeats start-minimized / --minimized.
                // Decorations are never persisted either: windows are always
                // decorated, so a saved value can only be the menu-bar panel's
                // transient borderless state leaking into the next launch.
                tauri_plugin_window_state::Builder::default()
                    .with_state_flags(window_state_flags())
                    // Popup window labels are transient.
                    .with_filter(|label| {
                        !label.starts_with("mention-")
                            && !window::is_call_popout_window(label)
                            && !window::is_video_popout_window(label)
                            && !window::is_news_popout_window(label)
                    })
                    .build(),
            )
            .plugin(
                tauri_plugin_global_shortcut::Builder::new()
                    .with_handler(|app, shortcut, event| {
                        // In-process global hotkey (X11 / Windows / macOS). On Wayland
                        // this won't fire — use `whatrust --toggle` via an OS shortcut.
                        if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                            let s = settings::load(app);
                            let is_blur = settings::is_blur_shortcut(&s, shortcut);
                            if is_blur {
                                window::toggle_privacy_blur(app);
                            } else {
                                window::toggle_active(app);
                            }
                        }
                    })
                    .build(),
            )
            .plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                Some(vec![if cfg!(windows) {
                    "--autostart"
                } else {
                    "--minimized"
                }]),
            ));
    }

    let builder = builder.manage(sessions::Sessions::default());

    // Tauri exposes this hook only on Apple platforms.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let builder = builder.on_web_content_process_terminate(|webview| {
        if webview.label().starts_with("mention-") {
            crate::dlog::log("mention: popup webview terminated");
            return;
        }
        if webview.reload().is_ok() {
            crate::dlog::log(&format!(
                "webview: terminated and reloaded {}",
                webview.label()
            ));
        }
    });

    builder
        .manage(accounts::UnreadMap::default())
        .manage(downloads::Downloads::default())
        .manage(notify::Recent::default())
        .manage(native_icon::Broker::default())
        .manage(integration::Integration::default())
        .manage(accounts::ActiveAccount::new("wa-default".into()))
        .manage(chat_summary::ChatSummaryState::default())
        .manage(scheduled_messages::Scheduler::default())
        .manage(window::ScheduledAccountViews::default())
        .manage(todo::TodoState::default())
        .manage(attention::AttentionState::default())
        .manage(autoreply::AutoreplyState::default())
        .manage(mention::Popups::default())
        .manage(sync_status::SyncHealth::default())
        .invoke_handler(tauri::generate_handler![
            integration::integration_state,
            integration::report_integration,
            integration::report_message_signal,
            integration::open_app_panel,
            integration::close_app_panel,
            integration::detach_account,
            integration::attach_account,
            integration::reorder_accounts,
            integration::notification_diagnostics,
            integration::test_notification,
            integration::set_activity_recording,
            integration::clear_activity_log,
            integration::open_notification_settings,
            commands::notify,
            commands::notification_icon,
            commands::set_notification_privacy,
            commands::set_unread,
            commands::dlog,
            commands::open_download,
            calendar_event::calendar_event,
            commands::reveal_download,
            commands::switcher_accounts,
            commands::switch_account,
            commands::reload_account_page,
            commands::whatsapp_reachable,
            sync_status::report_sync_status,
            sync_status::gap_recovery_report,
            window::close_video_popout,
            window::open_video_popout,
            window::news_popout,
            window::load_pdf_preview,
            media_interruption::media_interruption_event,
            commands::zoom_step,
            clipboard::paste_clipboard,
            commands::get_settings,
            commands::set_settings,
            commands::open_settings,
            commands::pick_download_dir,
            commands::pick_notification_sound,
            commands::choose_app_icon,
            commands::choose_mention_sound,
            commands::reset_mention_sound,
            commands::preview_mention_sound,
            commands::set_account_photo,
            commands::remove_account_photo,
            commands::open_contributor,
            commands::reset_app_icon,
            commands::list_accounts,
            commands::add_account,
            commands::remove_account,
            commands::rename_account,
            commands::set_account_notifications,
            commands::open_account,
            integration::open_media_storage,
            media_cleanup::get_media_cleanup,
            media_cleanup::set_media_cleanup,
            commands::set_default_account,
            commands::get_lock_status,
            commands::set_app_lock_password,
            commands::change_app_lock_password,
            commands::disable_app_lock,
            commands::restart_app,
            commands::export_backup,
            commands::import_backup,
            commands::set_app_lock_options,
            commands::set_biometric_enabled,
            commands::lock_app,
            commands::get_update_status,
            commands::check_for_updates,
            commands::install_update,
            commands::reinstall_update,
            commands::restart_to_update,
            commands::open_release_page,
            commands::unlock_password,
            commands::unlock_biometric,
            commands::reset_app_lock,
            voice::voice_prefs,
            voice::voice_lookup,
            voice::voice_transcript_text,
            voice::voice_saved_view,
            voice::preview_voice_wav,
            voice::transcribe_voice,
            voice::transcribe_video,
            voice::summarize_voice,
            voice::summarize_message,
            voice::translate_message,
            voice::message_translations,
            voice::matching_translation,
            voice::auto_translate_state,
            voice::auto_translate_chats,
            voice::auto_translate_cursor,
            voice::auto_translate_set,
            voice::auto_translate_message,
            voice::message_summaries,
            voice::message_lifetimes,
            voice::voice_transcripts,
            voice::search_transcripts,
            chat_summary::chat_summary_consent,
            chat_summary::chat_summary_token_count,
            chat_summary::summarize_chat,
            chat_summary::chat_summary_save,
            chat_summary::chat_summaries,
            chat_summary::chat_summary_delete,
            bookmarks::bookmarks,
            news::news,
            news_mail::news_email,
            news_speech::news_listen,
            news_speech::news_speak,
            chat_summary::clear_chat_summary_consent,
            voice::fluidvoice_status,
            voice::test_cloud_transcription,
            voice::open_fluidvoice_windows,
            voice::geniex_download,
            voice::setup_transcription,
            voice::claim_transcription_offer,
            voice::complete_transcription_offer,
            voice::geniex_test,
            voice::set_ai_key,
            voice::list_ai_models,
            attention::attention_list,
            attention::attention_bind_identity,
            attention::attention_suspend,
            attention::attention_checks,
            attention::attention_ingest,
            attention::attention_action,
            attention::attention_matches,
            attention::attention_move,
            attention::attention_settings,
            attention::attention_configure,
            attention::attention_set_key,
            todo::todo_list,
            todo::todo_bind_identity,
            todo::todo_add,
            todo::todo_star_state,
            todo::todo_update,
            todo::todo_toggle_done,
            todo::todo_delete,
            todo::todo_snooze,
            todo::todo_dismiss_alarm,
            todo::todo_clear_done,
            scheduled_messages::schedule_snapshot,
            scheduled_messages::schedule_save,
            scheduled_messages::schedule_cancel,
            scheduled_messages::schedule_decide,
            scheduled_messages::schedule_stage_begin,
            scheduled_messages::schedule_stage_chunk,
            scheduled_messages::schedule_stage_discard,
            scheduled_messages::schedule_report,
            scheduled_messages::schedule_delivery_chunk,
            scheduled_messages::schedule_delivery_prepare,
            scheduled_messages::schedule_delivery_result,
            autoreply::autoreply_state,
            autoreply::autoreply_bind_identity,
            autoreply::autoreply_suspend,
            autoreply::autoreply_set_chat,
            autoreply::autoreply_set_access,
            autoreply::autoreply_set_reply_mode,
            autoreply::autoreply_get_chat_doc,
            autoreply::autoreply_save_chat_doc,
            autoreply::autoreply_reset_chat_doc,
            autoreply::autoreply_open_chat_doc,
            autoreply::autoreply_turn,
            autoreply::autoreply_send_state,
            autoreply::autoreply_record_sent,
            autoreply::autoreply_record_outside_hours,
            autoreply::autoreply_pause_self,
            autoreply::autoreply_get_persona,
            autoreply::autoreply_save_persona,
            autoreply::autoreply_reset_persona,
            autoreply::autoreply_open_persona,
            autoreply::list_standin_cli_models,
            autoreply::standin_cli_status,
            autoreply::set_standin_secret,
            autoreply::standin_agent_status,
            mention::mention_event,
            mention::mention_card,
            mention::mention_resize,
            mention::video::mention_video_load,
            mention::video::mention_video_feed,
            mention::video::mention_video_chunk,
            mention::video::mention_video_release,
            mention::video::mention_video_popout,
            mention::video::notification_video_info,
            mention::video::notification_video_chunk,
            mention::mention_select,
            mention::mention_draft,
            mention::mention_listen,
            mention::mention_voice_begin,
            mention::mention_voice_stop,
            mention::voice::mention_voice_advance,
            mention::voice::mention_voice_next_done,
            mention::mention_heard,
            mention::mention_transcript,
            mention::mention_reply,
            mention::mention_pending,
            mention::mention_sent,
            mention::mention_open,
            mention::mention_mark_read,
            mention::mention_chat_action_done,
            mention::mention_dismiss,
            mention::mention_settled,
            mention::mention_filter,
            mention::mention_media,
        ])
        .setup(move |app| {
            // Menu-bar-only on macOS: read settings early so the Dock icon can be
            // dropped before the app starts presenting.
            #[cfg(target_os = "macos")]
            {
                let early = settings::load(app.handle());
                if early.menubar_only || early.hide_dock_icon {
                    app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                }
            }

            let handle = app.handle();

            // Start a fresh diagnostic log for this launch (issue #3): the only
            // way to see notification failures on a Windows GUI build with no
            // console. See dlog.rs.
            dlog::init();
            #[cfg(any(windows, target_os = "macos"))]
            calendar_event::cleanup(handle);
            voice::sweep_note_files();
            #[cfg(target_os = "macos")]
            dlog::log(if scrollers_forced {
                "scrollers: forced overlay (AppleShowScrollBars=WhenScrolling in app domain)"
            } else {
                "scrollers: overlay already selected"
            });

            // Windows: register our AppUserModelID so WinRT toast notifications
            // actually render for the installed app (no-op elsewhere). Must run
            // before any account window can fire a notification. See aumid.rs.
            aumid::register(handle);

            // A reset only runs while no WebViews hold the session stores open.
            // Failure aborts startup before reading accounts or creating a view.
            applock::complete_pending_reset(handle).map_err(std::io::Error::other)?;
            // A failed configuration read must not start a default account or
            // bypass a saved proxy. Keep the settings UI available for recovery.
            let mut s;
            let settings_unavailable = match settings::load_checked(handle) {
                Ok(current) => {
                    s = current;
                    false
                }
                Err(err) => {
                    dlog::log(&format!("startup: settings unavailable ({err})"));
                    s = settings::load(handle);
                    true
                }
            };
            proxy::note_startup(&s);
            if let Ok(dir) = handle.path().app_data_dir() {
                if let Err(err) = transcript_store::recover_interrupted(&dir.join("transcripts")) {
                    dlog::log(&format!("voice: interrupted claim recovery failed ({err})"));
                }
            }
            if smoke_mode {
                s.language = i18n::EN.into();
                s.start_minimized = true;
                if std::env::var("WHATRUST_ASR_SMOKE").as_deref() == Ok("1") {
                    s.voice_transcribe = true;
                    s.video_transcribe = true;
                    s.translate_enabled = false;
                }
                settings::save(handle, &s)?;
            }
            i18n::set(i18n::Lang::from_code(&s.language));
            // Settings in the application menu. The menu bar already exists;
            // this only inserts the item, and it follows the language above.
            #[cfg(target_os = "macos")]
            appmenu::install(handle);
            // Window model for this run (Linux/macOS opt-in; Windows always single).
            sessions::init_mode(&s);
            unread::set_show(s.show_unread_counts);
            let args: Vec<String> = std::env::args().collect();
            let start_hidden = settings::start_hidden(s.start_minimized, &args);

            // A missing account file is a first run; a corrupt one is not.
            let (mut f, accounts_unavailable) = match accounts::load_checked(handle) {
                Ok(accounts) => (accounts, false),
                Err(err) => {
                    dlog::log(&format!("startup: accounts unavailable ({err})"));
                    (accounts::AccountsFile::default(), true)
                }
            };
            let config_recovery = settings_unavailable || accounts_unavailable;
            dlog::log("startup: account configuration loaded");
            if smoke_mode {
                const TEST_ACCOUNT_NAME: &str = "Test Account B";
                if let Some(account) = f.accounts.get_mut(1) {
                    account.name = TEST_ACCOUNT_NAME.into();
                } else {
                    accounts::add(&mut f, TEST_ACCOUNT_NAME);
                }
                accounts::save(handle, &f)?;
                applock::save(handle, &applock::AppLockConfig::default())?;
            }

            // Backfill a persisted store_uuid for any non-default account missing one
            // (older state predating multi-account). The identifier must be on disk
            // before a webview opens on it: a generated-but-unsaved UUID is a store
            // the next launch would never find, stranding that login.
            let mut changed = false;
            for a in f.accounts.iter_mut() {
                if a.id != "default" && a.store_uuid.is_none() {
                    a.store_uuid = Some(accounts::gen_store_uuid());
                    changed = true;
                }
            }
            if changed {
                accounts::save(handle, &f)?;
            }

            // App lock: decide the initial state and whether to start hidden.
            let lock_cfg = applock::load(handle);
            let lock_on_launch = lock_cfg.should_lock_on_launch();
            handle.manage(lock::LockState::new(!lock_on_launch));
            let open_hidden = start_hidden || lock_on_launch;

            // Several accounts: land on the profile picker instead of one chat
            // (Settings → show_profile_picker). Not in the smoke test, which
            // expects the startup account on screen.
            sessions::request_startup_picker(
                !smoke_mode && s.show_profile_picker && f.accounts.len() > 1,
            );
            let startup_label =
                accounts::startup_account(&f).map(|account| accounts::window_label(&account.id));
            if let Some(label) = &startup_label {
                *crate::lock::guard(&handle.state::<accounts::ActiveAccount>()) = label.clone();
            }
            #[cfg(target_os = "macos")]
            {
                // Seed the mode tracker before the settings::apply below, so
                // the launch state does not read as a live toggle.
                menubar::note_mode(s.menubar_only);
                if s.menubar_only {
                    menubar::enter_only(handle);
                }
                // App Nap would suspend a hidden or idle window and drop
                // WhatsApp's socket. Held before any webview exists.
                menubar::set_keep_alive(true);
            }

            // Menu-bar mode starts the one live account hidden. That webview
            // keeps running while its panel is dismissed; other accounts are
            // created when the tray opens them.
            #[cfg(target_os = "macos")]
            let open_hidden = open_hidden || s.menubar_only;

            #[cfg(target_os = "macos")]
            webcrypto::prepare(handle);
            // Keep other accounts unloaded until opened or needed for a scheduled send.
            if !config_recovery {
                if let Some(account) = accounts::startup_account(&f) {
                    window::open_account_window(handle, account, open_hidden)?;
                }
            }
            dlog::log("startup: startup account built");
            scheduled_messages::start(handle.clone());
            media_cleanup::start(handle.clone());
            // Idle sleep (Settings → sleep_idle_hours) for single-window mode.
            if cfg!(windows) || sessions::enabled() {
                let sleeper = handle.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(300));
                    let ui = sleeper.clone();
                    let _ = sleeper.run_on_main_thread(move || sessions::sleep_idle(&ui));
                });
            }
            // tao's content view must not re-interpret keys the webview left
            // unhandled (issue #73); needs a tao window to exist.
            #[cfg(target_os = "macos")]
            keyfix::install();
            #[cfg(windows)]
            ui_health::start(handle);
            tray::setup(handle)?;
            // A restored position can be off-screen (unplugged monitor); the
            // plugin only checks for a rough overlap. Keep polling so a late
            // restore or a hot-unplugged display never strands a window where
            // it cannot be grabbed.
            window::start_offscreen_watchdog(handle);
            update_service::start(handle);
            memory::start(handle);
            // Let setup return before accessing tray/window APIs again. This
            // avoids waiting on the Windows UI loop while it is being created.
            let startup_handle = handle.clone();
            let open_settings =
                !start_hidden && (config_recovery || args.iter().any(|a| a == "--settings"));
            #[cfg(windows)]
            if !start_hidden && !lock_on_launch && !smoke_mode {
                crate::transcription_setup::schedule_offer(handle);
            }
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let ui_handle = startup_handle.clone();
                let _ = startup_handle.run_on_main_thread(move || {
                    tray::rebuild_menu(&ui_handle);
                    if !config_recovery {
                        let _ = settings::apply(&ui_handle, &s);
                    }
                    if lock_on_launch && !start_hidden {
                        lock::show_lock_window(&ui_handle);
                    } else if open_settings {
                        window::open_settings_window(&ui_handle);
                    }
                });
            });

            // Launched by the OS to open a whatsapp:// link (issue #23). The
            // account window is already loading; point it at the chat instead.
            if let Some(link) = links::link_from_args(&args) {
                links::open_from_outside(handle, &link);
            }

            // Idle auto-lock watcher. Always running; no-op unless the lock is active
            // with idle_secs > 0 and the app is currently unlocked.
            #[cfg(desktop)]
            {
                let idle_handle = handle.clone();
                std::thread::spawn(move || loop {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    let c = applock::load(&idle_handle);
                    if !c.is_active() || c.idle_secs == 0 {
                        continue;
                    }
                    if !lock::is_unlocked(&idle_handle) {
                        continue;
                    }
                    let idle_ok = user_idle::UserIdle::get_time()
                        .map(|t| c.should_lock_when_idle(t.as_seconds()))
                        .unwrap_or(false);
                    if idle_ok {
                        let h = idle_handle.clone();
                        let _ = idle_handle.run_on_main_thread(move || lock::lock_now(&h));
                    }
                });
            }

            #[cfg(all(windows, debug_assertions))]
            if smoke_mode {
                smoke::start(handle);
            }
            media_interruption::recover_mutes();
            let todo_app = handle.clone();
            std::thread::spawn(move || todo::scheduler(todo_app));
            tauri::async_runtime::spawn(attention::scheduler(app.handle().clone()));
            Ok(())
        })
        .build(context)
        .expect("error while building whatRust")
        .run(|_app_handle, _event| {
            // macOS Cmd+Q and Dock Quit terminate the app without an
            // ExitRequested, so other apps' media is also restored on Exit.
            if matches!(
                _event,
                tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
            ) {
                media_interruption::shutdown();
                // A video that is still open is not always closed first.
                video_placement::save(_app_handle);
            }
            #[cfg(windows)]
            if let tauri::RunEvent::Exit = &_event {
                cohere_asr::shutdown();
                geniex::shutdown();
            }
            // Give restyled panels their real geometry back before the exit
            // saves window state. The tray Quit path does the same.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::ExitRequested { .. } = &_event {
                menubar::restore_all(_app_handle);
            }
            // Cmd+Q sends only Exit, after the plugin has already saved the
            // panel's geometry. Restore and save again.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Exit = &_event {
                if menubar::restore_all(_app_handle) {
                    use tauri_plugin_window_state::AppHandleExt;
                    let _ = _app_handle.save_window_state(window_state_flags());
                }
            }

            // macOS delivers scheme links (whatsapp://…, issue #23) as an Apple
            // event rather than a command-line argument, at launch or later.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &_event {
                for url in urls {
                    if url.scheme() == "whatsapp" || links::whatsapp_web_url(url.as_str()).is_some()
                    {
                        links::open_from_outside(_app_handle, url.as_str());
                    }
                }
            }

            // macOS: clicking the dock icon after hide-to-tray re-shows the window
            // (otherwise the app is only reachable via the menu-bar tray icon).
            // A dismissed menu-bar panel is hidden like any other window, so
            // `has_visible_windows` alone decides; `show_main` handles the
            // menu-bar case by revealing the panel.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } = &_event
            {
                if !*has_visible_windows {
                    window::show_main(_app_handle);
                }
            }
        });
}
