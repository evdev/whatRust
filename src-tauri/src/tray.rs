#[derive(Debug, PartialEq, Eq)]
pub enum BadgeState {
    Clear,
    Count(u32),
}

/// Decide what the tray should show for a given unread count.
pub fn badge_state(count: u32) -> BadgeState {
    if count == 0 {
        BadgeState::Clear
    } else {
        BadgeState::Count(count)
    }
}

use crate::accounts::{self, UnreadMap};
use crate::i18n::{tr, trf};
use crate::sync_status::SyncStatus;
use std::sync::Mutex;
use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

// macOS menu-bar items are expected to be *template* images: a monochrome
// silhouette that AppKit tints for the current appearance (black on a light menu
// bar, white on a dark one). Our green app mark is the one thing up there that
// doesn't follow the system, so macOS gets its own pair of assets — generated
// from the same app-icon.svg by `scripts/make-tray-template.mjs`. Windows and
// Linux tray areas have no such convention and keep the colour icon.
#[cfg(target_os = "macos")]
const ICON_NORMAL: &[u8] = include_bytes!("../icons/tray-macos-template.png");
#[cfg(target_os = "macos")]
const ICON_UNREAD: &[u8] = include_bytes!("../icons/tray-macos-template-unread.png");
#[cfg(not(target_os = "macos"))]
const ICON_NORMAL: &[u8] = include_bytes!("../icons/tray.png");
#[cfg(not(target_os = "macos"))]
const ICON_UNREAD: &[u8] = include_bytes!("../icons/tray-unread.png");

/// `NSImage.isTemplate` is macOS-only; the flag is ignored elsewhere.
const ICON_IS_TEMPLATE: bool = cfg!(target_os = "macos");

// Tauri's tray handle wraps a reference-counted native status item. Looking it
// up and dropping the handle must also happen on the main thread, not just the
// individual setters: the final drop can remove the AppKit status item.
fn on_tray_thread(app: &AppHandle, f: impl FnOnce(&AppHandle) + Send + 'static) {
    #[cfg(target_os = "macos")]
    {
        let ui = app.clone();
        if let Err(error) = app.run_on_main_thread(move || f(&ui)) {
            crate::dlog::log(&format!("tray: failed to dispatch to main thread: {error}"));
        }
    }
    #[cfg(not(target_os = "macos"))]
    f(app);
}

/// Scale factor for converting a tray-event rect into physical px.
#[cfg(target_os = "macos")]
fn app_scale(app: &AppHandle) -> f64 {
    let label = app
        .try_state::<crate::accounts::ActiveAccount>()
        .and_then(|a| a.lock().ok().map(|g| g.clone()));
    if let Some(w) = label.as_deref().and_then(|l| app.get_webview_window(l)) {
        if let Ok(s) = w.scale_factor() {
            return s;
        }
    }
    app.webview_windows()
        .values()
        .next()
        .and_then(|w| w.scale_factor().ok())
        .unwrap_or(1.0)
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    // Placeholder menu; rebuild_menu fills in the per-account items at startup.
    let menu = MenuBuilder::new(app).build()?;

    TrayIconBuilder::with_id("main-tray")
        .icon(Image::from_bytes(ICON_NORMAL)?)
        .icon_as_template(ICON_IS_TEMPLATE)
        .tooltip("WhatsApp")
        .menu(&menu)
        .show_menu_on_left_click(opens_menu_on_left_click(
            cfg!(target_os = "macos"),
            crate::menubar::enabled(app),
        ))
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            // While locked, every menu action except Quit just (re)shows the lock screen.
            if !crate::lock::is_unlocked(app) && id != "quit" {
                crate::lock::show_lock_window(app);
                return;
            }
            if let Some(acct_id) = id.strip_prefix("acct:") {
                // In menu-bar-only mode show_account opens it as a panel.
                crate::window::show_account(app, &accounts::window_label(acct_id));
                return;
            }
            match id {
                "accounts" | "settings" => crate::window::open_settings_window(app),
                "update" => crate::update_service::open_updates(app),
                "reconnect" => crate::sync_status::reconnect_from_tray(app),
                "reload" => {
                    let label =
                        crate::lock::guard(&app.state::<crate::accounts::ActiveAccount>()).clone();
                    if let Some(view) = app.get_webview(&label) {
                        let _ = view.reload();
                    }
                }
                "lock" => crate::lock::lock_now(app),
                "quit" => {
                    // Restore panel geometry before window state is saved.
                    #[cfg(target_os = "macos")]
                    crate::menubar::restore_all(app);
                    app.exit(0)
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            // Linux does not deliver left-click tray events; the menu is the
            // only path there. On macOS a left click opens that menu (see
            // `tray_click`); focusing a window from the same click dismisses it.
            let left_up = matches!(
                &event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            );
            if !left_up {
                return;
            }
            match tray_click(
                cfg!(target_os = "macos"),
                crate::menubar::enabled(tray.app_handle()),
            ) {
                TrayClick::ShowWindow => crate::window::show_active(tray.app_handle()),
                TrayClick::TogglePanel => {
                    #[cfg(target_os = "macos")]
                    if let TrayIconEvent::Click { rect, .. } = event {
                        // The rect is a logical-or-physical enum; the active
                        // window's scale factor resolves it to physical px.
                        let scale = app_scale(tray.app_handle());
                        let pos = rect.position.to_physical::<f64>(scale);
                        let size = rect.size.to_physical::<f64>(scale);
                        crate::menubar::tray_click(
                            tray.app_handle(),
                            Some((pos.x, pos.y, size.width, size.height)),
                        );
                    }
                }
                // The status item opened its menu on mouse-down.
                TrayClick::Menu => {}
            }
        })
        .build(app)?;
    crate::lock::guard(&SHOWN_MENU).entries = None;
    sync_left_click(app);
    Ok(())
}

