//! Local full Cohere Transcribe 2 inference on Windows.
use serde::Deserialize;
use serde_json::Value;
use std::io::{self, BufRead, BufReader, Write};
use std::os::windows::{io::OwnedHandle, process::CommandExt};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager};

type Transcription = Result<String, &'static str>;
const WORKER_SCRIPT: &[u8] = include_bytes!("../../scripts/cohere-asr-pilot.py");

struct Request {
    audio: Arc<Vec<u8>>,
    reply: mpsc::Sender<Transcription>,
}

pub(crate) struct Worker {
    requests: mpsc::Sender<Request>,
    _summary: mpsc::Receiver<io::Result<Option<Value>>>,
    _job: OwnedHandle,
    pub(crate) ready: Value,
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Config {
    bundle_dir: PathBuf,
    #[serde(default)]
    qnn_encoder: String,
    #[serde(default)]
    model: Model,
    #[serde(default)]
    gpu_device_id: u32,
    #[serde(default)]
    cuda: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Model {
    #[default]
    Full,
    Nano,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Device {
    Npu,
    Gpu,
    Cuda,
    Cpu,
}

fn fallback_device(device: Device, model: Model) -> Device {
    if device == Device::Cuda && model == Model::Full {
        Device::Gpu
    } else {
        Device::Cpu
    }
}

#[cfg(test)]
mod fallback_tests {
    use super::{fallback_device, transcription_timeout, valid_config, Config, Device, Model};
    use std::time::Duration;

    #[test]
    fn cuda_falls_back_to_the_existing_backend_then_cpu() {
        assert_eq!(fallback_device(Device::Cuda, Model::Full), Device::Gpu);
        assert_eq!(fallback_device(Device::Gpu, Model::Full), Device::Cpu);
        assert_eq!(fallback_device(Device::Cuda, Model::Nano), Device::Cpu);
        assert_eq!(fallback_device(Device::Npu, Model::Full), Device::Cpu);
    }

    #[test]
    fn timeout_scales_with_wav_length_and_is_bounded() {
        assert_eq!(transcription_timeout(44), Duration::from_secs(180));
        assert_eq!(
            transcription_timeout(44 + 32000 * 120),
            Duration::from_secs(1380)
        );
        assert_eq!(transcription_timeout(usize::MAX), Duration::from_secs(3300));
    }

    #[test]
    fn legacy_cpu_config_does_not_require_an_npu_encoder() {
        let mut config: Config = serde_json::from_value(serde_json::json!({
            "bundle_dir": "C:\\whatrust\\cohere", "model": "nano"
        }))
        .unwrap();
        assert!(valid_config(&config));
        config.qnn_encoder = "../outside.onnx".into();
        assert!(!valid_config(&config));
        config.qnn_encoder = "encoder.onnx".into();
        assert!(valid_config(&config));
    }
}

fn transcription_timeout(wav_bytes: usize) -> Duration {
    // Input is mono 16 kHz, 16-bit PCM. Allow ten seconds of processing
    // per second of audio plus startup slack, within the transcript claim.
    let seconds = wav_bytes.saturating_sub(44) / 32_000;
    Duration::from_secs(
        (seconds as u64)
            .saturating_mul(10)
            .saturating_add(180)
            .min(3300),
    )
}

struct Engine {
    config: Config,
    device: Device,
    worker: Option<Worker>,
}

static ENGINE: Mutex<Option<Engine>> = Mutex::new(None);

fn config_file(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join("cohere-asr.json"))
}

pub(crate) fn configured(app: &AppHandle) -> bool {
    config_file(app).is_some_and(|path| path.is_file())
}

fn load_config(app: &AppHandle) -> Result<Config, &'static str> {
    let path = config_file(app).ok_or("cohere_config")?;
    let config: Config = serde_json::from_slice(&std::fs::read(path).map_err(|_| "cohere_config")?)
        .map_err(|_| "cohere_config")?;
    if !valid_config(&config) {
        return Err("cohere_config");
    }
    Ok(config)
}

fn valid_config(config: &Config) -> bool {
    let mut components = Path::new(&config.qnn_encoder).components();
    config.bundle_dir.is_absolute()
        && (config.qnn_encoder.is_empty()
            || (matches!(components.next(), Some(Component::Normal(_)))
                && components.next().is_none()
                && config.qnn_encoder.ends_with(".onnx")))
}

pub(crate) fn status(app: &AppHandle) -> (bool, &'static str) {
    let Ok(config) = load_config(app) else {
        return (
            false,
            if cfg!(target_arch = "aarch64") && configured(app) {
                "The existing Cohere configuration is invalid. Restore the previous configuration."
            } else {
                "Cohere Transcribe 2 is not configured. Set it up in Settings > Transcription."
            },
        );
    };
    if python_executable(&config.bundle_dir).is_none()
        || !config.bundle_dir.join("model/config.json").is_file()
        || !config.bundle_dir.join("model/encoder/model.onnx").is_file()
    {
        return (
            false,
            if cfg!(target_arch = "aarch64") {
                "The existing Cohere model or runtime is missing. Restore the previous installation."
            } else {
                "The Cohere model or runtime is missing. Choose repair in Settings > Transcription."
            },
        );
    }
    if cfg!(target_arch = "aarch64") && config.model == Model::Nano && config.qnn_encoder.is_empty()
    {
        return (true, "Cohere Transcribe 2 Nano is configured for CPU transcription on Windows ARM. Use Reinstall to repair it.");
    }
    let detail = match ENGINE.try_lock() {
        Ok(engine) => match engine.as_ref().filter(|engine| engine.config == config) {
            Some(engine) if engine.worker.is_some() && engine.device == Device::Cuda => {
                "Cohere Transcribe 2 is using NVIDIA CUDA for the encoder."
            }
            Some(engine) if engine.worker.is_some() && engine.config.model == Model::Nano => {
                "Cohere Transcribe 2 Nano is using the CPU."
            }
            Some(engine) if engine.worker.is_some() && engine.device == Device::Cpu => {
                "Cohere Transcribe 2 (2B) is using CPU fallback."
            }
            Some(engine) if engine.worker.is_some() && engine.device == Device::Gpu => {
                "Cohere Transcribe 2 (2B) has DirectML enabled; unsupported operations use the CPU."
            }
            Some(engine) if engine.worker.is_some() => "Cohere Transcribe 2 (2B) is using the NPU.",
            _ if config.cuda => {
                "Cohere Transcribe 2 is configured to try NVIDIA CUDA with fallback."
            }
            _ if config.model == Model::Nano => {
                "Cohere Transcribe 2 Nano is configured to use the CPU."
            }
            _ if cfg!(target_arch = "x86_64") => {
                "Cohere Transcribe 2 (2B) is configured to try DirectML with CPU fallback."
            }
            _ => "Cohere Transcribe 2 (2B) is configured with automatic CPU fallback.",
        },
        Err(_) => "Cohere Transcribe 2 (2B) is loading or transcribing.",
    };
    (true, detail)
}

fn python_executable(root: &Path) -> Option<PathBuf> {
    [
        root.join("python/python.exe"),
        root.join("python/Scripts/python.exe"),
    ]
    .into_iter()
    .find(|path| path.is_file())
}

impl Engine {
    fn spawn(&self) -> Result<Worker, String> {
        let root = &self.config.bundle_dir;
        let model = root.join("model");
        let logs = root.join("app-logs");
        std::fs::create_dir_all(&logs).map_err(|err| err.to_string())?;
        let stderr = std::fs::File::create(logs.join(match self.device {
            Device::Npu => "qnn.stderr.log",
            Device::Gpu => "directml.stderr.log",
            Device::Cuda => "cuda.stderr.log",
            Device::Cpu => "cpu.stderr.log",
        }))
        .map_err(|err| err.to_string())?;
        let python = if self.device == Device::Cuda {
            root.join("cuda-python/python.exe")
        } else {
            python_executable(root).ok_or("The Python runtime is missing")?
        };
        if !python.is_file() {
            return Err("The Python runtime is missing".into());
        }
        let mut command = Command::new(python);
        // The worker program is embedded in the app. Pass it over the private
        // pipe so neither a writable script nor a long command line is needed.
        command.args(["-I", "-B", "-u", "-c",
            "import struct,sys; f=sys.stdin.buffer; n,=struct.unpack('<I',f.read(4)); exec(compile(f.read(n),'cohere-asr','exec'))",
            "--stdio", "--threads", "8"])
            .arg("--model").arg(&model)
            .arg("--profile-dir").arg(logs)
            .stderr(stderr);
        if self.device == Device::Npu {
            let encoder = model.join("encoder").join(&self.config.qnn_encoder);
            if !encoder.is_file() {
                return Err("The compiled-model source graph is missing".into());
            }
            command
                .args(["--encoder", "qnn", "--frames", "3008", "--no-qnn-profile"])
                .arg("--encoder-graph")
                .arg(encoder)
                .arg("--qnn-cache")
                .arg(root.join("qnn-compiled-cache"));
        } else if self.device == Device::Cuda {
            command.args(["--encoder", "cuda", "--device-id", "0"]);
        } else if self.device == Device::Gpu {
            let encoder = model.join("encoder/directml.onnx");
            if !encoder.is_file() {
                return Err("The DirectML encoder graph is missing".into());
            }
            command
                .args(["--encoder", "directml", "--encoder-graph"])
                .arg(encoder)
                .arg("--device-id")
                .arg(self.config.gpu_device_id.to_string());
        }
        let worker = Worker::spawn(&mut command, Some(WORKER_SCRIPT))?;
        let expected = match self.device {
            Device::Npu => "QNNExecutionProvider",
            Device::Gpu => "DmlExecutionProvider",
            Device::Cuda => "CUDAExecutionProvider",
            Device::Cpu => "CPUExecutionProvider",
        };
        if !worker.ready["encoder_providers"]
            .as_array()
            .is_some_and(|providers| providers.iter().any(|provider| provider == expected))
        {
            return Err(format!("The Cohere worker did not start {expected}"));
        }
        Ok(worker)
    }

