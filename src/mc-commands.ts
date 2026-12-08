import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { feiyuApi } from './plugins/mc-mod.ts';
import type { Plugins } from './plugins.ts';
import { settings, botDir, readJson, writeJson, type Fields, type Publish } from './storage.ts';

const directions: Record<string, number> = {
  北: 180,
  南: 0,
  东: -90,
  西: 90,
  东北: -135,
  西北: 135,
  东南: -45,
  西南: 45,
};
const gameKeys: Record<string, string> = {
  前: 'forward',
  后: 'back',
  左: 'left',
  右: 'right',
  跳: 'jump',
  蹲: 'sneak',
};
interface Observer {
  publish: Publish;
  timer?: NodeJS.Timeout;
  abort?: AbortController;
}
const observers = new Map<string, Observer>();
export function registerMcObserver(bot: string, publish: Publish) {
  const observer: Observer = { publish };
  observers.set(bot, observer);
  return () => {
    clearTimeout(observer.timer);
    observer.abort?.abort();
    if (observers.get(bot) === observer) observers.delete(bot);
  };
}
function observation(state: Fields) {
  const p = state.player || {};
  return {
    health: p.health,
    food: p.food,
    dimension: state.dimension || state.world?.dimension,
    biome: state.biome || p.biome,
  };
}
async function watch(bot: string, enabled: boolean) {
  const observer = observers.get(bot);
  if (!observer) throw Error('Bot 核心未运行');
  clearTimeout(observer.timer);
  observer.abort?.abort();
  if (!enabled) return '已停止 Minecraft 观察';
  const abort = new AbortController();
  observer.abort = abort;
  const first = await feiyuApi('state', undefined, abort.signal);
  let last = JSON.stringify(observation(first));
  const sample = async () => {
    try {
      const state = await feiyuApi('state', undefined, abort.signal),
        current = JSON.stringify(observation(state));
      if (last !== current) {
        observer.publish({ type: 'world', domain: 'minecraft', bot_id: bot, text: current });
        last = current;
      }
    } catch (error) {
      if (!abort.signal.aborted && last !== 'offline') {
        observer.publish({ type: 'error', bot_id: bot, text: String(error) });
        last = 'offline';
      }
    } finally {
      if (!abort.signal.aborted) {
        observer.timer = setTimeout(sample, 5000);
        observer.timer.unref();
      }
    }
  };
  if (!abort.signal.aborted) {
    observer.timer = setTimeout(sample, 5000);
    observer.timer.unref();
  }
  return '开始观察 Minecraft。' + last;
}
export async function minecraftCommand(c: string, arg: string, bot: string, plugins: Plugins) {
  const call = async (action: string, args: Fields = {}) => {
    const result = (await feiyuApi(action, action === 'control' ? args : undefined)) as Fields;
    if (result?.ok === false || result?.error) throw Error(result.error || 'FeiyuAPI 拒绝了操作');
    return result;
  };
  const control = async (action: string, args: Fields = {}) =>
    JSON.stringify(await call('control', { action, ...args }));
  switch (c) {
    case '看mc':
    case '看我的世界':
      return watch(bot, true);
    case '别看mc':
      return watch(bot, false);
    case 'mc走': {
      const keys = Object.fromEntries([...arg].filter((k) => k in gameKeys).map((k) => [gameKeys[k], true]));
      if (!Object.keys(keys).length) return '格式：/mc走 前进2 或 /mc走 前左1.5';
      const duration = Number(arg.match(/(\d+(?:\.\d+)?)\s*$/)?.[1] || 1);
      if (!Number.isFinite(duration) || duration <= 0) return '移动时间需为正数';
      return control('move', { keys, duration });
    }
    case 'mc转向':
    case 'mc转身': {
      const yaw = directions[arg] ?? Number(arg);
      if (!arg || !Number.isFinite(yaw)) return '格式：/mc转向 北 或 /mc转向 90';
      return control('look', { yaw, pitch: 0, smooth: true, speed: 4 });
    }
    case 'mc执行':
    case 'mc命令':
      return arg ? control('cmd', { command: arg.replace(/^\//, '') }) : '格式：/mc执行 <游戏命令>';
    case 'mc使用':
    case 'mc用':
    case 'mc吃':
      return control('use_hand_item');
    case 'mc开箱':
    case 'mc开门':
    case 'mc交互':
      return control('interact');
    case 'mc箱子':
    case 'mc容器':
      return control('container_info');
    case 'mc转移': {
      const slots = /^(\d+)\s+(\d+)$/.exec(arg);
      return slots
        ? control('move_item', { from_slot: +slots[1], to_slot: +slots[2] })
        : '格式：/mc转移 <源槽位> <目标槽位>';
    }
    case 'mc造':
    case 'mc合成': {
      const args = /^(\S+)(?:\s+([1-9]\d*))?$/.exec(arg);
      return args
        ? control('craft', { item: args[1], count: Number(args[2] || 1) })
        : '格式：/mc合成 <物品> [数量]';
    }
    case 'mc急停':
    case 'mc停':
      return control('stop');
    case 'mc状态':
    case 'mc周围':
    case 'mc附近':
    case 'mc看':
      return JSON.stringify(await call('state'), null, 2);
    case 'mc自动状态':
    case 'mc代理状态':
    case 'mc自动':
    case 'mc自己玩':
    case 'mc托管':
    case 'mc停止自动':
    case 'mc停下':
    case 'mc别玩了': {
      const action = c.endsWith('状态')
        ? 'status'
        : ['mc停止自动', 'mc停下', 'mc别玩了'].includes(c)
          ? 'stop'
          : 'start';
      return JSON.stringify(
        await plugins.route({
          method: 'POST',
          path: '/api/plugins/brain',
          body: { name: 'brain_mc_mod', action },
          bot,
          query: new URLSearchParams(),
        })
      );
    }
    case '教肥鱼':
    case '教肥鱼娘':
    case '教会肥鱼娘':
    case '技巧':
    case '游戏技巧':
    case '我学会的':
    case '忘记技巧':
    case '删技巧':
    case '不要这个技巧': {
      const path = settings().MC_TIPS_FILE || join(botDir(bot), 'mc_tips.json');
      const tips = readJson<Fields[]>(path, []);
      if (c.startsWith('教')) {
        if (!arg) return '格式：/教肥鱼娘 <技巧>';
        if (tips.some((t) => t.content === arg)) return '已经记住这条技巧了';
        tips.push({
          id: randomUUID().slice(0, 8),
          content: arg,
          source: 'user',
          time: new Date().toLocaleString('sv-SE'),
        });
        writeJson(path, tips);
        return '已学会：' + arg;
      }
      if (['忘记技巧', '删技巧', '不要这个技巧'].includes(c)) {
        if (!arg) return '格式：/忘记技巧 <关键词>';
        const keep = tips.filter((t) => !String(t.content).toLowerCase().includes(arg.toLowerCase()));
        writeJson(path, keep);
        return '已删除 ' + (tips.length - keep.length) + ' 条技巧';
      }
      return tips.map((t, i) => i + 1 + '. ' + t.content).join('\n') || '还没有记录游戏技巧';
    }
    case '地标':
    case '去过的地方':
    case '探索':
    case '探索状态':
    case '资源':
    case '资源地图':
    case '记地标':
    case '记地点': {
      const path = settings().MC_EXPLORED_FILE || join(botDir(bot), 'mc_explored.json');
      const data = readJson<Fields>(path, { __format__: 2, buckets: {}, landmarks: [] });
      const points: Fields[] = (data.landmarks ||= []);
      if (c.startsWith('记')) {
        if (!arg) return '格式：/记地标 <名字>';
        const state = await call('state'),
          player = state.player || {};
        if (![player.x, player.y, player.z].every(Number.isFinite)) return '未取得游戏坐标';
        const point = { name: arg, x: player.x, y: player.y, z: player.z, type: 'landmark' };
        points.push(point);
        writeJson(path, data);
        return '已记地标 ' + JSON.stringify(point);
      }
      const areas = Object.values<Fields>(data.buckets || { legacy: data });
      if (c.startsWith('资源'))
        return (
          areas
            .flatMap((b) => b.resources || [])
            .map((p) => p.name + ' ' + [p.x, p.y, p.z].join(' '))
            .join('\n') || '还没有记录资源'
        );
      if (c.startsWith('探索'))
        return (
          '已探索 ' +
          areas.reduce((n, b) => n + Object.keys(b.chunks || {}).length, 0) +
          ' 个区块，记录了 ' +
          points.length +
          ' 个地标'
        );
      return points.map((p) => p.name + ' ' + [p.x, p.y, p.z].join(' ')).join('\n') || '还没有记录地标';
    }
  }
}
