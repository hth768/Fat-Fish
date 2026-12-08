import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  dataDir,
  root,
  readJson,
  writeJson,
  readLines,
  writeAtomic,
  safeId,
  type ApiRequest,
  type Fields,
  type Publish,
} from './storage.ts';
import { complete } from './providers.ts';
import {
  builderPrompt,
  connect,
  agents,
  plugins,
  saveAgent,
  savePlugin,
  syntax,
  generate,
} from './builder/artifacts.ts';
import { download, web } from './builder/web.ts';
import {
  directories,
  entries,
  integer,
  read,
  target,
  prefs,
  update,
  walk,
  diff,
  write,
  workspace,
} from './builder/workspace.ts';
import {
  approve,
  clearApprovals,
  dropRules,
  gate,
  pending,
  reject,
  rules,
  viewSettings,
} from './builder/approvals.ts';
import { Issues } from './builder/issues.ts';

type Emit = (frame: Fields) => void;
const chatDir = join(dataDir, 'builder_chat'),
  historyPath = join(dataDir, 'builder_history.jsonl');
const sessionPath = (id: string) => join(chatDir, safeId(id) + '.json');
function getSession(id: string): Fields {
  return id ? readJson(sessionPath(id), {}) : {};
}
function newSession(title = '', id = 'chat_' + randomUUID()) {
  const state: Fields = {
    id,
    title: title || '新会话',
    messages: [],
    drafts: {},
    created: Date.now() / 1000,
    updated: Date.now() / 1000,
  };
  writeJson(sessionPath(id), state);
  return { ok: true, session: id, state };
}
function listSessions() {
  if (!existsSync(chatDir)) return { ok: true, sessions: [] };
  const sessions = readdirSync(chatDir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      const { id, title, updated, messages } = getSession(name.slice(0, -5));
      return { id, title, updated, count: messages?.length || 0 };
    })
    .sort((a, b) => b.updated - a.updated);
  return { ok: true, sessions };
}
function history(limit: number | string = 60) {
  return {
    ok: true,
    history: readLines<Fields>(historyPath)
      .slice(-integer(limit, 1, 500))
      .reverse(),
  };
}
function record(fields: Fields) {
  const rows = [...readLines<Fields>(historyPath).slice(-499), { time: Date.now() / 1000, ...fields }];
  writeAtomic(historyPath, rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
}
function context(body: Fields) {
  const files = [...new Set<string>(body.context_paths || [])].slice(0, 150);
  const snippets: string[] = [];
  let budget = 160000;
  for (const file of files) {
    if (budget <= 0) break;
    const fragment = read(file, true).content.slice(0, budget);
    snippets.push('文件 ' + file + '\n' + fragment);
    budget -= fragment.length;
  }
  if (body.use_history)
    snippets.push(
      '最近构建记录\n' +
        JSON.stringify(
          history(8).history.map((r) => ({
            event: r.event,
            mode: r.mode,
            ok: r.ok,
            requirement: r.requirement,
          })),
        ).slice(0, 4000),
    );
  return snippets.join('\n\n');
}

const S = { type: 'string' },
  I = { type: 'integer' };
function tool(
  name: string,
  description: string,
  properties: Fields = {},
  required = Object.keys(properties),
) {
  return {
    type: 'function',
    function: { name, description, parameters: { type: 'object', properties, required } },
  };
}
export const builderTools = [
  tool('list_dir', '列出工作区目录', { dir: S }, []),
  tool('read_file', '读取工作区文本', { path: S }),
  tool('write_file', '写入文本，遵循工作区和审批设置', { path: S, content: S }),
  tool('diff_file', '预览改动', { path: S, content: S }),
  tool('search_code', '搜索工作区文本并显示匹配行', { query: S, limit: I }, ['query']),
  tool('check_syntax', '检查 TypeScript/JavaScript 语法', { path: S, content: S }, ['path']),
  tool('list_agents', '列出智能体'),
  tool('list_plugins', '列出插件'),
  tool('list_history', '列出构建历史', { limit: I }, []),
  tool('get_builder_settings', '查看工作区和权限'),
  tool('fetch_url', '读取外部网页', { url: S }),
  tool('fetch_urls', '批量读取外部网页', { urls: { type: 'array', items: S } }),
  tool('web_search', '查询公开资料并列出来源', { query: S, max_results: I }, ['query']),
  tool('web_research', '搜索并读取相关资料', { query: S, pages: I }, ['query']),
  tool('download_file', '下载资源到工作区', { path: S, url: S }),
  tool('generate_agent', '生成智能体草稿', { requirement: S }),
  tool('generate_plugin', '生成 TypeScript 插件草稿', { requirement: S, kind: S }, ['requirement']),
  tool('improve_agent', '根据现有智能体生成改进草稿', { id: S, instruction: S }),
  tool('improve_plugin', '改进现有插件草稿', { name: S, instruction: S }),
  tool('save_agent', '保存智能体草稿', { data: { type: 'object' } }, []),
  tool('save_plugin', '保存最近生成的插件草稿'),
];
function detail(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}
function preview(res: Fields) {
  return Object.fromEntries(
    Object.entries(res).map(([k, v]) => [
      k,
      typeof v === 'string' && v.length > 1000
        ? v.slice(0, 1000) + '…'
        : Array.isArray(v)
          ? v.slice(0, 60)
          : v,
    ]),
  );
}
export class Builder {
  private readonly active = new Set<string>();
  private readonly issues: Issues;
  constructor(
    private readonly publish: Publish,
    reloadPlugin?: (name: string) => Promise<void>,
  ) {
    this.issues = new Issues((b, e, m) => this.chat(b, e, m), reloadPlugin);
  }
  fileIssue(title: string, body = '', kind = 'feature', traceback = '') {
    return this.issues.file(title, body, kind, traceback);
  }
  private writeTool = async (name: string, args: Fields): Promise<Fields> => {
    switch (name) {
      case 'write_file':
        return { ...diff(args.path, args.content), ...write(args.path, args.content, prefs().auto_backup) };
      case 'download_file': {
        const base = workspace();
        target(args.path);
        const bytes = await download(args.url);
        if (workspace() !== base || !prefs().web_enabled) throw Error('下载期间工作区或联网设置已变更');
        return write(args.path, bytes, prefs().auto_backup);
      }
      case 'save_plugin': {
        const result = savePlugin(args);
        this.publish({ type: 'plugins_updated' });
        return result;
      }
      case 'save_agent':
        return saveAgent(args.data);
      default:
        throw Error('未知写入操作');
    }
  };
  private async execute(
    name: string,
    args: Fields,
    state: Fields,
    request: Fields,
    mode?: string,
  ): Promise<Fields> {
    switch (name) {
      case 'list_dir':
        return entries(args.dir);
      case 'read_file':
        return read(args.path);
      case 'diff_file':
        return diff(args.path, args.content);
      case 'check_syntax':
        return syntax(args.path, args.content ?? read(args.path).content);
      case 'search_code': {
        const hits: Fields[] = [],
          query = String(args.query || '').trim(),
          limit = integer(args.limit || 40, 1, 100);
        if (!query) throw Error('缺少搜索词');
        for (const file of walk()) {
          let contents: string;
          try {
            contents = read(file.rel, true).content;
          } catch {
            continue;
          }
          for (const [idx, line] of contents.split(/\r?\n/).entries()) {
            if (line.toLowerCase().includes(query.toLowerCase()))
              hits.push({ path: file.rel, line: idx + 1, text: line.slice(0, 250) });
            if (hits.length >= limit) return { ok: true, hits };
          }
        }
        return { ok: true, hits };
      }
      case 'list_agents':
        return { ok: true, agents: agents() };
      case 'list_plugins':
        return { ok: true, plugins: plugins() };
      case 'list_history':
        return history(args.limit || 60);
      case 'get_builder_settings':
        return viewSettings();
      case 'web_search':
      case 'web_research':
      case 'fetch_url':
      case 'fetch_urls':
        return web(name, args);
      case 'generate_agent':
      case 'generate_plugin':
      case 'improve_agent':
      case 'improve_plugin': {
        const mode = name.endsWith('_plugin') ? 'plugin' : 'agent';
        const result = await generate(
          mode,
          name.startsWith('improve'),
          { ...args, model: request.model, provider: request.provider, think: request.think },
          context(request),
        );
        state.drafts[mode] = result.data;
        return { ok: true, mode, draft: result.data, rounds: result.rounds };
      }
      case 'write_file':
      case 'download_file':
      case 'save_agent':
      case 'save_plugin': {
        if (name === 'save_agent') args = { data: args.data || state.drafts.agent };
        if (name === 'save_plugin') args = state.drafts.plugin || {};
        if (name.startsWith('save_') && workspace() !== resolve(root))
          throw Error('安装应用组件需要选择应用工作区');
        if ((name === 'save_plugin' && !args.name) || (name === 'save_agent' && !args.data))
          throw Error('没有可保存的草稿');
        return gate(name, args, state.id, mode) || (await this.writeTool(name, args));
      }
      default:
        throw Error('未知工具 ' + name);
    }
  }
  private async chat(body: Fields, emit?: Emit, mode?: string) {
    const msg = String(body.message || '').trim();
    if (!msg) throw Error('消息为空');
    const sid = body.session || 'chat_' + randomUUID();
    if (this.active.has(sid)) throw Error('该会话已有构建正在进行');
    const state = getSession(sid);
    if (!state.id) Object.assign(state, newSession(msg.slice(0, 40), sid).state);
    this.active.add(sid);
    const steps: Fields[] = [],
      blocks: Fields[] = [],
      thinkings: Fields[] = [],
      turn: Fields[] = [];
    const selectedWorkspace = workspace();
    let reply = '',
      error = '';
    try {
      const base: Fields[] = [
        { role: 'system', content: builderPrompt },
        ...(state.messages || []).map((m: Fields) => {
          const { _reasoning, ...payload } = m;
          return payload;
        }),
      ];
      turn.push({ role: 'user', content: [msg, context(body)].filter(Boolean).join('\n\n') });
      const max = integer(body.max_steps || prefs().max_steps, 1, prefs().max_steps);
      for (let round = 1; round <= max; round++) {
        if (workspace() !== selectedWorkspace) throw Error('工作区已变更，请重新提交本轮请求');
        const assistant = await complete([...base, ...turn], {
          tools: builderTools,
          model: body.model,
          provider: body.provider,
          think: body.think,
          onDelta: emit
            ? (text, reason) => emit({ type: 'delta', kind: reason ? 'think' : 'content', round, text })
            : undefined,
        });
        const { reasoning_content, ...message } = assistant;
        if (reasoning_content) {
          const t = { round, text: String(reasoning_content).slice(0, 12000) };
          thinkings.push(t);
          blocks.push({ type: 'think', ...t });
          emit?.({ type: 'think_end', ...t });
        }
        turn.push(message);
        reply = String(message.content || '');
        if (!message.tool_calls?.length) break;
        let waiting = false;
        for (const call of message.tool_calls) {
          let args: Fields = {},
            result: Fields;
          const name = call.function.name;
          try {
            args = JSON.parse(call.function.arguments || '{}');
            emit?.({ type: 'tool_start', round, tool: name, args });
            if (workspace() !== selectedWorkspace) throw Error('工作区已变更');
            result = waiting
              ? { ok: false, blocked: true, error: '请先完成本轮审批' }
              : await this.execute(name, args, state, body, mode);
          } catch (err) {
            result = { ok: false, error: detail(err) };
          }
          const step = { round, tool: name, args, ok: !!result.ok, result: preview(result) };
          steps.push(step);
          blocks.push({ type: 'tool', ...step });
          emit?.({ type: 'tool_end', round, step });
          turn.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 6000) });
          if (result.pending) {
            waiting = true;
            reply = '操作已提交待确认，请在「待确认操作」中批准。';
          }
        }
        if (waiting) {
          turn.push({ role: 'assistant', content: reply });
          break;
        }
        if (round === max) throw Error('已达到本轮工具调用步数上限');
      }
    } catch (err) {
      error = detail(err);
    } finally {
      this.active.delete(sid);
    }
    if (turn.length) turn[0] = { role: 'user', content: msg };
    // An approval may have appended a note while the model was running.
    state.messages = [...(getSession(sid).messages || []), ...turn];
    if (!state.title || state.title === '新会话') state.title = msg.slice(0, 40);
    state.updated = Date.now() / 1000;
    writeJson(sessionPath(sid), state);
    record({
      event: 'chat',
      mode: 'chat',
      ok: !error,
      requirement: msg.slice(0, 200),
      model: body.model,
      key: sid,
      error,
      rounds: steps.length || 1,
    });
    const result = {
      ok: !error,
      error,
      session: sid,
      title: state.title,
      messages: state.messages,
      drafts: state.drafts,
      reply,
      steps,
      blocks,
      thinkings,
      has_reasoning: !!thinkings.length,
      streamed: !!emit,
    };
    emit?.({ type: 'done', payload: result });
    return result;
  }
  private async decision(id: string, body: Fields, accept: boolean) {
    const queued = pending().find((item) => item.id === id);
    let item: Fields, result: Fields;
    try {
      ({ item, result } = accept
        ? await approve(id, body.remember ? body.scope : 'once', this.writeTool)
        : { item: reject(id), result: { ok: false } });
    } catch (error) {
      if (queued?.session && !pending().some((item) => item.id === id))
        await this.issues.approved(queued.session, id, { error: detail(error) }, false);
      throw error;
    }
    if (item.session) {
      const state = getSession(item.session);
      if (state.id) {
        state.messages.push({
          role: 'user',
          content: (accept ? '已批准并执行：' : '已拒绝：') + item.reason,
        });
        state.updated = Date.now() / 1000;
        writeJson(sessionPath(item.session), state);
      }
      await this.issues.approved(item.session, item.id, result, accept);
    }
    return { ok: true, result };
  }
  async route(req: ApiRequest, emit?: Emit): Promise<unknown> {
    const { path, query, body: b, method } = req;
    if (path === '/api/fs/dirs' && method === 'GET') return directories(query.get('path') || '');
    if (path.startsWith('/api/self_coding/')) {
      const op = path.slice('/api/self_coding/'.length);
      try {
        if (method === 'GET' && op === 'issues') return this.issues.list(query.get('state'));
        if (method === 'POST' && op === 'file') return this.fileIssue(b.title, b.body, b.kind);
        if (method === 'POST' && ['approve', 'reject', 'retry'].includes(op))
          return this.issues.action(op, b.id);
      } catch (err) {
        return { ok: false, error: detail(err) };
      }
      return;
    }
    if (!path.startsWith('/api/builder/')) return;
    const op = path.slice('/api/builder/'.length);
    try {
      if (method === 'GET')
        switch (op) {
          case 'file/read':
            return read(query.get('path') || '', true);
          case 'files': {
            const files: Fields[] = [];
            for (const f of walk()) {
              if (f.size <= 160000 && /\.(?:tsx?|json|md|css|html|js|txt)$/i.test(f.rel))
                files.push({ path: f.rel, size: f.size });
              if (files.length >= 150) break;
            }
            return { ok: true, files, root: workspace(), is_custom: workspace() !== resolve(root) };
          }
          case 'history':
            return history(query.get('limit') || 60);
          case 'sessions':
            return listSessions();
          case 'session':
            return { ok: true, state: getSession(query.get('name') || '') };
          case 'settings':
            return viewSettings();
          case 'approvals': {
            const items = pending();
            return { ok: true, pending: items, count: items.length };
          }
          case 'rules': {
            const items = rules();
            return { ok: true, rules: items, count: items.length };
          }
        }
      if (method !== 'POST') return;
      switch (op) {
        case 'chat':
        case 'chat/stream':
          return await this.chat(b, emit);
        case 'session/new':
          return newSession(b.title);
        case 'session/delete':
          if (this.active.has(b.name)) throw Error('该会话正在构建');
          rmSync(sessionPath(b.name), { force: true });
          return { ok: true };
        case 'settings/save':
          update(b);
          return viewSettings();
        case 'rules/delete':
          return dropRules(safeId(b.id));
        case 'rules/clear':
          return dropRules();
        case 'approval/clear': {
          const queued = pending(),
            result = clearApprovals();
          for (const item of queued)
            if (item.session)
              await this.issues.approved(item.session, item.id, { error: '待审批操作已清除' }, false);
          return result;
        }
        case 'approval/approve':
        case 'approval/reject':
          return await this.decision(b.id, b, op.endsWith('approve'));
        case 'approval/approve_all': {
          const results = [];
          for (const item of pending()) {
            try {
              results.push(await this.decision(item.id, b, true));
            } catch (err) {
              results.push({ ok: false, error: detail(err) });
            }
          }
          return { ok: results.every((r) => r.ok), count: results.length, results };
        }
        case 'workspace/list':
          return entries(b.dir);
        case 'workspace/read':
          return read(b.path);
        case 'workspace/diff':
          return diff(b.path, b.content || '');
        case 'workspace/write':
          return write(b.path, b.content || '', b.backup !== false);
        case 'plugin/files': {
          const base = 'plugins/' + safeId(b.name);
          return {
            ok: true,
            name: b.name,
            files: [...walk(base)].map((f) => ({
              ...f,
              rel: f.rel.slice(base.length + 1),
              text: /\.(?:ts|json|md|txt|css|js|html)$/i.test(f.rel),
            })),
          };
        }
        case 'agent/save':
          return saveAgent(b.data);
        case 'agent/import':
          return saveAgent({ ...b.agent, name: b.agent?.name || b.agent?.id });
        case 'agent/connect_external':
          return connect(b);
        case 'plugin/save':
          return await this.writeTool('save_plugin', b);
        case 'plugin/generate':
        case 'agent/generate':
        case 'plugin/improve':
        case 'agent/improve': {
          const mode = op.startsWith('agent') ? 'agent' : 'plugin';
          const out = await generate(mode, op.endsWith('improve'), b, context(b));
          record({
            event: op.split('/')[1],
            mode,
            ok: true,
            rounds: out.rounds,
            requirement: b.requirement || b.instruction,
            artifact: out.data.name,
          });
          return out;
        }
      }
    } catch (err) {
      const result = { ok: false, error: detail(err) };
      emit?.({ type: 'done', payload: result });
      return result;
    }
  }
}
