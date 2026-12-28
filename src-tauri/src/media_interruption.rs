//! State for coordinating WhatsApp media with other applications.
//!
//! This module does not execute operating-system commands. Keeping state changes
//! separate allows platform adapters to report asynchronous pause results safely.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(windows, test))]
mod mute_journal;
#[cfg(windows)]
mod windows;
#[cfg(any(target_os = "macos", windows))]
mod worker;

/// A paused voice note keeps other apps quiet only this long, in case the user
/// meant to carry on listening.
const PAUSED_HOLD: Duration = Duration::from_secs(5 * 60);

/// Muting a call would hide the other person, so the output fallback leaves
/// recognised call apps alone. Takes a macOS bundle ID or a Windows file name.
#[cfg(any(target_os = "macos", windows, test))]
fn is_call_app(identity: &str) -> bool {
    const CALL_APPS: &[&str] = &[
        "us.zoom.xos",
        "com.microsoft.teams",
        "com.microsoft.teams2",
        "com.apple.facetime",
        "com.hnc.discord",
        "com.tinyspeck.slackmacgap",
        "com.cisco.webexmeetingsapp",
        "cisco-systems.spark",
        "com.skype.skype",
        "net.whatsapp.whatsapp",
        "org.whispersystems.signal-desktop",
        "ru.keepcoder.telegram",
        "zoom.exe",
        "teams.exe",
        "ms-teams.exe",
        "discord.exe",
        "slack.exe",
        "webex.exe",
        "ciscocollabhost.exe",
        "atmgr.exe",
        "skype.exe",
        "lync.exe",
        "whatsapp.exe",
        "signal.exe",
        "telegram.exe",
    ];
    CALL_APPS
        .iter()
        .any(|app| identity.eq_ignore_ascii_case(app))
}

#[cfg(any(windows, test))]
fn media_manager_retry_due(
    last_failure: Option<std::time::Instant>,
    now: std::time::Instant,
) -> bool {
    last_failure.is_none_or(|failed| {
        now.saturating_duration_since(failed) >= std::time::Duration::from_secs(15)
    })
}

#[cfg(test)]
#[test]
fn media_manager_retries_after_a_transient_failure() {
    use std::time::{Duration, Instant};
    let now = Instant::now();
    assert!(media_manager_retry_due(None, now));
    assert!(!media_manager_retry_due(
        Some(now),
        now + Duration::from_secs(14)
    ));
    assert!(media_manager_retry_due(
        Some(now),
        now + Duration::from_secs(15)
    ));
    assert!(!media_manager_retry_due(
        Some(now),
        now - Duration::from_secs(1)
    ));
}

/// Accept only lifecycle signals from known WhatsApp and local media views.
/// The page never supplies a player identity or a system transport command.
#[tauri::command]
pub(crate) fn media_interruption_event(
    window: tauri::Webview,
    app: tauri::AppHandle,
    event: String,
    id: String,
) -> Result<(), String> {
    let label = window.label();
    let local_media = (label.starts_with("mention-")
        || label.starts_with("video-popout-notification-"))
        && window
            .url()
            .is_ok_and(|url| crate::integration::local_url(&url));
    if crate::integration::remote(&window).is_err() && !local_media {
        return Err("forbidden".into());
    }
    if !valid_source_id(label, &id) {
        return Err("invalid media source".into());
    }
    if !matches!(event.as_str(), "begin" | "end" | "pause" | "abandon") {
        return Err("invalid media event".into());
    }
    if event == "pause" && !matches!(id.as_str(), "voice" | "news") {
        return Err("invalid media event".into());
    }
    if id == "view" && event != "abandon" {
        return Err("invalid media event".into());
    }
    #[cfg(any(target_os = "macos", windows))]
    let cancel_epoch = worker::cancel_epoch();
    if !crate::settings::load(&app).pause_external_media {
        cancel_pending();
        return Ok(());
    }
    if let Err(error) = crate::lock::require_unlocked(&app) {
        cancel_pending();
        return Err(error);
    }
    #[cfg(any(target_os = "macos", windows))]
    {
        let source = Source {
            view: label.to_owned(),
            id,
        };
        match event.as_str() {
            "begin" => worker::send_begin(source, cancel_epoch),
            "end" => worker::send(worker::Event::End(source)),
            "pause" => worker::send(worker::Event::PauseVoice(source)),
            _ => worker::send(worker::Event::AbandonView(source.view)),
        };
    }
    Ok(())
}

