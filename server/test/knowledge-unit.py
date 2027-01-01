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

    def test_nasa_illustrations(self):
        folder = Path(__file__).resolve().parents[1] / "selfhost/knowledge"
        mapping = json.loads((folder / "nasa-figures.json").read_text())
        self.assertEqual(len(mapping), 75)
        codes = {code for group in mapping.values() for code in group.split(",")}
        self.assertEqual(sum(c.startswith("F") for c in codes), 46)
        self.assertEqual(sum(c.startswith("T") for c in codes), 22)
        self.assertEqual(mapping["seh_table_6-6_1_p1.jpg"], "T6.6-1")
        self.assertNotIn("M05", json.loads((folder / "approved.json").read_text()))
        self.assertEqual(
            json.loads((folder / "editions.json").read_text())["M05"]["redistribution_status"], "quarantined"
        )

    def test_external_policy(self):
        from direct import allowed

        folder = Path(__file__).resolve().parents[1] / "selfhost/knowledge"
        catalog = json.loads((folder / "../../src/org/knowledgeCatalog.json").read_text())
        external = {s["id"] for s in catalog["sources"] if s.get("install_mode") == "external_install"}
        self.assertEqual(external, {"M05", "M11"})
        self.assertFalse(external.intersection(json.loads((folder / "approved.json").read_text())))
        for url in (
            "http://www.nasa.gov/",
            "https://www.nasa.gov.example/",
            "https://www.nasa.gov@localhost/",
            "https://learn.microsoft.com/",
        ):
            with self.assertRaises(ValueError):
                allowed("M05", url)
        allowed("M05", "https://science.nasa.gov/handbook.pdf")
        allowed("M11", "https://learn.microsoft.com/en-us/azure/architecture/")

    def test_external_conversion(self):
        try:
            import bs4, markdownify  # noqa: F401
        except ImportError:
            self.skipTest("install selfhost/knowledge/requirements.txt for conversion tests")
        from unittest.mock import patch
        from external import prepare, documents, external_inventory, inventory
        from azure import validate

        def fixture(url, file):
            file.parent.mkdir(parents=True, exist_ok=True)
            if file.suffix == ".svg":
                file.write_text(
                    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>'
                )
            else:
                file.write_text(
                    f'<link rel="canonical" href="{url}"><main><h1>Test</h1><div class="content">'
                    + "<p>Internal test only</p>" * 100
                    + '<img src="diagram.svg" alt="Test diagram"></div></main>'
                )
            return file

        with tempfile.TemporaryDirectory() as tmp, patch("direct.downloader", return_value=fixture):
            work = Path(tmp) / "new"
            prepare("M11", work, "TEST-ONLY")
            path = next((work / "review").iterdir())
            version, meta = inventory(path)
            with self.assertRaises(ValueError):
                checked(path, {"M11": [version]})
            for source, digest, basis in (
                ("M05", version, "TEST-ONLY"),
                ("M11", "0" * 64, "TEST-ONLY"),
                ("M11", version, "OTHER"),
            ):
                with self.assertRaises(ValueError):
                    external_inventory(source, path, digest, basis)
            external_inventory("M11", path, version, "TEST-ONLY")
            notes, assets = documents(path, meta)
            self.assertEqual(
                len(
                    [n for n in notes if "![[07. Engineering & Product Development/M11/Assets/" in n["text"]]
                ),
                13,
            )
            self.assertIn("images.json", assets)
            image = next((path / "Assets").iterdir())
            image.write_text('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')
            with self.assertRaises(ValueError):
                validate(image)
            with self.assertRaises(ValueError):
                external_inventory("M11", path, version, "TEST-ONLY")

    def test_batches(self):
        items = [{"path": str(i), "text": "资料" * 1000} for i in range(211)]
        parts = list(batches(items))
        self.assertTrue(all(len(p.encode()) <= 450000 for p in parts))
        self.assertEqual(items, [i for p in parts for i in json.loads(p)])


if __name__ == "__main__":
    unittest.main()
