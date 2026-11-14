"""OpenAI 兼容端点的流式聊天客户端（仅标准库 urllib）。

大脑通过 asyncio.to_thread 调用本阻塞方法，故这里用同步 HTTP 即可，
避免引入第三方依赖（用户的 miniconda 环境无需 pip 安装）。

- chat(messages) -> 正文字符串（丢弃 reasoning/思考增量，除非需要）
- 兼容 Ollama / OpenRouter / Dashscope 的思考开关（沿用 mod 侧参数形状）
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any

from .config import Config


class LlmError(Exception):
    pass


class LlmClient:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        base = cfg.llm_base_url.rstrip("/")
        self.endpoint = base if base.endswith("/chat/completions") else base + "/chat/completions"

    def chat(self, messages: list[dict[str, str]]) -> str:
        cfg = self.cfg
        body: dict[str, Any] = {
            "model": cfg.llm_model,
            "messages": messages,
            "stream": True,
            "temperature": cfg.llm_temperature,
            "max_tokens": cfg.llm_max_tokens,
        }
        self._apply_thinking(body)
        data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.endpoint, data=data, method="POST")
        req.add_header("Content-Type", "application/json")
        req.add_header("Accept", "text/event-stream")
        if cfg.llm_api_key:
            req.add_header("Authorization", f"Bearer {cfg.llm_api_key}")

        content: list[str] = []
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(req, timeout=cfg.llm_timeout_s) as resp:
                for raw in resp:
                    if time.perf_counter() - t0 > cfg.llm_timeout_s:
                        raise LlmError("timeout")  # 总墙钟超时（per-read 超时对流式无效）
                    line = raw.decode("utf-8", errors="replace").strip()
                    if not line or not line.startswith("data:"):
                        continue
                    payload = line[len("data:"):].strip()
                    if payload == "[DONE]":
                        break
                    try:
                        chunk = json.loads(payload)
                    except json.JSONDecodeError:
                        continue
                    for choice in chunk.get("choices", []):
                        delta = choice.get("delta") or {}
                        piece = delta.get("content")
                        if isinstance(piece, str):
                            content.append(piece)
                        # 某些端点直接给 message.content（非增量）
                        msg = choice.get("message") or {}
                        if not piece and isinstance(msg.get("content"), str):
                            content.append(msg["content"])
        except urllib.error.HTTPError as ex:
            detail = ""
            try:
                detail = ex.read().decode("utf-8", "replace")[:500]
            except Exception:  # noqa: BLE001
                pass
            raise LlmError(f"HTTP {ex.code}: {detail}") from ex
        except urllib.error.URLError as ex:
            raise LlmError(f"connect error: {ex.reason}") from ex
        except TimeoutError as ex:
            raise LlmError("timeout") from ex

        return "".join(content).strip()

    def _apply_thinking(self, body: dict[str, Any]) -> None:
        cfg = self.cfg
        ep = self.endpoint.lower()
        enabled = bool(cfg.llm_thinking)
        if "bigmodel" in ep or "zhipu" in ep or "glm" in ep:
            # 智谱 GLM-4.5 系：只认 thinking 结构体，enable_thinking 会被无视而默认思考。
            body["thinking"] = {"type": "enabled" if enabled else "disabled"}
        elif "openrouter" in ep:
            body["reasoning"] = {"enabled": enabled}
        else:
            body["enable_thinking"] = enabled
