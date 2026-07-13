# -*- coding: utf-8 -*-
"""collab_skill 离线单元测试（不需要后端运行）。

运行方式（任选其一）::

    cd skill/python && python -m unittest discover tests -v
    python -m unittest discover skill/python/tests -v      # 仓库根目录

覆盖：错误码→异常映射、请求头（Authorization/X-Agent-Name/Idempotency-Key）、
URL 拼接（抽查 10+ 个方法）、分页参数、config 加载优先级、日志/异常脱敏、
统一信封解包、重试幂等键复用、轮询退避。
"""

import io
import json
import os
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

# 让 tests 目录独立可发现：把包目录 skill/python 加入 sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from collab_skill import (  # noqa: E402
    CollabClient,
    CollabError,
    CompletionCheckFailedError,
    ConflictDetectedError,
    ContextStaleError,
    CredentialsAlreadyIssuedError,
    EnvironmentNotAvailableError,
    ForbiddenError,
    IdempotencyKeyReusedError,
    InvalidStateError,
    LeaseExpiredError,
    NotFoundError,
    SelfReviewForbiddenError,
    TaskAlreadyClaimedError,
    UnauthorizedError,
    ValidationError,
    VersionConflictError,
    WORK_ASSIGNMENT_KINDS,
    load_config,
)
from collab_skill.polling import (  # noqa: E402
    PollingTimeout,
    wait_for_action,
    watch_development_review,
    watch_reviews,
)

BASE = "http://api.test/api/v1"
KEY = "mac_supersecretkey123"


class _FakeResponse(io.BytesIO):
    """模拟 urlopen 的返回值。"""


class RecordingOpener(object):
    """捕获请求并按脚本返回响应/异常的假 opener。"""

    def __init__(self, responses=None):
        # responses: 列表，每项为 dict(status=200, body=...) 或 Exception
        self.responses = list(responses or [])
        self.requests = []

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        if self.responses:
            item = self.responses.pop(0)
        else:
            item = {"status": 200, "body": {}}
        if isinstance(item, Exception):
            raise item
        body = item.get("body", {})
        raw = json.dumps(body).encode("utf-8") if not isinstance(body, bytes) else body
        return _FakeResponse(raw)

    @property
    def last(self):
        return self.requests[-1]

    def last_headers(self):
        return {k.lower(): v for k, v in self.last.header_items()}

    def last_body(self):
        data = self.last.data
        return json.loads(data.decode("utf-8")) if data else None


def http_error(status, payload):
    raw = json.dumps(payload).encode("utf-8")
    return urllib.error.HTTPError("http://api.test", status, "err", {}, io.BytesIO(raw))


def make_client(**kwargs):
    """构造隔离于环境变量/配置文件的测试客户端。"""
    kwargs.setdefault("base_url", BASE)
    kwargs.setdefault("api_key", KEY)
    kwargs.setdefault("agent_name", "test-agent")
    kwargs.setdefault("agent_role", "developer")
    kwargs.setdefault("config", {})
    client = CollabClient(**kwargs)
    opener = RecordingOpener()
    client._opener = opener
    client._sleep = lambda *_: None
    return client, opener


# ----------------------------------------------------------------------
# 1. 错误码 → 异常映射（全覆盖）
# ----------------------------------------------------------------------
class TestErrorMapping(unittest.TestCase):
    CASES = [
        (400, "VALIDATION_ERROR", ValidationError),
        (422, "VALIDATION_FAILED", ValidationError),
        (401, "UNAUTHORIZED", UnauthorizedError),
        (403, "FORBIDDEN", ForbiddenError),
        (403, "SELF_REVIEW_FORBIDDEN", SelfReviewForbiddenError),
        (404, "NOT_FOUND", NotFoundError),
        (409, "VERSION_CONFLICT", VersionConflictError),
        (409, "INVALID_STATE", InvalidStateError),
        (409, "INVALID_STATE_TRANSITION", InvalidStateError),
        (409, "TASK_ALREADY_CLAIMED", TaskAlreadyClaimedError),
        (409, "LEASE_EXPIRED", LeaseExpiredError),
        (409, "WORK_ASSIGNMENT_LEASE_EXPIRED", LeaseExpiredError),
        (409, "ENVIRONMENT_LEASE_EXPIRED", LeaseExpiredError),
        (409, "CONTEXT_STALE", ContextStaleError),
        (409, "ENVIRONMENT_NOT_AVAILABLE", EnvironmentNotAvailableError),
        (409, "CREDENTIALS_ALREADY_ISSUED", CredentialsAlreadyIssuedError),
        (409, "IDEMPOTENCY_KEY_REUSED", IdempotencyKeyReusedError),
        (409, "COMPLETION_CHECK_FAILED", CompletionCheckFailedError),
        (409, "CONFLICT_DETECTED", ConflictDetectedError),
    ]

    def test_backend_shape_all_codes(self):
        """后端实际实现形态：顶层 {code, message, details}。"""
        for status, code, exc_cls in self.CASES:
            client, opener = make_client()
            opener.responses = [http_error(status, {"code": code, "message": "boom", "details": {"x": 1}})]
            with self.assertRaises(exc_cls, msg=code) as ctx:
                client.get_task("t1")
            self.assertEqual(ctx.exception.code, code)
            self.assertEqual(ctx.exception.http_status, status)
            self.assertEqual(ctx.exception.details, {"x": 1})

    def test_openapi_envelope_shape(self):
        """OpenAPI 信封形态：{success:false, error:{...}, requestId}。"""
        client, opener = make_client()
        opener.responses = [
            http_error(409, {
                "success": False,
                "error": {"code": "TASK_ALREADY_CLAIMED", "message": "已被领取", "details": {"taskId": "t1"}},
                "requestId": "req-1",
            })
        ]
        with self.assertRaises(TaskAlreadyClaimedError) as ctx:
            client.claim_task("t1")
        self.assertEqual(ctx.exception.request_id, "req-1")
        self.assertEqual(ctx.exception.details["taskId"], "t1")

    def test_unknown_code_falls_back_to_base(self):
        client, opener = make_client()
        opener.responses = [http_error(409, {"code": "SOMETHING_NEW", "message": "?"})]
        with self.assertRaises(CollabError) as ctx:
            client.get_task("t1")
        self.assertIs(type(ctx.exception), CollabError)
        self.assertEqual(ctx.exception.code, "SOMETHING_NEW")

    def test_no_code_falls_back_by_http_status(self):
        for status, exc_cls in [(400, ValidationError), (401, UnauthorizedError),
                                (403, ForbiddenError), (404, NotFoundError)]:
            client, opener = make_client()
            opener.responses = [http_error(status, {"message": "no code"})]
            with self.assertRaises(exc_cls):
                client.get_me()

    def test_network_error_raises_collab_error(self):
        client, opener = make_client()
        opener.responses = [urllib.error.URLError("conn refused")] * 3
        with self.assertRaises(CollabError):
            client.get_me()