fn valid_source_id(label: &str, id: &str) -> bool {
    if label.starts_with("wa-") {
        return matches!(id, "voice" | "video" | "news" | "view");
    }
    if label.starts_with("mention-") {
        return id == "voice"
            || id.strip_prefix("video-").is_some_and(|serial| {
                !serial.is_empty()
                    && serial.len() <= 20
                    && serial.bytes().all(|b| b.is_ascii_digit())
            });
    }
    label.starts_with("video-popout-notification-") && id == "video"
}

pub(crate) fn cancel_pending() {
    #[cfg(any(target_os = "macos", windows))]
    worker::send(worker::Event::Cancel);
}

/// Release other apps' mutes left over from a run that was killed. Only Windows
/// keeps a mute after the process that set it exits.
pub(crate) fn recover_mutes() {
    #[cfg(windows)]
    worker::send_recover();
}

pub(crate) fn abandon_view(label: &str) {
    #[cfg(any(target_os = "macos", windows))]
    worker::send(worker::Event::AbandonView(label.to_owned()));
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = label;
}

pub(crate) fn close_popup_view(label: &str) {
    if SHUTTING_DOWN.load(Ordering::Relaxed) {
        return;
    }
    #[cfg(any(target_os = "macos", windows))]
    worker::send(worker::Event::ClosePopup(label.to_owned()));
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = label;
}

pub(crate) fn close_video_view(label: &str) {
    if SHUTTING_DOWN.load(Ordering::Relaxed) {
        return;
    }
    #[cfg(any(target_os = "macos", windows))]
    worker::send(worker::Event::End(Source {
        view: label.to_owned(),
        id: "video".into(),
    }));
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = label;
}

pub(crate) fn transfer_video_view(previous_view: &str, id: &str, next_view: &str) {
    #[cfg(any(target_os = "macos", windows))]
    worker::send(worker::Event::Transfer(
        Source {
            view: previous_view.to_owned(),
            id: id.to_owned(),
        },
        Source {
            view: next_view.to_owned(),
            id: "video".into(),
        },
    ));
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = (previous_view, id, next_view);
}