/// Rebuild the tray menu from the current accounts list: one `acct:<id>` item per
/// account showing `name (n)`, then `Accounts… / Settings / Reload / [Update to X] / [Lock now] / Quit`.
/// Reconnect is the first item when an account reports a connection problem.
pub fn rebuild_menu(app: &AppHandle) {
    on_tray_thread(app, rebuild_menu_on_tray_thread);
}

fn rebuild_menu_on_tray_thread(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return;
    };

    let lock_active = crate::applock::load(app).is_active();

    let f = accounts::load(app);

    // Snapshot per-account unread, then DROP the UnreadMap guard before building the
    // static items (update_badge / other paths may re-lock the map).
    let counts: std::collections::HashMap<String, u32> = {
        let state = app.state::<UnreadMap>();
        let map = crate::lock::guard(&state);
        map.clone()
    };

    let mut accts = f.accounts.clone();
    accts.sort_by_key(|a| a.order);

    let accounts = accts.into_iter().map(|a| {
        let unread = crate::unread::visible(counts.get(&a.id).copied().unwrap_or(0));
        let label = if unread > 0 {
            format!("{} ({})", a.name, unread)
        } else {
            a.name
        };
        (format!("acct:{}", a.id), label)
    });
    let entries = menu_entries(
        crate::sync_status::status(app) != SyncStatus::Online,
        accounts,
        crate::update_service::available_version().as_deref(),
        lock_active,
    );
    // Every unread change asks for a rebuild, and most of them change nothing
    // here. Replacing the menu also closes it if it is open.
    // The lock is not held while the menu is built: that may wait for the main
    // thread, which can be waiting here.
    let turn = {
        let mut shown = crate::lock::guard(&SHOWN_MENU);
        if shown.entries.as_ref() == Some(&entries) {
            return;
        }
        shown.entries = None;
        shown.turn = shown.turn.wrapping_add(1);
        shown.turn
    };
    let mut builder = MenuBuilder::new(app);
    for entry in &entries {
        builder = match entry {
            Some((id, label)) => {
                let Ok(item) = MenuItemBuilder::with_id(id, label).build(app) else {
                    return;
                };
                builder.item(&item)
            }
            None => builder.separator(),
        };
    }
    let Ok(menu) = builder.build() else {
        return;
    };
    let set = tray.set_menu(Some(menu)).is_ok();
    // If two rebuilds overlapped, either may have been applied last. Record
    // nothing for the older one, so the next request rebuilds.
    let mut shown = crate::lock::guard(&SHOWN_MENU);
    shown.entries = (set && shown.turn == turn).then_some(entries);
}

/// An item's id and label, or `None` for a separator.
type MenuEntry = Option<(String, String)>;

/// What the tray menu shows now. Cleared when the icon is created.
static SHOWN_MENU: Mutex<ShownMenu> = Mutex::new(ShownMenu {
    entries: None,
    turn: 0,
});

struct ShownMenu {
    entries: Option<Vec<MenuEntry>>,
    turn: u64,
}

