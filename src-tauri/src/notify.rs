//! Account-scoped delivery policy and bounded, content-free session diagnostics.
use crate::i18n::{tr, trf};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Mutex,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Page,
    #[cfg_attr(not(windows), allow(dead_code))]
    WebView2,
    UnreadFallback,
    Visual,
    /// Messages from a stretch when the socket was dead, gathered after the
    /// connection returned. One summary per conversation, never per message:
    /// a night offline must not raise a toast storm.
    Recovered,
    Test,
}

pub struct RecoveryScope<'a> {
    pub label: &'a str,
    pub login: &'a str,
    pub lock_generation: u64,
    pub gap: u64,
}

#[derive(Clone, Serialize)]
pub struct Notice {
    pub id: String,
    pub account_id: String,
    pub source: Source,
    pub time: u64,
    pub status: String,
    pub reason: Option<String>,
    /// Logged while the activity log was paused (issue #99). The delivery logic
    /// still needs the entry (see `finish`), but it is never shown or sent to
    /// the UI.
    #[serde(skip)]
    hidden: bool,
}
#[derive(Default)]
pub struct Recent {
    inner: Mutex<Inner>,
    generation: AtomicU64,
    /// Diagnosis → "Activity this session" is paused (issue #99): new events
    /// are not recorded. Default false, so recording is on.
    paused: AtomicBool,
    #[cfg(windows)]
    delivery_gate: Mutex<()>,
    #[cfg(windows)]
    cleared_generation: AtomicU64,
}
#[derive(Default)]
struct Inner {
    delivered: HashMap<String, (String, Instant)>,
    coverage: HashMap<String, VecDeque<(String, Instant)>>,
    seen: HashMap<(String, String), Seen>,
    native: HashSet<String>,
    privacy: HashMap<String, bool>,
    records: VecDeque<Notice>,
    #[cfg(windows)]
    toasts: HashMap<String, windows::UI::Notifications::ToastNotification>,
}

