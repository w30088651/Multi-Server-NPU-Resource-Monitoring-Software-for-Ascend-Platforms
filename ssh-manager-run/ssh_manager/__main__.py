"""命令行入口（Paramiko 长连接方案）。

用法（在 EP 项目根目录）：
  SSH_PASS=xxx python -m ssh_manager init          # 启动守护进程并串行初始化 8 台
  python -m ssh_manager status [--live]            # 状态表（之后无需密码）
  python -m ssh_manager exec --all -- hostname     # 8 台并行执行
  python -m ssh_manager exec --node ep1 --retry-safe -- hostname
  python -m ssh_manager bench --rounds 100 --out <目录>
  python -m ssh_manager scp --all up <本地文件> <远程路径>     # SFTP
  python -m ssh_manager scp --node ep1 down <远程路径> <本地文件>
  python -m ssh_manager recover --node ep5
  python -m ssh_manager stop                       # 关闭全部 Transport 并停止守护进程
  python -m ssh_manager fault set ep5 net_down     # 故障注入（仅测试）
  python -m ssh_manager fault set ep2 auth_fail
  python -m ssh_manager fault kill_transport ep1   # 模拟长连接中断（仅测试）
  python -m ssh_manager fault clear ep5
"""
import argparse
import json
import sys

from . import client, config


def _nodes(args):
    if getattr(args, "all", False):
        return config.ALL_NODES
    if getattr(args, "node", None):
        return [args.node]
    return config.ALL_NODES


def _ensure_password_if_starting():
    """仅在需要新起守护进程且未提供 SSH_PASS 时交互询问（密码仅入内存）。"""
    import getpass
    import os
    if client.info() and client.healthy():
        return
    if os.environ.get("SSH_PASS"):
        return
    # 支持启动器按节点注入 SSH_PASS_EP1...SSH_PASS_EP8；缺失时才交互询问。
    for node in config.ALL_NODES:
        env_name = f"SSH_PASS_{node.upper()}"
        if os.environ.get(env_name):
            continue
        pw = getpass.getpass(
            f"SSH password for {config.node_user(node)}@{node} ({config.NODES[node]['ip']}): ")
        if pw:
            os.environ[env_name] = pw


def cmd_init(args):
    _ensure_password_if_starting()
    client.ensure_daemon()
    data = client.call("/init", {"nodes": _nodes(args)}, timeout=1800)
    print(f"{'NODE':5} {'IP':15} {'TRANSPORT':12} {'STATUS'}")
    ok_all = True
    for n, (ok, ident, note) in data["results"].items():
        ok_all = ok_all and ok
        print(f"{n:5} {config.NODES[n]['ip']:15} {str(ident or '-'):12} {note}")
    return 0 if ok_all else 1


def cmd_status(args):
    client.ensure_daemon()
    data = client.call("/status", {"nodes": _nodes(args), "live": args.live}, timeout=300)
    print(f"{'NODE':5} {'STATE':13} {'TRANSPORT':12} {'COOLDOWN':9} {'RECOVERS':9} {'LAST_ERROR'}")
    for n, rec in data["rows"].items():
        print(f"{n:5} {rec['state']:13} {str(rec.get('transport_id') or '-'):12} "
              f"{rec.get('cooldown_remaining', 0):7.0f}s {rec.get('recover_count', 0):<9} "
              f"{rec.get('last_error', '')}")
    return 0


def cmd_exec(args):
    _ensure_password_if_starting()
    client.ensure_daemon()
    nodes = _nodes(args)
    data = client.call("/exec", {"nodes": nodes, "cmd": args.cmd,
                                 "parallel": args.parallel,
                                 "retry_safe": args.retry_safe}, timeout=1800)
    failed = 0
    for n in nodes:
        r = data["results"][n]
        print(f"--- {n} rc={r['rc']} {r['error_type']} {r['duration']:.2f}s ---")
        if r["stdout"].strip():
            print(r["stdout"].strip())
        if r["rc"] != 0:
            failed += 1
            if r["stderr"].strip():
                print(r["stderr"].strip()[-300:], file=sys.stderr)
    print(f"# {len(nodes)-failed}/{len(nodes)} ok")
    return 0 if failed == 0 else 1


def cmd_bench(args):
    _ensure_password_if_starting()
    client.ensure_daemon()
    data = client.call("/bench", {"nodes": _nodes(args), "rounds": args.rounds,
                                  "parallel": args.parallel, "out": args.out},
                       timeout=7200)
    print(json.dumps(data["summary"], ensure_ascii=False, indent=2))
    return 0 if data["summary"]["failed"] == 0 else 1


