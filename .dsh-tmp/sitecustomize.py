import os
import uuid
import tempfile

class _SandboxSafeTD:
    def __init__(self, *a, **k):
        base = os.environ.get("TEMP") or os.environ.get("TMP") or os.getcwd()
        self.name = os.path.join(base, "td_" + uuid.uuid4().hex)
        os.makedirs(self.name, exist_ok=True)
    def cleanup(self):
        return None
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False
    def __del__(self):
        return None

tempfile.TemporaryDirectory = _SandboxSafeTD
