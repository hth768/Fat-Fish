import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Fields } from '../src/storage.ts';

const tmp = mkdtempSync(join(tmpdir(), 'fat-fish-context-'));
process.env.FAT_FISH_DATA_DIR = join(tmp, 'data');
process.env.FAT_FISH_ENGINE_DIR = join(tmp, 'engine');
const { learnFromTurn, prepareChatContext, identityMemoryId, identityCommand } =
  await import('../src/chat-context.ts');
const { settings, saveSettings, botDir, readJson } = await import('../src/storage.ts');
const { appendHistory, readSession, updateSession, memoryPrompt } = await import('../src/memory.ts');
after(() => rmSync(tmp, { recursive: true, force: true }));
test('MC and QQ identities require confirmation by each account', () => {
  const uid = '123456';
  assert.match(identityCommand('feiyu', uid, '/绑定 mc:testuser') || '', /申请/);
  assert.equal(identityMemoryId('mc:testuser'), 'mc:testuser');
  assert.equal(identityCommand('feiyu', 'mc:stranger', '确认绑定'), undefined);
  assert.equal(identityCommand('feiyu', uid, '同意绑定'), undefined);
  assert.match(identityCommand('feiyu', 'mc:testuser', '确认绑定') || '', /双向确认/);
  assert.equal(identityMemoryId('mc:testuser'), uid);
  assert.match(identityCommand('feiyu', uid, '/解除绑定 mc:testuser') || '', /已解除/);
  assert.equal(identityMemoryId('mc:testuser'), 'mc:testuser');
  assert.match(identityCommand('feiyu', uid, '/修改档案 性格:活泼') || '', /主人/);
  assert.match(identityCommand('feiyu', 'app_owner', '/修改档案 性格:活泼') || '', /更新/);
  assert.match(identityCommand('feiyu', 'app_owner', '/我的档案') || '', /活泼/);
});
test('extraction and compression are bot scoped, use actual provider routing, and keep existing facts', async () => {
  const api = createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const q = JSON.parse(Buffer.concat(chunks).toString());
    const prompt = String(q.messages[0].content);
    let out;
    if (prompt.includes('可证实的长期记忆'))
      out = JSON.stringify({
        facts: ['喜欢茶'],
        notes: [{ text: '周日一起喝茶', category: '约定' }],
        affinity: { delta: 2, reason: '邀请我' },
        notebook: ['试试乌龙茶'],
        mood: { emotion: '开心', strength: 1, why: '被邀喝茶' },
      });
    else if (prompt.includes('明确换话题')) out = 'CHANGE';
    else if (prompt.includes('旧摘要')) out = '约好周日喝茶。';
    else
      out = JSON.stringify({
        reflections: [{ type: 'preference', content: '习惯提前约时间', rule: '提前核对时间' }],
      });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: out } }] }));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  try {
    saveSettings({
      ...settings(),
      MAX_HISTORY: 4,
      REFLECTION_INTERVAL: 1,
      AI_PROVIDERS: {
        local: {
          api_style: 'openai',
          api_key: 'fixture',
          base_url: 'http://127.0.0.1:' + (api.address() as AddressInfo).port + '/v1',
          default_model: 'test',
          capabilities: ['chat', 'role'],
        },
      },
      AI_CAPABILITY_ROUTING: { chat: ['local'], role: ['local'] },
    });
    appendHistory('tea', 'user1', 'user', '喜欢茶');
    appendHistory('tea', 'user1', 'assistant', '周日一起喝茶。');
    await learnFromTurn('tea', 'user1', '喜欢茶', '周日一起喝茶。');
    assert.match(memoryPrompt('tea', 'user1'), /喜欢茶/);
    assert.doesNotMatch(memoryPrompt('different', 'user1'), /喜欢茶/);
    const read = (name: string) => readJson<Fields>(join(botDir('tea'), name), {});
    assert.equal(read('affinity.json').entries.user1.score, 2);
    assert.equal(read('reflection_data.json').stats.total_reflections, 1);
    assert.ok(read('persona_data.json').personas.user1.traits.includes('习惯提前约时间'));
    updateSession('tea', 'user1', (s) => {
      s.topic = '饮茶';
    });
    await prepareChatContext('tea', 'user1', '聊聊天气');
    const session = readSession('tea', 'user1');
    assert.equal(session.summary, '约好周日喝茶。');
    assert.equal(session.turns.length, 0);
  } finally {
    api.closeAllConnections();
    api.close();
  }
});
