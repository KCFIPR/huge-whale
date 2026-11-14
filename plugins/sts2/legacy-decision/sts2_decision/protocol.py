"""帧协议编解码 + 消息类型常量 + 公共信封。

JSON Lines：一行一个 UTF-8 JSON 帧，以 '\\n' 分隔。本模块只负责"如何编解码 + 信封字段"，
具体语义见 contract/PROTOCOL.md。asyncio 侧的按行读取由 server 用 StreamReader 完成。
"""
from __future__ import annotations

import json
import time
import uuid
from dataclasses import dataclass
from typing import Any


# ---- 消息类型（与 PROTOCOL.md §3 一致）----
HELLO = "hello"
HELLO_ACK = "hello_ack"
HEARTBEAT = "heartbeat"
STATE_RESET = "state_reset"
OBSERVATION = "observation"
ACTION = "action"
SENSOR = "sensor"
RUN_RESULT = "run_result"
CONFIG = "config"
HOLD = "hold"

PROTOCOL_VERSION = 1


class ProtocolError(Exception):
    """解析或校验帧失败。"""


def now_session() -> str:
    """生成一局一个的 session 标识：<UTC ISO 秒>#<4hex>。"""
    stamp = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return f"{stamp}#{uuid.uuid4().hex[:4]}"


def encode(frame: dict[str, Any]) -> bytes:
    """把一个帧字典编码为可写出的字节（含结尾换行）。"""
    return (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def decode(line: str | bytes) -> dict[str, Any]:
    """把一行 JSON 解析成帧字典，做最小信封校验。"""
    if isinstance(line, bytes):
        line = line.decode("utf-8", errors="replace")
    line = line.strip()
    if not line:
        raise ProtocolError("empty frame")
    try:
        obj = json.loads(line)
    except json.JSONDecodeError as ex:
        raise ProtocolError(f"invalid json: {ex}") from ex
    if not isinstance(obj, dict):
        raise ProtocolError("frame is not an object")
    if "type" not in obj:
        raise ProtocolError("frame missing 'type'")
    return obj


@dataclass
class Envelope:
    """从帧里提取的公共字段。"""
    v: int
    type: str
    session: str | None
    seq: int | None

    @classmethod
    def of(cls, frame: dict[str, Any]) -> "Envelope":
        return cls(
            v=int(frame.get("v", 0)),
            type=str(frame.get("type", "")),
            session=frame.get("session"),
            seq=frame.get("seq"),
        )


def make_frame(
    type_: str,
    *,
    session: str | None = None,
    seq: int | None = None,
    v: int = PROTOCOL_VERSION,
    **fields: Any,
) -> dict[str, Any]:
    """构造一个带公共信封字段的帧。"""
    frame: dict[str, Any] = {"v": v, "type": type_}
    if session is not None:
        frame["session"] = session
    if seq is not None:
        frame["seq"] = seq
    frame.update({k: v_ for k, v_ in fields.items() if v_ is not None})
    return frame
