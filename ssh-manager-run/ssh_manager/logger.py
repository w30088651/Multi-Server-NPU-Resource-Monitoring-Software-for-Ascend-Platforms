"""JSONL 结构化日志。禁止记录密码、私钥与敏感认证数据。"""
import json
import threading
from datetime import datetime, timezone, timedelta

from . import config

_LOCK = threading.Lock()
_TZ = timezone(timedelta(hours=8))

FIELDS = ("timestamp", "node", "operation", "connection_state", "master_pid",
          "authentication_method", "retry_count", "exit_code", "error_type",
          "execution_duration")


def log(node="", operation="", connection_state="", master_pid=None,
        authentication_method="", retry_count=0, exit_code=None, error_type="",
        execution_duration=None, message=""):
    config.STATE_DIR.mkdir(parents=True, exist_ok=True)
    rec = {
        "timestamp": datetime.now(_TZ).isoformat(timespec="milliseconds"),
        "node": node,
        "operation": operation,
        "connection_state": connection_state,
        "master_pid": master_pid,
        "authentication_method": authentication_method,
        "retry_count": retry_count,
        "exit_code": exit_code,
        "error_type": error_type,
        "execution_duration": round(execution_duration, 3) if execution_duration is not None else None,
        "message": message,
    }
    line = json.dumps(rec, ensure_ascii=False)
    with _LOCK:
        with open(config.LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    return rec


def read_events(since_iso=None, node=None, operation=None):
    """读取日志事件（用于测试统计）。"""
    events = []
    if not config.LOG_FILE.exists():
        return events
    with open(config.LOG_FILE, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if since_iso and rec["timestamp"] < since_iso:
                continue
            if node and rec["node"] != node:
                continue
            if operation and rec["operation"] != operation:
                continue
            events.append(rec)
    return events