    fn select_fallback(&mut self, reason: &str) {
        crate::dlog::log(&format!(
            "cohere: switching transcription backend ({reason})"
        ));
        self.worker = None;
        self.device = fallback_device(self.device, self.config.model);
    }

    fn ensure_started(&mut self) -> Result<(), &'static str> {
        if self.worker.is_none() {
            loop {
                match self.spawn() {
                    Ok(worker) => {
                        crate::dlog::log(match self.device {
                            Device::Npu => "cohere: NPU worker ready",
                            Device::Gpu => "cohere: DirectML worker ready",
                            Device::Cuda => "cohere: CUDA worker ready",
                            Device::Cpu => "cohere: CPU worker ready",
                        });
                        self.worker = Some(worker);
                        return Ok(());
                    }
                    Err(reason) if self.device != Device::Cpu => self.select_fallback(&reason),
                    Err(reason) => {
                        crate::dlog::log(&format!("cohere: CPU startup failed ({reason})"));
                        return Err("cohere_start");
                    }
                }
            }
        }
        Ok(())
    }

    fn transcribe(&mut self, audio: Vec<u8>) -> Transcription {
        let audio = Arc::new(audio);
        loop {
            self.ensure_started()?;
            match self.request(audio.clone()) {
                Err(reason @ ("cohere_encoder" | "cohere_worker"))
                    if self.device != Device::Cpu =>
                {
                    self.select_fallback(reason);
                }
                result => return result,
            }
        }
    }

