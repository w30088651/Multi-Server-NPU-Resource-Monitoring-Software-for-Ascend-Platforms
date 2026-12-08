"""配置：节点表、路径、超时与退避参数。所有路径由包位置推导，不依赖 cwd。"""
import json
import os
from pathlib import Path
import re

# 项目根目录（ssh_manager 的上一级）
PROJECT_DIR = Path(__file__).resolve().parent.parent
# Each launcher instance may provide an isolated state directory. This keeps
# daemon endpoint/token, logs and node Transports separate from existing daemons.
_state_dir_override = os.environ.get("SSH_MANAGER_STATE_DIR")
STATE_DIR = Path(_state_dir_override) if _state_dir_override else PROJECT_DIR / ".ssh-manager"
STATE_FILE = STATE_DIR / "state.json"
FAULT_FILE = STATE_DIR / "fault_inject.json"
LOG_FILE = STATE_DIR / "ssh_manager.jsonl"
DAEMON_INFO = STATE_DIR / "daemon.json"
DAEMON_OUT = STATE_DIR / "daemon.out.log"

# Documentation-only addresses (RFC 5737). The dashboard supplies real nodes
# through SSH_MANAGER_NODES_JSON after users configure them in the local UI.
_DEFAULT_NODES = {
    "ep1": {"ip": "192.0.2.1", "server": 1},
    "ep2": {"ip": "192.0.2.2", "server": 2},
    "ep3": {"ip": "192.0.2.3", "server": 3},
    "ep4": {"ip": "192.0.2.4", "server": 4},
    "ep5": {"ip": "192.0.2.5", "server": 5},
    "ep6": {"ip": "192.0.2.6", "server": 6},
    "ep7": {"ip": "192.0.2.7", "server": 7},
    "ep8": {"ip": "192.0.2.8", "server": 8},
}

# 启动器从 service_info.txt 读取非敏感节点字段，经启动环境传给 CLI 和 daemon。
# 环境只包含 IP/服务器编号；密码由 connection.py 按节点单独读取，绝不写入此配置。
NODES = _DEFAULT_NODES
_nodes_json = os.environ.get("SSH_MANAGER_NODES_JSON")
if _nodes_json:
    try:
        _loaded_nodes = json.loads(_nodes_json)
        if not isinstance(_loaded_nodes, dict) or not _loaded_nodes:
            raise ValueError("nodes must be a non-empty mapping")
        for _node, _record in _loaded_nodes.items():
            if not re.fullmatch(r"ep(?:[1-9]|[1-9]\d|1[01]\d|12[0-8])", _node):
                raise ValueError(f"node name must be ep1 through ep128: {_node}")
            if not isinstance(_record, dict) or not _record.get("ip"):
                raise ValueError(f"invalid node record: {_node}")
            _port = _record.get("port", 22)
            if not isinstance(_port, int) or not 1 <= _port <= 65535:
                raise ValueError(f"invalid node port: {_node}")
        NODES = _loaded_nodes
    except (ValueError, TypeError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"invalid SSH_MANAGER_NODES_JSON: {exc}") from exc

ALL_NODES = list(NODES)
USER = os.environ.get("SSH_USER", "root")


def node_user(node):
    """返回节点账号；未配置独立账号时保持原有全局 SSH_USER/root 行为。"""
    return os.environ.get(f"SSH_USER_{node.upper()}", USER)

# 六态状态机
DISCONNECTED = "DISCONNECTED"
CONNECTING = "CONNECTING"
READY = "READY"
DEGRADED = "DEGRADED"
RECOVERING = "RECOVERING"
FAILED = "FAILED"

# 命令级超时；超时只关闭对应 Channel
TIMEOUT_EXEC = 300

# 退避策略（对齐服务器 pam_faillock deny=3 unlock_time=60）
CONN_BACKOFF = [2, 4, 8]
CONN_JITTER = 1.0
# 第一次认证失败后至少等待 60 秒，第二次至少等待 120 秒，再加随机抖动
AUTH_BACKOFF = [60, 120]
AUTH_JITTER = 15.0
MAX_RECOVER_ATTEMPTS = 3   # 达到上限后 FAILED，绝不无限重试
