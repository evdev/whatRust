//! Windows System Media Transport Controls adapter.
//!
//! Sessions stay on the media worker's COM apartment. Their local identifiers
//! are ephemeral and cannot be supplied by the WhatsApp page.
//! Session identity is adapted from rightkit-media-control 0.1.3. Its MIT
//! license is in vendor/rightkit-media-control/LICENSE-MIT.
use std::collections::HashMap;
use std::time::{Duration, Instant};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as SessionManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
};
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_MULTITHREADED};
use windows_future::{AsyncStatus, IAsyncOperation};

#[path = "windows_mute.rs"]
mod mute;

pub(super) fn is_mute_target(target: &Target) -> bool {
    mute::MuteControl::owns(target)
}

enum AsyncResult<T> {
    Completed(T),
    Failed,
    TimedOut,
}

/// Do not let a player that never completes an asynchronous WinRT request
/// prevent later interruptions or cancellation from reaching the worker.
fn await_result<T: windows::core::RuntimeType + 'static>(
    operation: &IAsyncOperation<T>,
    timeout: Duration,
) -> AsyncResult<T> {
    let deadline = Instant::now() + timeout;
    loop {
        match operation.Status() {
            Ok(AsyncStatus::Completed) => {
                return operation
                    .GetResults()
                    .map_or(AsyncResult::Failed, AsyncResult::Completed)
            }
            Ok(AsyncStatus::Started) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            Ok(AsyncStatus::Started) => {
                let _ = operation.Cancel();
                return AsyncResult::TimedOut;
            }
            _ => return AsyncResult::Failed,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Target {
    pub pid: i32,
    pub client_bundle: String,
}

#[derive(Debug)]
pub(super) struct Source {
    pub pid: i32,
    pub client_bundle: Option<String>,
    pub app_bundle: Option<String>,
    pub state: String,
    pub title: Option<String>,
}

impl Source {
    pub fn target(&self) -> Option<Target> {
        let client = self.client_bundle.as_deref()?;
        if self.pid <= 0 || client.is_empty() {
            return None;
        }
        Some(Target {
            pid: self.pid,
            client_bundle: client.to_owned(),
        })
    }

    pub fn eligible(&self) -> bool {
        let client = self
            .client_bundle
            .as_deref()
            .unwrap_or_default()
            .to_ascii_lowercase();
        self.state == "Playing"
            && self.target().is_some()
            && !client.contains("whatrust")
            && !client.contains("msedgewebview2")
    }
}

#[derive(Debug)]
pub(super) struct CommandResult {
    pub pid: i32,
    pub outcome: String,
    pub state: Option<String>,
}

pub(super) struct Helper {
    manager: Option<SessionManager>,
    manager_failure: Option<Instant>,
    sessions: HashMap<i32, (String, Session)>,
    /// A pause whose effect had not landed when it was reported. It stays owned
    /// so a short note cannot resume before the session is actually paused.
    pending_pauses: std::collections::HashSet<i32>,
    next_id: i32,
    muted_sessions: mute::MuteControl,
    // This is dropped after the COM session objects on the same worker thread.
    _apartment: ComApartment,
}

struct ComApartment;

impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn state(session: &Session) -> Option<&'static str> {
    match session.GetPlaybackInfo().ok()?.PlaybackStatus().ok()? {
        PlaybackStatus::Playing => Some("Playing"),
        PlaybackStatus::Paused => Some("Paused"),
        _ => Some("Other"),
    }
}

// COM requires IUnknown to identify an object consistently across interfaces.
// Keep the manager and session alive while using this value as an identity.
fn com_identity(session: &Session) -> Option<usize> {
    use windows::core::Interface;
    let unknown = session.cast::<windows::core::IUnknown>().ok()?;
    Some(unknown.as_raw() as usize)
}

impl Helper {
    pub fn start() -> Result<Self, String> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }.map_err(|e| e.to_string())?;
        let apartment = ComApartment;
        Ok(Self {
            manager: None,
            manager_failure: None,
            sessions: HashMap::new(),
            pending_pauses: std::collections::HashSet::new(),
            next_id: 0,
            muted_sessions: mute::MuteControl::default(),
            _apartment: apartment,
        })
    }

    /// Release mutes that an earlier, killed run could not.
    pub fn recover_mutes(&mut self) {
        if self.muted_sessions.has_unrecovered() {
            let _ = self.muted_sessions.list();
        }
    }

    pub fn list(&mut self) -> Result<Vec<Source>, String> {
        if self.manager.is_none()
            && super::media_manager_retry_due(self.manager_failure, Instant::now())
        {
            self.manager = SessionManager::RequestAsync().ok().and_then(|operation| {
                match await_result(&operation, Duration::from_secs(3)) {
                    AsyncResult::Completed(manager) => Some(manager),
                    _ => None,
                }
            });
            self.manager_failure = self.manager.is_none().then(Instant::now);
        }
        let items = match self.manager.as_ref().map(|manager| manager.GetSessions()) {
            Some(Ok(items)) => Some(items),
            Some(Err(_)) => {
                self.manager = None;
                self.manager_failure = Some(Instant::now());
                None
            }
            None => None,
        };
        let mut live = HashMap::new();
        let mut sources = Vec::new();
        if let Some(items) = items {
            for index in 0..items.Size().unwrap_or(0) {
                let Ok(session) = items.GetAt(index) else {
                    continue;
                };
                let client = match session.SourceAppUserModelId() {
                    Ok(value) if !value.is_empty() => value.to_string_lossy(),
                    _ => continue,
                };
                let Some(identity) = com_identity(&session) else {
                    continue;
                };
                let id = self
                    .sessions
                    .iter()
                    .find_map(|(id, (old_client, old_session))| {
                        (old_client == &client && com_identity(old_session) == Some(identity))
                            .then_some(*id)
                    })
                    .unwrap_or_else(|| {
                        self.next_id = self.next_id.saturating_add(1);
                        self.next_id
                    });
                let title = session
                    .TryGetMediaPropertiesAsync()
                    .ok()
                    .and_then(|operation| {
                        match await_result(&operation, Duration::from_millis(500)) {
                            AsyncResult::Completed(properties) => Some(properties),
                            _ => None,
                        }
                    })
                    .and_then(|properties| properties.Title().ok())
                    .map(|value| value.to_string_lossy());
                let current = state(&session).unwrap_or("Other").to_owned();
                sources.push(Source {
                    pid: id,
                    client_bundle: Some(client.clone()),
                    app_bundle: Some(client.to_ascii_lowercase()),
                    state: current,
                    title,
                });
                live.insert(id, (client, session));
            }
            self.sessions = live;
        }
        sources.extend(self.muted_sessions.list());
        Ok(sources)
    }

    // Re-query the original session handles rather than replacing them with
    // objects returned by a second GetSessions call. WinRT does not promise
    // that separate enumerations return the same COM wrapper identities.
    pub fn list_for_targets(&mut self, targets: &[Target]) -> Result<Vec<Source>, String> {
        // A pause reported as pending is re-checked here. Once the session is
        // actually paused it is reported normally; until then it is reported as
        // paused too, so restore owns it and plays it back instead of leaving a
        // late pause with no owner.
        let pending: Vec<i32> = self
            .pending_pauses
            .iter()
            .copied()
            .filter(|pid| {
                targets
                    .iter()
                    .any(|target| target.pid == *pid && !mute::MuteControl::owns(target))
            })
            .collect();
        for pid in &pending {
            if let Some((_, session)) = self.sessions.get(pid) {
                if state(session) == Some("Paused") {
                    self.pending_pauses.remove(pid);
                }
            } else {
                self.pending_pauses.remove(pid);
            }
        }
        let mut sources = Vec::new();
        for target in targets
            .iter()
            .filter(|target| !mute::MuteControl::owns(target))
        {
            let Some((client, session)) = self.sessions.get(&target.pid) else {
                continue;
            };
            if client != &target.client_bundle {
                continue;
            }
            let title = session
                .TryGetMediaPropertiesAsync()
                .ok()
                .and_then(
                    |operation| match await_result(&operation, Duration::from_millis(500)) {
                        AsyncResult::Completed(properties) => properties.Title().ok(),
                        _ => None,
                    },
                )
                .map(|value| value.to_string_lossy());
            let pending_pause = self.pending_pauses.contains(&target.pid);
            sources.push(Source {
                pid: target.pid,
                client_bundle: Some(client.clone()),
                app_bundle: Some(client.to_ascii_lowercase()),
                state: if pending_pause {
                    "Paused".into()
                } else {
                    state(session).unwrap_or("Other").to_owned()
                },
                title,
            });
        }
        sources.extend(self.muted_sessions.list());
        Ok(sources)
    }

    pub fn command(
        &mut self,
        pause: bool,
        targets: &[Target],
    ) -> Result<Vec<CommandResult>, String> {
        let mut results = Vec::with_capacity(targets.len());
        for target in targets {
            if mute::MuteControl::owns(target) {
                results.push(self.muted_sessions.command(pause, target));
                continue;
            }
            let Some((client, session)) = self.sessions.get(&target.pid) else {
                results.push(CommandResult {
                    pid: target.pid,
                    outcome: "notFound".into(),
                    state: None,
                });
                continue;
            };
            if client != &target.client_bundle {
                results.push(CommandResult {
                    pid: target.pid,
                    outcome: "notFound".into(),
                    state: None,
                });
                continue;
            }
            let expected_before = if pause { "Playing" } else { "Paused" };
            let expected_after = if pause { "Paused" } else { "Playing" };
            // A session whose pause had not landed yet is still owned by this
            // interruption, so it is played back even though it reads Playing.
            let still_owned = self.pending_pauses.contains(&target.pid);
            if state(session) != Some(expected_before) && (pause || !still_owned) {
                results.push(CommandResult {
                    pid: target.pid,
                    outcome: "skipped".into(),
                    state: state(session).map(str::to_owned),
                });
                continue;
            }
            let operation = if pause {
                session.TryPauseAsync()
            } else {
                session.TryPlayAsync()
            };
            let attempt = match operation {
                Ok(operation) => await_result(&operation, Duration::from_secs(2)),
                Err(_) => AsyncResult::Failed,
            };
            let attempted = matches!(attempt, AsyncResult::Completed(true));
            let deadline = Instant::now() + Duration::from_secs(2);
            while attempted && state(session) != Some(expected_after) && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            let after = state(session);
            if pause && attempted && after != Some(expected_after) {
                self.pending_pauses.insert(target.pid);
            }
            if !pause {
                // A played-back session is no longer owned, whether or not the
                // play had landed when this call returned.
                self.pending_pauses.remove(&target.pid);
            }
            results.push(CommandResult {
                pid: target.pid,
                outcome: if attempted && after == Some(expected_after) {
                    "done"
                } else if attempted || matches!(attempt, AsyncResult::TimedOut) {
                    // The accepted request might take effect after the initial
                    // status check. Reconcile the same session at restore time.
                    "pending"
                } else {
                    "noStateChange"
                }
                .into(),
                state: after.map(str::to_owned),
            });
        }
        Ok(results)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excludes_whatrust_and_webview_sessions() {
        let mut source = Source {
            pid: 1,
            client_bundle: Some(r"C:\Program Files\whatRust\whatRust.exe".into()),
            app_bundle: None,
            state: "Playing".into(),
            title: None,
        };
        assert!(!source.eligible());
        source.client_bundle = Some("Microsoft.MSEdgeWebView2".into());
        assert!(!source.eligible());
        source.client_bundle = Some("SpotifyAB.SpotifyMusic_zpdnekdrzrea0!Spotify".into());
        assert!(source.eligible());
        source.state = "Paused".into();
        assert!(!source.eligible());
    }
}
