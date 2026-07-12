# -*- coding: utf-8 -*-
"""在线冒烟脚本：后端运行时手动执行，验证身份、规划、评审和 Agent 上下文链路。

用法::

    cd skill/python
    python smoke_online.py                       # 身份/规划/上下文冒烟
    python smoke_online.py --base-url http://localhost:3000/api/v1
    python smoke_online.py --delivery \
      --git-url file:///tmp/collab-smoke.git \
      --git-branch feat/smoke \
      --git-head-sha 0123456789abcdef0123456789abcdef01234567 \
      --test-evidence-file /tmp/smoke-test.log \
      --test-actual-result "GET /health returned 200 with status=ok"

默认流程：
  注册开发/评审账户 → 创建 Agent Identity 与绑定 Key → 分配项目 Agent 角色 →
  建项目 → 建需求并按 Review Round 评审 → 读取需求上下文 →
  功能点阶段批准 → 设计/契约独立评审与冻结 → 设计阶段批准 → 拆任务 →
  任务 Review Round → claim → context-package / next-actions → start / heartbeat → release。

只有显式传入 ``--delivery`` 和真实可验证的 Git URL、分支、完整 HEAD SHA，才继续执行
ChangeSet Git 验证、代码评审、开发阶段批准、Task 测试、测试/验收阶段收口和最终任务完成。
脚本不会创建或伪造 Git 提交；
服务端仍须配置对应的 HTTPS allowlist，或仅在隔离测试环境启用本地 Git verifier。

任一主流程步骤失败：打印响应明细并以非 0 退出码结束。
"""

from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from collab_skill import CollabClient, CollabError, SelfReviewForbiddenError  # noqa: E402

STEP = {"n": 0}
GIT_SHA_PATTERN = re.compile(r"^[0-9a-fA-F]{40,64}$")
AGENT_KEY_SCOPES = {
    "developer": [
        "project:*", "repository:*", "requirement:*", "feature:*", "design:*", "contract:*",
        "task:*", "changeset:*", "review:*", "issue:*", "conflict:*", "test_data:*",
    ],
    "reviewer": [
        "project:*", "requirement:*", "feature:*", "design:*", "contract:*", "task:*", "changeset:*",
        "test_case:read", "test_run:read", "review:*", "issue:*",
    ],
    "tester": [
        "project:*", "feature:*", "task:*", "changeset:*", "test_case:*", "test_run:*", "issue:*",
    ],
}


def _env_flag(env, name):
    return str(env.get(name, "")).strip().lower() in {"1", "true", "yes", "on"}


