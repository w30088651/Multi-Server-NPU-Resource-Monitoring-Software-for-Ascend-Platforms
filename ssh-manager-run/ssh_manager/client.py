"""CLI -> 守护进程客户端：自动拉起守护进程并转发请求。"""
import http.client
import json
import os
import subprocess
import sys
import time

from . import config


def info():
    try:
        with open(config.DAEMON_INFO, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None


def call(endpoint, payload=None, timeout=120):
    i = info()
    if not i:
        raise RuntimeError("daemon info not found; run: python -m ssh_manager init")
    conn = http.client.HTTPConnection("127.0.0.1", i["port"], timeout=timeout)
    try:
        conn.request("POST", endpoint, json.dumps(payload or {}),
                     {"X-SSHM-Token": i["token"], "Content-Type": "application/json"})
        resp = conn.getresponse()
        data = json.loads(resp.read() or b"{}")
        if resp.status != 200:
            raise RuntimeError(data.get("error", f"HTTP {resp.status}"))
        return data
    finally:
        conn.close()


def healthy():
    try:
        return call("/health", timeout=3).get("ok", False)
    except Exception:
        return False


def ensure_daemon():
    if info() and healthy():
        return True
    try:
        config.DAEMON_INFO.unlink()
    except OSError:
        pass
    config.STATE_DIR.mkdir(parents=True, exist_ok=True)
    logf = open(config.DAEMON_OUT, "ab")
    creationflags = 0
    startupinfo = None
    if os.name == "nt":
        creationflags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NEW_CONSOLE
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags = subprocess.STARTF_USESHOWWINDOW
        window_modes = {"hidden": 0, "normal": 1, "maximized": 3, "minimized": 6}
        window_state = os.environ.get("SSH_DAEMON_WINDOW_STATE", "minimized").lower()
        startupinfo.wShowWindow = window_modes.get(window_state, 6)
    subprocess.Popen([sys.executable, "-m", "ssh_manager", "daemon"],
                     cwd=str(config.PROJECT_DIR), env=os.environ.copy(),
                     stdin=subprocess.DEVNULL, stdout=logf, stderr=logf,
                     close_fds=True, creationflags=creationflags,
                     startupinfo=startupinfo)
    deadline = time.time() + 30
    while time.time() < deadline:
        if info() and healthy():
            return True
        time.sleep(0.5)
    raise RuntimeError("daemon failed to start; see .ssh-manager/daemon.out.log")
