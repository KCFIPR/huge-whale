# 杀戮尖塔 2

大肥鱼工作区包含 dsh 决策插件、Sts2Adhesive 游戏 mod、协议测试和原 Python 实现。游戏 mod 读取游戏状态并执行动作，dsh 使用当前部署的模型决策，也负责对局统计与跨会话记忆。

| 路径 | 内容 |
|---|---|
| `index.js`、`decision.js`、`bridge.js`、`stats.js` | dsh 插件、动作校验、通信和统计 |
| `mod/` | C# 游戏 mod 源码，派生自 TokenSpire2 |
| `legacy-decision/` | 原 Python 决策实现、协议和观战工具 |

## 启用

1. 在 dsh 的 **插件 → 添加插件** 中安装 `D:/Code/huge-whale/plugins/sts2`，然后启用。退出旧的 Python 决策进程以释放 8753 端口，或在 dsh 与 mod 两端设置同一个新端口。
2. 用新版 `Sts2Adhesive` 文件替换游戏目录 `mods/Sts2Adhesive/` 下的 DLL、PCK、manifest 和 deps 文件。若有旧 `llm_config.json`，可按 `mod/llm_config.json.example` 更新。两端默认使用 `127.0.0.1:8753`。旧的 `brain_phases` 不再参与路由。
3. 给 Steam 游戏启动参数加上 `--autoslay`，手动选角色并进入单人对局。游戏内的大肥鱼气泡会询问是否接管。点 **接管** 后自动执行决策并显示理由，随时可点 **暂停接管** 或 **继续接管**。

dsh 可指定模型。未指定时沿用部署默认模型。`decisionTimeoutMs` 和 `combatTimeoutMs` 是单次模型请求的超时，默认均为 120000 毫秒，上限均为 300000 毫秒。局内请求超时后等待 60 秒，使用同一份局面重新请求，最多重试 3 次。握手的 `decision_wait_ms` 和 `combat_wait_ms` 包含全部尝试与重试间隔，mod 另留 15 秒收发余量。赛后复盘沿用 `combatTimeoutMs`。

```yaml
- id: dafeiyu-sts2
  config:
    port: 8753
    streamId: sts2-local
    # provider: 已配置的 provider ID
    # model: 该 provider 中的模型 ID
    # replySessionId: 主动发言的会话 ID
    # dataDir: 对局统计与观战日志目录
```

## 决策与记忆

- dsh 处理战斗、药水、地图、事件、篝火、商店、奖励、选牌、选包、遗物和水晶球。mod 负责采集选项、检查界面是否仍有效，以及点击确定性的对话或确认按钮。
- 游戏的同步选牌 API 使用 dsh 本地快速规则。模型超时重试耗尽或返回无效决策时，mod 保留当前局面并暂停接管。遇到必须完成的选牌，会打开游戏选牌界面让玩家选择。手动暂停会取消当前请求及尚未开始的重试。
- 战斗请求依次发送固定的 `system`、本场已结算的 `user-combat` 和最新的 `user-status`。省略 `end_turn` 会在执行和结算后继续请求。抽到或生成新牌也会刷新决策，即使能量为零。
- 局外请求只发送该阶段的选项和角色状态。地图附上当前幕完整节点图、当前位置和可选下一站。跨场历史和统计继续保存，供复盘使用。
- 构筑请求包含完整牌组、按机制匹配的已有与潜在配合，以及一句话的本局构筑想法。选牌和商店使用当前角色解锁的常规牌池，商店另包含无色牌。牌池只用于检索，模型看到的是候选牌对应的少量配合。
- 战斗把遗物说明放在 `user-relics`，当前计数留在 `user-status`。状态只给牌堆数量。模型需要抽牌或召回信息时，可用 `inspect_piles` 查询，结果追加到同一次决策的 `user-combat`。怪物名称、状态和意图使用游戏提示。战斗触发选牌时也会发送最新战况与实际可选项。
- 对局结束后后台生成复盘。报告保存在数据目录的 `reviews/`，可在观战页查看当前对局报告。相关经验保存在 `strategy.json`，按角色、阶段、血量压力和机制每次最多召回三条。模型请求失败的复盘会保留待重试。
- 每个 dsh profile 默认在 `$DSH_HOME/dafeiyu-sts2/profile-<profile>/` 保存 `stats.json` 和决策日志。日志保留本局全部决策及此前最近 100 条。没有设置 `DSH_HOME` 时使用用户目录的 `.dsh`。决策日志记录实际请求的供应商、模型、尝试次数和失败原因。
- 同一 dsh profile 启用人格记忆后，局末和已下发的决策会进入共享记忆。弹幕会话可用 `game_recall` 查询，默认流 ID 为 `sts2-local`。决策日志记录下发动作，实际结局以游戏上报为准。
- 可用 `python legacy-decision/tools/viewer.py --logs <dataDir>` 查看决策日志。新记录会显示该次请求的局内窗口、提交给 dsh 模型服务的系统提示与用户消息，以及收到的模型正文。Python 观战工具独立运行，dsh 决策流程无需启动 Python。

## 构建和验证

从仓库根目录执行，按 Steam 安装位置设置 `SteamAppsPath`。输出位于 `mod/.godot/mono/temp/bin/Release/mod/Sts2Adhesive/`。在本机自行加 `-p:DeployMod=true` 可将产物复制到 Steam 游戏目录。

```powershell
dotnet build plugins/sts2/mod/Sts2Adhesive.csproj -c Release -p:SteamAppsPath=D:/SteamLibrary/steamapps
npm pack --dry-run ./plugins/sts2
```

感谢 collinzrj 的 [TokenSpire2](https://github.com/collinzrj/TokenSpire2)。C# mod 的派生范围和发布状态见 [上游说明](legacy-decision/UPSTREAM.md)。Python 决策实现见 [旧决策模块说明](legacy-decision/README.md)。
