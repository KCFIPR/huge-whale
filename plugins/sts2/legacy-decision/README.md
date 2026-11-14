# sts2_decision — STS2 进程外决策大脑（Python）

此目录保存旧版 Python 决策实现及通信契约。当前游戏插件使用 dsh 决策，Python 观战器可读取 dsh 写入的日志。用法见 [游戏插件说明](../README.md)。

Slay the Spire 2 自动通关的**进程外决策大脑**。架构定位：游戏进程内保留一层**薄 C# 壳**
（感知/执行/兜底/同步反射），所有“怎么想”（上下文组装、按角色分桶的记忆检索与按需标注、
LLM 调用、决策生成、客观统计、viewer）搬到这里。两侧通过本机 TCP + JSON Lines 通信。

跨进程契约冻结在 `contract/`（`PROTOCOL.md` + JSON Schema），两侧一切编解码以契约为准。
本项目当前处于**绞杀式迁移的 M1**：大脑骨架 + 离线可跑通 + 已对本地 7B 验证；C# 壳的接线尚未开始。

## 运行环境

- Python ≥ 3.10，**仅标准库**（无需 pip 安装任何东西）。
- 决策模型默认走本机 Ollama 的 OpenAI 兼容端点 `http://127.0.0.1:11434/v1` + `qwen2.5:7b-16k`（关闭思考）。
- 已定稿参数：`history_window_N=5`、`min_sample_for_annotation=3`、`reflex_timeout_ms=200`、传输=localhost TCP、观测纯结构化。

## 启动大脑

```bash
# 项目根目录 sts2_decision/ 下
python -m sts2_decision                 # 用默认/环境变量配置监听 127.0.0.1:8753

# 覆盖示例（Windows cmd）
set STS2B_LLM_MODEL=qwen2.5:7b-16k & set STS2B_WINDOW_N=5 & python -m sts2_decision
# 离线跑（使用旧版 Python 规则）
set STS2B_LLM_OFFLINE=1 & python -m sts2_decision
```
配置优先级：内置默认 < `config.json`（复制 `config.example.json` 而来）< 环境变量 `STS2B_*`。

## 目录结构

```
sts2_decision/
  contract/            # 两侧共用的冻结契约
    PROTOCOL.md        # 传输/信封/消息类型/生命周期/降级
    observation.schema.json   # 壳→脑 感知帧
    action.schema.json        # 脑→壳 决策帧
    messages.schema.json      # 控制/遥测帧(hello/heartbeat/state_reset/sensor/run_result/config/hold)
  sts2_decision/       # Python 包（大脑）
    config.py          # 定稿参数 + 环境变量/config.json 覆盖
    protocol.py        # JSON-Lines 编解码 + 帧类型 + session/seq
    models.py          # Observation/Decision 薄封装 + 在场实体ID归类
    memory.py          # 按角色分桶的客观记忆：计数/门槛标注/衰减封顶/快照/落盘
    prompt.py          # 系统核心 + 角色画像 + N轮滑窗 + 观测渲染(行内标注)
    llm.py             # OpenAI 兼容流式客户端（urllib，无第三方依赖）
    actions.py         # 命令文本→结构化动作 + 防御式校验 + 兜底
    brain.py           # decide / 生命周期回调，串起以上
    server.py          # asyncio TCP 服务器：HELLO/HEARTBEAT/OBSERVATION→ACTION
    console.py         # Windows GBK 控制台的 UTF-8 兜底
  tools/
    viewer.py          # 决策日志观战端
  memory/              # 每角色一个 <CHARACTER>.json；_seeds.json 人工种子
  config.example.json
```

## 已验证（M1）

- 端到端：TCP 握手 → 观测渲染(含记忆标注) → 流式 LLM → 解析 → 校验 → 动作；sensor/run_result → 记忆按角色落盘、跨实例读回。
- 真实 `qwen2.5:7b-16k`：combat/card_reward/shop 三阶段输出均正确解析（含模型爱用的 `[1]/[P1] -> A` 方括号写法）。
- 已知修正：本地 7B 会照抄观测里的 `[n]` 标记，解析器改为“关键字+首个整数+箭头字母”的容错方案。

## 下一步（M1 ③ / M2，需先评审再动 C# 代码）

1. C# 薄壳：实现本契约的**客户端**（连 8753、发 observation、收 action），加特性开关——连上大脑走外部决策，连不上退回现有 in-process 逻辑（可回退）。
2. 先在**一个最简阶段**打通端到端往返（建议 combat），其余阶段仍走旧逻辑；稳定后逐阶段迁移。
3. 集成 spike：确认 STS2 对事件暴露稳定 id + 可寻址选项；壳侧可靠算出 SENSOR 的“可打未打/事件前后增量”。
4. 记忆增量：角色画像的“受限压缩”、商店商品标注、时间衰减看板（P2/P3）。
