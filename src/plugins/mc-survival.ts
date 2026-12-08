import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { readJson, writeJson, dataDir, botDir, type Fields } from '../storage.ts';
import { complete } from '../providers.ts';
import tools from './mc-tools.json' with { type: 'json' };
const count = (v: unknown, max: number, def = 1) => Math.max(1, Math.min(max, Math.trunc(Number(v) || def)));
const directions: Record<string, number[]> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
};
export async function turn(
  state: Fields,
  act: (op: string, args: Fields) => Promise<unknown>,
  signal: AbortSignal,
  limit: number,
  goal: string,
  available: Fields[] = tools,
  mode = '原版生存',
) {
  const messages: Fields[] = [
    {
      role: 'system',
      content:
        '你是 Minecraft ' +
        mode +
        '智能体。根据血量、饥饿、背包与威胁行动，可以调用工具并观察回执。保护玩家建筑。用 end_turn 结束本轮。目标：' +
        goal,
    },
    { role: 'user', content: JSON.stringify(state) },
  ];
  for (let i = 0; i < count(limit, 24, 12); i++) {
    const msg = await complete(messages, { tools: available, signal });
    signal.throwIfAborted();
    messages.push(msg);
    if (!msg.tool_calls?.length) return;
    for (const call of msg.tool_calls) {
      if (call.function.name === 'end_turn') return;
      let out;
      try {
        out = await act(call.function.name, JSON.parse(call.function.arguments || '{}'));
      } catch (err) {
        out = { ok: false, error: String(err) };
      }
      signal.throwIfAborted();
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(out ?? { ok: true }).slice(0, 3000),
      });
    }
  }
}
export function survival(bot: any, goals: any, signal: AbortSignal, world: string, agent = 'feiyu') {
  const file = join(
    agent === 'feiyu' ? dataDir : botDir(agent),
    'mc_survival',
    encodeURIComponent(world) + '.json',
  );
  const book = () => readJson<Fields>(file, { skills: [], places: [], goal: '' });
  const item = (name: string) => bot.inventory.items().find((i: Fields) => i.name === name);
  const block = (name: string, dist = 5) =>
    bot.findBlock({ matching: (b: Fields) => b.name === name, maxDistance: dist });
  const point = (x: number, y: number, z: number) => bot.entity.position.clone().set(x, y, z);
  const fail = (s: string): never => {
    throw Error(s);
  };
  const stopPath = () => {
    bot.pathfinder.stop();
    bot.clearControlStates();
  };
  async function walk(x: number, y: number, z: number, range = 1) {
    signal.throwIfAborted();
    if (![x, y, z].every(Number.isFinite)) throw Error('坐标无效');
    const timeout = setTimeout(stopPath, 30000);
    signal.addEventListener('abort', stopPath, { once: true });
    try {
      await bot.pathfinder.goto(new goals.GoalNear(Math.floor(x), Math.floor(y), Math.floor(z), range));
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stopPath);
    }
    signal.throwIfAborted();
  }
  async function dig(b: any) {
    if (!b) throw Error('没有找到目标方块');
    if (bot.entity.position.distanceTo(b.position) > 4)
      await walk(b.position.x, b.position.y, b.position.z, 2);
    signal.throwIfAborted();
    if (!bot.canDigBlock(b)) throw Error('无法挖掘目标');
    await bot.dig(b);
  }
  async function act(op: string, a: Fields, depth = 0): Promise<unknown> {
    signal.throwIfAborted();
    if (depth > 3) throw Error('技能嵌套过深');
    const p = bot.entity.position,
      pos = p.floored(),
      state = book();
    switch (op) {
      case 'set_goal':
        state.goal = String(a.current);
        state.next = String(a.next || '');
        writeJson(file, state);
        return { goal: state.goal, next: state.next };
      case 'remember_place': {
        if (!a.name) throw Error('地标需要名称');
        state.places = [
          ...state.places.filter((l: Fields) => l.name !== a.name),
          { name: a.name, x: pos.x, y: pos.y, z: pos.z },
        ].slice(-100);
        writeJson(file, state);
        break;
      }
      case 'save_skill': {
        if (
          !a.name ||
          !Array.isArray(a.steps) ||
          a.steps.length > 32 ||
          a.steps.some((s: Fields) => ['run_skill', 'save_skill', 'routine'].includes(s.tool))
        )
          throw Error('技能步骤无效');
        state.skills = [
          ...state.skills.filter((s: Fields) => s.name !== a.name),
          { name: a.name, steps: a.steps, description: a.description, keywords: a.keywords },
        ].slice(-60);
        writeJson(file, state);
        break;
      }
      case 'run_skill': {
        const skill = state.skills.find((s: Fields) => s.name === a.name);
        if (!skill) throw Error('未找到技能');
        for (const step of skill.steps) {
          if (step.tool === 'end_turn') break;
          await act(step.tool, step.arguments || step, depth + 1);
        }
        break;
      }
      case 'goto':
        await walk(Number(a.x), Number(a.y ?? p.y), Number(a.z));
        break;
      case 'look':
        await bot.look((-Number(a.yaw || 0) * Math.PI) / 180, (-Number(a.pitch || 0) * Math.PI) / 180, true);
        break;
      case 'say':
        bot.chat(String(a.text || a.arg));
        break;
      case 'scan': {
        const near = bot.findBlocks({
          matching: (b: Fields) => /(_ore|_log|chest|furnace|crafting_table)$/.test(b.name),
          maxDistance: 28,
          count: 40,
        });
        return {
          resources: near.map((v: Fields) => ({ name: bot.blockAt(v)?.name, x: v.x, y: v.y, z: v.z })),
          entities: Object.values<Fields>(bot.entities)
            .filter((e) => e.position && p.distanceTo(e.position) < 25)
            .map((e) => ({ name: e.username || e.name, pos: e.position })),
          places: state.places,
          goal: state.goal,
          skills: state.skills.map((s: Fields) => s.name),
        };
      }
      case 'explore_direction': {
        const dir = directions[a.direction];
        if (!dir) throw Error('方向无效');
        await walk(p.x + dir[0] * 24, p.y, p.z + dir[2] * 24, 3);
        break;
      }
      case 'dig_target':
        await dig(block(String(a.target), 28));
        break;
      case 'dig_stairs': {
        const dir = directions[a.direction];
        if (!dir) throw Error('方向无效');
        for (let n = 0; n < count(a.steps, 8, 4); n++) {
          const step = bot.entity.position.floored().offset(dir[0], -1, dir[2]);
          const below = bot.blockAt(step.offset(0, -1, 0));
          if (!below || below.boundingBox !== 'block' || /lava|magma/.test(below.name))
            throw Error('台阶下方无安全落脚点');
          for (let h = 2; h >= 0; h--) {
            const target = bot.blockAt(step.offset(0, h, 0));
            if (!target || /lava|water/.test(target.name)) throw Error('前方有流体');
            if (target.boundingBox === 'block') await dig(target);
          }
          await walk(step.x, step.y, step.z, 0);
        }
        break;
      }
      case 'equip':
        await bot.equip(item(a.item) || fail('背包缺少物品'), 'hand');
        break;
      case 'eat': {
        const food = bot.inventory.items().find((i: Fields) => bot.registry.foodsByName?.[i.name]);
        if (!food) throw Error('没有食物');
        await bot.equip(food, 'hand');
        await bot.consume();
        break;
      }
      case 'attack': {
        const target = bot.nearestEntity(
          (e: Fields) =>
            !e.username &&
            (a.target === 'hostile'
              ? /hostile|mob/.test(e.type) && /zombie|skeleton|spider|creeper|slime|witch/.test(e.name)
              : e.name === a.target) &&
            p.distanceTo(e.position) < 12,
        );
        if (!target) throw Error('没有找到生物');
        if (p.distanceTo(target.position) > 3)
          await walk(target.position.x, target.position.y, target.position.z, 2);
        await bot.attack(target);
        break;
      }
      case 'check_recipes':
      case 'craft': {
        const table = block('crafting_table', 5),
          obj = bot.registry.itemsByName[a.item];
        if (op === 'check_recipes' && !a.item)
          return Object.values<Fields>(bot.registry.itemsByName)
            .filter((i) => bot.recipesFor(i.id, null, 1, table).length)
            .slice(0, 50)
            .map((i) => i.name);
        if (!obj) throw Error('物品名称无效');
        const recipes = bot.recipesFor(obj.id, null, 1, table);
        if (op === 'check_recipes') return recipes;
        if (!recipes.length) throw Error('材料不足或附近没有工作台');
        await bot.craft(recipes[0], count(a.count, 64), table);
        break;
      }
      case 'place': {
        const target = point(Number(a.x), Number(a.y ?? pos.y), Number(a.z)).floored();
        const below = bot.blockAt(target.offset(0, -1, 0));
        if (!below) throw Error('缺少支撑方块');
        await bot.equip(item(a.block) || fail('缺少方块'), 'hand');
        await bot.placeBlock(below, point(0, 1, 0));
        break;
      }
      case 'chest': {
        const obj = block('chest') || block('trapped_chest');
        if (!obj) throw Error('附近没有箱子');
        const chest = await bot.openContainer(obj);
        try {
          if (a.op === 'list' || a.op === 'peek')
            return chest.containerItems().map((i: Fields) => ({ name: i.name, count: i.count }));
          if (!['deposit', 'withdraw', 'put', 'take', 'store'].includes(a.op)) throw Error('未知箱子操作');
          const putting = ['deposit', 'put', 'store'].includes(a.op),
            stack = putting ? item(a.item) : chest.containerItems().find((i: Fields) => i.name === a.item);
          if (!stack) throw Error('没有该物品');
          await chest[putting ? 'deposit' : 'withdraw'](
            stack.type,
            null,
            Math.min(stack.count, count(a.count, 2304, stack.count)),
          );
        } finally {
          chest.close();
        }
        break;
      }
      case 'furnace': {
        const obj = block('furnace') || block('blast_furnace') || block('smoker');
        if (!obj) throw Error('附近没有熔炉');
        const f = await bot.openFurnace(obj);
        try {
          if (a.op === 'peek') return { input: f.inputItem(), fuel: f.fuelItem(), output: f.outputItem() };
          if (a.op === 'take') {
            if (f.outputItem()) await f.takeOutput();
          } else if (a.op === 'smelt') {
            const input = item(a.item) || fail('缺少原料'),
              fuel = item(a.fuel || 'oak_log') || fail('缺少燃料');
            await f.putFuel(fuel.type, null, 1);
            await f.putInput(input.type, null, input.count);
          } else throw Error('未知熔炉操作');
        } finally {
          f.close();
        }
        break;
      }
      case 'up': {
        const stack = bot.inventory
          .items()
          .find((i: Fields) => ['cobblestone', 'dirt', 'stone'].includes(i.name));
        if (!stack) throw Error('没有垫脚方块');
        await bot.equip(stack, 'hand');
        for (let n = 0; n < Math.min(stack.count, count(a.count, 20)); n++) {
          signal.throwIfAborted();
          const base = bot.blockAt(bot.entity.position.floored().offset(0, -1, 0));
          bot.setControlState('jump', true);
          try {
            await sleep(300, undefined, { signal });
            await bot.placeBlock(base, point(0, 1, 0));
          } finally {
            bot.setControlState('jump', false);
          }
        }
        break;
      }
      case 'routine':
        return routine(String(a.name), a.params || {});
      default:
        throw Error('未知 Minecraft 动作: ' + op);
    }
    return { ok: true };
  }
  async function routine(name: string, params: Fields): Promise<unknown> {
    const names = [
      'gather',
      'gear_up',
      'smelt_ores',
      'find_ores',
      'store_all',
      'go_home',
      'escort_owner',
      'explore_new_area',
      'make_flat',
      'progress_survival',
    ];
    switch (name) {
      case 'list':
        return names;
      case 'go_home': {
        const p = book().places.find((l: Fields) => l.name === (params.name || '家')) || bot.spawnPoint;
        if (!p) throw Error('尚未记录家');
        return act('goto', p);
      }
      case 'escort_owner': {
        const player = bot.players[params.name || params.owner]?.entity;
        if (!player) throw Error('附近找不到指定玩家');
        bot.pathfinder.setGoal(new goals.GoalFollow(player, 3), true);
        break;
      }
      case 'explore_new_area':
        return act('explore_direction', {
          direction: params.direction || Object.keys(directions)[Math.floor(Math.random() * 4)],
        });
      case 'gear_up': {
        for (const [dest, part] of [
          ['head', 'helmet'],
          ['torso', 'chestplate'],
          ['legs', 'leggings'],
          ['feet', 'boots'],
        ]) {
          const gear = bot.inventory.items().find((i: Fields) => i.name.endsWith('_' + part));
          if (gear) await bot.equip(gear, dest);
        }
        break;
      }
      case 'gather':
      case 'find_ores': {
        const wanted = String(params.ore || params.material || (name === 'find_ores' ? 'iron_ore' : 'wood'));
        for (let i = 0; i < count(params.n, 64, 4); i++) {
          signal.throwIfAborted();
          const b = bot.findBlock({
            matching: (b: Fields) =>
              wanted === 'wood'
                ? b.name.endsWith('_log')
                : b.name === wanted || b.name === 'deepslate_' + wanted,
            maxDistance: 32,
          });
          if (!b && name === 'find_ores') {
            await act('dig_stairs', { direction: params.direction || 'north', steps: 2 });
            const ore = block(wanted, 20) || block('deepslate_' + wanted, 20);
            if (!ore) throw Error('台阶前方尚未发现目标矿，重新勘察后继续');
            await dig(ore);
            continue;
          }
          await dig(b);
        }
        break;
      }
      case 'store_all':
        for (const i of bot.inventory
          .items()
          .filter((i: Fields) => !/(pickaxe|sword|axe|bread|torch|shield|cooked)/.test(i.name)))
          await act('chest', { op: 'put', item: i.name });
        break;
      case 'smelt_ores': {
        const i = bot.inventory.items().find((i: Fields) => /^(raw_|.*_ore$)/.test(i.name));
        if (!i) throw Error('没有可烧炼矿物');
        return act('furnace', { op: 'smelt', item: i.name, fuel: params.fuel || 'coal' });
      }
      case 'make_flat': {
        const p = bot.entity.position.floored();
        for (let x = -1; x <= 1; x++)
          for (let z = -1; z <= 1; z++) {
            const b = bot.blockAt(p.offset(x, 0, z));
            if (b && ['dirt', 'grass_block', 'stone', 'sand', 'gravel'].includes(b.name)) await dig(b);
          }
        break;
      }
      case 'progress_survival': {
        if (!bot.inventory.items().some((i: Fields) => i.name.endsWith('_log')))
          return routine('gather', { material: 'wood', n: 3 });
        if (!item('crafting_table')) {
          const log = bot.inventory.items().find((i: Fields) => i.name.endsWith('_log'));
          await act('craft', { item: log.name.replace('_log', '_planks') });
          return act('craft', { item: 'crafting_table' });
        }
        return routine('gear_up', {});
      }
      default:
        throw Error('未知生存流程: ' + name);
    }
    return { ok: true };
  }
  return { act, book };
}
