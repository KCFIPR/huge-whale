"""提示词与上下文窗口管理（技术方案 §3 / §4.3 的落地，纯 Python 侧渲染）。

新边界下 **壳只给结构化观测**，"观测→本地化文本 + 按需行内标注"全在这里做：
- build_system_prompt：系统核心（角色设定 + 命令协议 + 硬策略）；记忆不再是“整段自评”，
  而是 §build_summary（≤5 行）+ §render_observation 的行内标注。
- ContextWindow：本局最近 N 个决策轮的滑动窗口（FIFO），跨局 reset —— 保证单请求有界。
- render_observation：把结构化观测渲染成本地化文本，并对“在场实体”按记忆门槛追加一行标注。
"""
from __future__ import annotations

from collections import deque
from typing import Any

from .memory import MemoryStore
from .models import Observation


# ------------------------------------------------------------------ 系统核心提示词
_SYSTEM_ZH = """你是一位杰出的《杀戮尖塔2》玩家，正在实时游戏中做决策。你会收到游戏局面描述，必须只回复操作指令。

回复格式 — 严格遵守：

战斗回合：
- 每行打出一张牌：PLAY <卡牌序号> 或 PLAY <卡牌序号> -> <敌人字母>
- 卡牌序号为数字 [1], [2] …，敌人序号为字母 [A], [B] …
- 使用药水：POTION <P序号>（药水免费，不耗能量）。只有标注「需选敌人」的药水才追加 -> <敌人字母>；自身/友方/无目标药水只写 POTION <P序号>，不要乱加目标
- 打完牌结束回合，单独一行 END_TURN
- 若某张牌会抽牌/改变手牌，先不要写 END_TURN —— 系统会展示更新后的手牌让你继续

选择类决策（地图/事件/休息点/遗物/卡牌奖励/选牌）：
- 第一行只回复：CHOOSE <编号>
- 卡牌奖励不想加牌时，最后一项通常是“跳过”，按编号 CHOOSE 它即可

战斗奖励：
- TAKE <编号> 领取（金币/药水等，可多行）；CARD <编号> 选一张卡；最后 DONE 前进

商店：
- 每件 BUY <编号>，最后单独 LEAVE

策略指南：
- 生存优先，尽量格挡掉所有即将到来的伤害
- 优先构建牌组联动，不加入与流派不搭的牌
- 硬约束：一个回合内所有 PLAY 牌的费用之和 ≤ 当前能量（如能量 3，则最多打总费用 3 的牌，超出的牌一律不要写）。宁可少打，也绝不超能耗；在此前提下尽量用满能量、先打高价值牌
- 有机会时移除弱牌、优先构建牌组联动
- 局面里若某实体后标了“经验:”或“⚑”，是历史客观统计，作**弱参考**，别盲从

只输出操作指令，不要附加任何推理或解释。"""

_SYSTEM_EN = """You are an expert Slay the Spire 2 player making live decisions. Respond with ONLY action commands.

Combat: PLAY <idx> [-> <enemy letter>] per line; POTION P<idx> (free — append "-> <enemy letter>" ONLY for potions marked as needing an enemy target, otherwise no target); END_TURN alone last (omit END_TURN if a card changes your hand).
Choices: CHOOSE <number> on the first line.
Rewards: TAKE <number> (repeat), CARD <number>, then DONE.
Shop: BUY <number> (repeat), then LEAVE.
Strategy: survive first, block incoming damage, build synergy, spend energy efficiently, remove weak cards.
Inline "exp:" / flags after an entity are objective statistics — WEAK hints, do not blindly follow.
Output ONLY commands, no reasoning."""


def build_system_prompt(lang: str = "zh") -> str:
    return _SYSTEM_ZH if lang == "zh" else _SYSTEM_EN


# ------------------------------------------------------------------ 滑动窗口
class ContextWindow:
    """单局上下文窗口：保留最近 N 个决策轮（每轮 = 局面文本 + 模型回复）。"""

    def __init__(self, n: int) -> None:
        self.n = max(1, n)
        self._turns: deque[tuple[str, str]] = deque(maxlen=self.n)

    def reset(self, n: int | None = None) -> None:
        if n is not None and n != self.n:
            self.n = max(1, n)
            self._turns = deque(maxlen=self.n)
        self._turns.clear()

    def add_turn(self, user_text: str, assistant_text: str) -> None:
        self._turns.append((user_text, assistant_text))

    def messages(self) -> list[dict[str, str]]:
        out: list[dict[str, str]] = []
        for u, a in self._turns:
            out.append({"role": "user", "content": u})
            out.append({"role": "assistant", "content": a})
        return out

    def __len__(self) -> int:
        return len(self._turns)


