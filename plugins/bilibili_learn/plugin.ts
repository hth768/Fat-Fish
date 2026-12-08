import { type Factory, periodic, notice } from '../../src/plugins/contract.ts';
import { signed, hosts, sendDM, video } from '../../src/plugins/bilibili.ts';
import { learn } from '../../src/plugins/knowledge.ts';
import { settings, readJson, writeJson, dataDir, botDir, type Fields } from '../../src/storage.ts';
import { join } from 'node:path';
export const createPlugin: Factory = (ctx) => {
  const bot = ctx.worldHost?.bot || 'feiyu';
  const file = join(bot === 'feiyu' ? dataDir : botDir(bot), 'bili_learning.json');
  return periodic(
    ctx,
    async (signal) => {
      const s = settings(),
        now = new Date();
      if (
        now.getHours() < (s.BILIBILI_LEARN_START_HOUR ?? 9) ||
        now.getHours() >= (s.BILIBILI_LEARN_END_HOUR ?? 23)
      )
        return;
      const ledger = readJson<Fields>(file, {}),
        today = now.toLocaleDateString('sv-SE');
      if (ledger.day !== today) {
        ledger.day = today;
        ledger.count = 0;
      }
      if (
        ledger.count >= (s.BILIBILI_LEARN_DAILY_COUNT ?? 12) ||
        Date.now() - (ledger.last || 0) < (s.BILIBILI_LEARN_INTERVAL_MIN ?? 75) * 60000
      )
        return;
      const authors = s.BILIBILI_LEARN_UP_UIDS || [],
        keywords = s.BILIBILI_LEARN_KEYWORDS || ['科普'];
      const data = authors.length
        ? await signed(
            hosts.web,
            '/x/space/wbi/arc/search',
            { mid: authors[ledger.count % authors.length], pn: '1', ps: '30' },
            signal,
          )
        : await signed(
            hosts.web,
            '/x/web-interface/wbi/search/type',
            { keyword: keywords[ledger.count % keywords.length], search_type: 'video' },
            signal,
          );
      const found: Fields | undefined = (data.result || data.list?.vlist || []).find(
        (r: Fields) => r.bvid && !(ledger.seen || []).includes(r.bvid),
      );
      if (!found) return;
      const v = await video(found.bvid, signal);
      const summary = await ctx.chat('从视频资料提炼可保存的知识和事实：\n' + v.text, 'bili_learn');
      signal.throwIfAborted();
      learn(v.title, summary, 'https://www.bilibili.com/video/' + found.bvid, bot);
      ledger.last = Date.now();
      ledger.count++;
      ledger.seen = [...(ledger.seen || []), found.bvid].slice(-1000);
      writeJson(file, ledger);
      notice(ctx, '已学习《' + v.title + '》');
      if (s.BILIBILI_LEARN_SHARE === 'dm')
        for (const uid of s.BILIBILI_LEARN_SHARE_UIDS?.length
          ? s.BILIBILI_LEARN_SHARE_UIDS
          : s.BILIBILI_DM_WHITELIST || [])
          await sendDM(String(uid), v.title + '\n' + summary, signal);
    },
    () => 60000,
    true,
  );
};