fn menu_entries(
    needs_reconnect: bool,
    accounts: impl Iterator<Item = (String, String)>,
    update: Option<&str>,
    lock_active: bool,
) -> Vec<MenuEntry> {
    let item = |id: &str, label: String| Some((id.to_string(), label));
    let mut entries = Vec::new();
    if needs_reconnect {
        entries.push(item("reconnect", tr("Reconectar").into_owned()));
        entries.push(None);
    }
    entries.extend(accounts.map(Some));
    entries.push(None);
    entries.push(item("accounts", tr("Contas…").into_owned()));
    entries.push(item("settings", tr("Configurações").into_owned()));
    if !needs_reconnect {
        entries.push(item("reload", tr("Recarregar").into_owned()));
    }
    if let Some(version) = update {
        entries.push(item("update", trf("Atualizar para {0}", &[&version])));
    }
    if lock_active {
        entries.push(item("lock", tr("Bloquear agora").into_owned()));
    }
    entries.push(item("quit", tr("Sair").into_owned()));
    entries
}

/// What a left click on the tray icon should do.
///
/// On macOS the click opens the account menu (Settings lives there too).
/// Focusing a window from that same click makes AppKit close the menu, which
/// is what made the icon look like it only brought the app forward. Menu-bar-only
/// mode is the exception: the click toggles the panel, and the menu stays on
/// the right click. Other platforms keep left-click as "show the window".
#[derive(Debug, PartialEq, Eq)]
enum TrayClick {
    Menu,
    ShowWindow,
    TogglePanel,
}

fn tray_click(macos: bool, menubar_only: bool) -> TrayClick {
    if macos && menubar_only {
        TrayClick::TogglePanel
    } else if macos {
        TrayClick::Menu
    } else {
        TrayClick::ShowWindow
    }
}

/// Left click opens the menu on macOS, except in menu-bar-only mode where it
/// toggles the panel. Windows and Linux keep their own click behavior.
fn opens_menu_on_left_click(macos: bool, menubar_only: bool) -> bool {
    macos && !menubar_only
}

/// Apply [`opens_menu_on_left_click`] to the live icon. Called at setup and
/// whenever settings change menu-bar-only mode.
pub fn sync_left_click(app: &AppHandle) {
    on_tray_thread(app, sync_left_click_on_tray_thread);
}

fn sync_left_click_on_tray_thread(app: &AppHandle) {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return;
    };
    let _ = tray.set_show_menu_on_left_click(opens_menu_on_left_click(
        cfg!(target_os = "macos"),
        crate::menubar::enabled(app),
    ));
}

/// Show or hide the menu-bar icon (macOS, issue #44). Elsewhere the tray icon
/// stays: on Windows and Linux it is the only way back to a hidden window,
/// while macOS always has the Dock icon (see `RunEvent::Reopen` in lib.rs).
#[allow(unused_variables)]
pub fn apply_visibility(app: &AppHandle, visible: bool) {
    #[cfg(target_os = "macos")]
    on_tray_thread(app, move |app| {
        apply_visibility_on_tray_thread(app, visible)
    });
}

#[cfg(target_os = "macos")]
fn apply_visibility_on_tray_thread(app: &AppHandle, visible: bool) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_visible(visible);
    }
}

/// Text beside the tray icon, with the unread count taking priority.
fn presence_title(status: SyncStatus, count: u32) -> Option<String> {
    if count > 0 {
        return Some(count.to_string());
    }
    match status {
        SyncStatus::Online => None,
        SyncStatus::Stale => Some(tr("Verificar sincronização").into_owned()),
        SyncStatus::Offline => Some(tr("Conta offline").into_owned()),
    }
}

fn presence_tooltip(status: SyncStatus, count: u32) -> String {
    match (status, count > 0) {
        (SyncStatus::Online, false) => "WhatsApp".to_string(),
        (SyncStatus::Online, true) => trf("{0} conversas não lidas — WhatsApp", &[&count]),
        (SyncStatus::Stale, false) => {
            tr("Uma conta do WhatsApp pode ter parado de sincronizar").into_owned()
        }
        (SyncStatus::Stale, true) => trf(
            "{0} conversas não lidas — Uma conta do WhatsApp pode ter parado de sincronizar",
            &[&count],
        ),
        (SyncStatus::Offline, false) => tr("Uma conta do WhatsApp está offline").into_owned(),
        (SyncStatus::Offline, true) => trf(
            "{0} conversas não lidas — Uma conta do WhatsApp está offline",
            &[&count],
        ),
    }
}

/// Update the tray to reflect the current (aggregate) unread count.
pub fn update_badge(app: &AppHandle, count: u32) {
    on_tray_thread(app, move |app| update_badge_on_tray_thread(app, count));
}