def cmd_scp(args):
    _ensure_password_if_starting()
    client.ensure_daemon()
    data = client.call("/scp", {"nodes": _nodes(args), "direction": args.direction,
                                "local": args.local, "remote": args.remote,
                                "recursive": args.recursive}, timeout=3600)
    failed = 0
    for n, r in data["results"].items():
        print(f"{n}: rc={r['rc']} {r['error_type']} {r['duration']:.2f}s")
        if r["rc"] != 0:
            failed += 1
            print(r["stderr"][-300:], file=sys.stderr)
    return 0 if failed == 0 else 1


def cmd_recover(args):
    _ensure_password_if_starting()
    client.ensure_daemon()
    data = client.call("/recover", {"nodes": _nodes(args)}, timeout=1800)
    ok_all = True
    for n, r in data["results"].items():
        print(f"{n}: {'READY ' + str(r['transport_id']) if r['ok'] else 'FAILED ' + str(r['error'])}")
        ok_all = ok_all and r["ok"]
    return 0 if ok_all else 1


def cmd_stop(args):
    if client.info() and client.healthy():
        client.call("/shutdown", timeout=30)
        # /shutdown 先响应再退出；等待旧进程消失，避免紧随其后的 init 打到旧进程。
        import time
        for _ in range(30):
            if not client.healthy():
                break
            time.sleep(0.1)
        print("all transports closed, daemon stopped")
    else:
        print("daemon not running")
    return 0


def cmd_fault(args):
    if args.action == "kill_transport":
        client.ensure_daemon()
        client.call("/kill_transport", {"node": args.node}, timeout=30)
        print(f"fault injected: {args.node} transport killed (TEST ONLY)")
        return 0
    config.STATE_DIR.mkdir(parents=True, exist_ok=True)
    faults = {}
    if config.FAULT_FILE.exists():
        faults = json.loads(config.FAULT_FILE.read_text(encoding="utf-8"))
    if args.action == "set":
        faults[args.node] = args.type
        print(f"fault set: {args.node} -> {args.type} (TEST ONLY)")
    elif args.action == "clear":
        faults.pop(args.node, None)
        print(f"fault cleared: {args.node}")
    else:
        print(json.dumps(faults, ensure_ascii=False))
        return 0
    config.FAULT_FILE.write_text(json.dumps(faults, ensure_ascii=False, indent=1),
                                 encoding="utf-8")
    return 0


def main():
    p = argparse.ArgumentParser(prog="ssh_manager")
    sub = p.add_subparsers(dest="command", required=True)

    def add_common(sp):
        sp.add_argument("--node", choices=config.ALL_NODES)
        sp.add_argument("--all", action="store_true")

    sp = sub.add_parser("init"); add_common(sp); sp.set_defaults(func=cmd_init)
    sp = sub.add_parser("status"); add_common(sp)
    sp.add_argument("--live", action="store_true"); sp.set_defaults(func=cmd_status)
    sp = sub.add_parser("exec"); add_common(sp)
    sp.add_argument("--parallel", type=int, default=8)
    sp.add_argument("--retry-safe", action="store_true")
    sp.add_argument("cmd", nargs=argparse.REMAINDER)
    sp.set_defaults(func=cmd_exec)
    sp = sub.add_parser("bench"); add_common(sp)
    sp.add_argument("--rounds", type=int, default=100)
    sp.add_argument("--parallel", type=int, default=8)
    sp.add_argument("--out", default=None); sp.set_defaults(func=cmd_bench)
    sp = sub.add_parser("scp"); add_common(sp)
    sp.add_argument("direction", choices=["up", "down"])
    sp.add_argument("local"); sp.add_argument("remote")
    sp.add_argument("--recursive", action="store_true"); sp.set_defaults(func=cmd_scp)
    sp = sub.add_parser("recover"); add_common(sp); sp.set_defaults(func=cmd_recover)
    sp = sub.add_parser("stop"); sp.set_defaults(func=cmd_stop)
    sp = sub.add_parser("fault")
    sp.add_argument("action", choices=["set", "clear", "list", "kill_transport"])
    sp.add_argument("node", choices=config.ALL_NODES, nargs="?")
    sp.add_argument("type", choices=["net_down", "auth_fail"], nargs="?")
    sp.set_defaults(func=cmd_fault)
    sp = sub.add_parser("daemon")
    sp.set_defaults(func=lambda a: __import__("ssh_manager.daemon", fromlist=["serve"]).serve() or 0)

    args = p.parse_args()
    if args.command == "exec":
        if args.cmd and args.cmd[0] == "--":
            args.cmd = args.cmd[1:]
        if not args.cmd:
            p.error("exec requires a remote command after --")
    try:
        return args.func(args)
    except RuntimeError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