struct Seen {
    at: Instant,
    pending: bool,
    event_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
enum Reservation {
    New,
    Pending,
    Submitted,
}

pub enum Submission {
    Complete(bool),
    #[cfg_attr(not(windows), allow(dead_code))]
    Pending(std::sync::mpsc::Receiver<bool>),
}
static NEXT: AtomicU64 = AtomicU64::new(1);
pub fn event_id() -> String {
    format!("event-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}
const DEDUP: Duration = Duration::from_secs(60);
pub const FALLBACK_WAIT: Duration = Duration::from_secs(3);
impl Recent {
    pub fn set_privacy(&self, label: &str, masked: bool) {
        crate::lock::guard(&self.inner)
            .privacy
            .insert(label.to_owned(), masked);
    }

    /// A newly navigated account page must establish its own privacy state.
    pub fn reset_privacy(&self, label: &str) {
        crate::lock::guard(&self.inner).privacy.remove(label);
    }

    pub fn privacy_masked(&self, label: &str) -> bool {
        crate::lock::guard(&self.inner)
            .privacy
            .get(label)
            .copied()
            .unwrap_or(true)
    }

    pub fn epoch(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }
    fn invalidate_recovery_reservations(&self) {
        crate::lock::guard(&self.inner)
            .seen
            .retain(|(_, identity), _| !identity.starts_with("recovered:"));
    }
    #[cfg(any(windows, test))]
    fn cancel_pending(&self, label: &str, id: &str, identity: &str) {
        self.finish(label, id, identity, false);
        let mut inner = crate::lock::guard(&self.inner);
        if let Some(n) = inner.records.iter_mut().find(|n| n.id == id) {
            n.status = "suppressed".into();
            n.reason = Some("locked".into());
        }
    }
    fn reserve_outcome(
        &self,
        label: &str,
        identity: &str,
        now: Instant,
        event_id: Option<&str>,
    ) -> Reservation {
        let mut i = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        i.seen.retain(|(_, identity), entry| {
            (entry.pending && identity.starts_with("recovered:"))
                || now.saturating_duration_since(entry.at) <= DEDUP
        });
        if let Some(entry) = i.seen.get(&(label.into(), identity.into())) {
            return if entry.pending {
                Reservation::Pending
            } else {
                Reservation::Submitted
            };
        }
        // Do not evict in-flight sends or recently submitted recovery reports:
        // a retry must not launch a duplicate while its outcome is uncertain.
        if i.seen.len() >= 2048 {
            if let Some(oldest) = i
                .seen
                .iter()
                .filter(|((_, identity), entry)| {
                    !entry.pending && !identity.starts_with("recovered:")
                })
                .min_by_key(|(_, entry)| entry.at)
                .map(|(key, _)| key.clone())
            {
                i.seen.remove(&oldest);
            }
        }
        if i.seen.len() >= 2048 {
            return Reservation::Pending;
        }
        i.seen.insert(
            (label.into(), identity.into()),
            Seen {
                at: now,
                pending: true,
                event_id: event_id.map(str::to_owned),
            },
        );
        Reservation::New
    }
    #[cfg(test)]
    fn reserve(&self, label: &str, identity: &str, now: Instant) -> bool {
        self.reserve_outcome(label, identity, now, None) == Reservation::New
    }
    pub fn notified_since(&self, label: &str, since: Instant) -> bool {
        self.inner
            .lock()
            .unwrap()
            .delivered
            .get(label)
            .is_some_and(|(_, t)| *t >= since)
    }
    pub fn consume_coverage(&self, label: &str, since: Instant) -> bool {
        let mut inner = crate::lock::guard(&self.inner);
        let receipts = inner.coverage.entry(label.into()).or_default();
        while receipts.front().is_some_and(|(_, time)| *time < since) {
            receipts.pop_front();
        }
        receipts.pop_front().is_some()
    }
    pub fn native_ready(&self, label: &str) -> bool {
        crate::lock::guard(&self.inner).native.contains(label)
    }
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn set_native(&self, label: &str, ready: bool) {
        let mut i = crate::lock::guard(&self.inner);
        if ready {
            i.native.insert(label.into());
        } else {
            i.native.remove(label);
        }
    }
    pub fn recording(&self) -> bool {
        !self.paused.load(Ordering::Relaxed)
    }
    pub fn set_recording(&self, on: bool) {
        self.paused.store(!on, Ordering::Relaxed);
    }
    pub fn clear_records(&self) {
        // Entries the delivery logic still depends on stay, but invisible.
        for n in crate::lock::guard(&self.inner).records.iter_mut() {
            n.hidden = true;
        }
    }
    pub fn records(&self) -> Vec<Notice> {
        self.inner
            .lock()
            .unwrap()
            .records
            .iter()
            .rev()
            .filter(|n| !n.hidden)
            .cloned()
            .collect()
    }
    fn record(&self, label: &str, id: &str, source: Source, status: &str, reason: Option<&str>) {
        let hidden = !self.recording();
        let mut i = crate::lock::guard(&self.inner);
        i.records.push_back(Notice {
            id: id.into(),
            account_id: crate::accounts::id_from_label(label).unwrap_or("").into(),
            source,
            time: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
            status: status.into(),
            reason: reason.map(str::to_string),
            hidden,
        });
        while i.records.len() > 100 {
            i.records.pop_front();
        }
    }
    fn finish(&self, label: &str, id: &str, identity: &str, success: bool) -> bool {
        let mut i = crate::lock::guard(&self.inner);
        let success = success && !i.records.iter().any(|r| r.id == id && r.status == "failed");
        let real_source = i
            .records
            .iter()
            .find(|r| r.id == id)
            .is_none_or(|r| matches!(r.source, Source::Page | Source::WebView2));
        let current_reservation = i
            .seen
            .get(&(label.into(), identity.into()))
            .is_some_and(|seen| seen.event_id.as_deref().is_none_or(|event| event == id));
        if success && current_reservation {
            if let Some(seen) = i.seen.get_mut(&(label.into(), identity.into())) {
                seen.pending = false;
                seen.at = Instant::now();
            }
        }
        if success && real_source {
            let receipts = i.coverage.entry(label.into()).or_default();
            receipts.push_back((id.into(), Instant::now()));
            while receipts.len() > 256 {
                receipts.pop_front();
            }
            i.delivered
                .insert(label.into(), (id.into(), Instant::now()));
        } else if !success {
            if let Some(receipts) = i.coverage.get_mut(label) {
                receipts.retain(|(key, _)| key != id);
            }
            if current_reservation {
                i.seen.remove(&(label.into(), identity.into()));
            }
            if i.delivered.get(label).is_some_and(|(last, _)| last == id) {
                i.delivered.remove(label);
            }
        }
        if let Some(r) = i.records.iter_mut().find(|r| r.id == id) {
            r.status = if success { "submitted" } else { "failed" }.into();
            r.reason = if success {
                None
            } else {
                Some("windows_rejected".into())
            };
        }
        success
    }
    #[cfg_attr(not(windows), allow(dead_code))]
    fn lifecycle(&self, id: &str, status: &str) {
        if let Some(r) = self
            .inner
            .lock()
            .unwrap()
            .records
            .iter_mut()
            .find(|r| r.id == id)
        {
            r.status = status.into();
        }
    }
}

pub fn fallback_due(previous: Option<u32>, now: u32, focused: bool, settled: bool) -> bool {
    settled && matches!(previous,Some(p)if now>p) && !focused
}
pub fn fallback_text(n: u32) -> (String, String) {
    (
        tr("Nova mensagem").into_owned(),
        if n == 1 {
            tr("Você tem uma nova mensagem.").into_owned()
        } else {
            trf("Você tem novas mensagens em {0} conversas.", &[&n])
        },
    )
}

/// One conversation that received messages while the socket was down.
pub struct RecoveredChat {
    pub chat_name: String,
    pub count: u32,
    pub senders: Vec<String>,
    pub latest_at: u64,
    /// Known only from a grown unread count, with no message timestamp.
    pub count_only: bool,
}

/// The single notice for a recovery: a title naming how much came back and a
/// body naming the conversations. `None` when nothing is worth showing.
///
/// A group with six messages is one line, not six alerts, because the user was
/// away for the whole span and only needs to know what to read now.
#[cfg(test)]
pub fn recovered_text(chats: &[RecoveredChat], shown: usize) -> Option<(String, String)> {
    recovered_text_with_overflow(chats, shown, 0, 0)
}

fn recovered_text_with_overflow(
    chats: &[RecoveredChat],
    shown: usize,
    extra_chats: usize,
    extra_messages: u64,
) -> Option<(String, String)> {
    let total = chats.iter().fold(extra_messages, |total, chat| {
        total.saturating_add(u64::from(chat.count))
    });
    if total == 0 || chats.is_empty() {
        return None;
    }
    let title = if total == 1 {
        tr("Uma mensagem chegou enquanto você estava offline.").into_owned()
    } else {
        trf(
            "{0} mensagens chegaram enquanto você estava offline.",
            &[&total],
        )
    };
    let named: Vec<String> = chats
        .iter()
        .take(shown)
        .map(|chat| {
            let who = if chat.chat_name.is_empty() {
                chat.senders
                    .first()
                    .cloned()
                    .unwrap_or_else(|| tr("Conversa").into_owned())
            } else {
                chat.chat_name.clone()
            };
            if chat.count > 1 {
                format!("{who} ({})", chat.count)
            } else {
                who
            }
        })
        .collect();
    let mut body = named.join(" · ");
    let hidden = chats
        .len()
        .saturating_sub(shown)
        .saturating_add(extra_chats);
    if hidden > 0 {
        body.push_str(&trf(" e mais {0} conversas", &[&hidden]));
    }
    Some((title, body))
}

pub fn suppression(
    s: &crate::settings::Settings,
    unlocked: bool,
    focused: bool,
    active: bool,
    source: Source,
    muted: Option<bool>,
) -> Option<&'static str> {
    if !unlocked {
        return Some("locked");
    }
    if !s.notifications {
        return Some("notifications_disabled");
    }
    if source != Source::Test && crate::settings::quiet_now(s) {
        return Some("quiet_hours");
    }
    // A recovered message is old by definition, so "the window is in front" is
    // not a reason to stay silent: the user is only seeing it now because the
    // app was offline when it arrived. Every other rule still applies.
    let live_arrival = source != Source::Test && source != Source::Recovered;
    if live_arrival && focused && !s.notify_when_focused {
        return Some("foreground_disabled");
    }
    if live_arrival && active && focused && !s.notify_active_chat {
        return Some("active_chat_disabled");
    }
    if source == Source::Visual && s.respect_muted {
        match muted {
            Some(false) => {}
            Some(true) => return Some("muted"),
            None => return Some("mute_state_unknown"),
        }
    }
    None
}

pub fn from_page(
    app: &AppHandle,
    label: &str,
    title: &str,
    body: &str,
    icon: Option<&str>,
    epoch: Option<u64>,
) {
    let recent = app.state::<Recent>();
    if epoch.is_some_and(|e| e != recent.epoch()) {
        recent.record(
            label,
            &event_id(),
            Source::Page,
            "suppressed",
            Some("locked"),
        );
        crate::dlog::log("notification: stale page event suppressed after lock transition");
        return;
    }
    from_account(app, label, title, body, icon, Source::Page);
}
/// Advance again on unlock so work detected during initial locked startup
/// cannot become deliverable merely because authentication just completed.
pub fn on_unlock(app: &AppHandle) {
    app.state::<Recent>()
        .generation
        .fetch_add(1, Ordering::SeqCst);
}

pub fn from_account(
    app: &AppHandle,
    label: &str,
    title: &str,
    body: &str,
    icon: Option<&str>,
    source: Source,
) {
    from_event(
        app,
        label,
        title,
        body,
        icon,
        source,
        &event_id(),
        false,
        None,
    );
}

#[allow(clippy::too_many_arguments)]
pub fn from_event(
    app: &AppHandle,
    label: &str,
    title: &str,
    body: &str,
    icon: Option<&str>,
    source: Source,
    identity: &str,
    active: bool,
    muted: Option<bool>,
) {
    let _ = from_event_scoped(
        app, label, title, body, icon, source, identity, active, muted, None, None, false,
    );
}

#[allow(clippy::too_many_arguments)]
fn from_event_scoped(
    app: &AppHandle,
    label: &str,
    title: &str,
    body: &str,
    icon: Option<&str>,
    source: Source,
    identity: &str,
    active: bool,
    muted: Option<bool>,
    login: Option<&str>,
    lock_generation: Option<u64>,
    confirm: bool,
) -> Submission {
    if !delivery_context_current(app, label, login, lock_generation) {
        return Submission::Complete(false);
    }
    #[cfg(windows)]
    let focused = crate::sessions::account_focused(app, label);
    #[cfg(not(windows))]
    let focused = if crate::sessions::enabled() {
        // One shared window: only the selected account counts as being looked at.
        crate::sessions::account_focused(app, label)
    } else {
        app.get_webview(label).is_some_and(|v| {
            v.window().is_focused().unwrap_or(false) && v.window().is_visible().unwrap_or(false)
        })
    };
    let s = crate::settings::load(app);
    let id = event_id();
    let r = app.state::<Recent>();
    let epoch = r.epoch();
    // Per-account switch (issues #118, #103). Tests from Settings still show.
    let account_off = (source != Source::Test
        && !account_notifications_allowed(crate::accounts::load_checked(app), label))
    .then_some("account_notifications_disabled");
    if let Some(reason) = account_off.or_else(|| {
        suppression(
            &s,
            crate::lock::is_unlocked(app),
            focused,
            active,
            source,
            muted,
        )
    }) {
        r.record(label, &id, source, "suppressed", Some(reason));
        crate::dlog::log(&format!("notification: {source:?} suppressed ({reason})"));
        #[cfg(windows)]
        if source == Source::WebView2 {
            crate::window::native_report(app, identity, "discard");
        }
        return Submission::Complete(reason != "locked");
    }
    match r.reserve_outcome(label, identity, Instant::now(), Some(&id)) {
        Reservation::New => {}
        Reservation::Pending => return Submission::Complete(false),
        Reservation::Submitted => return Submission::Complete(true),
    }
    r.record(label, &id, source, "pending", None);
    let masked = source != Source::Test && r.privacy_masked(label);
    let (title, body, icon) = redact_notice(masked, title, body, icon);
    let title: String = title.chars().take(256).collect();
    let body: String = body.chars().take(4096).collect();
    let title = attributed_title(app, label, &title);
    let icon = icon.and_then(|b64| crate::notif_icon::store(app, b64));
    #[cfg(windows)]
    {
        let (sender, receiver) = if confirm {
            let (sender, receiver) = std::sync::mpsc::channel();
            (Some(sender), Some(receiver))
        } else {
            (None, None)
        };
        windows_toast(
            app,
            &title,
            &body,
            icon,
            Some(label.into()),
            Some(Delivery {
                label: label.into(),
                id,
                identity: identity.into(),
                native: source == Source::WebView2,
                login: login.map(str::to_owned),
                lock_generation,
                epoch,
            }),
            false,
            sender,
        );
        receiver
            .map(Submission::Pending)
            .unwrap_or(Submission::Complete(true))
    }
    #[cfg(not(windows))]
    {
        let _ = confirm;
        let submitted = crate::lock::is_unlocked(app)
            && r.epoch() == epoch
            && delivery_context_current(app, label, login, lock_generation)
            && os_notify(app, &title, &body, icon.as_deref());
        let submitted = r.finish(label, &id, identity, submitted);
        Submission::Complete(submitted)
    }
}

fn delivery_context_current(
    app: &AppHandle,
    label: &str,
    login: Option<&str>,
    lock_generation: Option<u64>,
) -> bool {
    lock_generation
        .is_none_or(|generation| crate::lock::require_generation(app, generation).is_ok())
        && login.is_none_or(|identity| {
            crate::scheduled_messages::view_matches_identity(app, label, identity)
        })
}
fn redact_notice<'a>(
    masked: bool,
    title: &'a str,
    body: &'a str,
    icon: Option<&'a str>,
) -> (
    std::borrow::Cow<'a, str>,
    std::borrow::Cow<'a, str>,
    Option<&'a str>,
) {
    if masked {
        (
            std::borrow::Cow::Borrowed("WhatsApp"),
            tr("Nova mensagem"),
            None,
        )
    } else {
        (
            std::borrow::Cow::Borrowed(title),
            std::borrow::Cow::Borrowed(body),
            icon,
        )
    }
}

fn attributed_title(app: &AppHandle, label: &str, title: &str) -> String {
    let f = crate::accounts::load(app);
    if f.accounts.len() > 1 {
        if let Some(a) = f
            .accounts
            .iter()
            .find(|a| Some(a.id.as_str()) == crate::accounts::id_from_label(label))
        {
            return format!("{}: {title}", a.name);
        }
    }
    title.into()
}

fn account_notifications_allowed(
    accounts: Result<crate::accounts::AccountsFile, String>,
    label: &str,
) -> bool {
    accounts.is_ok_and(|accounts| crate::accounts::notifications_on(&accounts, label))
}

pub fn unread_increased(app: &AppHandle, label: &str, n: u32) {
    let app = app.clone();
    let label = label.to_string();
    let started = Instant::now();
    let epoch = app.state::<Recent>().epoch();
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK_WAIT);
        if app.state::<Recent>().epoch() != epoch || !crate::lock::is_unlocked(&app) {
            return;
        }
        if app
            .state::<Recent>()
            .notified_since(&label, started - Duration::from_secs(5))
        {
            return;
        }
        let unread = crate::accounts::id_from_label(&label).is_some_and(|id| {
            app.state::<crate::accounts::UnreadMap>()
                .lock()
                .unwrap()
                .get(id)
                .is_some_and(|c| *c >= n)
        });
        if unread {
            let (t, b) = fallback_text(n);
            from_account(&app, &label, &t, &b, None, Source::UnreadFallback);
        }
    });
}

