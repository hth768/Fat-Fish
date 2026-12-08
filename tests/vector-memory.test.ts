import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

test('兼容 FP16、数组格式，按用户融合 BM25 和向量相似度并写回旧文件', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fat-fish-vector-'));
  process.env.FAT_FISH_DATA_DIR = join(dir, 'data');
  process.env.FAT_FISH_ENGINE_DIR = join(dir, 'engine');
  const { botDir, writeJson, saveSettings, readJson } = await import('../src/storage.ts');
  const {
    addVector,
    clearVectors,
    embeddings,
    hybridSearch,
    indexHistory,
    semanticSearch,
    searchSimilar,
    vectorStats,
  } = await import('../src/vector-memory.ts');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(botDir('test'), 'vector_memory.json');
  writeJson(file, {
    model_name: 'demo',
    vectors: {
      amy: [
        { text: '喜欢蓝色', vector: Buffer.from([0, 60, 0, 0]).toString('base64') },
        { text: '阅读小说', vector: [0, 10] },
        { text: '踩单车', vector: [-1, 0] },
      ],
    },
  });
  saveSettings({ USE_LOCAL_VECTOR_MODEL: false });
  assert.deepEqual(searchSimilar('test', 'amy', [1, 0]), [['喜欢蓝色', 1]]);
  assert.deepEqual(await hybridSearch('test', 'amy', '阅读', 2), ['阅读小说']);
  assert.equal(vectorStats('other').total_vectors, 0);
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.equal(req.url, '/v1/embeddings');
    assert.equal(req.headers.authorization, 'Bearer local-test');
    const { input, model } = JSON.parse(body);
    assert.equal(model, 'test-model');
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({
        data: input
          .map((text: string, index: number) => ({ index, embedding: text === 'red' ? [0, -2] : [3, 0] }))
          .reverse(),
      })
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  saveSettings({
    EMBEDDING_BASE_URL: 'http://127.0.0.1:' + addr.port + '/v1',
    EMBEDDING_API_KEY: 'local-test',
    EMBEDDING_MODEL: 'test-model',
    MAX_VECTORS_PER_USER: 2,
  });
  assert.deepEqual(await embeddings(['blue', '', 'red']), [[1, 0], null, [0, -1]]);
  assert.deepEqual(await semanticSearch('test', 'amy', 'sky'), ['喜欢蓝色']);
  assert.deepEqual(await hybridSearch('test', 'amy', '阅读', 2), ['阅读小说', '喜欢蓝色']);
  await indexHistory('test', 'bob', ['blue', 'red']);
  addVector('test', 'bob', 'green', [0, 5]);
  assert.deepEqual(
    readJson<any>(file, {}).vectors.bob.map((r: any) => r.text),
    ['red', 'green']
  );
  clearVectors('test', 'amy');
  assert.equal(vectorStats('test').total_vectors, 2);
  assert.deepEqual(await hybridSearch('test', 'amy', '阅读'), []);

  const { registerMemoryServer, indexTurn, recallHistory } = await import('../src/vector-client.ts');
  const calls: string[] = [];
  const rpc = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    calls.push(request.func);
    assert.equal(request.kwargs.agent_id, 'test');
    res.setHeader('Content-Type', 'application/json');
    res.end(
      JSON.stringify({ ok: true, result: request.func === 'index_history' ? null : ['子进程中的回忆'] })
    );
  });
  await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));
  const endpoint = rpc.address();
  assert.ok(endpoint && typeof endpoint === 'object');
  const unregister = registerMemoryServer(() => endpoint.port);
  t.after(() => rpc.close());
  try {
    await indexTurn('test', 'rpc-user', ['blue']);
    assert.equal(vectorStats('test').total_vectors, 2);
    assert.deepEqual(await recallHistory('test', 'rpc-user', 'blue', 2), ['子进程中的回忆']);
    assert.deepEqual(calls, ['index_history', 'hybrid_search']);
  } finally {
    unregister();
  }
  assert.deepEqual(await recallHistory('test', 'bob', 'red', 1), ['red']);
});