    fn request(&mut self, audio: Arc<Vec<u8>>) -> Transcription {
        let result = self
            .worker
            .as_ref()
            .ok_or("cohere_start")?
            .transcribe(audio);
        if result == Err("cohere_worker") {
            self.worker = None;
        }
        result
    }
}

fn with_engine<T>(
    app: &AppHandle,
    run: impl FnOnce(&mut Engine) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    let config = load_config(app)?;
    let mut slot = ENGINE.lock().map_err(|_| "cohere_worker")?;
    if let Some(engine) = slot.as_mut().filter(|engine| engine.config == config) {
        return run(engine);
    }
    crate::geniex::shutdown();
    let device = if config.cuda && cfg!(target_arch = "x86_64") {
        Device::Cuda
    } else if config.model == Model::Nano {
        Device::Cpu
    } else if cfg!(target_arch = "aarch64") && !config.qnn_encoder.is_empty() {
        Device::Npu
    } else if cfg!(target_arch = "aarch64") {
        Device::Cpu
    } else {
        Device::Gpu
    };
    let engine = slot.insert(Engine {
        config,
        device,
        worker: None,
    });
    run(engine)
}

pub(crate) fn transcribe(app: &AppHandle, audio: Vec<u8>) -> Transcription {
    with_engine(app, |engine| engine.transcribe(audio))
}

pub(crate) fn load(app: &AppHandle) -> Result<(), &'static str> {
    with_engine(app, Engine::ensure_started)
}

