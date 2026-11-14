"""模型命令文本 → 结构化动作，以及基于观测的防御式校验（技术方案 §13）。

- parse_reply：把 LLM 文本（PLAY/POTION/END_TURN/CHOOSE/TAKE/CARD/DONE/BUY/LEAVE）解析成
  契约里的原子动作列表 + choose_index/buy_indices，并保留 raw 原文供回放。
- validate：以“所答观测”为真源，剔除越界/类型不符的动作（card_index/potion_index/
  target_slot/choose_index/buy_indices）；全无效则交调用方走兜底。
"""
from __future__ import annotations

import re
from typing import Any

from .models import Decision, Observation

OPS = {
    "play_card", "use_potion", "end_turn", "choose_option", "take_reward",
    "pick_card_reward", "pick_relic", "buy_item", "leave_shop", "proceed",
}

# 本地 7B 常照抄观测里的方括号标记（如 `PLAY [1] -> [A]`、`POTION [P1] -> A`），
# 因此这里不用“整行严格正则”，而是：关键字前缀 + 首个整数 + 显式箭头后的字母，容错括号/大小写/多余空白。
_RE_INT = re.compile(r"\d+")
_RE_POTION_INT = re.compile(r"P?(\d+)", re.IGNORECASE)
_RE_TARGET = re.compile(r"(?:->|→|-?>)\s*\[?([A-Za-z])\]?")


def _first_int(s: str) -> int | None:
    m = _RE_INT.search(s)
    return int(m.group()) if m else None


def _target(s: str) -> str | None:
    m = _RE_TARGET.search(s)
    return m.group(1).upper() if m else None


def parse_reply(text: str, obs: Observation) -> Decision:
    """把模型原始回复解析成 Decision（未校验）。"""
    actions: list[dict[str, Any]] = []
    choose_index: int | None = None
    buy_indices: list[int] = []
    phase = obs.phase

    for raw_line in (text or "").splitlines():
        line_raw = raw_line.strip().strip("*` ")
        if not line_raw:
            continue
        u = line_raw.upper()

        if u.startswith("PLAY"):
            idx = _first_int(line_raw[4:])
            if idx is not None:
                actions.append({"op": "play_card", "card_index": idx, "target_slot": _target(line_raw)})
            continue
        if u.startswith("POTION"):
            m = _RE_POTION_INT.search(line_raw[6:])
            if m:
                actions.append({"op": "use_potion", "potion_index": int(m.group(1)), "target_slot": _target(line_raw)})
            continue
        if u in ("END_TURN", "ENDTURN", "END TRUN"):
            actions.append({"op": "end_turn"})
            continue
        if u.startswith("CHOOSE"):
            n = _first_int(line_raw[6:])
            if n is not None:
                choose_index = n
                actions.append({"op": "choose_option", "option_index": n})
            continue
        if u.startswith("TAKE"):
            n = _first_int(line_raw[4:])
            if n is not None:
                actions.append({"op": "take_reward", "reward_index": n})
            continue
        if u.startswith("CARD"):
            n = _first_int(line_raw[4:])
            if n is not None:
                choose_index = n
                actions.append({"op": "pick_card_reward", "option_index": n})
            continue
        if u.startswith("BUY"):
            n = _first_int(line_raw[3:])
            if n is not None:
                buy_indices.append(n)
                actions.append({"op": "buy_item", "option_index": n})
            continue
        if u in ("DONE", "PROCEED"):
            actions.append({"op": "proceed"})
            continue
        if u == "LEAVE":
            actions.append({"op": "leave_shop"})
            continue
        # 其它行忽略（模型可能夹带解释）

    return Decision(
        phase=phase,
        reply_to=obs.seq,
        session=obs.session,
        actions=actions,
        choose_index=choose_index,
        buy_indices=buy_indices,
        raw=text,
        source="llm",
    )


