import { notice, type Factory } from '../../src/plugins/contract.ts';
export const createPlugin: Factory = (ctx) => {
  let timer: NodeJS.Timeout;
  let count = 0;
  function start() {
    clearInterval(timer);
    timer = setInterval(
      () => notice(ctx, String(ctx.config.text).replaceAll('{n}', String(++count))),
      ctx.config.interval_seconds * 1000,
    );
  }
  return {
    start,
    configure: start,
    stop() {
      clearInterval(timer);
    },
    status: () => ({ count }),
  };
};
