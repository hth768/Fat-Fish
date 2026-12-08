import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { completeVision, preloadVision } from './vision.ts';
import { complete } from './providers.ts';
import { appendHistory, memoryPrompt, recentTurns } from './memory.ts';
import { configDefaults } from './config.ts';
import { ChatQueue } from './chat-queue.ts';
import { resolveChatIntent } from './chat-intent.ts';
import { command, startReminders } from './commands.ts';
import { Plugins } from './plugins.ts';
import { Builder } from './builder.ts';
import { WorldBrain } from './brain.ts';
import { prepareChatContext, learnFromTurn, identityMemoryId } from './chat-context.ts';
import { chatMedia } from './media.ts';
import {
  settings,
  readJson,
  writeJson,
  safeId,
  engineDir,
  type ApiRequest,
  type Fields,
  type Publish,
} from './storage.ts';

const registry = join(engineDir, 'data', 'bots.json');
interface Bot {
  id: string;
  name: string;
  persona?: string | null;
  model?: string | null;
  autostart: boolean;
  enabled: boolean;
  plugins?: string[] | null;
}
function bots(): Bot[] {
  const all = readJson<Bot[]>(registry, []);
  if (!all.some((b) => b.id === 'feiyu'))
    all.unshift({ id: 'feiyu', name: '肥鱼娘', autostart: true, enabled: true });
  return all;
}
export class Runtime {
  readonly builder: Builder;
  private readonly brains = new Map<string, WorldBrain>();
  private readonly managers = new Map<string, Plugins>();
  private readonly chats = new ChatQueue();
  private readonly reminders = new Map<string, () => void>();
  private transitions: Promise<unknown> = Promise.resolve();
  starting = false;
  private readonly learning = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private learn(bot: string, uid: string, user: string, reply: string) {
    const key = bot + '\0' + uid;
    const previous = this.learning.get(key);
    const controller = previous?.controller || new AbortController();
    const done = (previous?.done || Promise.resolve())
      .then(() => learnFromTurn(bot, uid, user, reply, controller.signal))
      .catch((e) => {
        if (!controller.signal.aborted)
          this.publish({ type: 'debug', level: 'warn', where: 'memory', text: String(e) });
      })
      .finally(() => {
        if (this.learning.get(key)?.done === done) this.learning.delete(key);
      });
    this.learning.set(key, { controller, done });
  }
  constructor(private publish: Publish) {
    this.builder = new Builder(publish, async (name) => {
      const result = (await this.plugins().route({
        method: 'POST',
        path: '/api/plugins/toggle',
        query: new URLSearchParams(),
        body: { name, on: true },
        bot: 'feiyu',
      })) as Fields;
      if (!result?.ok) throw new Error(result?.error || '装载失败');
    });
  }
  plugins(bot = 'feiyu') {
    if (!this.managers.has(bot)) {
      const manager = new Plugins(
        this.publish,
        (text, uid) => this.chat(bot, uid, { text }, false),
        () => this.brains.get(bot)?.worlds,
        bots().find((s) => s.id === bot)?.plugins ?? (bot === 'feiyu' ? null : []),
      );
      this.managers.set(bot, manager);
    }
    return this.managers.get(bot)!;
  }
  list() {
    return bots().map((s) => ({ ...s, running: this.brains.has(s.id) }));
  }
  running() {
    return this.brains.has('feiyu');
  }
  private serial<T>(fn: () => Promise<T>) {
    const p = this.transitions.then(fn);
    this.transitions = p.catch(() => {});
    return p;
  }
  private async startBot(bot: string) {
    if (this.brains.has(bot)) return;
    const spec = bots().find((b) => b.id === bot);
    if (!spec?.enabled) throw new Error('Bot 不存在或已禁用');
    const brain = new WorldBrain(bot, this.publish);
    this.brains.set(bot, brain);
    try {
      await brain.worlds.load();
      await this.plugins(bot).start();
      brain.start();
      this.reminders.set(bot, startReminders(bot, this.publish));
      void preloadVision().catch((e) =>
        this.publish({ type: 'debug', level: 'warn', text: String(e), where: 'vision' }),
      );
    } catch (e) {
      await this.stopBot(bot);
      throw e;
    }
  }
  private async stopBot(bot: string) {
    const brain = this.brains.get(bot);
    if (!brain) return;
    this.brains.delete(bot);
    this.reminders.get(bot)?.();
    this.reminders.delete(bot);
    await Promise.all([brain.quiesce(), this.chats.stop(bot + '\0')]);
    const pending: Promise<void>[] = [];
    for (const [key, task] of this.learning)
      if (key.startsWith(bot + '\0')) {
        task.controller.abort();
        pending.push(task.done);
      }
    await Promise.allSettled(pending);
    try {
      await this.managers.get(bot)?.stop();
    } finally {
      await brain.close();
      this.managers.delete(bot);
    }
  }
  async core(action: string) {
    return this.serial(async () => {
      this.starting = true;
      try {
        if (action === 'stop' || action === 'restart')
          for (const bot of [...this.brains.keys()]) await this.stopBot(bot);
        if (action === 'start' || action === 'restart')
          for (const s of bots().filter((s) => s.enabled && (s.autostart || s.id === 'feiyu')))
            await this.startBot(s.id);
        return { ok: true, state: this.running() ? 'running' : 'stopped' };
      } finally {
        this.starting = false;
      }
    });
  }
  async chat(bot: string, uid: string, b: Fields, incoming: boolean): Promise<string> {
    const brain = this.brains.get(bot),
      spec = bots().find((s) => s.id === bot);
    if (!brain || !spec) throw new Error('核心未运行，请先启动 Bot');
    if (!uid || uid.length > 256) throw new Error('用户标识无效');
    const key = [bot, uid, incoming ? b.session || 'web' : 'platform'].join('\0'),
      cfg = settings();
    if (incoming && (await this.plugins(bot).handleUrgent(String(b.text || ''), uid, bot, b.session)))
      return '';
    const barge = cfg.BARGE_IN_ENABLED !== false && (!!b.barge_in || /^\/(插嘴|打断)/.test(b.text || ''));
    const normalized = {
      ...b,
      text: String(b.text || '')
        .replace(barge ? /^\/(插嘴|打断)\s*/ : /$^/, '')
        .trim(),
      barge_in: barge,
    };
    return this.chats.submit(
      key,
      normalized,
      async (b, signal) => {
        signal.throwIfAborted();
        const text = String(b.text || '');
        if (!text && !b.images?.length && !b.video && !b.audio) {
          if (barge) return '';
          throw new Error('消息为空');
        }
        if (incoming && uid === 'app_owner' && /^\/qq(?:\s|$)/i.test(text)) {
          const request = text.replace(/^\/qq\s*/i, '').trim();
          return request ? brain.ownerQQ(request, signal) : '用法：/qq 查看未读消息';
        }
        if (incoming) {
          const reply = await command(text, uid, bot, {
            builder: this.builder,
            plugins: this.plugins(bot),
            worlds: brain.worlds,
            session: b.session,
            voiceRoom: (action) => {
              if (uid !== 'app_owner' || !b.session) return '请从本机桌面会话控制语音对讲。';
              this.publish({ type: 'voice_room', action, bot_id: bot }, b.session);
              return '';
            },
          });
          if (reply !== undefined) return reply;
          if (await this.plugins(bot).onMessage(text, uid, bot, b.session)) return '';
        }
        const media = await chatMedia(b);
        signal.throwIfAborted();
        const user = [text, media.text].filter(Boolean).join('\n');
        if (!user && !media.parts.length) throw new Error('消息为空');
        const memoryId = identityMemoryId(uid);
        const intent = await resolveChatIntent({
          bot,
          uid,
          text: user,
          localOwner: incoming && uid === 'app_owner',
          capabilities: [
            ...this.plugins(bot).activeNames(),
            ...brain.worlds
              .status()
              .slots.filter((s) => s.mounted)
              .map((s) => s.id),
          ],
          fileIssue: (title, body, kind) => this.builder.fileIssue(title, body, kind),
          signal,
        });
        if (intent.reply && !media.parts.length) {
          appendHistory(bot, memoryId, 'user', user);
          appendHistory(bot, memoryId, 'assistant', intent.reply);
          return intent.reply;
        }
        const recalled = await prepareChatContext(bot, memoryId, user, signal);
        const prompt = [
          spec.persona || settings().SYSTEM_PROMPT || configDefaults.SYSTEM_PROMPT,
          memoryPrompt(bot, memoryId),
          intent.prompt,
          recalled,
          settings().CORTICO_INJECT_ENV_PROMPT !== false ? await brain.worlds.prompt() : '',
        ]
          .filter(Boolean)
          .join('\n\n');
        const input = media.parts.length
          ? [...(user ? [{ type: 'text', text: user }] : []), ...media.parts]
          : user;
        const context = recentTurns(bot, memoryId, Number(settings().MAX_HISTORY || 30)).filter((m) =>
          ['user', 'assistant'].includes(m.role),
        );
        const answer = await (media.parts.length ? completeVision : complete)(
          [{ role: 'system', content: prompt }, ...context, { role: 'user', content: input }],
          {
            model: spec.model || undefined,
            signal,
            capability: media.parts.length ? 'vision' : intent.reasoning ? 'reasoning' : 'chat',
          },
        );
        signal.throwIfAborted();
        const result = String(answer.content || '');
        appendHistory(bot, memoryId, 'user', user || '【图片】');
        appendHistory(bot, memoryId, 'assistant', result);
        this.learn(bot, memoryId, user, result);
        return result;
      },
      {
        windowMs: Math.max(0, Math.min(30_000, Number(cfg.BACKLOG_COALESCE_MS ?? 700))),
        merge: incoming && cfg.BACKLOG_MERGE !== false,
      },
    );
  }
  async route(req: ApiRequest) {
    const { method, path, bot, body } = req;
    if (method === 'GET' && path === '/api/bots') return { bots: this.list(), default: 'feiyu' };
    if (method === 'GET' && path === '/api/worlds')
      return this.brains.get(bot)?.worlds.status() || { slots: [], missing: [] };
    if (method === 'POST' && path === '/api/worlds/toggle') {
      const world = this.brains.get(bot)?.worlds;
      if (!world) throw new Error('核心未运行');
      await world.change(String(body.id), body.on ? 'on' : 'off');
      return { ok: true };
    }
    if (method === 'POST' && path === '/api/chat') {
      if (!this.brains.has(bot)) throw new Error('核心未运行，请先启动 Bot');
      if (
        !body.barge_in &&
        !String(body.text || '').trim() &&
        !body.audio &&
        !body.video &&
        !body.images?.length
      )
        throw new Error('消息为空');
      const session = body.session || 'web',
        uid = String(body.user_id || 'app_owner');
      const send = (ev: Fields) => this.publish({ ...ev, bot_id: bot }, session);
      send({ type: 'status', state: 'thinking' });
      void this.chat(bot, uid, body, true)
        .then((text) => {
          if (text) send({ type: 'message', role: 'assistant', text });
        })
        .catch((e) => {
          if (e?.name !== 'AbortError') send({ type: 'error', text: String(e) });
        })
        .finally(() => {
          if (!this.chats.busy([bot, uid, session].join('\0'))) send({ type: 'status', state: 'idle' });
        });
      return { ok: true };
    }
    if (method === 'POST' && /^\/api\/core\/(start|stop|restart)$/.test(path))
      return this.core(path.split('/').at(-1)!);
    if (method !== 'POST' || !path.startsWith('/api/bots/')) return;
    return this.serial(async () => {
      const rows = bots(),
        act = path.slice('/api/bots/'.length);
      if (act === 'create') {
        const base = safeId(
          String(body.name || '新 Bot')
            .trim()
            .replace(/[^\p{L}\p{N}_-]/gu, '_'),
        );
        let id = base,
          n = 1;
        while (rows.some((b) => b.id === id)) id = base + '_' + n++;
        const spec: Bot = {
          id,
          name: body.name || base,
          persona: body.persona,
          model: body.model,
          plugins: body.plugins,
          autostart: !!body.autostart,
          enabled: true,
        };
        writeJson(registry, [...rows, spec]);
        return spec;
      }
      const id = safeId(String(body.id || '')),
        index = rows.findIndex((s) => s.id === id);
      if (index < 0) throw new Error('Bot 不存在');
      if (act === 'start') await this.startBot(id);
      else if (act === 'stop') await this.stopBot(id);
      else if (act === 'delete') {
        if (id === 'feiyu') throw new Error('无法删除主 Bot');
        await this.stopBot(id);
        rows.splice(index, 1);
        writeJson(registry, rows);
        rmSync(join(engineDir, 'agents', id), { recursive: true, force: true });
      } else if (act === 'update') {
        const restart = this.brains.has(id);
        for (const k of ['name', 'persona', 'model', 'plugins', 'autostart', 'enabled'])
          if (Object.hasOwn(body, k)) Object.assign(rows[index], { [k]: body[k] });
        writeJson(registry, rows);
        if (restart) {
          await this.stopBot(id);
          if (rows[index].enabled) await this.startBot(id);
        }
      } else return;
      return { ok: true };
    });
  }
}
