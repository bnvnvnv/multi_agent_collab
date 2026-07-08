# -*- coding: utf-8 -*-
"""CollabClient：多 Agent 协作开发系统的 Python 客户端（纯标准库，零第三方依赖）。

方法清单真源：docs/spec/05_agent_skill/SKILL.md §6 方法映射表；
请求头/异常映射/重试/分页规范：docs/spec/05_agent_skill/02_AGENT_API_CLIENT_SPEC.md；
端点字段（camelCase）：docs/spec/03_backend/05_OPENAPI.yaml。

请求形态（02 §3）：每个请求自动携带::

    Authorization: Bearer <apiKey>
    X-Agent-Name / X-Agent-Role / X-Agent-Version
    X-Request-Id（每次请求生成）
    Idempotency-Key（写操作自动生成，可显式传入；重试复用同一个 key）

响应兼容两种形态：后端当前实现直接返回资源 JSON；OpenAPI 信封
``{success, data, ...}`` 会自动解包返回 ``data``。
非 2xx 响应按错误码映射抛 :mod:`collab_skill.errors` 中的异常。

安全约定：API Key 只出现在 Authorization 头，绝不进入 URL、请求体、日志与异常消息
（脱敏为 ``mac_***``）。
"""

from __future__ import annotations

import json
import logging
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from .config import DEFAULT_CONFIG, load_config
from .errors import CollabError, error_from_response, mask_secrets

__all__ = ["CollabClient"]

logger = logging.getLogger("collab_skill")

#: 幂等可重试的 HTTP 状态（02 §8：网络超时、502、503、504 可重试）
_RETRYABLE_STATUSES = frozenset({502, 503, 504})
#: 需要自动附带 Idempotency-Key 的方法（创建/提交类）
_WRITE_METHODS = frozenset({"POST", "PATCH", "PUT"})


def _clean_query(query):
    """去掉值为 None 的查询参数；bool 转 true/false。"""
    cleaned = {}
    for key, value in (query or {}).items():
        if value is None:
            continue
        if isinstance(value, bool):
            value = "true" if value else "false"
        cleaned[key] = value
    return cleaned


def _clean_body(body):
    """去掉值为 None 的顶层字段（保持请求体精简，交由服务端取默认值）。"""
    return {k: v for k, v in body.items() if v is not None}


#: 绕过系统代理的 opener：对 localhost 后端，环境代理（HTTP_PROXY 等）常会拦截并返回 502
_direct_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

_LOOPBACK_HOSTS = ("localhost", "127.0.0.1", "::1", "[::1]")


def _pick_opener(url):
    """loopback 地址直连（忽略环境代理），其余走默认 urlopen。"""
    try:
        host = urllib.parse.urlsplit(url).hostname or ""
    except ValueError:
        host = ""
    if host.lower() in _LOOPBACK_HOSTS:
        return _direct_opener.open
    return urllib.request.urlopen


def _normalize_commits(commits):
    """commits 允许传 sha 字符串列表或 {sha, message, authorName, committedAt} 字典列表。"""
    normalized = []
    for item in commits or []:
        if isinstance(item, str):
            normalized.append({"sha": item})
        else:
            normalized.append(item)
    return normalized


