# 肥鱼单机版 · Fat-Fish

肥鱼娘的 TypeScript 桌面控制台。Node.js 在本机提供聊天、记忆、总结、模型设置、构建助手和插件管理。Windows 默认用 Edge 的独立窗口显示控制台，其他平台可以使用浏览器。

## 从源码启动

需要 Node.js 24.12 或更新版本及 npm。在仓库根目录运行：

```sh
npm ci
npm start -- --with-core
```

Windows 也可以双击 `start_app.bat`。默认地址为 `http://127.0.0.1:8900`。只开控制台时省略 `--with-core`。无窗口运行可以用 `npm start -- --with-core --no-window --port 8900`。该服务仅绑定本机回环地址。

第一次聊天前，在「配置 → AI 供应商」添加模型，填写模型名、端点和 API Key，选择对话能力。OpenAI 兼容端点和 Anthropic Messages 端点均可使用。视觉、推理和角色任务可单独路由。

## QQ / NapCat

「插件 → QQ 平台插件」使用 [qq-final 0.6.62](https://github.com/hth768/cortico-world-qq-final/tree/1ad6148b5fe524cbe0d3a7c8f9516c8dd017f1d1) 的源代码。实现和许可证位于 `plugins/qq_platform/`。肥鱼在本进程加载该 World，投递事件、保存附件、驱动工具调用并显示它的控制台。其他 API 5 World 可在「配置 → Cortico World」指定扩展目录和启用的 World。

1. 启动核心。在「插件」中打开 QQ 平台的设置，选择正向或反向连接并填写监听名单。
2. 启用 QQ 插件，点击该行的「QQ 控制台」。反向模式默认监听 `ws://127.0.0.1:8080/onebot/v11/ws`。在「连接与监听」查看生效的 Token，填入 NapCat 反向客户端。正向模式下填写 NapCat WebSocket 服务的地址和 Token。
3. 在「监听名单」配置允许的群和私聊，在「接收与发送策略」选择被动、主动查收、混合或批量模式。可以从「实时事件」检查收发是否抵达宿主。

主动查收模式可以在桌面主人会话里输入 `/qq 查看未读消息`。模型通过 `qq_inbox` 查询或预约下次查收。未读消息会等到查收时再处理。

桌面主人可用 `/发空间 内容` 发帖，或用 `/主动说话` 选择已监听的会话。修改连接地址、Token 等标明需重启的设置后，在插件页重新启用 QQ。

QQ 插件包含原有的 20 个工具，以及消息引用、合并转发、媒体与文件库、表情、QQ 空间、语音、群管理、限速、主动说话和提醒。实际可用的协议动作取决于 NapCat 版本、QQ 账号权限和插件配置。离线语音使用 Node 原生 Sherpa-ONNX 和 SenseVoice 模型，可以在控制台按需下载权重。

## 数据和升级

- 应用设置沿用 `data/app_settings.json`。外观、构建会话以及插件开关仍在本机保存。
- 主 Bot 沿用 `libs/qq_bot_runtime/` 下的记忆数据路径，其他 Bot 使用 `agents/<id>/memory/`。程序可以读取旧 JSON、JSONL 和 SQLite 历史。通过 `FAT_FISH_DATA_DIR` 与 `FAT_FISH_ENGINE_DIR` 可为副本指定独立的数据目录；旧变量 `FEIYU_QQ_BOT` 也可指定引擎数据目录。
- 升级已有部署时，先备份原应用的 `data/` 和引擎数据目录，再让新版使用这些目录。旧版手工写入 `config.py` 的设置请迁入覆盖层；例如外部 World 使用 `CORTICO_ENABLED`、`CORTICO_PACKAGE_ROOTS` 和 `CORTICO_WORLDS`。
- 内置插件的入口是 `plugin.ts`。第三方插件保留 manifest 并移植为 TypeScript 后即可加载。接口和最小示例见 [插件接入说明](PLUGINS.md)。
- 语音、视觉和向量模型各自按需加载。旧部署的 Python 虚拟环境和仅含 PyTorch 权重的目录需要换成对应的原生模型格式，或配置兼容推理服务。本地视觉可指定 Transformers.js `image-to-text` ONNX 模型目录，也可填写本机 OpenAI 兼容视觉服务的 `/v1` 地址。

桌面的麦克风按钮支持单次录音。`/开语音` 开启当前会话的连续对讲，`/语音对讲关` 结束收音。`/语音对讲 朗读 文本` 调用已启用的语音合成插件。本地 VITS 使用 ONNX 权重，VoxCPM2 可通过兼容的 `/tts` 服务使用。

## 开发与验证

```sh
npm run build
npm test
```

构建会检查后端、插件以及浏览器源码，并生成控制台资源。测试使用临时数据目录、本机模拟模型与 OneBot 服务。设置 `QQ_TEST_FFMPEG` 为 FFmpeg 可执行文件路径可以运行 QQ 的两个真实转码测试。在 PowerShell 中可以用 `$env:QQ_TEST_FFMPEG = (Get-Command ffmpeg).Source`。

目录和运行方式见 [项目概览](OVERVIEW.md)。仓库中早期的比较报告、调试笔记与旧 GitHub Release 记录的是当时的 Python 版本。
