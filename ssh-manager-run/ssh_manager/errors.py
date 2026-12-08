"""错误分类：连接错误 / 认证错误 / 主机密钥错误 / 远程命令错误 / 超时，严格区分。"""

AUTH = "AUTH_FAILED"            # 认证失败（很可能处于 faillock 锁窗）
AUTH_COOLDOWN = "AUTH_COOLDOWN"  # 节点处于本地认证冷却期，本次未发起认证
CONN = "CONN_ERROR"             # 网络/连接错误（含 MaxStartups 随机丢弃）
HOSTKEY = "HOSTKEY_ERROR"       # 主机密钥错误：立即停止，绝不重试
MASTER = "TRANSPORT_ERROR"      # Transport/连接复用层失效（等价原 Master 失效）
REMOTE_CMD = "REMOTE_CMD_ERROR"  # 远程命令本身失败，与 SSH 连接无关
TIMEOUT = "TIMEOUT"             # 命令级超时：只关 Channel，不重建 Transport
OK = "OK"
UNKNOWN = "UNKNOWN"


class HostKeyMismatch(Exception):
    """主机密钥与项目 known_hosts 不一致。"""


def classify(rc: int, stderr: str, timed_out: bool = False) -> str:
    if timed_out:
        return TIMEOUT
    if rc == 0:
        return OK
    err = (stderr or "").lower()
    if "host key verification failed" in err or "host key has just been changed" in err \
            or "remote host identification has changed" in err or "hostkeymismatch" in err:
        return HOSTKEY
    if "permission denied" in err or "too many authentication failures" in err \
            or "account is locked" in err or "account locked" in err:
        return AUTH
    if "transport unavailable" in err or "transport" in err and "died" in err:
        return MASTER
    conn_markers = (
        "connection refused", "connection timed out", "connection reset",
        "connection closed", "no route to host", "network is unreachable",
        "broken pipe", "banner exchange", "exchange identification",
        "channel closed before exit status",
    )
    if any(m in err for m in conn_markers):
        return CONN
    if rc == 255:
        return UNKNOWN
    if rc == -9:
        return TIMEOUT
    return REMOTE_CMD


def classify_exception(exc, default=CONN):
    """Paramiko/系统异常 -> 错误类型。"""
    import socket as _socket
    import paramiko
    if isinstance(exc, HostKeyMismatch):
        return HOSTKEY
    if isinstance(exc, paramiko.ssh_exception.BadHostKeyException):
        return HOSTKEY
    if isinstance(exc, paramiko.AuthenticationException):
        return AUTH
    if isinstance(exc, (_socket.timeout, TimeoutError)):
        return CONN
    if isinstance(exc, (ConnectionError, EOFError, OSError, paramiko.SSHException)):
        return default
    return default


# 需要重建 Transport 的错误类型；REMOTE_CMD / HOSTKEY / TIMEOUT 不做自动重连
RECOVERABLE = {AUTH, CONN, MASTER, UNKNOWN}
