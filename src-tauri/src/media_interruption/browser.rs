//! Per-tab browser control on macOS, adapted from SmartPause (MIT).
//!
//! Apple Events require Automation permission and the browser's separate
//! "Allow JavaScript from Apple Events" setting. A failed probe is cached and
//! MediaRemote remains the fallback. No URLs or page data are logged.

use super::{CommandResult, Source, Target};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const SCRIPT: &str = include_str!("../../resources/browser-media.jxa");
const BROWSERS: &[(&str, &str)] = &[
    ("chrome", "com.google.Chrome"),
    ("safari", "com.apple.Safari"),
    ("edge", "com.microsoft.edgemac"),
    ("brave", "com.brave.Browser"),
];
const PREFIX: &str = "browser-automation:";

pub(super) fn supports_bundle(bundle: &str) -> bool {
    BROWSERS.iter().any(|(_, supported)| *supported == bundle)
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Media {
    window_id: String,
    tab_id: String,
    url: String,
    #[serde(default)]
    kind: String,
    index: usize,
    token: String,
    src: String,
    playing: bool,
    paused: bool,
    ended: bool,
}

impl Media {
    fn same_element(&self, other: &Self) -> bool {
        if self.kind == "tab" || other.kind == "tab" {
            return self.kind == "tab" && other.kind == "tab" && self.tab_id == other.tab_id;
        }
        self.tab_id == other.tab_id
            && (!self.tab_id.is_empty() || self.window_id == other.window_id)
            && self.url == other.url
            && self.kind == other.kind
            && self.token == other.token
            && self.src == other.src
    }
}

#[cfg(test)]
mod tests {
    use super::{BrowserControl, BrowserScan, Media, Record};

    fn media() -> Media {
        Media {
            window_id: "window".into(),
            tab_id: "tab".into(),
            url: "https://example.test".into(),
            kind: String::new(),
            index: 0,
            token: "element".into(),
            src: "blob:original".into(),
            playing: true,
            paused: false,
            ended: false,
        }
    }

    #[test]
    fn a_failed_scan_still_reports_managed_players_as_paused() {
        let mut control = BrowserControl::default();
        for (token, managed) in [("managed", true), ("other", false)] {
            control.records.insert(
                token.into(),
                Record {
                    browser: "chrome",
                    media: media(),
                    managed,
                },
            );
        }
        let failed = std::thread::spawn(|| None);
        let sources =
            control.finish_scan(BrowserScan(vec![("chrome", "com.google.Chrome", failed)]));
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].client_bundle.as_deref(), Some("managed"));
        assert_eq!(sources[0].state, "Paused");
        assert_eq!(control.finish_scan(BrowserScan(Vec::new())).len(), 1);
    }

    #[test]
    fn element_identity_survives_list_reordering_but_not_replacement() {
        let original = media();
        let mut updated = original.clone();
        updated.index = 3;
        assert!(original.same_element(&updated));
        updated.token = "different-element".into();
        assert!(!original.same_element(&updated));
        updated.token = original.token.clone();
        updated.src = "blob:replacement".into();
        assert!(!original.same_element(&updated));
    }

    #[test]
    fn chromium_tab_identity_survives_a_window_move_but_safari_fails_closed() {
        let original = media();
        let mut moved = original.clone();
        moved.window_id = "other-window".into();
        assert!(original.same_element(&moved));
        moved.tab_id = "other-tab".into();
        assert!(!original.same_element(&moved));

        let mut safari = original;
        safari.tab_id.clear();
        moved.tab_id.clear();
        assert!(!safari.same_element(&moved));
    }
}

struct Record {
    browser: &'static str,
    media: Media,
    managed: bool,
}

#[derive(Default)]
pub(super) struct BrowserControl {
    records: HashMap<String, Record>,
    failures: HashMap<&'static str, Instant>,
    next_id: u64,
}

pub(super) struct BrowserScan(
    Vec<(
        &'static str,
        &'static str,
        std::thread::JoinHandle<Option<Value>>,
    )>,
);

/// The answer a shared probe will publish, or `None` while it is still running.
type ProbeAnswer = std::sync::Arc<std::sync::Mutex<Option<Option<Value>>>>;

/// A read-only probe that is still waiting for the user's Automation answer.
/// It is shared so the next scan does not open a second prompt while the first
/// dialog is still on screen.
static PROBE: std::sync::Mutex<Option<ProbeAnswer>> = std::sync::Mutex::new(None);

