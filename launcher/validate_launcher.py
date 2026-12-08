from pathlib import Path
import json
import socket
import subprocess
import sys
import time
from urllib import error, request

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else ROOT / "deliverables" / "Compute-Dashboard-v2-Portable"
LAUNCHER = PACKAGE / "Dashboard.exe"
DATA = PACKAGE / "app-v2" / "data"
SETTINGS_PATH = DATA / "settings.json"
BACKUP_NAMES = ("servers.json", "credentials.json", "settings.json", "dashboard-port.txt", "dashboard-launch.log")
backup = {name: (DATA / name).read_bytes() if (DATA / name).exists() else None for name in BACKUP_NAMES}


def restore_data():
    for name, content in backup.items():
        path = DATA / name
        if content is None:
            path.unlink(missing_ok=True)
        else:
            path.write_bytes(content)


def api(path, method="GET", body=None):
    req = request.Request(
        BASE + path, method=method,
        data=json.dumps(body).encode("utf-8") if body is not None else None,
        headers={"Content-Type": "application/json"} if body is not None else {},
    )
    with request.urlopen(req, timeout=8) as response:
        return json.loads(response.read().decode("utf-8"))


def ready():
    try:
        api("api/servers")
        return True
    except Exception:
        return False


def shutdown():
    req = request.Request(
        BASE + "api/shutdown", data=b"{}", method="POST",
        headers={"Content-Type": "application/json", "X-Dashboard-Command": "shutdown"},
    )
    with request.urlopen(req, timeout=8) as response:
        return response.status == 200


with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
BASE = f"http://127.0.0.1:{port}/"

try:
    DATA.mkdir(parents=True, exist_ok=True)
    (DATA / "servers.json").write_text(json.dumps({"version": 1, "revision": 0, "updatedAt": None, "servers": []}), encoding="utf-8")
    (DATA / "credentials.json").write_text(json.dumps({"version": 1, "credentials": {}}), encoding="utf-8")
    SETTINGS_PATH.write_text(json.dumps({
        "version": 1, "lastPort": 7100, "maxMonitorServers": 8, "sshDaemonWindow": "minimized", "npuPollIntervalSeconds": 2,
    }), encoding="utf-8")

    listener = socket.socket()
    try:
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", port))
        listener.listen(5)
        occupied = subprocess.run(
            [str(LAUNCHER), "--autostart", "--port", str(port), "--quiet"],
            cwd=PACKAGE, capture_output=True, text=True, timeout=15,
        )
        if occupied.returncode == 0:
            raise RuntimeError("occupied port was not rejected")
    finally:
        listener.close()

    started = subprocess.run(
        [str(LAUNCHER), "--autostart", "--port", str(port), "--quiet"],
        cwd=PACKAGE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=75,
    )
    if started.returncode != 0:
        raise RuntimeError(f"launcher failed with code {started.returncode}")
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and not ready():
        time.sleep(0.25)
    if not ready():
        raise RuntimeError("dashboard did not become ready on the configured port")
    saved = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
    if int(saved["lastPort"]) != port:
        raise RuntimeError("last used port was not written to settings.json")

    configuration = api("api/servers")
    if configuration["settings"]["lastPort"] != port:
        raise RuntimeError("backend did not reload the launcher-updated port")
    configuration = api("api/settings", "PUT", {"maxMonitorServers": 12, "sshDaemonWindow": "hidden", "npuPollIntervalSeconds": 5})
    if (configuration["settings"]["maxMonitorServers"] != 12 or configuration["settings"]["sshDaemonWindow"] != "hidden"
            or configuration["settings"]["npuPollIntervalSeconds"] != 5):
        raise RuntimeError("system settings API did not persist values")
    saved = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
    if saved["maxMonitorServers"] != 12 or saved["sshDaemonWindow"] != "hidden" or saved["npuPollIntervalSeconds"] != 5:
        raise RuntimeError("system settings JSON content mismatch")
    try:
        api("api/settings", "PUT", {"maxMonitorServers": 0, "sshDaemonWindow": "invalid", "npuPollIntervalSeconds": 0})
        raise RuntimeError("invalid settings were accepted")
    except error.HTTPError as exc:
        if exc.code != 400:
            raise

    subprocess.run([str(LAUNCHER), "--stop", "--port", str(port), "--quiet"], cwd=PACKAGE, check=True, timeout=15)
    deadline = time.monotonic() + 35
    while time.monotonic() < deadline and ready():
        time.sleep(0.25)
    if ready():
        raise RuntimeError("dashboard did not stop")
    saved = json.loads(SETTINGS_PATH.read_text(encoding="utf-8"))
    if (int(saved["lastPort"]) != port or saved["maxMonitorServers"] != 12
            or saved["sshDaemonWindow"] != "hidden" or saved["npuPollIntervalSeconds"] != 5):
        raise RuntimeError("settings did not persist after shutdown")
    print(json.dumps({
        "validation": "PASS", "configuredPort": port, "maxMonitorServers": 12,
        "sshDaemonWindow": "hidden", "npuPollIntervalSeconds": 5, "occupiedPortRejected": True,
        "settingsPersistedAfterShutdown": True, "cleanShutdown": True,
    }, ensure_ascii=False))
finally:
    try:
        if ready():
            shutdown()
    except Exception:
        pass
    restore_data()
