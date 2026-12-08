import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { Fields } from '../src/storage.ts';

const tmp = mkdtempSync(join(tmpdir(), 'fat-fish-vision-'));
process.env.FAT_FISH_DATA_DIR = join(tmp, 'data');
process.env.FAT_FISH_ENGINE_DIR = join(tmp, 'engine');
const { completeVision, localVisionPath, preloadVision, captionVisionMessages } =
  await import('../src/vision.ts');
const { saveSettings } = await import('../src/storage.ts');
after(() => rmSync(tmp, { recursive: true, force: true }));

test('desktop vision prioritizes cloud, falls back to local and honors a local-only configuration', async () => {
  const calls: string[] = [],
    bodies: Fields[] = [];
  let cloudUp = true;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    const local = req.url === '/local/v1/chat/completions';
    calls.push(local ? 'local' : 'cloud');
    if (!local && !cloudUp) {
      res.writeHead(503);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: local ? '本地已看图' : '云端已看图' } }],
      }),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    saveSettings({
      ENABLE_LOCAL_VL: true,
      ENABLE_CLOUD_VL: true,
      LOCAL_VL_MODEL: 'offline-vision',
      LOCAL_VL_BASE_URL: url + '/local/v1',
      AI_PROVIDERS: {
        vision: {
          api_key: 'fixture',
          base_url: url + '/cloud/v1',
          default_model: 'fixture',
          capabilities: ['vision'],
        },
      },
      AI_CAPABILITY_ROUTING: { vision: ['vision'] },
    });
    const messages = [
      {
        role: 'user',
        content: [
          { type: 'text', text: '这是什么？' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA==' } },
        ],
      },
    ];
    assert.equal((await completeVision(messages)).content, '云端已看图');
    assert.deepEqual(calls, ['cloud']);
    cloudUp = false;
    assert.equal((await completeVision(messages)).content, '本地已看图');
    assert.deepEqual(calls, ['cloud', 'cloud', 'local']);
    assert.deepEqual(bodies.at(-1)?.messages, messages);
    assert.equal(bodies.at(-1)?.model, 'offline-vision');
    saveSettings({ ENABLE_CLOUD_VL: false });
    cloudUp = true;
    assert.equal((await completeVision(messages)).content, '本地已看图');
    assert.deepEqual(calls, ['cloud', 'cloud', 'local', 'local']);
    saveSettings({ LOCAL_VL_BASE_URL: 'https://example.com/v1' });
    await assert.rejects(() => completeVision(messages), /回环/);
    saveSettings({ ENABLE_LOCAL_VL: false });
    await assert.rejects(() => completeVision(messages), /开启/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
test('resource pack resolves Hugging Face snapshots and reports incompatible PyTorch weights', async () => {
  const cache = join(tmp, 'cache'),
    base = join(cache, 'hub', 'models--Fixture--Caption'),
    hash = 'abc1234',
    snapshot = join(base, 'snapshots', hash);
  mkdirSync(snapshot, { recursive: true });
  mkdirSync(join(base, 'refs'));
  writeFileSync(join(base, 'refs', 'main'), hash);
  writeFileSync(join(snapshot, 'config.json'), '{}');
  assert.throws(() => localVisionPath('Fixture/Caption', cache), /ONNX/);
  mkdirSync(join(snapshot, 'onnx'));
  assert.equal(localVisionPath('Fixture/Caption', cache), snapshot);
  assert.equal(localVisionPath(snapshot, cache), snapshot);
  saveSettings({
    ENABLE_LOCAL_VL: true,
    PRELOAD_LOCAL_VL: true,
    LOCAL_VL_MODEL: 'Fixture/Missing',
    LOCAL_VL_BASE_URL: '',
    HF_HOME: cache,
  });
  await assert.rejects(preloadVision, /ONNX/);
});
test('local world vision forwards tools and carries tool-only replies into the next round', async () => {
  const seen: Fields[] = [];
  const tools = [
    { type: 'function', function: { name: 'get_status', parameters: { type: 'object', properties: {} } } },
  ];
  const toolCall = { id: 'check-1', type: 'function', function: { name: 'get_status', arguments: '{}' } };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(payload);
    const message =
      payload.messages.at(-1).role === 'tool'
        ? { role: 'assistant', content: '已读取状态' }
        : { role: 'assistant', content: null, tool_calls: [toolCall] };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    saveSettings({
      ENABLE_CLOUD_VL: false,
      ENABLE_LOCAL_VL: true,
      LOCAL_VL_BASE_URL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
    });
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } };
    const history: Fields[] = [{ role: 'user', content: [image] }];
    const first = await completeVision(history, { tools });
    assert.deepEqual(first.tool_calls, [toolCall]);
    assert.deepEqual(seen[0].tools, tools);
    history.push(first, { role: 'tool', tool_call_id: toolCall.id, content: '就绪' });
    assert.equal((await completeVision(history, { tools })).content, '已读取状态');
    assert.deepEqual(seen[1].messages, history);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
test('ONNX caption fallback handles all world photo formats and historical attachments before a tool response', async () => {
  const formats = ['jpeg', 'png', 'gif', 'webp'] as const;
  const photoParts: Fields[] = [];
  for (const format of formats) {
    const photo = await sharp({ create: { width: 3, height: 3, channels: 3, background: 'red' } })
      .toFormat(format)
      .toBuffer();
    photoParts.push({
      type: 'image_url',
      image_url: { url: 'data:image/' + format + ';base64,' + photo.toString('base64') },
    });
  }
  const intro = { role: 'user', content: [{ type: 'text', text: '看这些附件' }, ...photoParts] };
  const messages: Fields[] = [
    intro,
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'one', function: { name: 'get_status', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'one', content: '已连接' },
  ];
  const seen: string[] = [];
  const cache = new WeakMap<Fields, string>();
  const captioned = await captionVisionMessages(
    messages,
    async (blob) => {
      const format = (await sharp(Buffer.from(await blob.arrayBuffer())).metadata()).format;
      assert.equal(blob.type, 'image/' + format);
      seen.push(format!);
      return '附件 ' + format;
    },
    cache,
  );
  assert.deepEqual(seen, formats);
  assert.match(captioned.messages[0].content, /看这些附件/);
  assert.match(captioned.messages[0].content, /附件 webp/);
  assert.deepEqual(captioned.messages.slice(1), messages.slice(1));
  assert.ok(!JSON.stringify(captioned.messages).includes('base64'));
  assert.deepEqual(
    (await captionVisionMessages(messages, async () => assert.fail('重复对同一附件推理'), cache)).messages,
    captioned.messages,
  );
  await assert.rejects(
    () =>
      captionVisionMessages(
        [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:text/html;base64,AA==' } }],
          },
        ],
        async () => '',
      ),
    /附件/,
  );
});
