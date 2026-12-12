# 大肥鱼（huge-whale）DSH 插件工作区（施工中）

大肥鱼是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的插件工作区，提供跨会话人格与长期记忆、《杀戮尖塔 2》自动游玩和《饥荒联机版》局内指令协作。

## 目录

| 路径 | 说明 |
|---|---|
| `plugins/persona-memory/` | 人格、记忆、dsh 配置页与 bundle 默认值 |
| [plugins/market-intel/](plugins/market-intel/README.md) | A 股、美股、黄金行情，国内外财经资讯与事件日历 |
| [plugins/sts2/](plugins/sts2/README.md) | 独立安装的《杀戮尖塔 2》dsh 插件和游戏 mod |
| [plugins/dst/](plugins/dst/README.md) | 《饥荒联机版》角色指令、执行和验收 |
| [plugins/game-viewer/](plugins/game-viewer/README.md) | 饥荒和杀戮尖塔 2 的统一观测页 |
| [tech-docs/dsh-plugin-development.md](tech-docs/dsh-plugin-development.md) | dsh 插件开发与验证参考 |
| [AGENTS.md](AGENTS.md) | 编码代理的仓库指引 |

## 设计要点

- **不写人格卡**。system prompt 里只有名字和三条线（是 AI / 以记忆为准 / 不知道就说不知道）。
- **人格演化**。每个 profile 从仍有效的证据归纳少量修改。人工 `self.md` 是基线，生效稿可查证据和回滚。
- **记忆注入**。稳定的 self 文档进 system 段。事实、短期自省和日记走 dsh 的运行时上下文快照。
- **一切可追溯**。记忆记录来源和状态，更正及遗忘保留墓碑。共享存储用文件锁和原子替换提交。

## 当前阶段

- P0 身份和 self 注入，dsh 内 preset 配置。
- P1 跨会话记忆工具、带来源的抽取、按本轮真实输入召回。
- P1.5 证据驱动的自述演化、版本记录和回滚。
- P2 轮后与空闲自省、情绪与关系状态、昨日小记、主动唤醒、结构化对局记录。

## 安装和配置

人格记忆 bundle 位于 `plugins/persona-memory/`，包名为 `dsh-da-feiyu`。目标运行时为 dsh Desktop `0.2.2-rc.1`。
在 dsh 插件管理中安装本项目目录，或用 `plugin_manager` 的 `install_bundle`，将 `plugins/persona-memory/` 的绝对路径作为 `target`。根目录保留兼容入口，已有根目录安装可重启 dsh 继续使用同一插件 ID 和数据目录。
已链接到本项目目录的安装，在插件代码更新后重启 dsh 即可加载新代码。

在左侧打开 **插件 → 已安装 → 大肥鱼**。进入组合包详情后，在**包含的组件**里点击带右箭头的**大肥鱼**组件名称（`dafeiyu`），再按功能填入 preset ID，每行一个，然后点**保存**。
保存写入当前 profile 的 `cordis.patch.yml`，已有会话的下一次模型请求就会使用新的选择。
留空停用对应自动功能。身份和自动功能按 preset 生效，手动记忆工具可在同一 profile 的顶层会话间共享。
首次升级只继承已有的人格选择。自动抽取、自省、日记、人格演化和主动发言按需开启。

当前 bundle 的初始选择为 `standard`，来自项目根目录的 `cordis.patch.yml`。也可以在 profile patch 中手工覆盖：

```yaml
- id: dafeiyu
  config:
    personaPresets: [standard, live-chat, game]
    extractFromPresets: [standard]
    recallPresets: [standard, live-chat]
    reflectionPresets: [standard]
    evolutionEnabled: true
    diaryEnabled: true
    timeZone: Asia/Hong_Kong
```

首次启用时，插件在 `<DSH_HOME>/dafeiyu/` 初始化 `persona.core.json` 和 `self.md`。可用 `dataDir` 指定其他目录。
编辑现有文件后，已经启用大肥鱼的会话在下一次组装模型请求时读取新版。身份规则进入系统提示，自述进入运行时上下文。自述保留固定的五个标题，总长最多 400 字。
编辑中的文件格式无效时沿用上次有效稿。首次加载就无有效稿时使用包内初始稿。

