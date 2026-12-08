"""Local JSON bridge to the project's existing SSH Manager daemon.

Credentials are inherited through the environment and are never printed or
accepted as command-line arguments. The daemon owns all SSH Transports.
"""
import json
import os
import sys
from pathlib import Path


def main():
    manager_root = os.environ.get("SSH_MANAGER_ROOT")
    if not manager_root:
        raise RuntimeError("SSH_MANAGER_ROOT is required")
    sys.path.insert(0, str(Path(manager_root).resolve()))

    from ssh_manager import client, config

    command = sys.argv[1]
    argument = sys.argv[2] if len(sys.argv) > 2 else ""

    if command == "daemon":
        client.ensure_daemon()
        result = client.call(
            "/status", {"nodes": config.ALL_NODES, "live": False}, timeout=30
        )
    elif command == "init":
        if argument not in config.ALL_NODES:
            raise RuntimeError("invalid node")
        result = client.call("/init", {"nodes": [argument]}, timeout=180)
    elif command == "status":
        if argument not in config.ALL_NODES:
            raise RuntimeError("invalid node")
        # Transport liveness plus a real echo command on an independent Channel.
        result = client.call(
            "/status", {"nodes": [argument], "live": True}, timeout=25
        )
    elif command == "exec":
        nodes = argument.split(",") if argument else list(config.ALL_NODES)
        if not nodes or any(node not in config.ALL_NODES for node in nodes):
            raise RuntimeError("invalid node list")
        result = client.call(
            "/exec",
            {
                "nodes": nodes,
                "cmd": ["npu-smi", "info"],
                "parallel": len(nodes),
                "retry_safe": False,
                "timeout": 20,
            },
            timeout=35,
        )
    elif command == "stop":
        if client.info() and client.healthy():
            result = client.call("/shutdown", timeout=10)
            # /shutdown responds before the daemon exits; wait for actual cleanup.
            import time
            for _ in range(30):
                if not client.healthy():
                    break
                time.sleep(0.1)
            result["stopped"] = not client.healthy()
        else:
            result = {"ok": True, "alreadyStopped": True}
    else:
        raise RuntimeError("unsupported bridge command")

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        # Do not include environment variables, daemon tokens, or credentials.
        print(json.dumps({"error": type(exc).__name__}, ensure_ascii=False))
        sys.exit(2)
