//! The mention chime. Sound-only alerts play here, in the app process, so they
//! do not depend on a popup or on the WhatsApp page. Each account has its own
//! copied file. Anything else falls back to that account's built-in chime.
//! The `default` account keeps the original chime. `acct-1`, `acct-2`, and
//! `acct-3` use three other tones, then the extra tones repeat.
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

const BUNDLED: &[u8] = include_bytes!("../../settings-ui/mention.wav");
pub const MAX_BYTES: u64 = 5 * 1024 * 1024;
const PLAY_LIMIT: &str = "8";

/// `default`, or `acct-` followed by digits. Those are the only ids this app
/// assigns, and the sound file name is built from the id.
pub fn is_account_id(id: &str) -> bool {
    if id == "default" {
        return true;
    }
    let Some(rest) = id.strip_prefix("acct-") else {
        return false;
    };
    !rest.is_empty() && rest.len() <= 10 && rest.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_audio_ext(ext: &str) -> bool {
    matches!(ext, "wav" | "mp3" | "ogg" | "m4a" | "aac" | "flac")
}

/// The single file used before sounds were stored per account: `mention-alert.mp3`.
pub fn is_legacy_name(name: &str) -> bool {
    name.strip_prefix("mention-alert.")
        .is_some_and(is_audio_ext)
}

/// `mention-alert.{accountId}.{ext}`.
pub fn account_of_sound(name: &str) -> Option<&str> {
    let rest = name.strip_prefix("mention-alert.")?;
    let (stem, ext) = rest.rsplit_once('.')?;
    let id = if let Some((id, token)) = stem.split_once('.') {
        if token.is_empty() || token.len() > 32 || !token.bytes().all(|b| b.is_ascii_alphanumeric())
        {
            return None;
        }
        id
    } else {
        stem
    };
    if is_account_id(id) && is_audio_ext(ext) {
        Some(id)
    } else {
        None
    }
}

pub fn is_stored_name(name: &str) -> bool {
    is_legacy_name(name) || account_of_sound(name).is_some()
}

pub fn stored_name(account_id: &str, ext: &str) -> Option<String> {
    if !is_account_id(account_id) {
        return None;
    }
    let ext = ext.to_ascii_lowercase();
    if !is_audio_ext(&ext) {
        return None;
    }
    let name = format!("mention-alert.{account_id}.{ext}");
    account_of_sound(&name).is_some().then_some(name)
}

/// `0` is the original chime and is reserved for the `default` account.
/// Keep this in step with `builtinIndex` in settings-ui/mention-alert.js.
/// The spoken names (chime, bell, ping, tone) live in that file.
pub fn builtin_index(account_id: &str) -> usize {
    if account_id == "default" {
        return 0;
    }
    let n = account_id
        .strip_prefix("acct-")
        .and_then(|rest| rest.parse::<u32>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(1);
    (n as usize - 1) % 3 + 1
}

pub fn looks_like_audio(bytes: &[u8], ext: &str) -> bool {
    let ext = ext.to_ascii_lowercase();
    match ext.as_str() {
        "wav" => bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE",
        "mp3" => {
            bytes.len() > 2
                && (&bytes[..3] == b"ID3" || (bytes[0] == 0xFF && matches!(bytes[1] & 0xE0, 0xE0)))
        }
        "ogg" => bytes.len() >= 4 && &bytes[..4] == b"OggS",
        "flac" => bytes.len() >= 4 && &bytes[..4] == b"fLaC",
        "m4a" | "aac" => {
            bytes.len() >= 8
                && (&bytes[4..8] == b"ftyp"
                    || (bytes[0] == 0xFF && matches!(bytes[1], 0xF1 | 0xF9)))
        }
        _ => false,
    }
}

enum AudioReadError {
    Invalid,
    TooLarge,
    Io(std::io::Error),
}

fn read_audio_file(path: &Path) -> Result<Vec<u8>, AudioReadError> {
    let file = std::fs::File::open(path).map_err(AudioReadError::Io)?;
    let meta = file.metadata().map_err(AudioReadError::Io)?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(AudioReadError::Invalid);
    }
    if meta.len() > MAX_BYTES {
        return Err(AudioReadError::TooLarge);
    }
    read_audio_bytes(file)
}

fn read_audio_bytes(reader: impl std::io::Read) -> Result<Vec<u8>, AudioReadError> {
    use std::io::Read;
    let mut bytes = Vec::new();
    reader
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(AudioReadError::Io)?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err(AudioReadError::TooLarge);
    }
    if bytes.is_empty() {
        return Err(AudioReadError::Invalid);
    }
    Ok(bytes)
}

