"""Download, verify and test the local Windows x64 Cohere transcription model."""
import argparse
import ctypes
import gzip
import hashlib
import importlib.util
import json
import math
from pathlib import Path
import shutil
import urllib.request

import numpy as np
import onnx
import onnxruntime as ort

MODELS = {
    "full": ("whisperian/cohere-transcribe-2.0-onnx", "071338ee1b32442cd2d9b2af49a00eed86765284", "621e79bf763d438eb635d3500311f520db256026bdcf7e30226867ba5f7671f0"),
    "nano": ("whisperian/cohere-transcribe-2.0-nano-onnx", "0f160e8363f4febc59b4d8524a12239995f25b5f", "116dbc63cec3d0e1b0400ae0cc97e834b6e8367229179e69c83798c566786a4f"),
}
FILES = {"encoder/model.onnx", "encoder/model.onnx.data", "cache_init/model.onnx", "cache_init/model.onnx.data", "decoder/model.onnx", "decoder/model.onnx.data", "frontend.f32", "tokenizer.json"}
FULL_MODEL_MIN_RAM_KIB = 24 * 1024 * 1024


def installed_ram_kib():
    """Read installed physical RAM, including memory reserved by hardware."""
    memory = ctypes.c_ulonglong()
    try:
        get_memory = ctypes.windll.kernel32.GetPhysicallyInstalledSystemMemory
        get_memory.argtypes = [ctypes.POINTER(ctypes.c_ulonglong)]
        get_memory.restype = ctypes.c_int
        if get_memory(ctypes.byref(memory)):
            return memory.value
    except (AttributeError, OSError):
        pass
    return None


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def download(url, dest, expected):
    dest.parent.mkdir(parents=True, exist_ok=True)
    print("Downloading " + dest.name, flush=True)
    request = urllib.request.Request(url, headers={"User-Agent": "whatRust-cohere-setup/1"})
    with urllib.request.urlopen(request, timeout=120) as response, dest.open("wb") as out:
        shutil.copyfileobj(response, out, 1024 * 1024)
    if digest(dest) != expected:
        raise ValueError("Checksum mismatch: " + dest.name)


def get_model(kind, directory):
    repo, revision, config_hash = MODELS[kind]
    base = "https://huggingface.co/" + repo + "/resolve/" + revision + "/"
    directory.mkdir(parents=True)
    config_path = directory / "config.json"
    download(base + "config.json", config_path, config_hash)
    config = json.loads(config_path.read_text(encoding="utf8"))
    bundle = config["onnx_bundle"]
    if set(bundle["files"]) != FILES or bundle["storage_block_bytes"] != 1048576:
        raise ValueError("Unexpected model file manifest")
    for name, entry in bundle["files"].items():
        asset = entry["asset"]
        if asset != name and asset != name + ".bsgz":
            raise ValueError("Unexpected model asset path")
        dest = directory / name
        packed = directory / (name + ".download")
        download(base + asset, packed, entry["asset_sha256"])
        dest.parent.mkdir(parents=True, exist_ok=True)
        if entry["encoding"] == "raw":
            packed.replace(dest)
        elif entry["encoding"] == "byte-shuffle-gzip-v1":
            with gzip.open(packed, "rb") as source, dest.open("wb") as target:
                remaining = entry["bytes"]
                while remaining:
                    count = min(remaining, bundle["storage_block_bytes"])
                    data = source.read(count)
                    if len(data) != count:
                        raise ValueError("Truncated model asset")
                    aligned = count // 4 * 4
                    target.write(np.frombuffer(data[:aligned], dtype=np.uint8).reshape(4, -1).T.tobytes())
                    target.write(data[aligned:])
                    remaining -= count
                if source.read(1):
                    raise ValueError("Oversized model asset")
            packed.unlink()
        else:
            raise ValueError("Unsupported model encoding")
        if dest.stat().st_size != entry["bytes"] or digest(dest) != entry["sha256"]:
            raise ValueError("Restored model checksum mismatch: " + name)
        entry.update(asset=name, encoding="raw", asset_bytes=entry["bytes"], asset_sha256=entry["sha256"])
    config_path.write_text(json.dumps(config), encoding="utf8")


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def gpu_device(root):
    """Run an actual operation on DirectML; a provider listed alone is not proof."""
    if "DmlExecutionProvider" not in ort.get_available_providers():
        return None
    from onnx import TensorProto, helper
    graph = helper.make_graph([helper.make_node("Relu", ["x"], ["y"])], "probe",
                              [helper.make_tensor_value_info("x", TensorProto.FLOAT, [1, 4])],
                              [helper.make_tensor_value_info("y", TensorProto.FLOAT, [1, 4])])
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 13)], ir_version=9)
    for device_id in range(8):
        options = ort.SessionOptions()
        options.enable_mem_pattern = False
        options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        options.enable_profiling = True
        options.profile_file_prefix = str(root / ("gpu-probe-" + str(device_id)))
        try:
            session = ort.InferenceSession(model.SerializeToString(), options, providers=[("DmlExecutionProvider", {"device_id": device_id}), "CPUExecutionProvider"])
            output = session.run(None, {"x": np.array([[-1, 2, -3, 4]], dtype=np.float32)})[0]
            profile = json.loads(Path(session.end_profiling()).read_text(encoding="utf8"))
            if np.array_equal(output, [[0, 2, 0, 4]]) and any(e.get("args", {}).get("provider") == "DmlExecutionProvider" for e in profile):
                return device_id
        except Exception as error:
            print("DirectML adapter " + str(device_id) + " unavailable: " + str(error), flush=True)
    return None


