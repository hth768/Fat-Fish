import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { botDir, settings, saveSettings, type Fields } from '../../src/storage.ts';
import { type Definition } from '../../src/worlds.ts';
import type { Factory } from '../../src/plugins/contract.ts';
import { definition } from './src/definition.ts';
import { QQWorld } from './src/world.ts';
import { qqDefaults } from './src/config.ts';

const directory = fileURLToPath(new URL('./', import.meta.url));
function initialConfig(config: Fields) {
  const old = settings(),
    defaults = { ...qqDefaults(), ...config };
  const aliases: Record<string, string> = {
    wsHost: 'WS_HOST',
    wsPort: 'WS_PORT',
    wsPath: 'WS_PATH',
    wsUrl: 'QQ_WS_URL',
    mode: 'QQ_WS_MODE',
    groups: 'QQ_GROUP_WHITELIST',
  };
  for (const [key, alias] of Object.entries(aliases))
    if (old[alias] != null) Object.assign(defaults, { [key]: old[alias] });
  return { ...defaults, ...old.CORTICO_WORLDS?.qqbot, ...old.plugin_config?.qq_platform, enabled: true };
}
export const createPlugin: Factory = (ctx) => {
  let world: QQWorld | undefined,
    current = initialConfig(ctx.config);
  const assembly = ctx.worldHost;
  return {
    async start() {
      if (!assembly) throw new Error('QQ 插件需要原生 World 宿主');
      world = (await assembly.addBuiltin(
        definition as unknown as Definition,
        directory,
        current,
        join(botDir(assembly.bot), 'qqbot'),
      )) as unknown as QQWorld;
    },
    async configure(cfg) {
      const next = { ...current, ...cfg };
      world?.configure(next);
      current = next;
    },
    async stop() {
      if (world) await assembly?.removeBuiltin(world.id);
      world = undefined;
    },
    status() {
      const view = world?.webUi();
      return {
        running: !!world,
        version: '0.6.62',
        lamps: view?.lamps,
        badges: view?.badges,
        tools: world?.tools().map((t) => t.name),
      };
    },
    async invoke(action, args) {
      if (!world || !assembly) throw new Error('QQ 插件未运行');
      const decl = world.webUi();
      if (action === 'panels') return { panels: decl.panels, lamps: decl.lamps, badges: decl.badges };
      if (action === 'stream') return decl.stream?.(String(args.panel), args.socket);
      if (action === 'panel') return decl.invoke?.(String(args.panel), String(args.method), args.args || []);
      if (action === 'settings') {
        const group = decl.config?.find((g) => g.id === args.group);
        if (!group) throw new Error('未知配置组');
        const next = structuredClone(current);
        for (const [key, v] of Object.entries(args.values || {})) {
          const field = group.schema.properties[key];
          if (!field || !key.startsWith('worlds.qqbot.')) throw new Error('未知配置 ' + key);
          if (field.enum && !field.enum.includes(v as never)) throw new Error('选项无效 ' + key);
          if (
            (field.type === 'integer' && !Number.isInteger(v)) ||
            (field.type === 'boolean' && typeof v !== 'boolean') ||
            (field.type === 'string' && typeof v !== 'string')
          )
            throw new Error('类型无效 ' + key);
          if (
            typeof v === 'number' &&
            (!Number.isFinite(v) || v < (field.minimum ?? -Infinity) || v > (field.maximum ?? Infinity))
          )
            throw new Error('值超出范围 ' + key);
          const parts = key.split('.').slice(2);
          let target: Fields = next;
          for (const part of parts.slice(0, -1)) target = target[part] ||= {};
          target[parts.at(-1)!] = v;
        }
        saveSettings({ plugin_config: { ...settings().plugin_config, qq_platform: next } });
        current = next;
        world.configure(current);
        return { ok: true };
      }
      if (action === 'send_private_msg' || action === 'send_group_msg') {
        const tool = world.tools().find((t) => t.name === 'qq_send')!;
        const to = action === 'send_group_msg' ? 'group:' + args.group_id : 'private:' + args.user_id;
        return tool.handler(
          { to, text: String(args.message || '') },
          {
            role: 'main',
            log: assembly.logger('qqbot'),
            queueExternalEvents: (events) => assembly.queueExternalEvents(events),
            callId: 'plugin',
            round: 0,
          },
        );
      }
      throw new Error('未知 QQ 操作 ' + action);
    },
  };
};
