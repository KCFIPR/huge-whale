# AGENTS.md

## 项目入口

- 大肥鱼是 DeepSeek Harness（dsh）的插件工作区。对外介绍、安装和配置见 [README.md](README.md)。
- 改动 dsh 接入前先看 [插件开发参考](tech-docs/dsh-plugin-development.md)，再核对目标宿主版本的 API。以当前宿主实际提供的服务与事件为准。
- `plugins/persona-memory/` 提供人格、记忆和 `dafeiyuMemory` Host 服务。根目录的 `index.js`、`package.json` 和 `cordis.patch.yml` 是现有安装的兼容入口。变更 bundle 元数据时核对这两个入口。
- `plugins/sts2/` 是独立 bundle。JavaScript 决策端调用 dsh 模型，`mod/` 的 C# 游戏端采集状态和执行动作。`legacy-decision/tools/viewer.py` 用于浏览决策记录。

## 修改约定

- 每个插件维护自己的包名、插件条目、配置和本地数据。涉及持久化结构时兼容已有 profile 数据。
- 人格和自动功能按 preset 配置，记忆在同一 profile 的会话间共享。涉及记忆读写时保留来源、更正和遗忘语义。
- 局内模型决策及重试由 dsh 端负责。改动通信消息时核对 JavaScript bridge 与 C# BrainClient，保留手动暂停和无决策时的玩家接管。
- 新的调研、上游检出、运行日志和临时部署脚本放在已忽略的本地目录或路径。上游代码及素材的来源记录随相关组件维护。

## 验证

- 游戏验证需要用 Computer Use 启动、查看或操作界面时，先告诉用户要验证的场景和预计等待时间，获得同意后再使用。
- JavaScript 使用 Node.js 22 或更新版本。按改动范围用 `node --check` 检查源码，用 `npm pack --dry-run ./plugins/persona-memory` 或 `npm pack --dry-run ./plugins/sts2` 核对包文件。插件加载、配置与生命周期在 dsh 验证。
- C# mod 用 .NET 9 SDK 构建。命令及 Steam 路径参数见 [游戏插件说明](plugins/sts2/README.md#构建和验证)。
