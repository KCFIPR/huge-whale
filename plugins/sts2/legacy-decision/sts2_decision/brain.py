"""决策大脑：把 记忆 + 上下文窗口 + LLM + 动作解析 串成一个可复用对象。

对外只暴露几类回调（由 server 的通信循环驱动）：
- decide(obs)        观测→动作（核心一步：拼prompt→本地7B→解析→校验，失败退兜底）
- on_state_reset(fr) 新局：清窗口、加载本角色记忆桶、套人工种子
- on_sensor(fr)      客观事实流→记忆累加
- on_run_result(fr)  局末→统计聚合（画像压缩留待 P2）
- snapshot(character) 反射路径的记忆快照（随 config 下发给壳）
"""
from __future__ import annotations

import asyncio
import time
from typing import Any

from . import actions as act
from .actions import fallback, parse_reply, validate
from .config import Config
from .decisionlog import DecisionLog
from .llm import LlmClient, LlmError
from .memory import MemoryStore
from .models import Decision, Observation
from .prompt import PromptBuilder


class Brain:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self.memory = MemoryStore(
            root=cfg.memory_dir,
            min_sample=cfg.min_sample_for_annotation,
            seed_always_inject=cfg.seed_note_always_inject,
            entry_cap=cfg.per_bucket_entry_cap,
            decay_half_life_runs=cfg.decay_half_life_runs,
            memory_enabled=cfg.memory_enabled,
        )
        self.prompt = PromptBuilder(self.memory, cfg.history_window_N, lang=cfg.lang)
        self.llm: LlmClient | None = None if cfg.llm_offline else LlmClient(cfg)
        self.character: str | None = None
        self.dlog = DecisionLog(cfg.logs_dir, cap=cfg.decision_log_cap, enabled=cfg.decision_log)

    # ------------------------------------------------------------------ 核心决策
    async def decide(self, obs: Observation) -> Decision:
        character = obs.character or self.character or "UNKNOWN"
        user_text = self.prompt.render(obs)
        # 组装发往 LLM 的完整 messages（system 规则+画像 / 历史窗口 / 当前局面）。
        # 离线/兜底时也照建，供决策日志与 viewer 展示“本应发出的完整入参”。
        messages = self.prompt.build_request(obs)
        t0 = time.perf_counter()

        if self.llm is None:
            dec = fallback(obs)
            self.prompt.window.add_turn(user_text, dec.raw or "")
            self._record(obs, character, user_text, dec, t0, request=messages)
            return dec

        try:
            reply = await asyncio.to_thread(self.llm.chat, messages)
        except LlmError as ex:
            self._log(f"LLM 失败，退兜底: {ex}")
            dec = fallback(obs)
            self.prompt.window.add_turn(user_text, f"[fallback] {ex}")
            self._record(obs, character, user_text, dec, t0, raw_note=f"[error] {ex}", request=messages)
            return dec

        dec = validate(parse_reply(reply, obs), obs)
        if not dec.actions and dec.choose_index is None and not dec.buy_indices:
            self._log("模型无有效动作，退兜底")
            fb = fallback(obs)
            fb.raw = reply  # 保留原文便于回放排查
            dec = fb
        else:
            dec.raw = reply
        # 记录本轮进滑动窗口（下一步的历史）
        self.prompt.window.add_turn(user_text, reply)
        self._record(obs, character, user_text, dec, t0, request=messages)
        return dec

    def _record(
        self,
        obs: Observation,
        character: str,
        prompt: str,
        dec: Decision,
        t0: float,
        raw_note: str | None = None,
        request: list[dict[str, str]] | None = None,
    ) -> None:
        latency_ms = int((time.perf_counter() - t0) * 1000)
        self.dlog.record(
            seq=obs.seq,
            session=obs.session,
            phase=dec.phase,
            character=character,
            latency_ms=latency_ms,
            source=dec.source,
            prompt=prompt,
            raw=raw_note if raw_note is not None else dec.raw,
            actions=dec.actions,
            choose_index=dec.choose_index,
            buy_indices=dec.buy_indices,
            obs=obs.raw,
            request=request,
        )

    # ------------------------------------------------------------------ 生命周期
    def on_state_reset(self, frame: dict[str, Any]) -> None:
        self.character = frame.get("character") or self.character
        self.prompt.window.reset(self.cfg.history_window_N)
        self.prompt.reset_combat()  # 新局：清空跨回合"后果承接"快照
        if self.character:
            self.memory.note_run_start(self.character)
        self._log(f"新局开始 character={self.character}（窗口已清空，记忆已加载）")

    def on_sensor(self, frame: dict[str, Any]) -> None:
        character = frame.get("character") or self.character or "UNKNOWN"
        self.memory.update_from_sensor(character, frame.get("events") or [])

    def on_run_result(self, frame: dict[str, Any]) -> None:
        character = frame.get("character") or self.character or "UNKNOWN"
        self.memory.update_from_run_result(character, frame)
        self.memory.flush()  # 局末落盘：跨进程持久的关键点
        self._log(f"局末统计已聚合并落盘 character={character}")

    def snapshot(self, character: str | None = None) -> dict[str, Any]:
        return self.memory.snapshot(character or self.character or "UNKNOWN")

    # ------------------------------------------------------------------
    def _log(self, msg: str) -> None:
        # 简单 stdout；server 会接管日志级别
        print(f"[brain] {msg}", flush=True)
