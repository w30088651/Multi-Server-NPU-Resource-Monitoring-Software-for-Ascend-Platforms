"""常驻守护进程：持有全部 Transport，CLI 经 127.0.0.1 HTTP 调用。

- 绑定 localhost + 随机端口 + 一次性 token（daemon.json 仅本用户可读）；
- 密码只在守护进程内存（启动时经 SSH_PASS 环境变量传入）；
- 长连接跨 CLI 调用复用，这是"一次认证、长期复用"的载体。
"""
import json
import os
import secrets
import threading
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import config, connection, executor, health_check, logger, recovery, state, transfer

_TOKEN = None
_SHUTDOWN_STARTED = False


def _result_dict(r):
    d = asdict(r)
    d["stdout"] = d["stdout"][-20000:]   # 限制回传体积
    d["stderr"] = d["stderr"][-4000:]
    return d


def _route(path, p):
    nodes = p.get("nodes") or config.ALL_NODES
    if path == "/health":
        return {"ok": True, "pid": os.getpid(),
                "password_cached": bool(connection._PASSWORD or connection._NODE_PASSWORDS)}
    if path == "/init":
        results = executor.init_all(nodes)
        return {"results": {n: list(v) for n, v in results.items()}}
    if path == "/exec":
        results = executor.exec_parallel(nodes, p["cmd"], parallel=p.get("parallel", 8),
                                         retry_safe=p.get("retry_safe", False),
                                         timeout=p.get("timeout", config.TIMEOUT_EXEC))
        return {"results": {n: _result_dict(r) for n, r in results.items()}}
    if path == "/status":
        rows = {}
        for n in nodes:
            if p.get("live"):
                ok, ident, stage, et = health_check.double_check(n, operation="status_check")
                state.update_node(n, state=config.READY if ok else config.DEGRADED)
            rec = state.get_node(n)
            rec["transport_id"] = connection.transport_id(n)
            rec["cooldown_remaining"] = round(state.auth_cooldown_remaining(n), 1)
            rows[n] = rec
        return {"rows": rows}
    if path == "/recover":
        out = {}
        for n in nodes:
            ok, ident, err = recovery.recover(n)
            out[n] = {"ok": ok, "transport_id": ident, "error": err}
        return {"results": out}
    if path == "/scp":
        results = transfer.sftp_parallel(
            nodes, p["local"], p["remote"],
            direction=p.get("direction", "up"),
            recursive=p.get("recursive", False))
        return {"results": {n: _result_dict(r) for n, r in results.items()}}
    if path == "/sha256":
        return {"remote": transfer.remote_sha256(p["node"], p["remote_path"]),
                "local": transfer.local_sha256(p["local_path"]) if p.get("local_path") else None}
    if path == "/bench":
        return {"summary": executor.bench(nodes=nodes, rounds=p.get("rounds", 100),
                                          parallel=p.get("parallel", 8), out_dir=p.get("out"))}
    if path == "/transport_ids":
        return {"ids": {n: connection.transport_id(n) for n in config.ALL_NODES}}
    if path == "/kill_transport":
        # 故障注入（仅测试）：主动关闭本节点 Transport，模拟长连接中断
        connection.close_transport(p["node"], "fault-inject kill_transport")
        return {"ok": True}
    if path == "/shutdown":
        threading.Thread(target=_shutdown, daemon=True).start()
        return {"ok": True}
    raise RuntimeError(f"unknown endpoint {path}")


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _reply(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.headers.get("X-SSHM-Token") != _TOKEN:
            self._reply({"error": "forbidden"}, 403)
            return
        try:
            length = int(self.headers.get("Content-Length", 0))
            payload = json.loads(self.rfile.read(length) or b"{}")
            self._reply(_route(self.path, payload))
        except Exception as e:
            self._reply({"error": f"{type(e).__name__}: {e}"}, 500)


def _parent_is_alive(pid):
    """Return False after the dashboard parent disappears, including force-kill."""
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return False
        try:
            code = wintypes.DWORD()
            if not ctypes.windll.kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return False
            return code.value == 259  # STILL_ACTIVE
        finally:
            ctypes.windll.kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _watch_parent():
    pid = int(os.environ.get("SSH_MANAGER_PARENT_PID", "0"))
    if not pid:
        return
    import time
    while True:
        time.sleep(5)
        if not _parent_is_alive(pid):
            logger.log(operation="parent_lost", message="dashboard parent exited; closing owned transports")
            _shutdown()
            return


def _shutdown():
    global _SHUTDOWN_STARTED
    if _SHUTDOWN_STARTED:
        return
    _SHUTDOWN_STARTED = True
    executor.shutdown_all()
    logger.log(operation="daemon_stop")
    # 给响应留出发送时间后退出，并移除本实例的过期 endpoint/token 文件。
    import time
    time.sleep(0.5)
    try:
        config.DAEMON_INFO.unlink()
    except OSError:
        pass
    os._exit(0)


def serve():
    global _TOKEN
    config.STATE_DIR.mkdir(parents=True, exist_ok=True)
    _TOKEN = secrets.token_hex(16)
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    server.daemon_threads = True
    info = {"port": server.server_address[1], "token": _TOKEN, "pid": os.getpid()}
    with open(config.DAEMON_INFO, "w", encoding="utf-8") as f:
        json.dump(info, f)
    try:
        os.chmod(config.DAEMON_INFO, 0o600)
    except OSError:
        pass
    logger.log(operation="daemon_start", message=f"pid={os.getpid()} port={info['port']}")
    if os.environ.get("SSH_MANAGER_PARENT_PID"):
        threading.Thread(target=_watch_parent, daemon=True).start()
    try:
        server.serve_forever()
    finally:
        try:
            config.DAEMON_INFO.unlink()
        except OSError:
            pass
