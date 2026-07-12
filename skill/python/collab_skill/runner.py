# -*- coding: utf-8 -*-
"""Trusted Runner attestation payload and signing helpers.

The helpers in this module are deliberately independent from HTTP and key
storage.  A caller supplies a ``sign(bytes) -> bytes`` callback, so private key
material never enters a client object, request body, exception, or log message.
"""

from __future__ import annotations

import base64
import json
import math
import re
from collections.abc import Mapping
from typing import Any, Callable, Dict, List, Optional, Sequence, TypedDict, cast

__all__ = [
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


class RunnerPayloadError(ValueError):
    """A Runner payload cannot be represented or accepted deterministically."""


class RunnerSigningError(ValueError):
    """A Runner signer failed or returned a value other than 64 raw bytes."""


class RunnerEnvironmentAttestation(TypedDict):
    id: Optional[str]
    generation: Optional[int]


class _RunnerCheckResultRequired(TypedDict):
    name: str
    status: str


class RunnerCheckResult(_RunnerCheckResultRequired, total=False):
    durationMs: int
    details: Dict[str, Any]


class _RunnerExecutionResultsRequired(TypedDict):
    exitCode: int
    checks: List[RunnerCheckResult]


class RunnerExecutionResults(_RunnerExecutionResultsRequired, total=False):
    summary: str
    logs: str
    runUrl: str
    actualResult: str
    failureReason: str


class RunnerAttestationPayload(TypedDict):
    version: int
    jobId: str
    nonce: str
    specDigest: str
    commitSha: str
    environment: Optional[RunnerEnvironmentAttestation]
    results: RunnerExecutionResults
    artifactHashes: Dict[str, str]


class RunnerCompletionRequest(TypedDict):
    keyId: str
    payload: RunnerAttestationPayload
    signature: str


RunnerSigner = Callable[[bytes], bytes]

_DIGEST_RE = re.compile(r"^(?:sha256:[0-9a-f]{64}|sha512:[0-9a-f]{128})$")
_SPEC_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_CHECK_STATUSES = frozenset(("passed", "failed", "skipped"))
_MAX_SAFE_INTEGER = (1 << 53) - 1
_PAYLOAD_FIELDS = frozenset(
    ("version", "jobId", "nonce", "specDigest", "commitSha", "environment", "results", "artifactHashes")
)
_RESULT_REQUIRED_FIELDS = frozenset(("exitCode", "checks"))
_RESULT_OPTIONAL_FIELDS = frozenset(("summary", "logs", "runUrl", "actualResult", "failureReason"))
_CHECK_REQUIRED_FIELDS = frozenset(("name", "status"))
_CHECK_OPTIONAL_FIELDS = frozenset(("durationMs", "details"))


def _fail(path: str, rule: str) -> None:
    # Field paths and fixed rules are safe to expose; values may contain nonce or logs.
    raise RunnerPayloadError("%s %s" % (path, rule))


def _mapping(value: Any, path: str) -> Mapping[str, Any]:
    if not isinstance(value, Mapping):
        _fail(path, "must be an object")
    for key in value.keys():
        if not isinstance(key, str):
            _fail(path, "must contain only string keys")
    return cast(Mapping[str, Any], value)


def _exact_fields(
    value: Mapping[str, Any],
    path: str,
    required: frozenset[str],
    optional: frozenset[str] = frozenset(),
) -> None:
    keys = frozenset(value.keys())
    if required - keys:
        _fail(path, "is missing required fields")
    if keys - required - optional:
        _fail(path, "contains unknown fields")


def _string(value: Any, path: str, minimum: int = 0, maximum: Optional[int] = None) -> str:
    if not isinstance(value, str):
        _fail(path, "must be a string")
    if len(value) < minimum or (maximum is not None and len(value) > maximum):
        _fail(path, "has an invalid length")
    if any(0xD800 <= ord(char) <= 0xDFFF for char in value):
        _fail(path, "must not contain surrogate code points")
    return value


def _integer(value: Any, path: str, minimum: Optional[int] = None) -> int:
    if type(value) is not int:
        _fail(path, "must be an integer")
    if abs(value) > _MAX_SAFE_INTEGER:
        _fail(path, "must be within the interoperable JSON integer range")
    if minimum is not None and value < minimum:
        _fail(path, "is below its minimum")
    return value


def _validate_json_value(value: Any, path: str) -> None:
    if value is None or isinstance(value, bool):
        return
    if isinstance(value, str):
        _string(value, path)
        return
    if type(value) is int:
        _integer(value, path)
        return
    if isinstance(value, float):
        if not math.isfinite(value):
            _fail(path, "must be a finite JSON number")
        return
    if isinstance(value, (list, tuple)):
        for index, item in enumerate(value):
            _validate_json_value(item, "%s[%d]" % (path, index))
        return
    if isinstance(value, Mapping):
        obj = _mapping(value, path)
        for key, item in obj.items():
            _string(key, path)
            _validate_json_value(item, "%s.%s" % (path, key))
        return
    _fail(path, "contains a non-JSON value")


def _clone_json_value(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {key: _clone_json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_clone_json_value(item) for item in value]
    return value


def _validate_check(check: Any, index: int) -> RunnerCheckResult:
    path = "payload.results.checks[%d]" % index
    obj = _mapping(check, path)
    _exact_fields(obj, path, _CHECK_REQUIRED_FIELDS, _CHECK_OPTIONAL_FIELDS)
    name = _string(obj["name"], path + ".name", 1, 200)
    status = _string(obj["status"], path + ".status")
    if status not in _CHECK_STATUSES:
        _fail(path + ".status", "must be passed, failed, or skipped")
    normalized: RunnerCheckResult = {"name": name, "status": status}
    if "durationMs" in obj:
        normalized["durationMs"] = _integer(obj["durationMs"], path + ".durationMs", 0)
    if "details" in obj:
        details = _mapping(obj["details"], path + ".details")
        _validate_json_value(details, path + ".details")
        normalized["details"] = cast(Dict[str, Any], _clone_json_value(details))
    return normalized


def _validate_results(results: Any) -> RunnerExecutionResults:
    path = "payload.results"
    obj = _mapping(results, path)
    _exact_fields(obj, path, _RESULT_REQUIRED_FIELDS, _RESULT_OPTIONAL_FIELDS)
    exit_code = _integer(obj["exitCode"], path + ".exitCode")
    raw_checks = obj["checks"]
    if not isinstance(raw_checks, (list, tuple)) or not raw_checks:
        _fail(path + ".checks", "must be a non-empty array")
    checks = [_validate_check(check, index) for index, check in enumerate(raw_checks)]
    names = [check["name"] for check in checks]
    if len(names) != len(set(names)):
        _fail(path + ".checks", "must contain unique check names")
    normalized: RunnerExecutionResults = {"exitCode": exit_code, "checks": checks}
    limits = {
        "summary": 10_000,
        "logs": 1_000_000,
        "runUrl": None,
        "actualResult": 100_000,
        "failureReason": 100_000,
    }
    for name, maximum in limits.items():
        if name in obj:
            normalized[name] = _string(obj[name], path + "." + name, maximum=maximum)  # type: ignore[literal-required]
    return normalized


def _validate_artifact_hashes(value: Any) -> Dict[str, str]:
    path = "payload.artifactHashes"
    obj = _mapping(value, path)
    normalized: Dict[str, str] = {}
    for name, raw_digest in obj.items():
        _string(name, path)
        digest = _string(raw_digest, "%s.%s" % (path, name))
        if not _DIGEST_RE.fullmatch(digest):
            _fail("%s.%s" % (path, name), "must be a sha256 or sha512 digest")
        normalized[name] = digest
    return normalized


def _validate_environment(value: Any) -> Optional[RunnerEnvironmentAttestation]:
    if value is None:
        return None
    path = "payload.environment"
    obj = _mapping(value, path)
    _exact_fields(obj, path, frozenset(("id", "generation")))
    environment_id = obj["id"]
    generation = obj["generation"]
    if environment_id is not None:
        environment_id = _string(environment_id, path + ".id", 1)
    if generation is not None:
        generation = _integer(generation, path + ".generation", 0)
    return {"id": environment_id, "generation": generation}


def _normalize_payload(payload: Any) -> RunnerAttestationPayload:
    path = "payload"
    obj = _mapping(payload, path)
    _exact_fields(obj, path, _PAYLOAD_FIELDS)
    if type(obj["version"]) is not int or obj["version"] != 1:
        _fail(path + ".version", "must equal integer 1")
    job_id = _string(obj["jobId"], path + ".jobId", 1)
    nonce = _string(obj["nonce"], path + ".nonce", 32, 256)
    spec_digest = _string(obj["specDigest"], path + ".specDigest")
    if not _SPEC_DIGEST_RE.fullmatch(spec_digest):
        _fail(path + ".specDigest", "must be a sha256 digest")
    commit_sha = _string(obj["commitSha"], path + ".commitSha", 7, 256)
    return {
        "version": 1,
        "jobId": job_id,
        "nonce": nonce,
        "specDigest": spec_digest,
        "commitSha": commit_sha,
        "environment": _validate_environment(obj["environment"]),
        "results": _validate_results(obj["results"]),
        "artifactHashes": _validate_artifact_hashes(obj["artifactHashes"]),
    }


def build_runner_attestation_payload(
    job: Mapping[str, Any],
    *,
    exit_code: int,
    checks: Sequence[Mapping[str, Any]],
    artifact_hashes: Mapping[str, str],
    summary: Optional[str] = None,
    logs: Optional[str] = None,
    run_url: Optional[str] = None,
    actual_result: Optional[str] = None,
    failure_reason: Optional[str] = None,
) -> RunnerAttestationPayload:
    """Build a schema-shaped payload directly from ``claim_runner_job`` output.

    ``exit_code`` and ``checks`` are wrapped under ``results``.  Artifact hashes
    are deliberately required as a mapping, including when the mapping is empty.
    Extra claim-only environment fields (snapshot and credentials endpoint) are
    not copied into the signed payload.
    """

    claimed = _mapping(job, "job")
    for field in ("id", "nonce", "specDigest", "commitSha", "environment"):
        if field not in claimed:
            _fail("job", "is missing fields required by a claimed Runner Job")

    results: Dict[str, Any] = {"exitCode": exit_code, "checks": checks}
    optional_results = (
        ("summary", summary),
        ("logs", logs),
        ("runUrl", run_url),
        ("actualResult", actual_result),
        ("failureReason", failure_reason),
    )
    for name, value in optional_results:
        if value is not None:
            results[name] = value

    raw_environment = claimed["environment"]
    environment = None
    if raw_environment is not None:
        environment_obj = _mapping(raw_environment, "job.environment")
        if "id" not in environment_obj or "generation" not in environment_obj:
            _fail("job.environment", "must contain id and generation")
        environment = {
            "id": environment_obj["id"],
            "generation": environment_obj["generation"],
        }

    payload = _normalize_payload(
        {
            "version": 1,
            "jobId": claimed["id"],
            "nonce": claimed["nonce"],
            "specDigest": claimed["specDigest"],
            "commitSha": claimed["commitSha"],
            "environment": environment,
            "results": results,
            "artifactHashes": artifact_hashes,
        }
    )

    expected_checks = claimed.get("expectedChecks", [])
    if expected_checks is not None:
        if not isinstance(expected_checks, (list, tuple)):
            _fail("job.expectedChecks", "must be an array")
        expected = [_string(name, "job.expectedChecks", 1, 200) for name in expected_checks]
        actual = {check["name"] for check in payload["results"]["checks"]}
        if any(name not in actual for name in expected):
            _fail("payload.results.checks", "must cover every job.expectedChecks name")
    return payload


def _utf16_sort_key(value: str) -> bytes:
    # JavaScript Array.sort compares strings as UTF-16 code units.
    return value.encode("utf-16-be")


def _ecmascript_number(value: float) -> str:
    """Render a finite float using JSON.stringify's exponent thresholds."""

    if not math.isfinite(value):
        _fail("payload", "must not contain a non-finite number")
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    text = repr(abs(value)).lower()
    if "e" in text:
        coefficient, exponent_text = text.split("e", 1)
        exponent = int(exponent_text)
        digits = coefficient.replace(".", "")
        decimal_position = 1 + exponent
    else:
        if text.endswith(".0"):
            text = text[:-2]
        if "." in text:
            integer_part, fraction = text.split(".", 1)
            digits = integer_part + fraction
            decimal_position = len(integer_part)
        else:
            digits = text
            decimal_position = len(text)
    while len(digits) > 1 and digits.startswith("0"):
        digits = digits[1:]
        decimal_position -= 1
    magnitude = decimal_position - 1
    if magnitude >= 21 or magnitude <= -7:
        remainder = digits[1:].rstrip("0")
        coefficient = digits[0] + (("." + remainder) if remainder else "")
        exponent = ("+" if magnitude >= 0 else "") + str(magnitude)
        return sign + coefficient + "e" + exponent
    if decimal_position <= 0:
        rendered = "0." + ("0" * -decimal_position) + digits
    elif decimal_position >= len(digits):
        rendered = digits + ("0" * (decimal_position - len(digits)))
    else:
        rendered = digits[:decimal_position] + "." + digits[decimal_position:]
    return sign + rendered


def _canonical_json(value: Any) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if type(value) is int:
        _integer(value, "payload")
        return str(value)
    if isinstance(value, float):
        return _ecmascript_number(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, Mapping):
        obj = _mapping(value, "payload")
        entries = []
        for key in sorted(obj.keys(), key=_utf16_sort_key):
            entries.append(_canonical_json(key) + ":" + _canonical_json(obj[key]))
        return "{" + ",".join(entries) + "}"
    _fail("payload", "contains a non-JSON value")


def canonicalize_runner_payload(payload: Mapping[str, Any]) -> bytes:
    """Return the exact UTF-8 bytes that the Runner must sign.

    Validation happens before serialization.  Objects are recursively sorted
    using the server's JavaScript UTF-16 ordering; arrays retain input order.
    """

    normalized = _normalize_payload(payload)
    return _canonical_json(normalized).encode("utf-8")


def sign_runner_payload(payload: Mapping[str, Any], signer: RunnerSigner) -> str:
    """Sign a canonical payload and return standard Base64.

    The callback receives only canonical bytes and must return the raw 64-byte
    Ed25519 signature.  Callback failures are intentionally not echoed because
    signer exceptions can contain private-provider or key metadata.
    """

    if not callable(signer):
        raise RunnerSigningError("runner signer must be callable")
    canonical = canonicalize_runner_payload(payload)
    signer_failed = False
    try:
        raw_signature = signer(canonical)
    except Exception:
        signer_failed = True
        raw_signature = None
    if signer_failed:
        # Raise outside the except block so the provider exception is not retained
        # as __context__ and cannot expose key-provider metadata to callers.
        raise RunnerSigningError("runner signer callback failed")
    if not isinstance(raw_signature, (bytes, bytearray, memoryview)):
        raise RunnerSigningError("runner signer must return 64 raw bytes")
    signature = bytes(raw_signature)
    if len(signature) != 64:
        raise RunnerSigningError("runner signer must return 64 raw bytes")
    return base64.b64encode(signature).decode("ascii")


def build_runner_completion_request(
    key_id: str,
    payload: Mapping[str, Any],
    signer: RunnerSigner,
) -> RunnerCompletionRequest:
    """Create the exact ``complete_runner_job`` body without accepting a key."""

    normalized_key_id = _string(key_id, "keyId", 1, 100)
    normalized_payload = _normalize_payload(payload)
    signature = sign_runner_payload(normalized_payload, signer)
    return {
        "keyId": normalized_key_id,
        "payload": normalized_payload,
        "signature": signature,
    }
