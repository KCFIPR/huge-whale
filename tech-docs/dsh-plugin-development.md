# dsh 插件开发参考

本仓库的 bundle 以 dsh Desktop `0.2.2-rc.1` 为开发基线。查阅 [dsh 官方开发文档](https://deepseek-harness.github.io/deepseek-harness/) 和 [宿主源码](https://github.com/deepseek-ai/deepseek-harness)，并用目标运行时核对具体接口。

## Bundle 与配置

- 在 `package.json` 用 `dsh.bundle.patch` 指向 bundle 自己的 `cordis.patch.yml`。`exports` 声明 Host 入口与需要暴露的 client、locale、icon。打包前核对 `files` 是否覆盖入口的运行时依赖。
- bundle 的 npm 包名、入口导出的插件名、patch 条目 ID 用途各自独立。可沿用 [人格记忆 bundle](../plugins/persona-memory/cordis.patch.yml) 或 [STS2 bundle](../plugins/sts2/cordis.patch.yml) 的现有结构。
- Host 入口导出 `apply(ctx, config)`，用 `inject` 声明所需服务，用 `Config` 提供宿主配置 schema。插件管理器保存的是当前 profile 的配置。编辑 patch 时注意覆盖条目的 `config` 会整体替换。
- 有 Web 配置界面时，把 client 入口通过 `exports` 与 `dsh.client` 暴露给宿主。参考 [人格记忆的 manifest](../plugins/persona-memory/package.json) 和 [配置界面入口](../plugins/persona-memory/client.js)。

## 运行时接入

| 场景 | 本仓库用法 |
|---|---|
| 初始化和清理 | 由 `ctx.effect` 管理注册、后台任务和连接的生命周期。通过 `ctx.get` 查找可选服务。 |
| 系统提示与召回 | 稳定身份放在 system prompt section。按会话和本轮输入计算的召回在 runtime context 阶段注入。 |
| 对话事件和工具 | 通过宿主事件处理已完成的用户轮次，用宿主工具注册接口公开记忆工具。持久化记忆保存在插件自己的 profile 数据目录。 |
| 模型调用 | 通过 `ctx.llm.prepareCall` 使用宿主路由。跨轮次的任务应传递取消信号，并区分超时和无效输出。 |
| 跨插件通信 | 人格插件暴露 `dafeiyuMemory`。游戏插件按约定提交对局事件；对局流和会话路由由配置决定。 |

## 安装与验证

1. 用 `npm pack --dry-run ./plugins/persona-memory` 或 `npm pack --dry-run ./plugins/sts2` 检查安装包文件。
2. 在 dsh 插件管理中用 bundle 的绝对路径安装。支持 `plugin_manager` 的宿主也可用 `install_bundle`。查看插件启用状态和宿主日志。
3. 用目标宿主的服务与事件检查能力核对新增接口。宿主提供 `cordis_inspect_query` 时可查询 Service、Event 和 Tool。
4. 验证配置保存、重新加载及禁用清理。改到 preset 或 profile 作用域时，分别用多个会话或 profile 确认数据边界。