# ------------------------------------------------------------------ 校验
def validate(dec: Decision, obs: Observation) -> Decision:
    """剔除非法动作；返回可能被清空的结果。调用方据 actions 是否为空决定兜底。"""
    valid: list[dict[str, Any]] = []
    hand_n = len(obs.hand)
    hand = obs.hand
    _en = obs.player.get("energy")
    budget = _en if isinstance(_en, int) else None  # None → 不做能量约束（观测缺字段时保守放行）
    potions = obs.player.get("potions") or []
    # 药水可用序号集合（P 序号可能非连续）
    potion_idx = {p.get("index", i + 1) for i, p in enumerate(potions)}
    enemy_slots = {e.get("slot") for e in obs.enemies}
    options = obs.options
    option_max = len(options)
    option_indices = {o.get("index") for o in options}

    for a in dec.actions:
        op = a.get("op")
        if op not in OPS:
            continue
        ok = True
        if op == "play_card":
            ci = a.get("card_index")
            ok = isinstance(ci, int) and 1 <= ci <= hand_n
            ts = a.get("target_slot")
            if ok and ts and enemy_slots and ts not in enemy_slots:
                # 目标字母非法则降级为无目标（很多牌本就AoE/自助）
                a["target_slot"] = None
            # 能量预算：按顺序贪心扣减，剔除打不起的牌（X费吃满剩余能量）
            if ok and budget is not None and isinstance(ci, int) and 1 <= ci <= hand_n:
                cost = (hand[ci - 1].get("cost") or {})
                if cost.get("x"):
                    if budget > 0:
                        budget = 0
                    else:
                        ok = False
                else:
                    c = cost.get("energy")
                    if isinstance(c, int) and c >= 0:
                        if c <= budget:
                            budget -= c
                        else:
                            ok = False
                    # 费用缺失或异常(负值等) → 保守放行，但绝不让它反向放大预算
        elif op == "use_potion":
            pi = a.get("potion_index")
            ok = isinstance(pi, int) and pi in potion_idx
            ts = a.get("target_slot")
            if ok and ts:
                pobj = next((p for p in potions if p.get("index") == pi), None) or {}
                # 只有敌方目标药水（target=="single_enemy"）才允许带槽位；自身/友方/无目标药水一律去掉目标，
                # 与 C# 执行侧按 TargetType 解析对齐，避免把敌人误传给增益药水导致药水不生效。
                if pobj.get("target") != "single_enemy" or (enemy_slots and ts not in enemy_slots):
                    a["target_slot"] = None
        elif op in ("choose_option", "pick_card_reward", "take_reward", "buy_item"):
            oi = a.get("option_index") or a.get("reward_index")
            if op == "take_reward":
                oi = a.get("reward_index")
            ok = isinstance(oi, int) and (oi in option_indices or (option_max and 1 <= oi <= option_max))
        valid.append(a) if ok else None

    dec.actions = valid

    # 修正聚合字段
    if dec.choose_index is not None:
        if not (dec.choose_index == 0 or dec.choose_index in option_indices or 1 <= dec.choose_index <= option_max):
            dec.choose_index = None
    dec.buy_indices = [b for b in dec.buy_indices if b in option_indices or 1 <= b <= option_max]
    return dec


# ------------------------------------------------------------------ 兜底（大脑离线/测试用）
def fallback(obs: Observation) -> Decision:
    """安全默认：战斗=end_turn；选择/奖励/商店=首个可选项/直接推进。source=fallback。"""
    phase = obs.phase
    if phase == "combat":
        acts = [{"op": "end_turn"}]
    elif phase in ("map", "event", "relic", "rest", "card_reward", "card_select"):
        first = obs.options[0]["index"] if obs.options else 1
        acts = [{"op": "choose_option", "option_index": first}]
        return Decision(phase, obs.seq, obs.session, acts, choose_index=first, source="fallback")
    elif phase == "rewards":
        acts = [{"op": "proceed"}]
    elif phase == "shop":
        acts = [{"op": "leave_shop"}]
    else:
        acts = [{"op": "proceed"}]
    return Decision(phase, obs.seq, obs.session, acts, source="fallback")
