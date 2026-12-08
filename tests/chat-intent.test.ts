import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { IntentInput } from '../src/chat-intent.ts';

const tmp = mkdtempSync(join(tmpdir(), 'fat-fish-intent-'));
process.env.FAT_FISH_DATA_DIR = join(tmp, 'data');
process.env.FAT_FISH_ENGINE_DIR = join(tmp, 'engine');
const { resolveChatIntent } = await import('../src/chat-intent.ts');
const { saveSettings } = await import('../src/storage.ts');
after(() => rmSync(tmp, { recursive: true, force: true }));
test('only explicit local operator requests submit an Issue; duplicate requests are idempotent', async () => {
  saveSettings({ BOT_SELF_CODING_ENABLED: true });
  let calls = 0;
  const input: IntentInput = {
    bot: 'feiyu',
    uid: 'app_owner',
    text: '帮我开发一个饮茶记录插件',
    localOwner: true,
    capabilities: ['天气预报'],
    fileIssue: () => {
      calls++;
      return { ok: true, issue_id: 'SC-fixture', auto: false };
    },
  };
  for (const untrusted of [
    { uid: '112345', localOwner: false },
    { uid: 'app_owner', localOwner: false },
    { uid: 'qq:112345', localOwner: true },
  ])
    assert.equal((await resolveChatIntent({ ...input, ...untrusted })).reply, undefined);
  assert.equal(calls, 0);
  assert.equal((await resolveChatIntent({ ...input, text: '不要开发这个插件' })).reply, undefined);
  assert.match((await resolveChatIntent(input)).reply || '', /SC-fixture/);
  assert.match((await resolveChatIntent(input)).reply || '', /审核/);
  assert.equal(calls, 1);
  const available = await resolveChatIntent({ ...input, text: '帮我做个天气预报插件' });
  assert.equal(available.reply, undefined);
  assert.match(available.prompt, /已启用扩展/);
  assert.match((await resolveChatIntent({ ...input, text: '现在几点了？' })).reply || '', /现在是/);
});
test('explicit search uses the configured read-only backend and preserves source links', async () => {
  const api = createServer((req, res) => {
    assert.equal(req.url, '/v4/chat/completions');
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        choices: [{ message: { content: 'fixture answer' } }],
        web_search: [{ link: 'https://example.org/source' }],
      }),
    );
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  try {
    saveSettings({
      GLM_BASE_URL: 'http://127.0.0.1:' + (api.address() as AddressInfo).port + '/v4',
      GLM_API_KEY: 'test',
      ENABLE_KNOWLEDGE_LEARN: false,
    });
    const r = await resolveChatIntent({
      bot: 'feiyu',
      uid: 'app_owner',
      text: '/搜索 fixture',
      capabilities: [],
      localOwner: true,
      fileIssue: () => {
        throw Error('unexpected Issue');
      },
    });
    assert.match(r.reply || '', /fixture answer/);
    assert.match(r.reply || '', /https:\/\/example.org\/source/);
  } finally {
    api.closeAllConnections();
    api.close();
  }
});
