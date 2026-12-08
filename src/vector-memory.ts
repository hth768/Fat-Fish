import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { botDir, dataDir, readJson, settings, writeJson, type Fields } from './storage.ts';

type Entry = { text: string; vector: number[] | string; timestamp: number };
type Store = { model_name: string; vectors: Record<string, Entry[]> };
type Match = [string, number];
type Extractor = (
  texts: string[],
  options: { pooling: 'mean'; normalize: true }
) => Promise<{ tolist(): number[][] }>;
const defaultModel = 'all-MiniLM-L6-v2';
const extractors = new Map<string, Promise<Extractor>>();
const unavailable = new Map<string, { until: number; error: Error }>();

function vectorFile(bot: string) {
  const file = String(settings().VECTOR_MEMORY_FILE || 'vector_memory.json');
  return isAbsolute(file) ? file : join(botDir(bot), file);
}
function readStore(file: string): Store {
  return readJson<Store>(file, {
    model_name: String(settings().VECTOR_MODEL_NAME || defaultModel),
    vectors: {},
  });
}
function user(uid: string) {
  if (!uid || Object.hasOwn(Object.prototype, uid)) throw Error('用户标识无效');
  return uid;
}
// The optional RPC server and the chat runtime can both write the same legacy JSON file.
function change(bot: string, mutate: (store: Store) => void) {
  const file = vectorFile(bot);
  mkdirSync(dirname(file), { recursive: true });
  const lock = new DatabaseSync(file + '.lock.db');
  try {
    lock.exec('PRAGMA busy_timeout=10000; BEGIN IMMEDIATE');
    const data = readStore(file);
    mutate(data);
    writeJson(file, data);
    lock.exec('COMMIT');
  } finally {
    lock.close();
  }
}
function normalize(values: number[]): number[] {
  const length = Math.sqrt(values.reduce((n, x) => n + x * x, 0));
  return Number.isFinite(length) && length > 0 ? values.map((x) => x / length) : [];
}
function decode(vector: unknown): number[] {
  if (Array.isArray(vector)) return vector.map(Number);
  if (typeof vector !== 'string') return [];
  const bytes = Buffer.from(vector, 'base64');
  const values = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const bits = bytes.readUInt16LE(i),
      sign = bits & 32768 ? -1 : 1,
      exp = (bits >> 10) & 31,
      frac = bits & 1023;
    if (exp === 31) return [];
    values.push(sign * (exp === 0 ? (2 ** -14 * frac) / 1024 : 2 ** (exp - 15) * (1 + frac / 1024)));
  }
  return values;
}
async function extractor(online: boolean): Promise<Extractor> {
  const cfg = settings();
  const configured = String(cfg.VECTOR_MODEL_NAME || defaultModel);
  const model =
    configured === defaultModel || configured === 'sentence-transformers/' + defaultModel
      ? 'Xenova/' + defaultModel
      : configured;
  const key = JSON.stringify([model, cfg.VECTOR_MODEL_CACHE || '', process.env.HF_ENDPOINT || '', online]);
  const failed = unavailable.get(key);
  if (failed && failed.until > Date.now()) throw failed.error;
  let pending = extractors.get(key);
  if (!pending) {
    pending = (async () => {
      const name: string = '@huggingface/transformers';
      const { pipeline, env } = await import(name);
      if (process.env.HF_ENDPOINT) env.remoteHost = process.env.HF_ENDPOINT.replace(/\/?$/, '/');
      const cache = String(cfg.VECTOR_MODEL_CACHE || join(dataDir, 'models', 'embeddings'));
      const run: Extractor = await pipeline('feature-extraction', model, {
        dtype: 'q8',
        device: 'cpu',
        local_files_only: !online,
        cache_dir: cache,
      });
      unavailable.clear();
      return run;
    })();
    extractors.set(key, pending);
    pending.catch((err: Error) => {
      extractors.delete(key);
      unavailable.set(key, { until: Date.now() + 30_000, error: err });
    });
  }
  return pending;
}
export async function downloadVectorModel() {
  await extractor(true);
}
export async function embeddings(texts: string[], signal?: AbortSignal): Promise<(number[] | null)[]> {
  signal?.throwIfAborted();
  const cfg = settings();
  const result: (number[] | null)[] = texts.map(() => null);
  const inputs = texts.map((text, i) => ({ text: String(text || '').trim(), i })).filter((x) => x.text);
  if (!inputs.length) return result;
  let local: Extractor | undefined;
  if (cfg.USE_LOCAL_VECTOR_MODEL !== false) {
    try {
      local = await extractor(false);
    } catch {
      signal?.throwIfAborted();
    }
  }
  for (let start = 0; start < inputs.length; start += 16) {
    signal?.throwIfAborted();
    const batch = inputs.slice(start, start + 16),
      strings = batch.map((x) => x.text);
    let values: number[][] | undefined;
    if (local) {
      try {
        values = (await local(strings, { pooling: 'mean', normalize: true })).tolist();
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (!values && cfg.EMBEDDING_BASE_URL) {
      const url = String(cfg.EMBEDDING_BASE_URL).replace(/\/$/, '') + '/embeddings';
      const timeout = AbortSignal.timeout(30000);
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.EMBEDDING_API_KEY ? { Authorization: 'Bearer ' + cfg.EMBEDDING_API_KEY } : {}),
        },
        body: JSON.stringify({ model: cfg.EMBEDDING_MODEL, input: strings }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) throw Error('Embedding HTTP ' + response.status);
      const body = (await response.json()) as Fields;
      if (!Array.isArray(body.data) || body.data.length !== batch.length)
        throw Error('嵌入服务返回的向量数量不匹配');
      values = body.data.sort((a: Fields, b: Fields) => a.index - b.index).map((r: Fields) => r.embedding);
    }
    signal?.throwIfAborted();
    batch.forEach(({ i }, j) => {
      if (Array.isArray(values?.[j])) {
        const v = normalize(values[j]);
        if (v.length) result[i] = v;
      }
    });
  }
  return result;
}
function add(store: Store, uid: string, text: string, vector: number[]) {
  const bucket = (store.vectors[uid] ||= []);
  bucket.push({ text: text.slice(0, 200), vector, timestamp: Date.now() / 1000 });
}
function trim(store: Store, uid: string) {
  const keep = Math.max(1, Math.trunc(Number(settings().MAX_VECTORS_PER_USER) || 500));
  store.vectors[uid] = store.vectors[uid].slice(-keep);
}
export function addVector(bot: string, uid: string, text: string, vector: unknown) {
  user(uid);
  const v = normalize(decode(vector));
  if (!v.length) throw Error('无效向量');
  change(bot, (store) => {
    add(store, uid, text, v);
    trim(store, uid);
  });
}
export async function indexHistory(bot: string, uid: string, texts: string[], signal?: AbortSignal) {
  user(uid);
  const encoded = await embeddings(texts, signal);
  if (!encoded.some(Boolean)) return 0;
  let count = 0;
  change(bot, (store) => {
    for (const [i, v] of encoded.entries())
      if (v) {
        add(store, uid, texts[i], v);
        count++;
      }
    trim(store, uid);
  });
  return count;
}
export function vectorStats(bot: string) {
  const data = readStore(vectorFile(bot)),
    buckets = Object.values(data.vectors);
  return {
    user_count: buckets.length,
    total_vectors: buckets.reduce((n, rows) => n + rows.length, 0),
    model_name: data.model_name,
    matrix_cache_size: 0,
  };
}
export function clearVectors(bot: string, uid?: string) {
  change(bot, (store) => {
    if (uid) delete store.vectors[user(uid)];
    else store.vectors = {};
  });
}
function ranked(rows: Entry[], query: number[], threshold: number): Match[] {
  const needle = normalize(query);
  const result: Match[] = [];
  for (const row of rows) {
    const v = normalize(decode(row.vector));
    if (!v.length || v.length !== needle.length) continue;
    const score = v.reduce((dot, x, i) => dot + x * needle[i], 0);
    if (score > threshold) result.push([row.text, score]);
  }
  return result.sort((a, b) => b[1] - a[1]);
}
const rowsFor = (bot: string, uid: string) => readStore(vectorFile(bot)).vectors[user(uid)] || [];
const top = (n: number) => Math.max(0, Math.trunc(Number(n) || 0));
export function searchSimilar(bot: string, uid: string, query: unknown, limit = 5) {
  return ranked(rowsFor(bot, uid), decode(query), 0).slice(0, top(limit));
}
export async function semanticSearch(bot: string, uid: string, query: string, limit = 5) {
  const rows = rowsFor(bot, uid);
  if (!rows.length) return [];
  const [v] = await embeddings([query]);
  return v
    ? ranked(rows, v, 0.5)
        .slice(0, top(limit))
        .map(([text]) => text)
    : [];
}
function tokens(value: string): string[] {
  const result: string[] = [];
  for (const segment of value
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{Script=Han}]+|[a-z\d_]+/gu) || []) {
    if (!/^\p{Script=Han}/u.test(segment)) {
      result.push(segment);
      continue;
    }
    const chars = Array.from(segment);
    for (const n of [2, 3])
      for (let i = 0; i + n <= chars.length; i++) result.push(chars.slice(i, i + n).join(''));
  }
  return result;
}
function bm25(rows: Entry[], query: string): Match[] {
  const terms = new Set(tokens(query)),
    df = new Map<string, number>();
  const docs = rows.map((row) => {
    const words = tokens(row.text),
      counts = new Map<string, number>();
    for (const t of words) if (terms.has(t)) counts.set(t, (counts.get(t) || 0) + 1);
    for (const t of counts.keys()) df.set(t, (df.get(t) || 0) + 1);
    return { text: row.text, counts, length: words.length };
  });
  const average = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
  return docs
    .map(({ text, counts, length }): Match => {
      let score = 0;
      for (const [t, f] of counts) {
        const seen = df.get(t)!;
        score +=
          (Math.log(1 + (docs.length - seen + 0.5) / (seen + 0.5)) * 2.5 * f) /
          (f + 1.5 * (0.25 + (0.75 * length) / average));
      }
      return [text, score];
    })
    .filter(([, s]) => s > 0)
    .sort((a, b) => b[1] - a[1]);
}
export async function hybridSearch(bot: string, uid: string, query: string, limit = 5, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const rows = rowsFor(bot, uid),
    k = top(limit);
  if (!rows.length || !k) return [];
  const hits = [bm25(rows, query)];
  let embedding: number[] | null = null;
  try {
    [embedding] = await embeddings([query], signal);
  } catch {
    signal?.throwIfAborted();
  }
  if (embedding) hits.push(ranked(rows, embedding, 0.3));
  const scores = new Map<string, number>();
  for (const list of hits)
    list.slice(0, k * 2).forEach(([text], i) => scores.set(text, (scores.get(text) || 0) + 1 / (61 + i)));
  return [...scores]
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([text]) => text);
}
