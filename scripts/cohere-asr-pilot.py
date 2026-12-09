"""Benchmark the full Whisperian Cohere Transcribe 2 export on Windows ARM64.

Use the export's unpack.py before running this script. The graph contract,
prompts, and feature tables come from whisperian/cohere-transcribe-2.0-onnx
(Apache-2.0), an export of CohereLabs/cohere-transcribe-2.0. The hardware
pilot used revision 071338ee1b32442cd2d9b2af49a00eed86765284, native ARM64
ONNX Runtime 1.29.0, and onnxruntime-qnn 2.8.0.

For QNN, use prepare-cohere-qnn-encoder.py to write the stabilized encoder
beside the original. Pass that file with --encoder-graph and use --encoder qnn
--frames 3008. Keep the profile files in a separate directory for each run.
Use --qnn-cache to persist the compiled encoder across process restarts. In
the Windows ARM64 smoke build, set WHATRUST_COHERE_CACHE_DIR instead.

The isolated whatRust smoke test uses --stdio. Set WHATRUST_ASR_VOICE_REFERENCE
and WHATRUST_ASR_VIDEO_REFERENCE to UTF-8 files containing the expected words
for the media passed through WHATRUST_ASR_TEST_WAV and WHATRUST_ASR_TEST_VIDEO.
"""

import argparse
from hashlib import file_digest, sha256
from io import BytesIO
import json
from pathlib import Path
import platform
import struct
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from uuid import uuid4
import wave

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


class EncoderFailure(RuntimeError):
    """The same audio can be retried with the CPU encoder."""


def read_audio(ffmpeg, path):
    result = subprocess.run(
        [str(ffmpeg), "-nostdin", "-v", "error", "-i", str(path), "-map", "0:a:0",
         "-ar", "16000", "-ac", "1", "-c:a", "pcm_f32le", "-f", "f32le", "pipe:1"],
        check=True, stdout=subprocess.PIPE,
    )
    return np.frombuffer(result.stdout, dtype="<f4")


