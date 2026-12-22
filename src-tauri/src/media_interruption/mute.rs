//! Per-app output fallback, adapted from minSolo (MIT).
//!
//! Core Audio process taps discard the audio they read; no samples are saved.
//! Handles are owned by the worker and releasing one restores its app's output.

use super::{CommandResult, Source, Target};
use serde::Deserialize;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};

const PREFIX: &str = "audio-mute:";

unsafe extern "C" {
    fn wr_audio_mute_candidates() -> *mut c_char;
    fn wr_audio_mute_create(pid: i32, bundle: *const c_char) -> *mut c_void;
    fn wr_audio_mute_destroy(handle: *mut c_void);
    fn free(ptr: *mut c_void);
}

#[derive(Deserialize)]
struct Candidate {
    pid: i32,
    bundle: String,
}

impl Candidate {
    fn source(self) -> Option<Source> {
        if self.pid <= 0
            || self.bundle.is_empty()
            || self.bundle.starts_with("com.karem.whatrust")
            || crate::media_interruption::is_call_app(&self.bundle)
        {
            return None;
        }
        Some(Source {
            pid: self.pid,
            client_bundle: Some(format!("{PREFIX}{}", self.bundle)),
            app_bundle: Some(self.bundle),
            app_name: None,
            state: "Playing".into(),
            title: None,
        })
    }
}

pub(super) fn candidates() -> Vec<Source> {
    // The native function returns a malloc-owned JSON string without audio data.
    let ptr = unsafe { wr_audio_mute_candidates() };
    if ptr.is_null() {
        return Vec::new();
    }
    let items = unsafe { serde_json::from_slice::<Vec<Candidate>>(CStr::from_ptr(ptr).to_bytes()) }
        .unwrap_or_default();
    unsafe { free(ptr.cast()) };
    items.into_iter().filter_map(Candidate::source).collect()
}

struct Handle(*mut c_void);

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { wr_audio_mute_destroy(self.0) };
    }
}

#[derive(Default)]
pub(super) struct MuteControl {
    handles: HashMap<Target, Handle>,
}

impl MuteControl {
    pub fn owns(target: &Target) -> bool {
        target.client_bundle.starts_with(PREFIX)
    }

    pub fn sources(&self) -> Vec<Source> {
        self.handles
            .keys()
            .map(|target| Source {
                pid: target.pid,
                client_bundle: Some(target.client_bundle.clone()),
                app_bundle: target.client_bundle.strip_prefix(PREFIX).map(str::to_owned),
                app_name: None,
                state: "Paused".into(),
                title: None,
            })
            .collect()
    }

    pub fn command(&mut self, pause: bool, target: &Target) -> CommandResult {
        let success = if pause {
            if self.handles.contains_key(target) {
                false
            } else if let Some(bundle) = target.client_bundle.strip_prefix(PREFIX) {
                CString::new(bundle).ok().is_some_and(|bundle| {
                    let handle = unsafe { wr_audio_mute_create(target.pid, bundle.as_ptr()) };
                    if handle.is_null() {
                        false
                    } else {
                        self.handles.insert(target.clone(), Handle(handle));
                        true
                    }
                })
            } else {
                false
            }
        } else {
            self.handles.remove(target).is_some()
        };
        CommandResult {
            pid: target.pid,
            outcome: if success { "done" } else { "skipped" }.into(),
            state: success.then(|| if pause { "Paused" } else { "Playing" }.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_identified_external_apps_become_mute_candidates() {
        assert!(Candidate {
            pid: 0,
            bundle: "com.example.player".into()
        }
        .source()
        .is_none());
        assert!(Candidate {
            pid: 1,
            bundle: "com.karem.whatrust".into()
        }
        .source()
        .is_none());
        assert!(Candidate {
            pid: 1,
            bundle: "us.zoom.xos".into()
        }
        .source()
        .is_none());
        let source = Candidate {
            pid: 42,
            bundle: "com.example.player".into(),
        }
        .source()
        .unwrap();
        assert!(MuteControl::owns(&source.target().unwrap()));
    }

    #[test]
    #[ignore = "requires Flow Beta to be playing audio on the local Mac"]
    fn live_flow_output_is_an_identified_candidate() {
        let sources = candidates();
        assert!(sources.iter().any(|source| {
            source.app_bundle.as_deref() == Some("io.github.aedev.flow.desktop.beta")
        }));
        assert!(sources.iter().all(|source| {
            !source
                .app_bundle
                .as_deref()
                .is_some_and(|bundle| bundle.starts_with("com.karem.whatrust"))
        }));
    }
}
