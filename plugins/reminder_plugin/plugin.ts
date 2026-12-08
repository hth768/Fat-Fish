import { minutesAt, notice, quietHours, type Factory } from '../../src/plugins/contract.ts';
import type { Fields } from '../../src/storage.ts';
export function deadline(value: unknown, now: Date) {
  const minute = minutesAt(value);
  if (minute < 0) return new Date(String(value).replaceAll('/', '-').replace(' ', 'T')).getTime();
  const d = new Date(now);
  d.setHours(Math.floor(minute / 60), minute % 60, 0, 0);
  if (d <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}
export const createPlugin: Factory = (ctx) => {
  let timer: NodeJS.Timeout;
  let alarms: { item: Fields; at: number; once: number; last: number; day?: string; fired?: boolean }[] = [];
  function start() {
    clearInterval(timer);
    const now = new Date();
    if (!Array.isArray(ctx.config.reminders)) throw new Error('提醒清单应为数组');
    alarms = ctx.config.reminders
      .filter((item) => item?.text)
      .map((item) => ({
        item,
        at: minutesAt(item.at),
        once: deadline(item.once_at, now),
        last: now.getTime(),
      }));
    timer = setInterval(tick, ctx.config.check_interval * 1000);
  }
  function tick() {
    const now = new Date(),
      ts = now.getTime(),
      day = now.toDateString();
    for (const alarm of alarms) {
      const { item, at, once, last } = alarm;
      if (alarm.fired) continue;
      if (at >= 0) {
        if (at !== now.getHours() * 60 + now.getMinutes() || alarm.day === day) continue;
        alarm.day = day;
      } else if (Number.isFinite(once)) {
        if (ts < once) continue;
        alarm.fired = true;
      } else {
        const delay = Number(item.every ?? item.delay);
        if (!(delay > 0) || ts - last < delay * 1000) continue;
        alarm.last = ts;
        alarm.fired = !item.every;
      }
      if (!quietHours(ctx.config.quiet_hours, now))
        notice(ctx, '⏰ 提醒：' + (item.task ? '[' + item.task + '] ' : '') + item.text);
    }
  }
  return {
    start,
    configure: start,
    stop() {
      clearInterval(timer);
    },
    status: () => ({ reminders: alarms.length, check_interval: ctx.config.check_interval }),
  };
};