# ----------------------------------------------------------------------
# 2. 请求头
# ----------------------------------------------------------------------
class TestHeaders(unittest.TestCase):
    def test_auth_and_agent_headers(self):
        client, opener = make_client()
        client.get_me()
        headers = opener.last_headers()
        self.assertEqual(headers["authorization"], "Bearer %s" % KEY)
        self.assertEqual(headers["x-agent-name"], "test-agent")
        self.assertEqual(headers["x-agent-role"], "developer")
        self.assertIn("x-request-id", headers)
        self.assertEqual(headers["content-type"], "application/json")
        self.assertEqual(headers["user-agent"], "multi-agent-collab-skill/0.3")

    def test_write_gets_auto_idempotency_key(self):
        client, opener = make_client()
        client.create_project("p")
        headers = opener.last_headers()
        self.assertIn("idempotency-key", headers)
        self.assertTrue(len(headers["idempotency-key"]) >= 32)

    def test_explicit_idempotency_key_respected(self):
        client, opener = make_client()
        client.post("/projects", {"name": "p"}, idempotency_key="my-key-001")
        self.assertEqual(opener.last_headers()["idempotency-key"], "my-key-001")

    def test_get_has_no_idempotency_key(self):
        client, opener = make_client()
        client.get_task("t1")
        self.assertNotIn("idempotency-key", opener.last_headers())

    def test_api_key_never_in_url_or_body(self):
        client, opener = make_client()
        client.claim_task("t1", lease_minutes=60)
        self.assertNotIn(KEY, opener.last.full_url)
        self.assertNotIn(KEY.encode(), opener.last.data or b"")

    def test_missing_api_key_raises(self):
        client = CollabClient(base_url=BASE, api_key=None, config={"apiKey": None})
        with self.assertRaises(CollabError):
            client.get_me()