def extract_features(audio, tables, config, frames):
    hop = config["hop_size"]
    fft_size = config["fft_size"]
    window_size = config["window_size"]
    valid_frames = len(audio) // hop
    if valid_frames < 2:
        raise ValueError("A clip must contain at least 20 ms of audio")

    rng = np.random.default_rng(len(audio))
    dithered = audio + config["dither"] * rng.standard_normal(len(audio), dtype=np.float32)
    emphasized = dithered.copy()
    emphasized[1:] -= config["preemphasis"] * dithered[:-1]
    padded = np.pad(emphasized, fft_size // 2)
    windows = np.lib.stride_tricks.sliding_window_view(padded, fft_size)[::hop]
    left = (fft_size - window_size) // 2
    window = np.pad(tables[:window_size], (left, fft_size - window_size - left))
    spectrum = np.fft.rfft(windows[:valid_frames] * window, axis=1)
    power = (spectrum.real ** 2 + spectrum.imag ** 2).astype(np.float32)
    mel_filters = tables[window_size:].reshape(config["feature_bins"], -1)
    log_mel = np.log(power @ mel_filters.T + 2 ** -24)
    normalized = (log_mel - log_mel.mean(axis=0)) / (log_mel.std(axis=0, ddof=1) + 1e-5)

    frame_count = frames or len(windows)
    features = np.zeros((1, frame_count, config["feature_bins"]), dtype=np.float32)
    features[0, :valid_frames] = normalized
    attention_mask = np.arange(frame_count)[None, :] < valid_frames
    return {"input_features": features, "input.attention_mask": attention_mask}


def split_audio(audio, config, frames):
    maximum = config["max_chunk_samples"]
    if frames:
        maximum = min(maximum, frames * config["hop_size"])
    energy_window = config["energy_window_samples"]
    boundary_search = min(config["boundary_search_samples"], maximum // 2)
    minimum = 2 * config["hop_size"]
    start = 0
    while start < len(audio):
        end = min(start + maximum, len(audio))
        if len(audio) - end < minimum and len(audio) - start > maximum:
            end -= minimum
        if end < len(audio):
            candidates = range(end - boundary_search, end - energy_window, energy_window)
            end = min(candidates, key=lambda offset: np.mean(audio[offset:offset + energy_window] ** 2),
                      default=end)
        yield audio[start:end]
        start = end


def canonical(name):
    return name.removeprefix("input.").removeprefix("output.")


def sha256_file(path):
    with path.open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def qnn_cache_key(graph, args, qnn, device, provider_options):
    import onnx

    # DXCore IDs can change across Windows boots. Use the device's PnP identity
    # and driver version to keep the key stable across app and system restarts.
    query = ("Get-CimInstance Win32_PnPSignedDriver -Filter \"DeviceName LIKE '%Hexagon%'\" | "
             "ForEach-Object { $_.DeviceID + ':' + $_.DriverVersion }")
    drivers = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", query],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10,
        creationflags=subprocess.CREATE_NO_WINDOW,
    ).stdout.splitlines()
    if not any(drivers):
        raise ValueError("The Qualcomm driver version could not be determined")

    source = onnx.load(graph, load_external_data=False)
    locations = {item.value for initializer in source.graph.initializer for item in initializer.external_data
                 if item.key == "location"}
    inputs = {name: sha256_file((graph.parent / name).resolve()) for name in sorted(locations)}
    configuration = {
        "schema": 1,
        "graph": sha256_file(graph),
        "external_data": inputs,
        "machine": platform.machine(),
        "windows_build": platform.version(),
        "npu_vendor": device.device.vendor_id,
        "drivers": sorted(driver.hex() for driver in drivers if driver),
        "ort": ort.__version__,
        "qnn": qnn.__version__,
        "frames": args.frames,
        "strict_encoder": args.strict_encoder,
        "optimization": "basic",
        "provider": provider_options,
    }
    return sha256(json.dumps(configuration, sort_keys=True).encode()).hexdigest()


def cache_manifest(directory):
    return {path.name: sha256_file(path) for path in directory.iterdir()
            if path.is_file() and path.name != "manifest.json"}


def cached_encoder(graph, args, qnn, device, provider_options, session):
    try:
        args.qnn_cache.mkdir(parents=True, exist_ok=True)
        key = qnn_cache_key(graph, args, qnn, device, provider_options)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"QNN cache unavailable: {error}", file=sys.stderr, flush=True)
        return session(graph), "unavailable"

    entry = args.qnn_cache / key
    context_name = "encoder.ctx.onnx"
    manifest_name = "manifest.json"
    if entry.is_dir():
        try:
            manifest = json.loads((entry / manifest_name).read_text(encoding="utf-8"))
            if not isinstance(manifest, dict) or context_name not in manifest or cache_manifest(entry) != manifest:
                raise ValueError("Compiled encoder checksum failed")
            return session(entry / context_name), "hit"
        except (OSError, ValueError, *ORT_ERRORS) as error:
            print(f"Rebuilding rejected QNN cache: {error}", file=sys.stderr, flush=True)
            try:
                entry.rename(args.qnn_cache / f"rejected-{key}-{uuid4().hex}")
            except FileNotFoundError:
                pass
            except OSError as rename_error:
                print(f"Unable to move rejected QNN cache: {rename_error}", file=sys.stderr, flush=True)
                return session(graph), "unavailable"

    # Each process compiles in its own staging directory. Only a complete,
    # checksummed set of files is published, and a concurrent winner is kept.
    try:
        with TemporaryDirectory(prefix="building-", dir=args.qnn_cache) as directory:
            stage = Path(directory)
            encoder = session(graph, stage / context_name)
            try:
                if not (stage / context_name).is_file() or not any(stage.glob("*.bin")):
                    raise ValueError("QNN did not generate a complete compiled encoder")
                manifest = cache_manifest(stage)
                (stage / manifest_name).write_text(json.dumps(manifest), encoding="utf-8")
                try:
                    stage.rename(entry)
                except FileExistsError:
                    pass
            except (OSError, ValueError) as error:
                print(f"Could not save QNN cache: {error}", file=sys.stderr, flush=True)
                return encoder, "unavailable"
            return encoder, "compiled"
    except (OSError, ValueError, *ORT_ERRORS) as error:
        print(f"Could not compile QNN cache: {error}", file=sys.stderr, flush=True)
        return session(graph), "unavailable"


