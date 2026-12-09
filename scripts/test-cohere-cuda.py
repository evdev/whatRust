"""Check that CUDA setup fails closed rather than reporting CPU as GPU."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

path = Path(__file__).with_name('cohere-asr-pilot.py')
spec = importlib.util.spec_from_file_location('cohere_worker', path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class CudaSelectionTests(unittest.TestCase):
    def args(self):
        return SimpleNamespace(threads=2, model=Path('.'), encoder_graph=None,
                               encoder='cuda', device_id=0)

    def test_missing_cuda_provider_is_rejected(self):
        with patch.object(worker.ort, 'get_available_providers', return_value=['CPUExecutionProvider']):
            with self.assertRaisesRegex(RuntimeError, 'CUDA is unavailable'):
                worker.make_sessions(self.args())

    def test_silent_cpu_fallback_is_rejected(self):
        session = SimpleNamespace(get_providers=lambda: ['CPUExecutionProvider'])
        with patch.object(worker.ort, 'get_available_providers', return_value=['CUDAExecutionProvider']), \
             patch.object(worker.ort, 'preload_dlls', create=True), \
             patch.object(worker.ort, 'InferenceSession', return_value=session):
            with self.assertRaisesRegex(RuntimeError, 'did not initialize CUDA'):
                worker.make_sessions(self.args())


if __name__ == '__main__':
    unittest.main()