def verify_model(root, helper_dir, kind, device_id=0, backend=None):
    worker = load_module(helper_dir / "cohere-asr-pilot.py", "cohere_worker")
    model = root / "model"
    encoder = model / "encoder" / "directml.onnx"
    backend = backend or ("directml" if kind == "full" else "cpu")
    if backend == "directml":
        prepare = load_module(helper_dir / "prepare-cohere-directml-encoder.py", "cohere_prepare")
        prepare.prepare(model / "encoder" / "model.onnx", encoder)
    from types import SimpleNamespace
    args = SimpleNamespace(threads=8, model=model, encoder_graph=encoder if backend == "directml" else None,
                           encoder=backend, frames=None,
                           qnn_cache=None, no_qnn_profile=True, strict_encoder=False, profile_dir=root,
                           language="auto", device_id=device_id)
    config = json.loads((model / "config.json").read_text(encoding="utf8"))["onnx_bundle"]
    original = ort.InferenceSession
    def profiled(path, options, **kwargs):
        if backend in ("directml", "cuda") and Path(path) == (encoder if backend == "directml" else model / "encoder/model.onnx"):
            options.enable_profiling = True
            options.profile_file_prefix = str(root / "encoder-test")
        return original(path, options, **kwargs)
    ort.InferenceSession = profiled
    try:
        sessions, _ = worker.make_sessions(args)
    finally:
        ort.InferenceSession = original
    outputs = {output.name for output in sessions[0].get_outputs()}
    if outputs != {"last_hidden_state", "output.attention_mask"}:
        raise RuntimeError("The transcription encoder has unexpected outputs")
    tables = np.fromfile(model / "frontend.f32", dtype="<f4")
    tokenizer = worker.Tokenizer.from_file(str(model / "tokenizer.json"))
    audio = (0.1 * np.sin(np.arange(16000, dtype=np.float32) * (2 * math.pi * 440 / 16000))).astype(np.float32)
    result = worker.transcribe(audio, config, tables, sessions, tokenizer, args)
    if result["chunks"] != 1:
        raise RuntimeError("The model did not process the test audio")
    if backend in ("directml", "cuda"):
        profile = json.loads(Path(sessions[0].end_profiling()).read_text(encoding="utf8"))
        provider = "CUDAExecutionProvider" if backend == "cuda" else "DmlExecutionProvider"
        if not any(e.get("args", {}).get("provider") == provider for e in profile):
            raise RuntimeError("The encoder did not run on the GPU")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--helper-dir", type=Path, required=True)
    parser.add_argument("--model-preference", choices=("nano", "full"), default="nano")
    parser.add_argument("--verify-cuda", choices=("nano", "full"))
    args = parser.parse_args()
    if args.verify_cuda:
        verify_model(args.root, args.helper_dir, args.verify_cuda, backend="cuda")
        print("CUDA model inference verified.", flush=True)
        return
    ram_kib = installed_ram_kib()
    eligible = ram_kib is not None and ram_kib >= FULL_MODEL_MIN_RAM_KIB
    if args.model_preference == "full" and not eligible:
        print("Less than 24 GB of installed RAM, or RAM could not be detected; using Nano.", flush=True)
    device_id = gpu_device(args.root) if args.model_preference == "full" and eligible else None
    kind = "full" if device_id is not None else "nano"
    print("Selected Cohere " + kind, flush=True)
    get_model(kind, args.root / "model")
    try:
        verify_model(args.root, args.helper_dir, kind, device_id or 0)
    except Exception as exc:
        if kind != "full":
            raise
        print("GPU model test failed; installing Nano for CPU: " + str(exc), flush=True)
        shutil.rmtree(args.root / "model")
        kind = "nano"
        get_model(kind, args.root / "model")
        verify_model(args.root, args.helper_dir, kind, 0)
    if kind == "full":
        (args.root / "gpu-device.txt").write_text(str(device_id), encoding="ascii")
    (args.root / "model-kind.txt").write_text(kind, encoding="ascii")
    print("Cohere " + kind + " passed its local inference test.", flush=True)


if __name__ == "__main__":
    main()
