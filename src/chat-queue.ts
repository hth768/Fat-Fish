import type { Fields } from './storage.ts';

type Process = (body: Fields, signal: AbortSignal) => Promise<string>;
interface Entry {
  body: Fields;
  run: Process;
  resolve: (s: string) => void;
  reject: (e: unknown) => void;
}
interface Session {
  items: Entry[];
  wake?: () => void;
  current?: AbortController;
  worker: Promise<void>;
}
export class ChatQueue {
  private sessions = new Map<string, Session>();
  busy(key: string) {
    return this.sessions.has(key);
  }
  submit(key: string, body: Fields, run: Process, options: { merge: boolean; windowMs: number }) {
    let session = this.sessions.get(key);
    const fresh = !session;
    if (!session) {
      session = { items: [], worker: Promise.resolve() };
      this.sessions.set(key, session);
    }
    const result = new Promise<string>((resolve, reject) => {
      const entry = { body, run, resolve, reject };
      if (body.barge_in) {
        session.items.unshift(entry);
        session.current?.abort();
        session.wake?.();
      } else session.items.push(entry);
    });
    if (fresh) session.worker = this.consume(key, session, options);
    return result;
  }
  private async consume(key: string, s: Session, opts: { merge: boolean; windowMs: number }) {
    try {
      while (s.items.length) {
        const first = s.items[0].body;
        if (opts.merge && opts.windowMs > 0 && !first.barge_in && !first.text?.startsWith('/')) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, opts.windowMs);
            s.wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          s.wake = undefined;
        }
        const head = s.items.shift();
        if (!head) continue;
        const batch = [head],
          body = { ...head.body };
        if (opts.merge && !head.body.barge_in && !head.body.text?.startsWith('/')) {
          // Keep attachments and commands in individual turns. Every item must reach processing.
          while (!body.audio && !body.video && !body.images?.length && s.items.length) {
            const b = s.items[0].body;
            if (b.barge_in || b.text?.startsWith('/') || b.audio || b.video || b.images?.length) break;
            batch.push(s.items.shift()!);
            body.text += '\n' + (b.text || '');
          }
        }
        const controller = new AbortController();
        s.current = controller;
        try {
          const result = await head.run(body, controller.signal);
          head.resolve(result);
          for (const other of batch.slice(1)) other.resolve('');
        } catch (e) {
          for (const item of batch) item.reject(e);
        } finally {
          s.current = undefined;
        }
      }
    } finally {
      this.sessions.delete(key);
    }
  }
  async stop(prefix: string) {
    const workers: Promise<void>[] = [];
    for (const [key, s] of this.sessions)
      if (key.startsWith(prefix)) {
        for (const item of s.items.splice(0)) item.reject(new DOMException('Bot 已停止', 'AbortError'));
        s.current?.abort();
        s.wake?.();
        workers.push(s.worker);
      }
    await Promise.all(workers);
  }
}
