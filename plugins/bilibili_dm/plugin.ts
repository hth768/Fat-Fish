import { type Factory, periodic } from '../../src/plugins/contract.ts';
import { bili, hosts, sendDM, video } from '../../src/plugins/bilibili.ts';
import { learn } from '../../src/plugins/knowledge.ts';
import { settings, type Fields } from '../../src/storage.ts';
export const createPlugin: Factory = (ctx) => {
  const seen = new Map<string, Set<string>>();
  const runner = periodic(
    ctx,
    async (signal) => {
      const s = settings();
      for (const uid of (s.BILIBILI_DM_WHITELIST || []).map(String)) {
        const data = await bili(
          hosts.dm,
          '/svr_sync/v1/svr_sync/fetch_session_msgs',
          { talker_id: uid, session_type: '1', size: '20', begin_seqno: '0', end_seqno: '0' },
          signal,
        );
        const prev = seen.get(uid),
          msgs = (data.messages || []) as Fields[];
        const key = (m: Fields) => String(m.msg_seqno || m.msg_key || m.timestamp);
        const current = new Set(msgs.map(key));
        seen.set(uid, current);
        if (!prev) continue;
        for (const m of msgs.slice().reverse()) {
          if (prev.has(key(m)) || String(m.sender_uid) !== uid) continue;
          const item = typeof m.content === 'string' ? JSON.parse(m.content) : m.content;
          let text = String(item?.content || item?.url || '').trim();
          if (!text || (text.startsWith('/') && uid !== String(s.BILIBILI_DM_OWNER_UID))) continue;
          const bvid = text.match(/BV[A-Za-z0-9]{10}/)?.[0];
          if (bvid) {
            const v = await video(bvid, signal);
            text = await ctx.chat('总结这段视频资料：\n' + v.text, 'bili:' + uid);
            learn(v.title, text, 'https://www.bilibili.com/video/' + bvid, ctx.worldHost?.bot);
          } else text = await ctx.chat(text, 'bili:' + uid);
          await sendDM(uid, text, signal);
        }
      }
    },
    () => Math.max(5, settings().BILIBILI_DM_POLL_SEC || 15) * 1000,
    true,
  );
  return {
    ...runner,
    async invoke(action, args) {
      if (action !== 'send') throw new Error('未知操作');
      await sendDM(String(args.uid), String(args.text));
      return { ok: true };
    },
  };
};
