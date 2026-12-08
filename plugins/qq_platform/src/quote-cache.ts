import { randomUUID, createHash } from 'node:crypto';
import { renderIncoming } from './normalize.ts';
import type { OneBotMessage, OneBotSegment, QQSenderBrief } from './types.ts';

// OneBot IDs may be reused. Reconnect duplicates must match the original event.
export function messageKey(address: string, ev: OneBotMessage): string {
  const digest = createHash('sha256').update(JSON.stringify(ev.message ?? '')).digest('base64');
  return [ev.self_id, address, ev.message_id, ev.user_id, ev.time, ev.message_seq, digest].join('/');
}

interface Snapshot {
  token: string;
  time: number;
  userId: number;
  name: string;
  text: string;
  images: OneBotSegment[];
}

/** Cache locally observed content only. Queued replies carry an opaque reference,
 * never an extra copy of the quoted text or media in the persisted inbox. */
export class QuoteCache {
  private entries = new Map<string, Snapshot>();

  capture(address: string, ev: OneBotMessage, sender: QQSenderBrief, timezone: string): void {
    const self = Number(ev.self_id);
    delete ev.localQuoteToken;
    if (!Number.isSafeInteger(self) || self <= 0) return;
    const time = Number(ev.time) || Math.floor(Date.now() / 1000);
    const parts = Array.isArray(ev.message) ? ev.message : [];
    const reply = parts.find(s => s.type === 'reply');
    if (reply) {
      const original = this.get(self, address, Number(reply.data.id));
      const hints = reply.data as { time?: string; qq?: string; user_id?: string };
      const author = hints.qq ?? hints.user_id;
      if (original && time >= original.time &&
        (!hints.time || Number(hints.time) === original.time) &&
        (!author || Number(author) === original.userId)) ev.localQuoteToken = original.token;
    }
    if (ev.message_id == null || !Number.isSafeInteger(Number(ev.message_id))) return;
    const key = [self, address, Number(ev.message_id)].join('/');
    const prev = this.entries.get(key);
    if (prev && prev.time > time) return; // Late gap recovery must not roll back a newer ID.
    const body = renderIncoming(ev.message ?? [], { timezone, selfId: self });
    const images: OneBotSegment[] = [];
    for (const s of parts) {
      if (s.type !== 'image' && s.type !== 'sticker') continue;
      const url = [s.data.url, s.data.file].find(v => v && v.length <= 4096 && /^https?:\/\//i.test(v));
      images.push({ type: s.type, data: { file: '', url } });
      if (images.length === 8) break;
    }
    this.entries.delete(key);
    this.entries.set(key, {
      token: prev?.time === time ? '' : randomUUID(), // ambiguous collision in the same second
      time, userId: sender.userId, name: sender.name.slice(0, 128),
      text: body.slice(0, 4000) + (body.length > 4000 ? '[后续引文已省略]' : ''), images,
    });
    if (this.entries.size > 2000) this.entries.delete(this.entries.keys().next().value!);
  }

  get(self: number, address: string, id: number): Snapshot | undefined {
    return this.entries.get([self, address, id].join('/'));
  }
}
