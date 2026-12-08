"""连接状态持久化：.ssh-manager/state.json。

- 进程内：线程锁保护；
- 跨进程：state.lock 文件锁（Windows msvcrt / POSIX fcntl）；
- 每台节点独立记录：状态、master_pid、认证冷却截止时间、恢复计数。
"""
import json
import os
import threading
import time
from contextlib import contextmanager

from . import config

_THREAD_LOCK = threading.RLock()


@contextmanager
def _file_lock():
    config.STATE_DIR.mkdir(parents=True, exist_ok=True)
    lock_path = config.STATE_DIR / "state.lock"
    f = open(lock_path, "a+b")
    try:
        deadline = time.time() + 30
        while True:
            try:
                if os.name == "nt":
                    import msvcrt
                    f.seek(0)
                    msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.time() > deadline:
                    raise
                time.sleep(0.05)
        yield f
    finally:
        try:
            if os.name == "nt":
                import msvcrt
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(f.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        f.close()


def _default_node():
    return {"state": config.DISCONNECTED, "master_pid": None,
            "auth_cooldown_until": 0.0, "auth_fail_count": 0,
            "recover_count": 0, "last_error": "", "updated_at": 0.0}


def _load():
    if not config.STATE_FILE.exists():
        return {}
    try:
        with open(config.STATE_FILE, encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError):
        return {}


@contextmanager
def store():
    """用法：with store() as st: ... 修改 st['nodes'] ... 退出时自动落盘。"""
    with _THREAD_LOCK:
        with _file_lock():
            data = _load()
            data.setdefault("nodes", {})
            for n in config.ALL_NODES:
                data["nodes"].setdefault(n, _default_node())
            yield data
            tmp = config.STATE_FILE.with_suffix(".tmp")
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=1)
            os.replace(tmp, config.STATE_FILE)


def get_node(node):
    """只读路径：加锁读取但绝不回写，避免读操作的旧快照覆盖并发写入。"""
    with _THREAD_LOCK:
        with _file_lock():
            data = _load()
    nodes = data.get("nodes", {})
    rec = dict(_default_node())
    rec.update(nodes.get(node, {}))
    return rec


def update_node(node, **fields):
    with store() as st:
        st["nodes"][node].update(fields)
        st["nodes"][node]["updated_at"] = time.time()


def set_state(node, state, **fields):
    from . import logger
    old = get_node(node).get("state")
    update_node(node, state=state, **fields)
    if old != state:
        logger.log(node=node, operation="state_change", connection_state=state,
                   message=f"{old} -> {state}")


def auth_cooldown_remaining(node):
    """返回该节点认证冷却剩余秒数；0 表示可以发起密码认证。"""
    rec = get_node(node)
    return max(0.0, rec.get("auth_cooldown_until", 0.0) - time.time())


def set_auth_cooldown(node, seconds):
    until = time.time() + seconds
    rec = get_node(node)
    update_node(node, auth_cooldown_until=until,
                auth_fail_count=rec.get("auth_fail_count", 0) + 1,
                last_error="AUTH_FAILED")
    return until
