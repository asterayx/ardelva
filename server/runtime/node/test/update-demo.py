"""Exercise a real stopped snapshot, failed upgrade and retry on install.sh's disposable project."""
import json
import os
from pathlib import Path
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
        assert output(*source.compose(), "ps", "-q", "tools") == tools


exercise()
print("Verified demo app upgrade, rollback, same-volume data protection and idempotency")
