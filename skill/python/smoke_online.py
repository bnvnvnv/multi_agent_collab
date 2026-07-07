# -*- coding: utf-8 -*-
"""在线冒烟脚本：后端运行时手动执行，验证从注册账户到 complete_task 的完整交付链路。

用法::

    cd skill/python
    python smoke_online.py                       # 默认 http://localhost:3000/api/v1
    python smoke_online.py --base-url http://localhost:3000/api/v1
    python smoke_online.py --extended            # 附带 Phase 5 端点（环境领取/拆分建议等）

流程（Phase 1-4 已实现的端点）：
  注册两个账户 → 建项目（第二账户加为成员）→ 建仓库 → 建需求 → submit →
  approve（第二账户）→ 功能点 → 设计 → submit → approve（第二账户，契约随之 approved）→
  契约 freeze → 任务 → submit → approve（第二账户）→ claim → start →
  submit_changeset → 第二账户建用例 + test_run(passed) + review(approved) →
  complete_task → 打印每步结果。

Phase 5 相关步骤（context-package / next-actions / 拆分建议 / 测试环境 / timeline）
放在 --extended 开关下，端点未就绪时逐项提示而不影响退出码。

任一主流程步骤失败：打印响应明细并以非 0 退出码结束。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from collab_skill import CollabClient, CollabError, NotFoundError, SelfReviewForbiddenError  # noqa: E402

STEP = {"n": 0}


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


def optional_step(title, fn):
    """Phase 5 步骤：失败只提示，不影响退出码。"""
    STEP["n"] += 1
    label = "[%02d] %s" % (STEP["n"], title)
    try:
        result = fn()
        print("%s ... OK" % label)
        return result
    except NotFoundError:
        print("%s ... SKIP（Phase 5 端点未就绪，返回 404）" % label)
    except CollabError as exc:
        print("%s ... WARN code=%s message=%s" % (label, exc.code, exc))
    return None


def main():
    parser = argparse.ArgumentParser(description="collab_skill 在线冒烟测试")
    parser.add_argument("--base-url", default=os.environ.get("COLLAB_BASE_URL",
                                                             "http://localhost:3000/api/v1"))
    parser.add_argument("--extended", action="store_true",
                        help="附带 Phase 5 端点（环境领取/拆分建议/上下文包等）")
    args = parser.parse_args()
    base_url = args.base_url
    stamp = str(int(time.time()))

    print("== collab_skill 在线冒烟 ==")
    print("base_url =", base_url)

    # ---- 账户与客户端 --------------------------------------------------
    dev_reg = step("注册开发账户", lambda: CollabClient.create_account(
        base_url, "smoke-dev-%s" % stamp, initial_key_name="smoke"))
    rev_reg = step("注册评审账户", lambda: CollabClient.create_account(
        base_url, "smoke-reviewer-%s" % stamp, initial_key_name="smoke"))

    def extract(reg):
        acct = reg.get("account", reg)
        key_info = reg.get("apiKey", {})
        raw_key = key_info.get("rawKey") or key_info.get("plainKey") or reg.get("plainKey")
        return acct["id"], raw_key

    dev_account_id, dev_key = extract(dev_reg)
    rev_account_id, rev_key = extract(rev_reg)
    if not dev_key or not rev_key:
        print("注册响应中没有找到 rawKey/plainKey，无法继续")
        sys.exit(1)

    dev = CollabClient(base_url=base_url, api_key=dev_key,
                       agent_name="smoke-dev-agent", agent_role="developer", config={})
    rev = CollabClient(base_url=base_url, api_key=rev_key,
                       agent_name="smoke-review-agent", agent_role="reviewer", config={})

    step("鉴权自检 get_me（开发账户）", dev.get_me)

    # ---- 项目 / 成员 / 仓库 --------------------------------------------
    project = step("创建项目", lambda: dev.create_project(
        "smoke-project-%s" % stamp, "冒烟测试项目"))
    project_id = project["id"]
    step("把评审账户加入项目（reviewer）", lambda: dev.add_member(project_id, rev_account_id, "reviewer"))
    repo = step("登记仓库", lambda: dev.create_repository(
        project_id, "smoke-repo", "https://example.com/smoke/repo.git"))
    repository_id = repo["id"]

    # ---- 需求 -----------------------------------------------------------
    requirement = step("创建需求", lambda: dev.create_requirement(
        project_id, "冒烟需求：健康检查页", summary="展示服务健康状态",
        markdown="# 需求\n提供 /health 页面。\n\n## 验收标准\n- 返回 status=ok",
        structured_json={"acceptanceCriteria": [{"id": "ac1", "text": "返回 status=ok"}]},
        repository_ids=[repository_id]))
    requirement_id = requirement["id"]
    step("需求提交评审", lambda: dev.submit_requirement_for_review(requirement_id))
    step("需求批准（评审账户）", lambda: rev.approve_requirement(requirement_id, note="冒烟通过"))

    # ---- 功能点 / 设计 / 契约 -------------------------------------------
    feature = step("创建功能点", lambda: dev.create_feature(
        project_id, [requirement_id], "健康检查接口", summary="GET /health",
        markdown="## 功能点\nGET /health 返回 {status}"))
    feature_id = feature["id"]

    design = step("创建设计文档", lambda: dev.create_design_doc(
        project_id, [feature_id], "健康检查设计", summary="单接口设计",
        markdown="## 设计\nGET /health -> 200 {status:'ok'}"))
    design_id = design["id"]
    contract = step("创建 API 契约", lambda: dev.create_contract(
        project_id, design_id, "api", "GET /health",
        schema_json={"method": "GET", "path": "/health", "response": {"status": "ok"}}))
    contract_id = contract["id"]
    step("设计提交评审", lambda: dev.submit_design_for_review(design_id))
    step("设计批准（评审账户，契约随之 approved）", lambda: rev.approve_design(design_id))
    step("冻结契约", lambda: dev.freeze_contract(contract_id))

    # ---- 任务 -----------------------------------------------------------
    task = step("创建任务契约", lambda: dev.create_task(
        project_id, [requirement_id], [feature_id], [design_id],
        title="实现 GET /health", goal="实现健康检查接口并通过验收",
        boundary={"inScope": ["src/health.py"], "outOfScope": ["其他模块"]},
        impact_areas=[{"areaType": "api", "areaKey": "GET /health", "changeType": "create"}],
        completion_criteria=["GET /health 返回 200 与 status=ok"],
        contract_links=[{"contractId": contract_id}],
        test_requirements=["调用 /health 校验响应"]))
    task_id = task["id"]
    step("任务提交评审", lambda: dev.submit_task_for_review(task_id))
    step("任务批准（评审账户，进入 ready）", lambda: rev.approve_task(task_id))

    claim = step("领取任务 claim_task", lambda: dev.claim_task(task_id, lease_minutes=30))
    context_snapshot_id = claim.get("contextSnapshotId")
    step("开始开发 start_task", lambda: dev.start_task(task_id))
    step("租约心跳 heartbeat_lease", lambda: dev.heartbeat_lease(task_id))

    changeset = step("提交 ChangeSet", lambda: dev.submit_changeset(
        task_id, context_snapshot_id, repository_id, "feat/health-%s" % stamp,
        commits=[{"sha": "deadbeef%s" % stamp[-6:], "message": "feat: add /health"}],
        diff_summary="新增 /health 接口",
        changed_files=["src/health.py"],
        changed_areas=["api:GET /health"],
        ci_status="passed"))
    changeset_id = changeset["id"]

    # ---- 护栏验证：不得评审自己提交的 ChangeSet ---------------------------
    def _self_review_guard():
        try:
            dev.submit_review("changeset", changeset_id, 1, "approved", comments="自评应被拒绝")
        except SelfReviewForbiddenError as exc:
            return {"id": changeset_id, "status": "guarded(%s)" % exc.code}
        raise CollabError("服务端未拦截自评（预期 SELF_REVIEW_FORBIDDEN）")

    step("自评护栏（开发账户评审自己的 ChangeSet 应被拒绝）", _self_review_guard)

    # ---- 测试 + 评审（必须由第二账户执行，避免 SELF_REVIEW_FORBIDDEN）----
    test_case = step("创建测试用例（评审账户）", lambda: rev.create_test_case(
        task_id, "GET /health 返回 ok", steps=["GET /health", "断言 status=ok"],
        expected_result="200 且 status=ok", acceptance_criteria_id="ac1"))
    test_case_id = test_case["id"]
    test_run = step("提交测试结果 passed（评审账户）", lambda: rev.submit_test_run(
        task_id, test_case_id, changeset_id, "passed", actual_result="200 status=ok"))
    step("附加测试证据", lambda: rev.submit_test_evidence(
        test_run["id"], "log", content="curl /health -> 200 {\"status\":\"ok\"}"))
    step("提交 ChangeSet 评审 approved（评审账户）", lambda: rev.submit_review(
        "changeset", changeset_id, 1, "approved", comments="冒烟评审通过"))

    # ---- 完成 -----------------------------------------------------------
    done = step("完成任务 complete_task", lambda: dev.complete_task(task_id))
    print("     任务终态:", done.get("status"))

    step("查询 ChangeSet 列表", lambda: dev.list_changesets(task_id))
    step("查询测试执行列表", lambda: dev.list_test_runs(task_id))

    # ---- Phase 5 扩展步骤 ------------------------------------------------
    if args.extended:
        print("-- extended（Phase 5 端点，未就绪则 SKIP）--")
        optional_step("需求上下文 get_requirement_context",
                      lambda: dev.get_requirement_context(requirement_id))
        optional_step("任务上下文包 get_context_package",
                      lambda: dev.get_context_package(task_id))
        optional_step("下一步建议 get_next_actions",
                      lambda: dev.get_next_actions(project_id=project_id, task_id=task_id))
        optional_step("拆分建议 get_split_suggestions",
                      lambda: dev.get_split_suggestions(design_id, strategy="auto"))
        optional_step("复杂度评估 assess_complexity",
                      lambda: dev.assess_complexity("实现健康检查接口",
                                                    impact_areas=[{"areaType": "api",
                                                                   "areaKey": "GET /health",
                                                                   "changeType": "create"}]))
        optional_step("任务模板库 get_task_templates", dev.get_task_templates)
        optional_step("推荐任务 get_recommended_tasks",
                      lambda: dev.get_recommended_tasks(project_id))
        optional_step("操作时间线 get_timeline",
                      lambda: dev.get_timeline(project_id=project_id))

        env_holder = {}

        def _claim_env():
            env_holder["env"] = rev.claim_test_environment(task_id, test_case_id=test_case_id,
                                                           lease_duration=600)
            return env_holder["env"]

        optional_step("领取测试环境 claim_test_environment", _claim_env)
        env = env_holder.get("env") or {}
        env_id = env.get("environmentId")
        if env_id:
            optional_step("一次性获取环境凭证 get_environment_credentials",
                          lambda: rev.get_environment_credentials(env_id))
            optional_step("环境租约心跳 heartbeat_test_environment",
                          lambda: rev.heartbeat_test_environment(env_id))
            optional_step("释放测试环境 release_test_environment",
                          lambda: rev.release_test_environment(env_id))

    print("== 冒烟全部通过 ==")
    print("projectId    =", project_id)
    print("requirementId=", requirement_id)
    print("taskId       =", task_id)
    print("changesetId  =", changeset_id)
    return 0


if __name__ == "__main__":
    sys.exit(main())