/// Deliver the single summary for messages that arrived while offline.
///
/// Recovered messages are old by definition, so the "you are looking at the
/// window" suppressions do not apply the way they do to a live arrival: the
/// point is to tell the user what they missed while they were away. Quiet
/// hours, a locked app and notifications off still win.
pub fn recovered(
    app: &AppHandle,
    scope: RecoveryScope<'_>,
    chats: &[RecoveredChat],
    extra_chats: usize,
    extra_messages: u64,
) -> Submission {
    let RecoveryScope {
        label,
        login,
        lock_generation,
        gap,
    } = scope;
    let Some((title, body)) = recovered_text_with_overflow(chats, 6, extra_chats, extra_messages)
    else {
        return Submission::Complete(true);
    };
    let s = crate::settings::load(app);
    if !crate::lock::is_unlocked(app) {
        crate::dlog::log("notification: recovered summary suppressed (locked)");
        return Submission::Complete(false);
    }
    if !s.notifications {
        crate::dlog::log("notification: recovered summary suppressed (notifications_disabled)");
        return Submission::Complete(true);
    }
    if crate::settings::quiet_now(&s) {
        crate::dlog::log("notification: recovered summary suppressed (quiet_hours)");
        return Submission::Complete(true);
    }
    let accounts = match crate::accounts::load_checked(app) {
        Ok(accounts) => accounts,
        Err(_) => return Submission::Complete(false),
    };
    if !account_notifications_allowed(Ok(accounts), label) {
        crate::dlog::log(
            "notification: recovered summary suppressed (account_notifications_disabled)",
        );
        return Submission::Complete(true);
    }
    if app.state::<Recent>().privacy_masked(label) {
        // Same identity as the named summary, so a retried report does not
        // raise a second generic notice. The text carries no chat names.
        return from_event_scoped(
            app,
            label,
            tr("Novas mensagens").as_ref(),
            tr("Chegaram mensagens enquanto você estava offline.").as_ref(),
            None,
            Source::Recovered,
            &format!("recovered:{gap}"),
            false,
            None,
            Some(login),
            Some(lock_generation),
            true,
        );
    }
    // One identity per gap. A retried report of the same outage is de-duplicated
    // by the usual 60 s window; the next outage has its own scope.
    from_event_scoped(
        app,
        label,
        &title,
        &body,
        None,
        Source::Recovered,
        &format!("recovered:{gap}"),
        false,
        None,
        Some(login),
        Some(lock_generation),
        true,
    )
}

