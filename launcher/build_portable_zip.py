from pathlib import Path
import hashlib
import json
import os
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "deliverables" / "Compute-Dashboard-v2-Portable"
OUTPUT = ROOT / "deliverables" / "Compute-Dashboard-v2-Windows-Portable.zip"
TEMP = OUTPUT.with_suffix(".zip.tmp")
PREFIX = "Compute-Dashboard-v2-Portable"


def excluded(relative: Path) -> bool:
    parts = set(relative.parts)
    posix = relative.as_posix()
    if "__pycache__" in parts or ".venv" in parts or ".git" in parts:
        return True
    if ".ssh-manager-instances" in parts or ".ssh-manager" in parts:
        return True
    if relative.suffix.lower() in {".pyc", ".pyo"}:
        return True
    if posix.startswith("app-v2/data/"):
        return True
    if posix in {"app-v2/service_info.txt", "service_info.txt", "ssh-manager-run/known_hosts"}:
        return True
    if posix == "open-browser.mjs" or posix.endswith("dashboard-launch.log"):
        return True
    return False


def write_bytes(archive: ZipFile, name: str, data: bytes):
    info = ZipInfo(f"{PREFIX}/{name}")
    info.date_time = (2026, 12, 8, 0, 0, 0)
    info.compress_type = ZIP_DEFLATED
    info.external_attr = 0o600 << 16
    archive.writestr(info, data)


with ZipFile(TEMP, "w", compression=ZIP_DEFLATED, compresslevel=6, allowZip64=True) as archive:
    for directory, dirnames, filenames in os.walk(SOURCE):
        current = Path(directory)
        relative_dir = current.relative_to(SOURCE)
        dirnames[:] = sorted(
            name for name in dirnames
            if not excluded(relative_dir / name) and name not in {".ssh-manager-instances", ".ssh-manager"}
        )
        for filename in sorted(filenames):
            path = current / filename
            relative = path.relative_to(SOURCE)
            if excluded(relative):
                continue
            archive.write(path, f"{PREFIX}/{relative.as_posix()}")
    write_bytes(archive, "app-v2/data/servers.json", json.dumps({
        "version": 1, "revision": 0, "updatedAt": None, "servers": [],
    }, ensure_ascii=False, indent=2).encode("utf-8") + b"\n")
    write_bytes(archive, "app-v2/data/credentials.json", json.dumps({
        "version": 1, "credentials": {},
    }, indent=2).encode("utf-8") + b"\n")
    write_bytes(archive, "app-v2/data/settings.json", json.dumps({
        "version": 1, "lastPort": 7100, "maxMonitorServers": 8,
        "sshDaemonWindow": "minimized", "npuPollIntervalSeconds": 2,
    }, ensure_ascii=False, indent=2).encode("utf-8") + b"\n")
    write_bytes(archive, "ssh-manager-run/known_hosts", b"")

sensitive_values = set()
source_info = SOURCE / "app-v2" / "service_info.txt"
if source_info.exists():
    for line in source_info.read_text(encoding="utf-8").splitlines():
        cells = [cell.strip().strip("`").strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) >= 4 and cells[1].count(".") == 3:
            sensitive_values.update(value for value in (cells[1], cells[3]) if len(value) >= 4)
servers_path = SOURCE / "app-v2" / "data" / "servers.json"
if servers_path.exists():
    current_servers = json.loads(servers_path.read_text(encoding="utf-8")).get("servers", [])
    sensitive_values.update(server["ip"] for server in current_servers if server.get("ip"))

with ZipFile(TEMP) as archive:
    bad = archive.testzip()
    if bad:
        raise RuntimeError(f"ZIP CRC validation failed: {bad}")
    names = archive.namelist()
    assert not any(".ssh-manager-instances" in name for name in names)
    assert not any(name.endswith(("/service_info.txt", "daemon.json", "dashboard-launch.log")) for name in names)
    servers = json.loads(archive.read(f"{PREFIX}/app-v2/data/servers.json"))
    credentials = json.loads(archive.read(f"{PREFIX}/app-v2/data/credentials.json"))
    settings = json.loads(archive.read(f"{PREFIX}/app-v2/data/settings.json"))
    assert servers["servers"] == [] and credentials["credentials"] == {}
    assert settings == {"version": 1, "lastPort": 7100, "maxMonitorServers": 8,
                        "sshDaemonWindow": "minimized", "npuPollIntervalSeconds": 2}
    assert archive.read(f"{PREFIX}/ssh-manager-run/known_hosts") == b""
    for name in names:
        if name.endswith("/"):
            continue
        content = archive.read(name)
        for value in sensitive_values:
            if value.encode("utf-8") in content:
                raise RuntimeError(f"Sensitive source value detected in archive member: {name}")
    app_code = archive.read(f"{PREFIX}/app-v2/app.js").decode("utf-8")
    assert "select-all-batch-host-key" in app_code
    for executable in ("Dashboard.exe", "启动看板.exe"):
        assert archive.getinfo(f"{PREFIX}/{executable}").file_size > 0
    server_code = archive.read(f"{PREFIX}/app-v2/server.mjs").decode("utf-8")
    assert "api/shutdown" in server_code and "x-dashboard-command" in server_code

os.replace(TEMP, OUTPUT)
digest = hashlib.sha256(OUTPUT.read_bytes()).hexdigest()
print(f"ZIP: {OUTPUT}")
print(f"Size: {OUTPUT.stat().st_size} bytes")
print(f"SHA256: {digest}")
print("Privacy check: empty servers/credentials/known_hosts, default settings, no runtime state or source-sensitive values")
