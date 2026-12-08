import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { botDir, readJson, writeJson, settings, type ApiRequest, type Fields } from './storage.ts';
import { history, historyUsers, importHistory } from './history.ts';
import { complete } from './providers.ts';
import { configDefaults } from './config.ts';

export { history };
const files = {
  profiles: 'user_profiles.json',
  notes: 'important_notes.json',
  persona: 'persona_data.json',
  reflection: 'reflection_data.json',
  knowledge: 'knowledge_base.json',
  sessions: 'memory_data.json',
} as const;
type Part = keyof typeof files;
const empty = {
  profiles: {},
  notes: {},
  persona: { personas: {}, global_style: '' },
  reflection: { reflections: [], interaction_rules: [], stats: {} },
  knowledge: [],
  sessions: { store: {}, summary: {}, topic: {} },
};
const validKey = (s: string) => !['__proto__', 'prototype', 'constructor'].includes(s);
function ensureKey(s: string) {
  if (!s || !validKey(s)) throw new Error('无效的用户标识');
  return s;
}
const isRecord = (v: unknown): v is Fields => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const norm = (s: unknown) => String(s).replace(/\s+/g, '').toLowerCase();
const labels = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((s) => String(s).trim()).filter(Boolean) : [];
const now = () => new Date().toLocaleString('sv-SE');
const limitOf = (raw: unknown, n: number) =>
  Number.isFinite(Number(raw ?? n)) ? Math.max(1, Math.min(10_000, Math.trunc(Number(raw ?? n)))) : n;
