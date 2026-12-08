import { survival, turn } from './mc-survival.ts';
import { isPluginOwner } from './owner.ts';
import { settings, type Fields } from '../storage.ts';
import { type Factory } from './contract.ts';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
export function minecraft(autonomous: boolean): Factory {
  return (ctx) => {
    let ctl = new AbortController(),
      skills: ReturnType<typeof survival> | undefined;
    let bot: any,
      observe: NodeJS.Timeout,
      retry: NodeJS.Timeout,
      active = false,
      attempt = 0,
      ready = false,
      busy = false,
      epoch = 0,
      goals: any;
    const emit = (event: string, params: Fields = {}) =>
      ctx.publish({ type: 'world', domain: 'game', event, ...params });
    function inspect() {
      if (!bot?.entity) throw Error('Minecraft 未连接');
      return {
        position: bot.entity.position,
        health: bot.health,
        food: bot.food,
        oxygen: bot.oxygenLevel,
        time: bot.time?.timeOfDay,
        inventory: bot.inventory.items().map((i: Fields) => ({ name: i.name, count: i.count })),
        players: Object.keys(bot.players || {}),
      };
    }
    async function act(op: string, args: Fields = {}) {
      if (!ready) throw Error('Minecraft 未连接');
      const arg = String(args.arg || ''),
        pos = bot.entity.position;
      if (op === 'scan') return inspect();
      if (op === 'say') bot.chat(arg);
      else if (op === 'goto') {
        const pts = arg.trim().split(/\s+/).map(Number);
        if (pts.length !== 3 || !pts.every(Number.isFinite)) throw Error('goto 需要 x y z');
        bot.pathfinder.setGoal(new goals.GoalNear(pts[0], pts[1], pts[2], 1));
      } else if (op === 'dig') {
        const block = arg
          ? bot.findBlock({ matching: (b: Fields) => b.name === arg, maxDistance: 5 })
          : bot.blockAtCursor(5);
        if (!block || !bot.canDigBlock(block)) throw Error('当前无法挖掘');
        await bot.dig(block);
      } else if (op === 'attack') {
        const entity = bot.nearestEntity(
          (e: Fields) =>
            e !== bot.entity &&
            !e.username &&
            e.position.distanceTo(pos) <= 4 &&
            (arg ? e.name === arg : e.type === 'hostile'),
        );
        if (!entity) throw Error('附近没有符合条件的生物');
        bot.attack(entity);
      } else if (op === 'stop') {
        bot.pathfinder.stop();
        bot.clearControlStates();
      } else throw Error('未知 Minecraft 动作');
      emit('action', { action: op, arg });
      return { ok: true };
    }
    async function tick() {
      if (!ready || busy) return;
      const revision = epoch;
      const state = inspect();
      emit('world_state', { state });
      busy = true;
      try {
        if (ctx.config.auto_reflex !== false && bot.oxygenLevel < 8) {
          bot.setControlState('jump', true);
          return;
        }
        bot.setControlState('jump', false);
        if (ctx.config.auto_reflex !== false && bot.food < 16) {
          const food = bot.inventory.items().find((i: Fields) => bot.registry.foodsByName?.[i.name]);
          if (food) {
            await bot.equip(food, 'hand');
            await bot.consume();
            return;
          }
        }
        if (autonomous) {
          if (skills)
            await turn(
              {
                ...state,
                places: skills.book().places,
                skills: skills.book().skills.map((s: Fields) => s.name),
              },
              skills.act,
              ctl.signal,
              settings().MC_AGENT_MAX_TOOL_CALLS ?? 16,
              skills.book().goal || settings().MC_AGENT_LONG_GOAL || '生存并和玩家协作',
            );
        }
      } finally {
        if (revision === epoch) busy = false;
      }
    }
    function connect() {
      if (bot) return;
      const revision = ++epoch;
      ctl = new AbortController();
      const mf = require('mineflayer'),
        pf = require('mineflayer-pathfinder');
      goals = pf.goals;
      const c = ctx.config,
        s = settings();
      if (c.auth && c.auth !== 'offline') throw Error('当前插件支持 offline 游戏登录');
      bot = mf.createBot({
        host: c.host || s.MC_BOT_HOST || '127.0.0.1',
        port: Number(c.port || s.MC_BOT_PORT || 25565),
        username: c.username || s.MC_BOT_USERNAME || 'FeiyuBot',
        auth: 'offline',
        version: !c.version || c.version === 'auto' ? false : c.version,
      });
      skills = survival(
        bot,
        goals,
        ctl.signal,
        String(c.host || s.MC_BOT_HOST || '127.0.0.1') + '_' + String(c.port || s.MC_BOT_PORT || 25565),
        ctx.worldHost?.bot,
      );
      bot.loadPlugin(pf.pathfinder);
      active = true;
      bot.once('spawn', () => {
        if (epoch !== revision) return;
        bot.pathfinder.setMovements(new pf.Movements(bot));
        ready = true;
        attempt = 0;
        emit('connected');
        clearInterval(observe);
        observe = setInterval(
          () => void tick().catch((err) => emit('error', { text: String(err) })),
          Math.max(1000, Number(c.observe_interval_ms || 22000)),
        );
      });
      bot.on('error', (err: Error) => emit('error', { text: err.message }));
      bot.on('chat', (user: string, text: string) => {
        if (c.auto_chat_relay !== false && user !== bot?.username) emit('chat', { from: user, text });
      });
      bot.once('end', () => {
        if (epoch !== revision) return;
        ++epoch;
        ctl.abort();
        clearInterval(observe);
        ready = false;
        busy = false;
        bot = undefined;
        emit('disconnected');
        if (active && ++attempt < 5) retry = setTimeout(connect, 3000);
      });
    }
    function stop() {
      ++epoch;
      ctl.abort();
      bot?.pathfinder?.stop();
      skills = undefined;
      active = false;
      ready = false;
      clearTimeout(retry);
      clearInterval(observe);
      busy = false;
      const connection = bot;
      bot = undefined;
      connection?.quit();
    }
    return {
      start() {
        if (autonomous) connect();
      },
      stop,
      status: () => ({ connected: ready, connecting: !!bot && !ready }),
      async onMessage(text, uid) {
        if (!isPluginOwner(uid)) return;
        const match = /^@mc\s+(\S+)(?:\s+([\s\S]*))?$/i.exec(text);
        if (match) {
          if (match[1] === 'connect') {
            connect();
            return true;
          }
          if (match[1] === 'disconnect') {
            stop();
            return true;
          }
          const outcome = await act(match[1], { arg: match[2] });
          if (match[1] === 'scan')
            ctx.publish({ type: 'world', domain: 'game', event: 'world_state', state: outcome });
          return true;
        }
      },
      async invoke(op, args) {
        if (op === 'connect') {
          connect();
          return { ok: true };
        }
        if (op === 'disconnect') {
          stop();
          return { ok: true };
        }
        if (skills && ready && !['stop', 'dig', 'scan', 'say', 'goto', 'attack'].includes(op))
          return skills.act(op, args);
        return act(op, args);
      },
    };
  };
}