/// The extension and the file bytes. The stored name depends on the account.
pub fn validate_picked(path: &Path) -> Result<(String, Vec<u8>), String> {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .ok_or_else(|| crate::i18n::tr("O arquivo não é um áudio aceito.").into_owned())?
        .to_ascii_lowercase();
    if !is_audio_ext(&ext) {
        return Err(crate::i18n::tr("O arquivo não é um áudio aceito.").into_owned());
    }
    let bytes = read_audio_file(path).map_err(|error| match error {
        AudioReadError::Invalid => crate::i18n::tr("O arquivo não é um áudio aceito.").into_owned(),
        AudioReadError::TooLarge => crate::i18n::tr("O áudio tem mais de 5 MB.").into_owned(),
        AudioReadError::Io(error) => error.to_string(),
    })?;
    if !looks_like_audio(&bytes, &ext) {
        return Err(crate::i18n::tr("O arquivo não é um áudio aceito.").into_owned());
    }
    Ok((ext, bytes))
}

pub fn config_dir(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_config_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

pub fn is_present(app: &AppHandle, name: &str) -> bool {
    stored_path(app, name).is_some_and(|path| path.is_file())
}

pub fn stored_path(app: &AppHandle, name: &str) -> Option<PathBuf> {
    if !is_stored_name(name) {
        return None;
    }
    Some(config_dir(app)?.join(name))
}

pub fn install(app: &AppHandle, account_id: &str, name: &str, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() as u64 > MAX_BYTES
        || account_of_sound(name) != Some(account_id)
        || !looks_like_audio(bytes, name.rsplit('.').next().unwrap_or(""))
    {
        return Err(crate::i18n::tr("O arquivo não é um áudio aceito.").into_owned());
    }
    let dir = config_dir(app)
        .ok_or_else(|| crate::i18n::tr("Não foi possível guardar o som.").into_owned())?;
    install_in_dir(&dir, name, bytes).map_err(|err| err.to_string())
}

fn install_in_dir(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    crate::jsonfile::write_atomic(&dir.join(name), bytes)
}

/// Keep the old sound until the new name has been saved successfully.
pub fn install_chosen(
    app: &AppHandle,
    account_id: &str,
    ext: &str,
    bytes: &[u8],
    save: impl FnOnce(&str) -> Result<(), String>,
) -> Result<String, String> {
    let dir = config_dir(app)
        .ok_or_else(|| crate::i18n::tr("Não foi possível guardar o som.").into_owned())?;
    install_chosen_in_dir(&dir, account_id, ext, bytes, save)
}

fn install_chosen_in_dir(
    dir: &Path,
    account_id: &str,
    ext: &str,
    bytes: &[u8],
    save: impl FnOnce(&str) -> Result<(), String>,
) -> Result<String, String> {
    use std::io::Write;
    if !is_account_id(account_id)
        || !is_audio_ext(ext)
        || bytes.len() as u64 > MAX_BYTES
        || !looks_like_audio(bytes, ext)
    {
        return Err(crate::i18n::tr("O arquivo não é um áudio aceito.").into_owned());
    }
    let mut file = tempfile::Builder::new()
        .prefix(&format!("mention-alert.{account_id}."))
        .suffix(&format!(".{ext}"))
        .tempfile_in(dir)
        .map_err(|e| e.to_string())?;
    file.write_all(bytes)
        .and_then(|()| file.as_file().sync_all())
        .map_err(|e| e.to_string())?;
    let name = file
        .path()
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| account_of_sound(name) == Some(account_id))
        .ok_or_else(|| crate::i18n::tr("Não foi possível guardar o som.").into_owned())?
        .to_owned();
    let (handle, path) = file.keep().map_err(|e| e.error.to_string())?;
    drop(handle);
    if let Err(error) = save(&name) {
        let _ = std::fs::remove_file(path);
        return Err(error);
    }
    clear_account_dir_except(dir, account_id, Some(&name));
    Ok(name)
}

