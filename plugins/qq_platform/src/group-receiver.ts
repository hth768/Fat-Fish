import type { QQWorldConfig } from './config.ts';
import { QQInbox, type InboxItem } from './inbox.ts';
import type { OneBotMessage } from './types.ts';

export type GroupDeliveryKind = 'batch' | 'wake' | 'idle' | 'follow';
export type GroupInboxItem = Extract<InboxItem, { kind: 'message' | 'notice' }> & { delivery: GroupDeliveryKind };

interface ReceiverHooks {
    config: () => QQWorldConfig;
    allowed: (address: string, selfId: number) => boolean;
    paused: () => boolean;
    enqueue: (run: () => Promise<void>) => void;
    deliver: (items: InboxItem[], kind: GroupDeliveryKind, valid: () => boolean, info?: { dropped: number }) => Promise<void>;
    log: (kind: string, address: string, count: number) => void;
    now?: () => number;
}
/** 队列以未读箱为唯一数据源；仅计时器、会话接管窗口保存在内存。 */
export class GroupReceiver {
  private timer?: ReturnType<typeof setTimeout>;
  private takeovers = new Map<string, number>();
  private lastAt = new Map<string, number>();
  private retryAt = new Map<string, number>();
  private lastDelivery = new Map<string, number>();
  private batchDropped = new Map<string, number>();
  private closed = false;
  private inbox: QQInbox;
  private hooks: ReceiverHooks;
  constructor(inbox: QQInbox, hooks: ReceiverHooks) { this.inbox = inbox; this.hooks = hooks; }
  private now() { return this.hooks.now?.() ?? Date.now(); }
  private enabled() { return ['batch', 'hybrid'].includes(this.hooks.config().receiveMode); }
  private items(address: string): GroupInboxItem[] {
    return this.inbox.all(address).filter((i): i is GroupInboxItem =>
      ((i.kind === 'message' && !!i.delivery) || (i.kind === 'notice' && i.delivery === 'wake')) &&
      this.hooks.allowed(i.address, i.selfId));
  }
  async accept(event: OneBotMessage, address: string, wake: boolean): Promise<boolean> {
    const c = this.hooks.config();
    if (!this.enabled() || this.closed) return false;
    const now = this.now();
    this.lastAt.set(address, now);
    const following = c.followWindowMinutes > 0 && (this.takeovers.get(address) ?? 0) > now;
    if (!following) this.takeovers.delete(address);
    if (c.receiveMode !== 'batch' && !following && c.followWindowMinutes === 0 && c.wakeDebounceSeconds === 0) return false;
    // 唤醒消息单独成组：即使同一发送者还有待投递的 follow，也不能把新的 @/关键词吞成 follow。
    const held = wake ? undefined : this.items(address).find(i => i.delivery !== 'batch' && i.event.user_id === event.user_id);
    const kind: GroupDeliveryKind | undefined = wake ? 'wake' : held?.delivery ?? (following ? 'follow' : c.receiveMode === 'batch' ? 'batch' : undefined);
    let batchFullSince: number | undefined;
    if (kind === 'batch') {
      const batch = this.items(address).filter(i => i.delivery === 'batch');
      const cap = c.batchMaxMessages;
      // 溢出会移除最旧消息，把首次攒满的时间随最新条目保存，重启后仍按原定时间推送。
      if (batch.length >= cap) batchFullSince = batch.at(-1)!.batchFullSince ?? batch[cap - 1].receivedAt;
      else if (batch.length + 1 === cap) batchFullSince = now;
    }
    this.inbox.add(address, { kind: 'message', event }, Number(event.self_id) || 0, kind, batchFullSince);
    this.enforceBatchCap(address);
    if (kind) await this.flushReady(address);
    this.schedule();
    return true;
  }
  /** 群聊戳 bot：把 poke notice 作为 wake 项入箱，完全复用 @ 的分组/防抖/清 batch/接管逻辑。 */
  async wakeNotice(address: string, event: OneBotMessage): Promise<boolean> {
    const c = this.hooks.config();
    if (!this.enabled() || this.closed) return false;
    if (c.receiveMode !== 'batch' && c.followWindowMinutes === 0 && c.wakeDebounceSeconds === 0) return false;
    this.inbox.add(address, { kind: 'notice', event }, Number(event.self_id) || 0, 'wake');
    await this.flushReady(address);
    this.schedule();
    return true;
  }
  resume() { this.closed = false; this.schedule(); }
  stop() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.takeovers.clear(); this.lastAt.clear(); this.retryAt.clear(); this.lastDelivery.clear();
    this.batchDropped.clear();
    this.inbox.flush();
  }
  /** batch 的 20 条上限只约束 delivery=batch 的普通消息；notice 仍走未读箱自己的 200 条上限。 */
  private enforceBatchCap(address: string): void {
    const c = this.hooks.config();
    if (c.receiveMode !== 'batch') return;
    const cap = Math.max(1, c.batchMaxMessages);
    const batch = this.items(address).filter(i => i.delivery === 'batch');
    const excess = batch.length - cap;
    if (excess > 0) {
      for (const item of batch.slice(0, excess)) this.inbox.acknowledge(item.id);
      this.batchDropped.set(address, (this.batchDropped.get(address) ?? 0) + excess);
    }
  }
  private pendingWake(address: string): boolean {
    return this.items(address).some(i => i.delivery === 'wake');
  }
  private due(items: GroupInboxItem[], kind: GroupDeliveryKind): number {
    const c = this.hooks.config();
    let due: number;
    if (kind === 'batch') {
      // 唤醒优先：有 wake 待投递时，batch 的后台推送先让路，避免先推 backlog 再推 wake。
      if (this.pendingWake(items[0].address)) return Infinity;
      const full = items.length >= c.batchMaxMessages
        ? items.at(-1)!.batchFullSince ?? items[c.batchMaxMessages - 1].receivedAt : undefined;
      due = full !== undefined
        ? full + c.batchFullDelayMinutes * 60000
        : (this.lastAt.get(items[0].address) ?? items.at(-1)!.receivedAt) + c.batchSilenceMinutes * 60000;
    } else {
      due = items.length >= c.wakeDebounceMaxMessages ? 0 : items.at(-1)!.receivedAt + c.wakeDebounceSeconds * 1000;
    }
    const last = this.lastDelivery.get(items[0].address);
    return Math.max(due, last === undefined ? 0 : last + c.inputMinIntervalSec * 1000);
  }
  private groups(address: string): GroupInboxItem[][] {
    const c = this.hooks.config(), groups = new Map<string, GroupInboxItem[]>();
    for (const item of this.items(address)) {
      if (item.delivery === 'batch' && c.receiveMode !== 'batch') continue;
      // hybrid 下同一个人的 wake 与 follow 必须分开计时；否则新 @ 会落进旧的 follow 批次，
      // 既不能重新开始接管窗口，也会被 follow 的到期时间拖住。
      const key = item.delivery === 'batch' ? 'batch' : `${item.event.user_id}|${item.delivery}`;
      const list = groups.get(key) ?? []; list.push(item); groups.set(key, list);
    }
    // 唤醒优先附带未读前情，避免阈值正好到期时分成两次唤醒。
    return [...groups.values()].sort((a,b) => Number(a[0].delivery === 'batch') - Number(b[0].delivery === 'batch'));
  }
  async flushReady(onlyAddress?: string): Promise<void> {
    if (this.closed || !this.enabled() || this.hooks.paused()) { this.schedule(); return; }
    this.inbox.prune(this.hooks.allowed);
    const addresses = onlyAddress ? [onlyAddress] : this.inbox.summary().conversations.map(x => x.conversation);
    for (const address of addresses) {
      if ((this.retryAt.get(address) ?? 0) > this.now()) continue;
      this.enforceBatchCap(address);
      for (const list of this.groups(address)) {
        const c = this.hooks.config(), kind = list[0].delivery;
        if (this.due(list, kind) > this.now()) continue;
        if (kind === 'batch' && this.pendingWake(address)) continue;
        const limit = c.inputMinIntervalSec > 0 ? c.inputMaxMessagesPerWindow : 200;
        const page = list.slice(0, Math.min(limit, kind === 'batch' ? c.batchMaxMessages : c.wakeDebounceMaxMessages));
        let selected: InboxItem[];
        if (kind === 'wake' && c.receiveMode === 'batch') {
          // batch 唤醒：一次推完当前未读箱的全部消息，含 notice，按时间顺序。
          selected = this.inbox.all(address).filter(i =>
            (i.kind === 'message' && !!i.delivery) || i.kind === 'notice')
            .filter(i => this.hooks.allowed(i.address, i.selfId) && this.inbox.has(i.id));
        } else if (kind === 'wake' || kind === 'idle') {
          if (c.wakeContextMessages > 0) {
            const count = Math.min(c.wakeContextMessages, limit - page.length);
            if (count > 0) {
              const preamble = this.items(address).filter(i => i.delivery === 'batch' && i.id < page[0].id).slice(-count);
              page.unshift(...preamble);
            }
          }
          selected = page.filter(i => this.inbox.has(i.id));
        } else if (kind === 'batch') {
          // batch 定时推送也带上当前积压的 notice；notice 不占 20 条 batch 上限。
          const notices = this.inbox.all(address).filter(i => i.kind === 'notice' &&
            this.hooks.allowed(i.address, i.selfId) && this.inbox.has(i.id));
          selected = [...notices, ...page].sort((a, b) => a.id - b.id).filter(i => this.inbox.has(i.id));
        } else {
          selected = page.filter(i => this.inbox.has(i.id));
        }
        if (!selected.length) continue;
        const mode = c.receiveMode;
        const valid = () => !this.closed && !this.hooks.paused() && this.hooks.config().receiveMode === mode &&
          selected.every(i => this.inbox.has(i.id) && this.hooks.allowed(i.address, i.selfId));
        if (!valid()) continue;
        try {
          await this.hooks.deliver(selected, kind, valid, { dropped: this.batchDropped.get(address) ?? 0 });
          // deliver 在最后一次鉴权之后调用宿主；成功才确认消费，失败保持整批完整。
          for (const item of selected) this.inbox.acknowledge(item.id);
          this.inbox.flush();
          if (kind === 'batch' || kind === 'wake') {
            this.batchDropped.delete(address);
          }
          // 只有真正的唤醒（@ / 唤醒关键词）才开启固定窗口；follow、idle、batch 都不续期。
          if (kind === 'wake' && c.followWindowMinutes > 0) this.takeovers.set(address, this.now() + c.followWindowMinutes * 60000);
          this.retryAt.delete(address);
          this.lastDelivery.set(address, this.now());
          this.hooks.log(kind, address, selected.length);
        } catch {
          this.retryAt.set(address, this.now() + 5000);
          this.hooks.log('retry', address, selected.length);
          break;
        }
      }
    }
    this.schedule();
  }
  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.closed) return;
    let next = Infinity;
    const addresses = new Set(this.inbox.summary().conversations.map(x => x.conversation));
    for (const map of [this.lastAt, this.takeovers, this.retryAt, this.lastDelivery, this.batchDropped]) {
      for (const address of map.keys()) if (!this.hooks.allowed(address, 0)) map.delete(address);
    }
    for (const address of addresses) for (const items of this.groups(address)) {
      next = Math.min(next, Math.max(this.due(items, items[0].delivery), this.retryAt.get(address) ?? 0));
    }
    if (!Number.isFinite(next)) return;
    const delay = !this.enabled() || this.hooks.paused() ? 5000 : Math.max(25, Math.min(30000, next - this.now()));
    this.timer = setTimeout(() => { this.timer = undefined; this.hooks.enqueue(() => this.flushReady()); }, delay);
    this.timer.unref?.();
  }
}
