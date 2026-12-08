import { type Factory, periodic, notice } from '../../src/plugins/contract.ts';
import { settings, type Fields } from '../../src/storage.ts';
export const createPlugin: Factory = (ctx) => {
  let balance: number | undefined;
  return {
    ...periodic(
      ctx,
      async (signal) => {
        const s = settings();
        const provider = Object.values<Fields>(s.AI_PROVIDERS || {}).find((p) => {
          try {
            return new URL(p.base_url).hostname === 'api.deepseek.com';
          } catch {
            return false;
          }
        });
        const key = provider?.api_key || s.DEEPSEEK_API_KEY || process.env.DEEPSEEK_API_KEY;
        if (!key) throw new Error('请配置 DeepSeek API Key');
        const r = await fetch('https://api.deepseek.com/user/balance', {
          headers: { Authorization: 'Bearer ' + key },
          signal,
        });
        if (!r.ok) throw new Error('余额查询失败 HTTP ' + r.status);
        const info = (await r.json()) as Fields;
        const row = info.balance_infos?.find((b: Fields) => b.currency === 'CNY') ?? info.balance_infos?.[0];
        if (!row || !Number.isFinite(Number(row.total_balance))) throw new Error('余额响应无效');
        balance = Number(row.total_balance);
        if (balance < (s.BALANCE_ALERT_THRESHOLD ?? 10) && s.BALANCE_ALERT_SILENT === false) {
          const message = 'DeepSeek 余额不足，当前 ' + balance + ' ' + row.currency;
          notice(ctx, message);
          if (s.BALANCE_ALERT_USER_ID)
            await ctx.call('qq_platform', 'send_private_msg', { user_id: s.BALANCE_ALERT_USER_ID, message });
        }
      },
      () => Math.max(10, Number(settings().BALANCE_CHECK_INTERVAL || 3600)) * 1000,
      true,
    ),
    status: () => ({ balance }),
  };
};
