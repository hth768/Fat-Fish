import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  botDir,
  readJson,
  writeJson,
  readLines,
  writeAtomic,
  appendJson,
  settings,
  saveSettings,
  type Fields,
  type ApiRequest,
  type Publish,
} from './storage.ts';
import { configDefaults } from './config.ts';
import { memoryRoute } from './memory.ts';
import type { Builder } from './builder.ts';
import type { Plugins } from './plugins.ts';
import type { Worlds } from './worlds.ts';
import { minecraftCommand, registerMcObserver } from './mc-commands.ts';
import { festivalText } from '../plugins/qq_platform/src/festival.ts';
import { formatWhen } from '../plugins/qq_platform/src/reminder.ts';
import { identityCommand } from './chat-context.ts';
import { clearVectors, downloadVectorModel, vectorStats } from './vector-memory.ts';
import { isPluginOwner as isOwner } from './plugins/owner.ts';

interface Context {
  builder: Builder;
  plugins: Plugins;
  worlds?: Pick<Worlds, 'tools'>;
  session?: string;
  voiceRoom?: (action: 'start' | 'stop' | 'status') => string;
}
const phrases = [
  '记住',
  '记下',
  '重要信息',
  '我的笔记',
  '忘记',
  '清空笔记',
  '全部忘记',
  '笔记',
  '忘',
  '记',
  '提醒',
  '记事',
  '取消提醒',
  '提醒列表',
  '开启自我编程',
  '关闭自我编程',
  '自我编程权限',
  '自我编程设置',
  '提issue',
  '提需求',
  '待确认issue',
  'issue列表',
  '同意issue',
  '拒绝issue',
  '重试issue',
  'mc走',
  'mc转向',
  'mc转身',
  'mc执行',
  'mc命令',
  'mc使用',
  'mc用',
  'mc吃',
  'mc开箱',
  'mc开门',
  'mc交互',
  'mc箱子',
  'mc容器',
  'mc转移',
  'mc造',
  'mc合成',
  'mc急停',
  'mc停',
  'mc状态',
  'mc周围',
  'mc附近',
  'mc看',
  'mc自动状态',
  'mc代理状态',
  'mc自动',
  'mc自己玩',
  'mc托管',
  'mc停止自动',
  'mc停下',
  'mc别玩了',
  '看mc',
  '看我的世界',
  '别看mc',
  '教肥鱼',
  '教肥鱼娘',
  '教会肥鱼娘',
  '技巧',
  '游戏技巧',
  '我学会的',
  '忘记技巧',
  '删技巧',
  '不要这个技巧',
  '地标',
  '去过的地方',
  '探索',
  '探索状态',
  '资源',
  '资源地图',
  '记地标',
  '记地点',
  '反思',
  '人格',
  '心情',
  '好感',
  '节日',
  '作息',
  '大脑',
  '核心大脑',
  '插件',
  '直播',
  'b站看',
  'b站学',
  '电脑状态',
  'pvz状态',
  '向量',
  '当前目标',
  '目标',
  'mc目标',
  '主动说话',
  '主动闲聊',
  'mc闲聊',
  '发空间',
  '语音对讲状态',
  '语音对讲关',
  '语音对讲',
  '开语音',
].sort((a, b) => b.length - a.length);
const modes = ['plan', 'default', 'acceptEdits', 'full', 'bypassPermissions'];

const protectedCommand =
  /自我编程|issue|^提需求$|^mc|^看mc$|^看我的世界$|^别看mc$|^直播$|^记地|^发空间$|^主动(说话|闲聊)$|^语音对讲|^开语音$/;

function request(bot: string, path: string, body?: Fields, query?: Fields): ApiRequest {
  return { method: body ? 'POST' : 'GET', path, body: body || {}, query: new URLSearchParams(query), bot };
}

