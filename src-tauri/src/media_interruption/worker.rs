//! Serializes WhatsApp lifecycle events and platform media commands on a worker.

#[cfg(target_os = "macos")]
use super::macos as platform;
#[cfg(windows)]
use super::windows as platform;
use super::{Coordinator, Effect, Generation, Player, Source};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

#[derive(Debug)]
pub(super) enum Event {
    End(Source),
    PauseVoice(Source),
    Transfer(Source, Source),
    AbandonView(String),
    ClosePopup(String),
    Cancel,
}

enum Message {
    Event(Event),
    Begin(Source, u64),
    Snapshot(Generation),
    #[cfg(target_os = "macos")]
    BrowserSnapshot(Generation, Vec<Player>),
    Pause(Generation, Player),
    /// Play back whatever is waiting in the worker's list of owed resumes.
    Resume,
    #[cfg(windows)]
    Recover,
    Shutdown(Sender<()>),
}

static SENDER: OnceLock<Sender<Message>> = OnceLock::new();
static CANCEL_EPOCH: AtomicU64 = AtomicU64::new(0);
// Serialize epoch changes with enqueueing so a new begin cannot overtake a cancel.
static EVENT_GATE: Mutex<()> = Mutex::new(());
// A begin can arrive while the worker is blocked in a platform call. Track it
// before enqueueing so an older resume does not race ahead of the new source.
static PENDING_BEGINS: AtomicU64 = AtomicU64::new(0);

pub(super) fn cancel_epoch() -> u64 {
    CANCEL_EPOCH.load(Ordering::SeqCst)
}

fn sender() -> &'static Sender<Message> {
    SENDER.get_or_init(|| {
        let (tx, rx) = mpsc::channel();
        let worker_tx = tx.clone();
        std::thread::Builder::new()
            .name("media-interruption".into())
            .spawn(move || run(rx, worker_tx))
            .expect("failed to start media interruption worker");
        tx
    })
}

