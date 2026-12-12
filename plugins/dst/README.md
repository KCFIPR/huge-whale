# 饥荒联机版

大肥鱼在本机《饥荒联机版》地表私房协助房主操作当前角色。你照常玩，需要时在游戏面板发一条具体指令。dsh 选择做法，Lua 通过原版动作执行，模型根据实际回执验收。执行范围来自这一条指令。

## 安装或升级

1. 在 dsh 的 **插件 → 添加插件** 安装此目录的 bundle 并启用。在 **插件 → 已安装 → dsh-da-feiyu-dst → 包含的组件** 打开配置，填写配对令牌。已有配对可沿用。
2. 将本目录的 `mod/` 部署到 Steam 游戏目录下的 `mods/dafeiyu_dst/`。保留原有 `scripts/dafeiyu_bridge_config.lua`。首次安装可由旁边的 example 创建该文件，两端设置相同端口和 16–128 字符令牌，默认端口为 8764。
3. 重启 dsh 并重新进入地表私房。创建房间时在服务端模组中启用大肥鱼。参加房间的客户端使用相同 Mod 版本。Lua Mod 与 dsh 需要在同一台设备。安装升级需同时更新 dsh 和游戏 Mod。

未指定模型时使用 dsh 当前默认模型。指定时同时填写 `provider` 和 `model`。单次调用默认超时 90 秒。

```yaml
- id: dafeiyu-dst
  config:
    port: 8764
    token: replace_with_your_pairing_token
    decisionTimeoutMs: 90000
    streamId: dst-local
```

## 局内操作

- **发消息**同时受理提问和操作请求。例如「现在缺什么」会得到答复，「采草和树枝，做一支火把」会生成动作。Lua 执行后回报实际效果，模型根据背包和动作证据决定完成、续做或说明卡点。
- **看看频道**让模型阅读近期真人聊天，决定略过、回复或提议动作。包含私聊内容的上下文留在当前回复，公开发言在仅有公开聊天的任务中启用。大肥鱼的频道回声会被过滤。
- **自主准备**让房主明确选择火把或斧头。背包已有一件就会直接完成，否则按当前角色的配方备料、制作并检查产物。默认关闭探索，可在选择物品前开启。入夜、遇到威胁或玩家接管时停止。
- **取消任务**会让旧计划失效。有冲突的手动移动或交互也可中止当前任务。等待模型时可以继续手动控制角色，用原版游戏界面随时接续。
- 空闲期间没有周期上报。发消息时收集局内快照，每段动作回报实际结果。左右以发送时的镜头为准，普通定向行走最多 40 个游戏单位，开图任务最多 96 个单位且保持在起点附近。

### 开图与沿路查找

自主准备会先采附近能拿到的缺料。打开探索后，找不到材料时会沿已揭示路线走向边缘，再根据新的观察续做。探索最多移动 96 个游戏单位，距起点最多 64 个单位。关闭探索时，只在距起点 16 个单位的范围内备料。单次任务最多 24 个动作批次和 5 分钟墙钟时间。技能生成最多请求模型两次，含一次修正。

「开局探一圈，黄昏前停」会让模型从已揭示地块的边缘选下一段目标。Lua 沿连通的已揭示地块执行移动，到达边缘、发现线索或移动受阻后，用新的地图快照规划下一段。只有当前角色已揭示的地块会进入快照。

「沿路找找有没有燧石」可以选择已知道路节点，再给移动动作加 `stopWhen`。Lua 会检查走过的小段路径，看到燧石便停下并回报目标 ID、距离和方向。相同的监听接口也支持新揭示地块数、水边和黄昏。任务的停止条件和走过的路线可以在统一观测页查看。

原版角色和模组角色的档案进入模型 system。角色模组能由 prefab 唯一识别时附上已安装的介绍、版本和创意工坊链接。可在游戏端配置的 `characters` 中按 prefab 补充资料。支持的动作由 Lua 当前所见的角色组件和已知配方决定。

WX-78 可以在明确要求时部署扫描器，等待并核验对指定附近物种的扫描结果。目标在快照中可见且有扫描数据时才执行。

## 玩法知识库（P2.5-A）

配对后启动桥接时，插件读取本机游戏的 `version.txt` 和 `data/databundles/scripts.zip`。可用插件配置 `gameDir` 或环境变量 `DST_GAME_DIR` 指向游戏根目录。未指定时查找 Windows 默认 Steam 目录和 C、D、E 盘的 SteamLibrary。插件只静态解析 Lua 语法树，不执行游戏脚本。游戏缺失或提取失败时桥接仍可使用当前快照，日志标记为 `snapshot_only`。