/// Result of copying the old shared sound onto one account. `Missing` means
/// there is nothing usable to copy. `Failed` means a later attempt might work,
/// so the original file must stay.
#[derive(Debug, PartialEq, Eq)]
pub enum CopyLegacy {
    Stored(String),
    Missing,
    Failed,
}

/// Copy the old shared file onto one account. Keep the shared file for retry
/// and for settings backups that still refer to it.
pub fn copy_legacy(app: &AppHandle, legacy_name: &str, account_id: &str) -> CopyLegacy {
    if !is_legacy_name(legacy_name) || !is_account_id(account_id) {
        return CopyLegacy::Failed;
    }
    let Some(src) = stored_path(app, legacy_name) else {
        // The config directory could not be opened. The file may still be there.
        return CopyLegacy::Failed;
    };
    let bytes = match read_audio_file(&src) {
        Ok(bytes) => bytes,
        Err(AudioReadError::Invalid | AudioReadError::TooLarge) => return CopyLegacy::Missing,
        Err(AudioReadError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return CopyLegacy::Missing
        }
        Err(AudioReadError::Io(_)) => return CopyLegacy::Failed,
    };
    let Some(ext) = legacy_name.rsplit('.').next() else {
        return CopyLegacy::Missing;
    };
    let ext = ext.to_ascii_lowercase();
    if !looks_like_audio(&bytes, &ext) {
        return CopyLegacy::Missing;
    }
    let Some(name) = stored_name(account_id, &ext) else {
        return CopyLegacy::Failed;
    };
    match install(app, account_id, &name, &bytes) {
        Ok(()) => CopyLegacy::Stored(name),
        Err(_) => CopyLegacy::Failed,
    }
}

pub fn clear_account(app: &AppHandle, account_id: &str) {
    if !is_account_id(account_id) {
        return;
    }
    if let Some(dir) = config_dir(app) {
        clear_account_dir(&dir, account_id);
    }
}

fn clear_account_dir(dir: &Path, account_id: &str) {
    clear_account_dir_except(dir, account_id, None);
}

