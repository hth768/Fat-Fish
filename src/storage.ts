import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  appendFileSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const dataDir = resolve(process.env.FAT_FISH_DATA_DIR || join(root, 'data'));
export const engineDir = resolve(
  process.env.FAT_FISH_ENGINE_DIR || process.env.FEIYU_QQ_BOT || join(root, 'libs/qq_bot_runtime'),
);
export function safeId(value: string): string {
  if (!/^[\p{L}\p{N}_-]+$/u.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value))
    throw new Error('标识符无效');
  return value;
}
export function botDir(bot: string): string {
  return bot === 'feiyu' ? engineDir : join(engineDir, 'agents', safeId(bot), 'memory');
}
export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}
export function writeAtomic(path: string, data: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
export function writeJson(path: string, value: unknown) {
  writeAtomic(path, JSON.stringify(value, null, 2) + '\n');
}
export function appendJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(value) + '\n', { mode: 0o600 });
}
export function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((s) => s.trim())
    .map((s) => JSON.parse(s));
}
// HTTP payloads, old overlay files and plugin extension settings have open schemas.
export type Fields = Record<string, any>;
export const settingsPath = join(dataDir, 'app_settings.json');
export function settings(): Fields {
  return readJson(settingsPath, {});
}
export function saveSettings(patch: Fields) {
  writeJson(settingsPath, { ...settings(), ...patch });
}
export type Publish = (event: Fields, session?: string) => void;
export interface ApiRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: Fields;
  bot: string;
}
