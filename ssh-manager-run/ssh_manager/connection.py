"""Paramiko 连接层：每节点一条 Transport，多 Channel 复用，线程安全。

锁使用原则（严格遵守）：
- per-node RLock 只保护：连接建立、认证、Transport 关闭、Channel 创建与关闭；
- 绝不在整个远程命令执行期间持有节点锁；
- 命令超时只关闭对应 Channel，不重建 Transport；
- 密码只存在于进程内存，不落盘、不进日志。
"""
import getpass
import json
import os
import socket
import threading
import time

import paramiko

from . import config, errors, logger, state
from .results import Result

_PASSWORD = None                    # 兼容原有统一密码方式
_NODE_PASSWORDS = {}                # node -> 密码，仅驻留 daemon 内存
_AUTH_LOCK = threading.Lock()       # 进程内密码认证全局串行
_NODES = {}                         # node -> {"transport": Transport|None, "lock": RLock}
_NODES_GUARD = threading.Lock()
_HOST_KEYS = None


def get_password(node=None, interactive=False):
    """按节点读取启动环境密码，也兼容原有统一 SSH_PASS；不得记录密码内容。"""
    global _PASSWORD
    if node and _NODE_PASSWORDS.get(node):
        return _NODE_PASSWORDS[node]
    if node:
        pw = os.environ.get(f"SSH_PASS_{node.upper()}")
        if pw:
            _NODE_PASSWORDS[node] = pw
            return pw
    if _PASSWORD:
        return _PASSWORD
    pw = os.environ.get("SSH_PASS")
    if pw:
        _PASSWORD = pw
        return pw
    if interactive:
        target = f"{config.node_user(node)}@{node}" if node else f"{config.USER}@all nodes"
        pw = getpass.getpass(f"SSH password for {target}: ")
        if pw:
            if node:
                _NODE_PASSWORDS[node] = pw
            else:
                _PASSWORD = pw
            return pw
    raise RuntimeError("no password: start daemon with SSH_PASS_<NODE> or SSH_PASS env")


def _entry(node):
    with _NODES_GUARD:
        if node not in _NODES:
            _NODES[node] = {"transport": None, "lock": threading.RLock()}
        return _NODES[node]


def node_lock(node):
    return _entry(node)["lock"]


def get_fault(node):
    try:
        with open(config.FAULT_FILE, encoding="utf-8") as f:
            return json.load(f).get(node)
    except (OSError, json.JSONDecodeError):
        return None


def _host_keys():
    global _HOST_KEYS
    if _HOST_KEYS is None:
        hk = paramiko.HostKeys()
        hk.load(str(config.PROJECT_DIR / "known_hosts"))
        _HOST_KEYS = hk
    return _HOST_KEYS


def _verify_host_key(node, key):
    """与项目已核验 known_hosts 逐字节比对；不匹配抛 HostKeyMismatch。"""
    ip = config.NODES[node]["ip"]
    port = config.NODES[node].get("port", 22)
    host_key_name = ip if port == 22 else f"[{ip}]:{port}"
    entries = _host_keys().lookup(host_key_name) or {}
    expected = entries.get(key.get_name())
    if expected is not None and expected.get_base64() == key.get_base64():
        return
    raise errors.HostKeyMismatch(
        f"{node} ({ip}): host key {key.get_name()} not matching project known_hosts")


def get_transport(node):
    """返回存活 Transport；不存活返回 None。不发起重连。"""
    entry = _entry(node)
    with entry["lock"]:
        t = entry["transport"]
        if t is not None and t.is_alive():
            return t
        return None


def transport_id(node):
    """Transport 身份标识（用于测试验证单节点重建不影响其他节点）。"""
    t = get_transport(node)
    return hex(id(t)) if t is not None else None


def _close_locked(entry):
    t = entry["transport"]
    entry["transport"] = None
    if t is not None:
        try:
            t.close()
        except Exception:
            pass


def close_transport(node, reason=""):
    entry = _entry(node)
    with entry["lock"]:
        _close_locked(entry)
    logger.log(node=node, operation="transport_close", message=reason)


