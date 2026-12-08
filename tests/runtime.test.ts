import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';

const dir = mkdtempSync(join(tmpdir(), 'fat-fish-runtime-'));
process.env.FAT_FISH_DATA_DIR = join(dir, 'data');
process.env.FAT_FISH_ENGINE_DIR = join(dir, 'engine');
const { makeServer } = await import('../src/server.ts');
const { saveSettings, readJson, botDir } = await import('../src/storage.ts');
const { Worlds } = await import('../src/worlds.ts');
type Row = Record<string, any>;
async function until(fn: () => Promise<boolean> | boolean, timeout = 12000) {
  const end = Date.now() + timeout;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('condition timed out');
    await delay(30);
  }
}

test('desktop entry serves UI, chats over HTTP and runs the qq-final OneBot lifecycle', async (t) => {
  // Loopback fixtures only. No external account or model credentials.
  const actions: Row[] = [];
  const napcat = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(napcat, 'listening');
  napcat.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      actions.push(msg);
      const replies: Row = {
        get_login_info: { user_id: 10001, nickname: '测试肥鱼' },
        get_friend_list: [{ user_id: 20002, nickname: '测试主人' }],
        get_group_list: [],
        send_private_msg: { message_id: 202 },
      };
      socket.send(
        JSON.stringify({ status: 'ok', retcode: 0, data: replies[msg.action] ?? [], echo: msg.echo }),
      );
    }),
  );
  const prompts: Row[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const b = JSON.parse(Buffer.concat(chunks).toString());
    prompts.push(b);
    let message: Row = { role: 'assistant', content: '本机测试回复' };
    if (
      b.tools?.some((t: Row) => t.function.name === 'qq_send') &&
      JSON.stringify(b.messages).includes('测试入站甲')
    ) {
      message = {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            type: 'function',
            id: 'c1',
            function: {
              name: 'qq_send',
              arguments: JSON.stringify({ to: 'private:20002', text: '测试出站乙' }),
            },
          },
        ],
      };
    }
    if (
      b.tools?.some((t: Row) => t.function.name === 'qq_inbox') &&
      b.messages.some((m: Row) => m.content === '查收测试积压')
    ) {
      message =
        b.messages.at(-1).role === 'tool'
          ? { role: 'assistant', content: '查收测试已完成' }
          : {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  type: 'function',
                  id: 'check',
                  function: { name: 'qq_inbox', arguments: '{"action":"peek"}' },
                },
              ],
            };
    }
    if (b.messages[0]?.content?.startsWith?.('从本轮对话提取可证实的长期记忆'))
      message = { role: 'assistant', content: '{}' };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  saveSettings({
    AI_PROVIDERS: {
      test: {
        base_url: 'http://127.0.0.1:' + (model.address() as AddressInfo).port,
        api_key: 'fixture',
        default_model: 'fixture',
        capabilities: ['chat', 'vision', 'tools'],
      },
    },
    AI_CAPABILITY_ROUTING: { chat: ['test'], vision: ['test'], tools: ['test'] },
    CORTICO_SELF_PLAY: false,
    CORTICO_QUIET_GAP_MS: 4,
    pkg_plugins: { qq_platform: true },
    plugin_config: {
      qq_platform: {
        mode: 'forward',
        wsUrl: 'ws://127.0.0.1:' + (napcat.address() as AddressInfo).port,
        privates: [20002],
        receiveMode: 'passive',
        privateAggregationWindow: 0,
        proactive: { enabled: false },
        qzone: { enabled: false },
        asr: { mode: 'off' },
      },
    },
  });
  const app = makeServer();
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await app.close();
    for (const s of napcat.clients) s.terminate();
    await new Promise<void>((r) => napcat.close(() => r()));
    model.closeAllConnections();
    await new Promise<void>((r) => model.close(() => r()));
  });
  const url = 'http://127.0.0.1:' + (app.server.address() as AddressInfo).port;
  const api = async (path: string, body?: Row) => {
    const r = await fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json();
    assert.equal(r.ok, true, JSON.stringify(data));
    return data;
  };
  assert.equal((await api('/api/boot/status')).core, false);
  assert.equal((await api('/api/core/start', {})).ok, true);
  const panels = await api('/api/qq/panels');
  assert.ok(panels.panels.some((p: Row) => p.id === 'roster'));
  assert.equal((await api('/api/worlds')).slots.find((s: Row) => s.id === 'qqbot').tools.length, 20);
  await until(
    async () => (await api('/api/qq/panel', { panel: 'roster', method: 'getRoster' })).selfId === 10001,
  );
  const sock = [...napcat.clients][0];
  sock.send(
    JSON.stringify({
      time: Math.floor(Date.now() / 1000),
      self_id: 10001,
      user_id: 20002,
      post_type: 'message',
      sub_type: 'friend',
      message_type: 'private',
      message_id: 201,
      message: [{ type: 'text', data: { text: '测试入站甲' } }],
      sender: { user_id: 20002, nickname: '测试主人' },
    }),
  );
  await until(() =>
    actions.some(
      (a) =>
        ['send_private_msg', 'send_msg'].includes(a.action) &&
        JSON.stringify(a.params).includes('测试出站乙'),
    ),
  ).catch(async (e) => {
    const log = await api('/api/recent');
    throw new Error(
      JSON.stringify({
        error: String(e),
        actions: actions.map((a) => a.action),
        models: prompts.length,
        events: log.events,
      }),
    );
  });
  await api('/api/chat', { text: '桌面对话', session: 'test', user_id: 'app_owner' });
  await until(async () =>
    (await api('/api/recent')).events.some((e: Row) => e.text === '本机测试回复' && e.type === 'message'),
  );
  assert.ok(prompts.some((b) => JSON.stringify(b.messages).includes('桌面对话')));
  await api('/api/chat', { text: '/qq 查收测试积压', session: 'test', user_id: 'app_owner' });
  await until(async () => (await api('/api/recent')).events.some((e: Row) => e.text === '查收测试已完成'));
  assert.ok(
    prompts.some((b) => b.messages.at(-1).role === 'tool' && b.messages.at(-1).tool_call_id === 'check'),
  );
  const connection = new AbortController();
  const voiceEvents = await fetch(url + '/api/events?session=test-voice', {
    signal: AbortSignal.any([connection.signal, AbortSignal.timeout(5000)]),
  });
  try {
    const stream = voiceEvents.body!.getReader();
    await api('/api/chat', { text: '/语音对讲状态', session: 'test-voice', user_id: 'app_owner' });
    let received = '';
    while (!received.includes('"voice_room"')) {
      const { value, done } = await stream.read();
      if (done) throw Error('SSE disconnected');
      received += new TextDecoder().decode(value, { stream: true });
    }
    const frame = received.split('\n').find((line) => line.includes('"voice_room"'))!;
    const event = JSON.parse(frame.slice('data: '.length));
    assert.equal(event.session, 'test-voice');
    assert.equal(event.action, 'status');
    assert.ok(!(await api('/api/recent')).events.some((e: Row) => e.type === 'voice_room'));
  } finally {
    connection.abort();
  }
  assert.equal((await api('/api/core/stop', {})).ok, true);
  await until(() => napcat.clients.size === 0);
});
test('World TS entry runs in process, persists credentials and retains cursor on restart', async () => {
  const pkg = join(dir, 'packages', 'cortico-world-spec');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, 'package.json'),
    JSON.stringify({
      type: 'module',
      name: 'cortico-world-spec',
      main: 'main.ts',
      cortico: { kind: 'world', api: 5 },
    }),
  );
  writeFileSync(
    join(pkg, 'main.ts'),
    `
    export default {id:'spec',defaults:()=>({enabled:false}),create(ctx:any){return {id:'spec',async start(host:any){
      ctx.persist({count:(ctx.cfg.count || 0)+1});ctx.storeSecret('FISH_FIXTURE','saved');
      await host.pushEvent({type:'spec.ready',text:String(process.pid),origin:'external'});},stop(){},tools(){return [];}}}}
  `,
  );
  saveSettings({
    CORTICO_ENABLED: true,
    CORTICO_PACKAGE_ROOTS: [join(dir, 'packages')],
    CORTICO_WORLDS: { 'cortico-world-spec': { enabled: true } },
  });
  for (let i = 1; i <= 2; i++) {
    const w = new Worlds(
      'fixture',
      () => {},
      () => {},
    );
    await w.load();
    try {
      assert.deepEqual(w.status().missing, []);
      assert.equal(w.take()[0].text, String(process.pid));
      assert.equal(w.recent(1)[0].cursor, i);
      assert.equal(readJson<Row>(join(botDir('fixture'), 'cortico_worlds.json'), {}).worlds.spec.count, i);
    } finally {
      await w.close();
    }
  }
  assert.equal(readJson<Row>(join(botDir('fixture'), 'cortico_secrets.json'), {}).FISH_FIXTURE, 'saved');
});
test('a World renders deferred events at delivery and restores drained messages after QQ tools', async () => {
  let host: Row = {},
    state = 'before';
  const w = new Worlds(
    'deferred',
    () => {},
    () => {},
  );
  await w.addBuiltin(
    {
      id: 'demo',
      create: () => ({
        id: 'demo',
        start(value) {
          host = value;
        },
        stop() {},
        tools: () => [],
      }),
    },
    dir,
    {},
    join(dir, 'demo'),
  );
  try {
    host.pushDeferred({ type: 'view', render: async () => state }, { trigger: 'piggyback' });
    await host.pushEvent({ type: 'chat', text: 'another conversation' });
    assert.equal(w.recent(10).length, 1);
    const drained = await host.drainPendingEvents(() => true);
    assert.deepEqual(
      drained.map((e: Row) => e.text),
      ['another conversation'],
    );
    state = 'after';
    w.queueExternalEvents(drained);
    assert.deepEqual(
      (await w.nextBatch(20)).map((e) => e.text),
      ['another conversation', 'after'],
    );
    assert.deepEqual(
      w.recent(10).map((e) => e.cursor),
      [1, 2],
    );
    assert.equal(w.queued(), 0);
  } finally {
    await w.close();
  }
});
test.after(() => rmSync(dir, { recursive: true, force: true }));