def _agent_key_expiry():
    return (datetime.now(timezone.utc) + timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")


def assert_bound_principal(client, identity, expected_role):
    """读取 /accounts/me 并证明当前 Key 绑定到了预期 Agent，而非仅携带展示 Header。"""
    current = client.get_me()
    actual_id = current.get("currentAgentId")
    actual_role = current.get("currentAgentRole")
    if actual_id != identity["id"] or actual_role != expected_role:
        raise CollabError(
            "绑定 Agent Principal 与预期不一致",
            code="AGENT_BINDING_MISMATCH",
            details={
                "expectedAgentId": identity["id"],
                "actualAgentId": actual_id,
                "expectedRole": expected_role,
                "actualRole": actual_role,
            },
        )
    return {"id": actual_id, "role": actual_role, "status": "bound"}


def assert_unbound_account_principal(client, expected_account_id):
    """证明当前 Key 是未绑定 Account Principal，防止验收提交意外归属 Agent。"""
    current = client.get_me()
    if current.get("id") != expected_account_id or current.get("currentAgentId") is not None:
        raise CollabError(
            "当前 Key 不是预期的未绑定账户 Principal",
            code="ACCOUNT_PRINCIPAL_MISMATCH",
            details={
                "expectedAccountId": expected_account_id,
                "actualAccountId": current.get("id"),
                "actualAgentId": current.get("currentAgentId"),
            },
        )
    return {"id": expected_account_id, "role": "account", "status": "unbound"}


def assert_feature_stage_approved(client, feature_id, stage):
    """读取服务端阶段摘要，严格区分历史 approved 与当前有效批准。"""
    response = client.get_feature_stage_review_summary(feature_id, stage)
    review = response.get("review", response) if isinstance(response, dict) else {}
    if review.get("effectiveStatus") != "approved" or review.get("isCurrent") is not True:
        raise CollabError(
            "功能点阶段批准不是当前有效结论",
            code="FEATURE_STAGE_APPROVAL_NOT_CURRENT",
            details={
                "featureId": feature_id,
                "stage": stage,
                "effectiveStatus": review.get("effectiveStatus"),
                "isCurrent": review.get("isCurrent"),
                "invalidReason": review.get("invalidReason"),
            },
        )
    return {
        "id": feature_id,
        "status": "approved",
        "stage": stage,
        "revisionId": review.get("revisionId"),
    }


def claim_work_assignment(client, project_id, work_type, target_id, expected_kind):
    """精确领取工作项并返回可用于完成回执的 assignment id。"""
    claimed = client.claim_next_work(
        project_id,
        work_types=[work_type],
        target_id=target_id,
        lease_minutes=30,
        note="online smoke",
    )
    client.require_work_assignment_kind(claimed, expected_kind)
    claim = claimed.get("claim", {}) if isinstance(claimed, dict) else {}
    assignment_id = claim.get("assignmentId") if isinstance(claim, dict) else None
    if not assignment_id:
        raise CollabError(
            "工作池领取响应缺少 assignmentId",
            code="WORK_ASSIGNMENT_RESPONSE_INVALID",
            details={"workType": work_type, "targetId": target_id, "expectedKind": expected_kind},
        )
    return {"id": assignment_id, "status": "active", "kind": expected_kind, "claim": claimed}


def build_parser(env=None):
    """构造 CLI parser；env 可注入，便于离线验证参数门禁。"""
    env = os.environ if env is None else env
    parser = argparse.ArgumentParser(
        description="collab_skill 在线身份/规划/上下文冒烟；真实 Git 交付必须显式启用",
    )
    parser.add_argument(
        "--base-url",
        default=env.get("COLLAB_BASE_URL", "http://localhost:3000/api/v1"),
    )
    parser.add_argument(
        "--delivery",
        action="store_true",
        default=_env_flag(env, "COLLAB_SMOKE_DELIVERY"),
        help="使用显式 Git 输入继续 ChangeSet、测试、评审和任务完成链路",
    )
    parser.add_argument(
        "--git-url",
        default=env.get("COLLAB_SMOKE_GIT_URL"),
        help="服务端可访问且符合 Git verifier 策略的仓库 URL",
    )
    parser.add_argument(
        "--git-default-branch",
        default=env.get("COLLAB_SMOKE_GIT_DEFAULT_BRANCH", "main"),
        help="仓库受信目标分支（默认 main）",
    )
    parser.add_argument(
        "--git-branch",
        default=env.get("COLLAB_SMOKE_GIT_BRANCH"),
        help="包含待验证 HEAD 的远端分支",
    )
    parser.add_argument(
        "--git-head-sha",
        default=env.get("COLLAB_SMOKE_GIT_HEAD_SHA"),
        help="待验证分支 tip 的完整 40-64 位十六进制 object id",
    )
    parser.add_argument(
        "--test-evidence-file",
        default=env.get("COLLAB_SMOKE_TEST_EVIDENCE_FILE"),
        help="真实测试产生的 UTF-8 日志；--delivery 时必填，最大 1 MiB",
    )
    parser.add_argument(
        "--test-actual-result",
        default=env.get("COLLAB_SMOKE_TEST_ACTUAL_RESULT"),
        help="真实测试结果摘要；--delivery 时必填",
    )
    return parser


def parse_args(argv=None, env=None):
    """解析并 fail closed 校验真实交付所需的 Git 参数。"""
    parser = build_parser(env)
    args = parser.parse_args(argv)
    git_values = {
        "--git-url": args.git_url,
        "--git-branch": args.git_branch,
        "--git-head-sha": args.git_head_sha,
        "--test-evidence-file": args.test_evidence_file,
        "--test-actual-result": args.test_actual_result,
    }
    provided = [name for name, value in git_values.items() if value]
    if not args.delivery and provided:
        parser.error("Git 参数只在显式传入 --delivery 时生效")
    if args.delivery:
        missing = [name for name, value in git_values.items() if not value]
        if missing:
            parser.error("--delivery 缺少必填参数: %s" % ", ".join(missing))
        if not args.git_default_branch.strip():
            parser.error("--git-default-branch 不能为空")
        if not args.git_url.strip():
            parser.error("--git-url 不能为空")
        if not args.git_branch.strip():
            parser.error("--git-branch 不能为空")
        if not GIT_SHA_PATTERN.fullmatch(args.git_head_sha.strip()):
            parser.error("--git-head-sha 必须是完整 40-64 位十六进制 object id")
        if not os.path.isfile(args.test_evidence_file):
            parser.error("--test-evidence-file 必须指向已存在的普通文件")
        evidence_size = os.path.getsize(args.test_evidence_file)
        if evidence_size <= 0 or evidence_size > 1024 * 1024:
            parser.error("--test-evidence-file 必须非空且不超过 1 MiB")
        try:
            with open(args.test_evidence_file, "r", encoding="utf-8") as fh:
                args.test_evidence = fh.read()
        except UnicodeDecodeError:
            parser.error("--test-evidence-file 必须是 UTF-8 文本")
        args.git_url = args.git_url.strip()
        args.git_default_branch = args.git_default_branch.strip()
        args.git_branch = args.git_branch.strip()
        args.git_head_sha = args.git_head_sha.strip().lower()
        args.test_actual_result = args.test_actual_result.strip()
        if not args.test_actual_result:
            parser.error("--test-actual-result 不能为空")
    return args


def step(title, fn):
    """执行一步并打印结果；失败打印响应明细并退出非 0。"""
    STEP["n"] += 1
    label = "[%02d] %s" % (STEP["n"], title)
    try:
        result = fn()
    except CollabError as exc:
        print("%s ... FAILED" % label)
        print("     code   =", exc.code)
        print("     http   =", exc.http_status)
        print("     message=", exc)
        print("     details=", json.dumps(exc.details, ensure_ascii=False, indent=2))
        sys.exit(1)
    except Exception as exc:  # noqa: BLE001
        print("%s ... FAILED（非协议错误）" % label)
        print("     ", repr(exc))
        sys.exit(1)
    summary = ""
    if isinstance(result, dict):
        brief = {k: result[k] for k in ("id", "status", "version", "leaseId", "contextSnapshotId")
                 if k in result}
        summary = json.dumps(brief, ensure_ascii=False) if brief else ""
    print("%s ... OK %s" % (label, summary))
    return result


def main(argv=None):
    args = parse_args(argv)
    base_url = args.base_url
    stamp = str(int(time.time()))

    print("== collab_skill 在线冒烟 ==")
    print("base_url =", base_url)
    print("scope    =", "verified-git-delivery" if args.delivery else "identity-planning-context")

    # ---- 账户与客户端 --------------------------------------------------
    dev_reg = step("注册开发账户", lambda: CollabClient.create_account(
        base_url, "smoke-dev-%s" % stamp, initial_key_name="smoke"))
    rev_reg = step("注册评审账户", lambda: CollabClient.create_account(
        base_url, "smoke-reviewer-%s" % stamp, initial_key_name="smoke"))
    test_reg = None
    if args.delivery:
        test_reg = step("注册测试账户", lambda: CollabClient.create_account(
            base_url, "smoke-tester-%s" % stamp, initial_key_name="smoke"))

    def extract(reg):
        acct = reg.get("account", reg)
        key_info = reg.get("apiKey", {})
        raw_key = key_info.get("rawKey") or key_info.get("plainKey") or reg.get("plainKey")
        return acct["id"], raw_key

    dev_account_id, dev_key = extract(dev_reg)
    rev_account_id, rev_key = extract(rev_reg)
    test_account_id, test_key = extract(test_reg) if test_reg else (None, None)
    if not dev_key or not rev_key or (args.delivery and not test_key):
        print("注册响应中没有找到 rawKey/plainKey，无法继续")
        sys.exit(1)

    account_config = {"agentName": "", "agentRole": "", "agentVersion": ""}
    dev_account = CollabClient(base_url=base_url, api_key=dev_key, config=account_config)
    rev_account = CollabClient(base_url=base_url, api_key=rev_key, config=account_config)
    test_account = CollabClient(base_url=base_url, api_key=test_key, config=account_config) if test_key else None

    step("鉴权自检 get_me（账户 Principal）", dev_account.get_me)
    dev_identity = step("创建开发 Agent Identity", lambda: dev_account.create_agent_identity(
        "smoke-dev-agent-%s" % stamp, "developer"))
    rev_identity = step("创建评审 Agent Identity", lambda: rev_account.create_agent_identity(
        "smoke-review-agent-%s" % stamp, "reviewer"))
    test_identity = None
    if args.delivery:
        test_identity = step("创建测试 Agent Identity", lambda: test_account.create_agent_identity(
            "smoke-test-agent-%s" % stamp, "tester"))

    # ---- 项目 / 成员 / 可选真实仓库 ------------------------------------
    project = step("创建项目", lambda: dev_account.create_project(
        "smoke-project-%s" % stamp, "冒烟测试项目"))
    project_id = project["id"]
    step("固定评审隔离粒度为 api_key", lambda: dev_account.patch(
        "/projects/%s/settings" % project_id, {"reviewIsolation": "api_key"}))
    step("把评审账户加入项目（reviewer）", lambda: dev_account.add_member(
        project_id, rev_account_id, "reviewer"))
    repository_id = None
    if args.delivery:
        step("把测试账户加入项目（tester）", lambda: dev_account.add_member(
            project_id, test_account_id, "tester"))
    # 这个脚本的开发 Agent 同时承担规划编排，项目内使用 coordinator 能力；
    # Agent Identity 仍是 developer，真实代码交付仍由该绑定 Principal 执行。
    step("绑定开发 Agent 项目协调角色", lambda: dev_account.assign_project_agent_role(
        project_id, dev_identity["id"], "coordinator"))
    step("绑定评审 Agent 项目角色", lambda: dev_account.assign_project_agent_role(
        project_id, rev_identity["id"], "reviewer"))
    if args.delivery:
        step("绑定测试 Agent 项目角色", lambda: dev_account.assign_project_agent_role(
            project_id, test_identity["id"], "tester"))
        repo = step("登记显式 Git 仓库", lambda: dev_account.create_repository(
            project_id, "smoke-repo", args.git_url, default_branch=args.git_default_branch))
        repository_id = repo["id"]

    # API Key 的项目范围在签发时固化：必须先完成成员与 Agent 角色绑定，
    # 再显式传 projectIds；空范围 Key 不得依赖 ProjectMember 身份隐式扩权。
    expiry = _agent_key_expiry()

    def issue_agent_key(account_client, identity, role):
        return account_client.post(
            "/agent-identities/%s/api-keys" % identity["id"],
            {
                "name": "smoke-bound",
                "scopes": AGENT_KEY_SCOPES[role],
                "projectIds": [project_id],
                "expiresAt": expiry,
            },
        )

    dev_bound_key = step("签发项目限定的开发 Agent 绑定 Key",
                         lambda: issue_agent_key(dev_account, dev_identity, "developer"))
    rev_bound_key = step("签发项目限定的评审 Agent 绑定 Key",
                         lambda: issue_agent_key(rev_account, rev_identity, "reviewer"))
    test_bound_key = None
    if args.delivery:
        test_bound_key = step("签发项目限定的测试 Agent 绑定 Key",
                              lambda: issue_agent_key(test_account, test_identity, "tester"))
    rev_project_key = None
    if args.delivery:
        rev_project_key = step("签发项目限定的未绑定评审账户 Key", lambda: rev_account.post(
            "/api-keys",
            {
                "name": "smoke-account",
                "scopes": AGENT_KEY_SCOPES["reviewer"],
                "projectIds": [project_id],
                "expiresAt": expiry,
            },
        ))

    def raw_key(result):
        return result.get("rawKey") or result.get("plainKey")

    dev_agent_key = raw_key(dev_bound_key)
    rev_agent_key = raw_key(rev_bound_key)
    test_agent_key = raw_key(test_bound_key) if test_bound_key else None
    rev_account_key = raw_key(rev_project_key) if rev_project_key else None
    if (not dev_agent_key or not rev_agent_key
            or (args.delivery and (not test_agent_key or not rev_account_key))):
        print("项目限定 Key 响应中没有 rawKey/plainKey，无法继续")
        sys.exit(1)

    dev = CollabClient(base_url=base_url, api_key=dev_agent_key,
                       agent_name=dev_identity["name"], agent_role="developer", config={})
    rev = CollabClient(base_url=base_url, api_key=rev_agent_key,
                       agent_name=rev_identity["name"], agent_role="reviewer", config={})
    if args.delivery:
        rev_account = CollabClient(base_url=base_url, api_key=rev_account_key, config=account_config)
    tester = None
    if args.delivery:
        tester = CollabClient(base_url=base_url, api_key=test_agent_key,
                              agent_name=test_identity["name"], agent_role="tester", config={})

    step("校验开发 Agent Principal", lambda: assert_bound_principal(dev, dev_identity, "developer"))
    step("校验评审 Agent Principal", lambda: assert_bound_principal(rev, rev_identity, "reviewer"))
    if args.delivery:
        step("校验测试 Agent Principal", lambda: assert_bound_principal(tester, test_identity, "tester"))
        step("校验未绑定评审账户 Principal", lambda: assert_unbound_account_principal(
            rev_account, rev_account_id))
    step("读取项目 Agent 角色", lambda: dev_account.list_project_agent_roles(project_id))

    # ---- 需求 -----------------------------------------------------------
    requirement = step("创建需求", lambda: dev.create_requirement(
        project_id, "冒烟需求：健康检查页", summary="展示服务健康状态",
        markdown="# 需求\n提供 /health 页面。\n\n## 验收标准\n- 返回 status=ok",
        structured_json={"acceptanceCriteria": [{"id": "ac1", "text": "返回 status=ok"}]},
        repository_ids=[repository_id] if repository_id else []))
    requirement_id = requirement["id"]
    requirement_submission = step(
        "需求提交评审", lambda: dev.submit_requirement_for_review(requirement_id))
    step("需求评审通过（评审账户）", lambda: rev.submit_review(
        requirement_submission["reviewRound"]["id"], "approved", comments="冒烟通过"))
    step("读取需求上下文", lambda: dev.get_requirement_context(requirement_id))

    # ---- 功能点 / 设计 / 契约 -------------------------------------------
    feature = step("创建功能点", lambda: dev.create_feature(
        project_id, [requirement_id], "健康检查接口", summary="GET /health",
        markdown="## 功能点\nGET /health 返回 {status}",
        acceptance_criteria_ids=["ac1"]))
    feature_id = feature["id"]

    feature_submission = step("功能点阶段提交评审", lambda: dev.submit_feature_stage_review(
        feature_id, "feature"))
    step("读取功能点阶段不可变评审上下文", lambda: rev.get_feature_stage_review_context(
        feature_submission["reviewRound"]["id"]))
    step("功能点阶段评审通过", lambda: rev.submit_review(
        feature_submission["reviewRound"]["id"], "approved", comments="功能边界与验收标准可执行"))
    step("验证功能点阶段批准当前有效", lambda: assert_feature_stage_approved(
        dev, feature_id, "feature"))

    design = step("创建设计文档", lambda: dev.create_design_doc(
        project_id, [feature_id], "健康检查设计", summary="单接口设计",
        markdown="## 设计\nGET /health -> 200 {status:'ok'}"))
    design_id = design["id"]
    contract = step("创建 API 契约", lambda: dev.create_contract(
        project_id, design_id, "api", "GET /health",
        schema_json={"method": "GET", "path": "/health", "response": {"status": "ok"}}))
    contract_id = contract["id"]
    design_submission = step("设计提交评审", lambda: dev.submit_design_for_review(design_id))
    step("读取设计当前 Review Round", lambda: rev.get_current_review_round("design_doc", design_id))
    step("设计评审通过（评审账户）", lambda: rev.submit_review(
        design_submission["reviewRound"]["id"], "approved"))
    contract_submission = step("契约提交独立评审", lambda: dev.submit_contract_for_review(contract_id))
    step("契约评审通过（评审账户）", lambda: rev.submit_review(
        contract_submission["reviewRound"]["id"], "approved"))
    step("由未绑定账户 Principal 冻结已批准设计", lambda: dev_account.freeze_design(design_id))
    frozen = step("由未绑定账户 Principal 冻结契约并生成 Baseline",
                  lambda: dev_account.freeze_contract(contract_id))
    contract_baseline_id = frozen["baseline"]["id"]
    step("读取 Contract Baseline", lambda: rev.get_contract_baseline(contract_baseline_id))

    design_stage_submission = step("方案设计阶段提交评审", lambda: dev.submit_feature_stage_review(
        feature_id, "design"))
    step("读取方案设计阶段不可变评审上下文", lambda: rev.get_feature_stage_review_context(
        design_stage_submission["reviewRound"]["id"]))
    step("方案设计阶段评审通过", lambda: rev.submit_review(
        design_stage_submission["reviewRound"]["id"], "approved", comments="设计与冻结契约一致"))
    step("验证方案设计阶段批准当前有效", lambda: assert_feature_stage_approved(
        dev, feature_id, "design"))
    step("读取任务拆分建议", lambda: dev.get_split_suggestions(design_id, strategy="auto"))

    # ---- 任务 -----------------------------------------------------------
    task = step("创建任务契约", lambda: dev.create_task(
        project_id, [requirement_id], [feature_id], [design_id],
        title="实现 GET /health", goal="实现健康检查接口并通过验收",
        boundary={"inScope": ["src/health.py"], "outOfScope": ["其他模块"]},
        impact_areas=[{"areaType": "api", "areaKey": "GET /health", "changeType": "create"}],
        completion_criteria=["GET /health 返回 200 与 status=ok"],
        contract_baseline_ids=[contract_baseline_id],
        test_requirements=["调用 /health 校验响应"]))
    task_id = task["id"]
    task_submission = step("任务提交评审", lambda: dev.submit_task_for_review(task_id))
    step("任务评审通过（评审账户，进入 ready）", lambda: rev.submit_review(
        task_submission["reviewRound"]["id"], "approved"))
    step("读取任务 Gate", lambda: dev.get_task_gates(task_id))

    step("列出可领取任务", lambda: dev.list_claimable_tasks(project_id))
    claim = step("领取任务 claim_task", lambda: dev.claim_task(task_id, lease_minutes=30))
    context_snapshot_id = claim.get("contextSnapshotId")
    step("读取 Context Package", lambda: dev.get_context_package(task_id))
    step("读取 Next Actions", lambda: dev.get_next_actions(task_id))
    step("开始开发 start_task", lambda: dev.start_task(task_id))
    step("租约心跳 heartbeat_lease", lambda: dev.heartbeat_lease(task_id))

    if not args.delivery:
        step("释放冒烟任务", lambda: dev.release_task(task_id, reason="planning/context smoke complete"))
        step("读取项目时间线", lambda: dev.get_timeline(project_id=project_id))
        print("== 身份/规划/上下文冒烟全部通过 ==")
        print("projectId    =", project_id)
        print("requirementId=", requirement_id)
        print("taskId       =", task_id)
        print("delivery     = SKIPPED（未显式提供真实 Git 输入）")
        return 0

    changeset = step("提交 ChangeSet", lambda: dev.submit_changeset(
        task_id, context_snapshot_id, repository_id, args.git_branch,
        head_commit_sha=args.git_head_sha,
        diff_summary="新增 /health 接口",
        changed_areas=["api:GET /health"]))
    changeset_id = changeset["id"]

    # ---- 护栏验证：不得评审自己提交的 ChangeSet ---------------------------
    def _self_review_guard():
        try:
            dev.submit_review(changeset["reviewRound"]["id"], "approved", comments="自评应被拒绝")
        except SelfReviewForbiddenError as exc:
            return {"id": changeset_id, "status": "guarded(%s)" % exc.code}
        raise CollabError("服务端未拦截自评（预期 SELF_REVIEW_FORBIDDEN）")

    step("自评护栏（开发 Agent 评审自己的 ChangeSet 应被拒绝）", _self_review_guard)

    # ---- 代码评审与开发阶段收口 ------------------------------
    step("提交 ChangeSet 评审 approved（评审 Agent）", lambda: rev.submit_review(
        changeset["reviewRound"]["id"], "approved", comments="真实 Git 变更与任务边界一致"))
    development_submission = step("编码实现阶段提交评审", lambda: dev.submit_feature_stage_review(
        feature_id, "development"))
    step("读取编码实现阶段不可变评审上下文", lambda: rev.get_feature_stage_review_context(
        development_submission["reviewRound"]["id"]))
    step("编码实现阶段评审通过", lambda: rev.submit_review(
        development_submission["reviewRound"]["id"], "approved", comments="全部开发工作项具备可信变更与代码评审"))
    step("验证编码实现阶段批准当前有效", lambda: assert_feature_stage_approved(
        dev, feature_id, "development"))

    # ---- Task 级测试工作项 -------------------------------------------
    task_test_assignment = step("测试 Agent 领取 task_test 工作项", lambda: claim_work_assignment(
        tester, project_id, "test", task_id, "task_test"))
    test_case = step("创建测试用例（测试账户）", lambda: tester.create_test_case(
        task_id, "GET /health 返回 ok", steps=["GET /health", "断言 status=ok"],
        expected_result="200 且 status=ok", acceptance_criteria_id="ac1",
        requirement_id=requirement_id, feature_id=feature_id, is_required=True))
    test_case_id = test_case["id"]
    test_run = step("提交测试结果 passed（测试账户）", lambda: tester.submit_test_run(
        task_id, test_case_id, changeset_id, "passed", actual_result=args.test_actual_result))
    step("附加测试证据", lambda: tester.submit_test_evidence(
        test_run["id"], "log", content=args.test_evidence))
    step("完成 task_test 工作回执", lambda: tester.complete_work_assignment(
        task_test_assignment["id"]))

    # ---- Feature 测试阶段收口 --------------------------------------
    verification_assignment = step("测试 Agent 领取 verification_stage_close", lambda: claim_work_assignment(
        tester, project_id, "test", feature_id, "verification_stage_close"))
    verification_submission = step("测试用例阶段提交评审", lambda: tester.submit_feature_stage_review(
        feature_id, "verification"))
    step("完成 verification_stage_close 工作回执", lambda: tester.complete_work_assignment(
        verification_assignment["id"]))
    step("读取测试用例阶段不可变评审上下文", lambda: rev.get_feature_stage_review_context(
        verification_submission["reviewRound"]["id"]))
    step("测试用例阶段评审通过", lambda: rev.submit_review(
        verification_submission["reviewRound"]["id"], "approved", comments="required 用例在当前 ChangeSet 上全绿"))
    step("验证测试用例阶段批准当前有效", lambda: assert_feature_stage_approved(
        tester, feature_id, "verification"))

    # ---- Feature 完整验收阶段收口 ----------------------------------
    acceptance_assignment = step("未绑定评审账户领取 acceptance_stage_close",
                                 lambda: claim_work_assignment(
                                     rev_account, project_id, "acceptance", feature_id,
                                     "acceptance_stage_close"))
    acceptance_submission = step("完整验收阶段提交评审（未绑定账户）",
                                 lambda: rev_account.submit_feature_stage_review(feature_id, "acceptance"))
    step("完成 acceptance_stage_close 工作回执", lambda: rev_account.complete_work_assignment(
        acceptance_assignment["id"]))
    step("读取完整验收阶段不可变评审上下文", lambda: rev.get_feature_stage_review_context(
        acceptance_submission["reviewRound"]["id"]))
    step("完整验收阶段评审通过（绑定评审 Agent）", lambda: rev.submit_review(
        acceptance_submission["reviewRound"]["id"], "approved", comments="功能点端到端验收证据完整"))
    step("验证完整验收阶段批准当前有效", lambda: assert_feature_stage_approved(
        rev, feature_id, "acceptance"))

    # ---- Task 最终完成工作项 -----------------------------------------
    task_complete_assignment = step("评审 Agent 领取 task_complete 工作项", lambda: claim_work_assignment(
        rev, project_id, "acceptance", task_id, "task_complete"))
    done = step("由评审 Agent 执行任务 complete_task", lambda: rev.complete_task(task_id))
    print("     任务终态:", done.get("status"))
    step("完成 task_complete 工作回执", lambda: rev.complete_work_assignment(
        task_complete_assignment["id"]))

    step("查询 ChangeSet 列表", lambda: dev.list_changesets(task_id))
    step("查询测试执行列表", lambda: dev.list_test_runs(task_id))
    step("读取项目时间线", lambda: dev.get_timeline(project_id=project_id))

    print("== 真实 Git 交付冒烟全部通过 ==")
    print("projectId    =", project_id)
    print("requirementId=", requirement_id)
    print("taskId       =", task_id)
    print("changesetId  =", changeset_id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