fn clear_account_dir_except(dir: &Path, account_id: &str, keep: Option<&str>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        if account_of_sound(&name.to_string_lossy()) == Some(account_id) && keep != name.to_str() {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

struct Gate {
    busy: bool,
    waiting: Option<PendingSound>,
}

struct PendingSound {
    account_id: String,
    generation: u64,
    preview: bool,
}

/// Start this account now, or keep it as the one chime that plays next.
/// A third account, while one is playing and one is waiting, is ignored.
fn reserve(gate: &mut Gate, sound: PendingSound) -> Option<PendingSound> {
    if !gate.busy {
        gate.busy = true;
        return Some(sound);
    }
    if gate.waiting.is_none() {
        gate.waiting = Some(sound);
    }
    None
}

static PLAYING: Mutex<Gate> = Mutex::new(Gate {
    busy: false,
    waiting: None,
});

/// Play this account's file, or its built-in chime. One chime can be waiting
/// behind the one that is already playing. Any further chime is dropped.
pub fn play(app: &AppHandle, account_id: &str) {
    queue(app, account_id, true);
}

pub fn play_alert(app: &AppHandle, account_id: &str) {
    queue(app, account_id, false);
}

fn queue(app: &AppHandle, account_id: &str, preview: bool) {
    if !is_account_id(account_id) {
        return;
    }
    let Ok(generation) = crate::lock::unlocked_generation(app) else {
        return;
    };
    let app = app.clone();
    let sound = PendingSound {
        account_id: account_id.to_string(),
        generation,
        preview,
    };
    let start = {
        let mut gate = PLAYING.lock().unwrap_or_else(|err| err.into_inner());
        reserve(&mut gate, sound)
    };
    let Some(start) = start else { return };
    std::thread::spawn(move || {
        let mut current = Some(start);
        loop {
            if let Some(sound) = current.take() {
                play_account(&app, &sound);
            }
            let mut gate = PLAYING.lock().unwrap_or_else(|err| err.into_inner());
            match gate.waiting.take() {
                Some(next) => current = Some(next),
                None => {
                    gate.busy = false;
                    return;
                }
            }
        }
    });
}

fn sound_allowed(
    accounts: &crate::accounts::AccountsFile,
    settings: &crate::settings::Settings,
    sound: &PendingSound,
    masked: bool,
) -> bool {
    let Some(account) = accounts
        .accounts
        .iter()
        .find(|account| account.id == sound.account_id)
    else {
        return false;
    };
    if sound.preview {
        return true;
    }
    let prefs = crate::settings::prefs_for(settings, &sound.account_id);
    account.notifications
        && !masked
        && !crate::settings::quiet_now(settings)
        && prefs.sound
        && (prefs.mentions || prefs.replies || prefs.direct || prefs.everyone)
}

fn play_account(app: &AppHandle, sound: &PendingSound) {
    if crate::lock::require_generation(app, sound.generation).is_err() {
        return;
    }
    let settings = crate::settings::load(app);
    let label = crate::accounts::window_label(&sound.account_id);
    let masked = app
        .try_state::<crate::notify::Recent>()
        .is_some_and(|recent| recent.privacy_masked(&label));
    if !sound_allowed(&crate::accounts::load(app), &settings, sound, masked)
        || crate::lock::require_generation(app, sound.generation).is_err()
    {
        return;
    }
    let prefs = crate::settings::prefs_for(&settings, &sound.account_id);
    if let Some(name) = prefs.sound_file.as_deref() {
        if let Some(path) = stored_path(app, name).filter(|path| path.is_file()) {
            if play_file(&path) {
                return;
            }
        }
    }
    let index = builtin_index(&sound.account_id);
    if let Some(path) = builtin_file(index) {
        let _ = play_file(&path);
    }
}

fn builtin_bytes(index: usize) -> Vec<u8> {
    match index {
        0 => BUNDLED.to_vec(),
        1 => tone_wav(&[(880.0, 90), (0.0, 40), (1174.0, 140)]),
        2 => tone_wav(&[(1760.0, 70)]),
        _ => tone_wav(&[(440.0, 110), (554.0, 160)]),
    }
}

fn builtin_file(index: usize) -> Option<PathBuf> {
    let bytes = builtin_bytes(index);
    let path = std::env::temp_dir().join(format!("whatrust-mention-{index}.wav"));
    let fresh = std::fs::read(&path)
        .ok()
        .is_some_and(|existing| existing == bytes);
    if !fresh {
        std::fs::write(&path, &bytes).ok()?;
    }
    Some(path)
}

/// Short 16-bit mono tones. A frequency of 0 is silence, so two notes can be
/// separated without a click.
fn tone_wav(steps: &[(f32, u32)]) -> Vec<u8> {
    const RATE: u32 = 22_050;
    let mut samples = Vec::new();
    for &(freq, ms) in steps {
        let count = RATE as usize * ms as usize / 1000;
        for i in 0..count {
            if freq <= 0.0 {
                samples.push(0i16);
                continue;
            }
            let t = i as f32 / RATE as f32;
            let env = 1.0 - i as f32 / count.max(1) as f32;
            let sample = (t * freq * std::f32::consts::TAU).sin() * env * 0.55;
            samples.push((sample * i16::MAX as f32) as i16);
        }
    }
    wav_pcm16(RATE, &samples)
}

fn wav_pcm16(rate: u32, samples: &[i16]) -> Vec<u8> {
    let data_len = samples.len() * 2;
    let mut out = Vec::with_capacity(44 + data_len);
    out.extend(b"RIFF");
    out.extend_from_slice(&(36 + data_len as u32).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend(b"data");
    out.extend_from_slice(&(data_len as u32).to_le_bytes());
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

// PlaySoundW reports only whether asynchronous playback started. For PCM WAVs,
// use the declared data size and byte rate to release the queue after the sound
// finishes. Unknown formats retain the existing eight-second limit.
#[cfg(any(windows, test))]
fn wav_duration(bytes: &[u8]) -> Option<std::time::Duration> {
    if !looks_like_audio(bytes, "wav") {
        return None;
    }
    let mut offset = 12usize;
    let mut rate = None;
    let mut data_len = None;
    while offset.checked_add(8)? <= bytes.len() {
        let header = bytes.get(offset..offset + 8)?;
        let len = u32::from_le_bytes(header[4..8].try_into().ok()?) as usize;
        let start = offset.checked_add(8)?;
        let end = start.checked_add(len)?;
        let chunk = bytes.get(start..end)?;
        if &header[..4] == b"fmt " && chunk.len() >= 12 {
            let format = u16::from_le_bytes(chunk[0..2].try_into().ok()?);
            let bytes_per_second = u32::from_le_bytes(chunk[8..12].try_into().ok()?);
            if matches!(format, 1 | 3) && bytes_per_second > 0 {
                rate = Some(bytes_per_second);
            }
        } else if &header[..4] == b"data" {
            data_len = Some(len);
        }
        offset = end.checked_add(len % 2)?;
    }
    let seconds = data_len? as f64 / f64::from(rate?);
    Some(std::time::Duration::from_secs_f64(seconds.min(8.0)))
}

fn play_file(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        Command::new("afplay")
            .arg("-t")
            .arg(PLAY_LIMIT)
            .arg(path)
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "linux")]
    {
        for player in ["pw-play", "paplay"] {
            let status = Command::new("timeout")
                .arg(PLAY_LIMIT)
                .arg(player)
                .arg(path)
                .status();
            match status {
                // Killed by `timeout` after the cap: the chime played its
                // full share. Treat it as success instead of falling through
                // to the next player and holding the one-playback lock longer.
                Ok(status) if status.success() => return true,
                Ok(status) if status.code() == Some(124) => return true,
                _ => {}
            }
        }
        Command::new("ffplay")
            .args([
                "-nodisp",
                "-autoexit",
                "-loglevel",
                "quiet",
                "-t",
                PLAY_LIMIT,
            ])
            .arg(path)
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }
    #[cfg(windows)]
    {
        play_windows(path)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        let _ = (path, PLAY_LIMIT);
        false
    }
}

#[cfg(windows)]
fn play_windows(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if ext == "wav" && play_windows_wav(path) {
        return true;
    }
    Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$p = New-Object System.Windows.Media.MediaPlayer; \
             $p.Open([uri]$env:WHATRUST_SOUND); $p.Play(); \
             Start-Sleep -Seconds 8; $p.Stop()",
        ])
        .env("WHATRUST_SOUND", path)
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(windows)]
fn play_windows_wav(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_FILENAME, SND_NODEFAULT};
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let started = unsafe {
        PlaySoundW(
            PCWSTR(wide.as_ptr()),
            None,
            SND_FILENAME | SND_ASYNC | SND_NODEFAULT,
        )
        .0 != 0
    };
    if started {
        let limit = std::time::Duration::from_secs(PLAY_LIMIT.parse().unwrap_or(8));
        let duration = read_audio_file(path)
            .ok()
            .and_then(|bytes| wav_duration(&bytes))
            .map(|duration| {
                duration
                    .saturating_add(std::time::Duration::from_millis(50))
                    .min(limit)
            })
            .unwrap_or(limit);
        std::thread::sleep(duration);
        unsafe {
            let _ = PlaySoundW(PCWSTR::null(), None, SND_NODEFAULT);
        }
    }
    started
}

