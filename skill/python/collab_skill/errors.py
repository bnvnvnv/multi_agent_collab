# -*- coding: utf-8 -*-
"""异常层级与错误码映射。

依据 docs/spec/05_agent_skill/02_AGENT_API_CLIENT_SPEC.md §5 错误处理表：
服务端统一错误结构可能是两种形态之一（客户端都要兼容）：

1. 后端当前实现（Phase 1-4）：``{"code": "...", "message": "...", "details": {...}}``
2. OpenAPI 统一信封：``{"success": false, "error": {"code", "message", "details"}, "requestId"}``

按 ``code`` 字段分发到具体异常类型；未知错误码回落到 :class:`CollabError`。
所有异常消息经过脱敏，绝不包含 API Key 明文（``mac_***``）。
"""

from __future__ import annotations

import re

__all__ = [
    "CollabError",
    "ValidationError",
    "UnauthorizedError",
    "ForbiddenError",
    "NotFoundError",
    "VersionConflictError",
    "InvalidStateError",
    "TaskAlreadyClaimedError",
    "LeaseExpiredError",
    "ContextStaleError",
    "SelfReviewForbiddenError",
    "EnvironmentNotAvailableError",
    "CredentialsAlreadyIssuedError",
    "IdempotencyKeyReusedError",
    "CompletionCheckFailedError",
    "ConflictDetectedError",
    "mask_secrets",
    "error_from_response",
]

# API Key 形如 mac_<base64url>，日志/异常中一律脱敏为 mac_***
_KEY_PATTERN = re.compile(r"mac_[A-Za-z0-9_\-]{4,}")


def mask_secrets(text, extra_secrets=()):
    """把文本中的 API Key 明文替换为 ``mac_***``。

    :param text: 任意文本（None 原样返回）。
    :param extra_secrets: 额外需要脱敏的明文（例如当前 client 的 api_key）。
    """
    if text is None:
        return text
    text = str(text)
    for secret in extra_secrets:
        if secret:
            text = text.replace(secret, "mac_***")
    return _KEY_PATTERN.sub("mac_***", text)


def _scrub(value, extra_secrets=()):
    """递归脱敏 details 里的字符串。"""
    if isinstance(value, str):
        return mask_secrets(value, extra_secrets)
    if isinstance(value, dict):
        return {k: _scrub(v, extra_secrets) for k, v in value.items()}
    if isinstance(value, list):
        return [_scrub(v, extra_secrets) for v in value]
    return value


class CollabError(Exception):
    """协作系统 Skill 异常基类。未知错误码统一落到本类。

    属性：
      - ``code``：服务端错误码（UPPER_SNAKE_CASE），可能为 None（网络错误等）。
      - ``http_status``：HTTP 状态码，可能为 None。
      - ``details``：服务端 details 对象（已脱敏）。
      - ``request_id``：服务端 requestId（如有）。
    """

    def __init__(self, message, code=None, http_status=None, details=None, request_id=None):
        super().__init__(message)
        self.code = code
        self.http_status = http_status
        self.details = details or {}
        self.request_id = request_id

    def __str__(self):
        base = super().__str__()
        parts = []
        if self.code:
            parts.append("code=%s" % self.code)
        if self.http_status:
            parts.append("http=%s" % self.http_status)
        if self.request_id:
            parts.append("requestId=%s" % self.request_id)
        return "%s (%s)" % (base, ", ".join(parts)) if parts else base


class ValidationError(CollabError):
    """400/422 VALIDATION_ERROR / VALIDATION_FAILED：参数校验失败，修正参数后重试。"""


class UnauthorizedError(CollabError):
    """401 UNAUTHORIZED：API Key 缺失或无效，检查配置，不要盲目重试。"""


class ForbiddenError(CollabError):
    """403 FORBIDDEN：无权限执行该操作，不要重试。"""


class NotFoundError(CollabError):
    """404 NOT_FOUND：目标对象或端点不存在。"""


class VersionConflictError(CollabError):
    """409 VERSION_CONFLICT：乐观锁版本冲突。重新拉取、合并后再提交，不得覆盖。"""


class InvalidStateError(CollabError):
    """409 INVALID_STATE / INVALID_STATE_TRANSITION：状态机不允许该转移。先 get_task 确认当前状态。"""


class TaskAlreadyClaimedError(CollabError):
    """409 TASK_ALREADY_CLAIMED：任务已被其他 Agent 领取。调 get_next_actions 换任务，不得强抢。"""


