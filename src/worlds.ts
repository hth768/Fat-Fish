import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  saveSettings,
  writeAtomic,
  appendJson,
  botDir,
  readJson,
  readLines,
  root,
  settings,
  writeJson,
  type Fields,
  type Publish,
} from './storage.ts';
import type { Logger } from 'cortico/core/types.ts';
import { modelCapabilities } from './providers.ts';
import { discover, useSdk } from './world-packages.ts';

export interface Tool {
  name: string;
  description: string;
  parameters: Fields;
  endsTurn?: boolean;
  barrierAfter?: boolean;
  handler: (args: Fields, ctx: Fields) => unknown;
}
interface World {
  id: string;
  start(host: Fields): unknown;
  stop(): unknown;
  tools(): Tool[];
  onTurnEnded?(): void;
  outputTap?(): { onEvent?: (event: Fields) => void; onAbort?: () => void };
  webUi?(language: string): Fields | undefined;
  console?(language: string): Fields | undefined;
  envPromptVars?(): Fields | null | Promise<Fields | null>;
}
export interface Definition {
  id: string;
  label?: string;
  defaults?: () => Fields;
  create(ctx: Fields): World;
  preflight?(ctx: Fields): void;
}
interface Slot {
  def: Definition;
  directory: string;
  packageName: string;
  cfg: Fields;
  world?: World;
  reason?: string;
  dataDir?: string;
}
function deepMerge(target: Fields, patch: Fields) {
  for (const [key, value] of Object.entries(patch)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {};
      deepMerge(target[key], value);
    } else target[key] = value;
  }
  return target;
}
export class Worlds {
  readonly slots = new Map<string, Slot>();
  readonly missing: { id: string; reason: string }[] = [];
  private ledger: Fields[] = [];
  private pending: Fields[] = [];
  private deferred = new WeakMap<Fields, () => Promise<Fields | undefined>>();
  private sdk?: ReturnType<typeof useSdk>;
  private closed = false;
  private operations: Promise<unknown> = Promise.resolve();
  private state: Fields;
  private readonly run = randomUUID();
  constructor(
    readonly bot: string,
    private publish: Publish,
    private wake: (trigger: string) => void,
  ) {
    this.state = readJson(join(botDir(bot), 'cortico_worlds.json'), { worlds: {} }).worlds || {};
  }
  async addBuiltin(def: Definition, directory: string, cfg: Fields, dataDir: string) {
    if (this.closed || this.slots.has(def.id)) throw new Error('World 重复或宿主已关闭 ' + def.id);
    const slot: Slot = { def, directory, packageName: def.id, cfg, dataDir };
    this.slots.set(def.id, slot);
    try {
      await this.activate(slot);
    } catch (e) {
      this.slots.delete(def.id);
      throw e;
    }
    return slot.world!;
  }
  async removeBuiltin(id: string) {
    const slot = this.slots.get(id);
    if (slot?.world) await slot.world.stop();
    this.slots.delete(id);
    this.take((e) => e.source === id);
  }
  async load() {
    const cfg = settings();
    this.ledger = readLines(join(botDir(this.bot), 'cortico_events.jsonl'));
    if (!cfg.CORTICO_ENABLED) return;
    this.sdk = useSdk(cfg.CORTICO_CORE_ROOT || '');
    const allowed = cfg.CORTICO_LOAD_ONLY as string[] | undefined;
    for (const pkg of discover(cfg.CORTICO_PACKAGE_ROOTS || [])) {
      if (
        allowed?.length &&
        !allowed.includes(pkg.name) &&
        !allowed.includes(pkg.name.replace(/^cortico-world-/, ''))
      )
        continue;
      try {
        if (pkg.api !== 5) throw new Error('需要 Cortico API 5，本包为 ' + pkg.api);
        if (!pkg.entry) throw new Error('包未声明入口');
        const mod = await import(pathToFileURL(pkg.entry).href);
        const def: Definition = mod.default?.create
          ? mod.default
          : Object.values(mod).find((v) => (v as Definition)?.create);
        if (!def || typeof def.id !== 'string' || !def.create) throw new Error('缺少 WorldDefinition');
        if (this.slots.has(def.id)) throw new Error('重复 World ID ' + def.id);
        const section = deepMerge(
          def.defaults?.() || { enabled: false },
          this.state[def.id] || this.state[pkg.name] || {},
        );
        deepMerge(section, cfg.CORTICO_WORLDS?.[pkg.name] || {});
        deepMerge(section, cfg.CORTICO_WORLDS?.[def.id] || {});
        const slot: Slot = { def, directory: pkg.dir, packageName: pkg.name, cfg: section };
        this.state[def.id] = section;
        this.slots.set(def.id, slot);
        if (section.enabled) await this.activate(slot);
      } catch (e) {
        this.missing.push({ id: pkg.name, reason: String(e) });
        this.publish({ type: 'debug', level: 'warn', where: pkg.name, text: String(e) });
      }
    }
  }
  private save() {
    writeJson(join(botDir(this.bot), 'cortico_worlds.json'), {
      worlds: this.state,
      savedAt: Date.now() / 1000,
    });
  }
  private async activate(slot: Slot) {
    const id = slot.def.id,
      dir = botDir(this.bot),
      secretPath = join(dir, 'cortico_secrets.json');
    mkdirSync(slot.dataDir || dir, { recursive: true });
    const ctx = {
      id,
      cfg: slot.cfg,
      timezone: settings().CORTICO_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
      botName: settings().DISPLAY_NAME || '肥鱼娘',
      botDir: dir,
      packageDir: slot.directory,
      dataDir: slot.dataDir || dir,
      repoRoot: root,
      secret: (key: string) => readJson<Fields>(secretPath, {})[key] || process.env[key] || '',
      storeSecret: (key: string, value: string) =>
        writeJson(secretPath, { ...readJson(secretPath, {}), [key]: String(value) }),
      persist: (patch: Fields) => {
        deepMerge(slot.cfg, patch);
        this.save();
      },
      restart: () => this.change(id, 'restart'),
    };
    slot.def.preflight?.(ctx);
    const world = slot.def.create(ctx);
    if (!world || world.id !== id) throw new Error('World 实例 ID 与定义不一致');
    const names = new Set(this.tools().map((t) => t.name));
    slot.world = world;
    try {
      await world.start(this.host(id, () => slot.world === world));
      for (const tool of world.tools()) {
        if (names.has(tool.name)) throw new Error('重复工具名 ' + tool.name);
        names.add(tool.name);
      }
      slot.world = world;
      slot.reason = undefined;
    } catch (err) {
      slot.reason = String(err);
      slot.world = undefined;
      await world.stop();
      throw err;
    }
  }
  change(id: string, action: 'on' | 'off' | 'restart'): Promise<void> {
    const perform = async () => {
      const slot = this.slots.get(id);
      if (!slot || this.closed) throw new Error('World 未加载 ' + id);
      if (slot.dataDir) throw new Error('内置插件请在插件页启停');
      if (slot.world && action !== 'on') {
        await slot.world.stop();
        slot.world = undefined;
      }
      if (action !== 'restart') slot.cfg.enabled = action === 'on';
      if (slot.cfg.enabled && !slot.world) await this.activate(slot);
      this.save();
      if (action !== 'restart') {
        const sections = settings().CORTICO_WORLDS || {};
        saveSettings({
          CORTICO_WORLDS: { ...sections, [id]: { ...sections[id], enabled: slot.cfg.enabled } },
        });
      }
    };
    const task = this.operations.then(perform);
    this.operations = task.catch(() => {});
    return task;
  }
  logger(area: string): Logger {
    const emit: Logger['emit'] = (level, text) =>
      this.publish({ type: 'debug', level, text, where: area, bot_id: this.bot });
    return {
      emit,
      child: (name) => this.logger(area + '.' + name),
      trace: (text) => emit('trace', text),
      debug: (text) => emit('debug', text),
      info: (text) => emit('info', text),
      warn: (text) => emit('warn', text),
      error: (text) => emit('error', text),
    };
  }
  private host(source: string, isActive: () => boolean) {
    const latest = () => Number(this.ledger.at(-1)?.cursor || 0);
    const range = (q: Fields = {}) => {
      const rows = this.ledger.filter(
        (e) =>
          (q.fromCursor == null || e.cursor >= q.fromCursor) &&
          (q.toCursor == null || e.cursor <= q.toCursor) &&
          (!q.fromTs || Date.parse(e.ts) >= Date.parse(q.fromTs)) &&
          (!q.toTs || Date.parse(e.ts) <= Date.parse(q.toTs)) &&
          ['source', 'origin', 'senderKey'].every((k) => q[k] == null || q[k] === e[k]),
      );
      return q.limit === undefined ? rows : rows.slice(Math.max(0, rows.length - q.limit));
    };
    const around = (cursor: number, before: number, after: number) => {
      const i = this.ledger.findIndex((e) => e.cursor === cursor);
      return i < 0 ? [] : this.ledger.slice(Math.max(0, i - before), i + after + 1);
    };
    const recordEvent = (event: Fields, deliver: boolean) => {
      if (this.closed || !isActive()) throw new Error('World 已停止');
      const saved: Fields = {
        type: event.type,
        text: event.text || '',
        origin: 'external',
        tags: [],
        meta: {},
        ...event,
        blobs: this.saveBlobs(event.blobs || []),
        ts: event.ts || new Date().toISOString(),
        source,
        contextDelivery: deliver ? 'deliver' : 'archive-only',
        cursor: latest() + 1,
        run: this.run,
      };
      appendJson(join(botDir(this.bot), 'cortico_events.jsonl'), saved);
      this.ledger.push(saved);
      return saved;
    };
    const pushEvent = async (event: Fields, opts: Fields = {}) => {
      const saved = recordEvent(event, opts.deliver !== false);
      if (opts.deliver !== false) {
        this.pending.push(saved);
        this.wake(opts.trigger || (saved.origin === 'internal' ? 'flush' : 'debounce'));
      }
      return saved;
    };
    const log = this.logger(source);
    return {
      pushEvent,
      pushDeferred: (spec: Fields, opts?: Fields) => {
        if (this.closed || !isActive()) return;
        const { render, ...fields } = spec;
        const event: Fields = { ...fields, source };
        this.deferred.set(event, async () => {
          if (this.closed || !isActive()) return;
          let timer: NodeJS.Timeout | undefined;
          try {
            const result = await Promise.race([
              Promise.resolve().then(() => render()),
              new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), 2000);
              }),
            ]);
            if (result != null && isActive() && !this.closed)
              return recordEvent(
                { ...event, ...(typeof result === 'string' ? { text: result } : result) },
                true,
              );
          } catch (e) {
            this.publish({ type: 'debug', level: 'warn', where: source, text: String(e) });
          } finally {
            clearTimeout(timer);
          }
        });
        this.pending.push(event);
        this.wake(opts?.trigger || (event.origin === 'internal' ? 'flush' : 'debounce'));
      },
      drainPendingEvents: async (test: (e: Fields) => boolean) =>
        this.take((e) => e.source === source && e.origin === 'external' && !this.deferred.has(e) && test(e)),
      store: {
        latestCursor: latest,
        latest,
        count: () => this.ledger.length,
        get: (c: number) => this.ledger.find((e) => e.cursor === c),
        range,
        around,
        since: (cursor = 0, limit = 200) => range({ fromCursor: cursor + 1 }).slice(0, limit),
        grep: (q: Fields) =>
          range({ ...q, limit: undefined })
            .filter((e) => String(e.text).toLowerCase().includes(String(q.keyword).toLowerCase()))
            .slice(0, q.limit ?? Infinity)
            .map((e) => ({ hitCursor: e.cursor, events: around(e.cursor, q.context || 0, q.context || 0) })),
      },
      modelFacts: {
        model: () => modelCapabilities().chatModel,
        accepts: (mime: string) =>
          /^image\/(png|jpeg|webp|gif)$/.test(mime) && modelCapabilities().acceptsImages,
        contextWindow: () => undefined,
      },
      blob: (h: string) => this.blob(h),
      isPaused: () => this.closed,
      reportUsage: (usage: Fields, opts: Fields = {}) =>
        appendJson(join(botDir(this.bot), 'world_usage.jsonl'), {
          source,
          ...opts,
          ...usage,
          ts: new Date().toISOString(),
        }),
      log,
    };
  }
  saveBlobs(inputs: Fields[]) {
    return inputs.flatMap((input) => {
      if (input.handle) return [input];
      if (!(input.bytes instanceof Uint8Array)) return [];
      const uuid = randomUUID(),
        dir = join(botDir(this.bot), 'world_blobs');
      writeAtomic(join(dir, uuid), Buffer.from(input.bytes));
      writeJson(join(dir, uuid + '.json'), { mime: input.mime });
      return [
        { handle: 'log:' + uuid, mime: input.mime, name: input.name, fallbackText: input.fallbackText || '' },
      ];
    });
  }
  blob(handle: string) {
    const uuid = /^log:([a-f0-9-]{36})$/.exec(handle)?.[1];
    if (!uuid) return null;
    const path = join(botDir(this.bot), 'world_blobs', uuid);
    return existsSync(path)
      ? {
          bytes: readFileSync(path),
          mime: readJson(path + '.json', { mime: 'application/octet-stream' }).mime,
        }
      : null;
  }
  take(filter: (e: Fields) => boolean = () => true) {
    const taken: Fields[] = [];
    this.pending = this.pending.filter((e) => {
      if (!filter(e)) return true;
      taken.push(e);
      return false;
    });
    return taken;
  }
  async nextBatch(max: number) {
    const items = this.pending.splice(0, max),
      batch: Fields[] = [];
    for (const item of items) {
      const render = this.deferred.get(item);
      const event = render ? await render() : item;
      if (event) batch.push(event);
    }
    return batch;
  }
  queueExternalEvents(events: Fields[]) {
    if (this.closed || !events.length) return;
    this.pending.unshift(...events);
    this.wake('flush');
  }
  queued() {
    return this.pending.length;
  }
  recent(n: number) {
    return this.ledger.slice(-n);
  }
  tools() {
    return [...this.slots.values()].flatMap((s) => s.world?.tools() || []);
  }
  status() {
    return {
      slots: [...this.slots.values()].map((s) => ({
        id: s.def.id,
        label: s.def.label || s.def.id,
        mounted: !!s.world,
        enabled: s.cfg.enabled,
        reason: s.reason,
        tools: s.world?.tools().map((t) => t.name) || [],
      })),
      missing: this.missing,
    };
  }
  async prompt(only?: string) {
    const out: string[] = [];
    for (const { world, directory } of this.slots.values()) {
      if (!world || (only && only !== world.id)) continue;
      const vars = await world.envPromptVars?.();
      if (!vars) continue;
      for (const doc of (world.webUi?.('zh') || world.console?.('zh'))?.promptDocs || []) {
        const path = resolve(directory, doc.path || '');
        if (doc.role === 'envPrompt' && doc.path && existsSync(path))
          out.push(
            readFileSync(path, 'utf8').replace(/\{\{\s*([\w.-]+)\s*(?:\|\s*([^{}]*?))?\s*\}\}/g, (_, k, d) =>
              String(vars[k] || d || ''),
            ),
          );
      }
    }
    return out.join('\n\n');
  }
  async close() {
    this.closed = true;
    await this.operations;
    try {
      await Promise.all(
        [...this.slots.values()].map(async (slot) => {
          if (slot.world) await slot.world.stop();
          slot.world = undefined;
        }),
      );
    } finally {
      this.sdk?.deregister();
      this.pending = [];
    }
  }
}
