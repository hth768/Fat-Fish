import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { botDir, engineDir, readJson, readLines, type Fields } from './storage.ts';

function historyDirs(bot: string) {
  const dir = botDir(bot);
  const base = join(dir, 'memory', 'time_indexed');
  return bot === 'feiyu'
    ? [join(engineDir, 'agents', 'feiyu', 'memory', 'memory', 'time_indexed'), base]
    : [base];
}
const nativePath = (bot: string) => join(botDir(bot), 'memory', 'history.sqlite');
function dbFiles(bot: string, uid: string) {
  const file = uid.replace(/[^\p{L}\p{N}_-]/gu, '_') + '.db';
  return historyDirs(bot).map((d) => join(d, file));
}
const legacyRecords = (bot: string) => readJson<Fields[]>(join(botDir(bot), 'chat_history.json'), []);
const jsonlPath = (bot: string, uid: string) =>
  join(botDir(bot), 'chat_history', uid.replace(/[\\/:*?"<>|]/g, '_') + '.jsonl');
function stamp(r: Fields) {
  return Number(r.timestamp ?? r.ts) || Date.parse(r.time || '') / 1000 || 0;
}
function signature(r: Fields) {
  return JSON.stringify([r.role, r.content, r.timestamp ?? r.ts ?? r.time, r.message_type || '']);
}

export function historyUsers(bot: string) {
  const ids = new Set<string>(legacyRecords(bot).map((r) => String(r.user_id)));
  const native = nativePath(bot);
  if (existsSync(native)) {
    const db = new DatabaseSync(native, { readOnly: true });
    try {
      for (const row of db.prepare('SELECT DISTINCT user_id FROM history').all())
        ids.add(String(row.user_id));
    } finally {
      db.close();
    }
  }
  const legacyOwners = new Map<string, Set<string>>();
  const archiveDir = join(botDir(bot), 'chat_history');
  if (existsSync(archiveDir)) {
    for (const name of readdirSync(archiveDir).filter((f) => f.endsWith('.jsonl'))) {
      const idsInFile = new Set(
        readLines<Fields>(join(archiveDir, name))
          .filter((row) => row.user_id)
          .map((row) => String(row.user_id))
      );
      if (!idsInFile.size) idsInFile.add(name.slice(0, -6));
      for (const value of idsInFile) {
        ids.add(value);
        const safe = value.replace(/[^\p{L}\p{N}_-]/gu, '_');
        const owners = legacyOwners.get(safe) || new Set<string>();
        owners.add(value);
        legacyOwners.set(safe, owners);
      }
    }
  }
  for (const dir of historyDirs(bot)) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      const match = /^(.*)\.(?:db|jsonl)$/.exec(file);
      if (match && !legacyOwners.has(match[1])) ids.add(match[1]);
    }
  }
  return [...ids];
}

export function history(bot: string, uid: string, limit: number, query: string | string[] = ''): Fields[] {
  if (!uid || limit <= 0) return [];
  const terms = (Array.isArray(query) ? query : [query]).map((t) => t.trim().toLowerCase()).filter(Boolean);
  const archived = readLines<Fields>(jsonlPath(bot, uid));
  const records = [
    ...legacyRecords(bot).filter((r) => String(r.user_id) === uid),
    ...archived.filter((r) => r.user_id == null || String(r.user_id) === uid),
  ].filter(
    (r) =>
      !terms.length ||
      terms.some((t) =>
        String(r.content || '')
          .toLowerCase()
          .includes(t)
      )
  );
  const native = nativePath(bot);
  const files =
    archived.some((r) => r.user_id != null) && !archived.some((r) => String(r.user_id) === uid)
      ? []
      : dbFiles(bot, uid);
  for (const file of [...files, native]) {
    if (!existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const where: string[] = [],
        params: (string | number)[] = [];
      if (file === native) {
        where.push('user_id=?');
        params.push(uid);
      }
      if (terms.length) {
        where.push('(' + terms.map(() => 'instr(lower(content),?)>0').join(' OR ') + ')');
        params.push(...terms);
      }
      const sql =
        'SELECT id, role, content, message_type, timestamp, time_str AS time FROM history ' +
        (where.length ? 'WHERE ' + where.join(' AND ') + ' ' : '') +
        'ORDER BY timestamp DESC,id DESC LIMIT ?';
      const count = Number.isFinite(limit) ? Math.trunc(limit) : -1;
      const rows = db.prepare(sql).all(...params, count);
      records.push(...rows.reverse());
    } finally {
      db.close();
    }
  }
  const unique = new Map<string, Fields>();
  for (const row of records.sort((a, b) => stamp(a) - stamp(b))) unique.set(signature(row), row);
  return [...unique.values()].slice(-limit);
}

export function importHistory(bot: string, uid: string, records: Fields[], deduplicate = true) {
  if (!records.length) return 0;
  const known = new Set(deduplicate ? history(bot, uid, Infinity).map(signature) : []);
  const file = nativePath(bot);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  let count = 0;
  try {
    db.exec(`PRAGMA busy_timeout=10000;
      CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT,user_id TEXT NOT NULL,role TEXT NOT NULL,
        content TEXT NOT NULL,message_type TEXT DEFAULT '',timestamp REAL NOT NULL,time_str TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_history_user_time ON history(user_id,timestamp DESC);
      BEGIN IMMEDIATE`);
    const insert = db.prepare(
      'INSERT INTO history (user_id,role,content,message_type,timestamp,time_str) VALUES(?,?,?,?,?,?)'
    );
    for (const record of records) {
      const timestamp = stamp(record);
      const normalized = {
        role: String(record.role),
        content: String(record.content),
        message_type: String(record.message_type || ''),
        timestamp,
        time: record.time || new Date(timestamp * 1000).toISOString(),
      };
      const key = signature(normalized);
      if (known.has(key) || known.has(signature(record))) continue;
      insert.run(
        uid,
        normalized.role,
        normalized.content,
        normalized.message_type,
        normalized.timestamp,
        normalized.time
      );
      known.add(key);
      count++;
    }
    db.exec('COMMIT');
    return count;
  } finally {
    db.close();
  }
}
