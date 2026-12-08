import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import type { ApiRequest, Fields } from '../src/storage.ts';

test('旧版 SQLite、JSONL 和会话的导入、导出与多 Bot 隔离', async (t) => {
  const temp = mkdtempSync(join(tmpdir(), 'fat-fish-memory-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  process.env.FAT_FISH_DATA_DIR = join(temp, 'data');
  process.env.FAT_FISH_ENGINE_DIR = join(temp, 'engine');
  const { botDir, writeJson, settings, saveSettings } = await import('../src/storage.ts');
  const { appendHistory, history, recentTurns, memoryRoute, memoryPrompt } = await import('../src/memory.ts');
  const { providerRoute, complete, modelCapabilities } = await import('../src/providers.ts');
  const { configRoute } = await import('../src/config.ts');
  const req = (path: string, body?: Fields, bot = 'feiyu'): ApiRequest => ({
    path,
    method: body ? 'POST' : 'GET',
    query: new URLSearchParams(),
    body: body || {},
    bot,
  });
  const dir = botDir('feiyu'),
    dbDir = join(dir, 'memory', 'time_indexed');
  mkdirSync(dbDir, { recursive: true });
  const db = new DatabaseSync(join(dbDir, 'alice.db'));
  db.exec(
    "CREATE TABLE history(id INTEGER PRIMARY KEY, role TEXT, content TEXT, message_type TEXT, timestamp REAL, time_str TEXT); INSERT INTO history VALUES(1,'user','旧 SQLite','','2','t')"
  );
  db.close();
  mkdirSync(join(dir, 'chat_history'));
  writeFileSync(
    join(dir, 'chat_history', 'alice.jsonl'),
    JSON.stringify({ role: 'user', content: '旧 JSONL', timestamp: 1 }) + '\n'
  );
  writeJson(join(dir, 'memory_session_previous.json'), {
    store: { 'user:alice': [{ role: 'user', content: '旧短期记忆' }] },
    summary: {},
    topic: {},
  });
  appendHistory('feiyu', 'alice', 'assistant', '新消息');
  assert.deepEqual(
    history('feiyu', 'alice', 5).map((r) => r.content),
    ['旧 JSONL', '旧 SQLite', '新消息']
  );
  assert.equal(recentTurns('feiyu', 'alice', 5)[0].content, '旧短期记忆');
  assert.equal(history('second', 'alice', 5).length, 0);
  appendHistory('feiyu', 'bili:24', 'user', '原始平台命名空间');
  appendHistory('feiyu', 'bili_24', 'user', '另一位用户');
  assert.deepEqual(
    history('feiyu', 'bili:24', 5).map((r) => r.content),
    ['原始平台命名空间']
  );
  assert.deepEqual(
    history('feiyu', 'bili_24', 5).map((r) => r.content),
    ['另一位用户']
  );
  assert.equal(
    (
      await memoryRoute(
        req('/api/memory/import_chatlog', {
          text: 'Alice 喜欢游泳。Alice 喜欢游泳。',
          target: 'profile',
          uid: 'alice',
        })
      )
    )?.added,
    1
  );
  assert.match(memoryPrompt('feiyu', 'alice'), /游泳/);
  const backup = (await memoryRoute(req('/api/memory/export'))) as Fields;
  assert.deepEqual(Object.keys(backup.history).sort(), ['alice', 'bili:24', 'bili_24']);
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await memoryRoute(req('/api/memory/import', { data: backup, mode: 'merge' }, 'second')))?.ok,
      true
    );
  assert.equal(history('second', 'alice', 5).length, 3);
  assert.equal(configRoute(req('/api/config/save', { values: { ENABLE_FULL_HISTORY: false } }))?.ok, true);
  appendHistory('second', 'alice', 'user', '仅短期');
  assert.equal(history('second', 'alice', 5).length, 3);
  assert.equal(recentTurns('second', 'alice', 1)[0].content, '仅短期');

  await t.test('跨协议故障转移、掩码密钥、工具往返和总结沉淀', async (t) => {
    let received: Fields = {};
    const server = createServer(async (r, s) => {
      const chunks: Buffer[] = [];
      for await (const chunk of r) chunks.push(chunk);
      received = JSON.parse(Buffer.concat(chunks).toString());
      if (r.url === '/chat/completions') {
        s.writeHead(503).end();
        return;
      }
      assert.equal(r.url, '/v1/messages');
      assert.equal(r.headers['x-api-key'], 'test-only');
      s.writeHead(200, { 'content-type': 'application/json' });
      s.end(
        JSON.stringify({
          content: received.tools
            ? [{ type: 'tool_use', id: 'c', name: 'foo', input: { x: 1 } }]
            : [{ type: 'text', text: '总结文本' }],
        })
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    t.after(() => new Promise<void>((done) => server.close(() => done())));
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const add = (name: string, style: string, key: string) =>
      providerRoute(
        req('/api/providers', {
          name,
          model: 'test',
          api_key: key,
          api_style: style,
          base_url: url,
          capabilities: ['chat'],
        })
      );
    assert.equal(add('a', 'anthropic', 'test-only')?.ok, true);
    assert.equal(add('a', 'anthropic', '****')?.ok, true);
    assert.equal(add('b', 'openai', 'key')?.ok, true);
    const view = providerRoute(req('/api/providers'));
    assert.ok(!JSON.stringify(view).includes('test-only'));
    assert.equal(settings().AI_PROVIDERS.a.api_key, 'test-only');
    const result = await complete(
      [
        { role: 'system', content: 'rules' },
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'old', function: { name: 'foo', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'old', content: 'result' },
      ],
      {
        tools: [
          { type: 'function', function: { name: 'foo', description: '', parameters: { type: 'object' } } },
        ],
      }
    );
    assert.equal(received.messages.at(-1).content[0].type, 'tool_result');
    assert.deepEqual(result.tool_calls[0].function, { name: 'foo', arguments: '{"x":1}' });
    const summary = (await memoryRoute(
      req('/api/summary/run', { uid: 'alice', save_to: 'notes' })
    )) as Fields;
    assert.equal(summary.summary, '总结文本');
    assert.ok(readFileSync(join(dir, 'important_notes.json'), 'utf8').includes('总结文本'));
    saveSettings({ AI_CAPABILITY_ROUTING: { chat: ['b'] } });
    assert.equal((await complete([{ role: 'user', content: 'ping' }])).content, '总结文本');
    const file = join(temp, 'old-models.json');
    writeJson(file, {
      AI_PROVIDERS: {
        legacy: {
          api_key: 'test-legacy',
          models: { chat: 'legacy-chat', vision: 'legacy-vl' },
          capabilities: ['vision', 'chat'],
        },
      },
    });
    saveSettings({
      AI_PROVIDERS_JSON_PATH: file,
      AI_CAPABILITY_ROUTING: { chat: ['legacy'], vision: ['legacy'] },
    });
    assert.deepEqual(modelCapabilities(), {
      chatModel: 'legacy-chat',
      visionModel: 'legacy-vl',
      acceptsImages: true,
    });
    saveSettings({ ENABLE_CLOUD_VL: false });
    assert.equal(modelCapabilities().acceptsImages, false);
    saveSettings({ ENABLE_LOCAL_VL: true });
    assert.equal(modelCapabilities().acceptsImages, true);
  });
});