#[cfg(test)]
mod tests {
    use super::{
        account_of_sound, builtin_bytes, builtin_index, is_account_id, is_legacy_name,
        is_stored_name, looks_like_audio, reserve, sound_allowed, stored_name, Gate, PendingSound,
        BUNDLED,
    };

    fn pending(id: &str, preview: bool) -> PendingSound {
        PendingSound {
            account_id: id.into(),
            generation: 0,
            preview,
        }
    }

    #[test]
    fn queued_alert_rechecks_current_account_and_preferences() {
        let mut accounts = crate::accounts::AccountsFile::default();
        let mut settings = crate::settings::Settings::default();
        settings.quiet_hours = false;
        settings.mention_accounts = Some(std::collections::HashMap::from([(
            "default".into(),
            crate::settings::MentionAccountPrefs {
                mentions: true,
                ..Default::default()
            },
        )]));
        let alert = pending("default", false);
        let preview = pending("default", true);
        assert!(sound_allowed(&accounts, &settings, &alert, false));
        assert!(!sound_allowed(&accounts, &settings, &alert, true));
        accounts.accounts[0].notifications = false;
        assert!(!sound_allowed(&accounts, &settings, &alert, false));
        assert!(sound_allowed(&accounts, &settings, &preview, true));
        accounts.accounts[0].notifications = true;
        settings
            .mention_accounts
            .as_mut()
            .unwrap()
            .get_mut("default")
            .unwrap()
            .sound = false;
        assert!(!sound_allowed(&accounts, &settings, &alert, false));
        assert!(sound_allowed(&accounts, &settings, &preview, false));
        accounts.accounts.clear();
        assert!(!sound_allowed(&accounts, &settings, &alert, false));
        assert!(!sound_allowed(&accounts, &settings, &preview, false));
    }

