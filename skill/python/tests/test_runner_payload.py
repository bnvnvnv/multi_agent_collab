# -*- coding: utf-8 -*-
"""Offline tests for Trusted Runner payload construction and signing."""

import base64
import copy
import math
import os
import sys
import unittest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from collab_skill import (  # noqa: E402
    RunnerPayloadError,
    RunnerSigningError,
    build_runner_attestation_payload,
    build_runner_completion_request,
    canonicalize_runner_payload,
    sign_runner_payload,
)


SHA256_A = "sha256:" + ("a" * 64)
SHA256_B = "sha256:" + ("b" * 64)
SHA512_C = "sha512:" + ("c" * 128)


def claimed_job(environment=None, expected_checks=None):
    job = {
        "id": "11111111-1111-4111-8111-111111111111",
        "nonce": "n" * 43,
        "specDigest": SHA256_A,
        "commitSha": "0123456789abcdef",
        "environment": environment,
        "status": "claimed",
    }
    if expected_checks is not None:
        job["expectedChecks"] = expected_checks
    return job


def built_payload(**overrides):
    arguments = {
        "exit_code": 0,
        "checks": [{"name": "build", "status": "passed", "durationMs": 12}],
        "artifact_hashes": {"report": SHA256_B},
    }
    arguments.update(overrides)
    return build_runner_attestation_payload(claimed_job(), **arguments)


class TestRunnerPayloadBuilder(unittest.TestCase):
    def test_builds_results_wrapper_and_copies_claim_binding(self):
        environment = {
            "id": "22222222-2222-4222-8222-222222222222",
            "generation": 7,
            "snapshotId": "33333333-3333-4333-8333-333333333333",
            "credentialsEndpoint": "/api/v1/runner-jobs/example/environment-credentials",
        }
        checks = [{
            "name": "contract-schema",
            "status": "passed",
            "durationMs": 17,
            "details": {"nested": {"ok": True}},
        }]
        artifacts = {"report": SHA256_B, "bundle": SHA512_C}
        job = claimed_job(environment, expected_checks=["contract-schema"])

        payload = build_runner_attestation_payload(
            job,
            exit_code=0,
            checks=checks,
            artifact_hashes=artifacts,
            summary="passed",
            logs="stable log",
            run_url="https://ci.example/runs/1",
            actual_result="all assertions passed",
        )

        self.assertEqual(payload["version"], 1)
        self.assertEqual(payload["jobId"], job["id"])
        self.assertEqual(payload["nonce"], job["nonce"])
        self.assertEqual(payload["specDigest"], job["specDigest"])
        self.assertEqual(payload["commitSha"], job["commitSha"])
        self.assertEqual(
            payload["environment"],
            {"id": environment["id"], "generation": 7},
        )
        self.assertEqual(
            payload["results"],
            {
                "exitCode": 0,
                "checks": checks,
                "summary": "passed",
                "logs": "stable log",
                "runUrl": "https://ci.example/runs/1",
                "actualResult": "all assertions passed",
            },
        )
        self.assertEqual(payload["artifactHashes"], artifacts)

        checks[0]["details"]["nested"]["ok"] = False
        artifacts["report"] = SHA256_A
        environment["generation"] = 8
        self.assertTrue(payload["results"]["checks"][0]["details"]["nested"]["ok"])
        self.assertEqual(payload["artifactHashes"]["report"], SHA256_B)
        self.assertEqual(payload["environment"]["generation"], 7)

    def test_no_environment_is_explicit_null_and_empty_artifacts_is_object(self):
        payload = build_runner_attestation_payload(
            claimed_job(environment=None),
            exit_code=1,
            checks=[{"name": "test", "status": "failed"}],
            artifact_hashes={},
            failure_reason="test failed",
        )
        self.assertIsNone(payload["environment"])
        self.assertEqual(payload["artifactHashes"], {})
        self.assertEqual(payload["results"]["failureReason"], "test failed")

    def test_artifact_hashes_must_be_an_object_of_digests(self):
        for invalid in (None, [], [SHA256_A], "report"):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(RunnerPayloadError, "artifactHashes must be an object"):
                    built_payload(artifact_hashes=invalid)
        with self.assertRaisesRegex(RunnerPayloadError, "sha256 or sha512"):
            built_payload(artifact_hashes={"report": "a" * 64})

    def test_checks_are_typed_unique_and_cover_claim_expectations(self):
        job = claimed_job(expected_checks=["build", "test"])
        with self.assertRaisesRegex(RunnerPayloadError, "cover every"):
            build_runner_attestation_payload(
                job,
                exit_code=0,
                checks=[{"name": "build", "status": "passed"}],
                artifact_hashes={},
            )
        with self.assertRaisesRegex(RunnerPayloadError, "unique check names"):
            build_runner_attestation_payload(
                claimed_job(),
                exit_code=0,
                checks=[
                    {"name": "build", "status": "passed"},
                    {"name": "build", "status": "failed"},
                ],
                artifact_hashes={},
            )
        with self.assertRaisesRegex(RunnerPayloadError, "passed, failed, or skipped"):
            built_payload(checks=[{"name": "build", "status": "ok"}])

    def test_builder_requires_claim_fields_without_echoing_values(self):
        job = claimed_job()
        secret_nonce = job.pop("nonce")
        with self.assertRaises(RunnerPayloadError) as caught:
            build_runner_attestation_payload(
                job,
                exit_code=0,
                checks=[{"name": "build", "status": "passed"}],
                artifact_hashes={},
            )
        self.assertNotIn(secret_nonce, str(caught.exception))


