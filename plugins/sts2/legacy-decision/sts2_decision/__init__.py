"""sts2_decision：STS2 进程外 Python 决策大脑。

M1 骨架：进程外大脑，通过 localhost TCP + JSON Lines 与游戏进程内的 C# 薄壳通信，
承担"上下文组装 / 记忆检索与按需标注 / LLM 调用 / 决策生成 / 客观统计 / viewer"。

契约见 contract/PROTOCOL.md。
"""

__version__ = "0.1.0"
PROTOCOL_VERSION = 1