# ----------------------------------------------------------------------
# 3. URL 拼接（抽查 10+ 个方法）
# ----------------------------------------------------------------------
class TestUrlBuilding(unittest.TestCase):
    def check(self, invoke, method, url_suffix, body_subset=None):
        client, opener = make_client()
        invoke(client)
        req = opener.last
        self.assertEqual(req.get_method(), method)
        full = req.full_url
        path = full.split("?")[0]
        self.assertEqual(path, BASE + url_suffix, full)
        if body_subset:
            body = opener.last_body()
            for key, value in body_subset.items():
                self.assertEqual(body.get(key), value, key)
        return opener

    def test_get_task(self):
        self.check(lambda c: c.get_task("t1"), "GET", "/tasks/t1")

    def test_get_task_gates(self):
        self.check(lambda c: c.get_task_gates("t1"), "GET", "/tasks/t1/gates")

    def test_create_agent_identity(self):
        self.check(
            lambda c: c.create_agent_identity("worker-1", "developer"),
            "POST", "/agent-identities",
            {"name": "worker-1", "role": "developer"},
        )

    def test_create_api_key_uses_explicit_project_allowlist(self):
        self.check(
            lambda c: c.create_api_key(
                "human-key", ["project:read"], ["p1"], "2027-01-01T00:00:00Z",
            ),
            "POST", "/api-keys",
            {
                "name": "human-key",
                "scopes": ["project:read"],
                "projectIds": ["p1"],
                "expiresAt": "2027-01-01T00:00:00Z",
            },
        )

    def test_list_agent_identities(self):
        self.check(
            lambda c: c.list_agent_identities(page=2, page_size=10),
            "GET", "/agent-identities",
        )

    def test_create_agent_api_key(self):
        self.check(
            lambda c: c.create_agent_api_key(
                "agent1", "worker-key", ["task:*"], ["p1"], "2027-01-01T00:00:00Z",
            ),
            "POST", "/agent-identities/agent1/api-keys",
            {
                "name": "worker-key",
                "scopes": ["task:*"],
                "projectIds": ["p1"],
                "expiresAt": "2027-01-01T00:00:00Z",
            },
        )

    def test_assign_and_list_project_agent_roles(self):
        self.check(
            lambda c: c.assign_project_agent_role("p1", "agent1", "developer"),
            "POST", "/projects/p1/agent-roles",
            {"agentId": "agent1", "role": "developer"},
        )
        self.check(
            lambda c: c.list_project_agent_roles("p1"),
            "GET", "/projects/p1/agent-roles",
        )

    def test_claim_task(self):
        self.check(lambda c: c.claim_task("t1"), "POST", "/tasks/t1/claim",
                   {"leaseMinutes": 120})

    def test_start_task(self):
        self.check(lambda c: c.start_task("t1"), "POST", "/tasks/t1/start")

    def test_heartbeat_lease(self):
        self.check(lambda c: c.heartbeat_lease("t1"), "POST", "/tasks/t1/lease/heartbeat")

    def test_submit_changeset(self):
        opener = self.check(
            lambda c: c.submit_changeset(
                "t1", "snap1", "repo1", "feat/x",
                "0123456789abcdef0123456789abcdef01234567", "did stuff",
                changed_areas=["api:GET /x"],
                override_out_of_scope=True,
            ),
            "POST", "/tasks/t1/changesets",
            {
                "contextSnapshotId": "snap1",
                "repositoryId": "repo1",
                "branch": "feat/x",
                "headCommitSha": "0123456789abcdef0123456789abcdef01234567",
                "diffSummary": "did stuff",
                "changedAreas": ["api:GET /x"],
                "overrideOutOfScope": True,
            },
        )
        body = opener.last_body()
        for removed in ("commits", "changedFiles", "ciStatus", "pullRequest"):
            self.assertNotIn(removed, body)
        self.assertIn("idempotency-key", opener.last_headers())

    def test_requirement_workflow_stage_methods(self):
        opener = self.check(
            lambda c: c.submit_requirement_stage_review("r1", "design"),
            "POST", "/requirements/r1/stages/design/submit-review",
        )
        self.assertIn("idempotency-key", opener.last_headers())
        self.assertIsNone(opener.last_body())
        self.check(
            lambda c: c.get_requirement_stage_review_summary("r1", "split"),
            "GET", "/requirements/r1/stages/split/review-summary",
        )
        self.check(
            lambda c: c.get_requirement_stage_gate("r1", "analysis"),
            "GET", "/requirements/r1/stages/analysis/gate",
        )
        with self.assertRaisesRegex(ValueError, "requirement workflow stage"):
            make_client()[0].submit_requirement_stage_review("r1", "development")

    def test_requirement_design_stage_serializes_optional_completion_evidence(self):
        opener = self.check(
            lambda c: c.submit_requirement_stage_review(
                "r1",
                "design",
                completion_summary="设计、功能点和冻结契约均已完成",
                checklist=["DesignDoc 已冻结", "Feature 验收标准已映射"],
                evidence_refs=[{
                    "type": "contract_baseline",
                    "id": "baseline1",
                    "note": "当前活动基线",
                }],
                structured_evidence={"featureCoverageComplete": True},
            ),
            "POST", "/requirements/r1/stages/design/submit-review",
            {
                "completionSummary": "设计、功能点和冻结契约均已完成",
                "checklist": ["DesignDoc 已冻结", "Feature 验收标准已映射"],
                "evidenceRefs": [{
                    "type": "contract_baseline",
                    "id": "baseline1",
                    "note": "当前活动基线",
                }],
                "structuredEvidence": {"featureCoverageComplete": True},
            },
        )
        self.assertIn("idempotency-key", opener.last_headers())

    def test_requirement_analysis_completion_evidence_requires_new_requirement_version(self):
        client, opener = make_client()
        with self.assertRaisesRegex(ValueError, "new Requirement version"):
            client.submit_requirement_stage_review(
                "r1", "analysis", completion_summary="临时附加说明",
            )
        self.assertEqual(opener.requests, [])
        with self.assertRaisesRegex(ValueError, "new Requirement version"):
            client.submit_workflow_stage_review(
                "requirement", "r1", "analysis", checklist=[],
            )
        self.assertEqual(opener.requests, [])

    def test_workflow_stage_review_context(self):
        self.check(
            lambda c: c.get_workflow_stage_review_context("round1"),
            "GET", "/review-rounds/round1/workflow-stage-context",
        )

    def test_submit_contract_for_review(self):
        self.check(
            lambda c: c.submit_contract_for_review("c1"),
            "POST", "/contracts/c1/submit-review",
        )

    def test_task_workflow_stage_methods(self):
        opener = self.check(
            lambda c: c.submit_task_stage_review("t1", "development"),
            "POST", "/tasks/t1/stages/development/submit-review",
        )
        self.assertIn("idempotency-key", opener.last_headers())
        self.assertIsNone(opener.last_body())
        self.check(
            lambda c: c.get_task_stage_review_summary("t1", "verification"),
            "GET", "/tasks/t1/stages/verification/review-summary",
        )
        self.check(
            lambda c: c.get_task_stage_gate("t1", "acceptance"),
            "GET", "/tasks/t1/stages/acceptance/gate",
        )
        with self.assertRaisesRegex(ValueError, "task workflow stage"):
            make_client()[0].get_task_stage_gate("t1", "split")

    def test_generic_workflow_stage_review_serializes_acceptance_remediation(self):
        evidence_refs = [{
            "type": "review",
            "id": "review-rejection-1",
            "note": "已响应打回意见",
        }]
        opener = self.check(
            lambda c: c.submit_workflow_stage_review(
                "task",
                "t1",
                "acceptance",
                completion_summary="第二轮已补充人工验收记录",
                checklist=["业务标准逐项通过", "失败路径已复核"],
                evidence_refs=evidence_refs,
                structured_evidence={"acceptanceOwnerConfirmed": True},
            ),
            "POST", "/tasks/t1/stages/acceptance/submit-review",
            {
                "completionSummary": "第二轮已补充人工验收记录",
                "checklist": ["业务标准逐项通过", "失败路径已复核"],
                "evidenceRefs": evidence_refs,
                "structuredEvidence": {"acceptanceOwnerConfirmed": True},
            },
        )
        self.assertIn("idempotency-key", opener.last_headers())

    def test_workflow_stage_review_rejects_scope_stage_mismatch_locally(self):
        with self.assertRaisesRegex(ValueError, "workflow scope type"):
            make_client()[0].submit_workflow_stage_review("feature", "f1", "design")
        with self.assertRaisesRegex(ValueError, "task workflow stage"):
            make_client()[0].submit_workflow_stage_review("task", "t1", "split")

    def test_update_task_replaces_all_supported_relation_sets(self):
        contract_links = [{"contractBaselineId": "baseline1", "relationType": "implements"}]
        opener = self.check(
            lambda c: c.update_task(
                "t1",
                7,
                goal="repaired contract",
                impact_areas=[{
                    "areaType": "path",
                    "areaKey": "src/task.py",
                    "changeType": "modify",
                }],
                feature_ids=["f1", "f2"],
                requirement_ids=["r1"],
                design_doc_ids=[],
                contract_links=contract_links,
            ),
            "PATCH", "/tasks/t1",
            {
                "expectedVersion": 7,
                "featureIds": ["f1", "f2"],
                "requirementIds": ["r1"],
                "designDocIds": [],
                "contractLinks": contract_links,
            },
        )
        body = opener.last_body()
        self.assertEqual(body["goal"], "repaired contract")
        self.assertEqual(body["impactAreas"][0]["areaKey"], "src/task.py")
        self.assertNotIn("version", body)

    def test_update_task_omits_unset_relation_sets(self):
        opener = self.check(
            lambda c: c.update_task("t1", 3, title="new title"),
            "PATCH", "/tasks/t1", {"expectedVersion": 3, "title": "new title"},
        )
        body = opener.last_body()
        for field in ("featureIds", "requirementIds", "designDocIds", "contractLinks"):
            self.assertNotIn(field, body)

    def test_delete_task_sends_lock_body_and_idempotency_key(self):
        opener = self.check(
            lambda c: c.delete_task("t1", 4),
            "DELETE", "/tasks/t1", {"expectedVersion": 4},
        )
        self.assertIn("idempotency-key", opener.last_headers())

        opener = self.check(
            lambda c: c.delete_task("t1", 4, idempotency_key="delete-task-t1-v4"),
            "DELETE", "/tasks/t1", {"expectedVersion": 4},
        )
        self.assertEqual(opener.last_headers()["idempotency-key"], "delete-task-t1-v4")

    def test_claim_review_assignment_targets_and_verifies_exact_round(self):
        client, opener = make_client()
        opener.responses = [{
            "status": 200,
            "body": {
                "workType": "review",
                "item": {"extra": {"reviewRoundId": "round1"}},
                "claim": {"kind": "assignment", "assignmentId": "assignment1"},
            },
        }]
        claimed = client.claim_review_assignment(
            "p1", "t1", "round1", lease_minutes=45, note="adversarial review",
        )
        self.assertEqual(claimed["claim"]["assignmentId"], "assignment1")
        self.assertEqual(opener.last.get_method(), "POST")
        self.assertEqual(opener.last.full_url, BASE + "/agent/work-queue/claim-next")
        self.assertEqual(opener.last_body(), {
            "projectId": "p1",
            "workTypes": ["review"],
            "targetId": "t1",
            "leaseMinutes": 45,
            "note": "adversarial review",
        })

    def test_review_assignment_rejects_wrong_round_or_missing_receipt(self):
        with self.assertRaisesRegex(ValueError, "round mismatch"):
            CollabClient.require_review_assignment({
                "workType": "review",
                "item": {"extra": {"reviewRoundId": "round2"}},
                "claim": {"kind": "assignment", "assignmentId": "assignment1"},
            }, "round1")
        with self.assertRaisesRegex(ValueError, "missing assignment receipt"):
            CollabClient.require_review_assignment({
                "workType": "review",
                "item": {"extra": {"reviewRoundId": "round1"}},
                "claim": {"kind": "assignment"},
            }, "round1")

    def test_claim_review_assignment_releases_mismatched_round_receipt(self):
        client, opener = make_client()
        opener.responses = [
            {
                "status": 200,
                "body": {
                    "workType": "review",
                    "item": {"extra": {"reviewRoundId": "round2"}},
                    "claim": {"kind": "assignment", "assignmentId": "assignment2"},
                },
            },
            {"status": 200, "body": {"id": "assignment2", "status": "released"}},
        ]
        with self.assertRaisesRegex(ValueError, "round mismatch"):
            client.claim_review_assignment("p1", "t1", "round1")
        self.assertEqual(len(opener.requests), 2)
        self.assertEqual(
            opener.requests[1].full_url,
            BASE + "/agent/work-queue/assignments/assignment2/release",
        )

    def test_get_feature_stage_review_summary(self):
        self.check(
            lambda c: c.get_feature_stage_review_summary("f1", "verification"),
            "GET", "/features/f1/stages/verification/review-summary",
        )

    def test_get_feature_stage_gate(self):
        self.check(
            lambda c: c.get_feature_stage_gate("f1", "acceptance"),
            "GET", "/features/f1/stages/acceptance/gate",
        )

    def test_get_feature_stage_review_context(self):
        self.check(
            lambda c: c.get_feature_stage_review_context("round1"),
            "GET", "/review-rounds/round1/feature-stage-context",
        )

    def test_freeze_design(self):
        self.check(lambda c: c.freeze_design("d1"), "POST", "/design-docs/d1/freeze")

    def test_create_task_uses_contract_baseline_ids(self):
        self.check(
            lambda c: c.create_task(
                "p1", ["r1"], ["f1"], ["d1"], "task", "goal",
                {"inScope": ["src"], "outOfScope": []},
                [{"areaType": "api", "areaKey": "GET:/x", "changeType": "create"}],
                ["done"], contract_baseline_ids=["baseline-1"],
            ),
            "POST", "/tasks",
            {"contractLinks": [{"contractBaselineId": "baseline-1"}]},
        )

    def test_direct_approve_methods_removed(self):
        for name in ("approve_requirement", "approve_design", "approve_task"):
            self.assertFalse(hasattr(CollabClient, name), name)

    def test_freeze_contract(self):
        self.check(lambda c: c.freeze_contract("c1"), "POST", "/contracts/c1/freeze")

    def test_get_contract_baseline(self):
        self.check(
            lambda c: c.get_contract_baseline("baseline1"),
            "GET", "/contract-baselines/baseline1",
        )

    def test_list_claimable_tasks_uses_claim_gate_endpoint(self):
        client, opener = make_client()
        client.list_claimable_tasks("p1", page=2, page_size=50)
        self.assertEqual(
            opener.last.full_url,
            BASE + "/agent/tasks/claimable?projectId=p1&page=2&pageSize=50",
        )

    def test_work_queue_claim_complete_and_release(self):
        client, opener = make_client()
        client.get_work_queue("p1", work_types=["analysis", "design"], readiness=["ready"])
        self.assertEqual(
            opener.last.full_url,
            BASE + "/agent/work-queue?projectId=p1&types=analysis%2Cdesign&readiness=ready",
        )
        claim_opener = self.check(
            lambda c: c.claim_next_work("p1", target_id="target1"),
            "POST", "/agent/work-queue/claim-next",
            {"projectId": "p1", "targetId": "target1"},
        )
        self.assertNotIn("assignmentKind", claim_opener.last_body())
        self.check(
            lambda c: c.complete_work_assignment("assignment1"),
            "POST", "/agent/work-queue/assignments/assignment1/complete",
        )
        self.check(
            lambda c: c.heartbeat_work_assignment("assignment1", lease_minutes=45),
            "POST", "/agent/work-queue/assignments/assignment1/heartbeat",
            {"leaseMinutes": 45},
        )
        self.check(
            lambda c: c.release_work_assignment("assignment1"),
            "POST", "/agent/work-queue/assignments/assignment1/release",
        )

    def test_work_assignment_kinds_are_exact_and_locally_validated(self):
        self.assertEqual(
            WORK_ASSIGNMENT_KINDS,
            (
                "requirement_analysis",
                "requirement_design",
                "requirement_split",
                "task_development",
                "task_verification",
                "task_acceptance",
            ),
        )
        claim = {
            "item": {"extra": {"assignmentKind": "task_verification"}},
            "claim": {"kind": "assignment", "assignmentId": "assignment1"},
        }
        self.assertIs(
            CollabClient.require_work_assignment_kind(claim, "task_verification"),
            claim,
        )
        item = {"extra": {"assignmentKind": "requirement_design"}}
        self.assertIs(CollabClient.require_work_assignment_kind(item, "requirement_design"), item)
        with self.assertRaisesRegex(ValueError, "kind mismatch"):
            CollabClient.require_work_assignment_kind(claim, "task_acceptance")
        with self.assertRaisesRegex(ValueError, "unsupported"):
            CollabClient.require_work_assignment_kind(claim, "other")

    def test_get_context_package(self):
        self.check(lambda c: c.get_context_package("t1"), "GET", "/agent/tasks/t1/context-package")

    def test_get_next_actions_accepts_positional_task_id(self):
        client, opener = make_client()
        client.get_next_actions("t1")
        self.assertEqual(opener.last.full_url, BASE + "/agent/tasks/t1/next-actions")

    def test_get_current_review_round(self):
        client, opener = make_client()
        client.get_current_review_round("contract", "c1")
        self.assertEqual(
            opener.last.full_url,
            BASE + "/review-rounds/current?targetType=contract&targetId=c1",
        )

    def test_get_current_review_round_rejects_retired_feature_and_changeset_targets(self):
        client, opener = make_client()
        with self.assertRaisesRegex(ValueError, "current review target/stage"):
            client.get_current_review_round("feature", "f1", target_stage="design")
        with self.assertRaisesRegex(ValueError, "current review target/stage"):
            client.get_current_review_round("changeset", "cs1")
        self.assertEqual(opener.requests, [])

    def test_get_current_review_round_requires_canonical_stage_disambiguation(self):
        client, opener = make_client()
        with self.assertRaisesRegex(ValueError, "current review target/stage"):
            client.get_current_review_round("requirement", "r1", target_stage="analysis")
        with self.assertRaisesRegex(ValueError, "current review target/stage"):
            client.get_current_review_round("task", "t1")
        with self.assertRaisesRegex(ValueError, "current review target/stage"):
            client.get_current_review_round("contract", "c1", target_stage="design")
        self.assertEqual(opener.requests, [])

    def test_get_current_requirement_stage_review_round(self):
        client, opener = make_client()
        client.get_current_review_round("requirement", "r1", target_stage="split")
        self.assertEqual(
            opener.last.full_url,
            BASE + "/review-rounds/current?targetType=requirement&targetId=r1&targetStage=split",
        )

    def test_list_reviews_omits_unset_target_stage(self):
        client, opener = make_client()
        client.list_reviews("changeset", "cs1", 2, 10)
        self.assertEqual(
            opener.last.full_url,
            BASE + "/reviews?targetType=changeset&targetId=cs1&page=2&pageSize=10",
        )

    def test_list_feature_reviews_includes_target_stage(self):
        client, opener = make_client()
        client.list_reviews(
            "feature", "f1", target_stage="verification", page=3, page_size=50,
        )
        self.assertEqual(
            opener.last.full_url,
            BASE
            + "/reviews?targetType=feature&targetId=f1&targetStage=verification&page=3&pageSize=50",
        )

    def test_list_task_stage_reviews_includes_target_stage(self):
        client, opener = make_client()
        client.list_reviews(
            "task", "t1", target_stage="acceptance", page=1, page_size=20,
        )
        self.assertEqual(
            opener.last.full_url,
            BASE + "/reviews?targetType=task&targetId=t1&targetStage=acceptance&page=1&pageSize=20",
        )

    def test_submit_review(self):
        self.check(
            lambda c: c.submit_review("round1", "approved", comments="LGTM"),
            "POST", "/reviews",
            {"reviewRoundId": "round1", "status": "approved", "comments": "LGTM"},
        )

    def test_submit_review_result_alias(self):
        self.assertIs(CollabClient.submit_review_result, CollabClient.submit_review)

    def test_claim_test_environment(self):
        self.check(
            lambda c: c.claim_test_environment("t1", lease_duration=600, tags=["pg"]),
            "POST", "/test-environments/claim",
            {"taskId": "t1", "leaseDuration": 600, "tags": ["pg"]},
        )

    def test_get_environment_credentials(self):
        self.check(lambda c: c.get_environment_credentials("env1"),
                   "GET", "/test-environments/env1/credentials")

    def test_apply_snapshot(self):
        self.check(
            lambda c: c.apply_snapshot("env1", "snap1", clean_before_apply=False),
            "POST", "/test-environments/env1/apply-snapshot",
            {"snapshotId": "snap1", "cleanBeforeApply": False, "validateAfterApply": True},
        )

    def test_get_conflicts(self):
        self.check(lambda c: c.get_conflicts("p1"), "GET", "/graph/projects/p1/conflicts")

    def test_create_task_from_template(self):
        self.check(
            lambda c: c.create_task_from_template("tpl1", "f1", {"endpoint": "/users"}),
            "POST", "/tasks/from-template",
            {"templateId": "tpl1", "featureId": "f1", "variables": {"endpoint": "/users"}},
        )

    def test_create_issue_links_task(self):
        self.check(
            lambda c: c.create_issue("p1", "bug", task_id="t1", severity="high", source="test_run"),
            "POST", "/issues",
            {"projectId": "p1", "title": "bug", "severity": "high", "sourceType": "test_run",
             "links": [{"targetType": "task", "targetId": "t1"}]},
        )

    def test_resolve_issue_binds_verified_changeset(self):
        self.check(
            lambda c: c.resolve_issue("i1", "修复竞态", fixed_changeset_id="cs1"),
            "POST", "/issues/i1/resolve",
            {"resolution": "修复竞态", "fixedChangesetId": "cs1"},
        )

    def test_resolve_issue_accepts_evidence_refs(self):
        opener = self.check(
            lambda c: c.resolve_issue(
                "i1", "配置已校正",
                evidence_refs=[{"type": "git_verification", "id": "gv1"}],
            ),
            "POST", "/issues/i1/resolve",
            {"evidenceRefs": [{"type": "git_verification", "id": "gv1"}]},
        )
        self.assertNotIn("fixedChangesetId", opener.last_body())

    def test_verify_issue_body_includes_evidence(self):
        self.check(
            lambda c: c.verify_issue(
                "i1", False, [{"type": "test_run", "id": "tr1"}], note="还是坏的",
            ),
            "POST", "/issues/i1/verify",
            {"passed": False, "note": "还是坏的",
             "evidenceRefs": [{"type": "test_run", "id": "tr1"}]},
        )

    def test_trusted_runner_workflow_methods(self):
        self.check(
            lambda c: c.create_trusted_runner(
                "p1", "runner-1", ["ci"], "key-1", "PUBLIC PEM",
                "2027-01-01T00:00:00Z", "runner-key", "2027-01-01T00:00:00Z",
            ),
            "POST", "/projects/p1/trusted-runners",
            {"name": "runner-1", "capabilities": ["ci"]},
        )
        self.check(lambda c: c.list_trusted_runners("p1"), "GET", "/projects/p1/trusted-runners")
        self.check(lambda c: c.revoke_trusted_runner("runner1"), "DELETE", "/trusted-runners/runner1")
        self.check(
            lambda c: c.claim_runner_job(lease_seconds=600),
            "POST", "/runner-jobs/claim", {"leaseSeconds": 600},
        )
        self.check(
            lambda c: c.heartbeat_runner_job("job1", lease_seconds=600),
            "POST", "/runner-jobs/job1/heartbeat", {"leaseSeconds": 600},
        )
        self.check(
            lambda c: c.complete_runner_job("job1", "key-1", {"version": 1}, "signature"),
            "POST", "/runner-jobs/job1/complete",
            {"keyId": "key-1", "payload": {"version": 1}, "signature": "signature"},
        )

    def test_issue_workflow_rejects_missing_or_invalid_evidence(self):
        client, opener = make_client()
        with self.assertRaises(ValueError):
            client.resolve_issue("i1", "修好了")
        with self.assertRaises(ValueError):
            client.verify_issue("i1", True, [])
        with self.assertRaises(ValueError):
            client.verify_issue("i1", True, [{"type": "log", "id": "e1"}])
        self.assertEqual(opener.requests, [])

    def test_close_issue_risk_adjudication_requires_note(self):
        client, opener = make_client()
        with self.assertRaises(ValueError):
            client.close_issue("i1", reason="wont_fix")
        self.assertEqual(opener.requests, [])
        self.check(
            lambda c: c.close_issue("i1", reason="duplicate", note="与 ISS-2 根因相同"),
            "POST", "/issues/i1/close",
            {"reason": "duplicate", "note": "与 ISS-2 根因相同"},
        )

    def test_close_verified_issue_needs_no_risk_reason(self):
        self.check(lambda c: c.close_issue("i1"), "POST", "/issues/i1/close")

    def test_none_fields_removed_from_body(self):
        client, opener = make_client()
        client.create_project("p", description=None)
        self.assertEqual(opener.last_body(), {"name": "p"})


