# -*- coding: utf-8 -*-
"""smoke_online CLI 的离线 fail-closed 参数门禁。"""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from collab_skill import CollabError  # noqa: E402
from smoke_online import (  # noqa: E402
    AGENT_KEY_SCOPES,
    assert_bound_principal,
    assert_workflow_stage_approved,
    assert_unbound_account_principal,
    claim_work_assignment,
    parse_args,
    submit_assigned_review,
)


VALID_SHA = "0123456789ABCDEF0123456789ABCDEF01234567"


class TestSmokeOnlineArguments(unittest.TestCase):
    def _evidence_file(self, content="real test output\n"):
        fd, path = tempfile.mkstemp(suffix=".log")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        self.addCleanup(os.unlink, path)
        return path

    def _assert_parse_error(self, argv):
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as ctx:
                parse_args(argv, env={})
        self.assertEqual(ctx.exception.code, 2)

    def test_default_scope_does_not_enable_delivery(self):
        args = parse_args([], env={})
        self.assertFalse(args.delivery)
        self.assertIsNone(args.git_url)

    def test_delivery_rejects_missing_required_inputs(self):
        self._assert_parse_error(["--delivery"])

    def test_delivery_rejects_short_sha(self):
        self._assert_parse_error([
            "--delivery",
            "--git-url", "file:///tmp/repo.git",
            "--git-branch", "feat/smoke",
            "--git-head-sha", "deadbeef",
            "--test-evidence-file", self._evidence_file(),
            "--test-actual-result", "passed",
        ])

    def test_delivery_rejects_missing_evidence_file(self):
        self._assert_parse_error([
            "--delivery",
            "--git-url", "file:///tmp/repo.git",
            "--git-branch", "feat/smoke",
            "--git-head-sha", VALID_SHA,
            "--test-evidence-file", "/path/that/does/not/exist",
            "--test-actual-result", "passed",
        ])

    def test_valid_delivery_normalizes_and_loads_explicit_inputs(self):
        evidence_path = self._evidence_file("pytest: 12 passed\n")
        args = parse_args([
            "--delivery",
            "--git-url", " file:///tmp/repo.git ",
            "--git-default-branch", " main ",
            "--git-branch", " feat/smoke ",
            "--git-head-sha", VALID_SHA,
            "--test-evidence-file", evidence_path,
            "--test-actual-result", " pytest passed ",
        ], env={})
        self.assertTrue(args.delivery)
        self.assertEqual(args.git_url, "file:///tmp/repo.git")
        self.assertEqual(args.git_default_branch, "main")
        self.assertEqual(args.git_branch, "feat/smoke")
        self.assertEqual(args.git_head_sha, VALID_SHA.lower())
        self.assertEqual(args.test_actual_result, "pytest passed")
        self.assertEqual(args.test_evidence, "pytest: 12 passed\n")

    def test_git_inputs_require_explicit_delivery(self):
        self._assert_parse_error(["--git-url", "file:///tmp/repo.git"])

    def test_bound_principal_assertion_checks_database_identity(self):
        class Client:
            @staticmethod
            def get_me():
                return {"currentAgentId": "agent-1", "currentAgentRole": "developer"}

        result = assert_bound_principal(Client(), {"id": "agent-1"}, "developer")
        self.assertEqual(result, {"id": "agent-1", "role": "developer", "status": "bound"})

    def test_bound_principal_assertion_rejects_header_only_identity(self):
        class Client:
            @staticmethod
            def get_me():
                return {"currentAgentId": None, "currentAgentRole": None}

        with self.assertRaises(CollabError) as ctx:
            assert_bound_principal(Client(), {"id": "agent-1"}, "developer")
        self.assertEqual(ctx.exception.code, "AGENT_BINDING_MISMATCH")

    def test_unbound_account_principal_rejects_agent_bound_key(self):
        class Client:
            @staticmethod
            def get_me():
                return {"id": "account-1", "currentAgentId": "agent-1"}

        with self.assertRaises(CollabError) as ctx:
            assert_unbound_account_principal(Client(), "account-1")
        self.assertEqual(ctx.exception.code, "ACCOUNT_PRINCIPAL_MISMATCH")


