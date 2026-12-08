"""双重健康检查：Transport 活性 + 独立 Channel 实际命令探测。

- quick_alive：纯本地状态判断（is_alive），无网络交互，不与正式任务争抢资源；
- double_check：仅用于初始化/恢复/人工 status，不介入每次命令执行。
"""
from . import config, connection, errors, logger


def quick_alive(node):
    return connection.get_transport(node) is not None


def double_check(node, operation="health_check"):
    """返回 (ok, transport_ident, failed_stage, error_type)。"""
    t = connection.get_transport(node)
    if t is None:
        logger.log(node=node, operation=operation, connection_state=config.DEGRADED,
                   error_type=errors.MASTER, message="stage1 transport not alive")
        return False, None, "transport", errors.MASTER
    ident = hex(id(t))
    r = connection.exec_command(node, "echo SSH_OK", timeout=15)
    ok = r.rc == 0 and "SSH_OK" in r.stdout
    if not ok:
        logger.log(node=node, operation=operation, connection_state=config.DEGRADED,
                   exit_code=r.rc, error_type=r.error_type,
                   execution_duration=r.duration, message="stage2 channel probe failed")
        return False, ident, "channel_probe", r.error_type
    logger.log(node=node, operation=operation, connection_state=config.READY,
               exit_code=0, execution_duration=r.duration, message=f"transport={ident}")
    return True, ident, "", ""