    #[test]
    fn failed_sound_replacement_preserves_existing_files() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("mention-alert.default.mp3");
        std::fs::write(&old, b"old sound").unwrap();
        // A directory in the temporary file's place makes the write fail even
        // on systems where the test runs with elevated permissions.
        std::fs::create_dir(dir.path().join("mention-alert.default.wav.tmp")).unwrap();
        assert!(super::install_in_dir(dir.path(), "mention-alert.default.wav", b"new").is_err());
        std::fs::create_dir(dir.path().join("mention-alert.default.mp3.tmp")).unwrap();
        assert!(super::install_in_dir(dir.path(), "mention-alert.default.mp3", b"new").is_err());
        assert_eq!(std::fs::read(old).unwrap(), b"old sound");
    }

    #[test]
    fn same_format_sound_replacement_commits_only_after_settings_save() {
        let dir = tempfile::tempdir().unwrap();
        let old = dir.path().join("mention-alert.default.wav");
        let other = dir.path().join("mention-alert.acct-1.wav");
        std::fs::write(&old, b"RIFFold-WAVE").unwrap();
        std::fs::write(&other, b"other").unwrap();
        let new = b"RIFFnew-WAVE";
        let error = super::install_chosen_in_dir(dir.path(), "default", "wav", new, |_| {
            Err("save failed".into())
        })
        .unwrap_err();
        assert_eq!(error, "save failed");
        assert_eq!(std::fs::read(&old).unwrap(), b"RIFFold-WAVE");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
        let name = super::install_chosen_in_dir(dir.path(), "default", "wav", new, |name| {
            assert_ne!(name, "mention-alert.default.wav");
            assert_eq!(std::fs::read(&old).unwrap(), b"RIFFold-WAVE");
            Ok(())
        })
        .unwrap();
        assert_eq!(account_of_sound(&name), Some("default"));
        assert_eq!(std::fs::read(dir.path().join(name)).unwrap(), new);
        assert!(!old.exists());
        assert_eq!(std::fs::read(other).unwrap(), b"other");
    }

    #[test]
    fn growing_audio_is_read_only_up_to_the_size_limit() {
        let mut input = std::io::Cursor::new(vec![0u8; super::MAX_BYTES as usize + 100]);
        assert!(matches!(
            super::read_audio_bytes(&mut input),
            Err(super::AudioReadError::TooLarge)
        ));
        assert_eq!(input.position(), super::MAX_BYTES + 1);
    }

    #[test]
    fn removing_obsolete_sounds_keeps_current_and_other_accounts() {
        let dir = tempfile::tempdir().unwrap();
        for name in [
            "mention-alert.default.wav",
            "mention-alert.default.mp3",
            "mention-alert.acct-1.mp3",
        ] {
            std::fs::write(dir.path().join(name), b"sound").unwrap();
        }
        super::clear_account_dir_except(dir.path(), "default", Some("mention-alert.default.wav"));
        assert!(dir.path().join("mention-alert.default.wav").is_file());
        assert!(!dir.path().join("mention-alert.default.mp3").exists());
        assert!(dir.path().join("mention-alert.acct-1.mp3").is_file());
    }

    #[test]
    fn only_the_copied_file_name_is_accepted() {
        assert!(is_stored_name("mention-alert.mp3"));
        assert!(is_stored_name("mention-alert.default.wav"));
        assert!(is_stored_name("mention-alert.acct-2.ogg"));
        assert_eq!(
            account_of_sound("mention-alert.acct-2.abc123.ogg"),
            Some("acct-2")
        );
        assert!(!is_stored_name("mention-alert.acct-2.a..ogg"));
        assert!(!is_stored_name("mention-alert.acct-2.abc/123.ogg"));
        assert!(!is_stored_name("mention-alert.exe"));
        assert!(!is_stored_name("../mention-alert.wav"));
        assert!(!is_stored_name("mention-alert.wav/extra"));
        assert!(!is_stored_name("/tmp/mention-alert.wav"));
        assert!(!is_stored_name("mention-alert.not-an-account.mp3"));
        assert_eq!(
            stored_name("default", "MP3").as_deref(),
            Some("mention-alert.default.mp3")
        );
        assert_eq!(
            stored_name("acct-4", "wav").as_deref(),
            Some("mention-alert.acct-4.wav")
        );
        assert!(stored_name("default", "txt").is_none());
        assert!(stored_name("../acct", "wav").is_none());
        assert!(is_legacy_name("mention-alert.mp3"));
        assert!(!is_legacy_name("mention-alert.default.mp3"));
        assert_eq!(
            account_of_sound("mention-alert.acct-12.flac"),
            Some("acct-12")
        );
        assert!(is_account_id("default"));
        assert!(is_account_id("acct-1"));
        assert!(!is_account_id("acct-"));
        assert!(!is_account_id("acct-1/../x"));
    }

    #[test]
    fn headers_have_to_match_the_extension() {
        assert!(looks_like_audio(b"RIFFxxxxWAVE", "wav"));
        assert!(!looks_like_audio(b"RIFFxxxxWAVE", "mp3"));
        assert!(looks_like_audio(b"ID3\x03", "mp3"));
        assert!(looks_like_audio(&[0xFF, 0xFB, 0x90], "mp3"));
        assert!(looks_like_audio(b"OggSxxxx", "ogg"));
        assert!(looks_like_audio(b"fLaCxxxx", "flac"));
        assert!(looks_like_audio(b"xxxxftyp", "m4a"));
        assert!(!looks_like_audio(b"not audio", "wav"));
    }

    #[test]
    fn each_account_has_its_own_built_in_chime() {
        assert_eq!(builtin_index("default"), 0);
        assert_eq!(builtin_index("acct-1"), 1);
        assert_eq!(builtin_index("acct-2"), 2);
        assert_eq!(builtin_index("acct-3"), 3);
        assert_eq!(builtin_index("acct-4"), 1);
        let original = builtin_bytes(0);
        assert!(looks_like_audio(&original, "wav"));
        assert_eq!(original, BUNDLED);
        let bell = builtin_bytes(1);
        let ping = builtin_bytes(2);
        let tone = builtin_bytes(3);
        assert!(looks_like_audio(&bell, "wav") && bell.len() < 20_000);
        assert_ne!(original, bell);
        assert_ne!(bell, ping);
        assert_ne!(ping, tone);
        assert_ne!(tone, original);
    }

    #[test]
    fn pcm_duration_releases_short_wav_playback_without_exceeding_the_limit() {
        let short = super::wav_pcm16(22_050, &vec![0; 11_025]);
        assert_eq!(
            super::wav_duration(&short),
            Some(std::time::Duration::from_millis(500))
        );
        let long = super::wav_pcm16(100, &vec![0; 1_000]);
        assert_eq!(
            super::wav_duration(&long),
            Some(std::time::Duration::from_secs(8))
        );
        let mut compressed = short.clone();
        compressed[20..22].copy_from_slice(&6u16.to_le_bytes());
        assert_eq!(super::wav_duration(&compressed), None);
        assert_eq!(super::wav_duration(&short[..short.len() - 1]), None);
    }

    #[test]
    fn a_third_chime_waits_for_nobody() {
        let mut gate = Gate {
            busy: false,
            waiting: None,
        };
        assert!(reserve(&mut gate, pending("default", false)).is_some());
        assert!(gate.busy && gate.waiting.is_none());
        assert!(reserve(&mut gate, pending("acct-1", false)).is_none());
        assert_eq!(
            gate.waiting.as_ref().map(|sound| sound.account_id.as_str()),
            Some("acct-1")
        );
        assert!(reserve(&mut gate, pending("acct-2", false)).is_none());
        assert_eq!(
            gate.waiting.as_ref().map(|sound| sound.account_id.as_str()),
            Some("acct-1")
        );
    }
}