ORT_ERRORS = (ort.capi.onnxruntime_pybind11_state.Fail,
              ort.capi.onnxruntime_pybind11_state.InvalidArgument,
              ort.capi.onnxruntime_pybind11_state.InvalidGraph,
              ort.capi.onnxruntime_pybind11_state.NoSuchFile,
              ort.capi.onnxruntime_pybind11_state.RuntimeException)


def make_sessions(args):
    def options():
        config = ort.SessionOptions()
        config.intra_op_num_threads = args.threads
        config.inter_op_num_threads = 1
        config.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
        return config

    encoder_path = args.encoder_graph or args.model / "encoder/model.onnx"
    cache_status = "off"
    if args.encoder == "qnn":
        import onnxruntime_qnn as qnn

        ort.register_execution_provider_library("QNNExecutionProvider", qnn.get_library_path())
        devices = [device for device in ort.get_ep_devices()
                   if device.ep_name == "QNNExecutionProvider"
                   and device.device.type == ort.OrtHardwareDeviceType.NPU]
        if not devices:
            raise RuntimeError("QNN did not detect a local NPU")
        provider_options = {
            "backend_path": qnn.get_qnn_htp_path(),
            "htp_performance_mode": "burst",
            "htp_graph_finalization_optimization_mode": "1",
            "num_graph_prepare_threads": str(args.threads),
        }

        def qnn_session(path, save_context=None):
            encoder_options = options()
            encoder_options.enable_cpu_mem_arena = False
            encoder_options.add_free_dimension_override_by_name("s37", args.frames)
            encoder_options.add_free_dimension_override_by_name("s75", 128)
            diagnostics = {}
            if not args.no_qnn_profile:
                encoder_options.enable_profiling = True
                encoder_options.profile_file_prefix = str(args.profile_dir / "ort-encoder")
                diagnostics = {
                    "profiling_level": "detailed",
                    "profiling_file_path": str(args.profile_dir / "qnn-encoder.csv"),
                    "enable_framework_op_trace": "1",
                    "framework_op_trace_dir": str(args.profile_dir),
                }
            if args.strict_encoder:
                encoder_options.add_session_config_entry("session.disable_cpu_ep_fallback", "1")
            if save_context:
                encoder_options.add_session_config_entry("ep.context_enable", "1")
                encoder_options.add_session_config_entry("ep.context_embed_mode", "0")
                encoder_options.add_session_config_entry("ep.context_file_path", str(save_context))
            encoder_options.add_provider_for_devices(devices[:1], {**provider_options, **diagnostics})
            encoder = ort.InferenceSession(str(path), encoder_options)
            if "QNNExecutionProvider" not in encoder.get_providers():
                raise ValueError("Encoder session did not initialize QNN")
            return encoder

        if args.qnn_cache:
            encoder, cache_status = cached_encoder(encoder_path, args, qnn, devices[0], provider_options, qnn_session)
        else:
            encoder = qnn_session(encoder_path)
    elif args.encoder == "cuda":
        if "CUDAExecutionProvider" not in ort.get_available_providers():
            raise RuntimeError("ONNX Runtime CUDA is unavailable")
        # ORT may silently fall back to CPU when its CUDA DLLs cannot load.
        if hasattr(ort, "preload_dlls"):
            ort.preload_dlls()
        encoder_options = options()
        encoder = ort.InferenceSession(str(encoder_path), encoder_options,
                                       providers=[("CUDAExecutionProvider", {"device_id": args.device_id}), "CPUExecutionProvider"])
        if "CUDAExecutionProvider" not in encoder.get_providers():
            raise RuntimeError("Encoder session did not initialize CUDA")
        encoder.disable_fallback()
    elif args.encoder == "directml":
        if "DmlExecutionProvider" not in ort.get_available_providers():
            raise RuntimeError("ONNX Runtime DirectML is unavailable")
        encoder_options = options()
        encoder_options.enable_mem_pattern = False
        encoder_options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        encoder = ort.InferenceSession(str(encoder_path), encoder_options,
                                       providers=[("DmlExecutionProvider", {"device_id": args.device_id}), "CPUExecutionProvider"])
        if "DmlExecutionProvider" not in encoder.get_providers():
            raise RuntimeError("Encoder session did not initialize DirectML")
    else:
        encoder_options = options()
        encoder_options.enable_cpu_mem_arena = False
        encoder = ort.InferenceSession(str(encoder_path), encoder_options, providers=["CPUExecutionProvider"])
    cache_options = options()
    cache_options.enable_cpu_mem_arena = False
    cache = ort.InferenceSession(str(args.model / "cache_init/model.onnx"), cache_options,
                                 providers=["CPUExecutionProvider"])
    decoder = ort.InferenceSession(str(args.model / "decoder/model.onnx"), options(),
                                   providers=["CPUExecutionProvider"])
    return (encoder, cache, decoder), cache_status