pub fn visual_signal(
    app: &AppHandle,
    label: &str,
    identity: &str,
    active: bool,
    muted: Option<bool>,
) {
    let app = app.clone();
    let label = label.to_string();
    let identity: String = identity.chars().take(180).collect();
    // The queue is bounded by the adapter's batch/rate limit; native delivery
    // gets first refusal. No content is taken from the DOM or kept in history.
    let epoch = app.state::<Recent>().epoch();
    tauri::async_runtime::spawn(async move {
        let start = Instant::now();
        tokio::time::sleep(Duration::from_millis(1800)).await;
        if app.state::<Recent>().epoch() != epoch || !crate::lock::is_unlocked(&app) {
            return;
        }
        if app
            .state::<Recent>()
            .consume_coverage(&label, start - Duration::from_millis(300))
        {
            return;
        }
        from_event(
            &app,
            &label,
            tr("Nova mensagem").as_ref(),
            tr("Você recebeu uma mensagem no WhatsApp.").as_ref(),
            None,
            Source::Visual,
            &format!("visual:{identity}"),
            active,
            muted,
        );
    });
}

pub fn show(app: &AppHandle, title: &str, body: &str) {
    show_with_icon(app, title, body, None);
}

/// A notice about an app update. On Windows, clicking the toast opens
/// Settings → Updates; the other platforms' notification plugin has no click
/// callback, so there the tray item "Update to X" leads to the same page.
pub fn show_update(app: &AppHandle, title: &str, body: &str) {
    if !crate::lock::is_unlocked(app) {
        return;
    }
    #[cfg(windows)]
    windows_toast(app, title, body, None, None, None, true, None);
    #[cfg(not(windows))]
    show(app, title, body);
}
pub fn show_for_account(app: &AppHandle, label: &str, title: &str, body: &str) {
    if !crate::lock::is_unlocked(app) {
        return;
    }
    #[cfg(windows)]
    windows_toast(
        app,
        title,
        body,
        None,
        Some(label.into()),
        None,
        false,
        None,
    );
    #[cfg(not(windows))]
    {
        let _ = label;
        show(app, title, body);
    }
}

/// Wait until the notification was submitted, so a durable reminder is not
/// acknowledged while a Windows toast is still queued behind a lock change.
pub fn show_for_account_confirmed(app: &AppHandle, label: &str, title: &str, body: &str) -> bool {
    if !crate::lock::is_unlocked(app) {
        return false;
    }
    #[cfg(windows)]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        windows_toast(
            app,
            title,
            body,
            None,
            Some(label.into()),
            None,
            false,
            Some(tx),
        );
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .unwrap_or(false)
    }
    #[cfg(not(windows))]
    {
        let _ = label;
        os_notify(app, title, body, None)
    }
}
pub fn show_with_icon(app: &AppHandle, title: &str, body: &str, icon: Option<&Path>) {
    if !crate::lock::is_unlocked(app) {
        return;
    }
    #[cfg(windows)]
    windows_toast(
        app,
        title,
        body,
        icon.map(Path::to_path_buf),
        None,
        None,
        false,
        None,
    );
    #[cfg(not(windows))]
    {
        let _ = os_notify(app, title, body, icon);
    }
}

/// The desktop file id GNOME and KDE match a notification to, without the
/// `.desktop` suffix. It must be the name of the desktop file the package
/// installed, or GNOME treats the sender as an unknown app and lists the
/// notification without ever showing a banner (issue #119).
/// - Flatpak: the Flatpak id.
/// - AppImage: `whatrust`, the entry `install.sh` writes.
/// - Otherwise (.deb/.rpm): `whatRust`, named after Tauri's productName.
#[cfg(any(target_os = "linux", test))]
fn desktop_entry(flatpak_id: Option<&str>, appimage: bool) -> String {
    match (flatpak_id, appimage) {
        (Some(id), _) => id.to_string(),
        (None, true) => "whatrust".to_string(),
        (None, false) => "whatRust".to_string(),
    }
}

/// Linux: send through notify-rust directly so the notification names its
/// desktop file (`desktop-entry`), uses normal urgency and the instant-message
/// category. The notification plugin sends none of these.
#[cfg(target_os = "linux")]
fn os_notify(_app: &AppHandle, title: &str, body: &str, icon: Option<&Path>) -> bool {
    use notify_rust::{Hint, Notification, Urgency};
    let mut n = Notification::new();
    n.appname("whatRust")
        .summary(title)
        .body(body)
        .hint(Hint::DesktopEntry(desktop_entry(
            crate::settings::flatpak_id().as_deref(),
            std::env::var_os("APPIMAGE").is_some(),
        )))
        .hint(Hint::Urgency(Urgency::Normal))
        .hint(Hint::Category("im.received".into()));
    match icon {
        Some(p) => n.icon(&p.to_string_lossy()),
        None => n.auto_icon(),
    };
    match n.show() {
        Ok(_) => true,
        Err(e) => {
            crate::dlog::log(&format!("notification: desktop service refused it ({e})"));
            false
        }
    }
}

/// macOS: the notification plugin.
#[cfg(target_os = "macos")]
fn os_notify(app: &AppHandle, title: &str, body: &str, icon: Option<&Path>) -> bool {
    use tauri_plugin_notification::NotificationExt;
    let mut b = app.notification().builder().title(title).body(body);
    if let Some(p) = icon {
        b = b.icon(p.to_string_lossy());
    }
    b.show().is_ok()
}
#[derive(Clone)]
#[cfg(windows)]
struct Delivery {
    label: String,
    id: String,
    identity: String,
    native: bool,
    login: Option<String>,
    lock_generation: Option<u64>,
    epoch: u64,
}