class CollabClient(object):
    """多 Agent 协作系统 API 客户端。

    :param base_url: API 根地址，如 ``http://localhost:3000/api/v1``。
    :param api_key: API Key（仅通过 Authorization: Bearer 头发送）。
    :param agent_name: Agent 展示名（X-Agent-Name 头）。
    :param agent_role: Agent 角色（X-Agent-Role 头），如 developer/tester/reviewer。
    :param agent_version: Agent 版本（X-Agent-Version 头）。
    :param timeout_ms: 请求超时毫秒数。
    :param config: 直接传入配置 dict（跳过配置文件/环境变量加载）。
    :param config_path: 配置文件路径（缺省按 config.load_config 的搜索顺序）。

    未显式传入的参数依次从 环境变量 > 配置文件 > 默认值 读取。
    """

    def __init__(
        self,
        base_url=None,
        api_key=None,
        agent_name=None,
        agent_role=None,
        agent_version=None,
        timeout_ms=None,
        config=None,
        config_path=None,
        max_attempts=None,
        backoff_ms=None,
    ):
        if config is not None:
            cfg = dict(DEFAULT_CONFIG)
            for key, value in config.items():
                cfg[key] = value
        else:
            cfg = load_config(config_path)
        retry_cfg = cfg.get("retry") or {}
        self.base_url = (base_url or cfg.get("baseUrl") or "").rstrip("/")
        self.api_key = api_key or cfg.get("apiKey")
        self.agent_name = agent_name or cfg.get("agentName")
        self.agent_role = agent_role or cfg.get("agentRole")
        self.agent_version = agent_version or cfg.get("agentVersion")
        self.timeout_ms = int(timeout_ms or cfg.get("timeoutMs") or 30000)
        self.max_attempts = int(max_attempts or retry_cfg.get("maxAttempts") or 3)
        self.backoff_ms = int(backoff_ms or retry_cfg.get("backoffMs") or 500)
        self.default_project_id = cfg.get("defaultProjectId")
        self.default_repository_id = cfg.get("defaultRepositoryId")
        self.polling_config = cfg.get("polling") or {}
        # 可注入点（测试用）：HTTP opener 与 sleep（loopback 后端自动绕过系统代理）
        self._opener = _pick_opener(self.base_url)
        self._sleep = time.sleep

    def __repr__(self):
        return "CollabClient(base_url=%r, agent_name=%r, agent_role=%r, api_key=%r)" % (
            self.base_url,
            self.agent_name,
            self.agent_role,
            mask_secrets(self.api_key or "", (self.api_key,)) or None,
        )

    # ------------------------------------------------------------------
    # 底层请求
    # ------------------------------------------------------------------

    def request(self, method, path, body=None, query=None, idempotency_key=None):
        """统一请求入口（SKILL.md §4 HTTP 调用形态）。

        :param method: HTTP 方法（GET/POST/PATCH/DELETE）。
        :param path: 相对路径，如 ``/tasks/{id}/claim``。
        :param body: JSON 请求体 dict（None 值字段自动剔除）。
        :param query: 查询参数 dict（None 值自动剔除，bool 转 true/false）。
        :param idempotency_key: 幂等键；写操作缺省自动生成 uuid4，重试期间复用。
        :returns: 解析后的 JSON（信封形态自动解包 data）。
        :raises CollabError: 及其子类（见 errors.py 映射表）。
        """
        if not self.api_key:
            raise CollabError("缺少 API Key：请通过构造参数、COLLAB_API_KEY 或 config.json 配置")
        headers = self._build_headers()
        if method.upper() in _WRITE_METHODS:
            headers["Idempotency-Key"] = idempotency_key or str(uuid.uuid4())
        elif idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        return self._do_request(method.upper(), path, body, query, headers, auth=True)

    def _build_headers(self):
        headers = {
            "Authorization": "Bearer %s" % self.api_key,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "X-Request-Id": str(uuid.uuid4()),
        }
        if self.agent_name:
            headers["X-Agent-Name"] = self.agent_name
        if self.agent_role:
            headers["X-Agent-Role"] = self.agent_role
        if self.agent_version:
            headers["X-Agent-Version"] = self.agent_version
        return headers

    def _build_url(self, path, query=None):
        url = self.base_url + "/" + path.lstrip("/")
        cleaned = _clean_query(query)
        if cleaned:
            url += "?" + urllib.parse.urlencode(cleaned)
        return url

    def _do_request(self, method, path, body, query, headers, auth=True):
        url = self._build_url(path, query)
        data = None
        if body is not None:
            data = json.dumps(_clean_body(body), ensure_ascii=False).encode("utf-8")
        secrets = (self.api_key,) if auth else ()
        last_error = None
        for attempt in range(1, self.max_attempts + 1):
            req = urllib.request.Request(url, data=data, method=method)
            for name, value in headers.items():
                req.add_header(name, value)
            try:
                resp = self._opener(req, timeout=self.timeout_ms / 1000.0)
                try:
                    raw = resp.read()
                finally:
                    close = getattr(resp, "close", None)
                    if callable(close):
                        close()
                logger.info(
                    "%s %s -> ok requestId=%s", method, path, headers.get("X-Request-Id")
                )
                return self._parse_success(raw)
            except urllib.error.HTTPError as exc:
                payload, text = self._read_error_body(exc)
                if exc.code in _RETRYABLE_STATUSES and attempt < self.max_attempts:
                    logger.warning(
                        "%s %s -> %s，第 %s 次重试（Idempotency-Key 复用）",
                        method, path, exc.code, attempt,
                    )
                    self._sleep(self.backoff_ms / 1000.0 * attempt)
                    continue
                error = error_from_response(
                    exc.code, payload, fallback_message=mask_secrets(text, secrets), secrets=secrets
                )
                logger.info(
                    "%s %s -> %s code=%s requestId=%s",
                    method, path, exc.code, error.code, headers.get("X-Request-Id"),
                )
                raise error
            except urllib.error.URLError as exc:
                last_error = exc
                if attempt < self.max_attempts:
                    logger.warning("%s %s 网络错误，第 %s 次重试", method, path, attempt)
                    self._sleep(self.backoff_ms / 1000.0 * attempt)
                    continue
                raise CollabError(
                    "网络错误: %s" % mask_secrets(getattr(exc, "reason", exc), secrets)
                )
        raise CollabError("请求失败: %s" % mask_secrets(last_error, secrets))  # pragma: no cover

    @staticmethod
    def _parse_success(raw):
        if not raw:
            return None
        text = raw.decode("utf-8", errors="replace")
        try:
            payload = json.loads(text)
        except ValueError:
            return text
        # OpenAPI 统一信封 {success, data} 自动解包；后端当前实现直接返回资源 JSON
        if isinstance(payload, dict) and payload.get("success") is True and "data" in payload:
            return payload["data"]
        return payload

    @staticmethod
    def _read_error_body(exc):
        try:
            raw = exc.read()
        except Exception:  # pragma: no cover - HTTPError.read 极少失败
            raw = b""
        text = raw.decode("utf-8", errors="replace") if raw else ""
        try:
            payload = json.loads(text) if text else {}
        except ValueError:
            payload = {}
        return payload, text or ("HTTP %s" % exc.code)

    # 便捷方法
    def get(self, path, query=None):
        """GET 请求。"""
        return self.request("GET", path, query=query)

    def post(self, path, body=None, query=None, idempotency_key=None):
        """POST 请求（自动携带 Idempotency-Key）。"""
        return self.request("POST", path, body=body, query=query, idempotency_key=idempotency_key)

    def patch(self, path, body=None, idempotency_key=None):
        """PATCH 请求（自动携带 Idempotency-Key）。"""
        return self.request("PATCH", path, body=body, idempotency_key=idempotency_key)

    def delete(self, path):
        """DELETE 请求。"""
        return self.request("DELETE", path)

    # ------------------------------------------------------------------
    # 账户与 API Key（05_OPENAPI Accounts/ApiKeys）
    # ------------------------------------------------------------------

    @staticmethod
    def create_account(base_url, display_name, email=None, initial_key_name="default", timeout_ms=30000):
        """注册账户（``POST /accounts``，无需鉴权的引导端点）。

        何时调用：首次接入系统、还没有 API Key 时。响应包含初始 API Key 明文
        （字段 ``apiKey.rawKey``，OpenAPI 里叫 ``plainKey``），仅此一次返回，请立即保存。
        """
        url = base_url.rstrip("/") + "/accounts"
        body = {"displayName": display_name}
        if email:
            body["email"] = email
        if initial_key_name:
            body["initialKeyName"] = initial_key_name
        req = urllib.request.Request(
            url, data=json.dumps(body, ensure_ascii=False).encode("utf-8"), method="POST"
        )
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "application/json")
        req.add_header("Idempotency-Key", str(uuid.uuid4()))
        opener = _pick_opener(url)
        try:
            resp = opener(req, timeout=timeout_ms / 1000.0)
            try:
                raw = resp.read()
            finally:
                resp.close()
            return CollabClient._parse_success(raw)
        except urllib.error.HTTPError as exc:
            payload, text = CollabClient._read_error_body(exc)
            raise error_from_response(exc.code, payload, fallback_message=mask_secrets(text))
        except urllib.error.URLError as exc:
            raise CollabError("网络错误: %s" % mask_secrets(getattr(exc, "reason", exc)))

    def get_me(self):
        """获取当前账户（``GET /accounts/me``）。何时调用：启动时确认鉴权与身份。"""
        return self.get("/accounts/me")

    def create_api_key(self, name, scopes=None, expires_at=None):
        """创建 API Key（``POST /api-keys``）。明文 key 仅创建时返回一次（rawKey/plainKey）。"""
        return self.post("/api-keys", {"name": name, "scopes": scopes, "expiresAt": expires_at})

    def list_api_keys(self, page=1, page_size=20):
        """列出当前账户 API Key（``GET /api-keys``，不含裸 key）。"""
        return self.get("/api-keys", {"page": page, "pageSize": page_size})

    def revoke_api_key(self, api_key_id):
        """吊销 API Key（``DELETE /api-keys/{apiKeyId}``）。"""
        return self.delete("/api-keys/%s" % api_key_id)

    # ------------------------------------------------------------------
    # 项目和仓库（SKILL.md §6.1）
    # ------------------------------------------------------------------

    def list_projects(self, page=1, page_size=20):
        """``GET /projects``。何时调用：启动时确认可访问的项目（SKILL §6.1）。"""
        return self.get("/projects", {"page": page, "pageSize": page_size})

    def create_project(self, name, description=None):
        """``POST /projects``。何时调用：初始化新项目（SKILL §6.1）。"""
        return self.post("/projects", {"name": name, "description": description})

    def list_members(self, project_id, page=1, page_size=20):
        """``GET /projects/{projectId}/members``。何时调用：查看项目成员与角色。"""
        return self.get("/projects/%s/members" % project_id, {"page": page, "pageSize": page_size})

    def add_member(self, project_id, account_id, role="developer"):
        """``POST /projects/{projectId}/members``。何时调用：把评审/测试账户加入项目。

        role 取值（后端实现）：owner/maintainer/developer/reviewer/tester/viewer。
        """
        return self.post("/projects/%s/members" % project_id, {"accountId": account_id, "role": role})

    def remove_member(self, project_id, account_id):
        """``DELETE /projects/{projectId}/members/{accountId}``。何时调用：移除项目成员。"""
        return self.delete("/projects/%s/members/%s" % (project_id, account_id))

    def list_repositories(self, project_id, page=1, page_size=20):
        """``GET /repositories?projectId=``。何时调用：提交 ChangeSet 前确认 repository_id（SKILL §6.1）。"""
        return self.get("/repositories", {"projectId": project_id, "page": page, "pageSize": page_size})

    def create_repository(self, project_id, name, git_url, default_branch="main", description=None):
        """``POST /repositories``。何时调用：登记新代码仓库（SKILL §6.1）。"""
        return self.post(
            "/repositories",
            {
                "projectId": project_id,
                "name": name,
                "gitUrl": git_url,
                "defaultBranch": default_branch,
                "description": description,
            },
        )

    # ------------------------------------------------------------------
    # 需求（SKILL.md §6.2）
    # ------------------------------------------------------------------

    def create_requirement(self, project_id, title, summary=None, markdown="", structured_json=None, repository_ids=None):
        """``POST /requirements``。何时调用：用户确认需求后上传（SKILL §6.2，通用规则 2）。"""
        return self.post(
            "/requirements",
            {
                "projectId": project_id,
                "title": title,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
                "repositoryIds": repository_ids,
            },
        )

    def get_requirement(self, requirement_id):
        """``GET /requirements/{id}``。何时调用：读取单个需求（SKILL §6.2）。"""
        return self.get("/requirements/%s" % requirement_id)

    def list_requirements(self, project_id, status=None, page=1, page_size=20):
        """``GET /requirements``。何时调用：查询项目需求列表（SKILL §6.2）。"""
        return self.get(
            "/requirements",
            {"projectId": project_id, "status": status, "page": page, "pageSize": page_size},
        )

    def update_requirement(self, requirement_id, version, title=None, summary=None, markdown=None,
                           structured_json=None, priority=None, repository_ids=None):
        """``PATCH /requirements/{id}``。何时调用：带 version 乐观锁更新需求（SKILL §6.2，版本协议）。"""
        return self.patch(
            "/requirements/%s" % requirement_id,
            {
                "version": version,
                "title": title,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
                "priority": priority,
                "repositoryIds": repository_ids,
            },
        )

    def submit_requirement_for_review(self, requirement_id):
        """``POST /requirements/{id}/submit-review``。何时调用：需求编写完成后进入评审状态（SKILL §6.2）。"""
        return self.post("/requirements/%s/submit-review" % requirement_id)

    def approve_requirement(self, requirement_id, note=None):
        """``POST /requirements/{id}/approve``。何时调用：评审人批准需求（不得批准自己提交的需求）。"""
        return self.post("/requirements/%s/approve" % requirement_id, {"note": note} if note else {})

    def get_requirement_context(self, requirement_id):
        """``GET /agent/requirements/{requirementId}/context``。何时调用：编写设计前拉取需求完整上下文（SKILL §6.2，通用规则 3）。"""
        return self.get("/agent/requirements/%s/context" % requirement_id)

    # ------------------------------------------------------------------
    # 功能点（SKILL.md §6.3）
    # ------------------------------------------------------------------

    def create_feature(self, project_id, requirement_ids, title, summary=None, markdown="",
                       structured_json=None, acceptance_criteria_ids=None):
        """``POST /features``。何时调用：需求确认后拆分功能点（SKILL §6.3）。"""
        return self.post(
            "/features",
            {
                "projectId": project_id,
                "requirementIds": requirement_ids,
                "title": title,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
                "acceptanceCriteriaIds": acceptance_criteria_ids,
            },
        )

    def list_features(self, project_id, requirement_id=None, status=None, page=1, page_size=20):
        """``GET /features``。何时调用：查询功能点列表（SKILL §6.3）。"""
        return self.get(
            "/features",
            {
                "projectId": project_id,
                "requirementId": requirement_id,
                "status": status,
                "page": page,
                "pageSize": page_size,
            },
        )

    def get_feature(self, feature_id):
        """``GET /features/{id}``。何时调用：读取单个功能点（SKILL §6.3）。"""
        return self.get("/features/%s" % feature_id)

    def update_feature(self, feature_id, version, title=None, summary=None, markdown=None, structured_json=None):
        """``PATCH /features/{id}``。何时调用：带 version 乐观锁更新功能点（SKILL §6.3）。"""
        return self.patch(
            "/features/%s" % feature_id,
            {
                "version": version,
                "title": title,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
            },
        )

    # ------------------------------------------------------------------
    # 设计和契约（SKILL.md §6.4）
    # ------------------------------------------------------------------

    def create_design_doc(self, project_id, feature_ids, title, summary=None, markdown="", structured_json=None):
        """``POST /design-docs``。何时调用：设计完成后上传（SKILL §6.4；先 get_requirement_context）。"""
        return self.post(
            "/design-docs",
            {
                "projectId": project_id,
                "featureIds": feature_ids,
                "title": title,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
            },
        )

    def list_design_docs(self, project_id, status=None, feature_id=None, page=1, page_size=20):
        """``GET /design-docs``。何时调用：查询设计文档列表（SKILL §6.4）。"""
        return self.get(
            "/design-docs",
            {
                "projectId": project_id,
                "status": status,
                "featureId": feature_id,
                "page": page,
                "pageSize": page_size,
            },
        )

    def get_design_doc(self, design_doc_id):
        """``GET /design-docs/{id}``。何时调用：读取单个设计文档（SKILL §6.4）。"""
        return self.get("/design-docs/%s" % design_doc_id)

    def update_design_doc(self, design_doc_id, version, title=None, summary=None, markdown=None, structured_json=None):
        """``PATCH /design-docs/{id}``。何时调用：带 version 更新设计（frozen 状态需走 Change Request）。"""
        return self.patch(
            "/design-docs/%s" % design_doc_id,
            {
                "version": version,
                "title": title,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
            },
        )

    def submit_design_for_review(self, design_doc_id):
        """``POST /design-docs/{id}/submit-review``。何时调用：设计完成后进入评审状态（SKILL §6.4）。"""
        return self.post("/design-docs/%s/submit-review" % design_doc_id)

    def approve_design(self, design_doc_id, note=None):
        """``POST /design-docs/{id}/approve``。何时调用：评审人批准设计；关联契约随之进入 approved（SKILL §6.4）。"""
        return self.post("/design-docs/%s/approve" % design_doc_id, {"note": note} if note else {})

    def create_contract(self, project_id, design_doc_id, contract_type, name, schema_json, markdown=""):
        """``POST /contracts``。何时调用：设计中定义 API/Data/Page/Job 契约（SKILL §6.4）。

        contract_type 取值：api/data/page/job/integration。
        """
        return self.post(
            "/contracts",
            {
                "projectId": project_id,
                "designDocId": design_doc_id,
                "contractType": contract_type,
                "name": name,
                "schemaJson": schema_json,
                "markdown": markdown,
            },
        )

    def list_contracts(self, project_id, status=None, contract_type=None, design_doc_id=None, page=1, page_size=20):
        """``GET /contracts``。何时调用：查询契约列表（开发前读取 frozen contracts）。"""
        return self.get(
            "/contracts",
            {
                "projectId": project_id,
                "status": status,
                "contractType": contract_type,
                "designDocId": design_doc_id,
                "page": page,
                "pageSize": page_size,
            },
        )

    def get_contract(self, contract_id):
        """``GET /contracts/{id}``。何时调用：读取单个契约（SKILL §6.4）。"""
        return self.get("/contracts/%s" % contract_id)

    def freeze_contract(self, contract_id):
        """``POST /contracts/{id}/freeze``。何时调用：设计评审通过后冻结契约（SKILL §6.4）。"""
        return self.post("/contracts/%s/freeze" % contract_id)

    # ------------------------------------------------------------------
    # 任务（SKILL.md §6.5）
    # ------------------------------------------------------------------

    def create_task(self, project_id, requirement_ids, feature_ids, design_doc_ids, title, goal,
                    boundary, impact_areas, completion_criteria, summary=None, markdown="",
                    structured_json=None, contract_links=None, dependencies=None,
                    test_requirements=None, deliverables=None, priority=None):
        """``POST /tasks``。何时调用：基于冻结契约拆分任务（SKILL §6.5，通用规则 5）。

        任务契约必填：goal、boundary（{inScope, outOfScope}）、impact_areas
        （[{areaType, areaKey, changeType}]）、completion_criteria、feature_ids。
        """
        return self.post(
            "/tasks",
            {
                "projectId": project_id,
                "requirementIds": requirement_ids,
                "featureIds": feature_ids,
                "designDocIds": design_doc_ids,
                "title": title,
                "goal": goal,
                "boundary": boundary,
                "impactAreas": impact_areas,
                "completionCriteria": completion_criteria,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
                "contractLinks": contract_links,
                "dependencies": dependencies,
                "testRequirements": test_requirements,
                "deliverables": deliverables,
                "priority": priority,
            },
        )

    def update_task(self, task_id, version, title=None, summary=None, markdown=None, structured_json=None,
                    goal=None, boundary=None, completion_criteria=None, test_requirements=None,
                    deliverables=None, priority=None, change_summary=None):
        """``PATCH /tasks/{id}``。何时调用：带 version 更新任务契约（仅 draft/changes_requested 可编辑）。"""
        return self.patch(
            "/tasks/%s" % task_id,
            {
                "version": version,
                "title": title,
                "summary": summary,
                "markdown": markdown,
                "structuredJson": structured_json,
                "goal": goal,
                "boundary": boundary,
                "completionCriteria": completion_criteria,
                "testRequirements": test_requirements,
                "deliverables": deliverables,
                "priority": priority,
                "changeSummary": change_summary,
            },
        )

    def list_tasks(self, project_id, status=None, requirement_id=None, feature_id=None, page=1, page_size=20):
        """``GET /tasks``。何时调用：按项目/状态/需求/功能点查询任务。"""
        return self.get(
            "/tasks",
            {
                "projectId": project_id,
                "status": status,
                "requirementId": requirement_id,
                "featureId": feature_id,
                "page": page,
                "pageSize": page_size,
            },
        )

    def list_claimable_tasks(self, project_id, page=1, page_size=20):
        """``GET /tasks?status=ready``。何时调用：开发 Agent 找可领取任务（SKILL §6.5）。"""
        return self.list_tasks(project_id, status="ready", page=page, page_size=page_size)

    # 别名：任务描述中出现的 get_claimable_tasks
    get_claimable_tasks = list_claimable_tasks

    def get_recommended_tasks(self, project_id, page=1, page_size=20):
        """``GET /agent/recommended-tasks``。何时调用：按技能/复杂度匹配推荐可领取任务（Phase 5 端点）。"""
        return self.get(
            "/agent/recommended-tasks",
            {"projectId": project_id, "page": page, "pageSize": page_size},
        )

    def submit_task_for_review(self, task_id):
        """``POST /tasks/{id}/submit-review``。何时调用：任务定义完成后进入评审状态（SKILL §6.5）。"""
        return self.post("/tasks/%s/submit-review" % task_id)

    def approve_task(self, task_id, note=None):
        """``POST /tasks/{id}/approve``。何时调用：评审人批准任务，任务进入 ready（SKILL §6.5）。"""
        return self.post("/tasks/%s/approve" % task_id, {"note": note} if note else {})

    def add_task_dependency(self, task_id, depends_on_task_id, dependency_type="blocks", description=None):
        """``POST /tasks/{id}/dependencies``。何时调用：声明任务依赖（blocks/prefers/shares_resource/data_flow）。"""
        return self.post(
            "/tasks/%s/dependencies" % task_id,
            {
                "dependsOnTaskId": depends_on_task_id,
                "dependencyType": dependency_type,
                "description": description,
            },
        )

    def claim_task(self, task_id, lease_minutes=120, note=None):
        """``POST /tasks/{id}/claim``。何时调用：开发前领取任务并获得租约（SKILL §6.5，通用规则 6）。

        响应含 leaseId 与 contextSnapshotId（submit_changeset 必须回传）。
        已被他人领取时抛 TaskAlreadyClaimedError——换任务，不得强抢。
        """
        return self.post("/tasks/%s/claim" % task_id, {"leaseMinutes": lease_minutes, "note": note})

    def start_task(self, task_id):
        """``POST /tasks/{id}/start``。何时调用：开始开发（claimed → in_progress，SKILL §6.5）。"""
        return self.post("/tasks/%s/start" % task_id)

    def heartbeat_lease(self, task_id, lease_minutes=120):
        """``POST /tasks/{id}/lease/heartbeat``。何时调用：长任务每 30 分钟续租，防止租约过期（SKILL §6.5，租约协议）。"""
        return self.post("/tasks/%s/lease/heartbeat" % task_id, {"leaseMinutes": lease_minutes})

    def release_task(self, task_id, reason=None):
        """``POST /tasks/{id}/release``。何时调用：主动放弃任务，任务回 ready（不要静默弃置）。"""
        return self.post("/tasks/%s/release" % task_id, {"reason": reason} if reason else {})

    def reopen_task(self, task_id, reason):
        """``POST /tasks/{id}/reopen``。何时调用：重开已完成任务（done → ready，需重新 claim）。"""
        return self.post("/tasks/%s/reopen" % task_id, {"reason": reason})

    def unblock_task(self, task_id, note=None):
        """``POST /tasks/{id}/unblock``。何时调用：阻塞原因已消除（依赖完成 / 升级 Issue 已了结）后
        解除 blocked，任务恢复到被阻塞前的状态（RESTORE_PREVIOUS）。

        blocked 状态没有其他出口：不调本方法任务会永远停在 blocked。
        """
        return self.post("/tasks/%s/unblock" % task_id, {"note": note} if note else {})

    def refresh_context(self, task_id, note=None):
        """``POST /tasks/{id}/context/refresh``。何时调用：任务被标记 context_stale
        （上游需求/设计/契约变更）后，确认过新上下文再调用——生成新 ContextSnapshot
        并把任务恢复到过期前的状态。

        注意：这是 CONTEXT_STALE 的唯一自助恢复出口。重新 get_context_package 只会
        刷新快照内容，**不会**恢复任务状态；正确顺序是
        get_context_package（读新上下文）→ refresh_context（确认并恢复）→ 继续开发/提交。
        """
        return self.post("/tasks/%s/context/refresh" % task_id, {"note": note} if note else {})

    # ------------------------------------------------------------------
    # CI 集成（09_CI_INTEGRATION：独立 Runner 身份的机器验证门）
    # ------------------------------------------------------------------

    def set_project_ci_config(self, project_id, ci_required):
        """``POST /projects/{id}/ci-config``。何时调用：项目管理员开关 CI 验证门（默认关闭）。

        开启后：提交 ChangeSet → 任务停在 ci_running 等待 CI Runner 回报；
        完成裁决多一条 ci_passed。关闭即降级为既有流程（Runner 宕机时的逃生口）。
        """
        return self.post("/projects/%s/ci-config" % project_id, {"ciRequired": ci_required})

    def get_pending_ci_jobs(self, project_id):
        """``GET /ci/pending``。何时调用：CI Runner 轮询待验证队列（ci_running 任务的活跃 ChangeSet）。"""
        return self.get("/ci/pending", {"projectId": project_id})

    def report_ci_result(
        self, changeset_id, status, commit_sha,
        run_url=None, report_hash=None, summary=None, logs=None, checks=None, severity=None,
    ):
        """``POST /changesets/{id}/ci-runs``。何时调用：CI Runner 执行完构建/测试后回报结果。

        status：running（宣告开跑）/ passed（任务越过 CI 门进入评审）/
        failed（任务回 in_progress 并自动创建 Issue，severity 默认 high）。

        执行绑定（必填 commit_sha）：Runner 必须按 get_pending_ci_jobs 返回的 commitShas
        之一 checkout 执行，并在此回报同一 sha——服务端校验 sha 属于该 ChangeSet 声明的
        提交集合，不匹配返回 409 CI_COMMIT_MISMATCH。切勿按分支最新代码跑（分支可能已前进）。
        护栏：不得回报自己提交的 ChangeSet（SELF_REVIEW_FORBIDDEN）——CI Runner
        必须是独立身份（专用账户/Key），不复用开发 Agent 的凭证。
        建议带 run_url（外部系统可核对）与 report_hash（报告防篡改锚点）。
        """
        return self.post(
            "/changesets/%s/ci-runs" % changeset_id,
            {
                "status": status,
                "commitSha": commit_sha,
                "runUrl": run_url,
                "reportHash": report_hash,
                "summary": summary,
                "logs": logs,
                "checks": checks,
                "severity": severity,
            },
        )

    def get_task(self, task_id):
        """``GET /tasks/{id}``。何时调用：读取任务当前状态和版本（SKILL §6.5）。"""
        return self.get("/tasks/%s" % task_id)

    def complete_task(self, task_id):
        """``POST /tasks/{id}/complete``。何时调用：所有检查通过后请求服务端判定完成（通用规则 13）。

        未满足条件时抛 InvalidStateError，details.missingConditions 列出缺口。
        """
        return self.post("/tasks/%s/complete" % task_id)

    def get_context_package(self, task_id):
        """``GET /agent/tasks/{taskId}/context-package``。何时调用：开发/测试/评审前拉取任务上下文包（通用规则 7）。"""
        return self.get("/agent/tasks/%s/context-package" % task_id)

    def get_next_actions(self, project_id=None, task_id=None):
        """获取下一步建议。何时调用：不确定下一步时、以及提交后按打回感知协议轮询（SKILL §7）。

        传 task_id 时调用 ``GET /agent/tasks/{taskId}/next-actions``（OpenAPI/后端实现形态）；
        只传 project_id 时调用 ``GET /agent/tasks/next-actions?projectId=``（SKILL.md 形态）。
        """
        if task_id:
            return self.get("/agent/tasks/%s/next-actions" % task_id)
        return self.get("/agent/tasks/next-actions", {"projectId": project_id})

    # ------------------------------------------------------------------
    # 任务拆分辅助（SKILL.md §6.5 / 09_TASK_SPLITTING_DESIGN）
    # ------------------------------------------------------------------

    def get_split_suggestions(self, design_doc_id, strategy="auto", max_task_complexity=None, prefer_parallel=None):
        """``POST /design-docs/{designId}/suggest-split``。何时调用：拆任务前请求拆分建议（SKILL §6.5）。

        strategy：auto/by_api/by_data/by_page/by_layer/by_feature。
        """
        return self.post(
            "/design-docs/%s/suggest-split" % design_doc_id,
            {
                "strategy": strategy,
                "maxTaskComplexity": max_task_complexity,
                "preferParallel": prefer_parallel,
            },
        )

    def assess_complexity(self, description, impact_areas=None, design_doc_id=None):
        """``POST /tasks/assess-complexity``。何时调用：拆分前评估任务草稿复杂度（overall=epic 表示需再拆）。"""
        return self.post(
            "/tasks/assess-complexity",
            {"description": description, "impactAreas": impact_areas, "designDocId": design_doc_id},
        )

    def prioritize_tasks(self, task_ids, context=None):
        """``POST /tasks/prioritize``。何时调用：批量计算任务优先级并获得可并行分组。"""
        return self.post("/tasks/prioritize", {"taskIds": task_ids, "context": context})

    def validate_split(self, feature_id):
        """``POST /features/{featureId}/validate-split``。何时调用：拆分完成后校验质量（too_large 等检查）。"""
        return self.post("/features/%s/validate-split" % feature_id)

    def get_dependency_graph(self, feature_id):
        """``GET /features/{featureId}/dependency-graph``。何时调用：查看功能点任务依赖图与关键路径。"""
        return self.get("/features/%s/dependency-graph" % feature_id)

    def get_task_templates(self, page=1, page_size=20):
        """``GET /task-templates``。何时调用：基于模板建任务前查询模板库。"""
        return self.get("/task-templates", {"page": page, "pageSize": page_size})

    def create_task_from_template(self, template_id, feature_id, variables=None):
        """``POST /tasks/from-template``。何时调用：按模板变量替换占位符快速创建任务。"""
        return self.post(
            "/tasks/from-template",
            {"templateId": template_id, "featureId": feature_id, "variables": variables},
        )

    # ------------------------------------------------------------------
    # 开发提交（SKILL.md §6.6）
    # ------------------------------------------------------------------

    def submit_changeset(self, task_id, context_snapshot_id, repository_id, branch, commits,
                         diff_summary, changed_files=None, changed_areas=None, pull_request=None,
                         ci_status=None):
        """``POST /tasks/{taskId}/changesets``。何时调用：代码提交后登记 ChangeSet（唯一提交路径，通用规则 9）。

        :param context_snapshot_id: claim_task 返回的 contextSnapshotId（过期抛 ContextStaleError）。
        :param commits: sha 字符串列表或 [{sha, message, authorName, committedAt}]。
        :param changed_files: 变更文件路径列表（用于超范围检查）。
        :param changed_areas: 影响范围列表，格式 ``{areaType}:{areaKey}``。
        """
        return self.post(
            "/tasks/%s/changesets" % task_id,
            {
                "contextSnapshotId": context_snapshot_id,
                "repositoryId": repository_id,
                "branch": branch,
                "commits": _normalize_commits(commits),
                "diffSummary": diff_summary,
                "changedFiles": changed_files,
                "changedAreas": changed_areas,
                "pullRequest": pull_request,
                "ciStatus": ci_status,
            },
        )

    def list_changesets(self, task_id, status=None, page=1, page_size=20):
        """``GET /tasks/{id}/changesets``。何时调用：查询任务的历史 ChangeSet（SKILL §6.6）。"""
        return self.get(
            "/tasks/%s/changesets" % task_id,
            {"status": status, "page": page, "pageSize": page_size},
        )

    # ------------------------------------------------------------------
    # 测试（SKILL.md §6.7）
    # ------------------------------------------------------------------

    def create_test_case(self, task_id, title, steps, expected_result, acceptance_criteria_id=None,
                         description=None, preconditions=None, requirement_id=None, feature_id=None,
                         priority=None, is_required=None):
        """``POST /tasks/{id}/test-cases``。何时调用：根据验收标准创建测试用例（SKILL §6.7）。"""
        return self.post(
            "/tasks/%s/test-cases" % task_id,
            {
                "title": title,
                "steps": steps,
                "expectedResult": expected_result,
                "acceptanceCriteriaId": acceptance_criteria_id,
                "description": description,
                "preconditions": preconditions,
                "requirementId": requirement_id,
                "featureId": feature_id,
                "priority": priority,
                "isRequired": is_required,
            },
        )

    def list_test_cases(self, task_id, page=1, page_size=20):
        """``GET /tasks/{id}/test-cases``。何时调用：查询任务的测试用例。"""
        return self.get("/tasks/%s/test-cases" % task_id, {"page": page, "pageSize": page_size})

    def submit_test_run(self, task_id, test_case_id, changeset_id, status, actual_result=None,
                        failure_reason=None, reproduce_command=None, logs=None, environment=None,
                        severity=None):
        """``POST /tasks/{id}/test-runs``。何时调用：执行测试后提交结果，必须绑定 ChangeSet（通用规则 10）。

        status：passed/failed/blocked/skipped。failed/blocked 时服务端自动创建 Issue。
        测试自己提交的 ChangeSet 会抛 SelfReviewForbiddenError。
        """
        return self.post(
            "/tasks/%s/test-runs" % task_id,
            {
                "testCaseId": test_case_id,
                "changesetId": changeset_id,
                "status": status,
                "actualResult": actual_result,
                "failureReason": failure_reason,
                "reproduceCommand": reproduce_command,
                "logs": logs,
                "environment": environment,
                "severity": severity,
            },
        )

    def list_test_runs(self, task_id, status=None, changeset_id=None, page=1, page_size=20):
        """``GET /tasks/{id}/test-runs``。何时调用：查询任务测试执行记录（status=failed 查失败用例）。"""
        return self.get(
            "/tasks/%s/test-runs" % task_id,
            {"status": status, "changesetId": changeset_id, "page": page, "pageSize": page_size},
        )

    def submit_test_evidence(self, test_run_id, evidence_type, content=None, uri=None, metadata=None):
        """``POST /test-runs/{id}/evidences``。何时调用：为 TestRun 附加日志/截图等证据（SKILL §6.7）。

        evidence_type：log/screenshot/file/url；content 写入 contentText，链接类传 uri。
        """
        return self.post(
            "/test-runs/%s/evidences" % test_run_id,
            {
                "evidenceType": evidence_type,
                "contentText": content,
                "uri": uri,
                "metadata": metadata,
            },
        )

    # ------------------------------------------------------------------
    # 测试环境与测试数据（SKILL.md §6.7 / 10_TEST_DATA_ENVIRONMENT_DESIGN，Phase 5 端点）
    # ------------------------------------------------------------------

    def list_test_environments(self, status=None, env_type=None, tag=None, page=1, page_size=20):
        """``GET /test-environments``。何时调用：领取前浏览环境池（连接信息不含凭证）。"""
        return self.get(
            "/test-environments",
            {"status": status, "type": env_type, "tag": tag, "page": page, "pageSize": page_size},
        )

    def claim_test_environment(self, task_id, test_case_id=None, lease_duration=3600,
                               required_snapshot=None, tags=None):
        """``POST /test-environments/claim``。何时调用：执行测试前租用隔离测试环境（身份由鉴权头识别）。

        :param lease_duration: 租约秒数（默认 3600）。
        :param required_snapshot: 领取后自动应用的数据快照 id。
        无可用环境时抛 EnvironmentNotAvailableError。
        """
        return self.post(
            "/test-environments/claim",
            {
                "taskId": task_id,
                "testCaseId": test_case_id,
                "leaseDuration": lease_duration,
                "requiredSnapshotId": required_snapshot,
                "tags": tags,
            },
        )

    def get_environment_credentials(self, environment_id):
        """``GET /test-environments/{id}/credentials``。何时调用：租用后一次性获取数据库凭证。

        每租约周期仅可成功一次，再次调用抛 CredentialsAlreadyIssuedError（409）。
        """
        return self.get("/test-environments/%s/credentials" % environment_id)

    def apply_snapshot(self, environment_id, snapshot_id, clean_before_apply=True, validate_after_apply=True):
        """``POST /test-environments/{envId}/apply-snapshot``。何时调用：测试前在环境上应用测试数据快照。"""
        return self.post(
            "/test-environments/%s/apply-snapshot" % environment_id,
            {
                "snapshotId": snapshot_id,
                "cleanBeforeApply": clean_before_apply,
                "validateAfterApply": validate_after_apply,
            },
        )

    def release_test_environment(self, environment_id, cleanup_data=True, test_result=None):
        """``POST /test-environments/{envId}/release``。何时调用：测试完成后释放环境（凭证立即轮换失效）。"""
        return self.post(
            "/test-environments/%s/release" % environment_id,
            {"cleanupData": cleanup_data, "testResult": test_result},
        )

    def heartbeat_test_environment(self, environment_id):
        """``POST /test-environments/{envId}/lease/heartbeat``。何时调用：长测试续租环境租约，避免自动回收。"""
        return self.post("/test-environments/%s/lease/heartbeat" % environment_id)

    def create_data_snapshot(self, test_case_id, datasets, mocks=None, environment_config=None,
                             preconditions=None, dependencies=None, description=None):
        """``POST /test-cases/{testCaseId}/data-snapshots``。何时调用：为测试用例固化数据集/Mock/前置条件。

        datasets：[{table, format(sql/json/csv), data, rowCount}]。
        """
        return self.post(
            "/test-cases/%s/data-snapshots" % test_case_id,
            {
                "datasets": datasets,
                "mocks": mocks,
                "environmentConfig": environment_config,
                "preconditions": preconditions,
                "dependencies": dependencies,
                "description": description,
            },
        )

    def list_data_snapshots(self, test_case_id, task_id=None, page=1, page_size=20):
        """``GET /test-cases/{testCaseId}/data-snapshots``。何时调用：查询测试用例的数据快照版本。"""
        return self.get(
            "/test-cases/%s/data-snapshots" % test_case_id,
            {"taskId": task_id, "page": page, "pageSize": page_size},
        )

    def generate_test_data(self, generators, save_as_snapshot=False, snapshot_name=None, test_case_id=None):
        """``POST /test-data/generate``。何时调用：按规则批量生成测试数据（可保存为快照）。

        generators：[{table, count, rules: [{column, type, config}]}]。
        """
        return self.post(
            "/test-data/generate",
            {
                "generators": generators,
                "saveAsSnapshot": save_as_snapshot,
                "snapshotName": snapshot_name,
                "testCaseId": test_case_id,
            },
        )

    def create_reproduction_package(self, test_run_id):
        """``POST /test-runs/{testRunId}/reproduction-package``。何时调用：为失败测试生成复现包。"""
        return self.post("/test-runs/%s/reproduction-package" % test_run_id)

    def get_reproduction_package(self, test_run_id):
        """``GET /test-runs/{testRunId}/reproduction-package``。何时调用：修复 Agent 拉取复现包。"""
        return self.get("/test-runs/%s/reproduction-package" % test_run_id)

    def reproduce_test_run(self, reproduction_package_id, environment_id):
        """``POST /test-runs/reproduce``。何时调用：用复现包在指定环境重放测试并对比差异（环境需先领取）。"""
        return self.post(
            "/test-runs/reproduce",
            {"reproductionPackageId": reproduction_package_id, "environmentId": environment_id},
        )

    # ------------------------------------------------------------------
    # 评审和 Issue（SKILL.md §6.8）
    # ------------------------------------------------------------------

    def submit_review(self, target_type, target_id, target_version, status, comments=None, comments_json=None):
        """``POST /reviews``。何时调用：对需求/设计/任务/ChangeSet/契约提交评审结论（通用规则 11）。

        :param target_type: task/changeset/requirement/design_doc/contract。
        :param target_version: 必须绑定目标当前版本（changeset 无版本列，传 1 即可）。
        :param status: commented/approved/changes_requested/rejected。
        评审自己提交的对象会抛 SelfReviewForbiddenError。
        """
        return self.post(
            "/reviews",
            {
                "targetType": target_type,
                "targetId": target_id,
                "targetVersion": target_version,
                "status": status,
                "comments": comments,
                "commentsJson": comments_json,
            },
        )

    # 别名：任务描述中出现的 submit_review_result（POST /reviews）
    submit_review_result = submit_review

    def list_reviews(self, target_type, target_id, page=1, page_size=20):
        """``GET /reviews?targetType=&targetId=``。何时调用：读取目标对象的评审意见（打回后必读）。"""
        return self.get(
            "/reviews",
            {"targetType": target_type, "targetId": target_id, "page": page, "pageSize": page_size},
        )

    def create_issue(self, project_id, title, task_id=None, description=None, severity="medium",
                     source="manual", source_id=None, links=None):
        """``POST /issues``。何时调用：测试/评审发现问题时登记 Issue（SKILL §6.8）。

        :param source: sourceType，取值 test_run/review/conflict/manual。
        :param task_id: 便捷参数，自动生成 links 里的 task 关联。
        """
        all_links = list(links or [])
        if task_id and not any(l.get("targetId") == task_id for l in all_links):
            all_links.append({"targetType": "task", "targetId": task_id})
        return self.post(
            "/issues",
            {
                "projectId": project_id,
                "title": title,
                "description": description,
                "severity": severity,
                "sourceType": source,
                "sourceId": source_id,
                "links": all_links or None,
            },
        )

    def list_issues(self, project_id, status=None, severity=None, page=1, page_size=20):
        """``GET /issues``。何时调用：查询项目 Issue 列表（SKILL §6.8）。"""
        return self.get(
            "/issues",
            {
                "projectId": project_id,
                "status": status,
                "severity": severity,
                "page": page,
                "pageSize": page_size,
            },
        )

    def get_issue(self, issue_id):
        """``GET /issues/{id}``。何时调用：读取 Issue 详情（被打回后必读，SKILL §7）。"""
        return self.get("/issues/%s" % issue_id)

    def get_open_issues(self, project_id=None, severity=None, page=1, page_size=20):
        """``GET /agent/issues/open``。何时调用：拉取当前 Agent 相关的未解决 Issue（SKILL §6.8，Phase 5 端点）。"""
        return self.get(
            "/agent/issues/open",
            {"projectId": project_id, "severity": severity, "page": page, "pageSize": page_size},
        )

    def resolve_issue(self, issue_id, resolution):
        """``POST /issues/{id}/resolve``。何时调用：修复完成后说明修复方式（SKILL §6.8）。"""
        return self.post("/issues/%s/resolve" % issue_id, {"resolution": resolution})

    def verify_issue(self, issue_id, passed, note=None):
        """``POST /issues/{id}/verify``。何时调用：测试 Agent 验证修复；passed=false 时服务端置回 open。"""
        return self.post("/issues/%s/verify" % issue_id, {"passed": passed, "note": note})

    def close_issue(self, issue_id, note=None):
        """``POST /issues/{id}/close``。何时调用：验证通过后关闭 Issue（verified → closed）。"""
        return self.post("/issues/%s/close" % issue_id, {"note": note} if note else {})

    # ------------------------------------------------------------------
    # 变更请求（SKILL.md §6.9）
    # ------------------------------------------------------------------

    def create_change_request(self, project_id, title, description, reason=None, affected_targets=None):
        """``POST /change-requests``。何时调用：需要修改冻结对象或任务边界外内容时（通用规则 8）。

        :param affected_targets: 受影响对象列表 [{targetType, targetId}]。
        """
        return self.post(
            "/change-requests",
            {
                "projectId": project_id,
                "title": title,
                "description": description,
                "reason": reason,
                "targets": affected_targets,
            },
        )

    def list_change_requests(self, project_id, status=None, page=1, page_size=20):
        """``GET /change-requests``。何时调用：查询变更请求列表（SKILL §6.9）。"""
        return self.get(
            "/change-requests",
            {"projectId": project_id, "status": status, "page": page, "pageSize": page_size},
        )

    def get_change_request(self, change_request_id):
        """``GET /change-requests/{id}``。何时调用：读取变更请求详情（含 impactAnalysis）。"""
        return self.get("/change-requests/%s" % change_request_id)

    def analyze_change_request(self, change_request_id):
        """``POST /change-requests/{id}/analyze``。何时调用：协调 Agent 分析影响范围（created → analyzing）。"""
        return self.post("/change-requests/%s/analyze" % change_request_id)

    def accept_change_request(self, change_request_id, note=None):
        """``POST /change-requests/{id}/accept``。何时调用：接受变更，相关文档进入 change_pending。"""
        return self.post("/change-requests/%s/accept" % change_request_id, {"note": note} if note else {})

    def reject_change_request(self, change_request_id, reason=None):
        """``POST /change-requests/{id}/reject``。何时调用：拒绝变更（SKILL §6.9）。"""
        return self.post("/change-requests/%s/reject" % change_request_id, {"reason": reason} if reason else {})

    def implement_change_request(self, change_request_id):
        """``POST /change-requests/{id}/implement``。何时调用：变更进入实施（accepted → implemented）。"""
        return self.post("/change-requests/%s/implement" % change_request_id)

    def close_change_request(self, change_request_id):
        """``POST /change-requests/{id}/close``。何时调用：变更实施完成后关闭（SKILL §6.9）。"""
        return self.post("/change-requests/%s/close" % change_request_id)

    # ------------------------------------------------------------------
    # 协调和观测（SKILL.md §6.10）
    # ------------------------------------------------------------------

    def get_conflicts(self, project_id, status=None, page=1, page_size=20):
        """``GET /graph/projects/{id}/conflicts``。何时调用：协调 Agent 检查任务间冲突（SKILL §6.10）。"""
        return self.get(
            "/graph/projects/%s/conflicts" % project_id,
            {"status": status, "page": page, "pageSize": page_size},
        )

    def get_timeline(self, project_id=None, actor_account_id=None, actor_api_key_id=None,
                     from_time=None, to_time=None, target_type=None, target_id=None,
                     page=1, page_size=20):
        """``GET /timeline``。何时调用：追溯项目/某执行者的操作历史（支持分页，SKILL §6.10）。"""
        return self.get(
            "/timeline",
            {
                "projectId": project_id,
                "actorAccountId": actor_account_id,
                "actorApiKeyId": actor_api_key_id,
                "from": from_time,
                "to": to_time,
                "targetType": target_type,
                "targetId": target_id,
                "page": page,
                "pageSize": page_size,
            },
        )
