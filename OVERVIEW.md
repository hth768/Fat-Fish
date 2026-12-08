# 肥鱼单机版 · TypeScript 架构

`src/app.ts` 启动回环 HTTP 服务，根据命令行参数打开 Edge 或浏览器。桌面主界面由 `webui/index.html`、`webui/app.ts`、`webui/styles.css` 组成。浏览器通过 REST 操作核心，聊天和运行状态通过 SSE 返回。

| 模块 | 位置 | 作用 |
| --- | --- | --- |
| 应用与会话 | `src/server.ts`、`src/runtime.ts`、`src/chat-queue.ts` | HTTP、事件、Bot 启停、同一会话的串行处理、合并与插嘴 |
| 智能体 | `src/chat-intent.ts`、`src/chat-context.ts`、`src/providers.ts` | 识别请求、构造模型上下文、能力路由和回复后学习 |
| 记忆 | `src/memory.ts`、`src/history.ts`、`src/vector-memory.ts` | 短期会话、档案、笔记、历史检索、向量召回、导入导出和总结 |
| World 宿主 | `src/worlds.ts`、`src/brain.ts` | 同进程装配 World、事件账本、凭据、环境提示词和模型工具循环 |
| 插件 | `src/plugins.ts`、`plugins/` | 发现、装载与停止 20 个内置包，管理配置及外部服务 |
| QQ | `plugins/qq_platform/`、`webui/qq.ts` | qq-final 原生实现、OneBot v11、插件管理器与专用控制台 |
| 构建与自编程 | `src/builder.ts`、`src/builder/` | 构建会话、工作区、审批、Issue 和生成 TS 插件 |
| 媒体与外观 | `src/media.ts`、`src/vision.ts`、`src/appearance.ts` | 附件、音视频处理、模型路由、图标和主题 |

## 运行边界

QQ 和普通 TypeScript World 在肥鱼进程内执行。三个独立服务插件使用自己的 Node 生命周期。视频解码和推流使用 FFmpeg，桌面输入依赖 Windows，Minecraft 需要相应服务器或模组。VoxCPM 等外部模型服务按插件配置连接。

核心可以独立于这些外部服务启动。插件页列出每个包的启用状态、运行状态和启动失败原因。源码启动命令、配置路径和升级方式见 [README](README.md)。