def transcribe_chunk(pcm, config, tables, sessions, tokenizer, args):
    encoder, cache, decoder = sessions
    features = extract_features(pcm, tables, config, args.frames)
    started = time.perf_counter()
    try:
        hidden, mask = encoder.run(["last_hidden_state", "output.attention_mask"], features)
    except ORT_ERRORS as error:
        raise EncoderFailure(str(error)) from error
    encoder_time = time.perf_counter() - started
    if not np.isfinite(hidden).all():
        raise EncoderFailure("Encoder returned nonfinite features")
    if not mask.any():
        raise EncoderFailure("Encoder masked every frame of the audio")
    values = {"encoder_outputs.last_hidden_state": hidden, "encoder_outputs.attention_mask": mask}
    cache_output = cache.run(None, {item.name: values[canonical(item.name)] for item in cache.get_inputs()})
    values.update((canonical(item.name), value) for item, value in zip(cache.get_outputs(), cache_output))
    del values["encoder_outputs.last_hidden_state"], hidden

    decoder_inputs = [(item.name, canonical(item.name)) for item in decoder.get_inputs()]
    decoder_outputs = [canonical(item.name) for item in decoder.get_outputs()]
    prompt = config["prompts"][args.language]["verbatim"]
    if any(name == "position_ids" for name, _ in decoder_inputs):
        values["cross_bias"] = np.where(mask[:, None, None, :], np.float32(0), np.float32(-1e4))
        for item in decoder.get_inputs():
            if item.name.startswith("past_key_values."):
                values[item.name] = np.zeros((1, int(item.shape[1]), 0, int(item.shape[3])), dtype=np.float32)
        tokens, position, generated = prompt, 0, []
        for _ in range(config["max_length"] - len(prompt)):
            values["input_ids"] = np.asarray([tokens], dtype=np.int64)
            values["position_ids"] = np.arange(position, position + len(tokens), dtype=np.int64)[None, :]
            result = decoder.run(None, {name: values[key] for name, key in decoder_inputs})
            outputs = dict(zip(decoder_outputs, result))
            logits = outputs["logits"][0, -1]
            if not np.isfinite(logits).all():
                raise RuntimeError("Decoder returned nonfinite logits")
            token = int(logits.argmax())
            if token == config["eos_token_id"]:
                return tokenizer.decode(generated, skip_special_tokens=True).strip(), encoder_time
            generated.append(token)
            position += len(tokens)
            tokens = [token]
            values.update(("past_key_values." + key.removeprefix("present."), value)
                          for key, value in outputs.items() if key.startswith("present."))
        raise RuntimeError("Cohere reached its token limit before completing a chunk")

    for item in decoder.get_inputs():
        if "self_attention_cache" in item.name:
            values[canonical(item.name)] = np.zeros((1, int(item.shape[1]), 0, int(item.shape[3])), dtype=np.float32)

    def step(token):
        values["decoder_input_ids"] = np.array([[token]], dtype=np.int64)
        result = decoder.run(None, {name: values[key] for name, key in decoder_inputs})
        outputs = dict(zip(decoder_outputs, result))
        values.update((key, value) for key, value in outputs.items() if key.startswith("cache."))
        logits = outputs["logits"]
        if not np.isfinite(logits).all():
            raise RuntimeError("Decoder returned nonfinite logits")
        return int(logits.argmax())

    for token in prompt:
        next_token = step(token)
    generated = []
    for _ in range(config["max_length"] - len(prompt)):
        if next_token == config["eos_token_id"]:
            return tokenizer.decode(generated, skip_special_tokens=True).strip(), encoder_time
        generated.append(next_token)
        next_token = step(next_token)
    raise RuntimeError("Cohere reached its token limit before completing a chunk")


