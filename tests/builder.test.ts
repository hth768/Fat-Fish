import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Fields } from '../src/storage.ts';

const tmp = mkdtempSync(join(tmpdir(), 'fat-fish-builder-'));
process.env.FAT_FISH_DATA_DIR = join(tmp, 'data');
process.env.FAT_FISH_ENGINE_DIR = join(tmp, 'engine');
const { Builder, builderTools } = await import('../src/builder.ts');
const { gate } = await import('../src/builder/approvals.ts');
const { saveSettings, writeAtomic, dataDir } = await import('../src/storage.ts');
const { Issues } = await import('../src/builder/issues.ts');
const { syntax } = await import('../src/builder/artifacts.ts');
const { download } = await import('../src/builder/web.ts');
writeAtomic(
  join(dataDir, 'self_coding', 'issues.jsonl'),
  JSON.stringify({ id: 'interrupted', state: 'open', title: '上次未完成' }) + '\n',
);
const builder = new Builder(() => {});
const call = async (path: string, method = 'GET', body: Fields = {}, q = '') =>
  (await builder.route({
    path: '/api/' + path,
    method,
    body,
    query: new URLSearchParams(q),
    bot: 'feiyu',
  })) as Fields;
after(() => rmSync(tmp, { recursive: true, force: true }));

test('read-only and remembered approvals stay within the selected workspace', async () => {
  const current = join(tmp, 'workspace-a'),
    next = join(tmp, 'workspace-b');
  mkdirSync(current);
  mkdirSync(next);
  await call('builder/settings/save', 'POST', { workspace: current, permission_mode: 'plan' });
  const args = { path: 'dir/file.txt', content: 'a' };
  assert.equal(gate('write_file', args, 's')?.blocked, true);
  await call('builder/settings/save', 'POST', { permission_mode: 'default' });
  const queued = gate('write_file', args, 's')!;
  assert.equal(queued.pending, true);
  assert.equal(existsSync(join(current, args.path)), false);
  await call('builder/settings/save', 'POST', { workspace: next });
  assert.equal((await call('builder/approval/approve', 'POST', { id: queued.approval_id })).ok, false);
  await call('builder/settings/save', 'POST', { workspace: current });
  assert.equal(
    (await call('builder/approval/approve', 'POST', { id: queued.approval_id, remember: true, scope: 'dir' }))
      .ok,
    true,
  );
  assert.equal(readFileSync(join(current, args.path), 'utf8'), 'a');
  assert.equal(gate('write_file', { path: 'dir/other.txt', content: 'b' }, 's'), undefined);
  assert.equal(gate('write_file', { path: 'other/file.txt', content: 'x' }, 's')?.pending, true);
  await call('builder/settings/save', 'POST', { workspace: next });
  assert.equal(gate('write_file', args, 's')?.pending, true);
  for (const path of [
    '../out.ts',
    'dir/../../out',
    'data/settings.json',
    '.git/config',
    'foo:stream',
    'sub/.env.local',
    '.git /config',
  ]) {
    assert.equal((await call('builder/workspace/write', 'POST', { path, content: 'x' })).ok, false, path);
  }
  await call('builder/approval/clear', 'POST');
  assert.equal((await call('builder/approvals')).count, 0);
});
test('model invokes scoped TS tools, receives results, and the session survives a new Builder', async () => {
  const dir = join(tmp, 'chat-project');
  mkdirSync(dir);
  writeFileSync(join(dir, 'hello.ts'), "export const greeting = '你好';");
  await call('builder/settings/save', 'POST', { workspace: dir, permission_mode: 'plan' });
  const seen: Fields[] = [];
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const b = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(b);
    const message =
      seen.length === 1
        ? {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'call1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"hello.ts"}' },
              },
            ],
          }
        : { role: 'assistant', content: '读取到你好' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (api.address() as AddressInfo).port + '/v1';
    saveSettings({
      AI_PROVIDERS: {
        local: { api_key: 'test', base_url: url, default_model: 'test', capabilities: ['chat'] },
      },
      AI_CAPABILITY_ROUTING: { chat: ['local'] },
    });
    const out = await call('builder/chat', 'POST', {
      message: '看一下 hello.ts',
      provider: 'local',
      session: 'read_file',
    });
    assert.equal(out.ok, true, out.error);
    assert.equal(out.steps[0].tool, 'read_file');
    assert.match(seen[1].messages.at(-1).content, /你好/);
    assert.equal(out.reply, '读取到你好');
    assert.equal(new Set(builderTools.map((t) => t.function.name)).size, 21);
    const fresh = new Builder(() => {});
    const saved = (await fresh.route({
      path: '/api/builder/session',
      method: 'GET',
      body: {},
      query: new URLSearchParams('name=read_file'),
      bot: 'feiyu',
    })) as Fields;
    assert.equal(saved.state.messages.at(-1).content, '读取到你好');
  } finally {
    api.closeAllConnections();
    api.close();
  }
});
test('Issue submission, rejection, TS syntax checks and downloads enforce their contracts', async () => {
  saveSettings({ BOT_SELF_CODING_ENABLED: false });
  assert.equal((await call('self_coding/file', 'POST', { title: '插件' })).ok, false);
  saveSettings({ BOT_SELF_CODING_ENABLED: true, BOT_SELF_CODING_ISSUE_AUTO: false });
  const filed = await call('self_coding/file', 'POST', { title: '问候插件' });
  assert.equal(filed.state, 'pending');
  assert.equal((await call('self_coding/reject', 'POST', { id: filed.issue_id })).ok, true);
  assert.equal((await call('self_coding/issues', 'GET', {}, 'state=rejected')).issues[0].title, '问候插件');
  assert.throws(() => syntax('plugin.ts', 'export const = ;'));
  assert.equal(syntax('plugin.ts', 'export const x: number = 1').ok, true);
  await assert.rejects(() => download('http://127.0.0.1/'), /公网/);
});
test('interrupted Issues can retry and approvals resolve only the matching saved operation', async () => {
  const failed = await call('self_coding/issues', 'GET', {}, 'state=failed');
  assert.equal(failed.issues.find((i: Fields) => i.id === 'interrupted').result, '上一次构建已中断，可重试');
  saveSettings({
    BOT_SELF_CODING_ENABLED: true,
    BOT_SELF_CODING_ISSUE_AUTO: true,
    BOT_SELF_CODING_AUTO_LOAD: true,
  });
  const loaded: string[] = [];
  const issues = new Issues(
    async () => ({
      ok: true,
      steps: [
        { ok: false, tool: 'save_plugin', result: { pending: true, approval_id: 'approved-operation' } },
      ],
    }),
    async (name) => {
      loaded.push(name);
    },
  );
  const issue = issues.file('生成原生问候插件');
  await new Promise((resolve) => setImmediate(resolve));
  const record = issues.list().issues.find((i) => i.id === issue.issue_id)!;
  assert.equal(record.waiting_approval, 'approved-operation');
  const saved = { ok: true, name: 'greeting', files: ['plugin.ts', 'manifest.json'] };
  await issues.approved(record.session, 'different-operation', saved, true);
  assert.deepEqual(loaded, []);
  await issues.approved(record.session, record.waiting_approval, saved, true);
  assert.deepEqual(loaded, ['greeting']);
  assert.equal(issues.list().issues.find((i) => i.id === issue.issue_id)?.state, 'done');
});
