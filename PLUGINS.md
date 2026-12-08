# TypeScript 插件接入

一个插件包是 `plugins/<name>/` 下的独立目录，包含 `manifest.json` 和 `plugin.ts`。扫描目录时只读取清单，启用包时才加载入口。第三方 Python 插件可以沿用清单和配置键，将实现迁入 `plugin.ts`。Cortico API 5 World 使用自己的包清单，由 World 宿主装配。

## 最小示例

`plugins/hello/manifest.json`

```json
{
  "schema_version": 2,
  "name": "hello",
  "title": "启动问候",
  "kind": "feature",
  "version": "1.0.0",
  "description": "插件启动时，在控制台显示问候。",
  "config_schema": [
    {"key": "text", "type": "str", "label": "问候语", "default": "你好！"}
  ]
}
```

`plugins/hello/plugin.ts`

```ts
import type { Factory } from '../../src/plugins/contract.ts';

export const createPlugin: Factory = ctx => ({
  start() {
    ctx.publish({ type: 'message', role: 'assistant', text: ctx.config.text });
  },
  stop() {}
});
```

将目录拷到插件库，在插件页点「重新扫描」后启用。完整的定时器和热配置示例见 `plugins/greeting_demo/plugin.ts`。

## 包清单

`name` 与目录名相同。`kind` 支持 `platform`、`feature`、`brain`、`world`、`sidecar`、`local`。使用 `title`、`version`、`description` 展示包信息。`plugin` 可以指定注册别名，`world_domain` 可以描述世界所属领域。

`requires` 和 `pkg_requires` 列出须先启用的包。启动核心时会按依赖顺序恢复已启用的包。停用依赖前需要先停用使用它的包。分组在 `plugins/groups.json` 中定义。开关和参数沿用 `data/app_settings.json` 的 `pkg_plugins`、`plugin_config` 及各包的 `switch` 键。

`config_schema` 的每个字段包含 `key`、`type`、`label` 和 `default`。支持 `bool`、`int`、`float`、`json`、`secret` 和字符串；数值可以指定 `min`、`max`。客户端查询配置时，密钥显示为掩码。

## 运行接口

入口导出具名工厂 `createPlugin(ctx)`。每个 Bot 的宿主单独持有工厂返回的实例。接口定义见 `src/plugins/contract.ts`。

| 接口 | 行为 |
| --- | --- |
| `start()` / `stop()` | 完成启动与停止。返回的 Promise 可以等待监听端口就绪、清理连接和定时器。 |
| `configure(values)` | 可选。保存新配置时应用参数，`ctx.config` 同步更新。抛出异常会恢复先前参数。 |
| `status()` | 可选。返回可序列化状态，在包列表的 `detail` 里展示。 |
| `onMessage(text, uid, bot, session)` | 可选。接收控制台消息，已完整处理的命令可以返回 `true`。 |
| `invoke(action, args)` | 可选。供 `ctx.call` 和已接线的管理入口调用。 |
| `ctx.publish(event, session?)` | 向相应会话推送事件；省略会话即广播。 |
| `ctx.chat(text, uid, bot?)` | 通过当前 Bot 的模型和用户记忆生成回复。 |
| `ctx.call(name, action, args?)` | 调用运行中插件公开的操作。 |
| `ctx.worldHost` | 当前 Bot 的原生 World 宿主，可用于注册 World。 |

## 安装和运行依赖

随仓库提供 20 个 TypeScript 插件包。`pkg_plugins` 指定包名的值优先于原有 `switch`，扩展设置在重启后仍从同一个 `plugin_config` 键读取。第三方包在提供 `plugin.ts` 前可查看清单错误；启用时才会执行其工厂。

插件市场默认读取应用所在磁盘的 `plugins/plugins/<name>`。可用 `FAT_FISH_MARKET_DIR` 指定市场根目录，`FAT_FISH_PLUGINS_DIR` 指定安装目录。市场将源码包拷入安装目录，将资源包接线至引擎目录。「寻找插件」会在本地磁盘限深扫描，可通过 `FAT_FISH_SEEK_ROOTS` 指定扫描位置。

| 内置包 | 运行依赖 |
| --- | --- |
| `qq_platform` | NapCat / OneBot v11 和 QQ 账号，插件设置由 QQ 控制台管理。 |
| `bilibili_platform`、`bilibili_dm`、`bilibili_learn` | 配置 B 站房间和账号。私信轮询使用 UID 白名单。FFmpeg 推流需要可用画面源，直播姬音频使用 Windows 虚拟声卡。浏览器字幕源默认监听 `127.0.0.1:8768`。 |
| `brain_mc_bot`、`mc_world` | Mineflayer、mineflayer-pathfinder 和可连接的 Minecraft 服务器。 |
| `brain_mc_mod` | 游戏需加载 FeiyuAPI，`MINECRAFT_HTTP_PORT` 对应本机监听端口。自主决策可观察、导航、采集、合成、进食、读写容器和交易；`/看mc` 可独立观察。 |
| `brain_pc`、`brain_pvz` | Windows 活动窗口、koffi、pngjs 和视觉模型。主人可用 `/电脑做 <任务>`、`/电脑停`、`/pvz`、`/pvz停`。桌面插件可列出和切换窗口，打开记事本、计算器、画图或 `allowed_apps` 中配置的图形应用。每次输入前会检查前台窗口和左上角急停。 |
| `vox_tts` | 使用 VoxCPM2 的 `/health`、`/tts` 服务接口，或在插件面板选择 ONNX 并指定 VITS 模型、tokens 和所需词典。GLM 云端合成使用配置的 API Key。 |
| `sidecar_memory`、`sidecar_monitor`、`sidecar_telemetry` | 独立 Node 子进程，仅监听本机。默认端口依次为 8766、8770、8771。 |
