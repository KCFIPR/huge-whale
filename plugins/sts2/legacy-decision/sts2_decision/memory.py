"""跨进程持久、按角色分桶的客观记忆库（技术方案 §4 的落地）。

设计要点：
- **只存客观计数**（被提供/被拿/卡手回合/遭遇胜负/事件选项增量…），不存模型感想；
- **固定文件名 + 启动加载**：修复现状“带时间戳只写不读、重开归零”的问题；
- **按需标注**：仅当实体样本量 `n >= min_sample_for_annotation` 才产出自动标注；
  人工/压缩 `seed_note` 不受门槛限制，始终注入；
- **可淘汰**：每桶条目数封顶，长期不见的陈旧条目按半衰期降置信、超cap按低样本清理。

一个角色一个 JSON 文件（memory/<CHARACTER>.json）。全局人工种子在 memory/_seeds.json，
按 character->bucket->entityId->note 合并进对应记录。
"""
from __future__ import annotations

import json
import math
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any

BUCKETS = ("cards", "relics", "enemies", "events", "goods")


# 各桶默认记录（计数类字段），新实体首次出现时按此初始化
def _default_record(bucket: str) -> dict[str, Any]:
    base = {"n": 0, "last_seen_run": 0, "seed_note": None}
    if bucket == "cards":
        base.update({
            "offered": 0, "taken": 0, "skipped": 0,
            "playable_unplayed_turns": 0, "stuck_to_energy_turns": 0,
            "runs_in_final_deck": 0,
            "sum_floor_when_taken": 0, "wins_when_taken": 0, "taken_runs": 0,
        })
    elif bucket == "relics":
        base.update({
            "obtained": 0, "runs_with": 0, "wins_with": 0, "sum_floor_with": 0,
        })
    elif bucket == "enemies":
        base.update({
            "encounters": 0, "wins": 0, "losses": 0, "sum_hp_loss": 0.0,
        })
    elif bucket == "events":
        base.update({
            # 事件按选项索引分别累计：options["1"]={picks, sum_hp_delta, sum_gold_delta, n}
            "options": {},
        })
    elif bucket == "goods":
        base.update({
            "bought": 0, "seen": 0, "sum_price_paid": 0,
        })
    return base


