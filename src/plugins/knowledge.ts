import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { botDir, readJson, writeJson, type Fields } from '../storage.ts';
export function learn(topic: string, fact: string, source: string, bot = 'feiyu') {
  const file = join(botDir(bot), 'knowledge_base.json'),
    rows = readJson<Fields[]>(file, []);
  let entry = rows.find((r) => r.topic === topic);
  if (!entry) {
    entry = {
      id: randomUUID().slice(0, 8),
      topic,
      facts: [],
      sources: [],
      keywords: [],
      hits: 0,
      learned_at: new Date().toISOString().slice(0, 10),
    };
    rows.push(entry);
  }
  entry.facts = [...new Set([...(entry.facts || []), fact])];
  entry.sources = [...new Set([...(entry.sources || []), source])];
  entry.updated = new Date().toISOString();
  writeJson(file, rows);
}