#[cfg(windows)]
fn delivery_scope_current(app: &AppHandle, delivery: Option<&Delivery>) -> bool {
    delivery.is_none_or(|delivery| {
        delivery_context_current(
            app,
            &delivery.label,
            delivery.login.as_deref(),
            delivery.lock_generation,
        )
    })
}

#[cfg_attr(not(windows), allow(dead_code))]
fn escape_xml(s: &str) -> String {
    s.chars().filter(|c| matches!(*c, '\t'|'\n'|'\r'|'\u{20}'..='\u{d7ff}'|'\u{e000}'..='\u{fffd}'|'\u{10000}'..='\u{10ffff}')).collect::<String>().replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Toast XML for a message. Windows plays its default notification sound unless
/// the XML carries a silent audio element; Settings → Notifications →
/// Notification sound decides that.
#[cfg_attr(not(windows), allow(dead_code))]
fn toast_xml(title: &str, body: &str, image: &str, silent: bool) -> String {
    let audio = if silent {
        "<audio silent=\"true\"/>"
    } else {
        ""
    };
    format!("<toast><visual><binding template=\"ToastGeneric\"><text>{}</text><text>{}</text>{image}</binding></visual>{audio}</toast>", escape_xml(title), escape_xml(body))
}

#[cfg(windows)]
fn clear_history_before_delivery(app: &AppHandle, generation: u64) {
    use windows::{core::HSTRING, UI::Notifications::ToastNotificationManager};
    let recent = app.state::<Recent>();
    if recent.cleared_generation.load(Ordering::SeqCst) < generation {
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.ClearWithId(&HSTRING::from(&app.config().identifier));
        }
        recent
            .cleared_generation
            .store(generation, Ordering::SeqCst);
    }
}

/// Called immediately on lock. Old asynchronous work must remain cancelled
/// even if the user unlocks before its timer or icon conversion finishes.
pub fn on_lock(app: &AppHandle) {
    let recent = app.state::<Recent>();
    recent.generation.fetch_add(1, Ordering::SeqCst);
    recent.invalidate_recovery_reservations();
    #[cfg(windows)]
    {
        let generation = recent.epoch();
        let toasts = std::mem::take(&mut crate::lock::guard(&recent.inner).toasts);
        let handle = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let recent = handle.state::<Recent>();
            let _gate = crate::lock::guard(&recent.delivery_gate);
            use windows::{core::HSTRING, UI::Notifications::ToastNotificationManager};
            if let Ok(notifier) = ToastNotificationManager::CreateToastNotifierWithId(
                &HSTRING::from(&handle.config().identifier),
            ) {
                for toast in toasts.into_values() {
                    let _ = notifier.Hide(&toast);
                }
            }
            clear_history_before_delivery(&handle, generation);
        });
    }
}

/// Deliver a held WebView2 notification on the UI thread, with the picture the
/// page supplied (if any). The same `from_event` path as an immediate delivery.
#[cfg(windows)]
fn deliver_held(app: &AppHandle, held: crate::native_icon::Held, icon: Option<String>) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        from_event(
            &handle,
            &held.label,
            &held.title,
            &held.body,
            icon.as_deref(),
            Source::WebView2,
            &held.identity,
            false,
            None,
        );
    });
}

/// A native notification whose picture the page must supply: hold it until
/// `native_icon_arrived` or the deadline, whichever is first.
#[cfg(windows)]
pub fn native_hold(app: &AppHandle, held: crate::native_icon::Held) {
    use crate::native_icon::{Arrival, Broker, WAIT};
    match app.state::<Broker>().native_arrived(held, Instant::now()) {
        Arrival::Ready(held, icon) => deliver_held(app, held, icon),
        Arrival::Wait(token) => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(WAIT).await;
                if let Some(held) = app.state::<Broker>().expire(token) {
                    crate::dlog::log("notification: page picture did not arrive in time");
                    deliver_held(&app, held, None);
                }
            });
        }
    }
}

#[cfg(windows)]
pub fn native_icon_arrived(
    app: &AppHandle,
    label: &str,
    title: &str,
    body: &str,
    icon: Option<String>,
) {
    if let Some((held, icon)) = app.state::<crate::native_icon::Broker>().icon_arrived(
        label,
        title,
        body,
        icon,
        Instant::now(),
    ) {
        deliver_held(app, held, icon);
    }
}

#[cfg(windows)]
pub fn cancel_native(app: &AppHandle, identity: &str) {
    // CloseRequested runs on the WebView2 UI thread. WinRT history removal
    // can wait for Shell callbacks; never do that in this browser callback.
    let handle = app.clone();
    let identity = identity.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        use windows::{core::HSTRING, UI::Notifications::ToastNotificationManager};
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.RemoveGroupedTagWithId(
                &HSTRING::from(&identity),
                &HSTRING::from("messages"),
                &HSTRING::from(&handle.config().identifier),
            );
        }
        native_report_if_needed(&handle, &identity, "closed");
    });
}

#[cfg(windows)]
fn native_report_if_needed(app: &AppHandle, id: &str, status: &str) {
    crate::window::native_report(app, id, status);
}