def connect_node(node):
    """建立（或复用）本节点 Transport。返回 (ok, error_type, message)。"""
    entry = _entry(node)
    with entry["lock"]:
        t = entry["transport"]
        if t is not None and t.is_alive():
            return True, "", ""
        _close_locked(entry)

    fault = get_fault(node)
    cooldown = state.auth_cooldown_remaining(node)
    if cooldown > 0:
        logger.log(node=node, operation="auth_cooldown_skip",
                   connection_state=state.get_node(node)["state"],
                   error_type=errors.AUTH_COOLDOWN,
                   message=f"cooldown {cooldown:.1f}s remaining; no new password auth")
        return False, errors.AUTH_COOLDOWN, f"auth cooldown {cooldown:.1f}s remaining"

    state.set_state(node, config.CONNECTING)
    if fault == "net_down":
        # 模拟网络异常（仅测试）：不发起真实连接
        logger.log(node=node, operation="connect_simulated",
                   connection_state=config.CONNECTING, error_type=errors.CONN,
                   message="SSHM_FAULT_NET_DOWN (simulated, no real connection)")
        return False, errors.CONN, "SSHM_FAULT_NET_DOWN (simulated)"

    ip = config.NODES[node]["ip"]
    port = config.NODES[node].get("port", 22)
    try:
        password = get_password(node)
    except RuntimeError as e:
        # 本地无密码不是服务器认证拒绝：调用方应立即终止，不做锁窗退避
        return False, errors.AUTH, f"NO_LOCAL_PASSWORD: {e}"

    with _AUTH_LOCK:
        # 必须在全局认证锁内再次检查：等待锁期间其他线程可能已设置本节点冷却。
        cooldown = state.auth_cooldown_remaining(node)
        if cooldown > 0:
            logger.log(node=node, operation="auth_cooldown_skip",
                       connection_state=state.get_node(node)["state"],
                       error_type=errors.AUTH_COOLDOWN,
                       message=f"cooldown {cooldown:.1f}s remaining; no new password auth")
            return False, errors.AUTH_COOLDOWN, f"auth cooldown {cooldown:.1f}s remaining"
        if fault == "auth_fail":
            # 模拟认证被拒（仅测试）：不发送密码，不影响服务器 faillock 计数
            logger.log(node=node, operation="auth_attempt",
                       connection_state=config.CONNECTING,
                       authentication_method="none(fault-inject)")
            return False, errors.AUTH, "SSHM_FAULT_AUTH_FAIL (simulated, no password sent)"
        start = time.monotonic()
        logger.log(node=node, operation="auth_attempt",
                   connection_state=config.CONNECTING, authentication_method="password")
        t = None
        try:
            sock = socket.create_connection((ip, port), timeout=10)
            t = paramiko.Transport(sock)
            t.banner_timeout = 20
            t.auth_timeout = 20
            t.start_client(timeout=20)
            _verify_host_key(node, t.get_remote_server_key())
            t.auth_password(config.node_user(node), password)
            t.set_keepalive(30)
        except errors.HostKeyMismatch as e:
            if t:
                t.close()
            logger.log(node=node, operation="connect_failed",
                       connection_state=config.CONNECTING, error_type=errors.HOSTKEY,
                       execution_duration=time.monotonic() - start, message=str(e))
            return False, errors.HOSTKEY, str(e)
        except Exception as e:
            if t:
                t.close()
            et = errors.classify_exception(e)
            logger.log(node=node, operation="connect_failed",
                       connection_state=config.CONNECTING, error_type=et,
                       execution_duration=time.monotonic() - start,
                       message=f"{type(e).__name__}: {str(e)[:200]}")
            return False, et, f"{type(e).__name__}: {e}"
        with entry["lock"]:
            entry["transport"] = t
        logger.log(node=node, operation="transport_up",
                   connection_state=config.CONNECTING,
                   authentication_method="password",
                   execution_duration=time.monotonic() - start,
                   message=f"transport={hex(id(t))}")
        return True, "", ""


def exec_command(node, cmd, timeout=config.TIMEOUT_EXEC):
    """在独立 Channel 上执行命令。正确分流 stdout/stderr，支持大输出。

    - 节点锁只用于 Channel 创建/关闭；
    - 命令超时只关闭本 Channel；
    - Transport 中途断开 -> CONN/MASTER 错误，由上层决定是否重建。
    """
    entry = _entry(node)
    t = get_transport(node)
    if t is None:
        return Result(rc=255, stderr="transport unavailable",
                      error_type=errors.MASTER)
    start = time.monotonic()
    try:
        with entry["lock"]:
            chan = t.open_session(timeout=15)
    except Exception as e:
        return Result(rc=255, stderr=f"{type(e).__name__}: {e}",
                      duration=time.monotonic() - start,
                      error_type=errors.classify_exception(e, default=errors.MASTER))
    out_chunks, err_chunks = [], []
    try:
        chan.exec_command(cmd)
        deadline = start + timeout
        while True:
            while chan.recv_ready():
                out_chunks.append(chan.recv(65536))
            while chan.recv_stderr_ready():
                err_chunks.append(chan.recv_stderr(65536))
            if chan.exit_status_ready() and not chan.recv_ready() and not chan.recv_stderr_ready():
                break
            if chan.closed and not chan.exit_status_ready():
                raise EOFError("channel closed before exit status (transport died?)")
            if time.monotonic() > deadline:
                try:
                    chan.close()   # 只关 Channel，不动 Transport
                except Exception:
                    pass
                return Result(rc=-9, stdout=b"".join(out_chunks).decode("utf-8", "replace"),
                              stderr="SSHM_COMMAND_TIMEOUT", duration=time.monotonic() - start,
                              error_type=errors.TIMEOUT)
            time.sleep(0.01)
        rc = chan.recv_exit_status()
        stdout = b"".join(out_chunks).decode("utf-8", "replace")
        stderr = b"".join(err_chunks).decode("utf-8", "replace")
        if rc == -1:
            # Paramiko：Channel 关闭但服务器未发送 exit-status；不是普通命令退出。
            return Result(rc=255, stdout=stdout,
                          stderr="channel closed without exit status (transport died?)",
                          duration=time.monotonic() - start, error_type=errors.CONN)
        return Result(rc=rc, stdout=stdout, stderr=stderr,
                      duration=time.monotonic() - start,
                      error_type=errors.OK if rc == 0 else errors.REMOTE_CMD)
    except Exception as e:
        return Result(rc=255, stdout=b"".join(out_chunks).decode("utf-8", "replace"),
                      stderr=f"{type(e).__name__}: {e}",
                      duration=time.monotonic() - start,
                      error_type=errors.classify_exception(e, default=errors.CONN))
    finally:
        with entry["lock"]:
            try:
                chan.close()
            except Exception:
                pass