从仓库根目录手动构建或检查缓存时使用以下命令。直接使用源码时先安装依赖。

```powershell
npm ci --prefix plugins/dst --ignore-scripts
node plugins/dst/tools/knowledge/build.js
node plugins/dst/tools/knowledge/build.js --game "D:/SteamLibrary/steamapps/common/Don't Starve Together" --force
```

默认保存到 `$DSH_HOME/dafeiyu-dst/knowledge/<游戏版本>/`。可用 `--output` 指定独立测试目录。每次启动核对游戏版本、脚本压缩包 SHA-256、提取格式版本和各文件校验值，变化或损坏时重新构建。生成数据仅留在本机，插件包不包含游戏脚本和图鉴数据。

| 文件 | 内容和边界 |
| --- | --- |
| `manifest.json` | 游戏版本、来源、时间与校验值 |
| `entities.json` | 图鉴 ID、prefab、分类、工具动作、耐久、食物等可解析属性。关联物品不作为掉落依据 |
| `recipes.json` | 静态配方声明、配料与数量、科技标识、可解析的角色条件和产物选项。角色是否解锁以当前游戏为准 |
| `resources.json` | 采摘、分生长阶段砍伐、矿石掉落和拾取。count 表示基础数量，chances 是额外掉落的各次概率。标记 inferred 的拾取推断仅在快照出现可拾取目标时使用 |
| `mechanics.json` | 昼夜、黑暗、饥饿、照明的人工摘要及对应脚本位置、静态常量 |
| `coverage.json` | 图鉴条目和配方调用的解析计数、未解析位置和原因、尚未建立来源关系的实体与动作 |

代码可通过包入口 `dsh-da-feiyu-dst/knowledge` 查询。来源行号对应 manifest 所标版本的压缩包内部文件。

```js
import { createKnowledge, loadDefinitions } from './plugins/dst/knowledge/index.js'

const { data } = await loadDefinitions()
const knowledge = createKnowledge(data)
knowledge.getEntity('twiggytree')
knowledge.getRecipe('torch')
knowledge.getSources('twigs')
knowledge.getProducts('twiggytree')
knowledge.getToolsFor('CHOP')
knowledge.getRecipesUsing('twigs')
knowledge.getMechanic('lighting')
```

为 `getRecipe`、`getSources` 或 `getToolsFor` 传入第二个参数（Lua 快照）可分别查询角色配方、附近候选、已持有工具。普通指令和自主技能生成会收到按目标筛选的 `knowledge`。默认 `knowledgeMode: full` 可参考静态定义，`player_visible` 仅向决策提供角色已知配方、眼前直接来源、实际手持工具等观测信息。两种模式均不会查询未揭示地图。复用技能和缺料阻塞时也可在统一观测页查看「玩法知识」。

采集成功且背包增量得到核验时，在技能目录的 `learned-knowledge.json` 记录角色、来源、物品、次数及回执行号关联所需的 planId。相同来源出现其他产物时记录不一致次数。记录按 profile、游戏版本、脚本校验值和角色隔离，只用于补充当前观察。

例如制作火把缺树枝时，枝条树是潜在来源。树龄未知时不预估数量，砍完掉落也仍需拾取。自主准备仍只允许采集、制作和已获授权的探索，知识库不会开放砍伐、采矿或自动装备。

## 观测

在同一 dsh profile 启用 [统一游戏观测](../game-viewer/README.md)。页面展示实际模型请求、计划、Lua 每次回执、状态变化、验收结论和频道发言状态。也可以切换查看 STS2 对局。

决策记录保存在 `$DSH_HOME/dafeiyu-dst/profile-<profile>/decisions.jsonl`，也可通过 `dataDir` 指定。未设置 `DSH_HOME` 时，使用用户目录的 `.dsh`。启用人格记忆时可通过 `game_recall` 查询记录，默认流 ID 为 `dst-local`。

空技能库首次遇到可执行的自主准备任务时，dsh 请求模型生成参数化技能。游戏端实际制作并核验产物后，插件才将技能保存到同一目录的 `skills.json`。自定义 `dataDir` 时，技能保存在其 `profile-<profile>/skills.json`。下次在同一 profile 准备另一种已知配方时，可以命中同一个版本。观测页会显示生成原文、校验结果、技能版本、材料缺口、探索依据、实际模型请求次数和停止原因。

```powershell
node --test plugins/dst/test/*.test.js
npm pack --dry-run ./plugins/dst
```