fn update_badge_on_tray_thread(app: &AppHandle, count: u32) {
    let count = crate::unread::visible(count);
    crate::badge::set(app, count);
    let Some(tray) = app.tray_by_id("main-tray") else {
        return;
    };
    let status = crate::sync_status::status(app);
    let _ = tray.set_title(presence_title(status, count));
    let _ = tray.set_tooltip(Some(presence_tooltip(status, count)));
    let icon = match badge_state(count) {
        BadgeState::Clear => ICON_NORMAL,
        BadgeState::Count(_) => ICON_UNREAD,
    };
    if let Ok(icon) = Image::from_bytes(icon) {
        // Set image + template flag atomically: on macOS a set_icon followed
        // by set_icon_as_template renders the icon twice and visibly flickers.
        let _ = tray.set_icon_with_as_template(Some(icon), ICON_IS_TEMPLATE);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        badge_state, opens_menu_on_left_click, presence_title, presence_tooltip, tray_click,
        BadgeState, TrayClick,
    };
    use crate::i18n::{current, tr_in, trf_in};
    use crate::sync_status::SyncStatus::{Offline, Online, Stale};

    #[test]
    fn the_menu_lists_every_entry_in_order() {
        let ids = |reconnect, update, lock| {
            let accounts = [("acct:a".to_string(), "A (2)".to_string())];
            super::menu_entries(reconnect, accounts.into_iter(), update, lock)
                .into_iter()
                .map(|entry| entry.map_or("-".to_string(), |(id, _)| id))
                .collect::<Vec<_>>()
                .join(" ")
        };
        assert_eq!(
            ids(false, None, false),
            "acct:a - accounts settings reload quit"
        );
        assert_eq!(
            ids(true, Some("9.9.9"), true),
            "reconnect - acct:a - accounts settings update lock quit"
        );
    }

    #[test]
    fn zero_is_clear() {
        assert_eq!(badge_state(0), BadgeState::Clear);
    }

    #[test]
    fn positive_is_count() {
        assert_eq!(badge_state(1), BadgeState::Count(1));
        assert_eq!(badge_state(42), BadgeState::Count(42));
    }

    #[test]
    fn macos_left_click_opens_the_menu_instead_of_the_window() {
        assert_eq!(tray_click(true, false), TrayClick::Menu);
        assert!(opens_menu_on_left_click(true, false));
    }

    #[test]
    fn menu_bar_only_keeps_the_panel_toggle() {
        assert_eq!(tray_click(true, true), TrayClick::TogglePanel);
        assert!(!opens_menu_on_left_click(true, true));
    }

    #[test]
    fn an_offline_tray_says_so_without_hiding_the_unread_count() {
        let lang = current();
        assert_eq!(presence_title(Online, 0), None);
        assert_eq!(
            presence_title(Offline, 0).as_deref(),
            Some(tr_in(lang, "Conta offline").as_ref())
        );
        assert_eq!(presence_title(Offline, 4).as_deref(), Some("4"));
        assert_eq!(presence_tooltip(Online, 0), "WhatsApp");
        assert_eq!(
            presence_tooltip(Offline, 0),
            tr_in(lang, "Uma conta do WhatsApp está offline")
        );
        assert_eq!(
            presence_tooltip(Offline, 3),
            trf_in(
                lang,
                "{0} conversas não lidas — Uma conta do WhatsApp está offline",
                &[&3]
            )
        );
        assert_eq!(
            presence_tooltip(Online, 3),
            trf_in(lang, "{0} conversas não lidas — WhatsApp", &[&3])
        );
    }

    #[test]
    fn a_suspected_stall_has_its_own_tray_text() {
        let lang = current();
        assert_eq!(
            presence_title(Stale, 0).as_deref(),
            Some(tr_in(lang, "Verificar sincronização").as_ref())
        );
        assert_eq!(presence_title(Stale, 4).as_deref(), Some("4"));
        assert_eq!(
            presence_tooltip(Stale, 0),
            tr_in(lang, "Uma conta do WhatsApp pode ter parado de sincronizar")
        );
        assert_eq!(
            presence_tooltip(Stale, 3),
            trf_in(
                lang,
                "{0} conversas não lidas — Uma conta do WhatsApp pode ter parado de sincronizar",
                &[&3]
            )
        );
    }

    #[test]
    fn other_platforms_still_show_the_window() {
        assert_eq!(tray_click(false, false), TrayClick::ShowWindow);
        assert_eq!(tray_click(false, true), TrayClick::ShowWindow);
        assert!(!opens_menu_on_left_click(false, false));
    }
}