/// Keep the worker responsive if a browser is unavailable or holds an Apple
/// Event. Read stdout concurrently so a long response cannot fill the pipe.
fn run(request: Value) -> Option<Value> {
    let may_request_permission = request.get("op").and_then(Value::as_str) == Some("list");
    let mut child = Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut input = child.stdin.take()?;
    if serde_json::to_writer(&mut input, &request).is_err() || input.flush().is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    drop(input);
    let output = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = output.take(2 * 1024 * 1024).read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + Duration::from_secs(4);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            Ok(None) if may_request_permission => {
                // A first Automation prompt can take longer than the worker's
                // deadline. Leave the read-only probe alive so the user can
                // answer, and let the next scan reuse that answer instead of
                // opening a second prompt while this one is still up.
                let slot = std::sync::Arc::new(std::sync::Mutex::new(None));
                {
                    let mut probe = PROBE.lock().unwrap_or_else(|err| err.into_inner());
                    *probe = Some(slot.clone());
                }
                std::thread::spawn(move || {
                    let deadline = Instant::now() + Duration::from_secs(30);
                    let mut answer = None;
                    loop {
                        match child.try_wait() {
                            Ok(Some(status)) => {
                                if status.success() {
                                    answer = reader.join().ok().and_then(|bytes| {
                                        serde_json::from_slice::<Value>(&bytes).ok()
                                    });
                                }
                                break;
                            }
                            Ok(None) if Instant::now() < deadline => {
                                std::thread::sleep(Duration::from_millis(100));
                            }
                            _ => {
                                let _ = child.kill();
                                let _ = child.wait();
                                let _ = reader.join();
                                break;
                            }
                        }
                    }
                    if let Ok(mut slot) = slot.lock() {
                        *slot = Some(answer);
                    }
                    let mut probe = PROBE.lock().unwrap_or_else(|err| err.into_inner());
                    if probe
                        .as_ref()
                        .is_some_and(|current| std::sync::Arc::ptr_eq(current, &slot))
                    {
                        *probe = None;
                    }
                });
                return None;
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let bytes = reader.join().ok()?;
    if !status?.success() {
        return None;
    }
    serde_json::from_slice(&bytes).ok()
}

impl BrowserControl {
    pub fn owns(target: &Target) -> bool {
        target.client_bundle.starts_with(PREFIX)
    }

    pub fn start_scan(&self, candidates: &[String]) -> BrowserScan {
        let mut scans = Vec::new();
        // A probe still waiting for the user's Automation answer is shared with
        // this scan. Do not open a second prompt beside it, and do not start a
        // new probe for that browser until it settles.
        let waiting = PROBE.lock().unwrap_or_else(|err| err.into_inner()).clone();
        if let Some(slot) = &waiting {
            if let Ok(settled) = slot.lock() {
                if let Some(answer) = settled.clone() {
                    scans.push(("probe", "", std::thread::spawn(move || answer)));
                }
            }
        }
        for &(browser, bundle) in BROWSERS {
            if waiting.is_some() {
                continue;
            }
            let needs_scan = candidates.iter().any(|value| value == bundle)
                || self
                    .records
                    .values()
                    .any(|record| record.browser == browser && record.managed);
            if !needs_scan
                || self
                    .failures
                    .get(browser)
                    // Longer than the 30 second probe grace, so an unanswered
                    // prompt is not retried while it is still up.
                    .is_some_and(|time| time.elapsed() < Duration::from_secs(45))
            {
                continue;
            }
            scans.push((
                browser,
                bundle,
                std::thread::spawn(move || run(json!({"browser":browser,"op":"list"}))),
            ));
        }
        BrowserScan(scans)
    }

    pub fn finish_scan(&mut self, scan: BrowserScan) -> Vec<Source> {
        let mut sources = Vec::new();
        // Records that this scan actually observed.
        let mut reported = HashSet::new();
        for (browser, bundle, task) in scan.0 {
            let reply = task.join().ok().flatten();
            // A shared probe answer carries the browser it belongs to.
            let browser_name = reply
                .as_ref()
                .and_then(|value| value.get("browser").and_then(Value::as_str))
                .unwrap_or(browser);
            let browser = BROWSERS
                .iter()
                .map(|&(name, _)| name)
                .find(|name| *name == browser_name)
                .unwrap_or(browser);
            let Some(reply) =
                reply.filter(|value| value.get("ok").and_then(Value::as_bool) == Some(true))
            else {
                if !browser.is_empty() {
                    self.failures.insert(browser, Instant::now());
                }
                continue;
            };
            if !browser.is_empty() {
                self.failures.remove(browser);
            }
            let Ok(items) = serde_json::from_value::<Vec<Media>>(
                reply.get("media").cloned().unwrap_or_default(),
            ) else {
                continue;
            };
            let mut seen = HashSet::new();
            for item in items {
                if !item.playing
                    && !self.records.values().any(|record| {
                        record.browser == browser
                            && record.managed
                            && record.media.same_element(&item)
                    })
                {
                    continue;
                }
                let token = self
                    .records
                    .iter()
                    .find_map(|(token, record)| {
                        (record.browser == browser && record.media.same_element(&item))
                            .then(|| token.clone())
                    })
                    .unwrap_or_else(|| {
                        self.next_id = self.next_id.saturating_add(1);
                        format!("{PREFIX}{browser}:{}", self.next_id)
                    });
                seen.insert(token.clone());
                reported.insert(token.clone());
                let managed = self
                    .records
                    .get(&token)
                    .is_some_and(|record| record.managed)
                    && (item.kind != "tab" || item.paused);
                self.records.insert(
                    token.clone(),
                    Record {
                        browser,
                        media: item.clone(),
                        managed,
                    },
                );
                sources.push(Source {
                    pid: 1,
                    client_bundle: Some(token),
                    app_bundle: Some(bundle.to_owned()),
                    app_name: Some(browser.to_owned()),
                    state: if item.playing {
                        "Playing"
                    } else if item.paused && !item.ended {
                        "Paused"
                    } else {
                        "Other"
                    }
                    .into(),
                    title: None,
                });
            }
            self.records.retain(|token, record| {
                record.browser != browser
                    || seen.contains(token)
                    // A managed element this scan did not return may have been
                    // behind an unresponsive page. Keep it so the resume pass
                    // can still try `play()` instead of forgetting the pause.
                    || record.managed
            });
        }
        // A failed, skipped or partial listing says nothing about a pause this
        // instance made. Keep reporting it, or the resume pass would drop it.
        for (token, record) in &self.records {
            if !record.managed || reported.contains(token) {
                continue;
            }
            let Some(&(name, bundle)) = BROWSERS.iter().find(|(name, _)| *name == record.browser)
            else {
                continue;
            };
            sources.push(Source {
                pid: 1,
                client_bundle: Some(token.clone()),
                app_bundle: Some(bundle.to_owned()),
                app_name: Some(name.to_owned()),
                state: "Paused".into(),
                title: None,
            });
        }
        sources
    }

    pub fn list(&mut self, candidates: &[String]) -> Vec<Source> {
        let scan = self.start_scan(candidates);
        self.finish_scan(scan)
    }

    pub fn command(&mut self, pause: bool, target: &Target) -> CommandResult {
        let success = self.records.get(&target.client_bundle).is_some_and(|record| {
            run(json!({"browser":record.browser,"op":"command","pause":pause,"record":record.media}))
                .and_then(|reply| reply.get("ok").and_then(Value::as_bool)) == Some(true)
        });
        if pause && success {
            if let Some(record) = self.records.get_mut(&target.client_bundle) {
                record.managed = true;
            }
        } else if success || pause {
            // A confirmed resume, or a failed pause, ends the record. A failed
            // resume keeps it so a later pass can try `play()` again.
            self.records.remove(&target.client_bundle);
        }
        CommandResult {
            pid: target.pid,
            outcome: if success { "done" } else { "skipped" }.into(),
            state: success.then(|| if pause { "Paused" } else { "Playing" }.into()),
        }
    }

    /// Release only tab mutes that this instance successfully applied. Run
    /// independently so one unresponsive browser does not strand other tabs.
    pub fn release_mutes(&mut self) {
        let pending: Vec<_> = self
            .records
            .iter()
            .filter(|(_, record)| record.managed && record.media.kind == "tab")
            .map(|(token, record)| (token.clone(), record.browser, record.media.clone()))
            .collect();
        let tasks: Vec<_> = pending
            .into_iter()
            .map(|(token, browser, media)| {
                let task = std::thread::spawn(move || {
                    run(json!({"browser":browser,"op":"command","pause":false,"record":media}))
                        .and_then(|reply| reply.get("ok").and_then(Value::as_bool))
                        == Some(true)
                });
                (token, task)
            })
            .collect();
        for (token, task) in tasks {
            if task.join().unwrap_or(false) {
                self.records.remove(&token);
            }
        }
    }
}
