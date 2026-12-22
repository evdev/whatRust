//! Per-session WASAPI mute fallback, adapted from minSolo (MIT).
//!
//! Only active sessions that were not already muted are changed. Handles stay
//! in the worker's COM apartment and are unmuted on cancellation or shutdown.

use super::{CommandResult, Source, Target};
use crate::media_interruption::mute_journal::Journal;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};
use windows::core::{Interface, GUID, PWSTR};
use windows::Win32::Foundation::{CloseHandle, S_OK};
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{
    eRender, AudioSessionStateActive, AudioSessionStateExpired, IAudioSessionControl2,
    IAudioSessionManager2, IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator,
    DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};

const PREFIX: &str = "wasapi-mute:";
const MUTE_CONTEXT: GUID = GUID::from_u128(0x51ca6865_7ac5_42b4_a143_6a79de18db84);

struct Record {
    identity: String,
    device: String,
    process_id: u32,
    path: String,
    control: IAudioSessionControl2,
    volume: ISimpleAudioVolume,
    owned: bool,
}

pub(super) struct MuteControl {
    records: HashMap<i32, Record>,
    next_id: i32,
    journal: Journal,
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

fn journal_file() -> Option<PathBuf> {
    let base = std::env::var_os("LOCALAPPDATA")?;
    Some(
        PathBuf::from(base)
            .join("whatRust")
            .join("muted-sessions.json"),
    )
}

impl Default for MuteControl {
    fn default() -> Self {
        Self {
            records: HashMap::new(),
            next_id: 0,
            journal: Journal::open(journal_file(), now_secs()),
        }
    }
}

fn eligible_path(pid: u32, path: &str) -> bool {
    let name = path.rsplit(['\\', '/']).next().unwrap_or_default();
    pid != 0
        && pid != std::process::id()
        && !name.is_empty()
        && !name.eq_ignore_ascii_case("whatrust.exe")
        && !name.eq_ignore_ascii_case("msedgewebview2.exe")
        && !name.eq_ignore_ascii_case("audiodg.exe")
        && !name.eq_ignore_ascii_case("svchost.exe")
        && !crate::media_interruption::is_call_app(name)
}

fn process_path(pid: u32) -> Option<String> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()? };
    let mut buffer = vec![0u16; 32768];
    let mut length = buffer.len() as u32;
    let result = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buffer.as_mut_ptr()),
            &mut length,
        )
    };
    let _ = unsafe { CloseHandle(process) };
    result.ok()?;
    Some(String::from_utf16_lossy(&buffer[..length as usize]).to_ascii_lowercase())
}

unsafe fn owned_string(value: PWSTR) -> Option<String> {
    if value.is_null() {
        return None;
    }
    let text = unsafe { value.to_string().ok() };
    unsafe { CoTaskMemFree(Some(value.0.cast())) };
    text
}

impl MuteControl {
    pub fn owns(target: &Target) -> bool {
        target.client_bundle.starts_with(PREFIX)
    }

    /// A mute from an earlier run is still waiting for its app to reappear.
    pub fn has_unrecovered(&self) -> bool {
        !self.journal.is_empty()
    }

    fn owns_key(&self, device: &str, path: &str) -> bool {
        self.records
            .values()
            .any(|record| record.owned && record.device == device && record.path == path)
    }

    /// Drop the journal entry once no live session still holds this app's mute.
    /// An expired session cannot prove the persisted mute was cleared.
    fn settle(&mut self, id: i32) {
        let Some(record) = self.records.get(&id) else {
            return;
        };
        if unsafe { record.control.GetState() }.ok() != Some(AudioSessionStateExpired)
            && !self.owns_key(&record.device, &record.path)
        {
            self.journal.remove(&record.device, &record.path);
        }
    }