# ----------------------------------------------------------------------
# 4. 分页参数
# ----------------------------------------------------------------------
class TestPagination(unittest.TestCase):
    def query_of(self, opener):
        full = opener.last.full_url
        query = full.split("?", 1)[1] if "?" in full else ""
        return dict(pair.split("=", 1) for pair in query.split("&") if pair)

    def test_default_pagination(self):
        client, opener = make_client()
        client.list_projects()
        q = self.query_of(opener)
        self.assertEqual(q["page"], "1")
        self.assertEqual(q["pageSize"], "20")

    def test_custom_pagination_and_filters(self):
        client, opener = make_client()
        client.list_requirements("p1", status="draft", page=3, page_size=50)
        q = self.query_of(opener)
        self.assertEqual(q, {"projectId": "p1", "status": "draft", "page": "3", "pageSize": "50"})

    def test_none_filter_omitted(self):
        client, opener = make_client()
        client.list_issues("p1", status=None, severity=None)
        q = self.query_of(opener)
        self.assertNotIn("status", q)
        self.assertNotIn("severity", q)

    def test_timeline_filters(self):
        client, opener = make_client()
        client.get_timeline(project_id="p1", from_time="2026-01-01T00:00:00Z",
                            to_time="2026-02-01T00:00:00Z", page=2, page_size=100)
        q = self.query_of(opener)
        self.assertEqual(q["projectId"], "p1")
        self.assertEqual(q["from"], "2026-01-01T00%3A00%3A00Z")
        self.assertEqual(q["to"], "2026-02-01T00%3A00%3A00Z")
        self.assertEqual(q["page"], "2")
        self.assertEqual(q["pageSize"], "100")

    def test_bool_query_serialized_lowercase(self):
        client, opener = make_client()
        client.get("/x", {"flag": True, "off": False})
        q = self.query_of(opener)
        self.assertEqual(q["flag"], "true")
        self.assertEqual(q["off"], "false")


