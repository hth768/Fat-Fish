import { existsSync, lstatSync, readdirSync, realpathSync, statSync, readFileSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { dataDir, readJson, root, writeAtomic, writeJson, type Fields } from '../storage.ts';

const applicationRoot = realpathSync(root);
export const modes = {
  plan: ['只读规划', '只读文件并给出方案'],
  default: ['默认', '逐条确认写入'],
  acceptEdits: ['自动应用', '确认覆盖、核心代码和安装'],
  full: ['完全访问', '确认核心代码和安装'],
  bypassPermissions: ['完全放行', '工作区内直接执行写入'],
};
const defaults: Fields = {
  permission_mode: 'default',
  workspace: '',
  confirm_overwrite: true,
  confirm_sensitive: true,
  confirm_install: true,
  auto_backup: true,
  remember_approvals: true,
  max_steps: 24,
  deny_extra: [],
  web_enabled: true,
  web_max_chars: 20000,
  web_max_pages: 5,
};
const roots = ['src', 'plugins', 'agents', 'webui', 'config', 'libs', 'bridge'];
const documents = new Set(['README.md', 'OVERVIEW.md', 'PLUGINS.md', 'PLUGIN_PROTOCOL.md']);
export const deny = [
  '.git',
  '.codex',
  '.codebuddy',
  '__pycache__',
  'node_modules',
  '.env',
  '.env.local',
  'settings_store.py',
  'ai_providers.json',
  'user_profiles.json',
  'cortico_secrets.json',
  'data',
  'memory',
  'chat_history',
  'runtime',
];
const file = join(dataDir, 'builder_settings.json');
export function prefs(): Fields {
  const values = { ...defaults, ...readJson<Fields>(file, {}) };
  if (!Object.hasOwn(modes, values.permission_mode)) values.permission_mode = 'default';
  return values;
}
export function integer(value: unknown, min: number, max: number) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw Error('请输入有效数字');
  return Math.min(max, Math.max(min, Math.trunc(n)));
}
export function update(patch: Fields) {
  const values = prefs();
  for (const [key, val] of Object.entries(patch)) {
    if (!Object.hasOwn(defaults, key)) continue;
    if (key === 'permission_mode') {
      if (!Object.hasOwn(modes, val)) throw Error('未知权限模式');
      values[key] = val;
    } else if (key === 'workspace') {
      values.workspace = val ? realpathSync(resolve(String(val).replace(/^~(?=$|[\\/])/, homedir()))) : '';
      if (values.workspace && !statSync(values.workspace).isDirectory()) throw Error('工作区必须是目录');
    } else if (key === 'deny_extra') {
      values[key] = (Array.isArray(val) ? val : String(val).split(/[\n,]/))
        .map(String)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 50);
    } else if (key === 'max_steps') values[key] = integer(val, 1, 40);
    else if (key === 'web_max_chars') values[key] = integer(val, 1000, 200000);
    else if (key === 'web_max_pages') values[key] = integer(val, 1, 10);
    else values[key] = Boolean(val);
  }
  writeJson(file, values);
}
export function workspace() {
  return realpathSync(prefs().workspace || applicationRoot);
}
export function target(input: string, context = false) {
  if (typeof input !== 'string' || !input.trim() || /[:\x00-\x1f]/.test(input) || /^[\\/]/.test(input))
    throw Error('需要工作区内的相对路径');
  const base = workspace();
  const denySet = new Set([...deny, ...prefs().deny_extra].map((s) => s.toLowerCase()));
  const parts = input.replaceAll('\\', '/').split('/');
  if (
    parts.some(
      (s) =>
        !s ||
        s === '.' ||
        s === '..' ||
        /[ .]$/.test(s) ||
        denySet.has(s.toLowerCase()) ||
        /^\.env(?:\.|$)/i.test(s) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s),
    )
  ) {
    throw Error('路径越界或命中禁止访问的目录');
  }
  if (base === applicationRoot && !roots.includes(parts[0]) && !(context && documents.has(input)))
    throw Error('路径不在允许的目录内');
  let result = base;
  for (const part of parts) {
    result = join(result, part);
    if (lstatSync(result, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('不允许通过符号链接访问工作区文件');
  }
  return result;
}
export function entries(dir = '') {
  const base = dir ? target(dir) : workspace();
  const items = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    const rel = posix.join(dir.replaceAll('\\', '/'), entry.name);
    try {
      const full = target(rel, true);
      const st = statSync(full);
      items.push({
        name: entry.name,
        rel,
        is_dir: st.isDirectory(),
        size: st.isFile() ? st.size : null,
        mtime: st.mtimeMs / 1000,
      });
    } catch {
      /* denied or removed between readdir and stat */
    }
  }
  return { ok: true, dir, items, root: workspace(), is_custom: workspace() !== applicationRoot };
}
export function* walk(dir = ''): Generator<{ rel: string; size: number }> {
  for (const entry of entries(dir).items) {
    if (entry.is_dir) yield* walk(entry.rel);
    else if (entry.size !== null && entry.size <= 512 * 1024) yield { rel: entry.rel, size: entry.size };
  }
}
export function read(rel: string, context = false) {
  const path = target(rel, context);
  const size = statSync(path).size;
  if (size > (context ? 160000 : 512 * 1024)) throw Error('文件超出大小限制');
  const bytes = readFileSync(path);
  if (bytes.includes(0)) throw Error('无法读取二进制文件');
  return { ok: true, path: rel, content: bytes.toString('utf8'), size };
}
export function diff(rel: string, content: string) {
  const old = existsSync(target(rel)) ? read(rel).content : '';
  const before = old.split(/\r?\n/),
    after = content.split(/\r?\n/);
  let start = 0,
    endA = before.length,
    endB = after.length;
  while (start < endA && start < endB && before[start] === after[start]) start++;
  while (endA > start && endB > start && before[endA - 1] === after[endB - 1]) {
    endA--;
    endB--;
  }
  const lines =
    endA === start && endB === start
      ? []
      : [
          '--- a/' + rel,
          '+++ b/' + rel,
          '@@ -' + (start + 1) + ',' + (endA - start) + ' +' + (start + 1) + ',' + (endB - start) + ' @@',
          ...before.slice(start, endA).map((l) => '-' + l),
          ...after.slice(start, endB).map((l) => '+' + l),
        ];
  return { ok: true, path: rel, diff: lines.slice(0, 200), old_size: before.length, new_size: after.length };
}
export function write(rel: string, content: string | Buffer, backup = true) {
  const file = target(rel);
  const size = Buffer.byteLength(content);
  if (size > (typeof content === 'string' ? 512 * 1024 : 12 * 1024 * 1024)) throw Error('文件超出写入限制');
  if (typeof content === 'string' && existsSync(file)) read(rel);
  let path: string | null = null;
  if (backup && existsSync(file)) {
    path = join(dataDir, 'builder_bak', randomUUID(), basename(file));
    writeAtomic(path, readFileSync(file));
  }
  writeAtomic(file, content);
  return { ok: true, path: rel, size, backup: path };
}
export function directories(input: string) {
  if (!input) {
    const drives =
      process.platform === 'win32'
        ? Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (c) => c + ':\\').filter(existsSync)
        : ['/'];
    return {
      ok: true,
      path: '',
      parent: '',
      dirs: drives.map((path) => ({ name: path, path })),
      quick: [
        { name: '用户目录', path: homedir() },
        { name: 'App 目录', path: applicationRoot },
      ],
      current_workspace: workspace(),
    };
  }
  const path = resolve(input);
  return {
    ok: true,
    path,
    parent: dirname(path) === path ? '' : dirname(path),
    current_workspace: workspace(),
    dirs: readdirSync(path, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, path: join(path, d.name) })),
  };
}