@dataclass
class MemoryStore:
    root: str
    min_sample: int = 3
    seed_always_inject: bool = True
    entry_cap: int = 50
    decay_half_life_runs: int = 25
    memory_enabled: bool = True

    _cache: dict[str, dict[str, Any]] = None      # type: ignore[assignment]
    _seeds: dict[str, Any] = None                  # type: ignore[assignment]
    _dirty: set[str] = None                         # type: ignore[assignment]

    def __post_init__(self) -> None:
        self._cache = {}
        self._dirty = set()
        self._seeds = self._load_seeds()
        Path(self.root).mkdir(parents=True, exist_ok=True)

    # ------------------------------------------------------------------ 载入 / 落盘
    def _path(self, character: str) -> Path:
        safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in character)
        return Path(self.root) / f"{safe}.json"

    def bucket(self, character: str) -> dict[str, Any]:
        """取（或首次从磁盘加载）某角色的记忆桶。"""
        character = character or "UNKNOWN"
        if character not in self._cache:
            data = self._load(character)
            self._cache[character] = data
        return self._cache[character]

    def _load(self, character: str) -> dict[str, Any]:
        p = self._path(character)
        data = self._empty_bucket()
        if p.exists():
            try:
                loaded = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    data = self._normalize(loaded)
            except Exception:  # noqa: BLE001 - 损坏则重建，绝不让大脑因记忆崩
                data = self._empty_bucket()
        # 载入后立即套用该角色 + 通用的人工种子（不落盘，除非后续有写入）
        self._seeds_for(character, data)
        return data

    def _empty_bucket(self) -> dict[str, Any]:
        return {
            "schema": 1,
            "run_count": 0,
            "build_summary": [],          # list[str]，≤ build_summary_line_cap
            **{b: {} for b in BUCKETS},
        }

    def _normalize(self, data: dict[str, Any]) -> dict[str, Any]:
        merged = self._empty_bucket()
        merged.update({k: v for k, v in data.items() if k in merged})
        for b in BUCKETS:
            if b not in merged or not isinstance(merged[b], dict):
                merged[b] = {}
        return merged

    def flush(self) -> None:
        for character in list(self._dirty):
            self._save(character)
        self._dirty.clear()

    def _save(self, character: str) -> None:
        data = self._cache.get(character)
        if data is None:
            return
        try:
            tmp = self._path(character).with_suffix(".json.tmp")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            os.replace(tmp, self._path(character))
        except Exception:  # noqa: BLE001
            pass

    def _load_seeds(self) -> dict[str, Any]:
        p = Path(self.root) / "_seeds.json"
        if p.exists():
            try:
                return json.loads(p.read_text(encoding="utf-8"))
            except Exception:  # noqa: BLE001
                return {}
        return {}

    def _seeds_for(self, character: str, raw: dict[str, Any]) -> dict[str, Any]:
        """把 _seeds.json 里对应角色（及 '*' 通用）的 seed_note 落到内存记录上。"""
        if not self._seeds:
            return {}
        applied: dict[str, Any] = {}
        scope = {}
        scope.update(self._seeds.get("*", {}) or {})
        scope.update(self._seeds.get(character, {}) or {})
        for bucket, entries in scope.items():
            if bucket not in BUCKETS or not isinstance(entries, dict):
                continue
            target = raw.get(bucket)
            if not isinstance(target, dict):
                continue
            for eid, note in entries.items():
                rec = target.setdefault(eid, _default_record(bucket))
                if isinstance(note, str) and note:
                    rec["seed_note"] = note
                    applied.setdefault(bucket, []).append(eid)
        return applied

    def apply_seeds(self, character: str) -> None:
        data = self.bucket(character)
        self._seeds_for(character, data)

    # ------------------------------------------------------------------ 更新（客观计数，只累加）
    def note_run_start(self, character: str) -> None:
        # run_count 在局末 +1；这里仅确保桶已加载 + 种子已套
        data = self.bucket(character)
        self._seeds_for(character, data)

    def update_from_sensor(self, character: str, events: list[dict[str, Any]], run_index: int | None = None) -> None:
        """处理壳上报的客观事实流（sensor.events）。全部是计数/求和。"""
        if not self.memory_enabled:
            return
        character = character or "UNKNOWN"
        data = self.bucket(character)
        run_index = run_index if run_index is not None else data["run_count"]
        for ev in events or []:
            kind = ev.get("kind")
            eid = ev.get("id")
            if not eid:
                continue
            if kind == "card_offered":
                rec = self._ensure(data, "cards", eid, run_index)
                rec["offered"] += 1
                rec["n"] = max(rec["n"], rec["offered"])
            elif kind == "card_taken":
                rec = self._ensure(data, "cards", eid, run_index)
                rec["taken"] += 1
                rec["n"] = max(rec["n"], rec["offered"])
            elif kind == "card_skipped":
                rec = self._ensure(data, "cards", eid, run_index)
                rec["skipped"] += 1
            elif kind == "card_playable_unplayed":
                rec = self._ensure(data, "cards", eid, run_index)
                rec["playable_unplayed_turns"] += int(ev.get("detail", {}).get("count", 1) or 1)
            elif kind == "card_stuck":
                rec = self._ensure(data, "cards", eid, run_index)
                rec["stuck_to_energy_turns"] += int(ev.get("detail", {}).get("count", 1) or 1)
            elif kind == "relic_obtained":
                rec = self._ensure(data, "relics", eid, run_index)
                rec["obtained"] += 1
            elif kind == "encounter_result":
                rec = self._ensure(data, "enemies", eid, run_index)
                rec["encounters"] += 1
                rec["n"] = rec["encounters"]
                win = bool(ev.get("win"))
                rec["wins" if win else "losses"] += 1
                hp_loss = ev.get("hp_delta")
                if isinstance(hp_loss, (int, float)):
                    rec["sum_hp_loss"] += abs(hp_loss)
            elif kind == "event_choice_result":
                rec = self._ensure(data, "events", eid, run_index)
                opt = str(ev.get("opt_index", "?"))
                o = rec["options"].setdefault(opt, {"picks": 0, "sum_hp_delta": 0.0, "sum_gold_delta": 0.0, "n": 0})
                o["picks"] += 1
                o["n"] += 1
                rec["n"] = max(rec["n"], o["n"])
                if isinstance(ev.get("hp_delta"), (int, float)):
                    o["sum_hp_delta"] += ev["hp_delta"]
                if isinstance(ev.get("gold_delta"), (int, float)):
                    o["sum_gold_delta"] += ev["gold_delta"]
            elif kind == "shop_purchase":
                rec = self._ensure(data, "goods", eid, run_index)
                rec["bought"] += 1
                if isinstance(ev.get("price_paid"), (int, float)):
                    rec["sum_price_paid"] += ev["price_paid"]
            # 未识别 kind：忽略（向前兼容）
        self._dirty.add(character)

    def update_from_run_result(self, character: str, rr: dict[str, Any]) -> None:
        """局末聚合：最终卡组/遗物计入 runs_in_final_deck / runs_with 及胜负、楼层。"""
        if not self.memory_enabled:
            return
        character = character or "UNKNOWN"
        data = self.bucket(character)
        data["run_count"] = int(data.get("run_count", 0)) + 1
        run_index = data["run_count"]
        win = rr.get("result") == "victory"
        floor = int(rr.get("floor") or 0)
        for cid in rr.get("final_deck_ids") or []:
            rec = self._ensure(data, "cards", cid, run_index)
            rec["runs_in_final_deck"] += 1
        for rid in rr.get("final_relic_ids") or []:
            rec = self._ensure(data, "relics", rid, run_index)
            rec["runs_with"] += 1
            rec["sum_floor_with"] += floor
            rec["n"] = rec["runs_with"]
            if win:
                rec["wins_with"] += 1
        # 卡/遗物“拿后到终局”的胜负与楼层：由 taken 事件 + 本局结果回补
        # （M1 简化：对最终卡组记录 taken_runs/wins/floor 汇总）
        for cid in rr.get("final_deck_ids") or []:
            rec = data["cards"].get(cid)
            if rec is not None:
                rec["taken_runs"] += 1
                rec["sum_floor_when_taken"] += floor
                rec["n"] = max(rec["n"], rec["offered"], rec["taken_runs"])
                if win:
                    rec["wins_when_taken"] += 1
        self._prune_stale(data, run_index)
        self._dirty.add(character)

    def _ensure(self, data: dict[str, Any], bucket: str, eid: str, run_index: int) -> dict[str, Any]:
        rec = data[bucket].get(eid)
        if rec is None:
            rec = _default_record(bucket)
            # 通用（角色无关）种子；角色级种子由 _seeds_for / apply_seeds 覆盖
            rec["seed_note"] = self._seed_note(bucket, eid)
            data[bucket][eid] = rec
        rec["last_seen_run"] = run_index
        return rec

    def _seed_note(self, bucket: str, eid: str) -> str | None:
        for scope in ("*",):  # 通用种子（角色无关）在此扩展；角色级由 _seeds_for 覆盖
            note = (self._seeds.get(scope, {}) or {}).get(bucket, {}).get(eid)
            if isinstance(note, str) and note:
                return note
        return None

    # ------------------------------------------------------------------ 陈旧治理
    def _prune_stale(self, data: dict[str, Any], run_index: int) -> None:
        for bucket in BUCKETS:
            entries: dict[str, Any] = data[bucket]
            if len(entries) <= self.entry_cap:
                continue
            # 超cap：按 (置信衰减后得分, n) 从低到高裁到 cap
            scored = sorted(
                entries.items(),
                key=lambda kv: (self._confidence(kv[1], run_index), kv[1].get("n", 0)),
            )
            for eid, _ in scored[: len(entries) - self.entry_cap]:
                entries.pop(eid, None)

    def _confidence(self, rec: dict[str, Any], run_index: int) -> float:
        """样本量给基线置信，陈旧度按半衰期指数衰减（人工种子视为高置信不衰减）。"""
        if rec.get("seed_note"):
            return 999.0
        n = rec.get("n", 0)
        base = math.log2(1 + n)
        age = max(0, run_index - rec.get("last_seen_run", 0))
        decay = 0.5 ** (age / max(1, self.decay_half_life_runs))
        return base * decay

    # ------------------------------------------------------------------ 检索 / 标注
    def annotation(self, character: str, bucket: str, eid: str) -> str | None:
        """为在场实体产出**行内标注**；未达门槛且无种子 -> None。"""
        if not self.memory_enabled:
            return None
        data = self.bucket(character)
        rec = data.get(bucket, {}).get(eid)
        if rec is None:
            return None
        seed = rec.get("seed_note")
        if isinstance(seed, str) and seed.strip() and self.seed_always_inject:
            return seed.strip()
        if rec.get("n", 0) < self.min_sample:
            return None
        return self._auto_note(bucket, rec)

    def _auto_note(self, bucket: str, rec: dict[str, Any]) -> str | None:
        if bucket == "cards":
            parts: list[str] = []
            if rec.get("offered"):
                parts.append(f"见{rec['offered']}次·拿{rec.get('taken',0)}")
            if rec.get("playable_unplayed_turns", 0) + rec.get("stuck_to_energy_turns", 0) >= 2:
                parts.append(f"易卡手{rec['playable_unplayed_turns'] + rec['stuck_to_energy_turns']}回合")
            tr = rec.get("taken_runs", 0)
            if tr >= self.min_sample:
                wr = 100.0 * rec.get("wins_when_taken", 0) / tr
                parts.append(f"带它胜率{wr:.0f}%(样本{tr})")
            return ("经验:" + " ".join(parts)) if parts else None
        if bucket == "relics":
            rw = rec.get("runs_with", 0)
            if rw >= self.min_sample:
                wr = 100.0 * rec.get("wins_with", 0) / rw
                avgf = rec.get("sum_floor_with", 0) / rw
                return f"经验:带它均层{avgf:.0f}·胜率{wr:.0f}%(样本{rw})"
            return None
        if bucket == "enemies":
            enc = rec.get("encounters", 0)
            if enc >= self.min_sample:
                wr = 100.0 * rec.get("wins", 0) / enc
                avg = rec.get("sum_hp_loss", 0.0) / enc
                return f"经验:遇{enc}次·胜{wr:.0f}%·均损{avg:.0f}HP"
            return None
        if bucket == "events":
            best = None
            for opt, o in (rec.get("options") or {}).items():
                if o.get("n", 0) >= self.min_sample:
                    line = f"选项{opt}:选{o['n']}次 HP均{o['sum_hp_delta']/o['n']:+.0f} 金均{o['sum_gold_delta']/o['n']:+.0f}"
                    best = (best + " | " + line) if best else "经验:" + line
            return best
        if bucket == "goods":
            if rec.get("bought", 0) >= self.min_sample:
                return f"经验:买过{rec['bought']}次"
            return None
        return None

    # ------------------------------------------------------------------ 反射路径快照（记忆感知兜底）
    def snapshot(self, character: str) -> dict[str, Any]:
        """给壳的轻量每实体评级：cards/relics/enemies -> score（越大越优/越危险）。"""
        if not self.memory_enabled:
            return {}
        data = self.bucket(character)
        snap: dict[str, Any] = {"run_count": data.get("run_count", 0), "cards": {}, "relics": {}, "enemies": {}}
        for eid, rec in data["cards"].items():
            snap["cards"][eid] = {
                "n": rec.get("n", 0),
                "score": _range(rec.get("wins_when_taken", 0) - rec.get("taken_runs", 0) - rec.get("skipped", 0) * 0.5),
            }
        for eid, rec in data["relics"].items():
            rw = rec.get("runs_with", 0) or 1
            snap["relics"][eid] = {"n": rec.get("n", 0), "score": _range(100.0 * rec.get("wins_with", 0) / rw)}
        for eid, rec in data["enemies"].items():
            enc = rec.get("encounters", 0) or 1
            snap["enemies"][eid] = {"n": rec.get("n", 0), "danger": _range(100.0 - 100.0 * rec.get("wins", 0) / enc)}
        return snap

    def set_build_summary(self, character: str, lines: list[str], cap: int = 5) -> None:
        character = character or "UNKNOWN"
        data = self.bucket(character)
        data["build_summary"] = [l.strip() for l in lines if l.strip()][:cap]
        self._dirty.add(character)

    def build_summary(self, character: str) -> list[str]:
        return list(self.bucket(character).get("build_summary") or [])


def _range(x: float) -> float:
    return round(max(-100.0, min(100.0, float(x))), 2)
