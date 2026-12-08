import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { feiyuApi } from './mc-mod.ts';
import { botDir, readJson, writeJson, type Fields } from '../storage.ts';

const commands: [string, string, Record<string, string>?][] = [
  ['survey', '重新观察玩家、地形、附近实体与障碍。'],
  ['read_inventory', '读取背包格子和数量。'],
  ['look', '转到绝对角度，pitch 向下为正。', { yaw: 'number', pitch: 'number' }],
  [
    'move',
    '朝当前方向移动，dir 如 forward、back、left、right，可加 +jump 或 +sneak。',
    { dir: 'string', duration: 'number' },
  ],
  ['goto', '移向 x、z 坐标，途中检测前方危险。', { x: 'number', z: 'number' }],
  ['dig', '挖准星所指的方块。'],
  ['collect', '捡起周围掉落物并整理背包。'],
  ['select_item', '将指定物品装备至快捷栏。', { item: 'string' }],
  ['eat', '在背包寻找食物并进食。'],
  ['use', '使用手持物品。'],
  ['interact', '和准星指向的方块交互。'],
  ['place', '在目标坐标 x,y,z 指定面放置手中方块。', { pos: 'string', face: 'string' }],
  ['recipes', '查询物品在当前模组包中的配方。', { item: 'string' }],
  ['craft', '合成物品。', { item: 'string', count: 'integer' }],
  ['container', '查看打开的箱子或容器。'],
  ['store', '将物品存入打开的容器。', { item: 'string', count: 'integer' }],
  ['take', '从打开的容器取物品。', { item: 'string', count: 'integer' }],
  ['list_mods', '查看加载的模组。'],
  ['trades', '查看当前村民交易菜单。'],
  ['trade', '执行菜单序号指定的交易。', { index: 'integer', count: 'integer' }],
  ['set_goal', '保存接下来要完成的游戏目标。', { goal: 'string' }],
  ['end_turn', '结束本轮，等待下轮观察。'],
];
export const modTools = commands.map(([name, description, args = {}]) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: {
      type: 'object',
      properties: Object.fromEntries(Object.entries(args).map(([key, type]) => [key, { type }])),
    },
  },
}));

