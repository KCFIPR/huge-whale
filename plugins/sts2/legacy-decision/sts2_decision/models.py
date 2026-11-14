"""观测/动作的轻量数据模型。

刻意保持“薄”：原始 dict 全量保留（契约 additionalProperties=true，未识别字段忽略），
只暴露大脑内部会反复用到的访问器。渲染、检索、校验分别由 prompt / memory / actions 负责。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Iterable


def _ids(items: Iterable[dict[str, Any]] | None) -> list[str]:
    out: list[str] = []
    for it in items or []:
        i = it.get("id")
        if isinstance(i, str) and i:
            out.append(i)
    return out


@dataclass
class Observation:
    raw: dict[str, Any]

    @classmethod
    def from_frame(cls, frame: dict[str, Any]) -> "Observation":
        return cls(raw=frame)

    # ---- 信封 ----
    @property
    def v(self) -> int:
        return int(self.raw.get("v", 0))

    @property
    def seq(self) -> int | None:
        return self.raw.get("seq")

    @property
    def session(self) -> str | None:
        return self.raw.get("session")

    # ---- 语义 ----
    @property
    def phase(self) -> str:
        return str(self.raw.get("phase", "menu"))

    @property
    def character(self) -> str | None:
        return self.raw.get("character")

    @property
    def player(self) -> dict[str, Any]:
        return self.raw.get("player") or {}

    @property
    def hand(self) -> list[dict[str, Any]]:
        return self.raw.get("hand") or []

    @property
    def enemies(self) -> list[dict[str, Any]]:
        return self.raw.get("enemies") or []

    @property
    def options(self) -> list[dict[str, Any]]:
        return self.raw.get("options") or []

    @property
    def piles(self) -> dict[str, Any]:
        return self.raw.get("piles") or {}

    @property
    def game_over(self) -> dict[str, Any]:
        return self.raw.get("game_over") or {}

    # ---- 在场实体 ID 归类（记忆检索/标注的主键集合，见方案 §4.3）----
    def in_screen_ids(self) -> dict[str, list[str]]:
        """返回按记忆桶分类的在场/可选实体 ID：cards/relics/enemies/options。"""
        cards = _ids(self.hand)
        # 抽/弃/耗牌堆里出现的卡也算“在场”，用于卡手统计标注
        for pile in ("draw", "discard", "exhaust"):
            cards += _ids(self.piles.get(pile))
        # 卡牌/遗物奖励、商店商品等选择项按 kind 归桶
        option_cards: list[str] = []
        option_relics: list[str] = []
        event_options: list[str] = []
        for opt in self.options:
            kind = opt.get("kind")
            oid = opt.get("id")
            if not isinstance(oid, str) or not oid:
                continue
            if kind == "card" or kind == "shop_card":
                option_cards.append(oid)
            elif kind in ("relic", "shop_relic"):
                option_relics.append(oid)
            elif kind in ("event_option",):
                event_options.append(oid)
        relics = _ids(self.player.get("relics")) + option_relics
        enemies = _ids(self.enemies)
        # 去重保序
        return {
            "cards": _dedup(cards + option_cards),
            "relics": _dedup(relics),
            "enemies": _dedup(enemies),
            "events": _dedup(event_options),
        }


@dataclass
class Decision:
    """大脑产出：结构化动作 + 保留模型原文。"""
    phase: str
    reply_to: int | None
    session: str | None
    actions: list[dict[str, Any]] = field(default_factory=list)
    choose_index: int | None = None
    buy_indices: list[int] = field(default_factory=list)
    raw: str | None = None
    source: str = "llm"  # llm|fallback|reflex|human
    confidence: float | None = None

    def to_frame(self) -> dict[str, Any]:
        frame: dict[str, Any] = {
            "v": 1,
            "type": "action",
            "session": self.session,
            "reply_to": self.reply_to,
            "phase": self.phase,
            "actions": self.actions,
            "meta": {"source": self.source, "confidence": self.confidence},
        }
        if self.choose_index is not None:
            frame["choose_index"] = self.choose_index
        if self.buy_indices:
            frame["buy_indices"] = self.buy_indices
        if self.raw is not None:
            frame["raw"] = self.raw
        return frame


def _dedup(seq: Iterable[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for x in seq:
        if x not in seen:
            seen.add(x)
            out.append(x)
    return out
