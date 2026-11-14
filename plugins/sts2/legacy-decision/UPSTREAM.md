# the-architect

Slay the Spire 2 的 LLM 自动通关系统。采用 **绞杀式（strangler）** 架构：进程内的 **薄 C# 壳** 负责感知与执行，进程外的 **Python 大脑** 负责上下文、记忆与决策，两者通过本机 socket 通信。决策逻辑逐步从旧的进程内实现迁移到大脑侧。

## 架构

```
┌─────────────────────────┐        localhost TCP         ┌──────────────────────────┐
│  sts2_adhesive (C# 壳)   │  ──────  JSON-Lines  ──────▶ │  sts2_decision (Python 大脑) │
│  运行在游戏进程内 (Godot)  │  ◀────   OBSERVATION/ACTION ─ │  上下文·记忆·LLM·决策·观战   │
│  Sense / Act / Fallback  │        127.0.0.1:8753        │  (server)                  │
└─────────────────────────┘                              └──────────────────────────┘
```

- **壳 (sts2_adhesive)**：一个 Godot mod 程序集，只能运行在游戏进程内（依赖 .NET / Harmony / 游戏类型），负责把游戏状态序列化成结构化的 `observation`，并把大脑返回的 `action` 落到游戏里。连接断开时以本地兜底模式独立可玩。
- **大脑 (sts2_decision)**：纯标准库 Python 进程（server），维护按角色分桶的客观统计记忆、滑动窗口上下文、渲染提示词、调用 LLM 并把回复解析成动作。
- **契约 (contract)**：两侧共同遵守的唯一边界定义，冻结在 `sts2_decision/contract/`（`PROTOCOL.md` + 三个 JSON Schema）。任何协议改动先改契约并升版本。

## 目录

- `sts2_decision/` —— Python 决策大脑，以及冻结的边界契约 `contract/`。
- `sts2_adhesive/` —— C# 薄壳（TokenSpire2 的重命名分叉 + 新增大脑接缝），独立 mod 身份 `Sts2Adhesive`。一次性 bootstrap 搬运脚本已完成使命并移除，分叉过程记录于提交历史。

## 组件与构建

### sts2_decision（大脑）

Python ≥ 3.10，**仅标准库**（无需 pip 安装）。

```bash
cd sts2_decision
python -m sts2_decision          # 启动大脑 server (127.0.0.1:8753)
python tools/demo.py             # 端到端冒烟（进程内含假 LLM + 模拟壳 + 断言）
python tests/test_units.py       # 单元断言（也可直接 pytest）
python tools/viewer.py           # 决策路径网页观战端（只读，默认 http://127.0.0.1:5560）
```

配置从 `config.example.json` 复制为 `config.json`；默认指向本地 Ollama
（`http://127.0.0.1:11434/v1`, 模型 `qwen2.5:7b-16k`）。也可指向任意 OpenAI 兼容端点（含云端）。
环境变量以 `STS2B_*` 前缀覆盖（如 `STS2B_LLM_OFFLINE=1` 走纯兜底，不接 LLM）。Windows 终端中文乱码时设 `PYTHONUTF8=1`。

**决策观测**：大脑每完成一次 观测→决策，都会把结构化时间线**原子写**到 `logs/decision_history.json`
（含阶段、来源 llm/fallback/reflex、延迟、局面摘要、可选项、完整提示词、模型原文、解析后的动作），
并追加一份人读逐行日志 `logs/decision_log.txt`（见 `sts2_decision/decisionlog.py`）。`tools/viewer.py`
是一个纯标准库的只读网页端，轮询该文件渲染决策路径，供事后回放与实时排查；开关为
`STS2B_DECISION_LOG` / `decision_log`（默认开）、目录为 `logs_dir`（`STS2B_LOGS_DIR`）。
观战端**只观测不干预**——确认门走游戏内热键，不在网页里下指令。

### sts2_adhesive（C# 壳）

前置：.NET 9 SDK；游戏已安装且能找到其托管 DLL（默认路径见 `Sts2Adhesive.csproj` 的 `SteamAppsPath`，
如 `D:\SteamLibrary\steamapps`）。构建会引用游戏内 `sts2.dll` / `0Harmony.dll` 并生成 Godot PCK，
构建后自动部署到 `mods/Sts2Adhesive/`。

```bash
cd sts2_adhesive
cp llm_config.json.example llm_config.json   # 按需修改端点/开关
dotnet build -c Release
```

## 大脑模式下的决策来源（绞杀式，逐步接管）

当 `use_external_brain=true` 时，mod **不再创建进程内 `LlmClient`**——否则它会与大脑各连一份
Ollama 模型，显存里就会出现两个 7B。此时决策来源为：

- `brain_phases` 白名单里的阶段（当前 `card_reward`、`combat`）由外部大脑 `sts2_decision` 决策，
  经结构化 `observation → action` 回到壳里，翻译成既有文本命令复用原执行链。
- **尚未接入大脑的阶段**（map / event / restsite / shop / rewards / card 选择等）
  退回既有的确定性/随机 Handler，不调用任何模型。
- 大脑**超时/掉线**同样退到随机兜底（战斗退到 `END_TURN` 安全默认），绝不回落到进程内 LLM（因此全程显存里只有一份模型）。