async function selfCoding(name: string, arg: string, bot: string, builder: Builder) {
  const s = { ...configDefaults, ...settings() };
  if (name === '开启自我编程' || name === '关闭自我编程' || name === '自我编程权限') {
    if (arg && !modes.includes(arg)) return '可用权限档：' + modes.join(' / ');
    if (name === '自我编程权限' && !arg) return '当前权限档：' + s.BOT_SELF_CODING_PERM;
    const patch: Fields = {};
    if (name !== '自我编程权限') patch.BOT_SELF_CODING_ENABLED = name === '开启自我编程';
    if (arg) patch.BOT_SELF_CODING_PERM = arg;
    saveSettings(patch);
    return (
      '自我编程' +
      ((patch.BOT_SELF_CODING_ENABLED ?? s.BOT_SELF_CODING_ENABLED) ? '已开启' : '已关闭') +
      '，权限档 ' +
      (patch.BOT_SELF_CODING_PERM ?? s.BOT_SELF_CODING_PERM)
    );
  }
  if (name === '自我编程设置') {
    const patch: Fields = {};
    for (const match of arg.matchAll(
      /(issue自动|自动执行|自动装载|自动启动)\s*[:：=]?\s*(开|关|是|否|on|off)/gi,
    )) {
      const field = /装载|启动/.test(match[1]) ? 'BOT_SELF_CODING_AUTO_LOAD' : 'BOT_SELF_CODING_ISSUE_AUTO';
      patch[field] = ['开', '是', 'on'].includes(match[2].toLowerCase());
    }
    if (arg && !Object.keys(patch).length) return '格式：/自我编程设置 自动执行 开 自动装载 关';
    if (Object.keys(patch).length) saveSettings(patch);
    return (
      'Issue 自动执行 ' +
      ((patch.BOT_SELF_CODING_ISSUE_AUTO ?? s.BOT_SELF_CODING_ISSUE_AUTO) ? '开' : '关') +
      '，产物自动装载 ' +
      ((patch.BOT_SELF_CODING_AUTO_LOAD ?? s.BOT_SELF_CODING_AUTO_LOAD) ? '开' : '关')
    );
  }
  if (name === '提issue' || name === '提需求') {
    if (!s.BOT_SELF_CODING_ENABLED) return '请先 /开启自我编程';
    if (!arg) return '格式：/提issue <需求>';
    const issue = builder.fileIssue(arg);
    return '已提 Issue ' + issue.issue_id + (issue.auto ? '，构建中' : '，等待批准');
  }
  if (name === 'issue列表' || name === '待确认issue') {
    const data = (await builder.route(
      request(bot, '/api/self_coding/issues', undefined, name === '待确认issue' ? { state: 'pending' } : {}),
    )) as Fields;
    return (
      data.issues.map((i: Fields) => i.id + ' [' + i.state + '] ' + i.title).join('\n') ||
      '没有符合条件的 Issue'
    );
  }
  if (['同意issue', '拒绝issue', '重试issue'].includes(name)) {
    if (!arg) return '请填写 Issue ID';
    const op = name === '同意issue' ? 'approve' : name === '拒绝issue' ? 'reject' : 'retry';
    const result = (await builder.route(request(bot, '/api/self_coding/' + op, { id: arg }))) as Fields;
    return result.ok ? (op === 'reject' ? '已拒绝 ' : '已派给构建助手 ') + arg : result.error;
  }
}