def transcribe(pcm, config, tables, sessions, tokenizer, args):
    if len(pcm) < 2 * config["hop_size"] or not np.isfinite(pcm).all():
        raise ValueError("Invalid PCM audio")
    parts = [transcribe_chunk(chunk, config, tables, sessions, tokenizer, args)
             for chunk in split_audio(pcm, config, args.frames) if chunk.any()]
    return {
        "audio_seconds": len(pcm) / 16000,
        "encoder_seconds": round(sum(seconds for _, seconds in parts), 3),
        "chunks": len(parts),
        "text": " ".join(text for text, _ in parts if text),
    }


def decode_wav(data):
    with wave.open(BytesIO(data)) as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 16000):
            raise ValueError("Expected mono 16 kHz 16-bit PCM")
        frames = audio.getnframes()
        pcm = audio.readframes(frames)
        if len(pcm) != frames * 2:
            raise ValueError("Truncated WAV audio data")
    return np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768


def serve_wav(config, tables, sessions, tokenizer, args):
    """Accept length-prefixed WAV bytes from the isolated whatRust smoke test."""
    incoming = sys.stdin.buffer
    while header := incoming.read(4):
        if len(header) != 4:
            raise ValueError("Truncated request header")
        size, = struct.unpack("<I", header)
        if size > 20 * 1024 * 1024:
            raise ValueError("WAV exceeds the app limit")
        data = incoming.read(size)
        if len(data) != size:
            raise ValueError("Truncated WAV request")
        try:
            result = transcribe(decode_wav(data), config, tables, sessions, tokenizer, args)
        except (ValueError, wave.Error, EOFError) as exc:
            print(str(exc), file=sys.stderr, flush=True)
            result = {"error": str(exc), "code": "invalid_audio"}
        except EncoderFailure as exc:
            print(str(exc), file=sys.stderr, flush=True)
            result = {"error": str(exc), "code": "cohere_encoder"}
        except (RuntimeError, *ORT_ERRORS) as exc:
            print(str(exc), file=sys.stderr, flush=True)
            result = {"error": str(exc), "code": "cohere_inference"}
        print(json.dumps(result, ensure_ascii=True), flush=True)


