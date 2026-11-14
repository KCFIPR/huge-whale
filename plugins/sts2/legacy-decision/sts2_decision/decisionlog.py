"""决策观测日志：把每一次 观测→决策 稳定落盘，供网页 viewer 实时读取与事后回放。

设计要点：
- **原子写**：先写 *.tmp 再 os.replace，保证 viewer 永远读到完整文件（"更稳的观测"）。
- **双份输出**：
  - `logs/decision_history.json` —— 结构化时间线（viewer 消费），只保留最近 cap 条防膨胀。
  - `logs/decision_log.txt`   —— 人读逐行摘要（tail/grep 排查）。
- 只在决策这一"慢边界"写（每回合一次），非每帧，开销可忽略。
- 纯标准库、无锁外依赖；server 的决策锁已保证串行，这里再加一把锁以防未来并发调用。

条目字段（brain 原生，不绑 C# 契约格式）：
  seq, session, phase, character, ts, latency_ms, source,
  brief(局面摘要), options(选择类阶段的可选项摘要), prompt(渲染后的局面观测文本),
  raw(模型原文/兜底标记), actions(解析后的原子动作), choose_index, buy_indices,
  obs(壳→大脑的原始观测 JSON), request(大脑→LLM 的完整 messages：system+画像+历史窗口+当前局面)
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


class DecisionLog:
    def __init__(self, logs_dir: str | os.PathLike, cap: int = 300, enabled: bool = True) -> None:
        self.dir = Path(logs_dir)
        self.cap = max(20, int(cap))
        self.enabled = enabled
        self._lock = threading.Lock()
        self._entries: list[dict[str, Any]] = []
        self._json_path = self.dir / "decision_history.json"
        self._txt_path = self.dir / "decision_log.txt"
        if self.enabled:
            try:
                self.dir.mkdir(parents=True, exist_ok=True)
            except OSError:
                self.enabled = False

    # ------------------------------------------------------------------
    def record(
        self,
        *,
        seq: int | None,
        session: str | None,
        phase: str,
        character: str | None,
        latency_ms: int,
        source: str,
        prompt: str,
        raw: str | None,
        actions: list[dict[str, Any]] | None,
        choose_index: int | None,
        buy_indices: list[int] | None,
        obs: dict[str, Any] | None,
        request: list[dict[str, Any]] | None = None,
    ) -> None:
        if not self.enabled:
            return
        obs = obs or {}
        entry: dict[str, Any] = {
            "seq": seq,
            "session": session,
            "phase": phase,
            "character": character,
            "ts": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "latency_ms": int(latency_ms),
            "source": source,
            "brief": _brief(phase, obs),
            "options": _options_brief(obs),
            "prompt": prompt,
            "raw": raw,
            "actions": actions or [],
            "choose_index": choose_index,
            "buy_indices": buy_indices or [],
            # 完整入参：壳→大脑的原始观测 JSON，以及大脑→LLM 的完整 messages（system+画像+窗口+局面）
            "obs": obs,
            "request": request,
        }
        with self._lock:
            self._entries.append(entry)
            if len(self._entries) > self.cap:
                del self._entries[: len(self._entries) - self.cap]
            snapshot = list(self._entries)
        self._write_json(snapshot, session=session, character=character)
        self._append_txt(entry)

    # ------------------------------------------------------------------
    def _write_json(self, entries: list[dict[str, Any]], *, session: str | None, character: str | None) -> None:
        payload = {
            "updated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "epoch": time.time(),
            "session": session,
            "character": character,
            "count": len(entries),
            "decisions": entries,
        }
        _atomic_write(self._json_path, json.dumps(payload, ensure_ascii=False))

    def _append_txt(self, e: dict[str, Any]) -> None:
        acts = ", ".join(_fmt_action(a) for a in e["actions"]) or ("choose %s" % e["choose_index"] if e["choose_index"] is not None else "-")
        line = (
            f"[{e['ts']}] seq={e['seq']} {e['phase']}/{e['source']} "
            f"{e['latency_ms']}ms :: {acts}"
        )
        try:
            with open(self._txt_path, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass


# ------------------------------------------------------------------ helpers
def _atomic_write(path: Path, text: str) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except OSError:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _fmt_action(a: dict[str, Any]) -> str:
    op = a.get("op", "?")
    bits = []
    for k in ("card_index", "potion_index", "target_slot", "option_index", "reward_index"):
        if a.get(k) is not None:
            bits.append(f"{k}={a[k]}")
    return f"{op}({','.join(bits)})" if bits else op


def _options_brief(obs: dict[str, Any]) -> list[dict[str, Any]]:
    out = []
    for o in obs.get("options") or []:
        out.append({
            "index": o.get("index"),
            "kind": o.get("kind"),
            "id": o.get("id"),
            "name": o.get("name"),
            "price": o.get("price"),
        })
    return out


def _brief(phase: str, obs: dict[str, Any]) -> str:
    """给观战端一行局面摘要（不含完整提示词）。"""
    p = obs.get("player") or {}
    parts: list[str] = []
    if phase == "combat":
        parts.append(f"HP {p.get('hp')}/{p.get('max_hp')} 能量 {p.get('energy')}/{p.get('max_energy')} 格挡 {p.get('block')}")
        enemies = obs.get("enemies") or []
        parts.append("敌: " + (", ".join(f"{e.get('slot')} {e.get('name') or e.get('id')} {e.get('hp')}" for e in enemies) or "无"))
        parts.append(f"手牌 {len(obs.get('hand') or [])} 张")
    elif phase == "shop":
        parts.append(f"金币 {p.get('gold')}，{len(obs.get('options') or [])} 个可选项")
    elif phase in ("card_reward", "relic", "rewards"):
        parts.append(f"{len(obs.get('options') or [])} 个可选项")
    elif phase == "map":
        parts.append(f"{len(obs.get('options') or [])} 个可选节点")
    else:
        if p.get("hp") is not None:
            parts.append(f"HP {p.get('hp')}/{p.get('max_hp')}")
        parts.append(phase)
    return " | ".join(str(x) for x in parts)