const pathOfReminders = (bot: string) => join(botDir(bot), 'reminders.json');
const timestampMs = (t: number) => (t < 1e12 ? t * 1000 : t);
export function startReminders(bot: string, publish: Publish) {
  const path = pathOfReminders(bot);
  const unregisterMc = registerMcObserver(bot, publish);
  const tick = () => {
    if (settings().REMINDER_ENABLED === false) return;
    const items = readJson<Fields[]>(path, []),
      now = Date.now();
    const due = items.filter((r) => !r.done && timestampMs(r.when) <= now);
    if (!due.length) return;
    for (const r of due) {
      r.done = true;
      r.doneAt = now / 1000;
    }
    writeJson(path, items);
    for (const r of due)
      publish({ type: 'message', role: 'assistant', text: '⏰ 提醒：' + r.text, bot_id: bot });
  };
  const poll = () => {
    try {
      tick();
    } catch (err) {
      publish({ type: 'error', bot_id: bot, text: '提醒读取失败 ' + String(err) });
    }
  };
  poll();
  const timer = setInterval(poll, 1000);
  timer.unref();
  return () => {
    clearInterval(timer);
    unregisterMc();
  };
}
function reminder(bot: string, uid: string, cmd: string, arg: string) {
  const path = pathOfReminders(bot),
    items = readJson<Fields[]>(path, []);
  if (cmd === '取消提醒' || /^(取消|删除|cancel)/i.test(arg)) {
    const id = arg.replace(/^(取消|删除|cancel)[:：\s]*/i, '');
    const keep = items.filter((r) => r.id !== id);
    if (keep.length === items.length) return '找不到提醒 ' + id;
    writeJson(path, keep);
    return '已取消 ' + id;
  }
  if (cmd === '提醒列表' || /^(列表|list|全部)?$/i.test(arg))
    return (
      items
        .filter((r) => !r.done)
        .sort((a, b) => a.when - b.when)
        .map((r) => r.id + ' ' + formatWhen(timestampMs(r.when)) + ' ' + r.text)
        .join('\n') || '没有待提醒事项'
    );
  const relative =
    /^(?:in\s*)?(\d+)\s*(分钟|小时|天|秒|minutes?|mins?|hours?|days?|[mhd])(?:以后|之后|后)?\s+(.+)$/is.exec(
      arg,
    );
  const clock = /^(今天|明天|后天)?\s*(\d{1,2})\s*[:：点时]\s*(\d{0,2})分?\s+(.+)$/s.exec(arg);
  const absolute = /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.+)$/s.exec(arg);
  let ms: number, text: string;
  if (relative) {
    const [, n, unit, content] = relative;
    ms =
      Date.now() +
      Number(n) *
        (/^(分|m)/i.test(unit) ? 60000 : /^(小|h)/i.test(unit) ? 3600000 : unit === '秒' ? 1000 : 86400000);
    text = content;
  } else if (clock && +clock[2] < 24 && +clock[3] < 60) {
    const d = new Date(),
      offset = clock[1] === '后天' ? 2 : clock[1] === '明天' ? 1 : 0;
    d.setDate(d.getDate() + offset);
    d.setHours(+clock[2], +clock[3], 0, 0);
    if (d.getTime() <= Date.now() && !offset) d.setDate(d.getDate() + 1);
    ms = d.getTime();
    text = clock[4];
  } else if (absolute && Number.isFinite(Date.parse(absolute[1]))) {
    ms = Date.parse(absolute[1]);
    text = absolute[2];
  } else return '格式：/提醒 明天9点 开会 或 /提醒 30分钟后 喝水';
  const id = 'rm' + randomUUID().slice(0, 8);
  items.push({
    id,
    text: text.slice(0, 300),
    when: ms / 1000,
    createdAt: Date.now() / 1000,
    channel_type: 'private',
    channel_id: uid,
    done: false,
  });
  writeJson(path, items);
  return '已设提醒 ' + id + ' ' + formatWhen(ms) + ' ' + text;
}