function unique<T>(values: T[], key: (v: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((v) => {
    const id = key(v);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
function read(bot: string, k: Part): any {
  const dir = botDir(bot);
  const path = join(dir, files[k]);
  const result = readJson<any>(path, structuredClone(empty[k]));
  if (k === 'sessions' && result._fatFishSessionVersion === 1) {
    delete result._fatFishSessionVersion;
    return result;
  }
  if (k === 'sessions' && existsSync(dir)) {
    // The old SessionManager wrote per-conversation files. Fill missing users from the latest session.
    const paths = readdirSync(dir)
      .filter((f) => /^memory_session_.*\.json$/.test(f))
      .map((f) => join(dir, f));
    for (const key of ['store', 'summary', 'topic']) result[key] ||= {};
    const byDate = paths
      .map((p) => ({ path: p, mtime: statSync(p).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const { path: p } of byDate) {
      const legacy = readJson<Fields>(p, {});
      for (const key of ['store', 'summary', 'topic']) {
        for (const [uid, value] of Object.entries(legacy[key] || {})) {
          if (validKey(uid) && !Object.hasOwn(result[key], uid)) result[key][uid] = value;
        }
      }
    }
  }
  return result;
}
function save(bot: string, k: Part, v: unknown) {
  writeJson(
    join(botDir(bot), files[k]),
    k === 'sessions' ? { ...(v as Fields), _fatFishSessionVersion: 1 } : v
  );
}

function sessionKey(s: Fields, uid: string) {
  return (
    ['user:' + uid, uid].find((key) =>
      ['store', 'summary', 'topic'].some((field) => Object.hasOwn(s[field] || {}, key))
    ) || 'user:' + uid
  );
}
export interface SessionState {
  turns: Fields[];
  summary: string;
  topic: string;
}
function sessionView(data: Fields, key: string): SessionState {
  return { turns: data.store[key] || [], summary: data.summary[key] || '', topic: data.topic[key] || '' };
}
export function readSession(bot: string, uid: string): SessionState {
  const data = read(bot, 'sessions');
  return sessionView(data, sessionKey(data, ensureKey(uid)));
}
export function updateSession(bot: string, uid: string, change: (session: SessionState) => void) {
  const data = read(bot, 'sessions'),
    key = sessionKey(data, ensureKey(uid));
  const session = sessionView(data, key);
  change(session);
  data.store[key] = session.turns;
  data.summary[key] = session.summary;
  data.topic[key] = session.topic;
  save(bot, 'sessions', data);
}
export function recentTurns(bot: string, uid: string, limit: number): Fields[] {
  const s = read(bot, 'sessions');
  return (s.store[sessionKey(s, uid)] || []).slice(-limit);
}
export function appendHistory(bot: string, uid: string, role: string, text: string): void {
  ensureKey(uid);
  const cfg = { ...configDefaults, ...settings() };
  if (cfg.ENABLE_FULL_HISTORY !== false) {
    importHistory(
      bot,
      uid,
      [{ role, content: text, time: now(), timestamp: Date.now() / 1000, message_type: 'private' }],
      false
    );
  }
  if (cfg.ENABLE_MEMORY !== false) {
    const s = read(bot, 'sessions');
    const key = sessionKey(s, uid);
    s.store[key] = [...(s.store[key] || []), { role, content: text }].slice(-limitOf(cfg.MAX_HISTORY, 30));
    save(bot, 'sessions', s);
  }
}
export function memoryPrompt(bot: string, uid: string): string {
  const cfg = { ...configDefaults, ...settings() };
  const s = read(bot, 'sessions');
  const p = read(bot, 'persona');
  const profile = read(bot, 'profiles')[uid]?.facts || [];
  const notes: Fields[] = read(bot, 'notes')[uid] || [];
  const chunks = [
    cfg.ENABLE_SUMMARY && s.summary[sessionKey(s, uid)] && '之前的对话摘要：' + s.summary[sessionKey(s, uid)],
    cfg.ENABLE_PROFILE && profile.length && '用户档案：' + profile.join('；'),
    notes.length &&
      '重要事项：' +
        notes
          .slice(-10)
          .map((n) => n.text)
          .join('；'),
    p.global_style,
    p.personas?.[uid]?.style,
    ...(p.personas?.[uid]?.traits || []),
  ];
  return chunks.filter(Boolean).join('\n');
}

function addNotes(bot: string, uid: string, texts: string[], category: string) {
  ensureKey(uid);
  const notes = read(bot, 'notes');
  const list: Fields[] = notes[uid] || [];
  const known = new Set(list.map((n) => n.text));
  let added = 0;
  for (const raw of texts) {
    const text = raw.trim();
    if (!text || known.has(text)) continue;
    known.add(text);
    list.push({ text, category, time: now() });
    added++;
  }
  if (added) {
    notes[uid] = list.slice(-limitOf(settings().IMPORTANT_NOTES_MAX, 200));
    save(bot, 'notes', notes);
  }
  return added;
}
function mergeKnowledge(entries: Fields[], data: Fields) {
  const topic = String(data.topic || '').trim();
  const facts = labels(data.facts);
  if (!topic || !facts.length) throw new Error('主题和事实不能为空');
  let target = entries.find((e) => norm(e.topic) === norm(topic));
  const known = new Set(entries.flatMap((e) => labels(e.facts).map(norm)));
  const added = unique(facts, norm).filter((s) => !known.has(norm(s)));
  if (!target && added.length) {
    target = { id: randomUUID().slice(0, 8), topic, facts: [], hits: 0, learned_at: now().slice(0, 10) };
    entries.push(target);
  }
  if (target) {
    target.facts = [...(target.facts || []), ...added];
    target.keywords = unique([...(target.keywords || []), ...labels(data.keywords)], norm);
    target.sources = unique([...(target.sources || []), ...labels(data.sources)], norm);
    target.updated = now();
  }
  return { ok: true, topic, new_facts: added.length, total: entries.length };
}
function knowledgeAdd(bot: string, data: Fields) {
  const entries = read(bot, 'knowledge');
  const result = mergeKnowledge(entries, data);
  save(bot, 'knowledge', entries.slice(-limitOf(settings().KNOWLEDGE_MAX_ENTRIES, 200)));
  return result;
}
function action(bot: string, kind: string, data: Fields) {
  const uid = String(data.uid || '');
  const op = data.op;
  if (['profiles', 'notes'].includes(kind)) ensureKey(uid);
  if (kind === 'profiles') {
    const profiles = read(bot, 'profiles');
    if (op === 'save')
      profiles[uid] = { ...profiles[uid], facts: labels(data.facts), updated: Date.now() / 1000 };
    else if (op === 'delete') delete profiles[uid];
    else throw new Error('未知档案操作');
    save(bot, 'profiles', profiles);
    return { ok: true };
  }
  if (kind === 'notes') {
    if (op === 'add')
      return { ok: Boolean(addNotes(bot, uid, [String(data.text || '')], String(data.category || ''))) };
    const notes = read(bot, 'notes');
    const old: Fields[] = notes[uid] || [];
    if (op === 'clear') delete notes[uid];
    else if (op === 'delete')
      notes[uid] = old.filter((row, i) =>
        data.index != null ? i + 1 !== Number(data.index) : !data.keyword || !row.text.includes(data.keyword)
      );
    else throw new Error('未知事项操作');
    save(bot, 'notes', notes);
    const removed = old.length - (notes[uid]?.length || 0);
    return { ok: op === 'clear' || removed > 0, removed };
  }
  if (kind === 'persona' && op === 'clear') {
    const p = read(bot, 'persona');
    if (uid) delete p.personas[ensureKey(uid)];
    else p.personas = {};
    save(bot, 'persona', p);
    return { ok: true };
  }
  if (kind === 'reflection' && op === 'clear') {
    const r = read(bot, 'reflection');
    for (const k of ['reflections', 'interaction_rules'])
      r[k] = (r[k] || []).filter((e: Fields) => uid && String(e.user_id) !== uid);
    save(bot, 'reflection', r);
    return { ok: true };
  }
  if (kind === 'knowledge') {
    if (op === 'delete') {
      const key = String(data.keyword || '')
        .trim()
        .toLowerCase();
      if (!key) throw new Error('缺少关键词');
      const entries: Fields[] = read(bot, 'knowledge');
      const keep = entries.filter(
        (e) =>
          ![e.topic, ...labels(e.facts), ...labels(e.keywords)].some((s) =>
            String(s).toLowerCase().includes(key)
          )
      );
      save(bot, 'knowledge', keep);
      return { ok: keep.length < entries.length, result: { removed: entries.length - keep.length } };
    }
    if (op === 'add' || op === 'add_fact') {
      const text = String(data.content || '').trim();
      return {
        ok: true,
        result: knowledgeAdd(bot, op === 'add' ? data : { topic: text.slice(0, 30), facts: [text] }),
      };
    }
  }
  throw new Error('不支持的记忆操作 ' + kind + '/' + op);
}

function users(bot: string) {
  const ids = new Map<string, Set<string>>();
  const add = (uid: string, source: string) => {
    if (!uid) return;
    const sources = ids.get(uid) || new Set<string>();
    sources.add(source);
    ids.set(uid, sources);
  };
  for (const id of Object.keys(read(bot, 'profiles'))) add(id, '档案');
  for (const id of Object.keys(read(bot, 'notes'))) add(id, '事项');
  for (const id of Object.keys(read(bot, 'persona').personas || {})) add(id, '人格');
  for (const r of read(bot, 'reflection').reflections || []) add(r.user_id, '反思');
  for (const id of historyUsers(bot)) add(id, '历史');
  const names = settings().NAME_OVERRIDES || {};
  return [...ids.entries()]
    .sort(([a], [b]) => Number(b === 'app_owner') - Number(a === 'app_owner') || a.localeCompare(b))
    .map(([id, sources]) => ({ id, name: names[id] || '', sources: [...sources].sort() }));
}
function exportMemory(bot: string) {
  return {
    version: 1,
    exported_at: now(),
    ...Object.fromEntries((Object.keys(files) as Part[]).map((k) => [k, read(bot, k)])),
    history: Object.fromEntries(historyUsers(bot).map((uid) => [uid, history(bot, uid, Infinity)])),
  };
}
function auditKeys(data: unknown) {
  if (!data || typeof data !== 'object') return;
  for (const [key, value] of Object.entries(data)) {
    if (!validKey(key)) throw new Error('记忆文件包含无效字段');
    auditKeys(value);
  }
}

function importMemory(bot: string, obj: Fields, mode: string) {
  if (!isRecord(obj) || !['replace', 'merge'].includes(mode)) throw new Error('导入数据或模式无效');
  auditKeys(obj);
  const replace = mode === 'replace';
  const prepared = new Map<Part, any>();
  const imported: Record<string, number> = {};
  for (const k of Object.keys(files) as Part[]) {
    const source = obj[k];
    if (source === undefined) continue;
    if (k === 'knowledge' ? !Array.isArray(source) : !isRecord(source)) throw new Error(k + ' 格式无效');
    let dest = read(bot, k);
    if (k === 'profiles' || k === 'notes') {
      for (const [uid, v] of Object.entries(source as Fields)) {
        ensureKey(uid);
        if (k === 'profiles') {
          if (!isRecord(v) || !Array.isArray(v.facts)) throw new Error('人物档案缺少事实列表');
          dest[uid] = {
            ...v,
            facts: unique([...(replace ? [] : dest[uid]?.facts || []), ...labels(v.facts)], norm),
            updated: v.updated || Date.now() / 1000,
          };
        } else {
          if (!Array.isArray(v)) throw new Error('事项缺少列表');
          const incoming = v.map((n) => (typeof n === 'string' ? { text: n, time: now(), category: '' } : n));
          if (incoming.some((n) => typeof n?.text !== 'string')) throw new Error('事项文本无效');
          dest[uid] = unique([...(replace ? [] : dest[uid] || []), ...incoming], (n) => n.text);
        }
      }
    } else if (k === 'knowledge') {
      if (!source.every((e: Fields) => typeof e?.topic === 'string' && Array.isArray(e.facts)))
        throw new Error('知识条目无效');
      if (replace) dest = source;
      else for (const item of source) mergeKnowledge(dest, item);
    } else if (k === 'persona') {
      if (!isRecord(source.personas || {})) throw new Error('人格列表无效');
      dest = { ...dest, ...source, personas: { ...(replace ? {} : dest.personas), ...source.personas } };
    } else if (k === 'reflection') {
      for (const key of ['reflections', 'interaction_rules'])
        if (source[key] && !Array.isArray(source[key])) throw new Error('反思列表无效');
      dest = {
        ...dest,
        ...source,
        reflections: unique(
          [...(replace ? [] : dest.reflections || []), ...(source.reflections || [])],
          (r) => r.id ?? JSON.stringify(r)
        ),
        interaction_rules: unique(
          [...(replace ? [] : dest.interaction_rules || []), ...(source.interaction_rules || [])],
          (r) => JSON.stringify(r)
        ),
      };
    } else {
      for (const key of ['store', 'summary', 'topic'])
        if (source[key] && !isRecord(source[key])) throw new Error('会话数据格式无效');
      if (Object.values(source.store || {}).some((v) => !Array.isArray(v)))
        throw new Error('会话消息格式无效');
      dest = Object.fromEntries(
        ['store', 'summary', 'topic'].map((k) => [k, { ...(replace ? {} : dest[k]), ...source[k] }])
      );
    }
    imported[k] =
      k === 'reflection'
        ? dest.reflections.length
        : k === 'sessions'
          ? 1
          : k === 'persona'
            ? Object.keys(dest.personas).length
            : k === 'notes'
              ? Object.values<unknown[]>(dest).reduce((n, v) => n + v.length, 0)
              : Object.keys(dest).length;
    prepared.set(k, dest);
  }
  if (obj.history !== undefined) {
    if (!isRecord(obj.history)) throw new Error('历史格式无效');
    for (const [uid, rows] of Object.entries(obj.history)) {
      ensureKey(uid);
      if (
        !Array.isArray(rows) ||
        rows.some((r) => !isRecord(r) || typeof r.role !== 'string' || typeof r.content !== 'string')
      )
        throw new Error('历史消息格式无效');
    }
    for (const [uid, rows] of Object.entries<Fields[]>(obj.history)) importHistory(bot, uid, rows);
    imported.history = Object.keys(obj.history).length;
  }
  for (const [k, dest] of prepared) save(bot, k, dest);
  return { ok: true, imported };
}

function importChatlog(bot: string, b: Fields) {
  const clean = unique(
    String(b.text || '')
      .split(/[。！？!?；;\r\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 4),
    norm
  );
  if (!clean.length) throw new Error('未解析到可记忆的内容');
  const uid = ensureKey(String(b.uid || 'app_owner'));
  const target = b.target || 'knowledge';
  let added: number;
  if (target === 'notes') added = addNotes(bot, uid, clean, '聊天记录导入');
  else if (target === 'profile') {
    const prev = read(bot, 'profiles')[uid]?.facts || [];
    const facts = unique([...prev, ...clean], norm);
    action(bot, 'profiles', { op: 'save', uid, facts });
    added = facts.length - prev.length;
  } else if (target === 'knowledge')
    added = knowledgeAdd(bot, {
      topic: clean[0].slice(0, 30),
      facts: clean,
      keywords: ['聊天记录导入'],
    }).new_facts;
  else throw new Error('未知导入目标');
  return { ok: true, target, parsed: clean.length, added };
}

async function runSummary(bot: string, b: Fields) {
  const uid = ensureKey(String(b.uid || 'app_owner'));
  const items = history(bot, uid, limitOf(b.count, 60), String(b.keyword || ''));
  if (!items.length) return { ok: false, error: '没有找到对话历史' };
  const transcript = items
    .map((r) => '[' + (r.time || '') + '] ' + r.role + ': ' + r.content)
    .join('\n')
    .slice(-12000);
  const result = await complete(
    [
      { role: 'system', content: '请用两三句话概括以下对话，再列出值得长期记住的信息、约定和偏好。' },
      { role: 'user', content: transcript },
    ],
    { role: 'summary' }
  );
  const summary = String(result.content || '').trim(),
    saved = [];
  if (b.save_to === 'notes') {
    addNotes(bot, uid, ['【对话总结】' + summary.slice(0, 1500)], '总结');
    saved.push('重要事项');
  }
  if (b.save_to === 'knowledge') {
    knowledgeAdd(bot, { topic: summary.slice(0, 30), facts: [summary.slice(0, 1500)] });
    saved.push('知识库');
  }
  return { ok: true, count: items.length, summary, saved };
}

export async function memoryRoute({
  method,
  path,
  bot,
  query,
  body,
}: ApiRequest): Promise<Fields | undefined> {
  if (path !== '/api/memories' && !path.startsWith('/api/memory/') && !path.startsWith('/api/summary/'))
    return;
  const uid = query.get('uid') || '';
  if (uid) ensureKey(uid);
  const q = (query.get('q') || '').toLowerCase();
  const match = (e: unknown) => !q || JSON.stringify(e).toLowerCase().includes(q);
  const selected = (items: Fields, empty: unknown) => (uid ? { [uid]: items[uid] ?? empty } : items);
  const limit = limitOf(query.get('limit'), 100);
  if (method === 'POST') {
    try {
      switch (path) {
        case '/api/memory/action':
          return action(bot, body.kind, body.payload || {});
        case '/api/memory/import':
          return importMemory(bot, body.data, body.mode || 'replace');
        case '/api/memory/import_chatlog':
          return importChatlog(bot, body);
        case '/api/summary/run':
          return await runSummary(bot, body);
        case '/api/summary/session': {
          const s = read(bot, 'sessions');
          s.summary[sessionKey(s, 'app_owner')] = String(body.text || '').trim();
          save(bot, 'sessions', s);
          return { ok: true, mode: 'file' };
        }
      }
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    return;
  }
  if (method !== 'GET') return;
  switch (path) {
    case '/api/memory/export':
      return exportMemory(bot);
    case '/api/memory/users':
      return { items: users(bot) };
    case '/api/memory/profiles':
      return { items: selected(read(bot, 'profiles'), { facts: [], updated: 0 }) };
    case '/api/memory/notes': {
      let items = selected(read(bot, 'notes'), []);
      if (q)
        items = Object.fromEntries(
          Object.entries<Fields[]>(items)
            .map(([k, l]) => [k, l.filter(match)] as const)
            .filter(([, l]) => l.length)
        );
      return { items };
    }
    case '/api/memory/persona': {
      const p = read(bot, 'persona');
      return { items: selected(p.personas || {}, {}), global_style: p.global_style || '' };
    }
    case '/api/memory/reflection': {
      const r = read(bot, 'reflection');
      return {
        items: (r.reflections || [])
          .filter((e: Fields) => (!uid || e.user_id === uid) && match(e))
          .slice(-200),
        rules: (r.interaction_rules || []).slice(-50),
        stats: r.stats || {},
      };
    }
    case '/api/memory/knowledge': {
      const items: Fields[] = read(bot, 'knowledge');
      return { items: items.filter(match).slice(-limit), count: items.length, searched: Boolean(q) };
    }
    case '/api/memory/history':
      return { items: history(bot, uid, limit, q), ...(!uid ? { hint: '请先选择用户' } : {}) };
    case '/api/memories':
    case '/api/summary/overview': {
      const s = read(bot, 'sessions');
      const keys = [
        ...new Set([...Object.keys(s.store), ...Object.keys(s.summary), ...Object.keys(s.topic)]),
      ].sort();
      const items = keys
        .slice(0, 80)
        .map((key) => ({
          key,
          summary: s.summary[key] || '',
          topic: s.topic[key] || '',
          turns: s.store[key]?.length || 0,
          recent: (s.store[key] || []).slice(-6),
        }));
      if (path === '/api/memories') return { items };
      const key = sessionKey(s, 'app_owner');
      return {
        items,
        live: {
          key: bot,
          summary: s.summary[key] || '',
          topic: s.topic[key] || '',
          short_turns: s.store[key]?.length || 0,
        },
      };
    }
    case '/api/memory/stats': {
      const profiles = Object.values<Fields>(read(bot, 'profiles'));
      return {
        profiles: profiles.length,
        facts: profiles.reduce((n, e) => n + (e.facts?.length || 0), 0),
        notes: Object.values<Fields[]>(read(bot, 'notes')).reduce((n, l) => n + l.length, 0),
        persona: Object.keys(read(bot, 'persona').personas || {}).length,
        reflection: read(bot, 'reflection').reflections?.length || 0,
        knowledge: read(bot, 'knowledge').length,
        history_users: historyUsers(bot).length,
      };
    }
  }
}
