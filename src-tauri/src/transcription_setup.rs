//! Helpers for installing optional transcription dependencies from the app.
//!
//! Downloads are verified before they are unpacked or executed. Everything is
//! staged in a newly created directory until setup has completed successfully.
use sha2::{Digest, Sha256};
use std::fs::{self, File};
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
use std::io;
use std::io::{Read, Write};
use std::path::Path;

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[derive(serde::Deserialize)]
struct Package {
    name: String,
    url: String,
    sha256: String,
}

pub(crate) fn should_offer(app: &tauri::AppHandle) -> bool {
    use tauri::Manager;
    if cfg!(debug_assertions) && std::env::var("WHATRUST_SMOKE").as_deref() == Ok("1") {
        return false;
    }
    let Ok(dir) = app.path().app_data_dir() else {
        return false;
    };
    if dir.join("transcription-offer-v1").exists() || crate::cohere_asr::configured(app) {
        return false;
    }
    #[cfg(target_arch = "aarch64")]
    if crate::geniex::standard_executable_present()
        && crate::geniex::model_present().unwrap_or(false)
    {
        return false;
    }
    cfg!(any(target_arch = "aarch64", target_arch = "x86_64"))
}

/// Do not let a slow or unresponsive GenieX process delay startup or unlock.
pub(crate) fn schedule_offer(app: &tauri::AppHandle) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static CHECKING: AtomicBool = AtomicBool::new(false);
    if CHECKING.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let offer = should_offer(&app);
        CHECKING.store(false, Ordering::Release);
        if offer {
            let ui = app.clone();
            let _ = app.run_on_main_thread(move || {
                if crate::lock::is_unlocked(&ui) {
                    crate::window::open_settings_window(&ui);
                }
            });
        }
    });
}

pub(crate) fn complete_offer(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join("transcription-offer-v1"))
    {
        Ok(_) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
#[derive(serde::Deserialize)]
struct Manifest {
    python: Package,
    wheels: Vec<Package>,
    cuda_wheels: Vec<Package>,
}

fn verified_download(url: &str, expected: &str, destination: &Path) -> Result<(), String> {
    if !url.starts_with("https://")
        || expected.len() != 64
        || !expected.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("Invalid transcription package metadata".into());
    }
    let mut agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(30))
        .timeout_read(std::time::Duration::from_secs(120));
    let proxy = crate::llm::proxy_for(url).map_err(|_| "Download failed: invalid proxy")?;
    if let Some(proxy) = proxy {
        agent = agent.proxy(proxy);
    }
    let agent = agent.build();
    let response = agent
        .get(url)
        .set("User-Agent", "whatRust-transcription-setup/1")
        .call()
        .map_err(|e| format!("Download failed: {e}"))?;
    let mut reader = response.into_reader();
    let mut file = File::create(destination).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let n = reader.read(&mut buffer).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
        file.write_all(&buffer[..n]).map_err(|e| e.to_string())?;
    }
    file.sync_all().map_err(|e| e.to_string())?;
    drop(file);
    if !format!("{:x}", hash.finalize()).eq_ignore_ascii_case(expected) {
        let _ = fs::remove_file(destination);
        return Err("Downloaded transcription package failed its checksum".into());
    }
    Ok(())
}

// Closing the app closes the job and stops a helper before it can keep writing
// into a staging directory after setup has been interrupted.
fn run_owned(command: &mut std::process::Command) -> Result<std::process::ExitStatus, String> {
    let mut child = command.spawn().map_err(|e| e.to_string())?;
    let _job = match crate::geniex::own_process(&child) {
        Ok(job) => job,
        Err(error) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error.to_string());
        }
    };
    child.wait().map_err(|e| e.to_string())
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn unpack(archive: &Path, destination: &Path) -> Result<(), String> {
    let file = File::open(archive).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| e.to_string())?;
    for i in 0..zip.len() {
        let mut item = zip.by_index(i).map_err(|e| e.to_string())?;
        let name = item
            .enclosed_name()
            .ok_or("Unsafe path in transcription package")?;
        if item.unix_mode().is_some_and(|m| m & 0o170000 == 0o120000) {
            return Err("Unexpected link in transcription package".into());
        }
        let target = destination.join(name);
        if item.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut output = File::create(target).map_err(|e| e.to_string())?;
            io::copy(&mut item, &mut output).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(target_arch = "aarch64")]