# ----------------------------------------------------------------------
# 5. 配置加载优先级
# ----------------------------------------------------------------------
class TestConfig(unittest.TestCase):
    def _write_config(self, data):
        fd, path = tempfile.mkstemp(suffix=".json")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh)
        self.addCleanup(os.unlink, path)
        return path

    def test_defaults(self):
        cfg = load_config(env={})
        self.assertEqual(cfg["baseUrl"], "http://localhost:3000/api/v1")
        self.assertEqual(cfg["retry"]["maxAttempts"], 3)

    def test_file_loading_explicit_path(self):
        path = self._write_config({"baseUrl": "http://file/api", "apiKey": "mac_filekey"})
        cfg = load_config(path=path, env={})
        self.assertEqual(cfg["baseUrl"], "http://file/api")
        self.assertEqual(cfg["apiKey"], "mac_filekey")

    def test_file_via_env_pointer(self):
        path = self._write_config({"agentName": "from-file"})
        cfg = load_config(env={"COLLAB_SKILL_CONFIG": path})
        self.assertEqual(cfg["agentName"], "from-file")

    def test_env_overrides_file(self):
        path = self._write_config({"apiKey": "mac_filekey", "baseUrl": "http://file/api"})
        cfg = load_config(path=path, env={"COLLAB_API_KEY": "mac_envkey",
                                          "COLLAB_AGENT_ROLE": "tester"})
        self.assertEqual(cfg["apiKey"], "mac_envkey")           # 环境变量 > 文件
        self.assertEqual(cfg["baseUrl"], "http://file/api")     # 文件保留
        self.assertEqual(cfg["agentRole"], "tester")

    def test_constructor_args_override_env_and_file(self):
        path = self._write_config({"apiKey": "mac_filekey"})
        with mock.patch.dict(os.environ, {"COLLAB_SKILL_CONFIG": path,
                                          "COLLAB_API_KEY": "mac_envkey"}):
            client = CollabClient(api_key="mac_argkey", agent_name="arg-agent")
        self.assertEqual(client.api_key, "mac_argkey")
        self.assertEqual(client.agent_name, "arg-agent")

    def test_client_reads_env_when_arg_missing(self):
        with mock.patch.dict(os.environ, {"COLLAB_API_KEY": "mac_envkey",
                                          "COLLAB_BASE_URL": "http://env/api/v1"}, clear=False):
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("COLLAB_SKILL_CONFIG", None)
                client = CollabClient()
        self.assertEqual(client.api_key, "mac_envkey")
        self.assertEqual(client.base_url, "http://env/api/v1")

    def test_missing_explicit_file_raises(self):
        with self.assertRaises(FileNotFoundError):
            load_config(path=os.path.join(tempfile.gettempdir(), "definitely-missing-9x.json"), env={})

    def test_deep_merge_keeps_nested_defaults(self):
        path = self._write_config({"retry": {"maxAttempts": 5}})
        cfg = load_config(path=path, env={})
        self.assertEqual(cfg["retry"]["maxAttempts"], 5)
        self.assertEqual(cfg["retry"]["backoffMs"], 500)