# ------------------------------------------------------------------ 观测渲染
class PromptBuilder:
    def __init__(self, memory: MemoryStore, window_n: int, lang: str = "zh") -> None:
        self.memory = memory
        self.window = ContextWindow(window_n)
        self.lang = lang
        # 战斗"后果承接"跨请求状态：保存上一"新回合起点"的快照 + 已渲染承接行。
        # snap 用于与本次回合起点求差 → 得到上回合的净后果（HP 损失、格挡、敌方新增能力）。
        self._last_combat: dict[str, Any] = {"snap": None, "line": ""}

    # 组装一次决策请求的 messages —— **全塌缩 + 分层稳定前缀**（为强模型 + KV 缓存命中优化）：
    #   system = 规则 + 角色画像(build_summary) + 本局牌组总览(整局近乎稳定 → 稳定前缀)
    #   user   = 上一回合后果承接(每新回合变一次) + 当前局面渲染(每帧变, 置于末尾)
    # 关键：不再把整段原始历史窗口塞在中间。回合内改手牌重评时壳会重发完整观测(能量/手牌已是
    # 打完后现值)，跨回合状态又都在 powers/block/intents 现值里 —— 逐帧快照历史既冗余又切断
    # 稳定前缀。真正需要承接的只有"上一回合的后果"，压成一行放在 user 头部即可。
    def build_request(self, obs: Observation) -> list[dict[str, str]]:
        character = obs.character or "UNKNOWN"
        system = build_system_prompt(self.lang)
        # —— 稳定块（整局里几乎不变，最大化前缀命中）——
        stable: list[str] = []
        summary = self.memory.build_summary(character)
        if summary:
            header = "本角色画像(弱参考):" if self.lang == "zh" else "Character profile (weak hint):"
            stable.append(header + "\n" + "\n".join(f"- {line}" for line in summary))
        deck = self._deck_overview(obs)
        if deck:
            stable.append(deck)
        if stable:
            system += "\n\n" + "\n\n".join(stable)
        # —— 承接 + 当前局面（易变部分统一压到尾部）——
        carry = self.carryover(obs)
        current = self.render(obs)
        user = (carry + "\n\n" + current) if carry else current
        return [{"role": "system", "content": system}, {"role": "user", "content": user}]

    # ---- 本局牌组总览（#5）：从抽/弃/耗牌堆 + 手牌聚合，按名去重计数。整局仅在拿/移除牌后变。----
    def _deck_overview(self, obs: Observation) -> str:
        from collections import Counter
        zh = self.lang == "zh"
        counter: "Counter[str]" = Counter()
        def add(cards):
            for c in cards or []:
                nm = c.get("name") or c.get("id")
                if nm:
                    counter[nm] += 1
        piles = obs.piles or {}
        for k in ("draw", "discard", "exhaust"):
            add(piles.get(k))
        add(obs.hand)
        if not counter:
            return ""
        total = sum(counter.values())
        parts = [
            (f"{n}x{c}" if c > 1 else n)
            for n, c in sorted(counter.items(), key=lambda kv: (-kv[1], kv[0]))
        ]
        head = f"本局牌组({total}张): " if zh else f"Your deck ({total}): "
        return head + ", ".join(parts)

    # ---- 上一回合后果承接（#7）：只在"新回合起点"重算，回合内重评复用缓存行。----
    def carryover(self, obs: Observation) -> str:
        zh = self.lang == "zh"
        if obs.phase != "combat":
            self.reset_combat()
            return ""
        p = obs.player or {}
        en, men = p.get("energy"), p.get("max_energy")
        is_new_turn = en is not None and en == men  # 能量刷新 → 玩家新回合起点
        snap = {
            "hp": p.get("hp"), "block": p.get("block"),
            "powers": {q.get("id"): q.get("stacks") for q in (p.get("powers") or [])},
            "enemy_powers": {
                e.get("id"): {q.get("id"): q.get("stacks") for q in (e.get("powers") or [])}
                for e in obs.enemies
            },
        }
        if not is_new_turn:
            return self._last_combat.get("line") or ""  # 回合内：沿用上回合承接行
        prev = self._last_combat.get("snap")
        line = ""
        bits: list[str] = []
        if prev is not None:
            if isinstance(prev.get("hp"), int) and isinstance(p.get("hp"), int):
                d = p.get("hp") - prev["hp"]
                if d:
                    bits.append(f"HP {prev['hp']}→{p.get('hp')}({d:+d})" if zh else f"HP {prev['hp']}→{p.get('hp')} ({d:+d})")
            bits += self._power_diff_zh(prev["powers"], snap["powers"], zh)
            bits += self._enemy_power_diff_zh(prev["enemy_powers"], snap["enemy_powers"], zh)
        if bits:
            line = ("承接·上回合后果: " if zh else "Carry-over · last turn: ") + "; ".join(bits)
        self._last_combat = {"snap": snap, "line": line}
        return line

    @staticmethod
    def _power_diff_zh(old: dict, new: dict, zh: bool) -> list[str]:
        out: list[str] = []
        for k, v in (new or {}).items():
            ov = (old or {}).get(k)
            if ov != v:
                label = f"{k}{'→' if not zh else ''}{v}" if ov is None else f"{k}:{ov}→{v}"
                out.append(("我方新增/变化 " if zh else "ally ") + label)
        for k in (old or {}):
            if k not in (new or {}):
                out.append(f"{k}消失" if zh else f"{k} gone")
        return out

    @staticmethod
    def _enemy_power_diff_zh(old: dict, new: dict, zh: bool) -> list[str]:
        out: list[str] = []
        for eid, powers in (new or {}).items():
            op = (old or {}).get(eid) or {}
            for k, v in powers.items():
                if op.get(k) != v:
                    out.append(f"敌[{eid}]{k}:{v}")
        return out

    def reset_combat(self) -> None:
        self._last_combat = {"snap": None, "line": ""}

    def note(self, character: str, bucket: str, eid: str | None) -> str:
        """在场实体的行内标注后缀（含前导空格）；无标注返回空串。"""
        if not eid:
            return ""
        ann = self.memory.annotation(character, bucket, eid)
        if not ann:
            return ""
        tag = "经验:" if ann.startswith("经验") else "⚑ "
        return f"  <<{tag}{ann}>>" if not ann.startswith("经验") else f"  <<{ann}>>"

    def render(self, obs: Observation) -> str:  # noqa: C901 - 分阶段渲染，分支多属正常
        character = obs.character or "UNKNOWN"
        phase = obs.phase
        fn = {
            "combat": self._render_combat,
            "map": self._render_map,
            "event": self._render_choice,
            "rewards": self._render_rewards,
            "card_reward": self._render_card_reward,
            "relic": self._render_choice,
            "rest": self._render_choice,
            "shop": self._render_shop,
            "card_select": self._render_card_select,
            "game_over": self._render_game_over,
            "menu": self._render_menu,
        }.get(phase, self._render_choice)
        return fn(obs, character)

    # ---- 地图：当前位置/资源 + 可达节点（节点 kind=map_node，其 id 常为房间/精英类型，查 enemies 桶）----
    def _render_map(self, obs: Observation, character: str) -> str:
        zh = self.lang == "zh"
        out = ["=== 地图 — 选择下一个房间 ===" if zh else "=== MAP — CHOOSE NEXT ROOM ==="]
        out += self._player_line(obs, character) if obs.player else []
        out.append("可选的下一个房间：" if zh else "Available next rooms:")
        for opt in obs.options:
            meta = opt.get("meta") or {}
            pos = f" (行{meta.get('row')},列{meta.get('col')})" if meta else ""
            note = self.note(character, "enemies", opt.get("id"))
            out.append(f"  [{opt.get('index')}] {opt.get('name') or opt.get('id')}{pos}".rstrip() + note)
        out.append("")
        out.append("请回复 CHOOSE <编号>。" if zh else "Reply with CHOOSE <number>.")
        return "\n".join(out)

    # ---- 通用小工具 ----
    def _player_line(self, obs: Observation, character: str) -> list[str]:
        p = obs.player
        lines: list[str] = []
        hp, mhp, blk = p.get("hp"), p.get("max_hp"), p.get("block")
        en, men = p.get("energy"), p.get("max_energy")
        gold = p.get("gold")
        stars = p.get("stars")
        head = f"生命值: {hp}/{mhp} | 格挡: {blk} | 能量: {en}/{men}"
        if stars is not None:
            head += f" | 星光: {stars}"
        if gold is not None:
            head += f" | 金币: {gold}"
        lines.append(head)
        relics = p.get("relics") or []
        if relics:
            rtxt = ", ".join(f"{(r.get('name') or r.get('id'))}{self.note(character, 'relics', r.get('id'))}" for r in relics)
            lines.append(f"遗物: {rtxt}")
        powers = p.get("powers") or []
        if powers:
            lines.append("能力: " + ", ".join(f"{(q.get('name') or q.get('id'))}{q.get('stacks','')}" for q in powers))
        return lines

    # ---- 战斗算术（#4）：把小模型算不准、但精确可得的数字算好喂进去，直接针对"能量用不满/忘格挡"。----
    def _combat_math(self, obs: Observation) -> str:
        zh = self.lang == "zh"
        p = obs.player or {}
        en, men = p.get("energy"), p.get("max_energy")
        blk = p.get("block") or 0
        bits: list[str] = []
        # 能量 vs 手牌可打出（非 X 费）费用合计
        if en is not None:
            cost_sum = 0
            for c in obs.hand or []:
                if not c.get("playable", True):
                    continue
                cost = c.get("cost") or {}
                if cost.get("x"):
                    continue
                e = cost.get("energy")
                if isinstance(e, int) and e >= 0:
                    cost_sum += e
            seg = f"能量 {en}/{men}" if zh else f"Energy {en}/{men}"
            if cost_sum:
                seg += f"，手牌可出费用合计 {cost_sum}" if zh else f", playable cost sum {cost_sum}"
            seg += (f"；⚠本回合所选 PLAY 费用之和须 ≤ {en}" if zh
                    else f"; PLAY costs this turn must sum ≤ {en}")
            bits.append(seg)
        # 来袭伤害（各攻击意图 value 求和；value 已是多段合计）vs 格挡 → 未挡净值
        incoming = 0
        any_attack = False
        for e in obs.enemies or []:
            for it in (e.get("intents") or []):
                if it.get("kind") == "attack":
                    v = it.get("value")
                    if isinstance(v, int):
                        incoming += v
                        any_attack = True
        if any_attack or blk:
            net = max(0, incoming - (blk or 0))
            seg = (f"预计来袭 {incoming}｜格挡 {blk}｜未挡 {net}" if zh
                   else f"incoming {incoming} | block {blk} | unblocked {net}")
            if net > 0 and isinstance(en, int) and en > 0:
                seg += "（有能量，优先补格挡）" if zh else " (have energy — consider blocking)"
            bits.append(seg)
        if not bits:
            return ""
        return ("▸ 算术(客观): " if zh else "▸ Math (objective): ") + "; ".join(bits)

    def _render_combat(self, obs: Observation, character: str) -> str:
        zh = self.lang == "zh"
        out = ["=== 战斗 — 你的回合 ===" if zh else "=== COMBAT — YOUR TURN ==="]
        out += self._player_line(obs, character)
        math_line = self._combat_math(obs)
        if math_line:
            out.append(math_line)

        hand = obs.hand
        out.append("" )
        out.append("手牌：" if zh else "Hand:")
        for i, c in enumerate(hand):
            cost = c.get("cost") or {}
            cs = "X" if cost.get("x") else cost.get("energy")
            star = cost.get("stars")
            cost_s = f"{cs}能量" if not star else f"{cs}能量+{star}星光"
            flag = "" if c.get("playable", True) else ("(无法打出)" if zh else "(UNPLAYABLE)")
            tgt = ""
            if c.get("target") == "single_enemy":
                tgt = " [单体敌人]" if zh else " [Single Enemy]"
            line = f"  [{i + 1}] {c.get('name') or c.get('id')} ({c.get('type')}, {cost_s}){tgt}{flag} — {c.get('description') or ''}"
            line += self.note(character, "cards", c.get("id"))
            out.append(line)

        piles = obs.piles
        if piles:
            for k, lab in (("draw", "抽牌堆"), ("discard", "弃牌堆"), ("exhaust", "消耗牌堆")):
                arr = piles.get(k)
                if arr is None:
                    continue
                if k == "exhaust" and not arr:
                    continue
                names = ", ".join(x.get("name") or x.get("id", "?") for x in arr)
                out.append(f"{lab} ({len(arr)}): {names}")

        potions = self._potions(obs, character)
        if potions:
            out.append("")
            out.append(potions)

        enemies = obs.enemies
        if enemies:
            out.append("")
            out.append("敌人：" if zh else "Enemies:")
            for e in enemies:
                powers = ", ".join(f"{q.get('name') or q.get('id')}{q.get('stacks','')}" for q in (e.get("powers") or []))
                pw = f" | 能力: {powers}" if powers else ""
                out.append(f"  [{e.get('slot')}] {e.get('name') or e.get('id')} — HP: {e.get('hp')}/{e.get('max_hp')} | 格挡: {e.get('block')}{pw}"
                           + self.note(character, "enemies", e.get("id")))
                intents = e.get("intents") or []
                is_ = ", ".join(self._intent(x, zh) for x in intents)
                out.append(f"       意图: {is_}" if zh else f"       Intent: {is_}")

        out.append("")
        _enq = (obs.player or {}).get("energy")
        if isinstance(_enq, int):
            q = (f"这回合打哪些牌/用哪些药水？(PLAY/POTION … END_TURN；所选 PLAY 费用之和须 ≤ {_enq})" if zh
                 else f"Which cards/potions this turn? (PLAY/POTION ... END_TURN; PLAY costs must sum ≤ {_enq})")
        else:
            q = ("这回合打哪些牌/用哪些药水？(PLAY/POTION … END_TURN)" if zh
                 else "Which cards/potions this turn? (PLAY/POTION ... END_TURN)")
        out.append(q)
        return "\n".join(out)

    def _intent(self, x: dict[str, Any], zh: bool) -> str:
        kind = x.get("kind", "?")
        val = x.get("value")
        m = {"attack": "攻击", "block": "格挡", "buff": "强化", "debuff": "减益", "escape": "逃跑", "sleep": "沉睡", "unknown": "?"}
        if kind == "attack" and val is not None:
            return f"攻击 {val}" if zh else f"Attack {val}"
        lab = m.get(kind, kind)
        return f"{lab} {val}".strip() if val is not None else lab

    def _potions(self, obs: Observation, character: str) -> str:
        ps = obs.player.get("potions") or []
        if not ps:
            return ""
        lines = ["药水："]
        for i, p in enumerate(ps):
            idx = p.get("index", i + 1)
            tgt = {
                "single_enemy": "（需选敌人）",
                "single_ally": "（选友方，自动）",
                "self": "（自身，自动）",
            }.get(p.get("target"), "（无目标，自动）")
            lines.append(f"  [P{idx}] {p.get('name') or p.get('id')} {tgt}— {p.get('description') or ''}"
                         + self.note(character, "cards", p.get("id")))
        return "\n".join(lines)

    # ---- 选择类（地图/事件/休息点/遗物）----
    def _render_choice(self, obs: Observation, character: str) -> str:
        zh = self.lang == "zh"
        head = {
            "map": "=== 地图 — 选择下一个房间 ===",
            "event": "=== 事件 ===",
            "rest": "=== 休息点 ===",
            "relic": "=== 选择遗物 ===",
        }.get(obs.phase, "=== 选择 ===")
        out = [head if zh else head]
        out += self._player_line(obs, character) if obs.player else []
        out.append("可选项：" if zh else "Options:")
        for opt in obs.options:
            bucket = self._bucket_for_option(opt.get("kind"))
            note = self.note(character, bucket, opt.get("id")) if bucket else ""
            desc = opt.get("description")
            body = f"{opt.get('name') or opt.get('id') or ''}"
            if desc:
                body += f" — {desc}"
            out.append(f"  [{opt.get('index')}] {body}".rstrip() + note)
        out.append("")
        out.append("请回复 CHOOSE <编号>。" if zh else "Reply with CHOOSE <number>.")
        return "\n".join(out)

    def _bucket_for_option(self, kind: str | None) -> str | None:
        return {
            "card": "cards", "shop_card": "cards",
            "relic": "relics", "shop_relic": "relics", "shop_potion": "goods",
            "event_option": "events",
            "map_node": "enemies", "rest_option": None, "reward": None, "proceed": None, "other": None,
        }.get(kind or "", None)

    def _render_card_reward(self, obs: Observation, character: str) -> str:
        zh = self.lang == "zh"
        out = ["=== 卡牌奖励 ===" if zh else "=== CARD REWARD ==="]
        out.append("选一张加入牌组：" if zh else "Choose a card to add:")
        for opt in obs.options:
            desc = opt.get("description") or ""
            line = f"  [{opt.get('index')}] {opt.get('name') or opt.get('id')} ({opt.get('type')}, {opt.get('cost',{}).get('energy')}能量, {opt.get('rarity')}) — {desc}"
            line += self.note(character, "cards", opt.get("id"))
            out.append(line)
        out.append("")
        out.append("请回复 CHOOSE <编号>（最后一项常为跳过）。" if zh else "Reply CHOOSE <number> (last option is usually Skip).")
        return "\n".join(out)

    def _render_rewards(self, obs: Observation, character: str) -> str:
        zh = self.lang == "zh"
        out = ["=== 奖励 ===" if zh else "=== REWARDS ==="]
        out.append("可领取（可多个 TAKE，卡用 CARD，最后 DONE）：" if zh
                   else "Take multiple via TAKE; pick card via CARD; then DONE:")
        for opt in obs.options:
            out.append(f"  [{opt.get('index')}] {opt.get('name') or opt.get('id') or ''} — {opt.get('description') or ''}".rstrip(" —"))
        card_opts = [o for o in obs.options if o.get("kind") == "card"]
        if card_opts:
            out.append("卡牌选项：" if zh else "Card choices:")
            for opt in card_opts:
                out.append(f"  CARD [{opt.get('index')}] {opt.get('name') or opt.get('id')} — {opt.get('description') or ''}"
                           + self.note(character, "cards", opt.get("id")))
        out.append("")
        out.append("示例: TAKE 1 / CARD 2 / DONE" if zh else "Example: TAKE 1 / CARD 2 / DONE")
        return "\n".join(out)

    def _render_shop(self, obs: Observation, character: str) -> str:
        zh = self.lang == "zh"
        p = obs.player
        out = ["=== 商店 ===" if zh else "=== SHOP ==="]
        out.append(f"金币: {p.get('gold')} | 生命值: {p.get('hp')}/{p.get('max_hp')}" if zh
                   else f"Gold: {p.get('gold')} | HP: {p.get('hp')}/{p.get('max_hp')}")
        out.append("可购买（每件 BUY <编号>，最后 LEAVE）：" if zh else "Buy via BUY <number>; then LEAVE:")
        for opt in obs.options:
            bucket = self._bucket_for_option(opt.get("kind"))
            note = self.note(character, bucket, opt.get("id")) if bucket else ""
            afford = "" if opt.get("affordable", True) else ("(金币不足)" if zh else "(NOT ENOUGH GOLD)")
            out.append(f"  [{opt.get('index')}] {opt.get('name') or opt.get('id')} — {opt.get('price')}g{afford}"
                       + (opt.get("description") and f" {opt['description']}" or "") + note)
        out.append("")
        out.append("不买则直接 LEAVE。" if zh else "Reply LEAVE to buy nothing.")
        return "\n".join(out)

    def _render_card_select(self, obs: Observation, character: str) -> str:
        zh = self.lang == "zh"
        out = ["=== 战斗内选牌 ===" if zh else "=== IN-COMBAT CARD SELECT ==="]
        extras = obs.raw.get("extras") or {}
        need = extras.get("select_count")
        if need is not None:
            out.append(f"需选择 {need} 张牌：" if zh else f"Choose {need} card(s):")
        for i, c in enumerate(obs.hand or obs.options):
            out.append(f"  [{c.get('index', i + 1)}] {c.get('name') or c.get('id')} — {c.get('description') or ''}"
                       + self.note(character, "cards", c.get("id")))
        out.append("")
        out.append("请回复 CHOOSE <编号>。" if zh else "Reply CHOOSE <number>.")
        return "\n".join(out)

    def _render_game_over(self, obs: Observation, character: str) -> str:
        go = obs.game_over or {}
        zh = self.lang == "zh"
        out = ["=== 游戏结束 ===" if zh else "=== GAME OVER ==="]
        out.append(f"结果: {go.get('result')} | 楼层: {go.get('floor')} | 致死: {go.get('killed_by')}")
        return "\n".join(out)

    def _render_menu(self, obs: Observation, character: str) -> str:
        return "=== 主菜单 ===" if self.lang == "zh" else "=== MENU ==="