pub(crate) fn shutdown() {
    if let Ok(mut engine) = ENGINE.try_lock() {
        engine.take();
    }
}

#[cfg(target_arch = "aarch64")]
pub(crate) fn deactivate() {
    if let Ok(mut engine) = ENGINE.lock() {
        engine.take();
    }
}

impl Worker {
    pub(crate) fn spawn(
        command: &mut Command,
        bootstrap: Option<&'static [u8]>,
    ) -> Result<Self, String> {
        command
            .creation_flags(0x08000000)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut child = command.spawn().map_err(|err| err.to_string())?;
        let job = crate::geniex::own_process(&child).map_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
            "Could not attach the Cohere worker to a Windows job"
        })?;
        let mut input = child.stdin.take().ok_or("Missing Cohere worker stdin")?;
        let output = child.stdout.take().ok_or("Missing Cohere worker stdout")?;
        let (ready_tx, ready_rx) = mpsc::channel();
        let (requests, pending) = mpsc::channel::<Request>();
        let (summary_tx, summary) = mpsc::channel();
        std::thread::spawn(move || {
            let mut output = BufReader::new(output);
            let ready = (|| {
                if let Some(script) = bootstrap {
                    let size = u32::try_from(script.len()).map_err(io::Error::other)?;
                    input.write_all(&size.to_le_bytes())?;
                    input.write_all(script)?;
                }
                read_record(&mut output)
            })();
            let started = ready.as_ref().is_ok_and(Option::is_some);
            if ready_tx.send(ready).is_ok() && started {
                let result = (|| {
                    for request in pending {
                        let size = u32::try_from(request.audio.len()).map_err(io::Error::other)?;
                        input.write_all(&size.to_le_bytes())?;
                        input.write_all(&request.audio)?;
                        let response = read_record(&mut output)?.ok_or_else(|| {
                            io::Error::new(
                                io::ErrorKind::UnexpectedEof,
                                "Cohere worker closed stdout",
                            )
                        })?;
                        let reply = if let Some(text) = response.get("text").and_then(Value::as_str)
                        {
                            Ok(text.to_owned())
                        } else if response.get("error").and_then(Value::as_str).is_some() {
                            Err(match response.get("code").and_then(Value::as_str) {
                                Some("invalid_audio") => "invalid_audio",
                                Some("cohere_encoder") => "cohere_encoder",
                                _ => "cohere_inference",
                            })
                        } else {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "Invalid Cohere response",
                            ));
                        };
                        let _ = request.reply.send(reply);
                    }
                    Ok(())
                })();
                drop(input);
                // A QNN worker emits a final profile record when it gets EOF.
                let _ = summary_tx.send(result.and_then(|_| read_record(&mut output)));
            }
            let _ = child.wait();
        });
        let ready = ready_rx
            .recv_timeout(Duration::from_secs(180))
            .map_err(|err| format!("Cohere worker startup failed ({err}). See worker.stderr.log."))?
            .map_err(|err| err.to_string())?
            .ok_or("Cohere worker exited during startup. See worker.stderr.log.")?;
        if ready.get("startup_seconds").is_none() {
            return Err("Cohere worker did not report startup".into());
        }
        Ok(Self {
            requests,
            _summary: summary,
            _job: job,
            ready,
        })
    }

    #[cfg(all(debug_assertions, target_arch = "aarch64"))]
    pub(crate) fn finish(self) -> Result<Option<Value>, String> {
        let Worker {
            requests,
            _summary: summary,
            _job: job,
            ..
        } = self;
        drop(requests);
        let result = summary.recv_timeout(Duration::from_secs(10));
        drop(job);
        result
            .map_err(|err| format!("Cohere worker did not finish ({err}). See worker.stderr.log."))?
            .map_err(|err| err.to_string())
    }

    pub(crate) fn transcribe(&self, audio: Arc<Vec<u8>>) -> Transcription {
        let (reply, response) = mpsc::channel();
        let timeout = transcription_timeout(audio.len());
        self.requests
            .send(Request { audio, reply })
            .map_err(|_| "cohere_worker")?;
        response
            .recv_timeout(timeout)
            .map_err(|_| "cohere_worker")?
    }
}

fn read_record(output: &mut impl BufRead) -> io::Result<Option<Value>> {
    let mut line = String::new();
    if output.read_line(&mut line)? == 0 {
        return Ok(None);
    }
    serde_json::from_str(&line)
        .map(Some)
        .map_err(io::Error::other)
}
