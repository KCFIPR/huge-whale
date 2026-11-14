"""asyncio TCP 服务器：本机 localhost + JSON-Lines，实现壳↔脑往返。

轻量自研循环（不引第三方框架）：
- 读到 observation -> 交 Brain.decide -> 回 action（单条在途，用锁串行化写出）。
- hello / heartbeat 等控制帧即时应答，不被 LLM 阻塞（决策放后台任务）。
- 连接即代表“壳在线”；断开清理。心跳健康由壳侧计时为主，脑侧被动回显。

契约帧语义见 contract/PROTOCOL.md。
"""
from __future__ import annotations

import asyncio
import time
from typing import Any

from . import protocol as pr
from .brain import Brain
from .config import Config
from .console import ensure_utf8_console
from .models import Observation


class BrainServer:
    def __init__(self, cfg: Config) -> None:
        self.cfg = cfg
        self.brain = Brain(cfg)
        self._write_lock = asyncio.Lock()
        self._decide_lock = asyncio.Lock()
        self._peer: str | None = None

    async def start(self):
        ensure_utf8_console()
        server = await asyncio.start_server(self._handle_client, self.cfg.host, self.cfg.port)
        addrs = ", ".join(str(s.getsockname()[:2]) for s in server.sockets)
        print(f"[server] 大脑监听 {addrs}  offline={self.cfg.llm_offline}  model={self.cfg.llm_model}", flush=True)
        return server

    async def _handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        peer = writer.get_extra_info("peername")
        self._peer = str(peer)
        print(f"[server] 壳已连接: {peer}", flush=True)
        try:
            while True:
                line = await reader.readline()
                if not line:
                    break
                try:
                    frame = pr.decode(line)
                except pr.ProtocolError as ex:
                    print(f"[server] 丢帧: {ex}", flush=True)
                    continue
                await self._dispatch(frame, writer)
        except (asyncio.CancelledError, ConnectionResetError):
            pass
        finally:
            print(f"[server] 壳断开: {peer}", flush=True)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:  # noqa: BLE001
                pass

    async def _dispatch(self, frame: dict[str, Any], writer: asyncio.StreamWriter) -> None:
        t = frame.get("type")

        if t == pr.HELLO:
            ack = pr.make_frame(
                pr.HELLO_ACK,
                session=frame.get("session"),
                seq=frame.get("seq"),
                protocol_version=pr.PROTOCOL_VERSION,
                capabilities={
                    "memory_enabled": self.cfg.memory_enabled,
                    "history_window_N": self.cfg.history_window_N,
                    "min_sample_for_annotation": self.cfg.min_sample_for_annotation,
                    "reflex_timeout_ms": self.cfg.reflex_timeout_ms,
                    "model": self.cfg.llm_model,
                    "thinking": self.cfg.llm_thinking,
                },
            )
            await self._send(writer, ack)
            # 握手后主动下发一次记忆快照，供壳反射路径离线兜底
            await self._send_config(writer, frame.get("session"))

        elif t == pr.HEARTBEAT:
            await self._send(writer, pr.make_frame(pr.HEARTBEAT, session=frame.get("session"), seq=frame.get("seq")))

        elif t == pr.STATE_RESET:
            self.brain.on_state_reset(frame)

        elif t == pr.SENSOR:
            self.brain.on_sensor(frame)

        elif t == pr.RUN_RESULT:
            self.brain.on_run_result(frame)
            await self._send_config(writer, frame.get("session"))

        elif t == pr.OBSERVATION:
            # 后台执行，决策锁保证单条在途；reader 循环继续即时回心跳
            asyncio.create_task(self._run_decide(frame, writer))

        else:
            # 未识别类型：忽略（向前兼容）
            pass

    async def _run_decide(self, frame: dict[str, Any], writer: asyncio.StreamWriter) -> None:
        obs = Observation.from_frame(frame)
        print(f"[obs] {_obs_line(obs)}", flush=True)
        t0 = time.perf_counter()
        async with self._decide_lock:
            try:
                decision = await self.brain.decide(obs)
            except Exception as ex:  # noqa: BLE001 - 决策异常绝不让连接崩
                from .actions import fallback
                decision = fallback(obs)
                decision.raw = f"[error] {ex}"
            latency_ms = int((time.perf_counter() - t0) * 1000)
            print(f"[act] {_act_line(obs, decision, latency_ms)}", flush=True)
            action_frame = decision.to_frame()
            action_frame["v"] = pr.PROTOCOL_VERSION
            await self._send(writer, action_frame)

    async def _send_config(self, writer: asyncio.StreamWriter, session: str | None) -> None:
        snap = self.brain.snapshot()
        await self._send(writer, pr.make_frame(
            pr.CONFIG, session=session,
            fallback_enabled=True,
            reflex_timeout_ms=self.cfg.reflex_timeout_ms,
            memory_snapshot=snap,
        ))

    async def _send(self, writer: asyncio.StreamWriter, frame: dict[str, Any]) -> None:
        async with self._write_lock:
            try:
                writer.write(pr.encode(frame))
                await writer.drain()
            except Exception as ex:  # noqa: BLE001
                print(f"[server] 写失败: {ex}", flush=True)


# ── 克制的控制台摘要：每条决策两行（收到 / 返回），不 dump 原始 JSON ──────────────
def _obs_line(obs: Observation) -> str:
    phase = obs.phase
    bits = [f"#{obs.seq}", phase, obs.character or "?"]
    p = obs.player or {}
    if phase == "combat":
        bits.append(f"HP {p.get('hp')}/{p.get('max_hp')} en {p.get('energy')}/{p.get('max_energy')} blk {p.get('block')}")
        bits.append(f"敌{len(obs.enemies)} 手{len(obs.hand)}")
    elif phase == "shop":
        bits.append(f"金币{p.get('gold')} 项{len(obs.options)}")
    elif phase in ("card_reward", "relic", "rewards", "event", "rest", "card_select", "map"):
        bits.append(f"项{len(obs.options)}")
    else:
        if p.get("hp") is not None:
            bits.append(f"HP {p.get('hp')}/{p.get('max_hp')}")
        if obs.options:
            bits.append(f"项{len(obs.options)}")
    return " ".join(str(x) for x in bits)


def _fmt_acts(decision) -> str:
    parts = []
    for a in decision.actions or []:
        op = a.get("op", "?")
        idx = next((str(a[k]) for k in ("card_index", "potion_index", "option_index", "reward_index") if a.get(k) is not None), None)
        tgt = a.get("target_slot")
        seg = op
        if idx is not None:
            seg += f" {idx}"
        if tgt:
            seg += f"->{tgt}"
        parts.append(seg)
    if decision.choose_index is not None and not parts:
        parts.append(f"choose {decision.choose_index}")
    if decision.buy_indices and not any((a.get("op") == "buy_item") for a in (decision.actions or [])):
        parts.append("buy " + ",".join(map(str, decision.buy_indices)))
    return " + ".join(parts) or "-"


def _act_line(obs: Observation, decision, latency_ms: int) -> str:
    return f"#{obs.seq} {_fmt_acts(decision)} src={decision.source} {latency_ms}ms"


async def amain() -> None:
    cfg = Config.load()
    server = BrainServer(cfg)
    srv = await server.start()
    try:
        await srv.serve_forever()
    finally:
        server.brain.memory.flush()


def run() -> None:
    ensure_utf8_console()
    try:
        asyncio.run(amain())
    except KeyboardInterrupt:
        print("[server] 退出", flush=True)