def summarize_qnn_profile(profile_path):
    events = json.loads(Path(profile_path).read_text(encoding="utf-8"))
    runs = [event for event in events if event["name"] == "model_run"]
    accelerator = [event for event in events if event["name"] == "Accelerator (execute) time"
                   and event.get("args", {}).get("qnn_operation") == "execute"
                   and event.get("args", {}).get("unit") == "US" and event["dur"] > 0]
    verified_runs = sum(any(run["ts"] <= event["ts"] < run["ts"] + run["dur"] for event in accelerator)
                        for run in runs)
    return {
        "ort_profile": profile_path,
        "encoder_runs": len(runs),
        "npu_encoder_runs": verified_runs,
        "qnn_context_load_events": sum(event.get("args", {}).get("qnn_operation") == "context_load"
                                       for event in events),
        "accelerator_execute_us": [event["dur"] for event in accelerator],
        "npu_verified": bool(runs) and verified_runs == len(runs),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--ffmpeg", type=Path)
    parser.add_argument("--encoder-graph", type=Path, help="Use an experimental encoder graph with the same inputs and outputs")
    parser.add_argument("--stdio", action="store_true", help="Run as the smoke test's WAV worker")
    parser.add_argument("--encoder", choices=("cpu", "qnn", "directml", "cuda"), default="cpu")
    parser.add_argument("--device-id", type=int, default=0, help="DirectML GPU adapter index")
    parser.add_argument("--frames", type=int, help="Pad to this many 10 ms frames")
    parser.add_argument("--strict-encoder", action="store_true", help="Forbid fallback inside the QNN encoder")
    parser.add_argument("--profile-dir", type=Path, default=Path.cwd())
    parser.add_argument("--qnn-cache", type=Path, help="Directory for persistent compiled QNN encoders")
    parser.add_argument("--no-qnn-profile", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--repeat", type=int, default=1)
    parser.add_argument("--language", default="auto")
    parser.add_argument("audio", type=Path, nargs="*")
    args = parser.parse_args()
    if args.threads < 1 or args.repeat < 1 or args.device_id < 0 or (args.frames is not None and args.frames < 100):
        parser.error("Use positive threads/repeat and at least 100 frames for fixed windows")
    if args.encoder == "qnn" and not args.frames:
        parser.error("QNN requires --frames")
    if args.qnn_cache and args.encoder != "qnn":
        parser.error("--qnn-cache requires --encoder qnn")
    if args.no_qnn_profile and (args.encoder != "qnn" or not args.stdio):
        parser.error("--no-qnn-profile is only for the app's QNN worker")
    if (args.stdio and args.audio) or (not args.stdio and (not args.audio or not args.ffmpeg)):
        parser.error("Use --stdio or provide --ffmpeg and at least one media path")
    args.profile_dir = args.profile_dir.resolve()
    args.profile_dir.mkdir(parents=True, exist_ok=True)
    args.model = args.model.resolve()
    if args.qnn_cache:
        args.qnn_cache = args.qnn_cache.resolve()
    config = json.loads((args.model / "config.json").read_text(encoding="utf-8"))["onnx_bundle"]
    if config["source"]["repository"] not in ("CohereLabs/cohere-transcribe-2.0", "CohereLabs/cohere-transcribe-2.0-nano"):
        parser.error("Use a supported Cohere Transcribe 2 export")
    if args.language not in config["prompts"]:
        parser.error("Unsupported language")

    ort.disable_telemetry_events()
    start = time.perf_counter()
    sessions, cache_status = make_sessions(args)
    tables = np.fromfile(args.model / "frontend.f32", dtype="<f4")
    tokenizer = Tokenizer.from_file(str(args.model / "tokenizer.json"))
    print(json.dumps({"startup_seconds": round(time.perf_counter() - start, 3),
                      "encoder_providers": sessions[0].get_providers(),
                      "compiled_cache": cache_status}), flush=True)
    profile = None
    try:
        if args.stdio:
            serve_wav(config, tables, sessions, tokenizer, args)
        else:
            for repetition in range(1, args.repeat + 1):
                for path in args.audio:
                    start = time.perf_counter()
                    pcm = read_audio(args.ffmpeg, path)
                    result = transcribe(pcm, config, tables, sessions, tokenizer, args)
                    result.update(file=path.name, repetition=repetition, seconds=round(time.perf_counter() - start, 3))
                    print(json.dumps(result, ensure_ascii=True), flush=True)
    finally:
        if args.encoder == "qnn" and not args.no_qnn_profile:
            profile = summarize_qnn_profile(sessions[0].end_profiling())
            print(json.dumps(profile), flush=True)
    if profile is not None and not profile["npu_verified"]:
        raise RuntimeError("QNN profiling did not prove NPU execution for every encoder run")


if __name__ == "__main__":
    main()