# ----------------------------------------------------------------------
# 6. 脱敏
# ----------------------------------------------------------------------
class TestRedaction(unittest.TestCase):
    def test_error_message_masks_api_key(self):
        client, opener = make_client()
        opener.responses = [http_error(400, {"code": "VALIDATION_ERROR",
                                             "message": "bad key %s used" % KEY,
                                             "details": {"echo": KEY}})]
        with self.assertRaises(ValidationError) as ctx:
            client.get_me()
        text = str(ctx.exception)
        self.assertEqual(ctx.exception.http_status, 400)
        self.assertNotIn(KEY, text)
        self.assertIn("mac_***", text)
        self.assertNotIn(KEY, json.dumps(ctx.exception.details))

    def test_repr_masks_api_key(self):
        client, _ = make_client()
        self.assertNotIn(KEY, repr(client))
        self.assertIn("mac_***", repr(client))

    def test_log_output_has_no_api_key(self):
        client, opener = make_client()
        with self.assertLogs("collab_skill", level="DEBUG") as captured:
            client.get_me()
        for line in captured.output:
            self.assertNotIn(KEY, line)


# ----------------------------------------------------------------------
# 7. 响应信封与重试
# ----------------------------------------------------------------------
class TestResponseAndRetry(unittest.TestCase):
    def test_envelope_unwrapped(self):
        client, opener = make_client()
        opener.responses = [{"status": 200, "body": {"success": True, "data": {"id": "t1"}, "requestId": "r"}}]
        self.assertEqual(client.get_task("t1"), {"id": "t1"})

    def test_raw_shape_passthrough(self):
        client, opener = make_client()
        opener.responses = [{"status": 200, "body": {"id": "t1", "status": "ready"}}]
        self.assertEqual(client.get_task("t1"), {"id": "t1", "status": "ready"})

    def test_retry_on_503_reuses_idempotency_key(self):
        client, opener = make_client()
        opener.responses = [
            http_error(503, {"code": "UNAVAILABLE", "message": "down"}),
            {"status": 200, "body": {"id": "p1"}},
        ]
        result = client.create_project("proj")
        self.assertEqual(result, {"id": "p1"})
        self.assertEqual(len(opener.requests), 2)
        keys = [dict((k.lower(), v) for k, v in r.header_items())["idempotency-key"]
                for r in opener.requests]
        self.assertEqual(keys[0], keys[1])

    def test_no_retry_on_409(self):
        client, opener = make_client()
        opener.responses = [http_error(409, {"code": "VERSION_CONFLICT", "message": "v"})]
        with self.assertRaises(VersionConflictError):
            client.update_requirement("r1", 1, markdown="x")
        self.assertEqual(len(opener.requests), 1)


