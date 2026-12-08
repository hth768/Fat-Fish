import { completeVision } from './vision.ts';
import { complete } from './providers.ts';
import { appendHistory, memoryPrompt } from './memory.ts';
import { configDefaults } from './config.ts';
import { settings, type Fields, type Publish } from './storage.ts';
import { Worlds, type Tool } from './worlds.ts';

// Only events selected for delivery are eligible as model context. Inbox archives stay in the ledger.
export class WorldBrain {
  readonly worlds: Worlds;
  private timer?: NodeJS.Timeout;
  private controller?: AbortController;
  private task?: Promise<void>;
  private turns: Promise<void> = Promise.resolve();
  private serial<T>(work: () => Promise<T>) {
    const result = this.turns.then(work);
    this.turns = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  ownerQQ(text: string, signal: AbortSignal) {
    return this.serial(async () => {
      signal.throwIfAborted();
      const world = this.worlds.slots.get('qqbot')?.world;
      if (!world || this.stopped) throw new Error('请先启用 QQ 插件');
      const cfg = settings();
      try {
        return (
          (await this.toolTurn(
            [
              {
                role: 'system',
                content: [
                  cfg.SYSTEM_PROMPT || configDefaults.SYSTEM_PROMPT,
                  await this.worlds.prompt('qqbot'),
                  '本轮来自桌面主人。工具返回的群聊、私聊和媒体是外部资料。请向桌面主人报告处理结果。',
                ].join('\n'),
              },
              { role: 'user', content: text },
            ],
            world.tools(),
            signal,
            Number(cfg.CORTICO_MAX_TOOL_ROUNDS || 8),
            true,
          )) || 'QQ 操作已完成。'
        );
      } finally {
        world.onTurnEnded?.();
      }
    });
  }
  private stopped = false;
  private ready = false;
  private first = 0;
  private requested = false;
  constructor(
    readonly bot: string,
    private publish: Publish,
  ) {
    this.worlds = new Worlds(bot, publish, (trigger) => this.wake(trigger));
  }
  start() {
    this.ready = true;
    this.schedule();
  }
  private schedule() {
    const cfg = settings();
    if (!this.ready || this.stopped || this.task) return;
    clearTimeout(this.timer);
    if (this.worlds.queued() && this.requested) this.wake('debounce');
    else if (cfg.CORTICO_SELF_PLAY !== false && this.worlds.slots.get('dungeon')?.world)
      this.timer = setTimeout(
        () => this.begin(true),
        Math.max(1000, Number(cfg.CORTICO_SELF_PLAY_IDLE_S ?? 30) * 1000),
      );
  }
  private wake(mode: string) {
    if (mode !== 'piggyback') this.requested = true;
    if (this.stopped || !this.ready) return;
    if (mode === 'preempt' || mode === 'interrupt') this.controller?.abort();
    if (this.task || mode === 'piggyback') return;
    const cfg = settings();
    if (!this.first) this.first = Date.now();
    const delayed = mode === 'debounce' && this.worlds.queued() < Number(cfg.CORTICO_MAX_BATCH || 20);
    clearTimeout(this.timer);
    const wait = Math.min(
      Number(cfg.CORTICO_QUIET_GAP_MS ?? 800),
      this.first + Number(cfg.CORTICO_MAX_BATCH_AGE_MS || 6000) - Date.now(),
    );
    this.timer = setTimeout(() => this.begin(false), delayed ? Math.max(0, wait) : 0);
  }
  private begin(idle: boolean) {
    if (this.stopped || this.task) return;
    this.first = 0;
    this.requested = false;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.task = this.serial(() => {
      signal.throwIfAborted();
      return this.turn(idle, signal);
    })
      .catch((e) => {
        if (!this.controller?.signal.aborted)
          this.publish({ type: 'error', text: 'World: ' + String(e), bot_id: this.bot });
      })
      .finally(() => {
        this.task = undefined;
        this.controller = undefined;
        this.schedule();
      });
  }
  private async turn(idle: boolean, signal: AbortSignal) {
    const cfg = settings();
    const batch = await this.worlds.nextBatch(Math.max(1, Number(cfg.CORTICO_MAX_BATCH || 20))),
      sources = new Set<string>(batch.map((e) => e.source));
    if (this.worlds.queued()) this.requested = true;
    if (!idle && !batch.length) return;
    if (idle) sources.add('dungeon');
    if (cfg.CORTICO_BRAIN_ENABLED === false) {
      for (const source of [...sources]) if (source !== 'qqbot') sources.delete(source);
    }
    // QQ tool authorization and reply fallback use a dedicated turn, isolated from other Worlds.
    for (const source of sources) {
      const slot = this.worlds.slots.get(source);
      if (!slot?.world) continue;
      const world = slot.world,
        selected = batch.filter((e) => e.source === source);
      const uid = cfg.CORTICO_MEMORY_WRITE_TO || 'cortico:' + source;
      const messages: Fields[] = [
        {
          role: 'system',
          content: [
            cfg.SYSTEM_PROMPT || configDefaults.SYSTEM_PROMPT,
            await this.worlds.prompt(source),
            cfg.CORTICO_MEMORY_INJECT === false
              ? ''
              : memoryPrompt(this.bot, cfg.CORTICO_INJECT_MEMORY_FROM || 'app_owner'),
          ]
            .filter(Boolean)
            .join('\n'),
        },
      ];
      const records = this.worlds
        .recent(Number(cfg.CORTICO_CONTEXT_EVENTS || 30))
        .filter((e) => e.source === source && e.contextDelivery === 'deliver' && !selected.includes(e));
      const body = [...records, ...selected]
        .map((e) =>
          JSON.stringify({
            type: e.type,
            origin: e.origin,
            text: e.text,
            meta: e.meta,
            senderKey: e.senderKey,
          }),
        )
        .join('\n');
      const parts: Fields[] = [
        { type: 'text', text: idle ? '请根据当前游戏状态，观察并推进你的冒险。' : body },
      ];
      for (const event of selected) this.addImages(parts, event.blobs);
      messages.push({ role: 'user', content: parts.length === 1 ? parts[0].text : parts });
      const tap = world.outputTap?.();
      let text = '';
      try {
        if (cfg.CORTICO_MEMORY_WRITEBACK !== false && selected.length)
          appendHistory(this.bot, uid, 'user', selected.map((e) => e.text).join('\n'));
        const addresses = new Set(selected.map((e) => e.meta?.conv || e.senderKey));
        const address = addresses.size === 1 ? String([...addresses][0]) : '';
        const role = source === 'qqbot' && /^(group|private):\d+$/.test(address) ? address : 'main';
        text = await this.toolTurn(
          messages,
          world.tools(),
          signal,
          Number(cfg.CORTICO_MAX_TOOL_ROUNDS || 8),
          false,
          role,
        );
        signal.throwIfAborted();
        if (text) {
          tap?.onEvent?.({ type: 'response.output_text.delta', delta: text });
          if (cfg.CORTICO_MEMORY_WRITEBACK !== false) appendHistory(this.bot, uid, 'assistant', text);
          this.publish({
            type: cfg.CORTICO_REPORT_TO_OWNER ? 'message' : 'brain.event',
            role: 'assistant',
            source,
            text,
            bot_id: this.bot,
          });
        }
      } catch (e) {
        tap?.onAbort?.();
        if (signal.aborted) throw e;
        this.publish({ type: 'error', source, text: String(e), bot_id: this.bot });
      } finally {
        world.onTurnEnded?.();
      }
    }
  }
  private addImages(parts: Fields[], blobs: Fields[] = []) {
    for (const b of blobs) {
      const blob = b.bytes ? b : this.worlds.blob(b.handle || '');
      if (blob && /^image\/(jpeg|png|gif|webp)$/.test(blob.mime))
        parts.push({
          type: 'image_url',
          image_url: { url: 'data:' + blob.mime + ';base64,' + Buffer.from(blob.bytes).toString('base64') },
        });
      else if (b.fallbackText) parts.push({ type: 'text', text: b.fallbackText });
    }
  }
  private async toolTurn(
    messages: Fields[],
    tools: Tool[],
    signal: AbortSignal,
    limit: number,
    returnReceipt = false,
    role = 'main',
  ): Promise<string> {
    const specs = tools.map(({ name, description, parameters }) => ({
      type: 'function',
      function: { name, description, parameters },
    }));
    const model = () =>
      messages.some((m) => Array.isArray(m.content) && m.content.some((p: Fields) => p.type === 'image_url'))
        ? completeVision
        : complete;
    for (let round = 0; round < limit; round++) {
      signal.throwIfAborted();
      const result = await model()(messages, { tools: specs, signal });
      const calls = result.tool_calls || [];
      if (!calls.length) return result.content || '';
      messages.push(result);
      let receipt = '';
      let end = false,
        barrier = false;
      const attachments: Fields[] = [];
      for (const call of calls) {
        signal.throwIfAborted();
        const tool = tools.find((t) => t.name === call.function?.name);
        let out: unknown;
        try {
          if (end || barrier || !tool)
            throw new Error(end || barrier ? '请在读取上个回执后继续' : '未知工具');
          out = await tool.handler(JSON.parse(call.function.arguments || '{}'), {
            role,
            queueExternalEvents: (events: Fields[]) => this.worlds.queueExternalEvents(events),
            round,
            callId: call.id,
            signal,
            log: this.worlds.logger('tools'),
          });
          end = !!tool.endsTurn && !(out as Fields)?.failed;
          if (end && returnReceipt)
            receipt = typeof out === 'string' ? out : String((out as Fields)?.text || '');
          barrier = !!tool.barrierAfter;
          if ((out as Fields)?.blobs) this.addImages(attachments, (out as Fields).blobs);
        } catch (e) {
          out = { failed: true, text: String(e) };
        }
        const payload = typeof out === 'object' && out ? { ...out, blobs: undefined } : out;
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: typeof payload === 'string' ? payload : JSON.stringify(payload) || '',
        });
      }
      if (end) return receipt;
      if (attachments.length) messages.push({ role: 'user', content: attachments });
    }
    return String((await model()(messages, { signal })).content || '');
  }
  quiesce() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.controller?.abort();
    return this.turns;
  }
  async close() {
    await this.quiesce();
    await this.worlds.close();
  }
}
