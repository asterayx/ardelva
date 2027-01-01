"""Offline trust boundary. Only standard library dependencies in deployment."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "selfhost/knowledge"))
from install import checked, digest, encode, batches


class KnowledgePackage(unittest.TestCase):
    def test_pins(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            for name in ["LICENSE", "SOURCES.md", "README.md", "ATTRIBUTION.md", "table.csv"]:
                (path / name).write_text("a\n")
            manifest = {
                "id": "T01",
                "files": {f.name: digest(f) for f in path.iterdir()},
                "tables": [{"file": "table.csv"}],
                "redistribution_status": "reviewed",
            }
            file = path / "manifest.yaml"
            file.write_text(encode(manifest))
            approved = {"T01": [digest(file)]}
            self.assertEqual(checked(path, approved)[1], manifest)
            with self.assertRaises(ValueError):
                checked(path, {})
            (path / "table.csv").write_text("b\n")
            with self.assertRaises(ValueError):
                checked(path, approved)
            (path / "table.csv").write_text("a\n")
            (path / "injection.md").symlink_to(path / "README.md")
            with self.assertRaises(ValueError):
                checked(path, approved)
            (path / "injection.md").unlink()
            manifest["redistribution_status"] = "quarantined"
            file.write_text(encode(manifest))
            with self.assertRaises(ValueError):
                checked(path, {"T01": [digest(file)]})

    def test_batches(self):
        items = [{"path": str(i), "text": "资料" * 1000} for i in range(211)]
        parts = list(batches(items))
        self.assertTrue(all(len(p.encode()) <= 450000 for p in parts))
        self.assertEqual(items, [i for p in parts for i in json.loads(p)])


if __name__ == "__main__":
    unittest.main()