#[cfg(windows)]
#[allow(clippy::too_many_arguments)]
fn windows_toast(
    app: &AppHandle,
    title: &str,
    body: &str,
    icon: Option<std::path::PathBuf>,
    account: Option<String>,
    delivery: Option<Delivery>,
    open_updates: bool,
    completion: Option<std::sync::mpsc::Sender<bool>>,
) {
    use windows::{
        core::{IInspectable, HSTRING},
        Data::Xml::Dom::XmlDocument,
        Foundation::TypedEventHandler,
        UI::Notifications::{
            ToastDismissedEventArgs, ToastFailedEventArgs, ToastNotification,
            ToastNotificationManager,
        },
    };
    let settings = crate::settings::load(app);
    // A sound file of the user's own is played by whatRust, over a silent toast.
    let custom_sound = crate::sound::custom(&settings);
    let silent = !settings.notification_sound || custom_sound.is_some();
    let app = app.clone();
    let title = title.to_string();
    let body = body.to_string();
    let epoch = delivery
        .as_ref()
        .map(|delivery| delivery.epoch)
        .unwrap_or_else(|| app.state::<Recent>().epoch());
    let toast_key = delivery
        .as_ref()
        .map(|d| d.id.clone())
        .unwrap_or_else(event_id);
    std::thread::spawn(move || {
        let recent = app.state::<Recent>();
        let _gate = crate::lock::guard(&recent.delivery_gate);
        clear_history_before_delivery(&app, epoch);
        if !crate::lock::is_unlocked(&app)
            || app.state::<Recent>().epoch() != epoch
            || !delivery_scope_current(&app, delivery.as_ref())
        {
            if let Some(d) = &delivery {
                app.state::<Recent>()
                    .cancel_pending(&d.label, &d.id, &d.identity);
                if d.native {
                    crate::window::native_report(&app, &d.identity, "discard");
                }
            }
            if let Some(completion) = completion {
                let _ = completion.send(false);
            }
            return;
        }
        let send = (|| -> windows::core::Result<ToastNotification> {
            let document = XmlDocument::new()?;
            let image = icon
                .as_ref()
                .and_then(|p| tauri::Url::from_file_path(p).ok())
                .map(|u| {
                    format!(
                        "<image placement=\"appLogoOverride\" hint-crop=\"circle\" src=\"{}\"/>",
                        escape_xml(u.as_str())
                    )
                })
                .unwrap_or_default();
            document.LoadXml(&HSTRING::from(toast_xml(&title, &body, &image, silent)))?;
            let toast = ToastNotification::CreateToastNotification(&document)?;
            if let Some(d) = &delivery {
                toast.SetTag(&HSTRING::from(
                    d.identity.chars().take(64).collect::<String>(),
                ))?;
                toast.SetGroup(&HSTRING::from("messages"))?;
            }
            let click = app.clone();
            let clicked = delivery.clone();
            toast.Activated(&TypedEventHandler::<ToastNotification, IInspectable>::new(
                move |_, _| {
                    if let Some(d) = &clicked {
                        click.state::<Recent>().lifecycle(&d.id, "activated");
                        if d.native {
                            crate::window::native_report(&click, &d.identity, "clicked");
                        }
                    }
                    if open_updates {
                        crate::update_service::open_updates(&click);
                    } else if let Some(label) = &account {
                        crate::window::show_account(&click, label);
                    } else {
                        crate::window::show_main(&click);
                    }
                    Ok(())
                },
            ))?;
            let dismiss = app.clone();
            let dismissed = delivery.clone();
            let dismissed_key = toast_key.clone();
            toast.Dismissed(&TypedEventHandler::<
                ToastNotification,
                ToastDismissedEventArgs,
            >::new(move |_, _| {
                if let Some(d) = &dismissed {
                    let r = dismiss.state::<Recent>();
                    r.lifecycle(&d.id, "dismissed");
                    if d.native {
                        crate::window::native_report(&dismiss, &d.identity, "closed");
                    }
                }
                let retired = dismiss
                    .state::<Recent>()
                    .inner
                    .lock()
                    .unwrap()
                    .toasts
                    .remove(&dismissed_key);
                drop(retired);
                Ok(())
            }))?;
            let fail = app.clone();
            let failed = delivery.clone();
            let failed_key = toast_key.clone();
            toast.Failed(
                &TypedEventHandler::<ToastNotification, ToastFailedEventArgs>::new(move |_, _| {
                    if let Some(d) = &failed {
                        let r = fail.state::<Recent>();
                        r.finish(&d.label, &d.id, &d.identity, false);
                        if d.native {
                            crate::window::native_report(&fail, &d.identity, "discard");
                        }
                    }
                    let retired = fail
                        .state::<Recent>()
                        .inner
                        .lock()
                        .unwrap()
                        .toasts
                        .remove(&failed_key);
                    drop(retired);
                    crate::dlog::log("notification: Windows reported asynchronous failure");
                    Ok(())
                }),
            )?;
            if !crate::lock::is_unlocked(&app)
                || app.state::<Recent>().epoch() != epoch
                || !delivery_scope_current(&app, delivery.as_ref())
            {
                return Err(windows::core::Error::from_hresult(windows::core::HRESULT(
                    0x800704C7u32 as i32,
                )));
            }
            let notifier = ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(
                &app.config().identifier,
            ))?;
            notifier.Show(&toast)?;
            if !crate::lock::is_unlocked(&app)
                || app.state::<Recent>().epoch() != epoch
                || !delivery_scope_current(&app, delivery.as_ref())
            {
                let _ = notifier.Hide(&toast);
                return Err(windows::core::Error::from_hresult(windows::core::HRESULT(
                    0x800704C7u32 as i32,
                )));
            }
            if let Some(file) = &custom_sound {
                crate::sound::play(file);
            }
            Ok(toast)
        })();
        let mut retained = false;
        if let Ok(toast) = &send {
            let same_login = delivery_scope_current(&app, delivery.as_ref());
            let (retired, kept) = {
                let mut inner = crate::lock::guard(&recent.inner);
                let retired = if inner.toasts.len() >= 100 {
                    inner
                        .toasts
                        .keys()
                        .next()
                        .cloned()
                        .and_then(|key| inner.toasts.remove(&key))
                } else {
                    None
                };
                let kept = crate::lock::is_unlocked(&app) && recent.epoch() == epoch && same_login;
                if kept {
                    inner.toasts.insert(toast_key, toast.clone());
                }
                (retired, kept)
            };
            drop(retired); // Never release an external COM object while holding our state lock.
            retained = kept;
            if !kept {
                if let Ok(notifier) = ToastNotificationManager::CreateToastNotifierWithId(
                    &HSTRING::from(&app.config().identifier),
                ) {
                    let _ = notifier.Hide(toast);
                }
            }
        }
        let mut submitted = send.is_ok()
            && retained
            && crate::lock::is_unlocked(&app)
            && recent.epoch() == epoch
            && delivery_scope_current(&app, delivery.as_ref());
        if let Some(d) = &delivery {
            let recent = app.state::<Recent>();
            if !crate::lock::is_unlocked(&app)
                || recent.epoch() != epoch
                || !delivery_scope_current(&app, delivery.as_ref())
            {
                recent.cancel_pending(&d.label, &d.id, &d.identity);
                submitted = false;
            } else {
                submitted = recent.finish(&d.label, &d.id, &d.identity, submitted);
            }
            if d.native {
                crate::window::native_report(
                    &app,
                    &d.identity,
                    if send.is_ok() && crate::lock::is_unlocked(&app) && recent.epoch() == epoch {
                        "shown"
                    } else {
                        "discard"
                    },
                );
            }
        }
        if let Err(error) = &send {
            crate::dlog::log(&format!("notification: HRESULT={:#x}", error.code().0));
        }
        crate::dlog::log(if send.is_ok() {
            "notification: submitted to Windows (banner visibility unconfirmed)"
        } else {
            "notification: Windows rejected delivery"
        });
        if let Some(completion) = completion {
            let _ = completion.send(submitted);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_retry_waits_for_pending_submission_and_ignores_old_callbacks() {
        let recent = Recent::default();
        let now = Instant::now();
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", now, Some("first")),
            Reservation::New
        );
        assert_eq!(
            recent.reserve_outcome(
                "wa-a",
                "recovered:1",
                now + DEDUP + Duration::from_secs(1),
                Some("retry")
            ),
            Reservation::Pending
        );
        assert!(recent.finish("wa-a", "first", "recovered:1", true));
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", Instant::now(), Some("retry")),
            Reservation::Submitted
        );
        let later = Instant::now() + DEDUP + Duration::from_secs(1);
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", later, Some("second")),
            Reservation::New
        );
        recent.finish("wa-a", "first", "recovered:1", false);
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", later, Some("third")),
            Reservation::Pending
        );
        recent.finish("wa-a", "second", "recovered:1", false);
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", later, Some("third")),
            Reservation::New
        );
    }

    #[test]
    fn lock_allows_recovery_to_retry_without_accepting_an_old_completion() {
        let recent = Recent::default();
        let now = Instant::now();
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", now, Some("old")),
            Reservation::New
        );
        assert_eq!(
            recent.reserve_outcome("wa-a", "message:1", now, Some("other")),
            Reservation::New
        );
        recent.invalidate_recovery_reservations();
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", now, Some("new")),
            Reservation::New
        );
        recent.finish("wa-a", "old", "recovered:1", true);
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", now, Some("retry")),
            Reservation::Pending
        );
        assert_eq!(
            recent.reserve_outcome("wa-a", "message:1", now, Some("retry")),
            Reservation::Pending
        );
    }

    #[test]
    fn notification_bursts_do_not_evict_recent_recovery_receipts() {
        let recent = Recent::default();
        let now = Instant::now();
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", now, Some("recovery")),
            Reservation::New
        );
        assert!(recent.finish("wa-a", "recovery", "recovered:1", true));
        for index in 0..2050 {
            let id = format!("message:{index}");
            assert_eq!(
                recent.reserve_outcome("wa-a", &id, now, Some(&id)),
                Reservation::New
            );
            recent.finish("wa-a", &id, &id, true);
        }
        assert_eq!(
            recent.reserve_outcome("wa-a", "recovered:1", Instant::now(), Some("retry")),
            Reservation::Submitted
        );
    }

    #[test]
    fn unreadable_account_settings_cannot_enable_notifications() {
        assert!(!account_notifications_allowed(
            Err("unreadable".into()),
            "wa-default"
        ));
        let mut accounts = crate::accounts::AccountsFile::default();
        assert!(account_notifications_allowed(
            Ok(accounts.clone()),
            "wa-default"
        ));
        accounts.accounts[0].notifications = false;
        assert!(!account_notifications_allowed(Ok(accounts), "wa-default"));
    }

    #[test]
    fn privacy_redacts_native_notification_content() {
        let (title, body, icon) = redact_notice(true, "Alice", "Private text", Some("picture"));
        assert_eq!(title, "WhatsApp");
        assert_eq!(body, tr("Nova mensagem"));
        assert_eq!(icon, None);
        let (title, body, icon) = redact_notice(false, "Alice", "Private text", Some("picture"));
        assert_eq!(
            (title.as_ref(), body.as_ref(), icon),
            ("Alice", "Private text", Some("picture"))
        );
    }

    #[test]
    fn privacy_is_account_scoped_and_fails_closed_until_initialized() {
        let recent = Recent::default();
        assert!(recent.privacy_masked("wa-a"));
        recent.set_privacy("wa-a", false);
        assert!(!recent.privacy_masked("wa-a"));
        assert!(recent.privacy_masked("wa-b"));
        recent.set_privacy("wa-a", true);
        assert!(recent.privacy_masked("wa-a"));
    }

    #[test]
    fn navigation_requires_privacy_to_be_reported_again() {
        let recent = Recent::default();
        recent.set_privacy("wa-a", false);
        recent.set_privacy("wa-b", false);
        recent.reset_privacy("wa-a");
        assert!(recent.privacy_masked("wa-a"));
        assert!(!recent.privacy_masked("wa-b"));
        recent.set_privacy("wa-a", false);
        assert!(!recent.privacy_masked("wa-a"));
    }

    #[test]
    fn desktop_entry_names_the_installed_desktop_file() {
        assert_eq!(
            desktop_entry(Some("io.github.karem505.whatRust"), false),
            "io.github.karem505.whatRust"
        );
        assert_eq!(desktop_entry(None, true), "whatrust");
        assert_eq!(desktop_entry(None, false), "whatRust");
    }
    #[test]
    fn notification_xml_cannot_be_broken_by_message_content() {
        assert_eq!(escape_xml("<&\"'\0"), "&lt;&amp;&quot;&apos;");
    }
    #[test]
    fn toast_sound_obeys_the_setting() {
        let loud = toast_xml("Bob", "hi", "", false);
        assert!(!loud.contains("silent"));
        let quiet = toast_xml("Bob", "hi", "", true);
        assert!(quiet.contains("<audio silent=\"true\"/>"));
        assert!(quiet.contains("<text>Bob</text><text>hi</text>"));
    }
    #[test]
    fn each_real_receipt_covers_only_one_visual_signal() {
        let r = Recent::default();
        let t = Instant::now();
        r.record("wa-a", "one", Source::WebView2, "pending", None);
        r.finish("wa-a", "one", "native-1", true);
        assert!(r.consume_coverage("wa-a", t));
        assert!(!r.consume_coverage("wa-a", t));
        r.record("wa-a", "visual", Source::Visual, "pending", None);
        r.finish("wa-a", "visual", "visual-2", true);
        assert!(!r.consume_coverage("wa-a", t));
    }
    #[test]
    fn paused_log_hides_new_events_and_clear_hides_old_ones() {
        let r = Recent::default();
        r.record("wa-a", "one", Source::Page, "pending", None);
        assert_eq!(r.records().len(), 1);
        r.set_recording(false);
        r.record("wa-a", "two", Source::Page, "pending", None);
        assert_eq!(r.records().len(), 1, "nothing new while paused");
        r.set_recording(true);
        r.record("wa-a", "three", Source::Page, "pending", None);
        assert_eq!(r.records().len(), 2);
        r.clear_records();
        assert!(r.records().is_empty());
        r.record("wa-a", "four", Source::Page, "pending", None);
        assert_eq!(r.records().len(), 1);
    }
    #[test]
    fn asynchronous_failure_removes_the_delivery_receipt() {
        let r = Recent::default();
        let t = Instant::now();
        r.record("wa-a", "one", Source::WebView2, "pending", None);
        r.finish("wa-a", "one", "native-1", true);
        r.finish("wa-a", "one", "native-1", false);
        assert!(!r.consume_coverage("wa-a", t));
        assert!(!r.notified_since("wa-a", t));
        r.finish("wa-a", "one", "native-1", true);
        assert!(!r.notified_since("wa-a", t));
    }
    #[test]
    fn failed_delivery_does_not_cover_fallback_and_can_retry() {
        let r = Recent::default();
        let t = Instant::now();
        assert!(r.reserve("wa-a", "id", t));
        r.record("wa-a", "receipt", Source::Page, "pending", None);
        r.finish("wa-a", "receipt", "id", false);
        assert!(!r.notified_since("wa-a", t));
        assert!(r.reserve("wa-a", "id", t));
    }
    #[test]
    fn identity_is_account_scoped_and_repeated_content_does_not_matter() {
        let r = Recent::default();
        let t = Instant::now();
        assert!(r.reserve("wa-a", "msg1", t));
        assert!(!r.reserve("wa-a", "msg1", t));
        assert!(r.reserve("wa-a", "msg2", t));
        assert!(r.reserve("wa-b", "msg1", t));
    }
    #[test]
    fn success_covers_only_its_account() {
        let r = Recent::default();
        let t = Instant::now();
        r.finish("wa-a", "r", "i", true);
        assert!(r.notified_since("wa-a", t));
        assert!(!r.notified_since("wa-b", t));
    }
    #[test]
    fn foreground_and_active_default_to_enabled() {
        let s = crate::settings::Settings::default();
        assert_eq!(
            suppression(&s, true, true, true, Source::Visual, Some(false)),
            None
        );
    }
    #[test]
    fn silence_lock_and_unknown_are_conservative() {
        let s = crate::settings::Settings::default();
        assert_eq!(
            suppression(&s, false, true, true, Source::Visual, Some(false)),
            Some("locked")
        );
        assert_eq!(
            suppression(&s, true, true, true, Source::Visual, None),
            Some("mute_state_unknown")
        );
        assert_eq!(
            suppression(&s, true, true, true, Source::Visual, Some(true)),
            Some("muted")
        );
    }
    #[test]
    fn settings_can_suppress_foreground_or_current_chat() {
        let mut s = crate::settings::Settings {
            notify_active_chat: false,
            ..Default::default()
        };
        assert_eq!(
            suppression(&s, true, true, true, Source::Visual, Some(false)),
            Some("active_chat_disabled")
        );
        s.notify_when_focused = false;
        assert_eq!(
            suppression(&s, true, true, false, Source::Page, None),
            Some("foreground_disabled")
        );
    }
    #[test]
    fn history_is_bounded_and_has_no_content() {
        let r = Recent::default();
        for _ in 0..150 {
            r.record("wa-a", "id", Source::Page, "pending", None);
        }
        assert_eq!(r.records().len(), 100);
        let value = serde_json::to_value(r.records()).unwrap();
        assert!(value[0].get("body").is_none());
    }
    #[test]
    fn old_unread_fallback_requires_settled_background_increase() {
        assert!(fallback_due(Some(1), 2, false, true));
        assert!(!fallback_due(None, 2, false, true));
        assert!(!fallback_due(Some(1), 2, true, true));
        assert!(!fallback_due(Some(1), 2, false, false));
    }

    fn recovered(name: &str, count: u32, at: u64) -> RecoveredChat {
        RecoveredChat {
            chat_name: name.into(),
            count,
            senders: vec![name.into()],
            latest_at: at,
            count_only: false,
        }
    }

    #[test]
    fn a_recovery_is_one_notice_summarising_every_chat() {
        let _lang = crate::i18n::set_lang_for_tests(crate::i18n::Lang::En);
        let chats = [recovered("Ana", 3, 30), recovered("Bo", 1, 20)];
        let (title, body) = recovered_text(&chats, 6).unwrap();
        assert_eq!(title, "4 messages arrived while you were offline.");
        assert_eq!(
            body, "Ana (3) · Bo",
            "one line per conversation, not per message"
        );
    }

    #[test]
    fn a_single_recovered_message_reads_as_sentences_not_a_count() {
        let _lang = crate::i18n::set_lang_for_tests(crate::i18n::Lang::En);
        let (title, body) = recovered_text(&[recovered("Ana", 1, 10)], 6).unwrap();
        assert_eq!(title, "One message arrived while you were offline.");
        assert_eq!(body, "Ana");
    }

    #[test]
    fn a_long_recovery_is_cut_off_with_a_remainder() {
        let _lang = crate::i18n::set_lang_for_tests(crate::i18n::Lang::En);
        let chats = [
            recovered("Ana", 1, 50),
            recovered("Bo", 1, 40),
            recovered("Cy", 1, 30),
            recovered("Di", 1, 20),
        ];
        let (_, body) = recovered_text(&chats, 2).unwrap();
        assert_eq!(body, "Ana · Bo and 2 more chats");
    }

    #[test]
    fn recovery_totals_include_chats_beyond_the_detail_cap() {
        let _lang = crate::i18n::set_lang_for_tests(crate::i18n::Lang::En);
        let chats = [recovered("Ana", 2, 50), recovered("Bo", 1, 40)];
        let (title, body) = recovered_text_with_overflow(&chats, 1, 10, 12).unwrap();
        assert_eq!(title, "15 messages arrived while you were offline.");
        assert_eq!(body, "Ana (2) and 11 more chats");
    }

    #[test]
    fn nothing_recovered_raises_nothing() {
        assert!(recovered_text(&[], 6).is_none());
        assert!(recovered_text(&[recovered("Ana", 0, 10)], 6).is_none());
    }

    #[test]
    fn a_recovery_does_not_borrow_the_live_arrival_suppressions() {
        // A recovered message is old by definition. The "you are looking at the
        // window" rules must not drop it; quiet hours and a locked app still do.
        let mut s = crate::settings::Settings {
            notifications: true,
            notify_when_focused: false,
            notify_active_chat: false,
            quiet_hours: false,
            ..Default::default()
        };
        // Anchor the quiet window around the current minute so this assertion
        // does not depend on the clock.
        {
            use chrono::Timelike;
            let now = chrono::Local::now();
            let minute = now.hour() * 60 + now.minute();
            let next = (minute + 1) % 1440;
            s.quiet_start = format!("{:02}:{:02}", minute / 60, minute % 60);
            s.quiet_end = format!("{:02}:{:02}", next / 60, next % 60);
        }
        assert_eq!(
            suppression(&s, true, true, true, Source::Recovered, Some(false)),
            None,
            "a focused window must not swallow the summary of what it missed"
        );
        // The same settings DO silence a live arrival, which is the whole point.
        assert_eq!(
            suppression(&s, true, true, true, Source::Page, None),
            Some("foreground_disabled")
        );
        s.quiet_hours = true;
        assert_eq!(
            suppression(&s, true, true, true, Source::Recovered, Some(false)),
            Some("quiet_hours")
        );
        s.quiet_hours = false;
        assert_eq!(
            suppression(&s, false, false, false, Source::Recovered, None),
            Some("locked")
        );
        s.notifications = false;
        assert_eq!(
            suppression(&s, true, false, false, Source::Recovered, None),
            Some("notifications_disabled")
        );
    }
    #[test]
    fn lock_generation_invalidates_queued_work_across_unlocks() {
        let recent = Recent::default();
        let queued = recent.epoch();
        recent.generation.fetch_add(1, Ordering::SeqCst);
        assert_ne!(queued, recent.epoch());
        recent.record("wa-a", "queued", Source::Page, "pending", None);
        recent.cancel_pending("wa-a", "queued", "event");
        let record = &recent.records()[0];
        assert_eq!(record.status, "suppressed");
        assert_eq!(record.reason.as_deref(), Some("locked"));
    }
}
