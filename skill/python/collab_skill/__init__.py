# -*- coding: utf-8 -*-
"""collab_skill：多 Agent 协作开发系统的本地 Agent Skill Python 客户端。

用法::

    from collab_skill import CollabClient
    client = CollabClient(base_url="http://localhost:3000/api/v1",
                          api_key="mac_...", agent_name="dev-agent",
                          agent_role="developer")

协议真源：docs/spec/05_agent_skill/SKILL.md。
"""

from .client import CollabClient
from .config import DEFAULT_CONFIG, load_config
from .errors import (
    CollabError,
    ValidationError,
    UnauthorizedError,
    ForbiddenError,
    NotFoundError,
    VersionConflictError,
    InvalidStateError,
    TaskAlreadyClaimedError,
    LeaseExpiredError,
    ContextStaleError,
    SelfReviewForbiddenError,
    EnvironmentNotAvailableError,
    CredentialsAlreadyIssuedError,
    IdempotencyKeyReusedError,
    CompletionCheckFailedError,
    ConflictDetectedError,
    mask_secrets,
)
from .polling import PollingTimeout, wait_for_action, watch_reviews

__version__ = "0.3.0"

__all__ = [
    "CollabClient",
    "load_config",
    "DEFAULT_CONFIG",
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
    "PollingTimeout",
    "wait_for_action",
    "watch_reviews",
]
