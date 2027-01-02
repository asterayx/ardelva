"""Exercise a real stopped snapshot, failed upgrade and retry on install.sh's disposable project."""
import json
import os
from pathlib import Path
import subprocess
import runpy
import tempfile
from unittest.mock import patch

api = runpy.run_path(str(Path(__file__).resolve().parents[1] / "update-demo.py"))
Deployment = api["Deployment"]
output = api["output"]
project = os.environ["COMPOSE_PROJECT_NAME"]
assert project.startswith("test-") and project.endswith("-source")
os.umask(0o077)
source = Deployment(project)
tools = output(*source.compose(), "ps", "-q", "tools")
original = Path(".env").read_bytes()
target = "1" * 40
assert target != source.old and tools


def candidate(old, new, tag):
    # Only substitute the release marker. The real Node server and tools stay intact.
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "version.json").write_text(json.dumps({"hash": new}))
        (root / "Dockerfile").write_text(
            f"FROM {source.ref}\nCOPY --chown=node:node version.json /app/client/version.json\n")
        api["run"]("docker", "build", "--pull=false", "-t", tag, tmp)


def exercise():
    # Never contact demo or fetch sources inside release verification.
    with patch.dict(Deployment.update.__globals__, latest=lambda: target, build=candidate):
        source.update(True)
        assert not Path(".ardelva-updates").exists()
        probe = Deployment.probe

        def reject(self, wanted, image):
            probe(self, wanted, image)
            if wanted == target:
                api["run"]("docker", "exec", self.container, "touch", "/data/node-v1/failed-probe")
                raise RuntimeError("injected failed probe")

        with patch.object(Deployment, "probe", reject):
            try:
                source.update(False)
                raise AssertionError("expected a failed health check")
            except RuntimeError as error:
                assert str(error) == "injected failed probe"
        assert Path(".env").read_bytes() == original
        rolled_back = Deployment(project)
        assert rolled_back.old == source.old
        api["run"]("docker", "exec", source.container, "test", "!", "-e", "/data/node-v1/failed-probe")
        rolled_back.update(False)
        updated = Deployment(project)
        assert updated.old == target
        updated.update(False)
        assert Deployment(project).before["Id"] == updated.before["Id"]
        assert len(list(Path(".ardelva-updates").glob("*/snapshot.ok"))) == 2
        root = Path(".ardelva-updates")
        first, = root.glob("*/success.json")
        legacy = first.parent
        first.unlink()  # Same layout as the original updater.
        failed, = [p for p in root.iterdir() if p != legacy]
        _, old_tag = (legacy / "versions.txt").read_text().splitlines()[0].split()
        env = Deployment.update.__globals__

        def exists(path):
            return subprocess.call(["docker", "exec", source.container, "test", "-e",
                                    "/data/.demo-" + path]) == 0

        def tagged(tag):
            return subprocess.call(["docker", "image", "inspect", tag],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0

        def upgrade(instance, digit, keep=1):
            with patch.dict(env, latest=lambda: digit * 40):
                instance.update(False, keep)
                next_app = Deployment(project)
                assert next_app.old == digit * 40
                return next_app

        second = upgrade(updated, "2", keep=2)
        second.cleanup(1, preview=True)
        assert legacy.exists() and exists(legacy.name + "/node-v1/catalog.db") and tagged(old_tag)
        second_tag = second.ref
        middle, = root.glob("*/success.json")
        previous = middle.parent
        rollback = (previous / "versions.txt").read_text().split()[1]
        third = upgrade(second, "3")
        assert not legacy.exists() and not previous.exists()
        assert not exists(legacy.name) and not exists(previous.name)
        assert not tagged(old_tag) and not tagged(rollback) and not tagged(updated.ref)
        assert tagged(source.ref) and tagged(second_tag) and tagged(third.ref)
        retained, = root.glob("*/success.json")
        assert exists(retained.parent.name + "/node-v1/catalog.db")
        assert tagged((retained.parent / "versions.txt").read_text().split()[1])

        # Cleanup errors never trigger a deployment rollback. Standalone cleanup
        # needs no remote version and does not replace the running container.
        with patch.object(Deployment, "cleanup", side_effect=RuntimeError("injected cleanup failure")):
            fourth = upgrade(third, "4")
        assert retained.exists() and tagged(second_tag)
        fourth.cleanup(1)
        fourth.cleanup(1)
        assert not retained.exists() and not tagged(second_tag)
        assert tagged(third.ref) and tagged(fourth.ref)
        assert len(list(root.glob("*/success.json"))) == 1
        assert failed.exists() and exists(failed.name + "/failed/failed-probe")
        assert Deployment(project).before["Id"] == fourth.before["Id"]
        assert output(*source.compose(), "ps", "-q", "tools") == tools
        print("Verified rollback retention, legacy cleanup, preview and failure isolation")


exercise()
print("Verified demo app upgrade, rollback, same-volume data protection and idempotency")
