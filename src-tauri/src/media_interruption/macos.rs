//! Client for the MIT-licensed Stop Please MediaRemote helper.
//!
//! Run this client on a dedicated worker thread. The helper talks to a private
//! macOS interface and may take several seconds to time out. Never expose its
//! commands directly to a webview.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

#[path = "browser.rs"]
mod browser;
#[path = "mute.rs"]
mod mute;

pub(super) fn is_mute_target(target: &Target) -> bool {
    mute::MuteControl::owns(target)
}

pub(super) fn is_browser_bundle(bundle: &str) -> bool {
    browser::supports_bundle(bundle)
}

const HELPER_LIBRARY: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/libwhatrust_now_playing.dylib"));
const HELPER_SCRIPT: &str = include_str!("../../vendor/stop-please/perl_helper.pl");

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    pub pid: i32,
    pub client_bundle: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Source {
    pub pid: i32,
    pub client_bundle: Option<String>,
    pub app_bundle: Option<String>,
    pub app_name: Option<String>,
    pub state: String,
    pub title: Option<String>,
}

impl Source {
    /// Do not send transport commands to whatRust or unidentifiable WebKit
    /// processes. WebKit's GPU process is shared by many unrelated apps.
    pub fn eligible(&self) -> bool {
        if self.state != "Playing" || self.pid == std::process::id() as i32 {
            return false;
        }
        let client = self.client_bundle.as_deref().unwrap_or_default();
        let app = self.app_bundle.as_deref().unwrap_or_default();
        let name = self.app_name.as_deref().unwrap_or_default().to_lowercase();
        if client.starts_with("com.karem.whatrust")
            || app.starts_with("com.karem.whatrust")
            || name.starts_with("whatrust")
        {
            return false;
        }
        if (client.starts_with("com.apple.WebKit.") || app.starts_with("com.apple.WebKit."))
            && name.is_empty()
        {
            return false;
        }
        self.target().is_some()
    }