    pub fn list(&mut self) -> Vec<Source> {
        let mut seen = HashSet::new();
        let mut sources = Vec::new();
        let result = unsafe {
            CoCreateInstance::<_, IMMDeviceEnumerator>(&MMDeviceEnumerator, None, CLSCTX_ALL)
        };
        if let Ok(enumerator) = result {
            if let Ok(devices) =
                unsafe { enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) }
            {
                let count = unsafe { devices.GetCount() }.unwrap_or(0);
                for index in 0..count {
                    let Ok(device) = (unsafe { devices.Item(index) }) else {
                        continue;
                    };
                    let Some(device_id) =
                        (unsafe { device.GetId().ok().and_then(|id| owned_string(id)) })
                    else {
                        continue;
                    };
                    let Ok(manager) =
                        (unsafe { device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) })
                    else {
                        continue;
                    };
                    let Ok(sessions) = (unsafe { manager.GetSessionEnumerator() }) else {
                        continue;
                    };
                    let count = unsafe { sessions.GetCount() }.unwrap_or(0);
                    for index in 0..count {
                        let Ok(session) = (unsafe { sessions.GetSession(index) }) else {
                            continue;
                        };
                        let Ok(control) = session.cast::<IAudioSessionControl2>() else {
                            continue;
                        };
                        if unsafe { control.IsSystemSoundsSession() } == S_OK {
                            continue;
                        }
                        let Ok(pid) = (unsafe { control.GetProcessId() }) else {
                            continue;
                        };
                        let Some(path) = process_path(pid) else {
                            continue;
                        };
                        if !eligible_path(pid, &path) {
                            continue;
                        }
                        let Ok(volume) = session.cast::<ISimpleAudioVolume>() else {
                            continue;
                        };
                        let Some(instance) = (unsafe {
                            control
                                .GetSessionInstanceIdentifier()
                                .ok()
                                .and_then(|id| owned_string(id))
                        }) else {
                            continue;
                        };
                        let identity = format!("{device_id}:{instance}");
                        let id = self
                            .records
                            .iter()
                            .find_map(|(id, record)| {
                                (record.identity == identity
                                    && record.process_id == pid
                                    && record.path == path)
                                    .then_some(*id)
                            })
                            .unwrap_or_else(|| {
                                self.next_id = self.next_id.saturating_add(1);
                                self.next_id
                            });
                        // Undo a mute left behind by a run that was killed.
                        if self.journal.contains(&device_id, &path)
                            && !self.owns_key(&device_id, &path)
                            && unsafe { control.GetState() }.ok() != Some(AudioSessionStateExpired)
                            && unsafe { volume.GetMute() }.is_ok_and(|muted| {
                                !muted.as_bool()
                                    || unsafe { volume.SetMute(false, &MUTE_CONTEXT) }.is_ok()
                            })
                        {
                            self.journal.remove(&device_id, &path);
                        }
                        let muted = unsafe { volume.GetMute() }
                            .map(|v| v.as_bool())
                            .unwrap_or(true);
                        // If the user has unmuted the session, stop claiming it.
                        let was_owned = self.records.get(&id).is_some_and(|record| record.owned);
                        let owned = muted && was_owned;
                        let active =
                            unsafe { control.GetState() }.ok() == Some(AudioSessionStateActive);
                        let state = if owned && muted {
                            "Paused"
                        } else if active && !muted {
                            "Playing"
                        } else {
                            "Other"
                        };
                        seen.insert(id);
                        self.records.insert(
                            id,
                            Record {
                                identity,
                                device: device_id.clone(),
                                process_id: pid,
                                path: path.clone(),
                                control,
                                volume,
                                owned,
                            },
                        );
                        if was_owned && !owned {
                            self.settle(id);
                        }
                        sources.push(Source {
                            pid: id,
                            client_bundle: Some(format!("{PREFIX}{id}")),
                            app_bundle: Some(path),
                            state: state.into(),
                            title: None,
                        });
                    }
                }
            }
        }
        // Keep handles we own even when an endpoint disappears, so cleanup can
        // still try to undo the mute on the original session.
        self.records
            .retain(|id, record| seen.contains(id) || record.owned);
        for (id, record) in self
            .records
            .iter()
            .filter(|(id, record)| record.owned && !seen.contains(id))
        {
            sources.push(Source {
                pid: *id,
                client_bundle: Some(format!("{PREFIX}{id}")),
                app_bundle: Some(record.path.clone()),
                state: "Paused".into(),
                title: None,
            });
        }
        sources
    }

    pub fn command(&mut self, pause: bool, target: &Target) -> CommandResult {
        let journal = &mut self.journal;
        let mut release = false;
        let success = self.records.get_mut(&target.pid).is_some_and(|record| {
            if target.client_bundle != format!("{PREFIX}{}", target.pid) {
                return false;
            }
            if pause {
                if record.owned
                    || unsafe { record.control.GetState() }.ok() != Some(AudioSessionStateActive)
                    || unsafe { record.volume.GetMute() }
                        .map(|v| v.as_bool())
                        .unwrap_or(true)
                {
                    return false;
                }
                // A session can remain active after a successful pause. If a
                // meter is available, do not mute a currently silent session.
                if let Ok(meter) = record.control.cast::<IAudioMeterInformation>() {
                    if unsafe { meter.GetPeakValue() }.is_ok_and(|peak| peak <= 0.00001) {
                        return false;
                    }
                }
                if !journal.add(&record.device, &record.path, now_secs()) {
                    return false;
                }
                if unsafe { record.volume.SetMute(true, &MUTE_CONTEXT) }.is_ok() {
                    record.owned = true;
                    true
                } else {
                    release = true;
                    false
                }
            } else if record.owned {
                let ok = match unsafe { record.volume.GetMute() } {
                    Ok(muted) if !muted.as_bool() => true,
                    Ok(_) => unsafe { record.volume.SetMute(false, &MUTE_CONTEXT) }.is_ok(),
                    Err(_) => false,
                };
                if ok {
                    record.owned = false;
                    release = true;
                }
                // A failed unmute keeps `owned` so this control is tried again
                // on the next resume, cancel, or shutdown instead of leaving the
                // session muted for the rest of the session.
                ok
            } else {
                false
            }
        });
        if release {
            self.settle(target.pid);
        }
        CommandResult {
            pid: target.pid,
            outcome: if success { "done" } else { "skipped" }.into(),
            state: success.then(|| if pause { "Paused" } else { "Playing" }.into()),
        }
    }
}

impl Drop for MuteControl {
    fn drop(&mut self) {
        let mut released = Vec::new();
        for (id, record) in self.records.iter_mut().filter(|(_, record)| record.owned) {
            if unsafe { record.volume.GetMute() }.is_ok_and(|muted| {
                !muted.as_bool() || unsafe { record.volume.SetMute(false, &MUTE_CONTEXT) }.is_ok()
            }) {
                record.owned = false;
                released.push(*id);
            }
        }
        for id in released {
            self.settle(id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn excludes_own_app_shared_webview_and_system_processes() {
        assert!(!eligible_path(0, "music.exe"));
        assert!(!eligible_path(4, r"C:\\apps\\whatRust.exe"));
        assert!(!eligible_path(4, r"C:\\apps\\msedgewebview2.exe"));
        assert!(!eligible_path(4, r"C:\\Windows\\System32\\svchost.exe"));
        assert!(!eligible_path(4, r"C:\\apps\\zoom.exe"));
        assert!(eligible_path(4, r"C:\\apps\\spotify.exe"));
    }
}
