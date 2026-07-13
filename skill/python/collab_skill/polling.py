# -*- coding: utf-8 -*-
"""轮询辅助：打回感知协议（SKILL.md §7 / 01_AGENT_WORKFLOW_PROTOCOL.md §2.5、§2.8）。

提交任一阶段评审之后不得假定会通过，必须按
指数退避节奏轮询：初始 30 秒，30s → 1m → 2m → 4m，上限 5 分钟。

注意：长时间轮询期间仍须按租约协议每 30 分钟调用 ``heartbeat_lease``，
可通过 ``on_poll`` 回调自行触发。
"""

from __future__ import annotations

import time

from .errors import CollabError, NotFoundError

__all__ = [
    "PollingTimeout",
    "wait_for_action",
    "watch_development_review",
    "watch_reviews",
    "REJECTED_STATUSES",
]

#: 打回类状态（SKILL.md §7：发现即读 Issue 与评审意见，进入修复流程）
REJECTED_STATUSES = frozenset({"test_failed", "review_failed", "changes_requested"})

#: Task development 阶段审核终态；stale 表示历史批准已失效，不能进入测试。
_STAGE_REVIEW_TERMINAL = frozenset({"approved", "changes_requested", "rejected", "stale"})


class PollingTimeout(CollabError):
    """轮询超时：在 timeout 秒内未等到目标状态。"""


def _as_status_set(until_status):
    if until_status is None:
        return None
    if isinstance(until_status, str):
        return {until_status}
    return set(until_status)


def wait_for_action(client, task_id, until_status=None, predicate=None,
                    initial=30, max_interval=300, timeout=3600,
                    project_id=None, on_poll=None, sleep=None):
    """轮询 ``get_next_actions`` / ``get_task``，直到任务到达期望状态或被打回。

    何时调用：阶段提交评审或其他 workflow command 之后（SKILL.md §7 打回感知协议）。

    :param client: CollabClient 实例。
    :param task_id: 任务 id。
    :param until_status: 期望状态（字符串或集合），如 ``"passed"``、``{"passed", "done"}``。
    :param predicate: 自定义判定函数 ``predicate(info) -> bool``，与 until_status 二选一或并用。
    :param initial: 初始轮询间隔秒数（默认 30）。
    :param max_interval: 间隔上限秒数（默认 300，即 5 分钟）。
    :param timeout: 总超时秒数（默认 3600）；超时抛 :class:`PollingTimeout`。
    :param on_poll: 每轮回调 ``on_poll(info)``（可用来做 heartbeat_lease）。
    :param sleep: 睡眠函数（默认 time.sleep，测试可注入）。
    :returns: dict：``{"taskId", "status", "matched", "rejected", "rounds", "elapsedSeconds", "info"}``。
        ``matched=True`` 表示命中 until_status/predicate；``rejected=True`` 表示进入
        test_failed / review_failed / changes_requested（应读取 Issue 与评审意见后修复）。

    说明：优先调用 ``GET /agent/tasks/{taskId}/next-actions``；该端点 404 时
    自动回落到 ``get_task`` 读取任务状态。
    """
    sleep = sleep or time.sleep
    wanted = _as_status_set(until_status)
    use_next_actions = True
    interval = float(initial)
    started = time.monotonic()
    rounds = 0

    while True:
        rounds += 1
        info = None
        if use_next_actions:
            try:
                info = client.get_next_actions(task_id)
            except NotFoundError:
                # Phase 5 端点未就绪：降级为 get_task 轮询
                use_next_actions = False
        if info is None:
            info = client.get_task(task_id)
        info = info if isinstance(info, dict) else {}
        status = info.get("currentStatus") or info.get("status")

        if on_poll:
            on_poll(info)

        result = {
            "taskId": task_id,
            "status": status,
            "matched": False,
            "rejected": status in REJECTED_STATUSES,
            "rounds": rounds,
            "elapsedSeconds": time.monotonic() - started,
            "info": info,
        }
        if predicate is not None and predicate(info):
            result["matched"] = True
            return result
        if wanted is not None and status in wanted:
            result["matched"] = True
            return result
        if status in REJECTED_STATUSES:
            # 打回：立即返回，调用方按 §2.8 读 Issue → 修复 → 重新提交
            return result

        if time.monotonic() - started + interval > timeout:
            raise PollingTimeout(
                "轮询任务 %s 超时（%ss），最后状态 %s" % (task_id, timeout, status)
            )
        sleep(interval)
        interval = min(interval * 2, float(max_interval))


def _development_review_status(review):
    """将阶段摘要折叠为可执行结论；历史 approved 永远不能冒充当前批准。"""
    review = review if isinstance(review, dict) else {}
    effective = review.get("effectiveStatus")
    latest = review.get("latestStatus")
    is_current = review.get("isCurrent") is True

    if (effective == "approved" or latest == "approved"):
        return "approved" if is_current and effective == "approved" else "stale"
    if effective in _STAGE_REVIEW_TERMINAL:
        return effective
    if latest in _STAGE_REVIEW_TERMINAL:
        return latest
    return effective or latest


def watch_development_review(client, task_id, initial=30, max_interval=300, timeout=3600,
                             on_poll=None, sleep=None):
    """轮询 Task ``development`` 阶段的当前有效审核结论（SKILL.md §7 同款退避节奏）。

    何时调用：submit_task_stage_review(..., "development") 后等待审核 Agent 给出结论。

    :returns: dict：``{"taskId", "reviewStatus", "taskStatus", "approved", "stageReview",
        "review", "rounds", "elapsedSeconds"}``。仅 ``effectiveStatus=approved`` 且
        ``isCurrent=true`` 才返回 ``approved=true``；历史批准失效时返回 stale。
    :raises PollingTimeout: 超时未出结论。
    """
    sleep = sleep or time.sleep
    interval = float(initial)
    started = time.monotonic()
    rounds = 0

    while True:
        rounds += 1
        summary = client.get_task_stage_review_summary(task_id, "development")
        summary = summary if isinstance(summary, dict) else {}
        review = summary.get("review")
        review = review if isinstance(review, dict) else {}
        review_status = _development_review_status(review)
        task = client.get_task(task_id)
        task_status = (task or {}).get("status") if isinstance(task, dict) else None

        if on_poll:
            on_poll({"stageReview": summary, "review": review, "task": task})

        if review_status in _STAGE_REVIEW_TERMINAL:
            return {
                "taskId": task_id,
                "reviewStatus": review_status,
                "taskStatus": task_status,
                "approved": review_status == "approved",
                "stageReview": summary,
                "review": review,
                "rounds": rounds,
                "elapsedSeconds": time.monotonic() - started,
            }

        if time.monotonic() - started + interval > timeout:
            raise PollingTimeout(
                "轮询任务 %s 的 development 阶段审核超时（%ss），最后 reviewStatus=%s taskStatus=%s"
                % (task_id, timeout, review_status, task_status)
            )
        sleep(interval)
        interval = min(interval * 2, float(max_interval))


def watch_reviews(client, task_id, initial=30, max_interval=300, timeout=3600,
                  on_poll=None, sleep=None):
    """兼容别名；当前流程只轮询 Task development 阶段，不读取 ChangeSet.reviewStatus。"""
    return watch_development_review(
        client,
        task_id,
        initial=initial,
        max_interval=max_interval,
        timeout=timeout,
        on_poll=on_poll,
        sleep=sleep,
    )
