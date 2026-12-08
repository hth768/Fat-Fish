import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataDir, readJson, writeJson, type Fields } from '../storage.ts';
import { deny, modes, prefs, target, workspace } from './workspace.ts';
import { root } from '../storage.ts';
import { resolve } from 'node:path';

const approvalPath = join(dataDir, 'builder_approvals.json'),
  rulePath = join(dataDir, 'builder_rules.json');
const writable = new Set(['write_file', 'download_file', 'save_agent', 'save_plugin']);
const rows = (file: string) => readJson<Fields[]>(file, []);
export function pending() {
  return rows(approvalPath).filter((row) => row.status === 'pending');
}
export function rules() {
  return rows(rulePath);
}
export function dropRules(id?: string) {
  const keep = id ? rules().filter((x) => x.id !== id) : [];
  writeJson(rulePath, keep);
  return { ok: true, count: keep.length };
}
export function clearApprovals() {
  writeJson(
    approvalPath,
    rows(approvalPath).filter((x) => x.status === 'applying'),
  );
  return { ok: true };
}
export function viewSettings() {
  const base = workspace();
  return {
    ok: true,
    settings: prefs(),
    workspace: base,
    app_dir: resolve(root),
    is_custom: base !== resolve(root),
    modes: Object.entries(modes).map(([id, [label, desc]]) => ({ id, label, desc })),
    deny,
    rules: rules(),
    rule_count: rules().length,
    pending: pending().length,
  };
}
function key(tool: string, args: Fields) {
  if (tool === 'save_agent') return String(args.data?.name || '');
  if (tool === 'save_plugin') return String(args.name || args.manifest?.name || '');
  return String(args.path || '').replaceAll('\\', '/');
}
function classify(tool: string, args: Fields, s: Fields) {
  const value = key(tool, args);
  if (tool.startsWith('save_'))
    return {
      kind: s.confirm_install ? 'install' : 'create',
      level: s.confirm_install ? 'high' : 'low',
      reason: '保存到应用 ' + value,
    };
  const file = target(value);
  if (
    s.confirm_sensitive &&
    (!value.includes('/') || /^(src|bridge|libs|webui|runtime|server)\//i.test(value))
  )
    return { kind: 'sensitive', level: 'high', reason: '修改核心代码 ' + value };
  const exists = existsSync(file);
  return {
    kind: exists ? 'overwrite' : 'create',
    level: exists && s.confirm_overwrite ? 'high' : 'low',
    reason: (exists ? '覆盖 ' : '新建 ') + value,
  };
}
export function gate(tool: string, args: Fields, session: string, modeOverride?: string): Fields | undefined {
  if (!writable.has(tool)) return;
  const s = prefs(),
    mode = modeOverride || s.permission_mode,
    base = workspace();
  if (mode === 'plan' || !Object.hasOwn(modes, mode))
    return { ok: false, blocked: true, error: '只读规划模式禁止写入' };
  if (tool === 'download_file' && !s.web_enabled)
    return { ok: false, blocked: true, error: '联网功能已关闭' };
  const risk = classify(tool, args, s);
  const value = key(tool, args);
  // Older rules did not bind a workspace. Keep them visible, but never apply them to another project.
  const remembered =
    s.remember_approvals &&
    rules().some(
      (r) =>
        r.tool === tool &&
        (r.workspace ?? resolve(root)) === base &&
        (r.scope === 'all' || (r.scope === 'dir' ? value.startsWith(r.value) : value === r.value)),
    );
  if (remembered || mode === 'bypassPermissions') return;
  if (mode === 'acceptEdits' && risk.level === 'low') return;
  if (mode === 'full' && !['sensitive', 'install'].includes(risk.kind)) return;
  const approvals = rows(approvalPath);
  let item = approvals.find(
    (x) =>
      x.status === 'pending' &&
      x.tool === tool &&
      x.workspace === base &&
      x.session === session &&
      JSON.stringify(x.args) === JSON.stringify(args),
  );
  if (!item) {
    item = {
      id: 'ap_' + randomUUID(),
      tool,
      args,
      session,
      workspace: base,
      status: 'pending',
      created: Date.now() / 1000,
      ...risk,
    };
    writeJson(approvalPath, [
      ...approvals.filter((x) => x.status === 'pending' || x.status === 'applying'),
      item,
    ]);
  }
  return {
    ok: false,
    pending: true,
    approval_id: item.id,
    risk: risk.level,
    reason: risk.reason,
    message: '操作已提交待确认',
  };
}
function mark(id: string, status: string) {
  writeJson(
    approvalPath,
    rows(approvalPath).map((x) => (x.id === id ? { ...x, status } : x)),
  );
}
export function reject(id: string) {
  const item = pending().find((x) => x.id === id);
  if (!item) throw Error('待确认操作不存在或已处理');
  mark(id, 'rejected');
  return item;
}
export async function approve(
  id: string,
  scope: string,
  execute: (name: string, args: Fields) => Promise<Fields>,
) {
  const item = pending().find((x) => x.id === id);
  if (!item) throw Error('待确认操作不存在或已处理');
  if ((item.workspace ?? resolve(root)) !== workspace())
    throw Error('工作区已变更，请返回原工作区处理该审批');
  if (!writable.has(item.tool)) throw Error('未知审批操作');
  if (prefs().permission_mode === 'plan') throw Error('只读规划模式禁止写入');
  mark(id, 'applying');
  try {
    const result = await execute(item.tool, item.args);
    if (!result.ok) throw Error(result.error || '执行失败');
    if (
      ['file', 'dir', 'all'].includes(scope) &&
      prefs().remember_approvals &&
      item.tool !== 'download_file'
    ) {
      let value = key(item.tool, item.args);
      if (scope === 'dir') {
        if (item.tool === 'write_file' && value.includes('/')) value = posix.dirname(value) + '/';
        else scope = 'file';
      }
      if (scope === 'all') value = '*';
      writeJson(
        rulePath,
        [
          ...rules(),
          {
            id: 'ru_' + randomUUID(),
            scope,
            value,
            tool: item.tool,
            workspace: workspace(),
            created: Date.now() / 1000,
            desc: item.tool + ' ' + value,
          },
        ].slice(-200),
      );
    }
    mark(id, 'approved');
    return { item, result };
  } catch (err) {
    mark(id, 'failed');
    throw err;
  }
}
