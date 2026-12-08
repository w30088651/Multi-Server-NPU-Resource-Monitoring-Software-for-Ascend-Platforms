"""Read an SSH host public key without authenticating or sending credentials."""
import base64
import hashlib
import ipaddress
import json
from pathlib import Path
import socket
import sys

import paramiko


def main():
    payload = json.loads(sys.stdin.buffer.read(4096).decode("utf-8"))
    ip = str(ipaddress.IPv4Address(str(payload.get("ip", ""))))
    port = int(payload.get("port", 22))
    if not 1 <= port <= 65535:
        raise ValueError("invalid port")
    manager_root = Path(str(payload["managerRoot"])).resolve()
    known_hosts = manager_root / "known_hosts"
    transport = None
    sock = None
    try:
        sock = socket.create_connection((ip, port), timeout=10)
        transport = paramiko.Transport(sock)
        transport.banner_timeout = 15
        transport.start_client(timeout=15)
        key = transport.get_remote_server_key()
        # This is a public-key probe only. No username, password, auth request,
        # remote command, channel, or host-key modification is used here.
        host = ip if port == 22 else f"[{ip}]:{port}"
        keys = paramiko.HostKeys()
        if known_hosts.exists():
            keys.load(str(known_hosts))
        expected = (keys.lookup(host) or {}).get(key.get_name())
        if expected is not None and expected.get_base64() == key.get_base64():
            status = "matching"
        elif expected is not None:
            status = "mismatch"
        else:
            status = "unknown"
        sha256 = base64.b64encode(hashlib.sha256(key.asbytes()).digest()).decode("ascii").rstrip("=")
        md5 = ":".join(f"{value:02x}" for value in hashlib.md5(key.asbytes()).digest())
        result = {
            "ip": ip,
            "port": port,
            "host": host,
            "keyType": key.get_name(),
            "keyBase64": key.get_base64(),
            "fingerprintSha256": f"SHA256:{sha256}",
            "fingerprintMd5": f"MD5:{md5}",
            "hostKeyStatus": status,
        }
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (TimeoutError, socket.timeout):
        print(json.dumps({"error": "连接服务器超时，请检查 IP、端口和网络"}))
        return 2
    except (ConnectionError, OSError) as exc:
        print(json.dumps({"error": f"无法完成 SSH 握手：{type(exc).__name__}"}))
        return 2
    finally:
        if transport is not None:
            transport.close()
        elif sock is not None:
            sock.close()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(json.dumps({"error": f"主机密钥探测失败：{type(exc).__name__}"}))
        sys.exit(2)
