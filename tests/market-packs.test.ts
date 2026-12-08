import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const tmp = mkdtempSync(join(tmpdir(), 'fat-fish-packs-'));
const repo = join(tmp, 'market'),
  engine = join(tmp, 'engine'),
  dir = join(tmp, 'plugins');
process.env.FAT_FISH_MARKET_DIR = repo;
process.env.FAT_FISH_ENGINE_DIR = engine;
const { marketList, marketAction } = await import('../src/plugins/market.ts');
after(() => rmSync(tmp, { recursive: true, force: true }));
test('market links native assets and preserves existing user resources', async () => {
  const pack = join(repo, 'voice_pack');
  mkdirSync(join(pack, 'models'), { recursive: true });
  mkdirSync(join(pack, 'venv_vox'));
  writeFileSync(join(pack, 'models', 'fixture.onnx'), Buffer.alloc(2048));
  const md = join(repo, 'plugins', 'fixture');
  mkdirSync(md, { recursive: true });
  writeFileSync(join(md, 'manifest.json'), JSON.stringify({ name: 'fixture', version: '1.0' }));
  writeFileSync(join(md, 'plugin.ts'), 'export {}');
  const old = join(repo, 'plugins', 'legacy');
  mkdirSync(old);
  writeFileSync(join(old, 'manifest.json'), JSON.stringify({ name: 'legacy' }));
  writeFileSync(join(old, 'plugin.py'), '');
  let { items } = await marketList(dir);
  assert.deepEqual(
    items.map((i) => i.name),
    ['fixture', 'voice_pack'],
  );
  assert.ok(Number.isFinite(items[0].size_mb));
  assert.ok(Number.isFinite(items[1].size_gb));
  assert.match(items[1].description, /ONNX/);
  assert.equal(marketAction(dir, 'install', 'voice_pack').ok, true);
  assert.equal(realpathSync(join(engine, 'models')), realpathSync(join(pack, 'models')));
  assert.equal(existsSync(join(engine, 'venv_vox')), false);
  ({ items } = await marketList(dir));
  assert.ok(items[1].installed);
  assert.equal(marketAction(dir, 'uninstall', 'voice_pack').ok, true);
  assert.ok(existsSync(join(pack, 'models', 'fixture.onnx')));
  mkdirSync(join(engine, 'models'));
  assert.throws(() => marketAction(dir, 'install', 'voice_pack'), /占用/);
  assert.throws(() => marketAction(dir, 'uninstall', 'voice_pack'), /真实资源/);
});