function notebook(cmd: string, arg: string, bot: string) {
  const path = join(botDir(bot), 'notebook.jsonl'),
    notes = readLines<Fields>(path);
  if (cmd === '记') {
    if (!arg) return '格式：/记 <内容>';
    const text = arg.slice(0, 2000),
      found = notes.slice(-30).find((n) => n.text === text);
    const id = found?.id || 'n_' + Date.now() + '_' + randomUUID().slice(0, 4);
    if (!found) appendJson(path, { id, text, source: 'cmd', createdAt: Date.now() / 1000 });
    return '已记笔记 #' + id;
  }
  const id = arg.replace(/^#/, '');
  if (cmd === '忘') {
    const keep = notes.filter((n) => n.id !== id);
    if (keep.length === notes.length) return '找不到笔记 ' + id;
    writeAtomic(path, keep.map((r) => JSON.stringify(r) + '\n').join(''));
    return '已删除 ' + id;
  }
  return /^(列表|全部|list)?$/i.test(arg)
    ? notes.map((n) => n.id + ' ' + n.text).join('\n') || '暂无私人笔记'
    : notes.find((n) => n.id === id)?.text || '找不到笔记 ' + id;
}
function affect(bot: string, uid: string, name: string, arg: string) {
  if (name === '好感') {
    const path = join(botDir(bot), 'affinity.json'),
      data = readJson<Fields>(path, { entries: {} }),
      entries = data.entries;
    if (['列表', '全部', '总览', '所有人'].includes(arg))
      return (
        Object.entries<Fields>(entries)
          .sort(([, a], [, b]) => b.score - a.score)
          .map(([u, e]) => u + ' ' + e.score)
          .join('\n') || '没有关系记录'
      );
    const match = /^(\d+|我|自己)\s+([+-]?\d+)(?:\s+(.*))?$/.exec(arg);
    const target = match && /^\d+$/.test(match[1]) ? match[1] : /^\d+$/.test(arg) ? arg : uid;
    const entry = Object.hasOwn(entries, target)
      ? entries[target]
      : { score: 0, name: target, note: '', lastReason: '' };
    if (match) {
      entry.score = Math.max(-100, Math.min(100, Number(entry.score) + Number(match[2])));
      entry.updatedAt = Date.now() / 1000;
      entry.lastReason = match[3] || '';
      entries[target] = entry;
      writeJson(path, data);
    }
    return target + ' 的好感度 ' + entry.score + (entry.lastReason ? '，最近原因：' + entry.lastReason : '');
  }
  const cfg = settings(),
    path = join(botDir(bot), 'emotion_data.json');
  if (['开', 'on', '关', 'off'].includes(arg)) {
    const enabled = arg === '开' || arg === 'on';
    saveSettings({ EMOTION_ENABLED: enabled });
    return '情绪感知已' + (enabled ? '开启' : '关闭');
  }
  if (cfg.EMOTION_ENABLED === false) return '情绪感知已关闭';
  const init = { mood: 0, label: null, events: [], ts: Date.now() / 1000 };
  if (['重置', '清零', '和好'].includes(arg)) {
    writeJson(path, init);
    return '心情恢复平静';
  }
  const state = readJson<Fields>(path, init);
  return (
    '当前心情：' +
    (state.label?.name ||
      (typeof state.label === 'string' && state.label) ||
      (state.mood > 0 ? '开心' : state.mood < 0 ? '低落' : '平静'))
  );
}

/** 仅用于已认证本机控制台。远程平台通过各自的插件授权。 */
export async function command(
  text: string,
  uid: string,
  bot: string,
  ctx: Context,
): Promise<string | undefined> {
  const input = text.trim();
  if (!uid || ['__proto__', 'prototype', 'constructor'].includes(uid)) return '用户标识无效';
  const identityReply = identityCommand(bot, uid, input);
  if (identityReply !== undefined) return identityReply;
  if (!input.startsWith('/')) return;
  const raw = input.slice(1),
    name = phrases.find((c) => raw.toLowerCase().startsWith(c));
  if (!name) return;
  const arg = raw
    .slice(name.length)
    .replace(/^[\s:：]+/, '')
    .trim();
  if (protectedCommand.test(name) && !isOwner(uid)) return '此命令仅限主人在本机控制台使用';
  const get = (kind: string) => memoryRoute(request(bot, '/api/memory/' + kind, undefined, { uid }));
  const action = (kind: string, op: string, data: Fields = {}) =>
    memoryRoute(request(bot, '/api/memory/action', { kind, payload: { uid, op, ...data } }));
  try {
    if (['目标', '当前目标', 'mc目标'].includes(name)) {
      const result = (await ctx.plugins.route(
        request(bot, '/api/plugins/brain', { name: 'brain_mc_mod', action: 'status' }),
      )) as Fields;
      if (!result.ok) throw Error(result.error || '无法读取游戏代理状态');
      const saved = readJson<Fields>(join(botDir(bot), 'mc_mod_goal.json'), {});
      const goal = saved.goal || settings().MC_AGENT_LONG_GOAL || '生存并完成游戏进度';
      return (
        '当前目标：' +
        goal +
        '\n下一步：' +
        (saved.next || '尚未设定') +
        '\n' +
        (result.status.running
          ? '自主运行中，已进行 ' + Number(result.status.rounds || 0) + ' 轮。'
          : '自主游戏已停止。使用 /mc自动 可以启动。')
      );
    }
    if (['发空间', '主动说话', '主动闲聊', 'mc闲聊'].includes(name)) {
      const post = name === '发空间';
      if (post && !arg) return '用法：/发空间 <动态内容>';
      if (!post && arg && !/^(group|private):\d+$/.test(arg))
        return '用法：/主动说话，可附监听会话地址，例如 private:123 或 group:456。';
      const tool = ctx.worlds?.tools().find((t) => t.name === (post ? 'qq_qzone' : 'qq_proactive'));
      if (!tool) return '请先为当前 Bot 启用 QQ 平台插件。';
      const args = post
        ? { action: 'post', content: arg }
        : { action: 'trigger', ...(arg ? { address: arg } : {}) };
      const result = await tool.handler(args, {
        role: 'main',
        round: 0,
        callId: randomUUID(),
        signal: AbortSignal.timeout(60000),
        log: console,
      });
      return typeof result === 'string' ? result : JSON.stringify(result);
    }
    if (name.startsWith('语音对讲') || name === '开语音') {
      if (uid !== 'app_owner') return '免提语音只能由本机桌面主人操作。';
      if (arg.startsWith('朗读')) {
        const spoken = arg.slice(2).trim();
        if (!spoken) return '用法：/语音对讲 朗读 <文本>';
        if (!ctx.plugins.activeNames().includes('vox_tts'))
          return '请先在插件页为当前 Bot 启用语音合成插件。';
        await ctx.plugins.invoke('vox_tts', 'tts', { text: spoken, session: ctx.session });
        return '语音已合成，可以在聊天中播放。';
      }
      const voiceActions = new Map<string, 'start' | 'stop' | 'status'>([
        ['', 'start'],
        ['开', 'start'],
        ['关', 'stop'],
        ['状态', 'status'],
      ]);
      const mode = voiceActions.get(name.startsWith('语音对讲') ? name.slice(4) || arg : arg);
      if (!mode) return '用法：/语音对讲 开、/语音对讲 关、/语音对讲 状态 或 /语音对讲 朗读 <文本>';
      if (ctx.voiceRoom) return ctx.voiceRoom(mode);
      const asr =
        settings().ENABLE_VOICE_ASR === false ? '已关闭' : '已启用，首次使用需在设置中下载 SenseVoice 模型';
      const tts = ctx.plugins.activeNames().includes('vox_tts')
        ? '已启用，可发送 /语音对讲 朗读 <文本>'
        : '未运行，可在插件页开启';
      return (
        '录音转写：' +
        asr +
        '。语音合成：' +
        tts +
        '。\n点击聊天输入框旁的麦克风开始录音，再点一次停止，然后发送。'
      );
    }
    if (name.includes('自我编程') || name.includes('issue') || name === '提需求')
      return await selfCoding(name, arg, bot, ctx.builder);
    if (
      name.startsWith('mc') ||
      [
        '教肥鱼',
        '教肥鱼娘',
        '教会肥鱼娘',
        '技巧',
        '游戏技巧',
        '我学会的',
        '忘记技巧',
        '删技巧',
        '不要这个技巧',
        '地标',
        '去过的地方',
        '探索',
        '探索状态',
        '资源',
        '资源地图',
        '记地标',
        '记地点',
        '看mc',
        '看我的世界',
        '别看mc',
      ].includes(name)
    )
      return await minecraftCommand(name, arg, bot, ctx.plugins);
    switch (name) {
      case '向量': {
        if (!settings().ENABLE_VECTOR_MEMORY) return '向量记忆已关闭，可在记忆设置中启用语义检索。';
        if (/^(清|清空|清除)$/.test(arg)) {
          clearVectors(bot, uid);
          return '已清空你的向量记忆。';
        }
        if (/^(状态|统计)$/.test(arg)) {
          const s = vectorStats(bot);
          return '用户数：' + s.user_count + '\n总向量数：' + s.total_vectors + '\n模型：' + s.model_name;
        }
        if (arg === '下载模型') {
          if (!isOwner(uid)) return '下载向量模型需要主人权限';
          await downloadVectorModel();
          return '向量模型已就绪。';
        }
        return '用法：/向量 统计、/向量 清空、/向量 下载模型';
      }
      case '重要信息':
      case '我的笔记': {
        const notes = ((await get('notes'))?.items[uid] as Fields[]) || [];
        return (
          notes.map((n, i) => i + 1 + '. ' + n.text).join('\n') || '还没有重要信息，可用 /记住 <内容> 添加'
        );
      }
      case '记住':
      case '记下': {
        if (!arg) return '格式：/记住 内容 或 /记住 分类:内容';
        const match = /^([^:：]+)[:：](.+)$/s.exec(arg);
        const result = await action('notes', 'add', {
          category: match?.[1].trim() || '',
          text: match?.[2].trim() || arg,
        });
        return result?.ok ? '已记住：' + (match?.[2] || arg) : '这条已经记过了';
      }
      case '忘记':
      case '全部忘记':
      case '清空笔记': {
        if (name === '忘记' && !arg) return '格式：/忘记 <序号或关键词>';
        const result = await action(
          'notes',
          name === '忘记' ? 'delete' : 'clear',
          /^\d+$/.test(arg) ? { index: +arg } : { keyword: arg },
        );
        return '已删除 ' + (result?.removed || 0) + ' 条重要信息';
      }
      case '笔记':
      case '记':
      case '忘':
        return notebook(name, arg, bot);
      case '提醒':
      case '取消提醒':
      case '记事':
      case '提醒列表':
        return reminder(bot, uid, name, arg);
      case '节日':
        return (
          festivalText(settings().CORTICO_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone) ||
          '今天没有特别节日'
        );
      case '好感':
      case '心情':
        return affect(bot, uid, name, arg);
      case '人格':
      case '反思': {
        const k = name === '人格' ? 'persona' : 'reflection';
        if (/^(清|清空|清除)$/.test(arg)) {
          await action(k, 'clear');
          return '已清理' + name + '记忆';
        }
        const r = (await get(k))!;
        return JSON.stringify(arg === '统计' || arg === '状态' ? r.stats || r.items : r.items, null, 2);
      }
      case '作息': {
        const cfg = settings();
        if (!cfg.ROUTINE_ENABLED) return '作息功能未开启';
        return (
          '睡眠 ' +
          (cfg.ROUTINE_SLEEP_START || '23:00') +
          '–' +
          (cfg.ROUTINE_SLEEP_END || '07:30') +
          '，午休 ' +
          (cfg.ROUTINE_LAZY_START || '12:00') +
          '–' +
          (cfg.ROUTINE_LAZY_END || '14:00')
        );
      }
      case '插件':
      case '大脑':
      case '核心大脑':
      case '电脑状态':
      case 'pvz状态':
      case '直播': {
        const list = (await ctx.plugins.route(request(bot, '/api/plugins'))) as Fields;
        let items: Fields[] = list.items;
        if (name === '直播') {
          if (arg === '开播' || arg === '关播')
            return JSON.stringify(
              await ctx.plugins.invoke('bilibili_platform', arg === '开播' ? 'start' : 'stop'),
            );
          items = items.filter((p) => p.name === 'bilibili_platform');
        } else if (name === '电脑状态' || name === 'pvz状态')
          items = items.filter((p) => p.name === (name === '电脑状态' ? 'brain_pc' : 'brain_pvz'));
        else if (name !== '插件') items = items.filter((p) => p.kind === 'brain');
        if (/^(check|校验)$/i.test(arg))
          return (
            items
              .flatMap((p) =>
                [...(p.manifest_errors || []), ...(p.missing_deps || [])].map((e) => p.name + ' ' + e),
              )
              .join('\n') || '清单与依赖校验通过'
          );
        return (
          items.map((p) => p.title + ' (' + p.name + ') ' + (p.running ? '运行中' : '未运行')).join('\n') ||
          '没有已登记的项目'
        );
      }
      case 'b站看':
      case 'b站学': {
        const bv = arg.match(/BV[\da-zA-Z]{10}/i)?.[0];
        if (!bv) return '格式：/b站看 <BV号或视频链接>';
        const { video } = await import('./plugins/bilibili.ts');
        const { complete } = await import('./providers.ts');
        const info = await video(bv, AbortSignal.timeout(30000));
        const msg = await complete([
          { role: 'system', content: '提炼视频资料中的知识和事实。' },
          { role: 'user', content: info.text },
        ]);
        const summary = String(msg.content);
        await action('knowledge', 'add', {
          topic: info.title,
          facts: [summary],
          sources: ['https://www.bilibili.com/video/' + bv],
        });
        return '《' + info.title + '》\n' + summary;
      }
    }
  } catch (err) {
    return '操作失败：' + (err as Error).message;
  }
}