# ----------------------------------------------------------------------
# 8. 轮询辅助
# ----------------------------------------------------------------------
class TestPolling(unittest.TestCase):
    def _client_with_statuses(self, statuses, next_actions_404=True):
        client, opener = make_client()
        responses = []
        if next_actions_404:
            responses.append(http_error(404, {"code": "NOT_FOUND", "message": "接口不存在"}))
        for s in statuses:
            responses.append({"status": 200, "body": {"id": "t1", "status": s}})
        opener.responses = responses
        return client, opener

    def test_wait_until_status_with_fallback(self):
        client, _ = self._client_with_statuses(["testing", "testing", "passed"])
        sleeps = []
        result = wait_for_action(client, "t1", until_status="passed",
                                 initial=30, max_interval=300, timeout=3600,
                                 sleep=sleeps.append)
        self.assertTrue(result["matched"])
        self.assertEqual(result["status"], "passed")
        self.assertEqual(sleeps, [30.0, 60.0])  # 指数退避

    def test_wait_returns_on_rejection(self):
        client, _ = self._client_with_statuses(["testing", "test_failed"])
        result = wait_for_action(client, "t1", until_status="passed", sleep=lambda *_: None)
        self.assertFalse(result["matched"])
        self.assertTrue(result["rejected"])
        self.assertEqual(result["status"], "test_failed")

    def test_wait_timeout(self):
        client, opener = make_client()
        opener.responses = [http_error(404, {"code": "NOT_FOUND", "message": "x"})] + [
            {"status": 200, "body": {"id": "t1", "status": "testing"}} for _ in range(50)
        ]
        with self.assertRaises(PollingTimeout):
            wait_for_action(client, "t1", until_status="passed",
                            initial=30, max_interval=300, timeout=100, sleep=lambda *_: None)

    def test_backoff_capped_at_max_interval(self):
        client, opener = make_client()
        opener.responses = [http_error(404, {"code": "NOT_FOUND", "message": "x"})] + [
            {"status": 200, "body": {"id": "t1", "status": "testing"}} for _ in range(7)
        ] + [{"status": 200, "body": {"id": "t1", "status": "passed"}}]
        sleeps = []
        wait_for_action(client, "t1", until_status="passed", initial=30,
                        max_interval=300, timeout=100000, sleep=sleeps.append)
        self.assertEqual(sleeps, [30.0, 60.0, 120.0, 240.0, 300.0, 300.0, 300.0])

    def test_watch_development_review_uses_current_task_stage_approval(self):
        client, opener = make_client()
        opener.responses = [
            # 第一轮：development 阶段仍在审核 + task
            {"status": 200, "body": {
                "scopeType": "task", "scopeId": "t1", "stage": "development",
                "review": {"latestStatus": "open", "effectiveStatus": "open", "isCurrent": False},
            }},
            {"status": 200, "body": {"id": "t1", "status": "code_reviewing"}},
            # 第二轮：当前有效的 development 批准
            {"status": 200, "body": {
                "scopeType": "task", "scopeId": "t1", "stage": "development",
                "review": {"latestStatus": "approved", "effectiveStatus": "approved", "isCurrent": True},
            }},
            {"status": 200, "body": {"id": "t1", "status": "passed"}},
        ]
        result = watch_development_review(client, "t1", sleep=lambda *_: None)
        self.assertTrue(result["approved"])
        self.assertEqual(result["reviewStatus"], "approved")
        self.assertEqual(result["stageReview"]["stage"], "development")
        self.assertEqual(
            [request.full_url for request in opener.requests],
            [
                BASE + "/tasks/t1/stages/development/review-summary",
                BASE + "/tasks/t1",
                BASE + "/tasks/t1/stages/development/review-summary",
                BASE + "/tasks/t1",
            ],
        )

    def test_watch_reviews_alias_rejects_stale_historical_approval(self):
        client, opener = make_client()
        opener.responses = [
            {"status": 200, "body": {
                "scopeType": "task", "scopeId": "t1", "stage": "development",
                "review": {"latestStatus": "approved", "effectiveStatus": "stale", "isCurrent": False},
            }},
            {"status": 200, "body": {"id": "t1", "status": "code_reviewing"}},
        ]

        result = watch_reviews(client, "t1", sleep=lambda *_: None)

        self.assertFalse(result["approved"])
        self.assertEqual(result["reviewStatus"], "stale")
        self.assertNotIn("changeset", result)


if __name__ == "__main__":
    unittest.main()
