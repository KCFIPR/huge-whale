"""`python -m sts2_decision` 入口：启动大脑 TCP 服务器。"""
from __future__ import annotations

from .server import run

if __name__ == "__main__":
    run()