pub(crate) fn shutdown() {
    // A normal quit reaches this twice; only the first call has work to wait for.
    let first = !SHUTTING_DOWN.swap(true, Ordering::Relaxed);
    #[cfg(any(target_os = "macos", windows))]
    if first {
        worker::shutdown();
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    let _ = first;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct Generation(u64);

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct Source {
    pub view: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct Player(pub String);

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Effect {
    SnapshotAndPause(Generation),
    Resume {
        generation: Generation,
        players: Vec<Player>,
    },
}

#[derive(Default)]
struct Interruption {
    sources: HashSet<Source>,
    paused_voices: HashMap<Source, Instant>,
    pending: HashSet<Player>,
    paused: HashSet<Player>,
    snapshot_complete: bool,
    ended: bool,
    cancelled: bool,
}

#[derive(Default)]
pub(crate) struct Coordinator {
    next_generation: u64,
    current: Option<Generation>,
    generations: HashMap<Generation, Interruption>,
}

impl Coordinator {
    pub fn begin(&mut self, source: Source) -> Option<Effect> {
        if let Some(generation) = self.current {
            let state = self.generations.get_mut(&generation)?;
            if matches!(source.id.as_str(), "voice" | "video" | "news")
                || source.id.starts_with("video-")
            {
                // Newly played WhatsApp media takes over from paused notes,
                // including notes in another account or notification window.
                // Playing notes and video viewers remain independently active.
                for (previous, _) in state.paused_voices.drain() {
                    state.sources.remove(&previous);
                }
            }
            state.sources.insert(source);
            return None;
        }
        self.next_generation += 1;
        let generation = Generation(self.next_generation);
        let mut interruption = Interruption::default();
        interruption.sources.insert(source);
        self.generations.insert(generation, interruption);
        self.current = Some(generation);
        Some(Effect::SnapshotAndPause(generation))
    }

    /// Transfer an interruption without a gap while WhatsApp advances media.
    pub fn replace(&mut self, previous: &Source, next: Source) -> bool {
        let Some(generation) = self.current else {
            return false;
        };
        let Some(interruption) = self.generations.get_mut(&generation) else {
            return false;
        };
        if !interruption.sources.remove(previous) {
            return false;
        }
        interruption.sources.insert(next);
        true
    }

    fn active(&self, generation: Generation) -> bool {
        self.current == Some(generation)
            && self
                .generations
                .get(&generation)
                .is_some_and(|state| !state.cancelled)
    }

    /// Remove a closed view while preserving interruptions in other views.
    /// Return the effects to run only when the final source was abandoned and
    /// cancellation must also release any platform-owned mutes and play back
    /// the players this interruption paused.
    fn abandon_view(&mut self, view: &str) -> Option<Vec<Effect>> {
        let state = self
            .current
            .and_then(|generation| self.generations.get_mut(&generation))?;
        let previous = state.sources.len();
        state.sources.retain(|source| source.view != view);
        state.paused_voices.retain(|source, _| source.view != view);
        if state.sources.len() == previous || !state.sources.is_empty() {
            return None;
        }
        Some(self.cancel())
    }
    fn contains(&self, source: &Source) -> bool {
        self.current
            .and_then(|generation| self.generations.get(&generation))
            .is_some_and(|state| state.sources.contains(source))
    }

    /// A manual pause holds the interruption until another voice starts or
    /// this same note eventually ends, or until the hold expires.
    fn pause_voice(&mut self, source: &Source, now: Instant) {
        if !matches!(source.id.as_str(), "voice" | "news") {
            return;
        }
        if let Some(state) = self
            .current
            .and_then(|generation| self.generations.get_mut(&generation))
        {
            if state.sources.contains(source) {
                state.paused_voices.insert(source.clone(), now);
            }
        }
    }

    /// When the oldest paused hold runs out.
    fn paused_deadline(&self) -> Option<Instant> {
        let state = self.generations.get(&self.current?)?;
        state
            .paused_voices
            .values()
            .min()
            .map(|paused| *paused + PAUSED_HOLD)
    }

    /// End voice notes that stayed paused too long, as if they had finished.
    fn expire_paused(&mut self, now: Instant) -> Vec<Effect> {
        let Some(state) = self
            .current
            .and_then(|generation| self.generations.get(&generation))
        else {
            return Vec::new();
        };
        let expired: Vec<Source> = state
            .paused_voices
            .iter()
            .filter(|(_, paused)| now.saturating_duration_since(**paused) >= PAUSED_HOLD)
            .map(|(source, _)| source.clone())
            .collect();
        expired.iter().flat_map(|source| self.end(source)).collect()
    }

    fn video_sources(&self, view: &str) -> Vec<Source> {
        self.current
            .and_then(|generation| self.generations.get(&generation))
            .map(|state| {
                state
                    .sources
                    .iter()
                    .filter(|source| {
                        source.view == view
                            && (source.id == "video" || source.id.starts_with("video-"))
                    })
                    .cloned()
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Called once after the platform has enumerated the original players.
    pub fn snapshot(&mut self, generation: Generation, players: Vec<Player>) -> Vec<Effect> {
        let Some(interruption) = self.generations.get_mut(&generation) else {
            return Vec::new();
        };
        if interruption.snapshot_complete {
            return Vec::new();
        }
        interruption.snapshot_complete = true;
        if !interruption.cancelled {
            interruption.pending.extend(players);
        }
        self.finish_if_ready(generation)
    }

    /// Add a second, slower platform scan only while its interruption is active.
    #[cfg(target_os = "macos")]
    fn add_pending(&mut self, generation: Generation, players: &[Player]) -> bool {
        if !self.active(generation) {
            return false;
        }
        if let Some(interruption) = self.generations.get_mut(&generation) {
            interruption.pending.extend(players.iter().cloned());
            return true;
        }
        false
    }

    /// A successful late pause is still accounted for after the message ends.
    pub fn pause_result(
        &mut self,
        generation: Generation,
        player: Player,
        succeeded: bool,
    ) -> Vec<Effect> {
        let Some(interruption) = self.generations.get_mut(&generation) else {
            return Vec::new();
        };
        if !interruption.pending.remove(&player) {
            return Vec::new();
        }
        if succeeded && !interruption.cancelled {
            interruption.paused.insert(player);
        }
        self.finish_if_ready(generation)
    }

    pub fn end(&mut self, source: &Source) -> Vec<Effect> {
        let Some(generation) = self.current else {
            return Vec::new();
        };
        let Some(interruption) = self.generations.get_mut(&generation) else {
            return Vec::new();
        };
        if !interruption.sources.remove(source) || !interruption.sources.is_empty() {
            interruption.paused_voices.remove(source);
            return Vec::new();
        }
        interruption.paused_voices.remove(source);
        interruption.ended = true;
        self.current = None;
        self.finish_if_ready(generation)
    }

    /// An abandoned view, disabled setting, or app exit must not leave other
    /// apps paused. Every player this interruption paused is handed back as a
    /// resume effect; the worker plays them before the helper is dropped.
    pub fn cancel(&mut self) -> Vec<Effect> {
        self.current = None;
        let mut paused = Vec::new();
        for interruption in self.generations.values_mut() {
            interruption.cancelled = true;
            interruption.ended = true;
            paused.extend(interruption.paused.drain());
        }
        self.generations
            .retain(|_, state| !state.pending.is_empty());
        if paused.is_empty() {
            return Vec::new();
        }
        // The generation is only a tag here; resume does not need a live one.
        vec![Effect::Resume {
            generation: Generation(0),
            players: paused,
        }]
    }

    fn finish_if_ready(&mut self, generation: Generation) -> Vec<Effect> {
        let Some(interruption) = self.generations.get(&generation) else {
            return Vec::new();
        };
        if !interruption.ended
            || !interruption.snapshot_complete
            || !interruption.pending.is_empty()
        {
            return Vec::new();
        }
        // A newer interruption owns the same system players. Wait until it ends
        // before releasing any successfully paused players from this one.
        if self.current.is_some() && !interruption.cancelled {
            return Vec::new();
        }
        let Some(interruption) = self.generations.remove(&generation) else {
            return Vec::new();
        };
        let mut effects = Vec::new();
        if !interruption.cancelled && !interruption.paused.is_empty() {
            effects.push(Effect::Resume {
                generation,
                players: interruption.paused.into_iter().collect(),
            });
        }
        if self.current.is_none() {
            let ready: Vec<_> = self.generations.keys().copied().collect();
            for old in ready {
                effects.extend(self.finish_if_ready(old));
            }
        }
        effects
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn older_settings_enable_media_interruption_by_default() {
        let settings: crate::settings::Settings = serde_json::from_str("{}").unwrap();
        assert!(settings.pause_external_media);
        let settings: crate::settings::Settings =
            serde_json::from_str(r#"{"pause_external_media":false}"#).unwrap();
        assert!(!settings.pause_external_media);
    }

    #[test]
    fn media_views_may_only_report_their_expected_sources() {
        assert!(valid_source_id("wa-default", "voice"));
        assert!(valid_source_id("wa-default", "video"));
        assert!(valid_source_id("wa-default", "news"));
        assert!(!valid_source_id("mention-1", "news"));
        assert!(!valid_source_id("wa-default", "video-99"));
        assert!(valid_source_id("mention-1", "video-99"));
        assert!(!valid_source_id("mention-1", "video-unbounded"));
        assert!(!valid_source_id("mention-1", "video-123456789012345678901"));
        assert!(valid_source_id("video-popout-notification-1", "video"));
        assert!(!valid_source_id("settings", "voice"));
    }

    fn source(id: &str) -> Source {
        Source {
            view: "account".into(),
            id: id.into(),
        }
    }
    fn player(id: &str) -> Player {
        Player(id.into())
    }
    fn start(c: &mut Coordinator, id: &str) -> Generation {
        match c.begin(source(id)).unwrap() {
            Effect::SnapshotAndPause(g) => g,
            _ => unreachable!(),
        }
    }

    #[test]
    fn overlap_waits_for_both_sources_and_only_resumes_successes() {
        let mut c = Coordinator::default();
        let g = start(&mut c, "voice");
        c.snapshot(g, vec![player("music"), player("browser")]);
        c.pause_result(g, player("music"), true);
        c.pause_result(g, player("browser"), false);
        assert_eq!(c.begin(source("video")), None);
        assert!(c.end(&source("voice")).is_empty());
        assert_eq!(
            c.end(&source("video")),
            vec![Effect::Resume {
                generation: g,
                players: vec![player("music")]
            }]
        );
        assert!(c.end(&source("video")).is_empty());
    }

    #[test]
    fn abandoning_one_view_keeps_other_views_interrupted() {
        let mut c = Coordinator::default();
        let voice = Source {
            view: "account-one".into(),
            id: "voice".into(),
        };
        let video = Source {
            view: "account-two".into(),
            id: "video".into(),
        };
        let Effect::SnapshotAndPause(generation) = c.begin(voice).unwrap() else {
            unreachable!()
        };
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        assert!(c.begin(video.clone()).is_none());
        assert!(c.abandon_view("account-one").is_none());
        assert_eq!(
            c.end(&video),
            vec![Effect::Resume {
                generation,
                players: vec![player("music")]
            }]
        );
    }

    #[test]
    fn a_voice_left_paused_eventually_releases_other_apps() {
        let mut c = Coordinator::default();
        let generation = start(&mut c, "voice");
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        assert_eq!(c.paused_deadline(), None);
        let paused = Instant::now();
        c.pause_voice(&source("voice"), paused);
        assert_eq!(c.paused_deadline(), Some(paused + PAUSED_HOLD));
        assert!(c
            .expire_paused(paused + PAUSED_HOLD - Duration::from_secs(1))
            .is_empty());
        assert_eq!(
            c.expire_paused(paused + PAUSED_HOLD),
            vec![Effect::Resume {
                generation,
                players: vec![player("music")],
            }]
        );
        assert_eq!(c.paused_deadline(), None);

        // Playing the note again before the deadline clears the hold.
        let generation = start(&mut c, "voice");
        c.pause_voice(&source("voice"), paused);
        c.begin(source("voice"));
        assert_eq!(c.paused_deadline(), None);
        assert!(c.expire_paused(paused + PAUSED_HOLD).is_empty());
        assert!(c.active(generation));
    }

    #[test]
    fn call_apps_are_recognised_on_both_platforms() {
        assert!(is_call_app("us.zoom.xos"));
        assert!(is_call_app("MS-Teams.exe"));
        assert!(!is_call_app("com.spotify.client"));
    }

    #[test]
    fn paused_voice_hands_off_to_another_account_without_resuming_early() {
        let mut c = Coordinator::default();
        let first = Source {
            view: "account-one".into(),
            id: "voice".into(),
        };
        let second = Source {
            view: "account-two".into(),
            id: "voice".into(),
        };
        let Effect::SnapshotAndPause(generation) = c.begin(first.clone()).unwrap() else {
            unreachable!()
        };
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        c.pause_voice(&first, Instant::now());
        assert!(c.contains(&first));
        assert!(c.begin(second.clone()).is_none());
        assert!(!c.contains(&first));
        assert!(c.end(&first).is_empty());
        assert_eq!(
            c.end(&second),
            vec![Effect::Resume {
                generation,
                players: vec![player("music")],
            }]
        );
    }

    #[test]
    fn paused_voice_hands_off_to_video_until_the_viewer_closes() {
        for video_id in ["video", "video-17"] {
            let mut c = Coordinator::default();
            let first = Source {
                view: "account-one".into(),
                id: "voice".into(),
            };
            let video = Source {
                view: "account-two".into(),
                id: video_id.into(),
            };
            let Effect::SnapshotAndPause(generation) = c.begin(first.clone()).unwrap() else {
                unreachable!()
            };
            c.snapshot(generation, vec![player("music")]);
            c.pause_result(generation, player("music"), true);
            c.pause_voice(&first, Instant::now());
            assert!(c.begin(video.clone()).is_none());
            assert!(!c.contains(&first));
            assert!(c.contains(&video));
            assert!(c.end(&first).is_empty());
            assert_eq!(
                c.end(&video),
                vec![Effect::Resume {
                    generation,
                    players: vec![player("music")],
                }]
            );
        }
    }

    #[test]
    fn independently_playing_voices_and_video_all_hold_the_interruption() {
        let mut c = Coordinator::default();
        let first = Source {
            view: "account-one".into(),
            id: "voice".into(),
        };
        let second = Source {
            view: "account-two".into(),
            id: "voice".into(),
        };
        let video = Source {
            view: "account-one".into(),
            id: "video".into(),
        };
        let Effect::SnapshotAndPause(generation) = c.begin(first.clone()).unwrap() else {
            unreachable!()
        };
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        c.begin(second.clone());
        c.begin(video.clone());
        assert!(c.end(&second).is_empty());
        assert!(c.end(&first).is_empty());
        assert_eq!(
            c.end(&video),
            vec![Effect::Resume {
                generation,
                players: vec![player("music")],
            }]
        );
    }

    #[test]
    fn resuming_the_same_voice_clears_its_paused_handoff_state() {
        let mut c = Coordinator::default();
        let first = source("voice");
        let other = Source {
            view: "other".into(),
            id: "voice".into(),
        };
        let generation = start(&mut c, "voice");
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        c.pause_voice(&first, Instant::now());
        c.begin(first.clone());
        c.begin(other.clone());
        assert!(c.end(&other).is_empty());
        assert_eq!(
            c.end(&first),
            vec![Effect::Resume {
                generation,
                players: vec![player("music")],
            }]
        );
    }

    #[test]
    fn abandoning_the_only_view_resumes_what_it_paused() {
        let mut c = Coordinator::default();
        let generation = start(&mut c, "voice");
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        // The abandoned view must not leave the other app paused.
        let effects = c.abandon_view("account").unwrap();
        assert!(matches!(
            effects.as_slice(),
            [Effect::Resume { players, .. }] if players == &vec![player("music")]
        ));
        assert!(c.end(&source("voice")).is_empty());
    }

    #[test]
    fn turning_the_feature_off_resumes_what_it_paused() {
        let mut c = Coordinator::default();
        let generation = start(&mut c, "voice");
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        // Settings save and lock both cancel; neither may strand a pause.
        let effects = c.cancel();
        assert!(matches!(
            effects.as_slice(),
            [Effect::Resume { players, .. }] if players == &vec![player("music")]
        ));
        assert!(
            c.cancel().is_empty(),
            "a second cancel has nothing left to resume"
        );
    }

    #[test]
    fn pause_finishing_after_message_end_is_resumed() {
        let mut c = Coordinator::default();
        let g = start(&mut c, "voice");
        c.snapshot(g, vec![player("music")]);
        assert!(c.end(&source("voice")).is_empty());
        assert_eq!(
            c.pause_result(g, player("music"), true),
            vec![Effect::Resume {
                generation: g,
                players: vec![player("music")]
            }]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_late_browser_scan_only_joins_a_live_interruption() {
        let mut c = Coordinator::default();
        let generation = start(&mut c, "voice");
        c.snapshot(generation, vec![]);
        assert!(c.add_pending(generation, &[player("browser")]));
        assert!(c.end(&source("voice")).is_empty());
        assert_eq!(
            c.pause_result(generation, player("browser"), true),
            vec![Effect::Resume {
                generation,
                players: vec![player("browser")]
            }]
        );
        assert!(!c.add_pending(generation, &[player("late")]));
    }

    #[test]
    fn disabling_cancels_even_in_flight_pause() {
        let mut c = Coordinator::default();
        let g = start(&mut c, "voice");
        c.snapshot(g, vec![player("music")]);
        c.cancel();
        assert!(c.pause_result(g, player("music"), true).is_empty());
    }

    #[test]
    fn replay_is_idempotent_until_disabling_then_starts_a_fresh_interruption() {
        let mut c = Coordinator::default();
        let first = start(&mut c, "voice");
        c.snapshot(first, vec![player("music")]);
        c.pause_result(first, player("music"), true);
        assert_eq!(c.begin(source("voice")), None);
        c.cancel();
        let next = start(&mut c, "voice");
        assert_ne!(first, next);
        c.snapshot(next, vec![player("music")]);
        c.pause_result(next, player("music"), true);
        assert_eq!(
            c.end(&source("voice")),
            vec![Effect::Resume {
                generation: next,
                players: vec![player("music")],
            }]
        );
    }

    #[test]
    fn older_pause_result_waits_for_new_interruption() {
        let mut c = Coordinator::default();
        let a = start(&mut c, "first");
        c.snapshot(a, vec![player("music")]);
        c.end(&source("first"));
        let b = start(&mut c, "second");
        c.snapshot(b, vec![]);
        assert!(c.pause_result(a, player("music"), true).is_empty());
        assert_eq!(
            c.end(&source("second")),
            vec![Effect::Resume {
                generation: a,
                players: vec![player("music")]
            }]
        );
    }

    #[test]
    fn replacing_voice_does_not_resume_until_new_message_finishes() {
        let mut c = Coordinator::default();
        let generation = start(&mut c, "first");
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        assert!(c.replace(&source("first"), source("second")));
        assert!(c.end(&source("first")).is_empty());
        assert_eq!(
            c.end(&source("second")),
            vec![Effect::Resume {
                generation,
                players: vec![player("music")],
            }]
        );
    }

    #[test]
    fn moving_a_video_to_a_popout_transfers_the_active_interruption() {
        let mut c = Coordinator::default();
        let inline = Source {
            view: "mention-1".into(),
            id: "video-1".into(),
        };
        let popout = Source {
            view: "video-popout-notification-1".into(),
            id: "video".into(),
        };
        let generation = match c.begin(inline.clone()).unwrap() {
            Effect::SnapshotAndPause(generation) => generation,
            _ => unreachable!(),
        };
        c.snapshot(generation, vec![player("music")]);
        c.pause_result(generation, player("music"), true);
        assert!(c.replace(&inline, popout.clone()));
        assert!(c.end(&inline).is_empty());
        assert_eq!(
            c.end(&popout),
            vec![Effect::Resume {
                generation,
                players: vec![player("music")]
            }]
        );
    }
}