## 记忆与自省

| 功能 | 行为 |
|---|---|
| 手动记忆 | 对话中可以明确要求「记住……」「把刚才那条记忆更正成……」「忘掉……」。对应工具为 `memory_remember`、`memory_recall`、`memory_forget`。更正和遗忘按 ID 执行。 |
| 自动记忆 | 只采集选定预设的已完成真实用户轮次。默认来源是 dsh Web 的 `user`。接其他入口时，把能区分人类输入和合成消息的 source kind 配到 `humanSources`。默认每 5 轮抽取，零散待处理轮次会在约 15 分钟后处理。 |
| 演化 | 每天最多评估一次。每处改动须引用至少两条有效的风格、偏好或关系证据。 `memory_persona` 可看版本或明确要求回滚。`self.md` 是人工基线，`self.generated.md` 是按 profile 导出的生效稿。人工基线更新时，旧基线上的演化版本保留在历史里。 |
| 情绪与关系 | `reflectionPresets` 启用轮后自省。语气强度随时间回落，连续聊天消耗交流能量，休息后恢复。关系只随经过原话校验的反馈和边界小幅变化。QQ 私聊在同一工作目录、同一预设下执行 `/new` 后沿用关系，其他会话各自维护。 |
| 空闲自省 | `idleReflectionPresets` 选择可独立自省的预设。默认静默 15 分钟后开始，每个静默周期最多检查四次，超过四小时停止。模型只收到该会话最多六条经过筛选的近期用户消息及少量状态。 |
| 主动发言 | `proactivePresets` 为空时关闭。开启后，空闲自省可以建议有有效原话依据的跟进，实际发言仍由会话模型生成。只开轮后自省时，沿用轮后话题的唤醒方式。明确绑定会话的对局结束事件也可发言。默认时段为 08:00–22:00，每会话每天最多两次，冷却 60 分钟。 |
| 日记 | 隔天整理已采集的会话，随该会话的次日上下文使用。自省摘要默认保留 45 分钟。 |

配置 `memoryProvider` 和 `memoryModel` 可固定辅助模型，留空沿用对应会话的模型路由。
辅助模型会收到经过筛选的对话片段或记忆证据。记忆数据落在 `<dataDir>/profiles/profile-<name>/memory.json`。
遗忘会撤销活动召回和引用该事实的演化，并拦截同一条旧证据的补抽。会话日志和本地墓碑保留原来的记录。

### OneBot QQ 召回

在大肥鱼的 profile 配置中，将 QQ 会话实际使用的 preset 加入 `personaPresets` 和 `recallPresets`，并在 `humanSources` 保留 `user`、追加 `plugin:dsh-onebot`。已有 QQ 会话在下一次模型请求中按本轮消息召回。自动抽取仍取决于 `extractFromPresets` 的设置。QQ 召回使用当前 profile 的记忆，适用于允许这些记忆出现在 QQ 回复里的会话。

### 用 Hy4 Flash 做空闲自省

在大肥鱼配置页分别填写轮后自省、空闲自省和允许主动发言的预设。也可以把下面的字段合并到当前 profile 的 `dafeiyu` 配置。示例使用 WorkBuddy 常规模型 ID，实际可用模型以 DSH 模型目录为准。

```yaml
- id: dafeiyu
  config:
    humanSources: [user, 'plugin:dsh-onebot']
    reflectionPresets: [qq-bot]
    idleReflectionPresets: [qq-bot]
    idleReflectionProvider: workbuddy
    idleReflectionModel: hy4flash
    proactivePresets: [qq-bot]
```

只想观察状态时，留空 `proactivePresets`。同时留空 `idleReflectionProvider` 和 `idleReflectionModel` 时，空闲自省沿用记忆模型或会话模型。`idleReflectionIntervalMinutes` 和 `idleReflectionMaxChecks` 可调整检查间隔与次数。来自新消息的活动会取消正在运行的空闲自省。同一轮后的静默周期最多安排一次话题唤醒。

