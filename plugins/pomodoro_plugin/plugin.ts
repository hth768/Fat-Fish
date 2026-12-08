import { notice, quietHours, type Factory } from '../../src/plugins/contract.ts';
export const createPlugin: Factory = (ctx) => {
  let timer: NodeJS.Timeout;
  let phase = 'idle',
    begin = 0,
    done = 0,
    cycle = 0,
    day = '';
  const labels: Record<string, string> = { work: '🍅 专注', short_break: '☕ 短休', long_break: '🌿 长休' };
  function duration() {
    return Number(ctx.config[phase + '_minutes']) * 60000;
  }
  function tick() {
    const now = new Date();
    if (now.toDateString() !== day) {
      done = cycle = 0;
      day = now.toDateString();
    }
    if (phase !== 'idle' && Date.now() < begin + duration()) return;
    if (phase === 'work') {
      done++;
      cycle++;
    }
    const goal = ctx.config.daily_goal;
    if (goal && done >= goal) {
      if (phase !== 'idle' && !quietHours(ctx.config.quiet_hours, now))
        notice(ctx, '🎉 今日专注目标已达成，共 ' + done + ' 段');
      phase = 'idle';
      return;
    }
    phase =
      phase === 'work'
        ? cycle % ctx.config.cycles_before_long === 0
          ? 'long_break'
          : 'short_break'
        : 'work';
    begin = Date.now();
    if (!quietHours(ctx.config.quiet_hours, now))
      notice(ctx, labels[phase] + '开始，约 ' + duration() / 60000 + ' 分钟');
  }
  return {
    start() {
      tick();
      timer = setInterval(tick, 1000);
    },
    stop() {
      clearInterval(timer);
    },
    configure: tick,
    status: () => ({
      phase,
      done_today: done,
      cycle,
      remaining_seconds:
        phase === 'idle' ? 0 : Math.max(0, Math.ceil((begin + duration() - Date.now()) / 1000)),
    }),
  };
};