迁移顺序：`card_reward`（已完成）→ `combat`（已完成）→ `shop` → `map` → `event` → `restsite` → `rewards`，
每接一个阶段就往 `brain_phases` 里加一个并把该阶段的 `observation` 构造器与 `action`→命令翻译补齐。

## 人在环确认（调试用，游戏内热键）

`llm_config.json` 中 `confirm_before_execute`（默认 `false`）为调试预留：置为 `true` 时，
自动执行任何一条决策前先挂起等待人工确认，便于逐决策观察与干预；默认关闭即保持全自动旧行为。
门控点在 `AutoSlayNode._Process`——进程内 LLM 与外部大脑返回的结果统一收口在此，
放行后经既有的 `ExecuteLlmResult → 各 Apply/Handler` 链路执行（不新写执行路径）。

游戏内热键（配合左下角屏上 HUD 显示当前待决文本与按键提示）：

- **F5 执行**：确认并执行当前挂起的这条决策。
- **F6 否决 → 手动**：丢弃当前决策并把控制权交给玩家（bot 暂停所有自动分支，HUD 提示“手动接管中”）。
- **F7 恢复自动**：结束手动接管，从下一步起交还给自动状态机。

HUD 为置顶 `CanvasLayer`（layer 128），全程 `MouseFilter=Ignore`，绝不拦截游戏点击。确认模式下
不再有 30s 计时兜底自动放行（挂起直到按键）；确认模式关闭时旧的 viewer 放行 / 计时兜底行为原样保留。

## 当前状态与路线图

- ✅ M1：`sts2_decision` 大脑骨架 + 契约冻结，离线 mock/fake 全绿，并对真实 `qwen2.5:7b-16k` 冒烟通过。
- ✅ `sts2_adhesive`：TokenSpire2 可复用代码重命名分叉，独立 mod 身份，编译/部署通过。
- ✅ `sts2_adhesive` 连接层：新增 `src/Brain/Contract.cs` + `src/Brain/BrainClient.cs`（TCP + JSON-Lines，握手/心跳/单请求在途/自动重连/配置快照），**非破坏式**（默认不接管任何阶段）。
- ✅ 跨语言握手实测：`tools/brain_handshake/`（独立 .NET 工具，直接链接壳侧真实 `BrainClient`/`Contract`）与 Python 大脑往返，握手 + `card_reward/combat/shop` 三阶段；离线兜底与真实 `qwen2.5:7b-16k` 各 15/15 全绿。
- ✅ 首个阶段接线：`card_reward` 在 `use_external_brain=true` 且 `brain_phases` 含 `card_reward` 时改由大脑决策——`AutoSlayNode` 的 `NCardRewardSelectionScreen` 分支经 `BrainClient.RequestActionAsync` 取回 action，翻译成 `CHOOSE n` 复用既有 `_pendingLlm → proceed 门 → ExecuteLlmResult → ApplyCardRewardChoice` 全链；大脑超时/掉线退默认（跳过，见下条止血改动）。默认关闭时行为完全不变。
- ✅ 决策观测：大脑侧新增原子写决策时间线（`decisionlog.py`）+ 纯标准库只读网页观战端（`tools/viewer.py`），外部大脑模式绕过 `LlmClient` 的旧 viewer 看不到决策，改由大脑原生记录；离线 demo 与 viewer `/api/state` 自测通过。
- ✅ 人在环确认：`confirm_before_execute=true` 时落地游戏内 F5/F6/F7 热键门 + 左下角置顶 HUD，进程内 LLM 与外部大脑结果统一在 `_Process` 收口挂起等待确认，经既有执行链放行；默认关闭零行为变更，`dotnet build -c Release` 通过并部署。
- ✅ 大脑模式单一决策源（止血）：`use_external_brain=true` 时不再实例化进程内 `LlmClient`（消除显存里的第二份 7B）；未接管阶段退随机 Handler，大脑超时/掉线也退随机、绝不回落进程内 LLM；overlay 门与 `TryRequestLlmForOverlay` 各处对 `_llm` 判空降级。
- ✅ 第二阶段接线：`combat` 接入大脑——`GameStateSerializer.BuildCombatObservation` 产出契约 combat 结构化观测（手牌/药水/敌人序号与槽位严格对齐 `ParseAndStartCombatPlan`），`AutoSlayNode` 玩家回合分支经 `BrainClient.RequestActionAsync`（战斗专用上限 `BrainCombatTimeoutMs=25s`）取回 action，`BrainCombatActionToText` 翻成既有 `PLAY/POTION/END_TURN` 文本，复用 `_pendingLlm → confirm 门 → ExecuteLlmResult("combat") → ParseAndStartCombatPlan → ExecuteNextCombatStep` 全链（不新写执行路径）；大脑超时/掉线退默认 `END_TURN`。`dotnet build -c Release` 通过并部署。
- ⏭️ 下一步：依次把 `shop → map → event → restsite → rewards` 接到大脑（各自补 `observation` 构造器 + `action`→命令翻译并加进 `brain_phases`）；同步把其余阶段决策剥到 `sensor` 增量与稳定实体 id。

## 署名与许可

本仓库的 C# 壳派生自 **TokenSpire2**（原作者 **collinzrj**），在其可复用代码基础上做重命名分叉并新增进程外大脑接缝。
上游仓库未随本仓库分发；原作者致谢保留于本节。
本仓库遵循与上游相同的许可；分发前请确认并补齐 LICENSE。
