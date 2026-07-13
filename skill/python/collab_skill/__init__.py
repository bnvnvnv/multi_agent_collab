# -*- coding: utf-8 -*-
"""collab_skill：多 Agent 协作开发系统的本地 Agent Skill Python 客户端。

用法::

    from collab_skill import CollabClient
    client = CollabClient(base_url="http://localhost:3000/api/v1",
                          api_key="mac_...", agent_name="dev-agent",
                          agent_role="developer")

协议真源：docs/spec/05_agent_skill/SKILL.md。
"""

from .client import CollabClient, WORK_ASSIGNMENT_KINDS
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
from .polling import PollingTimeout, wait_for_action, watch_development_review, watch_reviews
from .runner import (
    RunnerAttestationPayload,
    RunnerCheckResult,
    RunnerCompletionRequest,
    RunnerEnvironmentAttestation,
    RunnerExecutionResults,
    RunnerPayloadError,
    RunnerSigner,
    RunnerSigningError,
    build_runner_attestation_payload,
    build_runner_completion_request,
    canonicalize_runner_payload,
    sign_runner_payload,
)

__version__ = "0.3.0"

__all__ = [
    "CollabClient",
    "WORK_ASSIGNMENT_KINDS",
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
    "watch_development_review",
    "watch_reviews",
    "RunnerAttestationPayload",
    "RunnerCheckResult",
    "RunnerCompletionRequest",
    "RunnerEnvironmentAttestation",
    "RunnerExecutionResults",
    "RunnerPayloadError",
    "RunnerSigner",
    "RunnerSigningError",
    "build_runner_attestation_payload",
    "build_runner_completion_request",
    "canonicalize_runner_payload",
    "sign_runner_payload",
]