    pub fn target(&self) -> Option<Target> {
        let bundle = self.client_bundle.as_deref()?;
        if self.pid <= 0 || bundle.is_empty() {
            return None;
        }
        Some(Target {
            pid: self.pid,
            client_bundle: bundle.to_owned(),
        })
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CommandResult {
    pub pid: i32,
    pub outcome: String,
    pub state: Option<String>,
}

struct Transport {
    child: Child,
    input: BufWriter<ChildStdin>,
    output: BufReader<ChildStdout>,
    _files: tempfile::TempDir,
    next_id: u64,
}

pub(super) struct Helper {
    transport: Option<Transport>,
    browsers: browser::BrowserControl,
    browser_candidates: Vec<String>,
    browser_scan: Option<browser::BrowserScan>,
    muted_apps: mute::MuteControl,
}

impl Transport {
    fn start() -> Result<Self, String> {
        let files = tempfile::Builder::new()
            .prefix("whatrust-media-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        let library = files.path().join("media-helper.dylib");
        std::fs::write(&library, HELPER_LIBRARY).map_err(|e| e.to_string())?;
        let mut child = Command::new("/usr/bin/perl")
            .arg("-e")
            .arg(HELPER_SCRIPT)
            .arg(&library)
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let input = BufWriter::new(child.stdin.take().ok_or("missing helper stdin")?);
        let output = BufReader::new(child.stdout.take().ok_or("missing helper stdout")?);
        let mut helper = Self {
            child,
            input,
            output,
            _files: files,
            next_id: 0,
        };
        let ready = helper.read_reply()?;
        if ready.get("event").and_then(Value::as_str) != Some("ready")
            || ready.get("protocol").and_then(Value::as_u64) != Some(1)
        {
            return Err(format!("media helper did not start: {ready}"));
        }
        Ok(helper)
    }

    fn read_reply(&mut self) -> Result<Value, String> {
        let mut line = String::new();
        if self
            .output
            .read_line(&mut line)
            .map_err(|e| e.to_string())?
            == 0
        {
            return Err("media helper exited".into());
        }
        serde_json::from_str(&line).map_err(|e| format!("invalid media helper reply: {e}"))
    }

    fn request(&mut self, mut request: Value) -> Result<Value, String> {
        self.next_id += 1;
        request["id"] = json!(self.next_id);
        serde_json::to_writer(&mut self.input, &request).map_err(|e| e.to_string())?;
        self.input
            .write_all(b"\n")
            .and_then(|_| self.input.flush())
            .map_err(|e| e.to_string())?;
        let reply = self.read_reply()?;
        if reply.get("id").and_then(Value::as_u64) != Some(self.next_id) {
            return Err("media helper returned an unexpected request id".into());
        }
        if reply.get("ok").and_then(Value::as_bool) != Some(true) {
            return Err(format!(
                "media helper request failed: {}",
                reply.get("error").unwrap_or(&Value::Null)
            ));
        }
        Ok(reply)
    }
}

impl Drop for Transport {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Helper {
    pub fn start() -> Result<Self, String> {
        Ok(Self {
            transport: None,
            browsers: browser::BrowserControl::default(),
            browser_candidates: Vec::new(),
            browser_scan: None,
            muted_apps: mute::MuteControl::default(),
        })
    }

    fn request(&mut self, request: Value) -> Result<Value, String> {
        if self.transport.is_none() {
            self.transport = Some(Transport::start()?);
        }
        let result = self.transport.as_mut().unwrap().request(request);
        if result.is_err() {
            self.transport = None;
        }
        result
    }

    pub fn list_primary(&mut self) -> Result<Vec<Source>, String> {
        // Process taps do not depend on MediaRemote. Continue offering them
        // even when the separate transport helper cannot start or has exited.
        let reply = self.request(json!({"op":"list"}));
        Ok(self.primary_sources(reply, mute::candidates()))
    }

    fn primary_sources(
        &mut self,
        reply: Result<Value, String>,
        candidates: Vec<Source>,
    ) -> Vec<Source> {
        let reply = reply.unwrap_or(Value::Null);
        let mut sources: Vec<Source> =
            serde_json::from_value(reply.get("sources").cloned().unwrap_or_default())
                .unwrap_or_default();
        let audio_output = serde_json::from_value::<Vec<String>>(
            reply.get("audioOutputBundles").cloned().unwrap_or_default(),
        )
        .unwrap_or_default();
        let running_browsers = serde_json::from_value::<Vec<String>>(
            reply
                .get("runningBrowserBundles")
                .cloned()
                .unwrap_or_default(),
        )
        .unwrap_or_default();
        sources.extend(candidates);
        self.browser_candidates = browser_scan_bundles(audio_output, running_browsers, &sources);
        sources
    }

    pub fn list_browsers(&mut self) -> Vec<Source> {
        self.browsers.list(&self.browser_candidates)
    }

    pub fn start_browser_scan(&mut self) {
        self.browser_scan = Some(self.browsers.start_scan(&self.browser_candidates));
    }

    pub fn finish_browser_scan(&mut self) -> Vec<Source> {
        self.browser_scan
            .take()
            .map(|scan| self.browsers.finish_scan(scan))
            .unwrap_or_default()
    }

    pub fn list(&mut self) -> Result<Vec<Source>, String> {
        let mut sources = self.list_primary()?;
        sources.extend(self.list_browsers());
        Ok(sources)
    }

    pub fn list_for_targets(&mut self, targets: &[Target]) -> Result<Vec<Source>, String> {
        let mut sources = self.list_primary()?;
        if targets.iter().any(mute::MuteControl::owns) {
            sources.extend(self.muted_apps.sources());
        }
        if targets.iter().any(browser::BrowserControl::owns) {
            sources.extend(self.list_browsers());
        }
        Ok(sources)
    }

    pub fn command(
        &mut self,
        pause: bool,
        targets: &[Target],
    ) -> Result<Vec<CommandResult>, String> {
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        if targets.iter().any(mute::MuteControl::owns) {
            let mut results = Vec::with_capacity(targets.len());
            for target in targets {
                if mute::MuteControl::owns(target) {
                    results.push(self.muted_apps.command(pause, target));
                } else {
                    results.extend(self.command(pause, std::slice::from_ref(target))?);
                }
            }
            return Ok(results);
        }
        if targets.iter().any(browser::BrowserControl::owns) {
            let mut results = Vec::with_capacity(targets.len());
            for target in targets {
                if browser::BrowserControl::owns(target) {
                    results.push(self.browsers.command(pause, target));
                } else {
                    results.extend(self.command(pause, std::slice::from_ref(target))?);
                }
            }
            return Ok(results);
        }
        let reply = self.request(json!({"op":"command", "action":if pause { "pause" } else { "play" }, "targets":targets}));
        Ok(reply
            .ok()
            .and_then(|reply| serde_json::from_value(reply.get("results")?.clone()).ok())
            .unwrap_or_else(|| {
                targets
                    .iter()
                    .map(|target| CommandResult {
                        pid: target.pid,
                        outcome: "skipped".into(),
                        state: None,
                    })
                    .collect()
            }))
    }
}

// Core Audio and MediaRemote can miss silent video, so running supported
// browsers also need a scan even if they are not producing audio.
fn browser_scan_bundles(
    mut bundles: Vec<String>,
    running_browsers: Vec<String>,
    sources: &[Source],
) -> Vec<String> {
    for bundle in running_browsers {
        if !bundles.contains(&bundle) {
            bundles.push(bundle);
        }
    }
    for source in sources.iter().filter(|source| source.state == "Playing") {
        for bundle in [source.app_bundle.as_ref(), source.client_bundle.as_ref()]
            .into_iter()
            .flatten()
        {
            if !bundles.contains(bundle) {
                bundles.push(bundle.clone());
            }
        }
    }
    bundles
}

impl Drop for Helper {
    fn drop(&mut self) {
        self.browsers.release_mutes();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mute_and_browser_candidates_survive_media_helper_failure() {
        let mut helper = Helper::start().unwrap();
        let candidate = Source {
            pid: 42,
            client_bundle: Some("audio-mute:com.google.Chrome".into()),
            app_bundle: Some("com.google.Chrome".into()),
            app_name: None,
            state: "Playing".into(),
            title: None,
        };
        let sources = helper.primary_sources(Err("helper unavailable".into()), vec![candidate]);
        assert_eq!(sources.len(), 1);
        assert!(is_mute_target(&sources[0].target().unwrap()));
        assert!(helper
            .browser_candidates
            .contains(&"com.google.Chrome".into()));
    }

    #[test]
    fn browser_scan_includes_playing_sessions_without_audio_output() {
        let source = Source {
            pid: 42,
            client_bundle: Some("com.google.Chrome".into()),
            app_bundle: Some("com.google.Chrome".into()),
            app_name: None,
            state: "Playing".into(),
            title: None,
        };
        let mut bundles = browser_scan_bundles(vec![], vec![], std::slice::from_ref(&source));
        assert_eq!(bundles, vec!["com.google.Chrome"]);
        let paused = Source {
            state: "Paused".into(),
            ..source
        };
        bundles = browser_scan_bundles(
            vec!["com.apple.Safari".into()],
            vec!["com.google.Chrome".into()],
            &[paused],
        );
        assert_eq!(bundles, vec!["com.apple.Safari", "com.google.Chrome"]);
    }

    #[test]
    fn browser_fallback_does_not_delay_other_apps() {
        assert!(is_browser_bundle("com.google.Chrome"));
        assert!(is_browser_bundle("com.apple.Safari"));
        assert!(!is_browser_bundle("io.github.aedev.flow.desktop.beta"));
    }

    #[test]
    fn source_identity_requires_process_and_bundle() {
        let source = Source {
            pid: 0,
            client_bundle: Some("com.example.player".into()),
            app_bundle: None,
            app_name: None,
            state: "Playing".into(),
            title: None,
        };
        assert!(source.target().is_none());
        let source = Source {
            pid: 42,
            client_bundle: None,
            ..source
        };
        assert!(source.target().is_none());
    }

    #[test]
    fn excludes_what_rust_and_unidentified_webkit_sessions() {
        let mut source = Source {
            pid: 42,
            client_bundle: Some("com.apple.WebKit.GPU".into()),
            app_bundle: Some("com.apple.WebKit.GPU".into()),
            app_name: Some("whatRust Graphics and Media".into()),
            state: "Playing".into(),
            title: None,
        };
        assert!(!source.eligible());
        source.app_name = None;
        assert!(!source.eligible());
        source.app_name = Some("Flow Beta Graphics and Media".into());
        assert!(source.eligible());
        source.state = "Paused".into();
        assert!(!source.eligible());
    }

    #[test]
    #[ignore = "talks to the running macOS media service"]
    fn helper_can_list_sessions_on_this_mac() {
        let mut helper = Helper::start().expect("start helper");
        helper.list().expect("list media sessions");
        let missing = Target {
            pid: i32::MAX,
            client_bundle: "org.whatrust.nonexistent-player".into(),
        };
        let result = helper
            .command(true, &[missing])
            .expect("command missing player");
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].outcome, "notFound");
    }

    #[test]
    #[ignore = "requires Flow Beta to be playing audio on the local Mac"]
    fn live_flow_media_session_has_the_owning_app() {
        let mut helper = Helper::start().expect("start helper");
        let sources = helper.list_primary().expect("list media sessions");
        assert!(sources.iter().any(|source| {
            source.app_bundle.as_deref() == Some("io.github.aedev.flow.desktop.beta")
                && source.state == "Playing"
                && !source
                    .client_bundle
                    .as_deref()
                    .unwrap_or_default()
                    .starts_with("audio-mute:")
        }));
    }
}
