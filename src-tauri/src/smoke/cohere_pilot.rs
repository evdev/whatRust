//! Cohere worker options for the isolated ARM64 smoke runs.
use crate::cohere_asr::Worker;
use serde_json::Value;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};

static WORKER: Mutex<Option<Worker>> = Mutex::new(None);

pub(super) fn enabled() -> bool {
    [
        "WHATRUST_SMOKE",
        "WHATRUST_ASR_SMOKE",
        "WHATRUST_COHERE_ASR_PILOT",
    ]
    .into_iter()
    .all(|name| std::env::var(name).as_deref() == Ok("1"))
}

pub(super) fn start() -> Result<Value, String> {
    let path = |name: &str| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .ok_or_else(|| format!("Missing {name}"))
    };
    let logs = path("WHATRUST_COHERE_LOG_DIR")?;
    std::fs::create_dir_all(&logs).map_err(|err| err.to_string())?;
    let stderr =
        std::fs::File::create(logs.join("worker.stderr.log")).map_err(|err| err.to_string())?;
    let mut command = Command::new(path("WHATRUST_COHERE_PYTHON")?);
    command
        .args(["-B", "-u"])
        .arg(path("WHATRUST_COHERE_SCRIPT")?)
        .arg("--stdio")
        .arg("--model")
        .arg(path("WHATRUST_COHERE_MODEL")?)
        .arg("--profile-dir")
        .arg(logs)
        .arg("--threads")
        .arg(std::env::var("WHATRUST_COHERE_THREADS").unwrap_or_else(|_| "4".into()))
        .stderr(stderr);
    if let Some(frames) = std::env::var_os("WHATRUST_COHERE_QNN_FRAMES") {
        command.args(["--encoder", "qnn", "--frames"]).arg(frames);
    }
    if let Some(graph) = std::env::var_os("WHATRUST_COHERE_ENCODER_GRAPH") {
        command.arg("--encoder-graph").arg(graph);
    }
    if let Some(cache) = std::env::var_os("WHATRUST_COHERE_CACHE_DIR") {
        command.arg("--qnn-cache").arg(cache);
    }
    let worker = Worker::spawn(&mut command, None)?;
    let ready = worker.ready.clone();
    *WORKER.lock().map_err(|err| err.to_string())? = Some(worker);
    Ok(ready)
}

pub(super) fn stop() -> Result<Option<Value>, String> {
    let worker = WORKER.lock().map_err(|err| err.to_string())?.take();
    worker.map(Worker::finish).transpose().map(Option::flatten)
}

pub(super) fn transcribe(audio: Vec<u8>) -> Result<String, &'static str> {
    let mut slot = WORKER.lock().map_err(|_| "cohere_worker")?;
    let result = slot
        .as_ref()
        .ok_or("cohere_worker")?
        .transcribe(Arc::new(audio));
    if result == Err("cohere_worker") {
        slot.take();
    }
    result
}
