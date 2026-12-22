//! Windows remembers a per-app mute after the process that set it is gone, so
//! each fallback mute is written here first and undone on a later launch if
//! whatRust was killed before it could release it.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Stop looking for an app that has not reappeared, so a mute the user sets
/// much later is not mistaken for ours.
const MAX_AGE_SECS: u64 = 30 * 24 * 60 * 60;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct Muted {
    device: String,
    path: String,
    at: u64,
}

#[derive(Default)]
pub(super) struct Journal {
    file: Option<PathBuf>,
    entries: Vec<Muted>,
}

impl Journal {
    pub(super) fn open(file: Option<PathBuf>, now: u64) -> Self {
        let mut entries: Vec<Muted> = file
            .as_ref()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        entries.retain(|entry| now.saturating_sub(entry.at) < MAX_AGE_SECS);
        Self { file, entries }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub(super) fn contains(&self, device: &str, path: &str) -> bool {
        self.entries
            .iter()
            .any(|entry| entry.device == device && entry.path == path)
    }

    /// Returns false when the mute could not be recorded and must not be made.
    pub(super) fn add(&mut self, device: &str, path: &str, now: u64) -> bool {
        self.entries
            .retain(|entry| entry.device != device || entry.path != path);
        self.entries.push(Muted {
            device: device.to_owned(),
            path: path.to_owned(),
            at: now,
        });
        self.save()
    }

    pub(super) fn remove(&mut self, device: &str, path: &str) {
        if self.contains(device, path) {
            self.entries
                .retain(|entry| entry.device != device || entry.path != path);
            self.save();
        }
    }

    fn save(&self) -> bool {
        let Some(file) = &self.file else {
            return false;
        };
        let write = || -> std::io::Result<()> {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let temporary = file.with_extension("tmp");
            std::fs::write(&temporary, serde_json::to_vec(&self.entries)?)?;
            std::fs::rename(&temporary, file)
        };
        write().is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_mute_survives_a_restart_until_it_is_released_or_expires() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("muted.json");
        let mut journal = Journal::open(Some(file.clone()), 100);
        assert!(journal.is_empty());
        assert!(journal.add("speakers", "player.exe", 100));
        assert!(journal.add("speakers", "other.exe", 100));
        let mut restarted = Journal::open(Some(file.clone()), 200);
        assert!(restarted.contains("speakers", "player.exe"));
        assert!(!restarted.contains("headset", "player.exe"));
        restarted.remove("speakers", "player.exe");
        let restarted = Journal::open(Some(file.clone()), 300);
        assert!(!restarted.contains("speakers", "player.exe"));
        assert!(restarted.contains("speakers", "other.exe"));
        assert!(Journal::open(Some(file), 100 + MAX_AGE_SECS).is_empty());
        assert!(!Journal::default().add("speakers", "player.exe", 1));
    }
}
