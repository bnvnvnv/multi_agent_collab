# -*- coding: utf-8 -*-
"""配置加载。

字段与 docs/spec/05_agent_skill/config.example.json 对齐（camelCase）。

优先级（高 → 低）：
  1. CollabClient 构造参数；
  2. 环境变量：COLLAB_BASE_URL / COLLAB_API_KEY / COLLAB_AGENT_NAME /
     COLLAB_AGENT_ROLE / COLLAB_AGENT_VERSION / COLLAB_TIMEOUT_MS；
  3. 配置文件：load_config(path) 显式路径 > 环境变量 COLLAB_SKILL_CONFIG 指定路径
     > 当前目录 ./config.json（存在才加载）；
  4. 内置默认值。
"""

from __future__ import annotations

import copy
import json
import os

__all__ = ["DEFAULT_CONFIG", "load_config"]

DEFAULT_CONFIG = {
    "baseUrl": "http://localhost:3000/api/v1",
    "apiKey": None,
    "authScheme": "bearer",
    "authHeader": "Authorization",
    "agentName": "local-dev-agent",
    "agentRole": "developer",
    "agentVersion": "0.2.0",
    "timeoutMs": 30000,
    "defaultProjectId": None,
    "defaultRepositoryId": None,
    "retry": {"maxAttempts": 3, "backoffMs": 500},
    "polling": {"initialIntervalSeconds": 30, "maxIntervalSeconds": 300},
    "logging": {"level": "info", "redactApiKey": True},
}

#: 环境变量 → 配置键（覆盖配置文件）
_ENV_OVERRIDES = {
    "COLLAB_BASE_URL": "baseUrl",
    "COLLAB_API_KEY": "apiKey",
    "COLLAB_AGENT_NAME": "agentName",
    "COLLAB_AGENT_ROLE": "agentRole",
    "COLLAB_AGENT_VERSION": "agentVersion",
}

#: 指向配置文件路径的环境变量
CONFIG_PATH_ENV = "COLLAB_SKILL_CONFIG"


def _deep_merge(base, override):
    """dict 深合并：override 中的值覆盖 base，嵌套 dict 递归合并。"""
    result = copy.deepcopy(base)
    for key, value in (override or {}).items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = copy.deepcopy(value)
    return result


def load_config(path=None, env=None):
    """加载配置并返回合并后的 dict（键为 camelCase，见 config.example.json）。

    :param path: 显式配置文件路径；缺省时依次尝试环境变量 ``COLLAB_SKILL_CONFIG``
        指定的路径、当前工作目录下的 ``config.json``。
    :param env: 环境变量映射（默认为 ``os.environ``，测试可注入）。
    :raises FileNotFoundError: 显式传入的 path 不存在时。
    :raises ValueError: 配置文件不是合法 JSON 时。
    """
    env = os.environ if env is None else env
    config = copy.deepcopy(DEFAULT_CONFIG)

    file_path = path
    explicit = path is not None
    if file_path is None:
        file_path = env.get(CONFIG_PATH_ENV) or None
        explicit = file_path is not None
    if file_path is None:
        candidate = os.path.join(os.getcwd(), "config.json")
        if os.path.isfile(candidate):
            file_path = candidate

    if file_path is not None:
        if not os.path.isfile(file_path):
            if explicit:
                raise FileNotFoundError("配置文件不存在: %s" % file_path)
        else:
            with open(file_path, "r", encoding="utf-8") as fh:
                try:
                    data = json.load(fh)
                except ValueError as exc:
                    raise ValueError("配置文件不是合法 JSON: %s (%s)" % (file_path, exc))
            if not isinstance(data, dict):
                raise ValueError("配置文件顶层必须是 JSON 对象: %s" % file_path)
            config = _deep_merge(config, data)

    for env_key, cfg_key in _ENV_OVERRIDES.items():
        value = env.get(env_key)
        if value:
            config[cfg_key] = value
    timeout_ms = env.get("COLLAB_TIMEOUT_MS")
    if timeout_ms:
        try:
            config["timeoutMs"] = int(timeout_ms)
        except ValueError:
            pass
    return config
