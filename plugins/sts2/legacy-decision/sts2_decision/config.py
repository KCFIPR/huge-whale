"""运行期配置。

集中技术方案 §8/§18 已定稿的参数：默认值即决策定稿，可被环境变量或
同目录 config.json 覆盖。仅用标准库。

- history_window_N = 5           单请求保留的最近决策轮数
- min_sample_for_annotation = 3  自动标注的最小样本门槛（人工/压缩种子不受限）
- reflex_timeout_ms = 200         反射路径大脑应答上限（壳侧真正执行）
- transport = localhost TCP       文件协议为常驻调试后端
- 观测纯结构化，不附带 text_hint
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Any


# 包根：sts2_decision/sts2_decision/config.py -> 上两级为项目根 sts2_decision/
_PKG_DIR = Path(__file__).resolve().parent
_ROOT_DIR = _PKG_DIR.parent


@dataclass
class Config:
    # ---- IPC / 传输 ----
    host: str = "127.0.0.1"
    port: int = 8753
    heartbeat_interval_s: float = 1.0
    # 决策无回复时壳侧超时（大脑本身不设硬超时，仅记录用于对齐）
    decide_timeout_combat_s: float = 3.0
    decide_timeout_other_s: float = 5.0
    reflex_timeout_ms: int = 200

    # ---- 上下文预算 ----
    history_window_N: int = 5
    min_sample_for_annotation: int = 3
    build_summary_line_cap: int = 5
    seed_note_always_inject: bool = True
    per_bucket_entry_cap: int = 50
    decay_half_life_runs: int = 25
    run_ctx_tokens: int = 8000

    # ---- 记忆开关（M1 默认开，但可 A/B）----
    memory_enabled: bool = True
    memory_dir: str = str(_ROOT_DIR / "memory")

    # ---- 决策观测（稳定落盘 + 网页决策路径）----
    logs_dir: str = str(_ROOT_DIR / "logs")
    decision_log: bool = True          # 每次决策原子落盘，供 viewer / 回放（默认开）
    decision_log_cap: int = 300        # 实时 JSON 里保留的最近决策条数上界（防文件无限增长）

    # ---- LLM（OpenAI 兼容；默认指向本机 Ollama）----
    llm_base_url: str = "http://127.0.0.1:11434/v1"
    llm_model: str = "qwen2.5:7b-16k"
    llm_api_key: str = "ollama"
    llm_thinking: bool = False
    llm_temperature: float = 0.2
    llm_max_tokens: int = 512
    llm_timeout_s: float = 60.0
    # 离线/测试模式：不真正请求 LLM，用启发式兜底（配合 tools/fake_llm.py）
    llm_offline: bool = False

    lang: str = "zh"  # zh | en

    extra: dict[str, Any] = field(default_factory=dict)

    # ------------------------------------------------------------------
    @classmethod
    def load(cls, path: str | os.PathLike | None = None) -> "Config":
        """构造配置：默认值 <- config.json <- 环境变量（越靠后优先级越高）。"""
        cfg = cls()

        # 1) 可选 config.json 覆盖默认
        json_path = Path(path) if path else (_ROOT_DIR / "config.json")
        if json_path.exists():
            try:
                data = json.loads(json_path.read_text(encoding="utf-8"))
                cfg = cfg._merge(data)
            except Exception as ex:  # noqa: BLE001 - 配置坏掉不该崩，退默认
                # 打印到 stderr 由调用方决定，这里保守忽略
                cfg.extra["_config_error"] = str(ex)

        # 2) 环境变量覆盖（便于不改文件临时切换）
        env_map = {
            "STS2B_HOST": ("host", str),
            "STS2B_PORT": ("port", int),
            "STS2B_WINDOW_N": ("history_window_N", int),
            "STS2B_MIN_SAMPLE": ("min_sample_for_annotation", int),
            "STS2B_REFLEX_MS": ("reflex_timeout_ms", int),
            "STS2B_MEMORY": ("memory_enabled", _as_bool),
            "STS2B_MEMORY_DIR": ("memory_dir", str),
            "STS2B_LOGS_DIR": ("logs_dir", str),
            "STS2B_DECISION_LOG": ("decision_log", _as_bool),
            "STS2B_LLM_URL": ("llm_base_url", str),
            "STS2B_LLM_MODEL": ("llm_model", str),
            "STS2B_LLM_KEY": ("llm_api_key", str),
            "STS2B_LLM_THINKING": ("llm_thinking", _as_bool),
            "STS2B_LLM_OFFLINE": ("llm_offline", _as_bool),
            "STS2B_LANG": ("lang", str),
        }
        for env, (attr, cast) in env_map.items():
            if env in os.environ and os.environ[env] != "":
                try:
                    setattr(cfg, attr, cast(os.environ[env]))
                except Exception:  # noqa: BLE001
                    cfg.extra.setdefault("_env_errors", []).append(env)

        return cfg

    def _merge(self, data: dict[str, Any]) -> "Config":
        known = {f for f in self.__dataclass_fields__ if f != "extra"}
        patch = {k: v for k, v in data.items() if k in known}
        unknown = {k: v for k, v in data.items() if k not in known}
        merged = asdict(self)
        merged.update(patch)
        merged["extra"] = {**self.extra, **data.get("extra", {}), **({"_unknown": unknown} if unknown else {})}
        return Config(**merged)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _as_bool(v: str | bool) -> bool:
    if isinstance(v, bool):
        return v
    return str(v).strip().lower() in {"1", "true", "yes", "on"}
