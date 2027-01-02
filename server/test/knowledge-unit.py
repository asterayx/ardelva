"""Offline trust boundary. Only standard library dependencies in deployment."""

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "selfhost/knowledge"))
from install import checked, digest, encode, batches


class KnowledgePackage(unittest.TestCase):
    def test_history(self):
        from managed import history, clean_history
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            approved = {"P08": []}
            paths = []
            for n in range(7):
                folder = root / "stage"
                folder.mkdir()
                files = {}
                for file in ["README.md", "LICENSE", "SOURCES.md", "ATTRIBUTION.md"]:
                    (folder / file).write_text(str(n))
                    files[file] = digest(folder / file)
                manifest = folder / "manifest.yaml"
                manifest.write_text(encode(dict(id="P08", files=files, tables=[], redistribution_status="reviewed")))
                h = digest(manifest)
                approved["P08"].append(h)
                paths.append(root / ("P08-" + h[:16]))
                folder.rename(paths[-1])
            version = approved["P08"][5]
            targets = [dict(id="P08", current=version)]
            status = dict(sources=[dict(id="P08", mode="bundled", enabled=1, version=version)])
            unknown = root / "unknown"
            unknown.mkdir()
            paths[4].rename(unknown / "data")
            paths[4].symlink_to(unknown / "data")
            (paths[3] / "LICENSE").write_text("changed")
            args = root, targets, approved
            preview = history(*args, 1, status)
            self.assertEqual([v["reason"] for v in preview["versions"]],
                             ["newer", "current", "protected", "protected", "rollback", "remove", "remove"])
            self.assertGreater(preview["size"], 0)
            with self.assertRaises(SystemExit):
                history(*args, 0, status)
            with self.assertRaises(SystemExit):
                clean_history(*args, 2, preview["proof"], lambda: status)
            replaced = dict(sources=[dict(status["sources"][0], version="changed")])
            readings = iter([status, replaced])
            with self.assertRaises(SystemExit):
                clean_history(*args, 1, preview["proof"], lambda: next(readings))
            self.assertTrue(all(p.exists() for p in paths))
            (paths[0] / "README.md").write_text("modified")
            with self.assertRaises(SystemExit):
                clean_history(*args, 1, preview["proof"], lambda: status)
            fresh = history(*args, 1, status)
            clean_history(*args, 1, fresh["proof"], lambda: status)
            self.assertEqual([p.exists() for p in paths], [True, False, True, True, True, True, True])
            self.assertEqual(history(*args, 1, status)["size"], 0)
            self.assertTrue((unknown / "data" / "LICENSE").is_file())

    def test_connection_and_credential_boundary(self):
        import io
        import managed
        from unittest.mock import patch
        from urllib.error import HTTPError
        from urllib.request import Request

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            token = root / ".github-token"
            token.write_text("previous")
            assets = {name: dict(digest="sha256:" + managed.ARCHIVES[name], size=i, id=i)
                      for i, name in enumerate(sorted(set(managed.INDIVIDUAL.values())))}
            def check(value=""):
                return managed.check_release(root, "org/repo", value)
            with patch.object(managed, "release_assets", return_value=assets) as inventory, \
                    patch.object(managed, "open_asset", return_value=io.BytesIO(b"\x1f\x8b")) as sample:
                self.assertEqual(check(), dict(code="ok", tag=managed.TAG, count=11))
                inventory.assert_called_once_with("org/repo", "previous")
                sample.assert_called_once_with("org/repo", "previous", assets["P01.tar.gz"], probe=True)
                sample.return_value = io.BytesIO(b"<html>")
                self.assertEqual(check("new"), {"code": "asset"})
                assets["P01.tar.gz"]["digest"] = "changed"
                self.assertEqual(check("new"), {"code": "inventory"})
                self.assertEqual(sample.call_count, 2)
                for status, code in [(401, "access"), (403, "access"), (404, "access"),
                                     (429, "limited"), (500, "network")]:
                    inventory.side_effect = HTTPError("https://example.org/secret", status, "secret", {}, None)
                    self.assertEqual(check("new"), {"code": code})
            self.assertEqual(token.read_text(), "previous")
            other = root / "other"
            token.rename(other)
            token.symlink_to(other)
            with self.assertRaises(ValueError):
                managed.saved_token(root)
            req = Request("https://api.github.com/", headers={"Authorization":"Bearer new", "Range":"bytes=0-1"})
            hop = managed.AssetRedirect().redirect_request(req, None, 302, "", {},
                                                          "https://release-assets.githubusercontent.com/example")
            self.assertFalse(hop.has_header("Authorization"))
            self.assertEqual(hop.get_header("Range"), "bytes=0-1")

    def test_managed_archives(self):
        from managed import AssetRedirect, extract, prepare
        from urllib.request import Request

        handler = AssetRedirect()
        req = Request("https://api.github.com/", headers={"Authorization": "Bearer example"})
        with self.assertRaises(ValueError):
            handler.redirect_request(req, None, 302, "", {}, "https://example.org/redirect")
        redirected = handler.redirect_request(req, None, 302, "", {},
                                              "https://release-assets.githubusercontent.com/file")
        self.assertFalse(redirected.has_header("Authorization"))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "knowledge.tar.gz").write_bytes(b"bad")
            with self.assertRaisesRegex(ValueError, "digest"):
                extract(root, "knowledge.tar.gz", {"P08"})
            version = json.loads((Path(__file__).resolve().parents[1] /
                                  "selfhost/knowledge/approved.json").read_text())["P08"][-1]
            folder = root / ("P08-" + version[:16])
            folder.mkdir()
            (folder / "manifest.yaml").write_text("{}")
            with self.assertRaisesRegex(SystemExit, "integrity"):
                prepare(root, [{"id": "P08", "hash": version}], None)

    def test_personal_scripts(self):
        from personal.P08.run import HEX, calculate, change, najia
        from personal.P09.run import calculate as scan
        from personal.P10.run import calculate as trip
        from personal.P11.run import calculate as meal

        self.assertEqual(len(set(HEX)), 64)
        for bits in HEX:
            chart = najia(bits)
            self.assertEqual(abs(chart["shi"] - chart["ying"]), 3)
            self.assertEqual(len(chart["chart"]), 6)
            for dest in HEX:
                self.assertEqual(change(bits, [i + 1 for i in range(6) if bits[i] != dest[i]]), dest)
        self.assertEqual(calculate({"mode": "zhouyi", "lines": [9] * 6})["special"], "用九")
        self.assertEqual(calculate({"mode": "najia", "lines": [7] * 6, "date": "2024-02-10"})["day"], "甲辰")
        self.assertEqual(calculate({"mode": "meihua", "numbers": [8, 8]})["moving"], [4])
        with self.assertRaises(ValueError):
            calculate({"mode": "yilin", "lines": [0] * 6})
        self.assertEqual(scan(dict(text="明月", quote="月明"))["offset"], -1)
        self.assertEqual(scan(dict(text="明月", tones=["平仄"], pattern=["中平"]))["mismatches"], [[1, 2]])
        self.assertEqual(trip(dict(mode="distance", points=[[0, 0], [0, 1]]))["km"], 111.2)
        with self.assertRaises(ValueError):
            trip(dict(mode="time", instant="2026-01-01", zones=[]))
        food = dict(item="protein", unit="g", grams=200, per100=10, wastePercent=25)
        result = meal(dict(mode="nutrients", rows=[food, dict(food, per100=None)]))[0]
        self.assertEqual(result["knownSubtotal"], "15")
        self.assertIsNone(result["total"])
        self.assertEqual(result["missingRows"], [1])
        self.assertEqual(
            meal(dict(mode="shopping", rows=[dict(item="米", unit="g", quantity=20)], stock={"米/g": 30}))[0][
                "total"
            ],
            "0",
        )
        with self.assertRaises(ValueError):
            meal(dict(mode="nutrients", rows=[dict(food, wastePercent=101)]))

    def test_personal_assets(self):
        from personal import ROOT
        from personal.skills import CONFIG, companions
        from types import SimpleNamespace

        for code, n in zip(("P08", "P09", "P10", "P11"), (4, 7, 7, 8)):
            notes = {}
            tables = [dict(name=line.split("|")[3]) for line in CONFIG[code].splitlines()]
            companions(SimpleNamespace(id=code, prefix="test/", tables=tables, note=notes.__setitem__))
            roots = [p.removesuffix("SKILL.md") for p in notes if p.endswith("/SKILL.md")]
            self.assertEqual(len(roots), n)
            for root in roots:
                for f in ("scripts/run.py", "references.md", "template.md"):
                    self.assertTrue(notes[root + f])
            for name, url in json.loads((ROOT / code / "sources.json").read_text()).items():
                self.assertEqual(Path(name).name, name)
                self.assertTrue(url.startswith("https://"))

    def test_private_editions(self):
        from personal.P08.editions import assets, prepare, scans

        books = list(scans())
        self.assertEqual(len({b[0] for b in books}), 20)
        self.assertEqual(sum(b[4] for b in books), 1977)
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp)
            name, *_ = next(assets("scans"))
            (cache / name).write_bytes(b"changed")
            for basis in [" ", "fixture"]:
                with self.assertRaises(ValueError):
                    prepare("scans", cache / "review", basis, cache)
                self.assertFalse((cache / "review").exists())

    def test_transcriptions(self):
        import hashlib
        from unittest.mock import patch
        from personal.P08.editions import TRANSCRIPTIONS, transcription

        for key in TRANSCRIPTIONS:
            with self.assertRaisesRegex(ValueError, "edition changed"):
                list(transcription(key, b"changed"))
            sample = "卷首\n卷一\n" + "".join("易隐卷" + n + "\n正文\n" for n in "一二三四五六七八")
            data = sample.replace("\n", "\r\n").encode("utf-16")
            with patch.dict(TRANSCRIPTIONS, {key: ("", "", hashlib.sha256(data).hexdigest())}):
                chunks = list(transcription(key, data))
                self.assertEqual(len(chunks), 9 if key == "yiyin" else 1)
                self.assertEqual("".join(body for _, body in chunks), sample)

    def test_world_heritage(self):
        from personal.travel import unesco

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            meta = dict(
                license="CC BY-SA 4.0",
                modified="2026-12-27",
                license_url="https://creativecommons.org/licenses/by-sa/4.0/",
            )

            def rights():
                (path / "rights.json").write_text(json.dumps(dict(metas=dict(default=meta))))

            rights()
            site = dict(
                id_no="438",
                name_en="Wall",
                name_zh=None,
                category="Cultural",
                geo_point_2d=None,
                date_inscribed=1987,
                iso_codes=["CN"],
                states_names=["China"],
                region="Asia",
                criteria_txt="(i)",
                short_description_en="<b>A</b> &amp; B",
                short_description_zh=None,
            )
            data = path / "whc.json"
            data.write_text(json.dumps([site]))
            (row,) = unesco(path)
            self.assertEqual(row[9:12], (None, None, "A & B"))
            for invalid in [[site, site], [dict(site, geo_point_2d={"lat": -91, "lon": 10})]]:
                data.write_text(json.dumps(invalid))
                with self.assertRaises(ValueError):
                    list(unesco(path))
            data.write_text(json.dumps([site]))
            meta["license"] = "changed"
            rights()
            with self.assertRaises(ValueError):
                list(unesco(path))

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

    def test_offline_gate(self):
        from offline import PREFIX
        from offline_audit import audit, inspect_note

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "Text").mkdir()
            name = "Text/a.md"
            prefix = PREFIX["M02"]
            manifest = dict(id="M02", category="01", files=["README.md", name],
                            tables=[], offline_reading=1)
            (root / "manifest.yaml").write_text(json.dumps(manifest))
            (root / "README.md").write_text(f"[[{prefix}{name}|chapter]]")
            (root / name).write_text("# title\n[Read online](https://example.com)\nSource · example")
            with self.assertRaisesRegex(ValueError, "missing offline body"):
                audit(root)
            (root / name).write_text("A complete paragraph on feedback and mentorship. " * 3)
            with self.assertRaisesRegex(ValueError, "coverage regression"):
                audit(root)
            (root / "README.md").write_text("# Title")
            with self.assertRaisesRegex(ValueError, "missing local reading path"):
                audit(root)
            for bad in (f"[[{prefix}missing.md|broken]]", "![figure](https://example.com/f.png)"):
                with self.assertRaises(ValueError):
                    inspect_note(name, bad, prefix, set())

    def test_reading_continuations(self):
        from reading import join_parts, reading_text, sequence, has_verse
        self.assertFalse(has_verse("……。□□"))
        self.assertTrue(has_verse("黃帝者"))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            file = root / "Poems.csv"
            file.write_text("work,part,body\na,1,甲\na,2,乙\n")
            self.assertEqual(list(join_parts(root, "Poems", "work"))[0]["body"], "甲乙")
            file.write_text("work,part,body\na,1,甲\na,3,乙\n")
            with self.assertRaises(ValueError):
                list(join_parts(root, "Poems", "work"))
            self.assertFalse(reading_text("#+TITLE: 元数据\n<pb:1>"))
            notes = {}
            sequence(notes.__setitem__, "home.md", "目录", [("a.md","甲","一"), ("b.md","乙","二")])
            self.assertIn("b.md|下一篇", notes["a.md"])
            self.assertIn("a.md|上一篇", notes["b.md"])

    def test_archive_recovery(self):
        import errno
        import managed
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            name = "P01.tar.gz"
            full = "knowledge.tar.gz"
            approved = json.loads((managed.HERE / "approved.json").read_text())
            targets = [dict(id=k, hash=approved[k][-1]) for k in ("M01", "M02")]
            folders = {t["id"] + "-" + t["hash"][:16] for t in targets}
            (root / full).write_bytes(b"R3")
            with patch.dict(managed.PREVIOUS, {full: digest(root / full)}):
                with self.assertRaisesRegex(SystemExit, "missing-release"):
                    managed.prepare(root, targets, None)
                self.assertEqual((root / full).read_bytes(), b"R3")
                (root / name).write_bytes(b"truncated")
                with self.assertRaisesRegex(SystemExit, "archive"):
                    managed.prepare(root, targets, None)
                with patch.object(managed, "download", side_effect=TimeoutError()) as download:
                    with self.assertRaisesRegex(SystemExit, "download"):
                        managed.prepare(root, targets, "owner/repo")
                    download.assert_called_once_with("owner/repo", root, name)
                self.assertEqual((root / name).read_bytes(), b"truncated")
                self.assertEqual((root / full).read_bytes(), b"R3")
            (root / full).write_bytes(b"valid full")
            with patch.dict(managed.ARCHIVES, {full: digest(root / full)}), \
                    patch.object(managed, "download") as download, \
                    patch.object(managed, "extract", side_effect=OSError(errno.ENOSPC, "full")) as extract:
                with self.assertRaisesRegex(SystemExit, "storage"):
                    managed.prepare(root, targets, "owner/repo")
                extract.assert_called_once_with(root, full, folders)
                download.assert_not_called()
            (root / name).unlink()
            (root / name).symlink_to(root / full)
            with self.assertRaisesRegex(SystemExit, "unpack"):
                managed.prepare(root, targets, "owner/repo")

    def test_mixed_selection_extracts_full_archive_once(self):
        import managed
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            full = "knowledge.tar.gz"
            part = "P01.tar.gz"
            approved = json.loads((managed.HERE / "approved.json").read_text())
            targets = [dict(id=k, hash=approved[k][-1]) for k in ("M01", "M03")]
            folders = {t["id"] + "-" + t["hash"][:16] for t in targets}
            (root / part).write_bytes(b"part")
            (root / full).write_bytes(b"full")
            archives = {name: digest(root / name) for name in (part, full)}
            with patch.dict(managed.ARCHIVES, archives), patch.object(managed, "download") as download, \
                    patch.object(managed, "extract") as extract:
                # The mock produces no manifests. Verification must still reject the selection.
                with self.assertRaisesRegex(SystemExit, "integrity"):
                    managed.prepare(root, targets, "owner/repo")
                extract.assert_called_once_with(root, full, folders)
                download.assert_not_called()

    def test_replace_only_verified_archive(self):
        import managed
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            name = "P09.tar.gz"
            (root / name).write_bytes(b"R3")
            (root / ("r3-" + name)).write_bytes(b"existing")
            incoming = root / "download"
            incoming.write_bytes(b"bad download")
            with self.assertRaisesRegex(SystemExit, "archive"):
                managed.cache_download(incoming, root, name)
            self.assertEqual((root / name).read_bytes(), b"R3")
            self.assertFalse(list(root.glob("retained-*")))
            incoming.write_bytes(b"R4")
            with patch.dict(managed.ARCHIVES, {name: digest(incoming)}):
                managed.cache_download(incoming, root, name)
                self.assertEqual(managed.cached(root, name), "current")
            self.assertEqual((root / ("r3-" + name)).read_bytes(), b"existing")
            self.assertEqual([p.read_bytes() for p in root.glob("retained-*/" + name)], [b"R3"])

    def test_batches(self):
        items = [{"path": str(i), "text": "资料" * 1000} for i in range(211)]
        parts = list(batches(items))
        self.assertTrue(all(len(p.encode()) <= 450000 for p in parts))
        self.assertEqual(items, [i for p in parts for i in json.loads(p)])


if __name__ == "__main__":
    unittest.main()