### 聊天原话

想核对当时的措辞，可以先用 `memory_find` 按关键词找摘录，再用 `memory_read` 按引用读原文。查询匹配原文中的连续文字，支持按时间筛选和分页。事实和偏好继续用 `memory_recall`。

工具直接读取 dsh 会话日志。普通会话可查本会话，OneBot 私聊和群聊还可查同一聊天、同一工作目录下的旧会话，例如执行 `/new` 前的记录。查询只返回已结束回合的用户和助理正文。已更正或遗忘事实的直接来源消息及该轮助理回复不会通过这两个工具返回，底层会话日志仍按 dsh 的方式保存。

### 向量召回

默认使用 BM25。设置 OpenAI 兼容的 embedding 端点和模型后，自动召回和 `memory_recall` 带查询时会并行利用词面排序和余弦相似度排序，并通过 RRF 融合。无查询的 `memory_recall` 仍列出最近的记忆。

以下是本机 Ollama 的 profile patch 示例。先启动 Ollama，并运行 `ollama pull bge-m3`。把字段合并到现有 `dafeiyu` 配置：

```yaml
- id: dafeiyu
  config:
    embeddingEndpoint: http://127.0.0.1:11434/v1/embeddings
    embeddingModel: bge-m3
    embeddingMinSimilarity: 0.5
```

历史有效事实和新增事实会分批生成向量，结果缓存在 profile 的 `embeddings.json` 中。更换模型或端点会重建缓存；更正和遗忘即时影响两路召回。请求超时、服务不可用或向量暂未建好时，召回继续用 BM25。自动召回的向量等待上限为 900 毫秒，手动查询为 2500 毫秒。
如果端点要求鉴权，用 `embeddingKeyEnv` 指定密钥所在的环境变量名。启用后，有效事实正文和查询文本会发送到配置的 embedding 端点。

## 游戏与弹幕接入

《杀戮尖塔 2》的 dsh 决策端在 [plugins/sts2/README.md](plugins/sts2/README.md)，搭配仓库内的新版 Sts2Adhesive mod。后续游戏、弹幕等能力可以在 `plugins/` 下各放一个 bundle，独立配置、版本和启停。根目录继续作为已安装的人格记忆 bundle。

游戏 Host 插件注入 `dafeiyuMemory`。游戏插件在动作执行处提交状态和理由：

```js
await ctx.dafeiyuMemory.recordGameEvent({ type: 'started', streamId, runId })
await ctx.dafeiyuMemory.recordGameEvent({
  type: 'decision', streamId, runId, actionId, encounterId,
  state: '本回合预计承伤高', action: '先打防御牌', reason: '保血', result: '成功',
})
await ctx.dafeiyuMemory.recordGameEvent({
  type: 'ended', streamId, runId, result: '本局结束', replySessionId,
})
```

`replySessionId` 可省略。填写时对应允许主动发言的已打开会话。
弹幕可用 `game_recall` 或 Host 方法 `recallGame({ streamId, asOf, actionId })` 查询。
`asOf` 传弹幕到达时的 Unix 毫秒。省略 `runId` 会选择该时刻之前最近结束的一局。
游戏操作和弹幕入口由各自的连接器提供，框架负责收录、跨会话检索和对已绑定会话排队发言。

## 致谢与许可

- 感谢 Shikigami-Lab 的 [Shikigami-Protocol](https://github.com/Shikigami-Lab/Shikigami-Protocol)。人格记忆插件借鉴了分层记忆、自省和主动发言的设计，并在 dsh 上独立实现。Shikigami-Protocol 上游采用 AGPL-3.0。
- 感谢 collinzrj 的 [TokenSpire2](https://github.com/collinzrj/TokenSpire2)。Sts2Adhesive 的 C# 游戏端由该项目派生，来源与发布状态见 [上游说明](plugins/sts2/legacy-decision/UPSTREAM.md)。
