import { feiyuApi } from '../../src/plugins/mc-mod.ts';
import { turn } from '../../src/plugins/mc-survival.ts';
import { modActions, modTools } from '../../src/plugins/mod-actions.ts';
import { type Factory, periodic } from '../../src/plugins/contract.ts';
import { settings, type Fields } from '../../src/storage.ts';

export const createPlugin: Factory = (ctx) => {
  let state: Fields = {},
    failures = 0,
    rounds = 0;
  const actions: string[] = [];
  const remember = (action: string) => {
    actions.push(action);
    if (actions.length > 15) actions.shift();
  };
  const loop = periodic(
    ctx,
    async (signal) => {
      const cfg = settings();
      const round = AbortSignal.any([
        signal,
        AbortSignal.timeout(Math.max(10, Number(cfg.MC_AGENT_ROUND_SECONDS) || 45) * 1000),
      ]);
      const mod = modActions(ctx.worldHost?.bot || 'feiyu', round);
      state = await feiyuApi('state', {}, round);
      rounds++;
      if (await mod.reflex(state)) {
        remember('生存反射');
        return;
      }
      if (cfg.MC_AGENT_USE_LLM_BRAIN === false || failures >= Number(cfg.MC_AGENT_LLM_FAIL_FALLBACK ?? 3)) {
        const nav = await feiyuApi('nav', {}, round);
        if (nav.front_cliff || nav.front_lava || Number(state.player?.health) <= 6) {
          await feiyuApi('control', { action: 'stop' }, round);
          remember('危险地形停步');
        } else {
          await feiyuApi('control', { action: 'move', keys: { forward: true }, duration: 0.4 }, round);
          remember('规则探索');
        }
        failures = 0;
        return;
      }
      try {
        await turn(
          { ...state, recent_actions: actions.slice(-6) },
          async (op, args) => {
            const result = await mod.act(op, args);
            remember(op);
            return result;
          },
          round,
          cfg.MC_AGENT_MAX_TOOL_CALLS ?? 10,
          mod.goal() || cfg.MC_AGENT_LONG_GOAL || '生存并完成游戏进度',
          modTools,
          'FeiyuAPI 模组生存',
        );
        failures = 0;
      } catch (e) {
        failures++;
        throw e;
      }
    },
    () => Math.max(1, settings().MC_AGENT_LOOP_INTERVAL || 2.5) * 1000,
  );
  return {
    async start() {
      state = await feiyuApi('state');
      await loop.start();
    },
    async stop() {
      await loop.stop();
      if (Object.keys(state).length) await feiyuApi('control', { action: 'stop' });
    },
    status: () => ({ state, rounds, recent_actions: actions.slice(), failures }),
    invoke: (action, args) => feiyuApi(action, args),
  };
};
