# 统一游戏观测

同一页面查看《饥荒联机版》的指令、执行和验收，以及《杀戮尖塔 2》的实时决策与历史复盘。数据在本机读取。

1. 在 dsh 中安装并启用此目录的 bundle。
2. 打开 [本机游戏观测页](http://127.0.0.1:8765/viewer)，选择游戏与对局。

页面默认读取本 dsh profile 的两个游戏日志目录。若游戏插件的 `dataDir` 做过自定义，给观测插件设置对应路径。要查看独立 Python STS2 运行时留下的旧日志，可指定包含 `decision_history.json` 的目录。

```yaml
- id: dafeiyu-game-viewer
  config:
    port: 8765
    # dstDataDir: D:/GameData/DST
    # sts2DataDir: D:/GameData/STS2
    # legacySts2DataDir: D:/GameData/STS2-Legacy
```

饥荒时间线串起房主指令、模型输入输出、Lua 动作和验收结果。开图事件可以查看已揭示地块、选定边缘、走过的路线和途中触发的停止条件。STS2 时间线展示候选项、牌局快照、模型细节和已经下发的动作。当前对局的复盘生成后可在同页展开。
