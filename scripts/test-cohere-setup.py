"""Exercise model selection without downloading large model files."""
import importlib.util
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

path = Path(__file__).resolve().parent.parent / "src-tauri/windows/cohere-setup.py"
spec = importlib.util.spec_from_file_location("cohere_setup", path)
setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup)


class SelectionTests(unittest.TestCase):
    def run_setup(self, gpu, fail_full=False, fail_nano=False, ram_kib=24 * 1024 * 1024, preference='full'):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            selected = []
            def get_model(kind, directory):
                selected.append(kind)
                directory.mkdir()
            def verify_model(root, helpers, kind, device_id):
                self.assertEqual(device_id, 2 if kind == "full" else 0)
                if (kind == "full" and fail_full) or (kind == "nano" and fail_nano):
                    raise RuntimeError("inference failed")
            args = ["setup", "--root", str(root), "--helper-dir", str(root), "--model-preference", preference]
            with patch.object(sys, "argv", args), patch.object(setup, "installed_ram_kib", return_value=ram_kib), \
                    patch.object(setup, "gpu_device", return_value=2 if gpu else None) as probe, \
                    patch.object(setup, "get_model", side_effect=get_model), \
                    patch.object(setup, "verify_model", side_effect=verify_model):
                if fail_nano:
                    with self.assertRaises(RuntimeError):
                        setup.main()
                    self.assertFalse((root / "model-kind.txt").exists())
                else:
                    setup.main()
                    self.assertEqual((root / "model-kind.txt").read_text(), selected[-1])
                if preference == 'nano' or ram_kib is None or ram_kib < 24 * 1024 * 1024:
                    probe.assert_not_called()
            return selected

    def test_gpu_uses_full(self):
        self.assertEqual(self.run_setup(True), ["full"])

    def test_nano_choice_is_respected_even_with_gpu_and_memory(self):
        self.assertEqual(self.run_setup(True, preference='nano'), ["nano"])

    def test_below_24_gib_uses_nano_even_with_gpu(self):
        self.assertEqual(self.run_setup(True, ram_kib=24 * 1024 * 1024 - 1), ["nano"])

    def test_unknown_memory_uses_nano(self):
        self.assertEqual(self.run_setup(True, ram_kib=None), ["nano"])

    def test_no_gpu_uses_nano(self):
        self.assertEqual(self.run_setup(False), ["nano"])

    def test_gpu_model_failure_uses_nano(self):
        self.assertEqual(self.run_setup(True, fail_full=True), ["full", "nano"])

    def test_nano_failure_does_not_publish_success(self):
        self.assertEqual(self.run_setup(False, fail_nano=True), ["nano"])


if __name__ == "__main__":
    unittest.main()
