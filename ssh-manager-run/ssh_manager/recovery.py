"""单节点自动恢复：关闭本节点 Transport -> 重建 -> 双重检查。

- 独立的 per-node 恢复锁（与 Channel 锁分离），避免并发重复重建；
- 拿到恢复锁后先做双重检查，已被其他线程恢复则直接返回；
- 连接类错误退避 2/4/8s+抖动；认证类错误退避 >=60s/120s+抖动并写节点级冷却；
- 冷却期间任何线程不得对该节点发起密码认证，调用立即以 AUTH_COOLDOWN 返回；
- 主机密钥错误立即 FAILED，绝不重试；
- 达到上限 FAILED 并设置终止冷却、上报，绝不无限重试；不触碰其他节点 Transport。
"""
import random
import threading
import time

from . import config, connection, errors, health_check, logger, state

_LOCKS = {}
_GUARD = threading.Lock()


def _recover_lock(node):
    with _GUARD:
        if node not in _LOCKS:
            _LOCKS[node] = threading.RLock()
        return _LOCKS[node]


def recover(node, trigger_error=""):
    """返回 (ok, transport_ident, last_error)。"""
    with _recover_lock(node):
        ok, ident, _, _ = health_check.double_check(node, operation="recover_precheck")
        if ok:
            state.set_state(node, config.READY)
            return True, ident, ""

        rec = state.get_node(node)
        state.set_state(node, config.RECOVERING,
                        recover_count=rec.get("recover_count", 0) + 1)
        logger.log(node=node, operation="recover_begin",
                   connection_state=config.RECOVERING, error_type=trigger_error,
                   message=f"trigger={trigger_error}")
        connection.close_transport(node, "recover")

        last = trigger_error or errors.CONN
        for attempt in range(config.MAX_RECOVER_ATTEMPTS):
            if attempt > 0:
                if last == errors.AUTH:
                    wait = config.AUTH_BACKOFF[min(attempt - 1, len(config.AUTH_BACKOFF) - 1)] \
                        + random.uniform(0, config.AUTH_JITTER)
                    state.set_auth_cooldown(node, wait)
                else:
                    wait = config.CONN_BACKOFF[min(attempt - 1, len(config.CONN_BACKOFF) - 1)] \
                        + random.uniform(0, config.CONN_JITTER)
                logger.log(node=node, operation="recover_wait",
                           connection_state=config.RECOVERING, retry_count=attempt,
                           error_type=last, message=f"backoff {wait:.1f}s")
                time.sleep(wait)

            ok, et, msg = connection.connect_node(node)
            if msg.startswith("NO_LOCAL_PASSWORD"):
                state.set_state(node, config.FAILED, last_error="NO_LOCAL_PASSWORD")
                logger.log(node=node, operation="node_failed",
                           connection_state=config.FAILED, error_type=errors.AUTH,
                           message="no local password in daemon; restart daemon with SSH_PASS")
                return False, None, "NO_LOCAL_PASSWORD"
            if et == errors.AUTH_COOLDOWN:
                # 已达到上限的其他恢复流程设置了终止冷却；不得再开启一轮认证。
                state.set_state(node, config.FAILED, last_error=errors.AUTH_COOLDOWN)
                logger.log(node=node, operation="node_failed",
                           connection_state=config.FAILED, error_type=errors.AUTH_COOLDOWN,
                           message=msg)
                return False, None, errors.AUTH_COOLDOWN
            if ok:
                ok2, ident, stage, et2 = health_check.double_check(node, operation="recover_check")
                if ok2:
                    state.set_state(node, config.READY,
                                    auth_fail_count=0, last_error="")
                    logger.log(node=node, operation="recover_ok",
                               connection_state=config.READY, retry_count=attempt,
                               message=f"transport={ident}")
                    return True, ident, ""
                last = et2 or errors.UNKNOWN
            else:
                last = et
            if last == errors.HOSTKEY:
                state.set_state(node, config.FAILED, last_error=last)
                logger.log(node=node, operation="node_failed",
                           connection_state=config.FAILED, error_type=last,
                           message="HOST KEY mismatch: isolated immediately, manual verification required")
                return False, None, last

        if last == errors.AUTH:
            # 达到上限后仍保留节点级终止冷却，防止另一线程立刻重新开启认证循环。
            terminal_wait = config.AUTH_BACKOFF[-1] + random.uniform(0, config.AUTH_JITTER)
            state.set_auth_cooldown(node, terminal_wait)
            logger.log(node=node, operation="auth_cooldown_set",
                       connection_state=config.RECOVERING, error_type=errors.AUTH,
                       message=f"terminal cooldown {terminal_wait:.1f}s; automatic auth stopped")
        state.set_state(node, config.FAILED, last_error=last)
        hint = ("authentication refused repeatedly: other sources may still be triggering "
                "pam_faillock lock on the server; automatic auth stopped, please inspect "
                "/var/log/secure manually") if last == errors.AUTH else \
               f"recovery exhausted after {config.MAX_RECOVER_ATTEMPTS} attempts"
        logger.log(node=node, operation="node_failed", connection_state=config.FAILED,
                   error_type=last, message=hint)
        return False, None, last