class TestRunnerCanonicalization(unittest.TestCase):
    def test_matches_server_key_order_array_order_and_number_rendering(self):
        payload = built_payload(
            checks=[{
                "name": "build",
                "status": "passed",
                "details": {
                    "\uffff": "bmp",
                    "😀": "astral",
                    "numbers": [1.0, -0.0, 1e-7, 1e-6, 1e20, 1e21],
                },
            }],
        )
        expected = (
            '{"artifactHashes":{"report":"%s"},'
            '"commitSha":"0123456789abcdef",'
            '"environment":null,'
            '"jobId":"11111111-1111-4111-8111-111111111111",'
            '"nonce":"%s",'
            '"results":{"checks":[{"details":{"numbers":[1,0,1e-7,0.000001,'
            '100000000000000000000,1e+21],"😀":"astral","\uffff":"bmp"},'
            '"name":"build","status":"passed"}],"exitCode":0},'
            '"specDigest":"%s","version":1}'
        ) % (SHA256_B, "n" * 43, SHA256_A)
        self.assertEqual(canonicalize_runner_payload(payload), expected.encode("utf-8"))

    def test_payload_validation_rejects_unwrapped_results_and_non_object_artifacts(self):
        payload = built_payload()
        invalid_results = copy.deepcopy(payload)
        invalid_results["results"] = invalid_results["results"]["checks"]
        with self.assertRaisesRegex(RunnerPayloadError, "results must be an object"):
            canonicalize_runner_payload(invalid_results)

        invalid_artifacts = copy.deepcopy(payload)
        invalid_artifacts["artifactHashes"] = [SHA256_A]
        with self.assertRaisesRegex(RunnerPayloadError, "artifactHashes must be an object"):
            canonicalize_runner_payload(invalid_artifacts)

    def test_rejects_nonfinite_non_json_and_unsafe_integer_details(self):
        invalid_values = (math.nan, math.inf, -math.inf, object(), 2**53)
        for invalid in invalid_values:
            with self.subTest(invalid=type(invalid).__name__):
                with self.assertRaises(RunnerPayloadError):
                    built_payload(checks=[{
                        "name": "build",
                        "status": "passed",
                        "details": {"value": invalid},
                    }])


class TestRunnerSigning(unittest.TestCase):
    def test_completion_builder_signs_exact_canonical_bytes_as_standard_base64(self):
        payload = built_payload()
        signed_inputs = []
        raw_signature = bytes(range(64))

        def signer(data):
            signed_inputs.append(data)
            return raw_signature

        request = build_runner_completion_request("key-1", payload, signer)
        self.assertEqual(signed_inputs, [canonicalize_runner_payload(payload)])
        self.assertEqual(request["keyId"], "key-1")
        self.assertEqual(request["payload"], payload)
        self.assertEqual(
            request["signature"],
            base64.b64encode(raw_signature).decode("ascii"),
        )
        self.assertEqual(len(base64.b64decode(request["signature"])), 64)

    def test_signer_receives_bytes_only_and_completion_is_detached(self):
        payload = built_payload()
        seen_types = []

        def signer(data):
            seen_types.append(type(data))
            return b"s" * 64

        request = build_runner_completion_request("key-1", payload, signer)
        payload["results"]["checks"][0]["status"] = "failed"
        self.assertEqual(seen_types, [bytes])
        self.assertEqual(request["payload"]["results"]["checks"][0]["status"], "passed")

    def test_signer_failure_is_redacted_and_not_retained_as_context(self):
        secret = "PRIVATE-KEY-PROVIDER-SECRET"

        def signer(_data):
            raise RuntimeError(secret)

        with self.assertRaises(RunnerSigningError) as caught:
            sign_runner_payload(built_payload(), signer)
        self.assertNotIn(secret, str(caught.exception))
        self.assertIsNone(caught.exception.__cause__)
        self.assertIsNone(caught.exception.__context__)

    def test_signer_must_return_exactly_64_raw_bytes(self):
        for returned in ("base64", b"short", b"x" * 65):
            with self.subTest(returned_type=type(returned).__name__):
                with self.assertRaisesRegex(RunnerSigningError, "64 raw bytes"):
                    sign_runner_payload(built_payload(), lambda _data, value=returned: value)


if __name__ == "__main__":
    unittest.main()
