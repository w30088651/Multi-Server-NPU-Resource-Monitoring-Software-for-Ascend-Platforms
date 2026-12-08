from pathlib import Path
import json
import os
import shutil
import sys
import tempfile
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
MANAGER = ROOT / "ssh-manager-run"
sys.path.insert(0, str(MANAGER))
test_root = ROOT / "deliverables"
test_root.mkdir(parents=True, exist_ok=True)
state = Path(tempfile.mkdtemp(prefix=".ssh-window-test-", dir=test_root))
os.environ["SSH_MANAGER_STATE_DIR"] = str(state)
os.environ["SSH_MANAGER_NODES_JSON"] = json.dumps({
    "ep9": {"ip": "192.0.2.9", "port": 22},
    "ep128": {"ip": "192.0.2.128", "port": 22},
})

try:
    from ssh_manager import client, config
    assert list(config.ALL_NODES) == ["ep9", "ep128"]

    os.environ["SSH_MANAGER_NODES_JSON"] = json.dumps({"ep129": {"ip": "192.0.2.129"}})
    try:
        import importlib
        importlib.reload(config)
        raise AssertionError("ep129 should be rejected")
    except RuntimeError:
        pass

    expected = {"hidden": 0, "normal": 1, "maximized": 3, "minimized": 6}
    for name, show_window in expected.items():
        os.environ["SSH_DAEMON_WINDOW_STATE"] = name
        with mock.patch.object(client, "info", side_effect=[None, {"port": 1}]), \
             mock.patch.object(client, "healthy", return_value=True), \
             mock.patch.object(client.subprocess, "Popen") as popen:
            client.ensure_daemon()
            startup = popen.call_args.kwargs["startupinfo"]
            assert startup.wShowWindow == show_window, (name, startup.wShowWindow)
    print(json.dumps({"validation": "PASS", "nodes": ["ep9", "ep128"], "windowModes": expected}))
finally:
    shutil.rmtree(state, ignore_errors=True)