class TestSmokeOnlineWorkflowGuards(unittest.TestCase):
    def test_stage_workers_have_scopes_for_task_queue_and_commands(self):
        self.assertIn("feature:*", AGENT_KEY_SCOPES["reviewer"])
        self.assertIn("feature:*", AGENT_KEY_SCOPES["tester"])
        self.assertIn("test_run:*", AGENT_KEY_SCOPES["tester"])
        self.assertIn("task:*", AGENT_KEY_SCOPES["reviewer"])
        self.assertIn("test_case:read", AGENT_KEY_SCOPES["reviewer"])
        self.assertIn("test_run:read", AGENT_KEY_SCOPES["reviewer"])

    def test_current_stage_approval_accepts_nested_server_summary(self):
        class Client:
            @staticmethod
            def get_task_stage_review_summary(task_id, stage):
                self.assertEqual((task_id, stage), ("task-1", "verification"))
                return {
                    "review": {
                        "effectiveStatus": "approved",
                        "isCurrent": True,
                        "revisionId": "revision-1",
                    },
                }

        result = assert_workflow_stage_approved(
            Client(), "task", "task-1", "verification",
        )
        self.assertEqual(result["status"], "approved")
        self.assertEqual(result["revisionId"], "revision-1")

    def test_stale_stage_approval_is_rejected(self):
        class Client:
            @staticmethod
            def get_requirement_stage_review_summary(_requirement_id, _stage):
                return {
                    "review": {
                        "effectiveStatus": "stale",
                        "isCurrent": False,
                        "invalidReason": {"code": "STAGE_REVIEW_STALE"},
                    },
                }

        with self.assertRaises(CollabError) as ctx:
            assert_workflow_stage_approved(Client(), "requirement", "req-1", "design")
        self.assertEqual(ctx.exception.code, "WORKFLOW_STAGE_APPROVAL_NOT_CURRENT")
        self.assertEqual(ctx.exception.details["effectiveStatus"], "stale")

    def test_claim_work_assignment_targets_exact_item_and_extracts_receipt(self):
        calls = []

        class Client:
            @staticmethod
            def claim_next_work(project_id, **kwargs):
                calls.append((project_id, kwargs))
                return {
                    "item": {"extra": {"assignmentKind": "task_verification"}},
                    "claim": {"kind": "assignment", "assignmentId": "assignment-1"},
                }

            @staticmethod
            def require_work_assignment_kind(work, expected_kind):
                self.assertEqual(work["item"]["extra"]["assignmentKind"], expected_kind)

        result = claim_work_assignment(
            Client(), "project-1", "test", "task-1", "task_verification",
        )
        self.assertEqual(result["id"], "assignment-1")
        self.assertEqual(result["kind"], "task_verification")
        self.assertEqual(calls, [
            ("project-1", {
                "work_types": ["test"],
                "target_id": "task-1",
                "lease_minutes": 30,
                "note": "online smoke",
            }),
        ])

    def test_claim_work_assignment_rejects_missing_receipt_id(self):
        class Client:
            @staticmethod
            def claim_next_work(*_args, **_kwargs):
                return {
                    "item": {"extra": {"assignmentKind": "task_acceptance"}},
                    "claim": {"kind": "assignment"},
                }

            @staticmethod
            def require_work_assignment_kind(_work, _expected_kind):
                return None

        with self.assertRaises(CollabError) as ctx:
            claim_work_assignment(
                Client(), "project-1", "acceptance", "task-1", "task_acceptance",
            )
        self.assertEqual(ctx.exception.code, "WORK_ASSIGNMENT_RESPONSE_INVALID")

    def test_assigned_review_claims_exact_round_then_completes_receipt(self):
        calls = []

        class Client:
            @staticmethod
            def claim_review_assignment(project_id, target_id, review_round_id, **kwargs):
                calls.append(("claim", project_id, target_id, review_round_id, kwargs))
                return {
                    "workType": "review",
                    "item": {"extra": {"reviewRoundId": review_round_id}},
                    "claim": {"kind": "assignment", "assignmentId": "assignment-1"},
                }

            @staticmethod
            def submit_review(review_round_id, status, comments=None, comments_json=None):
                calls.append(("decision", review_round_id, status, comments, comments_json))
                return {"id": "review-1", "status": status}

            @staticmethod
            def complete_work_assignment(assignment_id):
                calls.append(("complete", assignment_id))
                return {"id": assignment_id, "status": "completed"}

        result = submit_assigned_review(
            Client(), "project-1", "task-1", "round-1", "approved", comments="LGTM",
        )
        self.assertEqual(result["id"], "review-1")
        self.assertEqual(result["assignmentId"], "assignment-1")
        self.assertEqual([call[0] for call in calls], ["claim", "decision", "complete"])
        self.assertEqual(calls[0][1:4], ("project-1", "task-1", "round-1"))

    def test_assigned_review_rejects_non_terminal_status_before_claim(self):
        class Client:
            @staticmethod
            def claim_review_assignment(*_args, **_kwargs):  # pragma: no cover
                raise AssertionError("must not claim")

        with self.assertRaisesRegex(ValueError, "terminal status"):
            submit_assigned_review(
                Client(), "project-1", "task-1", "round-1", "commented",
            )


if __name__ == "__main__":
    unittest.main()
