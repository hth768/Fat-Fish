import type { Fields, Publish } from '../storage.ts';

export interface PluginContext {
  worldHost?: import('../worlds.ts').Worlds;
  name: string;
  config: Fields;
  publish: Publish;
  chat(text: string, uid: string, bot?: string): Promise<string>;
  call(name: string, action: string, args?: Fields): Promise<unknown>;
}
export interface Plugin {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  configure?(cfg: Fields): void | Promise<void>;
  status?(): Fields;
  onMessage?(
    text: string,
    uid: string,
    bot: string,
    session?: string,
  ): boolean | void | Promise<boolean | void>;
  invoke?(action: string, args: Fields): unknown;
}
export type Factory = (ctx: PluginContext) => Plugin;
export function notice(ctx: PluginContext, text: string, session?: string) {
  ctx.publish({ type: 'message', role: 'assistant', text }, session);
}
export function periodic(
  ctx: PluginContext,
  tick: (signal: AbortSignal) => Promise<void>,
  delayMs: () => number,
  immediate = false,
): Plugin {
  let timer: NodeJS.Timeout | undefined;
  let controller: AbortController;
  let inflight: Promise<void> | undefined;
  function schedule(ms: number) {
    timer = setTimeout(
      () => {
        const signal = controller.signal;
        inflight = tick(signal)
          .catch((err) => {
            if (!signal.aborted) ctx.publish({ type: 'error', text: ctx.name + ': ' + String(err) });
          })
          .finally(() => {
            if (!signal.aborted) schedule(delayMs());
          });
      },
      Math.max(1, ms),
    );
  }
  return {
    start() {
      controller = new AbortController();
      schedule(immediate ? 0 : delayMs());
    },
    async stop() {
      controller?.abort();
      clearTimeout(timer);
      await inflight;
    },
  };
}
export function minutesAt(time: unknown): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(time).trim());
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : -1;
}
export function quietHours(value: unknown, date: Date): boolean {
  const [start, end] = String(value ?? '')
    .split('-')
    .map(minutesAt);
  const minute = date.getHours() * 60 + date.getMinutes();
  if (start < 0 || !(end >= 0)) return false;
  return start > end ? minute >= start || minute < end : minute >= start && minute < end;
}