export function modActions(bot: string, signal: AbortSignal, request = feiyuApi) {
  const file = join(botDir(bot), 'mc_mod_goal.json');
  const goal = () => readJson<Fields>(file, {}).goal as string | undefined;
  const bound = (value: unknown, max: number, fallback: number) =>
    Math.min(max, Math.max(0.1, Number(value) || fallback));
  const api = async (action: string, args?: Fields) => {
    signal.throwIfAborted();
    const r = await request(action, args, signal);
    if (r.ok === false || r.error) throw Error(String(r.error || r.msg || '游戏拒绝了操作'));
    return r;
  };
  const control = (action: string, args: Fields = {}) => api('control', { ...args, action });
  async function guard() {
    const [state, nav] = await Promise.all([api('state'), api('nav')]);
    if (nav.front_lava || nav.front_cliff || Number(state.player?.health) <= 6)
      throw Error('前方有危险或血量过低，已停止移动');
    return state;
  }
  async function eat() {
    const items = await api('inventory');
    const food = (Array.isArray(items) ? items : items.items || []).find((i: Fields) =>
      /bread|apple|cooked_|baked_potato|carrot|pumpkin_pie/.test(i.item),
    );
    if (!food) throw Error('背包里没有可用食物');
    await control('equip_hotbar', { item: food.item });
    return control('use_hand_item');
  }
  async function reflex(state: Fields) {
    const p = state.player;
    if (!p) return false;
    if (p.in_water && Number(p.air) < 120) {
      await control('look', { yaw: p.yaw || 0, pitch: -65, smooth: true, speed: 8 });
      await control('move', { keys: { forward: true, jump: true }, duration: 1.5 });
      return true;
    }
    if (Number(p.hunger ?? p.food_level ?? 20) <= 6) {
      await eat();
      return true;
    }
    return false;
  }
  async function act(name: string, args: Fields = {}) {
    signal.throwIfAborted();
    const item = String(args.item || '').trim();
    const amount = Math.floor(bound(args.count, 64, 1));
    switch (name) {
      case 'set_goal': {
        const text = String(args.goal || '')
          .trim()
          .slice(0, 500);
        if (!text) throw Error('需要目标');
        writeJson(file, { goal: text });
        return text;
      }
      case 'survey':
        return { state: await api('state'), nav: await api('nav') };
      case 'read_inventory':
        return api('inventory');
      case 'list_mods':
        return api('mods');
      case 'trades':
        return api('trades');
      case 'recipes':
        return api('recipes', { item, limit: 12 });
      case 'look': {
        const yaw = Number(args.yaw),
          pitch = Number(args.pitch || 0);
        if (!Number.isFinite(yaw) || !Number.isFinite(pitch)) throw Error('角度无效');
        return control('look', {
          yaw: yaw % 360,
          pitch: Math.max(-90, Math.min(90, pitch)),
          smooth: true,
          speed: 8,
        });
      }
      case 'move': {
        const dirs = String(args.dir || 'forward').split('+');
        if (dirs.some((k) => !['forward', 'back', 'left', 'right', 'jump', 'sneak'].includes(k)))
          throw Error('方向无效');
        if (dirs.includes('forward')) await guard();
        return control('move', {
          keys: Object.fromEntries(dirs.map((k) => [k, true])),
          duration: bound(args.duration, 3, 0.8),
        });
      }
      case 'goto': {
        const x = Number(args.x),
          z = Number(args.z);
        if (!Number.isFinite(x) || !Number.isFinite(z)) throw Error('目标坐标无效');
        const path = await api('path', { tx: Math.floor(x), tz: Math.floor(z) });
        const steps = (path.path || path.waypoints || []).filter(
          (p: Fields) => Number.isFinite(p.x) && Number.isFinite(p.z),
        );
        let cursor = 0;
        for (let i = 0; i < 32; i++) {
          const p = (await guard()).player;
          if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) throw Error('无法读取玩家坐标');
          if (Math.hypot(x - p.x, z - p.z) < 1.8) return { reached: true };
          while (cursor < steps.length && Math.hypot(steps[cursor].x - p.x, steps[cursor].z - p.z) < 1.6)
            cursor++;
          const target = steps[cursor] || { x, z };
          await control('look', {
            yaw: (Math.atan2(p.x - target.x, target.z - p.z) * 180) / Math.PI,
            pitch: 0,
            smooth: true,
            speed: 8,
          });
          await delay(250, undefined, { signal });
          await control('move', { keys: { forward: true }, duration: 0.45 });
          await delay(450, undefined, { signal });
        }
        throw Error('本轮寻路步数已用尽');
      }
      case 'dig':
        return control('dig', { duration: 0.45, timeout: 4 });
      case 'collect':
        await control('pickup_loot');
        return control('organize_inventory');
      case 'select_item':
      case 'store':
      case 'take':
      case 'craft':
        if (!item) throw Error('缺少物品名');
        return control(
          { select_item: 'equip_hotbar', store: 'chest_store', take: 'chest_take', craft: 'craft' }[name],
          { item, count: amount },
        );
      case 'eat':
        return eat();
      case 'place':
        return control('place_block', { pos: String(args.pos || ''), face: String(args.face || 'up') });
      case 'use':
        return control('use_hand_item');
      case 'interact':
        return control('interact');
      case 'container':
        return control('container_info');
      case 'trade': {
        const index = Number(args.index);
        if (!Number.isSafeInteger(index) || index < 0) throw Error('交易序号无效');
        await control('trade_start', { index, count: amount });
        try {
          for (let i = 0; i < 20; i++) {
            await delay(600, undefined, { signal });
            const result = await control('trade_status');
            if (result.status === 'done') {
              if (!result.success) throw Error(String(result.msg || '交易失败'));
              return result;
            }
          }
          throw Error('交易超时');
        } finally {
          await request('control', { action: 'trade_cancel' }).catch(() => {});
        }
      }
      default:
        throw Error('未知模组工具 ' + name);
    }
  }
  return { goal, reflex, act };
}
