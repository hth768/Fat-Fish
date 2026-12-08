import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Fields } from '../src/storage.ts';

test('本机命令、记忆隔离、提醒恢复以及 MC 控制契约', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fat-fish-commands-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.FAT_FISH_DATA_DIR = join(dir, 'data');
  process.env.FAT_FISH_ENGINE_DIR = join(dir, 'engine');
  const { command, startReminders } = await import('../src/commands.ts');
  const { Plugins } = await import('../src/plugins.ts'),
    { Builder } = await import('../src/builder.ts');
  const { settings, saveSettings, botDir, readJson, writeJson } = await import('../src/storage.ts');
  const ctx = {
    plugins: new Plugins(
      () => {},
      async () => '',
    ),
    builder: new Builder(() => {}),
  };
  const run = (text: string, uid = 'app_owner', bot = 'feiyu') => command(text, uid, bot, ctx);
  assert.equal(await run('你好'), undefined);
  assert.match((await run('/记住 工作：周三开会'))!, /已记住/);
  assert.equal(await run('/我的笔记'), '1. 周三开会');
  assert.match((await run('/重要信息', 'alice'))!, /还没有/);
  assert.match((await run('/重要信息', 'app_owner', 'other'))!, /还没有/);
  assert.match((await run('/忘记 1'))!, /删除 1 条/);
  assert.match((await run('/开启自我编程 full', 'alice'))!, /仅限/);
  assert.equal(settings().BOT_SELF_CODING_ENABLED, undefined);
  assert.match((await run('/开启自我编程 错误档位'))!, /可用权限档/);
  await run('/开启自我编程 plan');
  await run('/自我编程设置 自动执行 关 自动装载 关');
  const result = await run('/提Issue 示例需求');
  const id = result?.match(/SC-[\da-f]+/)?.[0];
  assert.ok(id);
  assert.match((await run('/待确认Issue'))!, new RegExp(id));
  assert.match((await run('/拒绝Issue ' + id))!, /已拒绝/);
  assert.match((await run('/同意Issue ' + id))!, /状态/);
  await run('/提醒 30分钟后 喝水');
  assert.match((await run('/提醒列表'))!, /喝水/);
  const reminderFile = join(botDir('feiyu'), 'reminders.json');
  const jobs = readJson<Fields[]>(reminderFile, []);
  jobs[0].when = Date.now() / 1000 - 1;
  writeJson(reminderFile, jobs);
  const sent: Fields[] = [];
  const stop = startReminders('feiyu', (e) => sent.push(e));
  stop();
  assert.equal(sent.length, 1);
  const second = startReminders('feiyu', (e) => sent.push(e));
  second();
  assert.equal(sent.length, 1);

  const controls: Fields[] = [];
  const server = createServer(async (r, s) => {
    const chunks: Buffer[] = [];
    for await (const chunk of r) chunks.push(chunk);
    if (r.url === '/api/control') controls.push(JSON.parse(Buffer.concat(chunks).toString()));
    s.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true,"player":{"x":1,"y":2,"z":3}}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  saveSettings({ MINECRAFT_HTTP_PORT: (server.address() as { port: number }).port });
  await run('/MC转向 北');
  await run('/mc走 前左1.5');
  assert.deepEqual(controls, [
    { action: 'look', yaw: 180, pitch: 0, smooth: true, speed: 4 },
    { action: 'move', keys: { forward: true, left: true }, duration: 1.5 },
  ]);
  await run('/mc走 前3', 'alice');
  assert.equal(controls.length, 2);
  assert.match((await run('/记地标 花园'))!, /花园/);
  assert.match((await run('/地标'))!, /1 2 3/);

  writeJson(join(botDir('other'), 'mc_mod_goal.json'), { goal: '收集铁矿', next: '制作铁镐' });
  assert.match((await run('/当前目标', 'app_owner', 'other'))!, /收集铁矿[\s\S]*制作铁镐/);
  assert.doesNotMatch((await run('/mc目标'))!, /收集铁矿/);
  assert.match((await run('/发空间 今天下雪'))!, /启用 QQ/);
  const qqCalls: Fields[] = [],
    voiceCalls: string[] = [];
  const worlds = {
    tools: () =>
      ['qq_qzone', 'qq_proactive'].map((name) => ({
        name,
        description: '',
        parameters: {},
        handler: (args: Fields) => {
          qqCalls.push({ name, args });
          return name === 'qq_qzone' ? '已发 QQ空间动态。tid=42' : '已请求主动消息';
        },
      })),
  };
  const desktop = (text: string, uid = 'app_owner') =>
    command(text, uid, 'feiyu', {
      ...ctx,
      worlds,
      session: 'private-ui',
      voiceRoom: (action) => {
        voiceCalls.push(action);
        return 'room-' + action;
      },
    });
  assert.match((await desktop('/发空间'))!, /用法/);
  assert.match((await desktop('/发空间 明天天晴', 'guest'))!, /主人/);
  assert.match((await desktop('/发空间：明天天晴'))!, /tid=42/);
  assert.match((await desktop('/mc闲聊 private:123'))!, /主动消息/);
  assert.match((await desktop('/主动闲聊 错误'))!, /用法/);
  assert.deepEqual(qqCalls, [
    { name: 'qq_qzone', args: { action: 'post', content: '明天天晴' } },
    { name: 'qq_proactive', args: { action: 'trigger', address: 'private:123' } },
  ]);
  assert.match((await desktop('/开语音', 'guest'))!, /主人/);
  for (const [cmd, action] of [
    ['/开语音', 'start'],
    ['/语音对讲 状态', 'status'],
    ['/语音对讲关', 'stop'],
  ])
    assert.equal(await desktop(cmd), 'room-' + action);
  assert.deepEqual(voiceCalls, ['start', 'status', 'stop']);
  assert.match((await desktop('/语音对讲 朗读 你好'))!, /启用语音合成/);
  t.mock.method(ctx.plugins, 'activeNames', () => ['vox_tts']);
  let spoken: unknown;
  t.mock.method(ctx.plugins, 'invoke', async (name: string, action: string, args: Fields) => {
    spoken = { name, action, args };
    return { path: 'test.wav' };
  });
  assert.match((await desktop('/语音对讲 朗读 你好'))!, /播放/);
  assert.deepEqual(spoken, { name: 'vox_tts', action: 'tts', args: { text: '你好', session: 'private-ui' } });
});
