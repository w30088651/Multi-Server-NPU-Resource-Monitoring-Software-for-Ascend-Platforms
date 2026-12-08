"""统一执行接口：串行初始化、并行远程命令、N 轮压测。

- 初始化/密码认证串行；正常命令跨节点并行；每命令独立 Channel；
- 不在整个命令执行期间持有节点锁；
- 远程命令非 0 退出 != 连接失效；命令超时不重建 Transport；
- 非幂等命令（retry_safe=False）恢复连接后绝不自动重放。
"""
import csv
import json
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
from pathlib import Path

from . import config, connection, errors, health_check, logger, recovery, state
from .results import Result

_TZ = timezone(timedelta(hours=8))


def exec_on_node(node, cmd_args, retry_safe=False, timeout=config.TIMEOUT_EXEC,
                 auto_recover=True, operation="exec"):
    cmd = cmd_args if isinstance(cmd_args, str) else " ".join(str(c) for c in cmd_args)
    if not health_check.quick_alive(node):
        state.set_state(node, config.DEGRADED)
        if not auto_recover:
            return Result(rc=255, stderr="transport unavailable", error_type=errors.MASTER)
        ok, ident, err = recovery.recover(node, trigger_error=errors.MASTER)
        if not ok:
            return Result(rc=255, stderr=f"recover failed: {err}",
                          error_type=err or errors.UNKNOWN)
    r = connection.exec_command(node, cmd, timeout=timeout)
    if r.rc == 0:
        if state.get_node(node)["state"] != config.READY:
            state.set_state(node, config.READY)
        logger.log(node=node, operation=operation, connection_state=config.READY,
                   exit_code=0, execution_duration=r.duration)
        return r
    et = r.error_type
    if et == errors.HOSTKEY:
        state.set_state(node, config.FAILED, last_error=et)
        logger.log(node=node, operation=operation, connection_state=config.FAILED,
                   exit_code=r.rc, error_type=et, message="host key error: node isolated")
        return r
    if et in errors.RECOVERABLE and auto_recover:
        state.set_state(node, config.DEGRADED)
        logger.log(node=node, operation=operation, connection_state=config.DEGRADED,
                   exit_code=r.rc, error_type=et, execution_duration=r.duration,
                   message=(r.stderr or "")[:200])
        ok, ident, err = recovery.recover(node, trigger_error=et)
        if ok and retry_safe:
            r2 = connection.exec_command(node, cmd, timeout=timeout)
            if r2.rc == 0:
                state.set_state(node, config.READY)
            logger.log(node=node, operation=operation + "_retry",
                       connection_state=config.READY if r2.rc == 0 else config.DEGRADED,
                       exit_code=r2.rc, error_type=r2.error_type,
                       execution_duration=r2.duration, retry_count=1)
            return r2
        return r  # 非幂等命令：连接已恢复，但绝不自动重放
    # REMOTE_CMD / TIMEOUT：不重建 Transport，原样返回
    logger.log(node=node, operation=operation, exit_code=r.rc,
               error_type=et, execution_duration=r.duration,
               message="remote command failed or timed out; transport kept")
    return r


def exec_parallel(nodes, cmd_args, parallel=8, retry_safe=False,
                  timeout=config.TIMEOUT_EXEC, operation="exec"):
    results = {}
    with ThreadPoolExecutor(max_workers=parallel) as pool:
        futures = {n: pool.submit(exec_on_node, n, cmd_args, retry_safe,
                                  timeout, True, operation) for n in nodes}
        for n, fut in futures.items():
            results[n] = fut.result()
    return results


def init_all(nodes=None):
    """串行建立全部 Transport；每台立即双重验证。返回 {node: (ok, ident, note)}。"""
    nodes = nodes or config.ALL_NODES
    results = {}
    for node in nodes:
        ok, ident, stage, et = health_check.double_check(node, operation="init_check")
        if ok:
            state.set_state(node, config.READY)
            results[node] = (True, ident, "READY_EXISTING")
            continue
        success, ident, err = recovery.recover(node, trigger_error=et)
        if success:
            results[node] = (True, ident, "READY_NEW")
        else:
            results[node] = (False, None, f"FAILED:{err}")
    logger.log(operation="init_summary",
               message=";".join(f"{n}={v[2]}" for n, v in results.items()))
    return results


def bench(nodes=None, rounds=100, parallel=8, out_dir=None):
    nodes = nodes or config.ALL_NODES
    start_iso = datetime.now(_TZ).isoformat(timespec="milliseconds")
    t0 = time.monotonic()
    rounds_data = []
    for i in range(rounds):
        tr = time.monotonic()
        res = exec_parallel(nodes, ["hostname"], parallel=parallel,
                            retry_safe=True, operation="bench_exec")
        dt = time.monotonic() - tr
        rounds_data.append({
            "round": i + 1, "duration": round(dt, 3),
            "results": {n: {"rc": r.rc, "duration": round(r.duration, 3),
                            "error_type": r.error_type,
                            "stdout": r.stdout.strip().splitlines()[0] if r.stdout.strip() else ""}
                        for n, r in res.items()},
        })
        print(f"round {i+1}/{rounds}: {dt:.2f}s "
              f"ok={sum(1 for r in res.values() if r.rc == 0)}/{len(nodes)}", flush=True)
    total_time = time.monotonic() - t0

    events = logger.read_events(since_iso=start_iso)
    auth_events = [e for e in events if e["operation"] == "auth_attempt"
                   and e["authentication_method"] == "password"]
    recover_events = [e for e in events if e["operation"] == "recover_begin"]
    all_cmds = [(rd, n) for rd in rounds_data for n in rd["results"]]
    success = sum(1 for rd, n in all_cmds if rd["results"][n]["rc"] == 0)
    cmd_times = [rd["results"][n]["duration"] for rd, n in all_cmds]
    round_times = [rd["duration"] for rd in rounds_data]
    summary = {
        "start": start_iso, "rounds": rounds, "nodes": nodes, "parallel": parallel,
        "total_commands": len(all_cmds), "success": success,
        "failed": len(all_cmds) - success,
        "password_auth_count": len(auth_events),
        "recover_count": len(recover_events),
        "total_wall_time_s": round(total_time, 2),
        "avg_round_s": round(sum(round_times) / len(round_times), 3),
        "max_round_s": max(round_times),
        "avg_cmd_s": round(sum(cmd_times) / len(cmd_times), 3),
        "max_cmd_s": max(cmd_times),
        "per_node": {n: {
            "success": sum(1 for rd in rounds_data if rd["results"][n]["rc"] == 0),
            "failed": sum(1 for rd in rounds_data if rd["results"][n]["rc"] != 0),
        } for n in nodes},
    }
    if out_dir:
        out = Path(out_dir)
        out.mkdir(parents=True, exist_ok=True)
        (out / "bench_summary.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
        (out / "bench_rounds.json").write_text(
            json.dumps(rounds_data, ensure_ascii=False), encoding="utf-8")
        with open(out / "bench_rounds.csv", "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["round", "round_duration_s", "node", "rc", "cmd_duration_s",
                        "error_type", "stdout"])
            for rd in rounds_data:
                for n in nodes:
                    r = rd["results"][n]
                    w.writerow([rd["round"], rd["duration"], n, r["rc"],
                                r["duration"], r["error_type"], r["stdout"]])
    return summary


def shutdown_all():
    for node in config.ALL_NODES:
        connection.close_transport(node, "shutdown")
        state.set_state(node, config.DISCONNECTED)