fn geniex_registered() -> Result<bool, String> {
    use std::os::windows::process::CommandExt;
    let windows = std::env::var_os("SystemRoot").ok_or("Windows directory is unavailable")?;
    let registry = Path::new(&windows).join("System32/reg.exe");
    for root in [
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall",
        r"HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
    ] {
        let status = std::process::Command::new(&registry)
            .creation_flags(0x08000000)
            .args(["query", root, "/s", "/f", "GenieX CLI", "/d", "/e"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|e| format!("Could not check existing GenieX installation: {e}"))?;
        if status.success() {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(target_arch = "aarch64")]
pub(crate) fn install_geniex(report: impl Fn(&str)) -> Result<(), String> {
    if crate::geniex::executable().is_none() {
        if geniex_registered()? {
            return Err("GenieX is registered but its executable was not found. Check the existing installation before retrying.".into());
        }
        report("Downloading and verifying Qualcomm GenieX…");
        let dir = tempfile::tempdir().map_err(|e| e.to_string())?;
        let setup = dir.path().join("geniex-setup.exe");
        verified_download(
            "https://github.com/qualcomm/GenieX/releases/download/v0.12.0/geniex-cli-setup-windows-arm64-v0.12.0.exe",
            "1d9de0144c42456cb89f7306e3f4885d5a5898def6c5dacd0f49cc91d07c10ce",
            &setup,
        )?;
        report("Installing Qualcomm GenieX…");
        let status = run_owned(std::process::Command::new(&setup).args([
            "/VERYSILENT",
            "/SUPPRESSMSGBOXES",
            "/NORESTART",
            "/SP-",
        ]))
        .map_err(|e| format!("Could not start GenieX setup: {e}"))?;
        if !status.success() || crate::geniex::executable().is_none() {
            return Err("GenieX installation did not complete".into());
        }
    }
    report("Downloading the Qwen model (this can take several minutes)…");
    crate::geniex::download_model().map_err(str::to_owned)?;
    report("Testing transcription on the NPU…");
    crate::geniex::test_npu().map_err(str::to_owned)
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn install_package(package: &Package, cache: &Path, destination: &Path) -> Result<(), String> {
    if Path::new(&package.name)
        .file_name()
        .and_then(|n| n.to_str())
        != Some(package.name.as_str())
    {
        return Err("Invalid transcription package filename".into());
    }
    let path = cache.join(&package.name);
    verified_download(&package.url, &package.sha256, &path)?;
    unpack(&path, destination)?;
    fs::remove_file(path).map_err(|e| e.to_string())
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_dir() {
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        } else if ty.is_file() {
            fs::copy(entry.path(), to.join(entry.file_name()))?;
        } else {
            return Err(io::Error::other("Unexpected link in runtime"));
        }
    }
    Ok(())
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn run_helper(python: &Path, helper: &Path, bundle: &Path, args: &[&str]) -> Result<(), String> {
    use std::io::{Seek, SeekFrom};
    use std::os::windows::process::CommandExt;
    let mut log = tempfile::tempfile().map_err(|e| e.to_string())?;
    let stdout = log.try_clone().map_err(|e| e.to_string())?;
    let stderr = log.try_clone().map_err(|e| e.to_string())?;
    let status = run_owned(
        std::process::Command::new(python)
            .creation_flags(0x08000000)
            .stdout(std::process::Stdio::from(stdout))
            .stderr(std::process::Stdio::from(stderr))
            .args(["-I", "-B"])
            .arg(helper.join("cohere-setup.py"))
            .arg("--root")
            .arg(bundle)
            .arg("--helper-dir")
            .arg(helper)
            .args(args),
    )
    .map_err(|e| format!("Could not start transcription test: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        let length = log.metadata().map_err(|e| e.to_string())?.len();
        log.seek(SeekFrom::Start(length.saturating_sub(4096)))
            .map_err(|e| e.to_string())?;
        let mut tail = Vec::new();
        log.read_to_end(&mut tail).map_err(|e| e.to_string())?;
        Err(format!(
            "Transcription model setup or inference test failed: {}",
            String::from_utf8_lossy(&tail).trim()
        ))
    }
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn has_nvidia_gpu() -> bool {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
    let Ok(factory) = (unsafe { CreateDXGIFactory1::<IDXGIFactory1>() }) else {
        return false;
    };
    for index in 0..64 {
        let Ok(adapter) = (unsafe { factory.EnumAdapters1(index) }) else {
            break;
        };
        if unsafe { adapter.GetDesc1() }.is_ok_and(|desc| desc.VendorId == 0x10de) {
            return true;
        }
    }
    false
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn cleanup_failed_staging(staging: tempfile::TempDir, error: String) -> String {
    let path = staging.path().to_path_buf();
    match staging.close() {
        Ok(()) => error,
        Err(first) => {
            // A just-exited helper or antivirus can temporarily hold a file.
            std::thread::sleep(std::time::Duration::from_millis(250));
            match fs::remove_dir_all(&path) {
                Ok(()) => error,
                Err(second) if second.kind() == io::ErrorKind::NotFound => error,
                Err(second) => format!("{error}. Cleanup of {} failed ({first}; {second}); remove that folder when it is no longer in use.", path.display()),
            }
        }
    }
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn publish_cohere_config(
    config: &Path,
    old: Option<Vec<u8>>,
    staging: tempfile::TempDir,
    kind: &str,
    gpu: u32,
    cuda: bool,
) -> Result<(), String> {
    let validation = (|| -> Result<(), String> {
        let current = match fs::read(config) {
            Ok(bytes) => Some(bytes),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => {
                return Err(format!(
                    "Could not check existing transcription configuration: {e}"
                ))
            }
        };
        if current != old {
            return Err("Transcription configuration changed during setup; retry".into());
        }
        if let Some(parent) = config.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(error) = validation {
        return Err(cleanup_failed_staging(staging, error));
    }
    let final_root = staging.keep();
    let value = serde_json::json!({"bundle_dir": final_root, "model": kind, "gpu_device_id": gpu, "cuda": cuda});
    if let Err(e) = crate::jsonfile::save(config, &value) {
        return match fs::remove_dir_all(&final_root) {
            Ok(()) => Err(e.to_string()),
            Err(cleanup) if cleanup.kind() == io::ErrorKind::NotFound => Err(e.to_string()),
            Err(cleanup) => Err(format!("{e}. Cleanup of {} failed ({cleanup}); remove that folder when it is no longer in use.", final_root.display())),
        };
    }
    Ok(())
}

/// Held while a bundle is being built, by this app and by the installer script,
/// so that neither can remove the other's staging directory.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn lock_bundles(base: &Path) -> Result<File, String> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .open(base.join(".setup.lock"))
        .map_err(|e| format!("Another transcription setup may be running: {e}"))
}

/// Remove every bundle under `base` except the configured one: replaced setups
/// and staging left by an interrupted run. The caller holds [`lock_bundles`].
/// Nothing is removed when the configuration cannot be understood, and a
/// directory still in use is left for the next run.
#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn sweep_bundles(config: &Path, base: &Path) {
    let keep = match fs::read(config) {
        Ok(bytes) => {
            let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
                return;
            };
            let Some(name) = value["bundle_dir"]
                .as_str()
                .and_then(|dir| Path::new(dir).file_name())
            else {
                return;
            };
            Some(name.to_os_string())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(_) => return,
    };
    let Ok(entries) = fs::read_dir(base) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        // `file_type` does not follow links, so only real directories go.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir())
            || !name.to_string_lossy().starts_with("bundle-")
            || keep
                .as_ref()
                .is_some_and(|keep| keep.eq_ignore_ascii_case(&name))
        {
            continue;
        }
        let _ = fs::remove_dir_all(entry.path());
    }
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
pub(crate) fn install_cohere(
    app: &tauri::AppHandle,
    model: &str,
    replace: bool,
    report: impl Fn(&str),
) -> Result<(), String> {
    use tauri::Manager;
    let config = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("cohere-asr.json");
    let local = std::env::var_os("LOCALAPPDATA").ok_or("Local application data is unavailable")?;
    let base = Path::new(&local).join("whatRust/cohere");
    install_cohere_at(&config, &base, model, replace, report)
}

#[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
fn install_cohere_at(
    config: &Path,
    base: &Path,
    model: &str,
    replace: bool,
    report: impl Fn(&str),
) -> Result<(), String> {
    if !matches!(model, "nano" | "full") {
        return Err("Invalid model choice".into());
    }
    let old = match fs::read(config) {
        Ok(_) if !replace => {
            return Err("Transcription is already configured; choose repair to replace it".into())
        }
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
    };
    let manifest: Manifest = serde_json::from_str(include_str!("../windows/cohere-packages.json"))
        .map_err(|e| e.to_string())?;
    fs::create_dir_all(base).map_err(|e| e.to_string())?;
    let _lock = lock_bundles(base)?;
    sweep_bundles(config, base);
    let staging = tempfile::Builder::new()
        .prefix("bundle-")
        .tempdir_in(base)
        .map_err(|e| e.to_string())?;
    let prepared = (|| -> Result<(String, u32, bool), String> {
        let root = staging.path();
        let runtime = root.join("python");
        let cache = root.join("setup-downloads");
        let helpers = root.join("setup-helpers");
        let site = runtime.join("Lib/site-packages");
        fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
        fs::create_dir_all(&helpers).map_err(|e| e.to_string())?;
        report("Downloading and verifying the Python runtime…");
        install_package(&manifest.python, &cache, &runtime)?;
        fs::create_dir_all(&site).map_err(|e| e.to_string())?;
        let mut pth = fs::OpenOptions::new()
            .append(true)
            .open(runtime.join("python312._pth"))
            .map_err(|e| e.to_string())?;
        writeln!(pth, "Lib\\site-packages").map_err(|e| e.to_string())?;
        report("Downloading and verifying transcription packages…");
        for wheel in &manifest.wheels {
            install_package(wheel, &cache, &site)?;
        }
        for (name, data) in [
            (
                "cohere-setup.py",
                include_bytes!("../windows/cohere-setup.py").as_slice(),
            ),
            (
                "cohere-asr-pilot.py",
                include_bytes!("../../scripts/cohere-asr-pilot.py").as_slice(),
            ),
            (
                "prepare-cohere-directml-encoder.py",
                include_bytes!("../../scripts/prepare-cohere-directml-encoder.py").as_slice(),
            ),
        ] {
            fs::write(helpers.join(name), data).map_err(|e| e.to_string())?;
        }
        report("Downloading the transcription model and testing inference…");
        run_helper(
            &runtime.join("python.exe"),
            &helpers,
            root,
            &["--model-preference", model],
        )?;
        let kind = fs::read_to_string(root.join("model-kind.txt")).map_err(|e| e.to_string())?;
        let kind = kind.trim();
        if !matches!(kind, "nano" | "full") {
            return Err("Unexpected transcription model selection".into());
        }
        let gpu = if kind == "full" {
            let text =
                fs::read_to_string(root.join("gpu-device.txt")).map_err(|e| e.to_string())?;
            let n = text.trim().parse::<u32>().map_err(|e| e.to_string())?;
            if n > 7 {
                return Err("Unexpected GPU selection".into());
            }
            n
        } else {
            0
        };
        // CUDA is optional: only activate it when its own inference test succeeds.
        let cuda = if has_nvidia_gpu() {
            report("Testing optional NVIDIA GPU acceleration…");
            let cuda_root = root.join("cuda-python");
            let result = (|| {
                copy_tree(&runtime, &cuda_root).map_err(|e| e.to_string())?;
                for wheel in &manifest.cuda_wheels {
                    install_package(wheel, &cache, &cuda_root.join("Lib/site-packages"))?;
                }
                run_helper(
                    &cuda_root.join("python.exe"),
                    &helpers,
                    root,
                    &["--verify-cuda", kind],
                )
            })();
            if result.is_err() {
                if let Err(cleanup) = fs::remove_dir_all(&cuda_root) {
                    if cleanup.kind() != io::ErrorKind::NotFound {
                        return Err(format!(
                            "Could not remove an incomplete CUDA runtime: {cleanup}"
                        ));
                    }
                }
            }
            result.is_ok()
        } else {
            false
        };
        Ok((kind.to_owned(), gpu, cuda))
    })();
    let (kind, gpu, cuda) = match prepared {
        Ok(prepared) => prepared,
        Err(error) => return Err(cleanup_failed_staging(staging, error)),
    };
    report("Saving the verified transcription setup…");
    publish_cohere_config(config, old, staging, &kind, gpu, cuda)?;
    // Only now is the previous bundle no longer needed.
    sweep_bundles(config, base);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "subprocess used by the interruption test"]
    fn job_test_child() {
        if std::env::var_os("WHATRUST_TEST_JOB_CHILD").is_some() {
            std::thread::sleep(std::time::Duration::from_secs(30));
        }
    }

    #[test]
    fn closing_the_job_stops_an_interrupted_helper() {
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "transcription_setup::tests::job_test_child",
            ])
            .env("WHATRUST_TEST_JOB_CHILD", "1")
            .spawn()
            .unwrap();
        let job = match crate::geniex::own_process(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                panic!("could not attach helper to job: {error}");
            }
        };
        drop(job);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if child.try_wait().unwrap().is_some() {
                break;
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("helper kept running after its job was closed");
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
    }

    #[test]
    fn rejects_invalid_download_metadata_before_creating_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("download");
        assert!(
            verified_download("http://example.invalid/file", &"a".repeat(64), &target).is_err()
        );
        assert!(verified_download("https://example.invalid/file", "not-a-hash", &target).is_err());
        assert!(!target.exists());
    }

    #[test]
    #[ignore = "downloads the real Python package to test checksum failure"]
    fn rejects_and_removes_a_download_with_the_wrong_checksum() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("package.zip");
        let error = verified_download(
            "https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip",
            &"0".repeat(64),
            &target,
        )
        .unwrap_err();
        assert!(error.contains("checksum"), "{error}");
        assert!(!target.exists());
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn rejects_archive_paths_outside_the_staging_directory() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("bad.zip");
        let mut zip = zip::ZipWriter::new(File::create(&archive).unwrap());
        zip.start_file("../escaped.txt", zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"bad").unwrap();
        zip.finish().unwrap();
        let target = dir.path().join("staging");
        fs::create_dir(&target).unwrap();
        assert!(unpack(&archive, &target).is_err());
        assert!(!dir.path().join("escaped.txt").exists());
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn existing_configuration_is_left_untouched_without_repair() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("cohere-asr.json");
        let original = b"{\"existing\":true}";
        fs::write(&config, original).unwrap();
        assert!(
            install_cohere_at(&config, &dir.path().join("bundles"), "nano", false, |_| {}).is_err()
        );
        assert_eq!(fs::read(&config).unwrap(), original);
        assert!(!dir.path().join("bundles").exists());
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn failed_setup_removes_its_nonempty_staging_directory() {
        let dir = tempfile::tempdir().unwrap();
        let staging = tempfile::tempdir_in(dir.path()).unwrap();
        let staged_path = staging.path().to_path_buf();
        fs::write(staged_path.join("partial-download"), b"partial").unwrap();
        let error = cleanup_failed_staging(staging, "setup failed".into());
        assert_eq!(error, "setup failed");
        assert!(!staged_path.exists());
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn cleanup_failure_reports_the_remaining_directory() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let staging = tempfile::tempdir_in(dir.path()).unwrap();
        let staged_path = staging.path().to_path_buf();
        let locked_path = staged_path.join("locked-file");
        let locked = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(&locked_path)
            .unwrap();
        let error = cleanup_failed_staging(staging, "setup failed".into());
        assert!(error.contains("setup failed"));
        assert!(
            error.contains(&staged_path.to_string_lossy().to_string()),
            "{error}"
        );
        drop(locked);
        fs::remove_file(&locked_path).unwrap();
        fs::remove_dir(&staged_path).unwrap();
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn changed_configuration_is_not_overwritten_and_staging_is_discarded() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("cohere-asr.json");
        let staging = tempfile::tempdir_in(dir.path()).unwrap();
        let staged_path = staging.path().to_path_buf();
        fs::write(&config, b"newer configuration").unwrap();
        let result = publish_cohere_config(
            &config,
            Some(b"previous configuration".to_vec()),
            staging,
            "nano",
            0,
            false,
        );
        assert!(result.unwrap_err().contains("changed during setup"));
        assert_eq!(fs::read(&config).unwrap(), b"newer configuration");
        assert!(!staged_path.exists());
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn successful_setup_publishes_the_staged_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("cohere-asr.json");
        let staging = tempfile::tempdir_in(dir.path()).unwrap();
        let staged_path = staging.path().to_path_buf();
        publish_cohere_config(&config, None, staging, "nano", 0, false).unwrap();
        let data: serde_json::Value = serde_json::from_slice(&fs::read(config).unwrap()).unwrap();
        assert_eq!(
            std::path::PathBuf::from(data["bundle_dir"].as_str().unwrap()),
            staged_path
        );
        assert!(staged_path.is_dir());
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn sweeping_keeps_only_the_configured_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().join("cohere");
        for name in ["bundle-current", "bundle-old", "other"] {
            fs::create_dir_all(base.join(name)).unwrap();
        }
        let config = dir.path().join("cohere-asr.json");
        fs::write(&config, b"not json").unwrap();
        sweep_bundles(&config, &base);
        assert!(base.join("bundle-old").is_dir());
        let value = serde_json::json!({"bundle_dir": base.join("bundle-current")});
        fs::write(&config, value.to_string()).unwrap();
        sweep_bundles(&config, &base);
        assert!(base.join("bundle-current").is_dir());
        assert!(base.join("other").is_dir());
        assert!(!base.join("bundle-old").exists());
        let _lock = lock_bundles(&base).unwrap();
        assert!(lock_bundles(&base).is_err());
    }

    #[cfg(target_arch = "x86_64")]
    #[test]
    fn failed_helper_reports_its_error_output() {
        let dir = tempfile::tempdir().unwrap();
        // The test runner rejects Python's -I flag and writes an error to stderr.
        let error = run_helper(
            &std::env::current_exe().unwrap(),
            dir.path(),
            dir.path(),
            &[],
        )
        .expect_err("the test executable must reject Python flags");
        assert!(error.contains("-I") || error.contains("option"), "{error}");
    }

    #[cfg(any(target_arch = "x86_64", target_arch = "aarch64"))]
    #[test]
    #[ignore = "downloads and tests the real Cohere Nano runtime and model"]
    fn real_nano_setup_in_an_isolated_directory() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("app-data/cohere-asr.json");
        let bundles = dir.path().join("local-data/cohere");
        fs::create_dir_all(config.parent().unwrap()).unwrap();
        fs::write(&config, b"{\"model\":\"old\"}").unwrap();
        install_cohere_at(&config, &bundles, "nano", true, |message| {
            eprintln!("{message}")
        })
        .expect("real Nano setup");
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&config).unwrap()).unwrap();
        assert_eq!(value["model"], "nano");
        let bundle = std::path::PathBuf::from(value["bundle_dir"].as_str().unwrap());
        assert!(bundle.starts_with(&bundles));
        assert!(bundle.join("python/python.exe").is_file());
        assert!(bundle.join("model/config.json").is_file());
        if std::env::var_os("WHATRUST_KEEP_REINSTALL_TEST").is_some() {
            eprintln!("Retained test bundle: {}", bundle.display());
            let _ = dir.keep();
            return;
        }
        let path = dir.path().to_path_buf();
        if let Err(first) = dir.close() {
            std::thread::sleep(std::time::Duration::from_secs(2));
            fs::remove_dir_all(&path).unwrap_or_else(|error| {
                panic!(
                    "Could not remove {} after setup: {first}; {error}",
                    path.display()
                )
            });
        }
    }
}
