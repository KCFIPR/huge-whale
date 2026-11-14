# 边界契约 (C# 壳 ↔ Python 大脑)

版本：`protocol_version = 1`
定位：本文件是 **两侧共同遵守的唯一契约**，冻结跨进程消息帧格式、字段与错误处理的边界语义。
C# 壳与 Python 大脑都以此为准实现编解码；任何一侧改协议必须先改本文件并升 `v`。

---

## 1. 传输 (Transport)

- **主用**：localhost TCP，默认监听 `127.0.0.1:8753`（大脑为 **server**，壳为 **client**）。
- **分帧**：JSON Lines —— 每行一个 UTF-8 JSON 帧，`\n` 分隔。单帧不跨行。
- **常驻调试后端**：现有文件协议（`llm_history_*.json` / `llm_enriched_*.json` / `instruction.txt`）保留为
  viewer / 离线回放后端，与 TCP 并存、由大脑侧开关切换。契约把传输抽象成一条“总线”，socket 与 file 是两种实现。
- **单请求在途**：壳任一时刻只挂起 **一个** 待答 `observation`；大脑未回 `action` 前壳不叠加发送（天然背压）。

## 2. 公共信封 (Envelope)

每一帧都含以下公共字段：

| 字段 | 类型 | 语义 |
|---|---|---|
| `v` | int | 帧 schema 版本，当前 = 1；未识别字段忽略（向前兼容） |
| `type` | string | 消息类型，见 §3 |
| `session` | string | 一局一个标识：`<起始ISO时间>#<4hex>`；跨局递增 |
| `seq` | int | 单调递增整数，用于对齐 observation↔action、丢弃陈旧回复 |

`action` 帧额外带 `reply_to`（= 所答 `observation.seq`），壳只采纳 `reply_to` 与在途 seq 匹配的回复。

## 3. 消息类型与方向

| type | 方向 | 用途 |
|---|---|---|
| `hello` | 壳→脑 | 握手：报 `protocol_version`、能力（角色、是否开局）|
| `hello_ack` | 脑→壳 | 确认握手：回 `protocol_version`、能力（记忆开关、`N`、`min_sample`、模型、thinking）|
| `heartbeat` | 双向 | 活性检测，间隔 ~1s；连续 2~3 次丢失判定对端不可用 |
| `state_reset` | 壳→脑 | 新一局开始：归档上局上下文，加载本角色记忆桶，清空滑动窗口 |
| `observation` | 壳→脑 | 感知快照（见 observation.schema.json）|
| `action` | 脑→壳 | 决策结果（见 action.schema.json）|
| `sensor` | 壳→脑 | 客观事实流：卡牌可打未打/卡手回合、事件选择结果增量、boss 结果 |
| `run_result` | 壳→脑 | 局末：result/floor/killed_by/final_deck_ids/final_relic_ids，触发统计聚合与画像更新 |
| `config` | 脑→壳 | 运行期下发：兜底开关、反射超时、记忆索引快照（供反射路径离线决策）|
| `hold` | 脑→壳 | 大脑仍忙，壳暂缓下一观测（可选背压信号）|

## 4. 连接与降级生命周期

1. 启动：壳尝试连大脑；**收到 `hello_ack` 前，壳以本地兜底模式运行**（独立可玩，不影响游戏）。
2. 心跳丢失 / socket 断开：壳转兜底，后台指数退避重连；重连成功重发 `hello`，大脑回 `hello_ack` 后自动续跑。
3. 决策无回复超时（壳侧计时）：战斗 2~3s、非关键 5s → 走安全默认（战斗=end_turn；选择=首个可选项）。
4. 反射路径（战斗内 `ICardSelector` 同步回调，见 §6）：截止 **200ms**，超时用本地兜底立即返回，**永不阻塞游戏线程**。

## 5. observation 关键约定

- **每个在场/可选实体带稳定 `id`**（记忆检索与统计主键）+ `name`（本地化原文）+ 必要数值。
- `phase ∈ combat|map|event|rewards|card_reward|relic|rest|shop|game_over|menu|card_select`。
- 选择类阶段用统一形状的 `options[]`（见 schema），便于记忆检索与统计。
- `game_over` 附带 `result/floor/killed_by/final_deck_ids/final_relic_ids`。
- **纯结构化，不附带人类可读文本**（`text_hint` 废弃）；局面→提示词的渲染全部在 Python 侧完成。

## 6. 同步反射路径 (card_select)

战斗中途选牌由游戏线程同步调用、要求立即返回。约定：壳发 `observation(phase=card_select)` 并挂 200ms 截止；
大脑在截止前回 `action` 则采纳；超时/无连接则壳用 `config` 周期下发的**记忆索引快照**做“记忆感知”兜底。
原则：**永不死锁游戏** 优先级最高，智能其次。

## 7. op 白名单（action.actions[].op）

`play_card / use_potion / end_turn / choose_option / take_reward / pick_card_reward / pick_relic / buy_item / leave_shop / proceed`

壳侧防御式校验：`card_index/potion_index/target_slot/choose_index/buy_indices` 越界或类型不符 → 丢弃该条并计入遥测；全部无效 → 视为无动作，下帧走兜底。
`meta.source ∈ llm|fallback|reflex|human`，供 A/B 与近亲繁殖监控。

## 8. 文件清单

- `observation.schema.json` —— 壳→脑 感知帧
- `action.schema.json` —— 脑→壳 决策帧
- `messages.schema.json` —— 其余控制/遥测帧（hello/hello_ack/heartbeat/state_reset/sensor/run_result/config/hold）
