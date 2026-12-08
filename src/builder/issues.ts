import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dataDir, engineDir, readLines, writeAtomic, settings, type Fields } from '../storage.ts';
import { pending } from './approvals.ts';

type Run = (input: Fields, emit: (event: Fields) => void, permission: string) => Promise<Fields>;
const legacyPath = join(dirname(engineDir), 'data', 'self_coding', 'issues.jsonl');
const issuePath = () => (existsSync(legacyPath) ? legacyPath : join(dataDir, 'self_coding', 'issues.jsonl'));
const now = () => new Date().toISOString();
const records = () => readLines<Fields>(issuePath());
function patch(id: string, fields: Fields) {
  const all = records(),
    entry = all.find((x) => x.id === id);
  if (!entry) throw Error('Issue 不存在');
  Object.assign(entry, fields, { updated: now() });
  writeAtomic(issuePath(), all.map((x) => JSON.stringify(x)).join('\n') + '\n');
  return entry;
}
const active = new Set<string>();
let initialized = false;
export class Issues {
  constructor(
    private run: Run,
    private load?: (name: string) => Promise<void>,
  ) {
    if (initialized) return;
    const approvals = pending();
    for (const issue of records()) {
      if (issue.state !== 'open') continue;
      const approval = approvals.find(
        (row) =>
          row.session === issue.session && (!issue.waiting_approval || row.id === issue.waiting_approval),
      );
      if (approval) patch(issue.id, { waiting_approval: approval.id, result: '等待构建操作审批' });
      else patch(issue.id, { state: 'failed', waiting_approval: null, result: '上一次构建已中断，可重试' });
    }
    initialized = true;
  }
  list(state?: string | null) {
    return {
      issues: records().filter((x) => !state || x.state === state),
      enabled: !!settings().BOT_SELF_CODING_ENABLED,
    };
  }
  file(title: string, body = '', kind = 'feature', traceback = '') {
    if (!settings().BOT_SELF_CODING_ENABLED) throw Error('BOT Self Coding 未开启，不能提 Issue');
    if (!title?.trim()) throw Error('Issue 缺少标题');
    const auto = settings().BOT_SELF_CODING_ISSUE_AUTO !== false;
    const issue = {
      id: 'SC-' + randomUUID().slice(0, 8),
      title,
      body,
      kind,
      traceback,
      created: now(),
      updated: now(),
      state: auto ? 'open' : 'pending',
      rounds: 0,
      result: '',
      build_log: [],
    };
    const all = [...records(), issue];
    writeAtomic(issuePath(), all.map((x) => JSON.stringify(x)).join('\n') + '\n');
    if (auto) this.dispatch(issue);
    return { ok: true, issue_id: issue.id, state: issue.state, auto };
  }
  action(action: string, id: string) {
    const issue = records().find((x) => x.id === id);
    if (!issue || active.has(id)) throw Error('Issue 不存在或正在处理');
    if (action === 'reject' && issue.state === 'pending') patch(id, { state: 'rejected' });
    else if (
      (action === 'approve' && issue.state === 'pending') ||
      (action === 'retry' && issue.state === 'failed')
    ) {
      if (!settings().BOT_SELF_CODING_ENABLED) throw Error('自编程已关闭');
      this.dispatch(patch(id, { state: 'open', result: '' }));
    } else throw Error('该状态下无法执行此操作');
    return { ok: true, issue_id: id };
  }
  async approved(session: string, id: string, result: Fields, accepted: boolean) {
    const found = records().find(
      (x) => x.session === session && x.state === 'open' && x.waiting_approval === id,
    );
    if (!found) return;
    if (!accepted) {
      patch(found.id, { state: 'failed', result: result.error || '操作已拒绝', waiting_approval: null });
      return;
    }
    if (result.name && result.files?.includes('plugin.ts')) {
      try {
        await this.finish(found.id, result.name);
      } catch (err) {
        patch(found.id, { state: 'failed', result: String(err) });
      }
    } else if (settings().BOT_SELF_CODING_ENABLED)
      this.dispatch(patch(found.id, { waiting_approval: null }), '操作已批准且已执行。继续构建并验证插件。');
    else patch(found.id, { state: 'failed', result: '自编程已关闭', waiting_approval: null });
  }
  private async finish(id: string, name: string) {
    if (settings().BOT_SELF_CODING_ENABLED && settings().BOT_SELF_CODING_AUTO_LOAD !== false) {
      if (!this.load) throw Error('插件宿主未启动，无法装载 ' + name);
      await this.load(name);
      patch(id, { state: 'done', loaded_name: name, result: '已构建并启动 ' + name, waiting_approval: null });
    } else patch(id, { state: 'done', result: '插件已保存，等待手动装载 ' + name, waiting_approval: null });
  }
  private dispatch(issue: Fields, followup?: string) {
    if (active.has(issue.id)) return;
    active.add(issue.id);
    void this.build(issue, followup)
      .catch((err) => patch(issue.id, { state: 'failed', result: String(err) }))
      .finally(() => active.delete(issue.id));
  }
  private async build(issue: Fields, followup?: string) {
    let request =
      followup ||
      [
        issue.title,
        issue.body,
        issue.traceback,
        '请生成并保存可装载的 TypeScript 插件，用 generate_plugin 和 save_plugin 完成。',
      ]
        .filter(Boolean)
        .join('\n');
    const session = issue.session || 'issue_' + issue.id;
    const log = issue.build_log || [];
    patch(issue.id, { session });
    let installed: string | undefined;
    for (let round = 1; round <= 4; round++) {
      const cfg = settings();
      if (!cfg.BOT_SELF_CODING_ENABLED) throw Error('自编程已关闭');
      patch(issue.id, { rounds: round });
      const result = await this.run(
        { session, message: request },
        (ev) => {
          if (ev.type === 'done' || ev.type === 'delta') return;
          log.push({ ts: Date.now() / 1000, ...ev });
          patch(issue.id, { build_log: log.slice(-240) });
        },
        cfg.BOT_SELF_CODING_PERM || 'full',
      );
      const steps = (result.steps || []) as Fields[];
      const approval = steps.find((step) => step.result?.pending);
      if (approval) {
        patch(issue.id, { waiting_approval: approval.result.approval_id, result: '等待构建操作审批' });
        return;
      }
      const saved = steps.find((s) => s.tool === 'save_plugin' && s.ok);
      if (saved) installed = saved.result.name;
      if (installed && result.ok) {
        try {
          await this.finish(issue.id, installed);
          return;
        } catch (err) {
          request = '插件 ' + installed + ' 已保存，装载失败。请修复已保存文件：' + String(err);
        }
      } else
        request =
          '构建尚未产出可保存插件。请根据执行结果完成或修复：' + (result.error || result.reply || '缺少插件');
      patch(issue.id, { result: request });
    }
    throw Error(request);
  }
}
