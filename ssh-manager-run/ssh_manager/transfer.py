"""SFTP 传输：复用 Transport，自动 SHA256 校验，支持跨节点并行。

- 每节点 SFTP 会话串行（独立传输锁），远程命令走独立 Channel，二者并发隔离；
- 单文件及目录内每个文件均做双端 SHA256 校验；失败不自动重传；
- 跨节点并行，单节点失败不影响其他节点。
"""
import hashlib
import os
import shlex
import stat
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import paramiko

from . import config, connection, errors, health_check, logger, recovery, state
from .results import Result

_LOCKS = {}
_GUARD = threading.Lock()


class _HashMismatch(Exception):
    """传输后双端 SHA256 不一致或无法取得远端摘要。"""


def _transfer_lock(node):
    with _GUARD:
        if node not in _LOCKS:
            _LOCKS[node] = threading.Lock()
        return _LOCKS[node]


def _mkdirs(sftp, remote_dir):
    cur = ""
    for part in remote_dir.strip("/").split("/"):
        cur += "/" + part
        try:
            sftp.mkdir(cur)
        except IOError:
            pass


def _put_dir(sftp, local, remote):
    local = Path(local)
    pairs = []
    _mkdirs(sftp, remote)
    for root, dirs, files in os.walk(local):
        rel = Path(root).relative_to(local)
        rdir = remote if str(rel) == "." else remote + "/" + str(rel).replace(os.sep, "/")
        _mkdirs(sftp, rdir)
        for name in files:
            lpath = Path(root) / name
            rpath = rdir + "/" + name
            sftp.put(str(lpath), rpath)
            pairs.append((lpath, rpath))
    return pairs


def _get_dir(sftp, remote, local):
    local = Path(local)
    local.mkdir(parents=True, exist_ok=True)
    pairs = []
    for attr in sftp.listdir_attr(remote):
        rpath = remote + "/" + attr.filename
        lpath = local / attr.filename
        if stat.S_ISDIR(attr.st_mode):
            pairs.extend(_get_dir(sftp, rpath, str(lpath)))
        else:
            sftp.get(rpath, str(lpath))
            pairs.append((lpath, rpath))
    return pairs


def _verify_pairs(node, pairs):
    """逐文件比对本地与远端 SHA256；任何差异都明确失败，绝不自动重传。"""
    for local, remote in pairs:
        local_hash = local_sha256(local)
        remote_hash = remote_sha256(node, remote)
        if remote_hash is None or remote_hash != local_hash:
            raise _HashMismatch(f"SHA256 mismatch: {local} <-> {remote}")


def sftp_one(node, local, remote, direction="up", recursive=False):
    start = time.monotonic()
    if not health_check.quick_alive(node):
        state.set_state(node, config.DEGRADED)
        ok, ident, err = recovery.recover(node, trigger_error=errors.MASTER)
        if not ok:
            return Result(rc=255, stderr=f"recover failed: {err}",
                          error_type=err or errors.UNKNOWN)
    with _transfer_lock(node):
        sftp = None
        try:
            t = connection.get_transport(node)
            if t is None:
                return Result(rc=255, stderr="transport unavailable", error_type=errors.MASTER)
            with connection.node_lock(node):
                sftp = paramiko.SFTPClient.from_transport(t)
            if direction == "up":
                if recursive:
                    pairs = _put_dir(sftp, local, remote)
                else:
                    parent = remote.rsplit("/", 1)[0]
                    if parent:
                        _mkdirs(sftp, parent)
                    sftp.put(local, remote)
                    pairs = [(Path(local), remote)]
            else:
                if recursive:
                    pairs = _get_dir(sftp, remote, local)
                else:
                    Path(local).parent.mkdir(parents=True, exist_ok=True)
                    sftp.get(remote, local)
                    pairs = [(Path(local), remote)]
            _verify_pairs(node, pairs)
            logger.log(node=node, operation=f"sftp_{direction}",
                       connection_state=config.READY, exit_code=0,
                       execution_duration=time.monotonic() - start,
                       message=f"{local} <-> {remote} recursive={recursive} "
                               f"sha256=OK files={len(pairs)}")
            return Result(rc=0, stdout=f"SHA256 OK ({len(pairs)} files)",
                          duration=time.monotonic() - start, error_type=errors.OK)
        except _HashMismatch as e:
            logger.log(node=node, operation=f"sftp_{direction}",
                       connection_state=config.READY, exit_code=2,
                       error_type="HASH_MISMATCH",
                       execution_duration=time.monotonic() - start, message=str(e)[:300])
            return Result(rc=2, stderr=str(e), duration=time.monotonic() - start,
                          error_type="HASH_MISMATCH")
        except Exception as e:
            et = errors.classify_exception(e)
            logger.log(node=node, operation=f"sftp_{direction}",
                       connection_state=config.DEGRADED, exit_code=255, error_type=et,
                       execution_duration=time.monotonic() - start,
                       message=f"{type(e).__name__}: {str(e)[:200]}")
            return Result(rc=255, stderr=f"{type(e).__name__}: {e}",
                          duration=time.monotonic() - start, error_type=et)
        finally:
            if sftp is not None:
                try:
                    sftp.close()
                except Exception:
                    pass


def sftp_parallel(nodes, local, remote, direction="up", recursive=False):
    """跨节点并行传输；节点间 Transport、SFTP 会话和故障均相互隔离。"""
    results = {}
    with ThreadPoolExecutor(max_workers=min(8, len(nodes))) as pool:
        futures = {n: pool.submit(sftp_one, n, local, remote, direction, recursive)
                   for n in nodes}
        for node, future in futures.items():
            results[node] = future.result()
    return results


def local_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def remote_sha256(node, remote):
    r = connection.exec_command(node, f"sha256sum {shlex.quote(remote)}", timeout=60)
    if r.rc != 0:
        return None
    parts = r.stdout.split()
    return parts[0] if parts else None
