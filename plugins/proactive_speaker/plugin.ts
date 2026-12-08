import { type Factory, periodic } from '../../src/plugins/contract.ts';
import { settings } from '../../src/storage.ts';
export const createPlugin: Factory = (ctx) => {
  let since = Date.now(),
    last = 0,
    lastGroup = 0,
    unanswered = 0;
  const runner = periodic(
    ctx,
    async (signal) => {
      const s = settings(),
        now = Date.now(),
        uid = s.PROACTIVE_PRIVATE_USER_ID,
        group = s.PROACTIVE_GROUP_ID;
      if ((!uid && !group) || now - last < 1000 * (s.PROACTIVE_PRIVATE_MIN_INTERVAL ?? 60)) return;
      if (unanswered >= (s.PROACTIVE_UNREPLIED_LIMIT ?? 3)) {
        if (now - last < 1000 * (s.PROACTIVE_SILENT_DURATION ?? 21600)) return;
        unanswered = 0;
      }
      const warm = now - since < 1000 * (s.PROACTIVE_WARMUP_DURATION ?? 180);
      if (Math.random() >= (warm ? (s.PROACTIVE_WARMUP_PROB ?? 1 / 3) : (s.PROACTIVE_STABLE_PROB ?? 1 / 30)))
        return;
      const message = await ctx.chat(
        '根据最近的对话发起一个自然、简短且不同于上次的话题。',
        uid || String(group),
      );
      if (signal.aborted || !message) return;
      if (uid) await ctx.call('qq_platform', 'send_private_msg', { user_id: uid, message });
      if (group && now - lastGroup >= 1000 * (s.PROACTIVE_GROUP_MIN_INTERVAL ?? 300)) {
        await ctx.call('qq_platform', 'send_group_msg', { group_id: group, message });
        lastGroup = now;
      }
      unanswered++;
      last = now;
    },
    () => 30000,
  );
  return {
    ...runner,
    onMessage(_text, uid) {
      if (uid === String(settings().PROACTIVE_PRIVATE_USER_ID)) {
        unanswered = 0;
        since = Date.now();
      }
    },
    status: () => ({ unanswered, last_sent: last / 1000 }),
  };
};