pub(super) fn send_begin(source: Source, epoch: u64) {
    let _gate = EVENT_GATE.lock().unwrap_or_else(|err| err.into_inner());
    if epoch != cancel_epoch() || super::SHUTTING_DOWN.load(Ordering::Relaxed) {
        return;
    }
    PENDING_BEGINS.fetch_add(1, Ordering::SeqCst);
    if sender().send(Message::Begin(source, epoch)).is_err() {
        PENDING_BEGINS.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(super) fn send(event: Event) {
    if matches!(event, Event::Cancel) {
        let _gate = EVENT_GATE.lock().unwrap_or_else(|err| err.into_inner());
        CANCEL_EPOCH.fetch_add(1, Ordering::SeqCst);
        if let Some(sender) = SENDER.get() {
            let _ = sender.send(Message::Event(event));
        }
    } else if let Some(sender) = SENDER.get() {
        let _ = sender.send(Message::Event(event));
    }
}

#[cfg(windows)]
pub(super) fn send_recover() {
    let _ = sender().send(Message::Recover);
}

fn begin_if_current(
    coordinator: &mut Coordinator,
    source: Source,
    captured: u64,
    current: u64,
) -> Option<Effect> {
    (captured == current)
        .then(|| coordinator.begin(source))
        .flatten()
}

/// Wait for temporary platform mutes to be released before the app exits.
///
/// One in-flight platform listing can take longer than the old 10 second cap
/// (a macOS MediaRemote list is up to 8 seconds per call and needs several),
/// and quitting without the worker finishing leaves Windows sessions and
/// browser tabs muted. The wait is bounded but long enough for one call.
pub(super) fn shutdown() {
    let (done, receiver) = mpsc::channel();
    let sent = {
        let _gate = EVENT_GATE.lock().unwrap_or_else(|err| err.into_inner());
        CANCEL_EPOCH.fetch_add(1, Ordering::SeqCst);
        SENDER
            .get()
            .is_some_and(|sender| sender.send(Message::Shutdown(done)).is_ok())
    };
    if sent {
        let _ = receiver.recv_timeout(std::time::Duration::from_secs(45));
    }
}

/// Players that are due to be played back. They stay here, not inside a queued
/// message, so a cancel or shutdown that overtakes the message still has them.
type Owed = Vec<(Generation, Vec<Player>)>;

fn schedule(sender: &Sender<Message>, owed: &mut Owed, effects: Vec<Effect>) {
    for effect in effects {
        let message = match effect {
            Effect::SnapshotAndPause(generation) => Message::Snapshot(generation),
            Effect::Resume {
                generation,
                players,
            } => {
                owed.push((generation, players));
                Message::Resume
            }
        };
        let _ = sender.send(message);
    }
}

/// Retry owed resumes once no interruption is holding them back.
fn flush_owed(sender: &Sender<Message>, coordinator: &Coordinator, owed: &Owed) {
    if coordinator.current.is_none() && !owed.is_empty() {
        let _ = sender.send(Message::Resume);
    }
}

/// Play back everything still paused: what a cancel released and what was
/// already owed.
fn restore_all(
    helper: &mut Option<platform::Helper>,
    targets: &mut TargetRecords,
    owed: &mut Owed,
    effects: Vec<Effect>,
) {
    let mut players: Vec<Player> = owed.drain(..).flat_map(|(_, players)| players).collect();
    for effect in effects {
        if let Effect::Resume {
            players: released, ..
        } = effect
        {
            players.extend(released);
        }
    }
    resume_players(helper, targets, players);
}

#[cfg(not(target_os = "macos"))]
fn list_sources(helper: &mut Option<platform::Helper>) -> Option<Vec<platform::Source>> {
    match helper.as_mut()?.list() {
        Ok(sources) => Some(sources),
        Err(_) => {
            *helper = None;
            None
        }
    }
}

#[cfg(target_os = "macos")]
fn list_primary_sources(helper: &mut Option<platform::Helper>) -> Option<Vec<platform::Source>> {
    match helper.as_mut()?.list_primary() {
        Ok(sources) => Some(sources),
        Err(_) => {
            *helper = None;
            None
        }
    }
}

fn list_target_sources(
    helper: &mut Option<platform::Helper>,
    targets: &[platform::Target],
) -> Option<Vec<platform::Source>> {
    match helper.as_mut()?.list_for_targets(targets) {
        Ok(sources) => Some(sources),
        Err(_) => {
            *helper = None;
            None
        }
    }
}

fn command(
    helper: &mut Option<platform::Helper>,
    pause: bool,
    target: &platform::Target,
) -> Option<platform::CommandResult> {
    match helper
        .as_mut()?
        .command(pause, std::slice::from_ref(target))
    {
        Ok(results) => results.into_iter().next(),
        Err(_) => {
            *helper = None;
            None
        }
    }
}

/// Play back the players this interruption paused.
///
/// A player is only played once the platform still reports it as the same
/// paused session, so a session the user resumed in the meantime is left
/// alone. A listing that fails proves nothing, so the player is still played:
/// dropping it there would leave the app paused forever. A title that could not
/// be read is not treated as a different track.
fn resume_players(
    helper: &mut Option<platform::Helper>,
    targets: &mut TargetRecords,
    players: Vec<Player>,
) {
    if players.is_empty() {
        return;
    }
    // A cancel resume carries no generation of its own, so look each player up
    // by its own record instead of assuming one generation for the batch.
    let records: Vec<((Generation, Player), platform::Target, Option<String>)> = players
        .iter()
        .filter_map(|player| {
            targets
                .iter()
                .find(|entry| &(entry.0).1 == player)
                .map(|(key, (target, title, _))| (key.clone(), target.clone(), title.clone()))
        })
        .collect();
    if records.is_empty() {
        return;
    }
    let sought: Vec<_> = records
        .iter()
        .map(|(_, target, _)| target.clone())
        .collect();
    let current = list_target_sources(helper, &sought);
    for (key, target, title) in records {
        targets.remove(&key);
        let still_paused = current.as_ref().is_none_or(|sources| {
            sources.iter().any(|source| {
                source.target().as_ref() == Some(&target)
                    && source.state == "Paused"
                    && (source.title == title || source.title.is_none() || title.is_none())
            })
        });
        if still_paused {
            let _ = command(helper, false, &target);
        }
    }
}

// A late pause can still need restoration, but it must not suppress the mute
// fallback until the platform has confirmed that playback actually stopped.
fn pause_outcome(expected_pid: i32, result: Option<platform::CommandResult>) -> (bool, bool) {
    let Some(result) = result.filter(|result| result.pid == expected_pid) else {
        return (false, false);
    };
    let confirmed = result.outcome == "done" && result.state.as_deref() == Some("Paused");
    (confirmed || result.outcome == "pending", confirmed)
}

#[derive(Default)]
struct PauseCoverage(HashMap<(Generation, String), bool>);

type TargetRecords =
    HashMap<(Generation, Player), (platform::Target, Option<String>, Option<String>)>;

impl PauseCoverage {
    fn record(&mut self, generation: Generation, bundle: String, confirmed: bool) {
        self.0
            .entry((generation, bundle))
            .and_modify(|all_confirmed| *all_confirmed &= confirmed)
            .or_insert(confirmed);
    }

    fn all_paused(&self, generation: Generation, bundle: &str) -> bool {
        self.0.get(&(generation, bundle.to_owned())) == Some(&true)
    }
}

fn run(receiver: Receiver<Message>, sender: Sender<Message>) {
    let mut coordinator = Coordinator::default();
    let mut helper: Option<platform::Helper> = None;
    let mut targets = TargetRecords::new();
    let mut coverage = PauseCoverage::default();
    let mut owed = Owed::new();
    let mut applied_cancel_epoch = CANCEL_EPOCH.load(Ordering::SeqCst);
    loop {
        let message = match coordinator.paused_deadline() {
            Some(deadline) => {
                match receiver.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(message) => message,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        let effects = coordinator.expire_paused(Instant::now());
                        schedule(&sender, &mut owed, effects);
                        flush_owed(&sender, &coordinator, &owed);
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            }
            None => match receiver.recv() {
                Ok(message) => message,
                Err(_) => break,
            },
        };
        match message {
            Message::Shutdown(done) => {
                // Play back anything this interruption paused before the helper
                // is dropped, so quitting never leaves another app paused. The
                // target records identify what to play, so they are only
                // cleared after the resume has used them.
                let effects = coordinator.cancel();
                restore_all(&mut helper, &mut targets, &mut owed, effects);
                targets.clear();
                coverage.0.clear();
                drop(helper.take());
                let _ = done.send(());
                break;
            }
            Message::Begin(source, captured) => {
                if let Some(effect) =
                    begin_if_current(&mut coordinator, source, captured, cancel_epoch())
                {
                    schedule(&sender, &mut owed, vec![effect]);
                }
                PENDING_BEGINS.fetch_sub(1, Ordering::SeqCst);
                if PENDING_BEGINS.load(Ordering::SeqCst) == 0 {
                    flush_owed(&sender, &coordinator, &owed);
                }
            }
            Message::Event(Event::Transfer(previous, next)) => {
                coordinator.replace(&previous, next);
            }
            Message::Event(Event::PauseVoice(source)) => {
                coordinator.pause_voice(&source, Instant::now());
            }
            Message::Event(Event::End(source)) => {
                schedule(&sender, &mut owed, coordinator.end(&source));
                flush_owed(&sender, &coordinator, &owed);
            }
            Message::Event(Event::Cancel) => {
                applied_cancel_epoch = CANCEL_EPOCH.load(Ordering::SeqCst);
                let effects = coordinator.cancel();
                coverage.0.clear();
                // Resume with the helper that made the pauses. Its browser
                // records and mute handles are what identify those sessions;
                // dropping it first would silently skip them.
                restore_all(&mut helper, &mut targets, &mut owed, effects);
                targets.clear();
                // Dropping the helper now releases any mute or tap this
                // interruption still owned.
                helper = None;
            }
            Message::Event(Event::AbandonView(view)) => {
                if let Some(effects) = coordinator.abandon_view(&view) {
                    coverage.0.clear();
                    restore_all(&mut helper, &mut targets, &mut owed, effects);
                    targets.clear();
                    helper = None;
                }
            }
            Message::Event(Event::ClosePopup(view)) => {
                let voice = Source {
                    view: view.clone(),
                    id: "voice".into(),
                };
                // A closed popup's voice note has ended, so it resumes other
                // media like any other end. Abandoning it would leave the
                // paused player paused with no owner.
                if coordinator.contains(&voice) {
                    schedule(&sender, &mut owed, coordinator.end(&voice));
                } else {
                    for video in coordinator.video_sources(&view) {
                        schedule(&sender, &mut owed, coordinator.end(&video));
                    }
                }
                flush_owed(&sender, &coordinator, &owed);
            }
            Message::Snapshot(generation) => {
                if !coordinator.active(generation) || cancel_epoch() != applied_cancel_epoch {
                    let effects = coordinator.snapshot(generation, Vec::new());
                    schedule(&sender, &mut owed, effects);
                    continue;
                }
                if helper.is_none() {
                    helper = platform::Helper::start().ok();
                }
                #[cfg(target_os = "macos")]
                let sources = list_primary_sources(&mut helper).unwrap_or_default();
                #[cfg(not(target_os = "macos"))]
                let sources = list_sources(&mut helper).unwrap_or_default();
                #[cfg(target_os = "macos")]
                if let Some(helper) = helper.as_mut() {
                    helper.start_browser_scan();
                }
                let mut players = Vec::new();
                let mut fallback = Vec::new();
                #[cfg(target_os = "macos")]
                let mut browser_fallback = Vec::new();
                for source in sources.into_iter().filter(|source| source.eligible()) {
                    if let Some(target) = source.target() {
                        // The token is internal and contains no media metadata.
                        let player = Player(format!("{}:{}", target.pid, target.client_bundle));
                        if platform::is_mute_target(&target) {
                            fallback.push(player.clone());
                            #[cfg(target_os = "macos")]
                            if source
                                .app_bundle
                                .as_deref()
                                .is_some_and(platform::is_browser_bundle)
                            {
                                browser_fallback.push(player.clone());
                            }
                        }
                        let app_bundle = source.app_bundle.clone();
                        targets.insert(
                            (generation, player.clone()),
                            (target, source.title, app_bundle),
                        );
                        players.push(player);
                    }
                }
                let effects = coordinator.snapshot(generation, players.clone());
                schedule(&sender, &mut owed, effects);
                for player in players {
                    if fallback.contains(&player) {
                        continue;
                    }
                    let _ = sender.send(Message::Pause(generation, player));
                }
                #[cfg(target_os = "macos")]
                {
                    for player in fallback {
                        if !browser_fallback.contains(&player) {
                            let _ = sender.send(Message::Pause(generation, player));
                        }
                    }
                    let _ = sender.send(Message::BrowserSnapshot(generation, browser_fallback));
                }
                #[cfg(windows)]
                for player in fallback {
                    let _ = sender.send(Message::Pause(generation, player));
                }
            }
            #[cfg(target_os = "macos")]
            Message::BrowserSnapshot(generation, fallback) => {
                if coordinator.active(generation)
                    && CANCEL_EPOCH.load(Ordering::SeqCst) == applied_cancel_epoch
                {
                    let sources = helper
                        .as_mut()
                        .map(|h| h.finish_browser_scan())
                        .unwrap_or_default();
                    let mut players = Vec::new();
                    for source in sources.into_iter().filter(|source| source.eligible()) {
                        if let Some(target) = source.target() {
                            let player = Player(format!("{}:{}", target.pid, target.client_bundle));
                            targets.insert(
                                (generation, player.clone()),
                                (target, source.title, source.app_bundle),
                            );
                            players.push(player);
                        }
                    }
                    if coordinator.add_pending(generation, &players) {
                        for player in players {
                            let _ = sender.send(Message::Pause(generation, player));
                        }
                    }
                }
                for player in fallback {
                    let _ = sender.send(Message::Pause(generation, player));
                }
            }
            Message::Pause(generation, player) => {
                let mut observed_bundle = None;
                let succeeded = if coordinator.active(generation)
                    && CANCEL_EPOCH.load(Ordering::SeqCst) == applied_cancel_epoch
                {
                    match targets.get(&(generation, player.clone())) {
                        Some((target, _, bundle)) => {
                            let already_handled = platform::is_mute_target(target)
                                && bundle
                                    .as_ref()
                                    .is_some_and(|bundle| coverage.all_paused(generation, bundle));
                            let result = if already_handled {
                                None
                            } else {
                                command(&mut helper, true, target)
                            };
                            let (succeeded, confirmed) = pause_outcome(target.pid, result);
                            if !platform::is_mute_target(target) {
                                observed_bundle = bundle.clone().map(|bundle| (bundle, confirmed));
                            }
                            succeeded
                        }
                        None => false,
                    }
                } else {
                    false
                };
                if let Some((bundle, confirmed)) = observed_bundle {
                    coverage.record(generation, bundle, confirmed);
                }
                if !succeeded {
                    targets.remove(&(generation, player.clone()));
                }
                let effects = coordinator.pause_result(generation, player, succeeded);
                schedule(&sender, &mut owed, effects);
            }
            Message::Resume => {
                // A stale epoch means a cancel is queued and will play these.
                if CANCEL_EPOCH.load(Ordering::SeqCst) != applied_cancel_epoch
                    || coordinator.current.is_some()
                    || PENDING_BEGINS.load(Ordering::SeqCst) != 0
                {
                    continue;
                }
                for (generation, players) in std::mem::take(&mut owed) {
                    resume_players(&mut helper, &mut targets, players);
                    coverage.0.retain(|(item, _), _| *item != generation);
                }
            }
            #[cfg(windows)]
            Message::Recover => match helper.as_mut() {
                Some(helper) => helper.recover_mutes(),
                None => {
                    if let Ok(mut helper) = platform::Helper::start() {
                        helper.recover_mutes();
                    }
                }
            },
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_cancel_that_overtakes_a_queued_resume_still_plays_it_back() {
        let (sender, _receiver) = mpsc::channel();
        let mut owed = Owed::new();
        let player = Player("7:com.example.player".into());
        schedule(
            &sender,
            &mut owed,
            vec![Effect::Resume {
                generation: Generation(3),
                players: vec![player.clone()],
            }],
        );
        let mut targets = TargetRecords::new();
        let target = platform::Target {
            pid: 7,
            client_bundle: "com.example.player".into(),
        };
        targets.insert((Generation(3), player), (target, None, None));
        restore_all(&mut None, &mut targets, &mut owed, Vec::new());
        assert!(owed.is_empty());
        assert!(targets.is_empty());
    }

    #[test]
    fn cancelled_playback_events_cannot_start_a_new_interruption() {
        let mut coordinator = Coordinator::default();
        let source = Source {
            view: "wa-default".into(),
            id: "voice".into(),
        };
        assert!(begin_if_current(&mut coordinator, source.clone(), 1, 2).is_none());
        assert!(coordinator.current.is_none());
        assert!(matches!(
            begin_if_current(&mut coordinator, source.clone(), 2, 2),
            Some(Effect::SnapshotAndPause(_))
        ));
        let stale_video = Source {
            view: "wa-other".into(),
            id: "video".into(),
        };
        assert!(begin_if_current(&mut coordinator, stale_video.clone(), 2, 3).is_none());
        assert!(coordinator.contains(&source));
        assert!(!coordinator.contains(&stale_video));
    }

    #[test]
    fn pending_pause_is_owned_but_does_not_suppress_mute_fallback() {
        let result = platform::CommandResult {
            pid: 42,
            outcome: "pending".into(),
            state: Some("Playing".into()),
        };
        assert_eq!(pause_outcome(42, Some(result)), (true, false));
        let result = platform::CommandResult {
            pid: 42,
            outcome: "done".into(),
            state: Some("Paused".into()),
        };
        assert_eq!(pause_outcome(42, Some(result)), (true, true));
        assert_eq!(pause_outcome(43, None), (false, false));
    }

    #[test]
    fn a_failed_session_keeps_its_apps_mute_fallback_available() {
        let mut coverage = PauseCoverage::default();
        let generation = Generation(1);
        coverage.record(generation, "example.player".into(), true);
        assert!(coverage.all_paused(generation, "example.player"));
        coverage.record(generation, "example.player".into(), false);
        assert!(!coverage.all_paused(generation, "example.player"));
        assert!(!coverage.all_paused(Generation(2), "example.player"));
    }

    #[test]
    fn a_cancel_resume_finds_its_targets_by_player_not_by_generation() {
        // A cancel resume carries Generation(0), which no record has. It must
        // still locate the paused player, or the pause is never played back.
        let mut targets = TargetRecords::new();
        let target = platform::Target {
            pid: 7,
            client_bundle: "com.example.player".into(),
        };
        targets.insert(
            (Generation(3), Player("7:com.example.player".into())),
            (target, None, None),
        );
        // Without a helper nothing can be listed or played, but the record must
        // be consumed rather than left behind as an owned pause.
        let mut helper = None;
        resume_players(
            &mut helper,
            &mut targets,
            vec![Player("7:com.example.player".into())],
        );
        assert!(
            targets.is_empty(),
            "the player's record is used, not skipped"
        );
    }

    #[test]
    #[ignore = "requires Apple Music to be playing on the local Mac"]
    fn live_worker_pauses_and_resumes_the_same_music_session() {
        let mut observer = platform::Helper::start().expect("start observer");
        let initial = observer.list().expect("list sessions");
        let music = initial
            .iter()
            .find(|source| {
                source.client_bundle.as_deref() == Some("com.apple.Music")
                    && source.state == "Playing"
            })
            .expect("start Apple Music playback before running this test");
        let target = music.target().expect("Music session identity");
        let title = music.title.clone();
        let source = Source {
            view: "media-test".into(),
            id: "voice".into(),
        };

        fn await_state(
            observer: &mut platform::Helper,
            target: &platform::Target,
            title: &Option<String>,
            expected: &str,
        ) {
            let deadline = Instant::now() + Duration::from_secs(15);
            loop {
                let matched = observer
                    .list()
                    .expect("list sessions")
                    .iter()
                    .any(|session| {
                        session.target().as_ref() == Some(target)
                            && session.title == *title
                            && session.state == expected
                    });
                if matched {
                    return;
                }
                assert!(Instant::now() < deadline, "Music did not reach {expected}");
                std::thread::sleep(Duration::from_millis(100));
            }
        }

        send_begin(source.clone(), cancel_epoch());
        await_state(&mut observer, &target, &title, "Paused");
        send(Event::End(source));
        await_state(&mut observer, &target, &title, "Playing");
    }
}
