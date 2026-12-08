import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  root,
  settings,
  readJson,
  saveSettings,
  safeId,
  type ApiRequest,
  type Fields,
  type Publish,
} from './storage.ts';
import type { Factory, Plugin, PluginContext } from './plugins/contract.ts';
import { marketAction, marketList, seekPackages } from './plugins/market.ts';
import { isPluginOwner } from './plugins/owner.ts';

interface Field extends Fields {
  key: string;
  type: string;
}
interface Meta extends Fields {
  name: string;
  kind: string;
  title: string;
  dir: string;
  config_schema: Field[];
  manifest_errors: string[];
}
type Loaded = { plugin: Plugin; ctx: PluginContext };
export function scan(dir: string): Meta[] {
  const packages: Meta[] = [];
  const env = settings();
  if (!existsSync(dir)) return [];
  for (const info of readdirSync(dir, { withFileTypes: true })) {
    if ((!info.isDirectory() && !info.isSymbolicLink()) || /^[._]/.test(info.name)) continue;
    const name = info.name,
      path = join(dir, name);
    try {
      safeId(name);
      const m = readJson<Fields>(join(path, 'manifest.json'), {});
      if (m.name !== name || !['local', 'brain', 'world', 'feature', 'platform', 'sidecar'].includes(m.kind))
        throw new Error('manifest.name/kind 无效');
      const errors: string[] = [];
      const warnings: string[] = [];
      if (!/^[a-z][a-z0-9_]*$/.test(name)) errors.push('插件名需要使用小写蛇形命名');
      if (m.schema_version === undefined) warnings.push('缺少 schema_version，按版本 1 处理');
      else if (
        !Number.isInteger(Number(m.schema_version)) ||
        Number(m.schema_version) < 1 ||
        Number(m.schema_version) > 2
      )
        errors.push('不支持的 schema_version');
      if (m.kind === 'world' && !['im', 'game', 'vtuber', 'other'].includes(m.world_domain))
        errors.push('world_domain 无效');
      for (const key of ['requires', 'pkg_requires', 'optional_requires']) {
        if (m[key] === undefined) continue;
        if (!Array.isArray(m[key]) || m[key].some((dep: unknown) => typeof dep !== 'string' || !dep)) {
          errors.push(key + ' 必须是插件名数组');
          m[key] = [];
        }
      }
      if (
        m.config_schema !== undefined &&
        (!Array.isArray(m.config_schema) ||
          m.config_schema.some(
            (f: Field) =>
              !f ||
              typeof f.key !== 'string' ||
              !f.key ||
              ['__proto__', 'constructor', 'prototype'].includes(f.key),
          ))
      ) {
        errors.push('config_schema 须包含有效配置字段');
        m.config_schema = [];
      }
      if (!statSync(join(path, 'plugin.ts'), { throwIfNoEntry: false })?.isFile())
        errors.push('缺少 plugin.ts，旧 Python 插件须移植');
      packages.push({
        ...m,
        name,
        kind: m.kind,
        title: m.title || name,
        dir: path,
        plugin_key: m.plugin || name,
        config_schema: m.config_schema || [],
        enabled: !!(env.pkg_plugins?.[name] ?? env[m.switch] ?? m.default_on),
        manifest_errors: errors,
        manifest_warnings: warnings,
      });
    } catch (err) {
      packages.push({
        name,
        kind: 'invalid',
        title: name,
        dir: path,
        config_schema: [],
        manifest_errors: [String(err)],
        enabled: false,
      });
    }
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}
function config(meta: Meta): Fields {
  return {
    ...Object.fromEntries(meta.config_schema.map((f) => [f.key, f.default])),
    ...settings().plugin_config?.[meta.name],
  };
}
function clean(fields: Field[], values: Fields) {
  const patch: Fields = {};
  for (const f of fields) {
    if (!Object.hasOwn(values, f.key)) continue;
    const raw = values[f.key];
    if (f.type === 'secret' && (!raw || String(raw).includes('****'))) continue;
    if (f.type === 'json') patch[f.key] = typeof raw === 'string' ? JSON.parse(raw) : raw;
    else if (f.type === 'bool')
      patch[f.key] = [true, 1, 'true', 'y', 'yes', '1', 'on'].includes(
        typeof raw === 'string' ? raw.toLowerCase() : raw,
      );
    else if (f.type === 'int' || f.type === 'float') {
      const n = Number(raw);
      if (
        !Number.isFinite(n) ||
        (f.type === 'int' && !Number.isInteger(n)) ||
        n < (f.min ?? -Infinity) ||
        n > (f.max ?? Infinity)
      )
        throw new Error(f.key + ' 超出有效范围');
      patch[f.key] = n;
    } else patch[f.key] = String(raw ?? '');
  }
  return patch;
}
export class Plugins {
  readonly dir = process.env.FAT_FISH_PLUGINS_DIR || join(root, 'plugins');
  private readonly loaded = new Map<string, Loaded>();
  private enabled = false;
  private work: Promise<unknown> = Promise.resolve();
  private failures = new Map<string, string>();
  constructor(
    private publish: Publish,
    private chat: PluginContext['chat'],
    private worldHost?: () => PluginContext['worldHost'],
    private allowlist?: string[] | null,
  ) {}
  private serialize<T>(fn: () => Promise<T>) {
    const result = this.work.then(fn);
    this.work = result.catch(() => {});
    return result;
  }
  activeNames(): string[] {
    return [...this.loaded.keys()];
  }
  private meta(name: string) {
    const m = scan(this.dir).find((p) => p.name === name || p.plugin_key === name);
    if (!m) throw new Error('插件不存在: ' + name);
    return m;
  }
  async invoke(name: string, action: string, args: Fields = {}) {
    const plugin = this.loaded.get(name)?.plugin;
    if (!plugin?.invoke) throw new Error(name + ' 当前无法执行 ' + action);
    return plugin.invoke(action, args);
  }
  call(name: string, action: string, args: Fields = {}) {
    return this.invoke(name, action, args);
  }
  private async load(meta: Meta) {
    if (this.loaded.has(meta.name)) return;
    if (this.allowlist && !this.allowlist.includes(meta.name) && !this.allowlist.includes(meta.plugin_key))
      throw new Error('该 Bot 未获配此插件');
    if (!this.enabled) throw new Error('核心未运行');
    if (meta.manifest_errors.length) throw new Error(meta.manifest_errors.join('，'));
    const missing = [...(meta.requires || []), ...(meta.pkg_requires || [])].filter(
      (name) => !this.loaded.has(name),
    );
    if (missing.length) throw new Error('依赖未启用: ' + missing.join('、'));
    const entry = pathToFileURL(join(meta.dir, 'plugin.ts'));
    entry.searchParams.set('revision', String(statSync(join(meta.dir, 'plugin.ts')).mtimeMs));
    const mod: { createPlugin?: Factory } = await import(entry.href);
    if (typeof mod.createPlugin !== 'function') throw new Error('plugin.ts 需导出 createPlugin(ctx)');
    const worldHost = this.worldHost?.();
    const ctx: PluginContext = {
      worldHost,
      name: meta.name,
      config: config(meta),
      publish: (event, session) => this.publish({ ...event, bot_id: worldHost?.bot || 'feiyu' }, session),
      chat: this.chat,
      call: (name, action, args) => this.invoke(name, action, args),
    };
    const plugin = mod.createPlugin(ctx);
    if (!plugin || typeof plugin.start !== 'function' || typeof plugin.stop !== 'function')
      throw new Error('插件需实现 start/stop 方法');
    try {
      await plugin.start();
    } catch (error) {
      await Promise.resolve()
        .then(() => plugin.stop())
        .catch(() => {});
      throw error;
    }
    this.loaded.set(meta.name, { ctx, plugin });
    this.failures.delete(meta.name);
  }
  private async unload(name: string) {
    const active = this.loaded.get(name);
    if (active) {
      await active.plugin.stop();
      this.loaded.delete(name);
    }
  }
  private async toggle(name: string, on: boolean) {
    const meta = this.meta(name);
    if (on) await this.load(meta);
    else {
      const consumers = scan(this.dir).filter(
        (p) =>
          this.loaded.has(p.name) && [...(p.requires || []), ...(p.pkg_requires || [])].includes(meta.name),
      );
      if (consumers.length)
        throw new Error('先停用依赖当前包的插件: ' + consumers.map((p) => p.name).join('、'));
      await this.unload(meta.name);
    }
    saveSettings({
      pkg_plugins: { ...settings().pkg_plugins, [meta.name]: on },
      ...(meta.switch ? { [meta.switch]: on } : {}),
    });
    this.publish({ type: 'plugins_updated', name: meta.name });
    return { ok: true, applied: true, hint: on ? '已装载' : '已停用' };
  }
  reloadPlugin(name: string) {
    return this.serialize(async () => {
      await this.unload(name);
      return this.toggle(name, true);
    });
  }
  start(): Promise<void> {
    return this.serialize(async () => {
      if (this.enabled) return;
      this.enabled = true;
      const selected = scan(this.dir).filter(
        (p) =>
          p.enabled &&
          (!this.allowlist || this.allowlist.includes(p.name) || this.allowlist.includes(p.plugin_key)),
      );
      const visiting = new Set<string>(),
        visited = new Set<string>();
      const visit = async (p: Meta) => {
        if (visited.has(p.name)) return;
        if (visiting.has(p.name)) throw new Error('循环依赖: ' + p.name);
        visiting.add(p.name);
        try {
          for (const dep of [...(p.requires || []), ...(p.pkg_requires || [])]) {
            const child = selected.find((m) => m.name === dep);
            if (child) await visit(child);
          }
          await this.load(p);
        } catch (err) {
          this.failures.set(p.name, String(err));
          this.publish({ type: 'error', text: p.title + ': ' + String(err) });
        } finally {
          visiting.delete(p.name);
          visited.add(p.name);
        }
      };
      for (const p of selected) await visit(p);
    });
  }
  stop(): Promise<void> {
    return this.serialize(async () => {
      this.enabled = false;
      const errors = [];
      for (const name of [...this.loaded.keys()].reverse()) {
        try {
          await this.unload(name);
        } catch (err) {
          errors.push(err);
        }
      }
      if (errors.length) throw new AggregateError(errors, '部分插件停止失败');
    });
  }
  async handleUrgent(text: string, uid: string, bot = 'feiyu', session?: string): Promise<boolean> {
    const p = new Map([
      ['/电脑停', 'brain_pc'],
      ['/pvz停', 'brain_pvz'],
    ]).get(text.trim());
    if (!p || !this.loaded.has(p) || !isPluginOwner(uid)) return false;
    await this.loaded.get(p)?.plugin.onMessage?.(text, uid, bot, session);
    return true;
  }
  async onMessage(text: string, uid: string, bot = 'feiyu', session?: string): Promise<boolean> {
    let handled = false;
    for (const { plugin, ctx } of this.loaded.values()) {
      try {
        const result = await plugin.onMessage?.(text, uid, bot, session);
        if (result === true) handled = true;
      } catch (err) {
        this.publish({ type: 'error', text: ctx.name + ': ' + String(err) }, session);
      }
    }
    return handled;
  }
  private list() {
    const items = scan(this.dir).map((p) => ({
      ...p,
      running: this.loaded.has(p.name),
      detail:
        this.loaded.get(p.name)?.plugin.status?.() ??
        (this.failures.has(p.name) ? { error: this.failures.get(p.name) } : {}),
      missing_deps: [...(p.requires || []), ...(p.pkg_requires || [])].filter((n) => !this.loaded.has(n)),
    }));
    return {
      items,
      enabled_map: settings().pkg_plugins || {},
      core_running: this.enabled,
      groups: readJson<Fields>(join(this.dir, 'groups.json'), { groups: {} }).groups,
    };
  }
  private async handle(req: ApiRequest) {
    const { path, method, body } = req;
    const cfg = /^\/api\/plugins\/([^/]+)\/config$/.exec(path);
    if (cfg) {
      const meta = this.meta(decodeURIComponent(cfg[1]));
      const values = config(meta);
      const fields = meta.config_schema.map((f) => ({
        ...f,
        value: f.type === 'secret' && values[f.key] ? '****' : values[f.key],
        masked: f.type === 'secret' && !!values[f.key],
      }));
      if (method === 'GET')
        return {
          name: meta.name,
          display_name: meta.title,
          description: meta.description,
          version: meta.version,
          kind: meta.kind,
          has_config: fields.length > 0,
          enabled: meta.enabled,
          fields,
        };
      if (method === 'POST') {
        const patch = clean(meta.config_schema, body.values || {}),
          current = settings().plugin_config || {};
        const active = this.loaded.get(meta.name),
          next = { ...values, ...patch };
        if (active) {
          active.ctx.config = next;
          try {
            await active.plugin.configure?.(next);
          } catch (error) {
            active.ctx.config = values;
            await active.plugin.configure?.(values);
            throw error;
          }
        }
        saveSettings({ plugin_config: { ...current, [meta.name]: { ...current[meta.name], ...patch } } });
        return { ok: true, name: meta.name, applied: !!active?.plugin.configure };
      }
    }
    if (method === 'GET') {
      if (path === '/api/plugins') return this.list();
      if (path === '/api/plugins/market') return marketList(this.dir);
      return;
    }
    if (method !== 'POST') return;
    if (path === '/api/plugins/toggle' || path === '/api/plugins/local')
      return this.toggle(body.name, !!body.on);
    if (path === '/api/plugins/group') {
      const group = this.list().groups[body.group];
      if (!group) throw new Error('未知分组');
      const results: Fields = {};
      const members = [...group.packages];
      if (body.action === 'off') members.reverse();
      for (const name of members) {
        try {
          results[name] = await this.toggle(name, body.action !== 'off');
        } catch (error) {
          results[name] = { ok: false, error: String(error) };
        }
      }
      return { ok: Object.values(results).every((r) => r.ok), results };
    }
    if (path === '/api/plugins/rescan') return { ok: true, packages: this.list().items };
    if (path === '/api/plugins/market') {
      const m = scan(this.dir).find((p) => p.name === body.name);
      if (body.action === 'uninstall' && m) await this.toggle(m.name, false);
      return marketAction(this.dir, body.action, body.name);
    }
    if (path === '/api/plugins/seek') return seekPackages(this.dir);
    if (path === '/api/plugins/brain' || path === '/api/plugins/sidecar') {
      const meta = this.meta(body.name);
      if (!['brain', 'world', 'sidecar'].includes(meta.kind)) throw new Error('插件类型不匹配');
      if (body.action === 'status')
        return {
          ok: true,
          status: { running: this.loaded.has(meta.name), ...this.loaded.get(meta.name)?.plugin.status?.() },
        };
      if (body.action === 'restart') await this.unload(meta.name);
      if (['restart', 'start', 'stop'].includes(body.action))
        return this.toggle(meta.name, body.action !== 'stop');
      return { ok: true, result: await this.invoke(meta.name, body.action, body.args) };
    }
  }
  async route(req: ApiRequest): Promise<unknown> {
    if (!/^\/api\/plugins(?:\/|$)/.test(req.path)) return;
    try {
      return req.method === 'POST' ? await this.serialize(() => this.handle(req)) : await this.handle(req);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}
