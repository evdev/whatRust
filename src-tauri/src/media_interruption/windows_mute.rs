//! Per-session WASAPI mute fallback, adapted from minSolo (MIT).
//!
//! Only active sessions that were not already muted are changed. Handles stay
//! in the worker's COM apartment and are unmuted on cancellation or shutdown.

use super::{CommandResult, Source, Target};
use std::collections::{HashMap, HashSet};
use windows::core::{Interface, GUID, PWSTR};
use windows::Win32::Foundation::{CloseHandle, S_OK};
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::{
    eRender, AudioSessionStateActive, IAudioSessionControl2, IAudioSessionManager2,
    IMMDeviceEnumerator, ISimpleAudioVolume, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
};

const PREFIX: &str = "wasapi-mute:";
const MUTE_CONTEXT: GUID = GUID::from_u128(0x51ca6865_7ac5_42b4_a143_6a79de18db84);

struct Record {
    identity: String,
    process_id: u32,
    path: String,
    control: IAudioSessionControl2,
    volume: ISimpleAudioVolume,
    owned: bool,
}

#[derive(Default)]
pub(super) struct MuteControl {
    records: HashMap<i32, Record>,
    next_id: i32,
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
                        let muted = unsafe { volume.GetMute() }
                            .map(|v| v.as_bool())
                            .unwrap_or(true);
                        // If the user has unmuted the session, stop claiming it.
                        let owned =
                            muted && self.records.get(&id).is_some_and(|record| record.owned);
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
                                process_id: pid,
                                path: path.clone(),
                                control,
                                volume,
                                owned,
                            },
                        );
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
                if unsafe { record.volume.SetMute(true, &MUTE_CONTEXT) }.is_ok() {
                    record.owned = true;
                    true
                } else {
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
                }
                // A failed unmute keeps `owned` so this control is tried again
                // on the next resume, cancel, or shutdown instead of leaving the
                // session muted for the rest of the session.
                ok
            } else {
                false
            }
        });
        CommandResult {
            pid: target.pid,
            outcome: if success { "done" } else { "skipped" }.into(),
            state: success.then(|| if pause { "Paused" } else { "Playing" }.into()),
        }
    }
}

impl Drop for MuteControl {
    fn drop(&mut self) {
        for record in self.records.values_mut().filter(|record| record.owned) {
            if unsafe { record.volume.GetMute() }.is_ok_and(|value| value.as_bool()) {
                let _ = unsafe { record.volume.SetMute(false, &MUTE_CONTEXT) };
            }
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
        assert!(eligible_path(4, r"C:\\apps\\spotify.exe"));
    }
}