class LeaseExpiredError(CollabError):
    """409 LEASE_EXPIRED / WORK_ASSIGNMENT_LEASE_EXPIRED / ENVIRONMENT_LEASE_EXPIRED：租约已过期，重新 claim。"""


class ContextStaleError(CollabError):
    """409 CONTEXT_STALE：上下文快照已过期（上游需求/设计/契约已变更）。

    自助恢复顺序：get_context_package 读取新上下文 → 确认可继续后调 refresh_context
    恢复任务状态并生成新快照 → 用新 contextSnapshotId 重新提交。
    注意：只重新 get_context_package 不会把任务从 context_stale 状态恢复。
    """


class SelfReviewForbiddenError(CollabError):
    """403 SELF_REVIEW_FORBIDDEN：不得测试或评审自己提交的内容，换评审人。"""


class EnvironmentNotAvailableError(CollabError):
    """409 ENVIRONMENT_NOT_AVAILABLE：没有可用测试环境，稍后重试或换标签。"""


class CredentialsAlreadyIssuedError(CollabError):
    """409 CREDENTIALS_ALREADY_ISSUED：本租约周期内凭证已一次性下发过，不能再次获取。"""


class IdempotencyKeyReusedError(CollabError):
    """409 IDEMPOTENCY_KEY_REUSED：同一 Idempotency-Key 被用于不同请求体，换新 key。"""


class CompletionCheckFailedError(CollabError):
    """409 COMPLETION_CHECK_FAILED：complete_task 服务端检查未通过，按 details.missingConditions 补齐。"""


class ConflictDetectedError(CollabError):
    """409 CONFLICT_DETECTED：影响范围冲突。查看 graph conflicts，协调后再提交。"""


#: 错误码 → 异常类映射（02_AGENT_API_CLIENT_SPEC §5 + 后端 common/errors.ts 实际错误码的并集）
CODE_TO_ERROR = {
    "VALIDATION_ERROR": ValidationError,
    "VALIDATION_FAILED": ValidationError,
    "UNAUTHORIZED": UnauthorizedError,
    "FORBIDDEN": ForbiddenError,
    "NOT_FOUND": NotFoundError,
    "VERSION_CONFLICT": VersionConflictError,
    "INVALID_STATE": InvalidStateError,
    "INVALID_STATE_TRANSITION": InvalidStateError,
    "TASK_ALREADY_CLAIMED": TaskAlreadyClaimedError,
    "LEASE_EXPIRED": LeaseExpiredError,
    "WORK_ASSIGNMENT_LEASE_EXPIRED": LeaseExpiredError,
    "ENVIRONMENT_LEASE_EXPIRED": LeaseExpiredError,
    "CONTEXT_STALE": ContextStaleError,
    "SELF_REVIEW_FORBIDDEN": SelfReviewForbiddenError,
    "ENVIRONMENT_NOT_AVAILABLE": EnvironmentNotAvailableError,
    "CREDENTIALS_ALREADY_ISSUED": CredentialsAlreadyIssuedError,
    "IDEMPOTENCY_KEY_REUSED": IdempotencyKeyReusedError,
    "COMPLETION_CHECK_FAILED": CompletionCheckFailedError,
    "CONFLICT_DETECTED": ConflictDetectedError,
}

#: 无错误码时按 HTTP 状态回落
STATUS_FALLBACK = {
    400: ValidationError,
    401: UnauthorizedError,
    403: ForbiddenError,
    404: NotFoundError,
    422: ValidationError,
}


def error_from_response(http_status, payload, fallback_message=None, secrets=()):
    """把服务端错误响应转换成具体异常实例（不抛出，由调用方 raise）。

    兼容两种响应形态：
      - 后端实际实现：顶层 ``{code, message, details}``；
      - OpenAPI 信封：``{success: false, error: {code, message, details}, requestId}``。
    """
    payload = payload if isinstance(payload, dict) else {}
    err = payload.get("error") if isinstance(payload.get("error"), dict) else None
    source = err if err is not None else payload
    code = source.get("code")
    message = source.get("message") or fallback_message or "请求失败"
    details = source.get("details") if isinstance(source.get("details"), dict) else {}
    request_id = payload.get("requestId") or source.get("requestId")

    cls = CODE_TO_ERROR.get(code) if code else None
    if cls is None:
        cls = STATUS_FALLBACK.get(http_status, CollabError)
    return cls(
        mask_secrets(message, secrets),
        code=code,
        http_status=http_status,
        details=_scrub(details, secrets),
        request_id=request_id,
    )
