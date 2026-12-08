import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type { Fields } from '../src/storage.ts';

import { quietHours } from '../src/plugins/contract.ts';
import { deadline } from '../plugins/reminder_plugin/plugin.ts';
const tmp = mkdtempSync(join(tmpdir(), 'fatfish-plugin-'));
let manager: import('../src/plugins.ts').Plugins, save: typeof import('../src/storage.ts').saveSettings;
const events: Fields[] = [];
function route(path: string, body?: Fields): Promise<Fields> {
  return manager.route({
    path: '/api/plugins' + path,
    method: body ? 'POST' : 'GET',
    bot: 'feiyu',
    body: body || {},
    query: new URLSearchParams(),
  }) as Promise<Fields>;
}
before(async () => {
  // Contract and fixture imports above do not read storage paths until activation.
  process.env.FAT_FISH_DATA_DIR = tmp;
  process.env.FAT_FISH_ENGINE_DIR = join(tmp, 'engine');
  const storage = await import('../src/storage.ts');
  // Tests run in an isolated process. Avoid writing the workspace even if a transitive static import loaded storage earlier.
  assert.equal(storage.dataDir, tmp);
  save = storage.saveSettings;
  const { Plugins } = await import('../src/plugins.ts');
  manager = new Plugins(
    (e) => events.push(e),
    async () => 'test',
  );
  await manager.start();
});
after(async () => {
  await manager?.stop();
  rmSync(tmp, { recursive: true, force: true });
});
test('legacy flags, extension settings, masked edits and unported manifests survive rescanning', async () => {
  const { Plugins, scan } = await import('../src/plugins.ts');
  const { settings } = await import('../src/storage.ts');
  const lib = join(tmp, 'legacy'),
    pkg = join(lib, 'variant'),
    py = join(lib, 'legacy_py');
  for (const p of [pkg, py]) mkdirSync(p, { recursive: true });
  writeFileSync(
    join(pkg, 'manifest.json'),
    JSON.stringify({
      name: 'variant',
      kind: 'feature',
      switch: 'ENABLE_VARIANT',
      config_schema: [
        { key: 'key', type: 'secret' },
        { key: 'value', type: 'int', default: 0 },
      ],
    }),
  );
  writeFileSync(
    join(pkg, 'plugin.ts'),
    "export const createPlugin=ctx=>({start(){ctx.publish({type:'opened'})},stop(){},invoke(){return ctx.config.value}});",
  );
  writeFileSync(
    join(py, 'manifest.json'),
    JSON.stringify({ name: 'legacy_py', kind: 'feature', requires: 42, schema_version: 9 }),
  );
  writeFileSync(join(py, 'plugin.py'), 'raise RuntimeError("never load")');
  save({
    ENABLE_VARIANT: true,
    plugin_config: { variant: { key: 'original-value', value: 24, retired: 'preserved' } },
  });
  const errors = scan(lib)
    .find((p) => p.name === 'legacy_py')!
    .manifest_errors.join(' ');
  assert.match(errors, /plugin.ts/);
  assert.match(errors, /schema_version/);
  assert.match(errors, /requires/);
  process.env.FAT_FISH_PLUGINS_DIR = lib;
  const world = { bot: 'alternate' } as import('../src/worlds.ts').Worlds;
  const host = new Plugins(
    (e) => events.push(e),
    async () => '',
    () => world,
    ['variant'],
  );
  delete process.env.FAT_FISH_PLUGINS_DIR;
  const request = (method: string, body: Fields = {}) =>
    host.route({
      path: '/api/plugins/variant/config',
      method,
      bot: 'alternate',
      body,
      query: new URLSearchParams(),
    }) as Promise<Fields>;
  try {
    await host.start();
    assert.deepEqual(host.activeNames(), ['variant']);
    assert.ok(events.some((e) => e.type === 'opened' && e.bot_id === 'alternate'));
    assert.equal(await host.call('variant', 'peek'), 24);
    assert.equal((await request('GET')).fields[0].value, '****');
    await request('POST', { values: { key: 'orig****alue', value: 26 } });
    assert.deepEqual(settings().plugin_config.variant, {
      key: 'original-value',
      value: 26,
      retired: 'preserved',
    });
    await host.stop();
    await host.start();
    assert.equal(await host.call('variant', 'peek'), 26);
  } finally {
    await host.stop();
  }
});
test('clock parsing and compressed protocol boundaries', async () => {
  const { frames, packet } = await import('../plugins/bilibili_platform/plugin.ts');
  const d = new Date(2025, 0, 1, 23, 50);
  assert.equal(quietHours('23:00-07:00', d), true);
  assert.equal(new Date(deadline('00:10', d)).getDate(), 2);
  const a = packet(5, Buffer.from('hello')),
    b = packet(8, Buffer.from('{}'));
  assert.deepEqual(
    frames(Buffer.concat([a, b])).map((f) => f.op),
    [5, 8],
  );
  assert.throws(() => frames(Buffer.alloc(16)), /长度/);
});
test('manager starts a builtin once, applies validated config, persists flags and shuts down', async () => {
  assert.equal(
    (await route('')).items.some((i: Fields) => i.name === 'greeting_demo'),
    true,
  );
  assert.equal((await route('/sidecar', { name: 'sidecar_monitor', action: 'start' })).ok, false);
  const requests = await Promise.all([1, 2].map(() => route('/toggle', { name: 'greeting_demo', on: true })));
  assert.ok(requests.every((r) => r.ok));
  assert.equal(
    (await route('/greeting_demo/config', { values: { interval_seconds: 15, text: 'test {n}' } })).applied,
    true,
  );
  assert.equal((await route('/greeting_demo/config', { values: { interval_seconds: 0 } })).ok, false);
  assert.equal((await route('/greeting_demo/config')).fields[0].value, 15);
  assert.equal((await route('/toggle', { name: 'greeting_demo', on: false })).ok, true);
});
test('memory RPC runs in a child Node process and scores existing vectors', async () => {
  save({ MEMORY_SERVER_PORT: 0, plugin_config: { sidecar_memory: { port: 0 } } });
  assert.equal((await route('/sidecar', { name: 'sidecar_memory', action: 'start' })).ok, true);
  const { status } = await route('/sidecar', { name: 'sidecar_memory', action: 'status' });
  assert.notEqual(status.pid, process.pid);
  const base = 'http://127.0.0.1:' + status.port;
  async function rpc(func: string, args: unknown[]) {
    const r = await fetch(base + '/call', {
      method: 'POST',
      body: JSON.stringify({ module: 'vector_memory', func, args }),
    });
    assert.equal(r.status, 200);
    return ((await r.json()) as Fields).result;
  }
  await rpc('add_vector', ['test', 'red', [0, 1]]);
  await rpc('add_vector', ['test', 'blue', [1, 0]]);
  assert.deepEqual(await rpc('search_similar', ['test', [1, 0], 1]), [['blue', 1]]);
  await route('/sidecar', { name: 'sidecar_memory', action: 'stop' });
  await assert.rejects(fetch(base + '/health'));
});
test('Bilibili caption browser source serves only recent speech and releases its port', async () => {
  const { BiliCaptions } = await import('../src/plugins/bili-captions.ts');
  const service = new BiliCaptions();
  await service.start(0);
  const base = 'http://127.0.0.1:' + service.port();
  try {
    for (let i = 0; i < 57; i++) service.push('字幕 ' + i);
    const r = await fetch(base + '/api/lines?sync=1');
    const { lines } = (await r.json()) as Fields;
    assert.equal(lines.length, 50);
    assert.equal(lines[0].text, '字幕 7');
    assert.equal(lines[49].id, 57);
    assert.match(await (await fetch(base)).text(), /textContent/);
    assert.equal((await fetch(base + '/unrelated')).status, 404);
  } finally {
    await service.stop();
  }
  await assert.rejects(fetch(base + '/api/lines'));
});
test('Mineflayer logs into an offline server, reads state, sends chat and disconnects', async (t) => {
  const req = createRequire(import.meta.url);
  let protocol, data;
  try {
    req.resolve('mineflayer');
    protocol = req('minecraft-protocol');
    data = req('minecraft-data')('1.16.5');
  } catch {
    t.skip('Minecraft optional dependencies unavailable');
    return;
  }
  const server = protocol.createServer({
    host: '127.0.0.1',
    port: 0,
    version: '1.16.5',
    'online-mode': false,
    kickTimeout: 8000,
  });
  await once(server, 'listening');
  const messages: string[] = [];
  server.on('playerJoin', (client: any) => {
    client.write('login', {
      ...data.loginPacket,
      entityId: 1,
      isHardcore: false,
      gameMode: 0,
      previousGameMode: 0,
      hashedSeed: [0, 0],
      maxPlayers: 2,
      viewDistance: 5,
      reducedDebugInfo: false,
      enableRespawnScreen: true,
      isDebug: false,
      isFlat: true,
    });
    client.write('position', { x: 2, y: 64, z: 3, yaw: 0, pitch: 0, flags: 0, teleportId: 1 });
    client.write('update_health', { health: 19, food: 18, foodSaturation: 4 });
    client.on('chat', (packet: Fields) => messages.push(packet.message));
  });
  try {
    await route('/mc_world/config', {
      values: {
        host: '127.0.0.1',
        port: server.socketServer.address().port,
        version: '1.16.5',
        auto_reflex: false,
      },
    });
    assert.equal((await route('/toggle', { name: 'mc_world', on: true })).ok, true);
    await manager.call('mc_world', 'connect');
    const deadline = Date.now() + 6000;
    while (
      Date.now() < deadline &&
      !(await route('/brain', { name: 'mc_world', action: 'status' })).status.connected
    )
      await delay(30);
    const state = (await manager.call('mc_world', 'scan')) as Fields;
    assert.equal(state.health, 19);
    assert.equal(state.food, 18);
    await manager.call('mc_world', 'say', { arg: 'hello' });
    while (Date.now() < deadline && !messages.length) await delay(30);
    assert.deepEqual(messages, ['hello']);
    await manager.call('mc_world', 'disconnect');
    await assert.rejects(manager.call('mc_world', 'scan'), /未连接/);
  } finally {
    await route('/toggle', { name: 'mc_world', on: false });
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});
test('FeiyuAPI game tools send real control payloads, apply hazard reflexes and persist goals', async () => {
  const { modActions, modTools } = await import('../src/plugins/mod-actions.ts');
  const { isPluginOwner } = await import('../src/plugins/owner.ts');
  save({ OWNER_QQ: '', PROACTIVE_PRIVATE_USER_ID: '123456' });
  assert.equal(isPluginOwner('qq:123456'), true);
  assert.equal(isPluginOwner('bili:123456'), false);
  const calls: Fields[] = [];
  const mod = modActions('alternate', new AbortController().signal, async (action, args) => {
    if (action === 'control') calls.push(args || {});
    if (action === 'nav') return { front_lava: true };
    if (action === 'inventory') return { items: [{ slot: 5, item: 'minecraft:bread' }] };
    return { ok: true };
  });
  assert.ok(modTools.some((s) => s.function.name === 'trade'));
  await mod.act('craft', { item: 'torch', count: 200 });
  await mod.act('store', { item: 'stone', count: 3 });
  await mod.act('set_goal', { goal: '寻找村庄' });
  assert.equal(mod.goal(), '寻找村庄');
  assert.equal(await mod.reflex({ player: { in_water: true, air: 80 } }), true);
  assert.equal(await mod.reflex({ player: { hunger: 3 } }), true);
  await assert.rejects(mod.act('move', { dir: 'forward' }), /危险/);
  assert.deepEqual(
    calls.map((s) => s.action),
    ['craft', 'chest_store', 'look', 'move', 'equip_hotbar', 'use_hand_item'],
  );
  assert.equal(calls[0].count, 64);
});
test('Vox service and FeiyuAPI use the legacy endpoints', async () => {
  const calls: { path?: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    calls.push({ path: req.url, body: Buffer.concat(chunks).toString() });
    if (req.url === '/tts') res.end(Buffer.from('RIFF'));
    else res.end(JSON.stringify({ ok: true, ready: true, health: 20 }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  try {
    save({ VOXCPM_TTS_URL: 'http://127.0.0.1:' + port, MINECRAFT_HTTP_PORT: port });
    assert.equal((await route('/toggle', { name: 'vox_tts', on: true })).ok, true);
    await manager.call('vox_tts', 'tts', { text: '测试声音' });
    await manager.call('vox_tts', 'tts', { text: '测试声音' });
    assert.equal(calls.filter((c) => c.path === '/tts').length, 1);
    assert.equal((await route('/toggle', { name: 'brain_mc_mod', on: true })).ok, true);
    await manager.call('brain_mc_mod', 'health');
    assert.equal((await route('/toggle', { name: 'brain_mc_mod', on: false })).ok, true);
    assert.ok(calls.some((c) => c.path === '/api/control' && JSON.parse(c.body).action === 'stop'));
    await route('/toggle', { name: 'vox_tts', on: false });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('desktop launch resolves a single configured GUI executable without arguments', async () => {
  const { appPath } = await import('../src/plugins/desktop.ts');
  const example = join(tmp, 'example-editor.exe');
  writeFileSync(example, 'fixture');
  assert.equal(appPath('Calc', [], tmp), join(tmp, 'System32', 'calc.exe'));
  assert.equal(appPath('Editor', [{ name: 'Editor', path: example }], tmp), example);
  assert.throws(() => appPath('Editor --run', [{ name: 'Editor', path: example }], tmp), /允许列表/);
  assert.throws(
    () => appPath('Shell', [{ name: 'Shell', path: join(tmp, 'powershell.exe') }], tmp),
    /图形应用/,
  );
  assert.throws(() => appPath('Editor', [{ name: 'Editor', path: 'relative.exe' }], tmp), /允许列表/);
});
test(
  'desktop and PvZ enable their Windows input driver without capturing or moving the mouse',
  { skip: process.platform !== 'win32' },
  async () => {
    for (const name of ['brain_pc', 'brain_pvz']) {
      const enabled = await route('/toggle', { name, on: true });
      assert.equal(enabled.ok, true, JSON.stringify(enabled));
      assert.equal((await route('/brain', { name, action: 'status' })).status.working, false);
      assert.equal(await manager.handleUrgent(name === 'brain_pc' ? '/电脑停' : '/pvz停', 'app_owner'), true);
      assert.equal((await route('/toggle', { name, on: false })).ok, true);
    }
  },
);
test('PvZ logic prioritizes a threatened row, detects sun, and respects end screens', async () => {
  const { planBoard, suns } = await import('../src/plugins/pvz.ts');
  const board = {
    screen: 'battle',
    sun: 125,
    plants: [],
    cards: [{ name: '豌豆射手', cost: 100, ready: true }],
    zombies: [{ row: 3, x: 285 }],
  };
  assert.deepEqual(planBoard(board, 640, 480, {}, ''), [
    { action: 'click', x: 68, y: 48 },
    { action: 'click', x: 210, y: 233 },
  ]);
  assert.deepEqual(
    planBoard({ screen: 'win', buttons: [{ name: '下一关', x: 12, y: 23 }] }, 640, 480, {}, ''),
    [],
  );
  const pixels = Buffer.alloc(800 * 600 * 4);
  for (let y = 170; y < 194; y++)
    for (let x = 180; x < 208; x++) {
      const i = (y * 800 + x) * 4;
      pixels[i] = 255;
      pixels[i + 1] = 230;
      pixels[i + 2] = 30;
    }
  assert.deepEqual(suns(pixels, 800, 600), [{ action: 'click', x: 194, y: 182 }]);
});
test('market installs and reloads a TS package, rejects traversal and rolls back a failed start', async () => {
  process.env.FAT_FISH_MARKET_DIR = join(tmp, 'market');
  const lib = join(tmp, 'installed');
  process.env.FAT_FISH_PLUGINS_DIR = lib;
  const { Plugins } = await import('../src/plugins.ts');
  const host = new Plugins(
    () => {},
    async () => 'test',
  );
  delete process.env.FAT_FISH_PLUGINS_DIR;
  const pkg = join(tmp, 'market', 'plugins', 'fixture');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(
    join(pkg, 'manifest.json'),
    JSON.stringify({ name: 'fixture', kind: 'local', version: '1.0', title: 'Fixture' }),
  );
  writeFileSync(
    join(pkg, 'plugin.ts'),
    "export const createPlugin=()=>({start(){throw new Error('offline')},stop(){},status(){return {}}});",
  );
  const call = (path: string, body: Fields) =>
    host.route({
      method: 'POST',
      path: '/api/plugins/' + path,
      body,
      query: new URLSearchParams(),
      bot: 'feiyu',
    }) as Promise<Fields>;
  try {
    await host.start();
    assert.equal((await call('market', { name: '../escape', action: 'install' })).ok, false);
    assert.equal((await call('market', { name: 'fixture', action: 'install' })).ok, true);
    assert.equal((await call('toggle', { name: 'fixture', on: true })).ok, false);
    writeFileSync(
      join(lib, 'fixture', 'plugin.ts'),
      'export const createPlugin=()=>({start(){},stop(){},invoke(){return 42}});',
    );
    assert.equal((await host.reloadPlugin('fixture')).ok, true);
    assert.equal(await host.call('fixture', 'ping'), 42);
    assert.equal((await call('market', { name: 'fixture', action: 'uninstall' })).ok, true);
  } finally {
    await host.stop();
    delete process.env.FAT_FISH_MARKET_DIR;
  }
});
test('FFmpeg argument builder encodes a local file with video and PCM; a failed RTMP start closes the live room', async (t) => {
  const { spawnSync } = await import('node:child_process');
  if (spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0) {
    t.skip('FFmpeg unavailable');
    return;
  }
  const { streamArgs, BiliStream } = await import('../src/plugins/bili-stream.ts');
  const file = join(tmp, 'local.flv'),
    args = streamArgs(
      { BILIBILI_VIDEO_SOURCE: 'image', BILIBILI_STREAM_RESOLUTION: '128x72', BILIBILI_STREAM_FPS: 5 },
      file,
    );
  args.splice(-1, 0, '-t', '0.4');
  const p = spawnSync('ffmpeg', args, { input: Buffer.alloc(88200), timeout: 10000, windowsHide: true });
  assert.equal(p.status, 0, String(p.stderr));
  save({ BILIBILI_SESSDATA: 'test', BILIBILI_CSRF: 'test', BILIBILI_AREA_ID: 1 });
  const paths: string[] = [];
  const live = new BiliStream(
    { name: 'fixture', config: {}, chat: async () => '', call: async () => undefined, publish: () => {} },
    async (p) => {
      paths.push(p);
      return {};
    },
  );
  await assert.rejects(live.start(1), /RTMP/);
  assert.deepEqual(paths, ['/room/v1/Room/startLive', '/room/v1/Room/stopLive']);
});
