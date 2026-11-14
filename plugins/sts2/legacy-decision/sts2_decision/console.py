"""控制台编码兜底：Windows 默认 GBK，含 emoji/部分符号会 UnicodeEncodeError。

统一在进程入口调用 ensure_utf8_console()，把 stdout/stderr 切到 UTF-8(errors=replace)，
使中文日志与 ✅/❌/⚑ 等标注始终可打印。
"""
from __future__ import annotations

import sys


def ensure_utf8_console() -> None:
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name, None)
        if stream is None:
            continue
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001 - 老版本/被替换的流不支持则忽略
            pass
