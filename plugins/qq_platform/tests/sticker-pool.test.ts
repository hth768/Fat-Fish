import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_POOL_CATEGORIES,
  POOL_README_NAME,
  STICKER_POOL_ROOT_CATEGORY,
  StickerPool,
  ensurePoolLayout,
  shouldAttachSticker,
} from '../src/sticker-pool.ts';
import { attachStickerPoolImage, attachStickerPoolImageToNodes, isSoloStickerTag, markStickerPoolTag, scrubStickerPoolSentinels, stickerImageSegments, STICKER_POOL_SENTINEL, stripStickerPoolTags } from '../src/sticker-tag.ts';
import type { OneBotSegment } from '../src/types.ts';
import type { ReplyForwardNode } from '../src/normalize.ts';

function makePool(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'qq-sticker-pool-'));
  mkdirSync(join(dir, 'happy'));
  mkdirSync(join(dir, 'sad'));
  writeFileSync(join(dir, 'happy', 'a.jpg'), 'x');
  writeFileSync(join(dir, 'happy', 'b.png'), 'x');
  writeFileSync(join(dir, 'happy', 'note.txt'), 'not an image');
  writeFileSync(join(dir, 'sad', 'c.gif'), 'x');
  writeFileSync(join(dir, 'stray.webp'), 'x');
  writeFileSync(join(dir, 'README.md'), 'not an image');
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('表情池扫描：一级子目录=分类，根目录散图归「随机」，非图片忽略', () => {
  const { dir, cleanup } = makePool();
  try {
    const pool = new StickerPool(dir);
    assert.equal(pool.total, 4);
    const cats = pool.categories();
    assert.deepEqual(cats.find((c) => c.name === 'happy')?.count, 2);
    assert.deepEqual(cats.find((c) => c.name === 'sad')?.count, 1);
    assert.deepEqual(cats.find((c) => c.name === STICKER_POOL_ROOT_CATEGORY)?.count, 1);
    assert.equal(cats.some((c) => c.name === 'README.md'), false);
  } finally {
    cleanup();
  }
});

test('表情池分类解析：大小写、中文别名、前缀都能命中，未知返回 null', () => {
  const { dir, cleanup } = makePool();
  try {
    const pool = new StickerPool(dir);
    assert.equal(pool.resolveCategory('happy'), 'happy');
    assert.equal(pool.resolveCategory('HAPPY'), 'happy');
    assert.equal(pool.resolveCategory('开心'), 'happy');
    assert.equal(pool.resolveCategory('sad'), 'sad');
    assert.equal(pool.resolveCategory('难过'), 'sad');
    assert.equal(pool.resolveCategory('hap'), 'happy');
    assert.equal(pool.resolveCategory('不存在'), null);
    assert.equal(pool.resolveCategory(''), null);
  } finally {
    cleanup();
  }
});

test('表情池抽图：指定分类只在该分类内抽，未知分类回退全池', () => {
  const { dir, cleanup } = makePool();
  try {
    const pool = new StickerPool(dir);
    const hit = pool.pick('happy', () => 0);
    assert.ok(hit);
    assert.equal(hit!.category, 'happy');
    assert.ok(hit!.file.includes(`happy`));
    const last = pool.pick('happy', () => 0.999);
    assert.equal(last!.category, 'happy');
    const fallback = pool.pick('没有这个分类', () => 0.5);
    assert.ok(fallback);
    assert.equal(pool.pick('happy')?.file.endsWith('.txt'), false);
  } finally {
    cleanup();
  }
});

test('表情池概率：0 永不、100 必中、35 按百分比判定', () => {
  assert.equal(shouldAttachSticker(0, () => 0), false);
  assert.equal(shouldAttachSticker(-5, () => 0), false);
  assert.equal(shouldAttachSticker(100, () => 0.999), true);
  assert.equal(shouldAttachSticker(35, () => 0.0), true);
  assert.equal(shouldAttachSticker(35, () => 0.3499), true);
  assert.equal(shouldAttachSticker(35, () => 0.35), false);
  assert.equal(shouldAttachSticker(35, () => 0.9), false);
  assert.equal(shouldAttachSticker(Number.NaN, () => 0), false);
});

test('表情标记解析：第一个标记换成哨兵、多余标记删除，未命中时整段删干净', () => {
  const plain = markStickerPoolTag('今天好开心[表情]');
  assert.equal(plain.count, 1);
  assert.equal(plain.category, null);
  assert.ok(plain.text.includes(STICKER_POOL_SENTINEL));
  assert.equal(plain.text.includes('[表情]'), false);

  const tagged = markStickerPoolTag('[表情:happy]走起');
  assert.equal(tagged.count, 1);
  assert.equal(tagged.category, 'happy');

  const many = markStickerPoolTag('a[表情]b[表情:sad]c[表情:]');
  assert.equal(many.count, 3);
  assert.equal(many.category, null);
  assert.equal(many.text.split(STICKER_POOL_SENTINEL).length, 2);
  assert.equal(stripStickerPoolTags('a[表情]b[表情:sad]c'), 'a，b，c');

  // 模型常写全角括号/全角冒号，也要认
  const wide = markStickerPoolTag('好呀［表情：开心］这就来');
  assert.equal(wide.count, 1);
  assert.equal(wide.category, '开心');
  assert.equal(wide.text.includes('［表情'), false);
  assert.equal(stripStickerPoolTags('［表情］和［表情:难过］'), '和');
});

test('单发表情识别：整条只有一个标记（半角/全角、带分类或空）才算，夹了别的字不算', () => {
  assert.equal(isSoloStickerTag('[表情]'), true);
  assert.equal(isSoloStickerTag('[表情:happy]'), true);
  assert.equal(isSoloStickerTag('  [表情:开心]  '), true);
  assert.equal(isSoloStickerTag('［表情：开心］'), true);
  assert.equal(isSoloStickerTag('[表情:]'), true);

  // 夹了任何别的字/标点就不是单发，仍走「附在文字后面」的常规路径
  assert.equal(isSoloStickerTag('好呀[表情:happy]'), false);
  assert.equal(isSoloStickerTag('[表情:happy]好呀'), false);
  assert.equal(isSoloStickerTag('[表情][表情]'), false);
  assert.equal(isSoloStickerTag('[表情:happy]。'), false);
  assert.equal(isSoloStickerTag(''), false);
  assert.equal(isSoloStickerTag('随便说点什么'), false);
});

test('表情图片挂在哨兵所在那条气泡，未命中哨兵时退回最后一条', () => {
  const groups: OneBotSegment[][] = [
    [{ type: 'text', data: { text: '第一句。' } }],
    [{ type: 'text', data: { text: `第二句${STICKER_POOL_SENTINEL}。` } }],
    [{ type: 'text', data: { text: '第三句。' } }],
  ];
  assert.equal(attachStickerPoolImage(groups, 'D:/pool/happy/a.jpg'), true);
  assert.equal(groups.length, 3);
  assert.equal(groups[1].some((s) => s.type === 'image'), true);
  assert.equal((groups[1][0].data as { text: string }).text.includes(STICKER_POOL_SENTINEL), false);
  assert.equal(groups[0].some((s) => s.type === 'image'), false);

  const onlyTag: OneBotSegment[][] = [[{ type: 'text', data: { text: STICKER_POOL_SENTINEL } }]];
  attachStickerPoolImage(onlyTag, 'D:/pool/x.png');
  assert.deepEqual(onlyTag[0].map((s) => s.type), ['image']);

  const noSentinel: OneBotSegment[][] = [[{ type: 'text', data: { text: '没有哨兵' } }]];
  attachStickerPoolImage(noSentinel, 'D:/pool/y.png');
  assert.equal(noSentinel[0].some((s) => s.type === 'image'), true);
});

test('合并转发节点同样按哨兵定位附图', () => {
  const nodes: ReplyForwardNode[] = [
    { type: 'node', data: { content: [{ type: 'text', data: { text: '一。' } }] } },
    { type: 'node', data: { content: [{ type: 'text', data: { text: `二${STICKER_POOL_SENTINEL}。` } }] } },
  ];
  assert.equal(attachStickerPoolImageToNodes(nodes, 'D:/pool/z.gif'), true);
  assert.equal(nodes[1].data.content.some((s) => s.type === 'image'), true);
  assert.equal((nodes[1].data.content[0].data as { text: string }).text.includes(STICKER_POOL_SENTINEL), false);
});

test('表情单独发一条：清掉哨兵并返回只含图片的消息段', () => {
  const groups: OneBotSegment[][] = [
    [{ type: 'text', data: { text: `好呀${STICKER_POOL_SENTINEL}` } }],
    [{ type: 'text', data: { text: '然后呢。' } }],
  ];
  scrubStickerPoolSentinels(groups);
  assert.equal(JSON.stringify(groups).includes(STICKER_POOL_SENTINEL), false);
  assert.equal((groups[0][0].data as { text: string }).text, '好呀');
  const img = stickerImageSegments('D:/pool/happy/h.png');
  assert.equal(img.length, 1);
  assert.equal(img[0].type, 'image');
  assert.equal(img[0].data.sub_type, 1);
  assert.equal((img[0].data as { file: string }).file, 'D:/pool/happy/h.png');
});

test('自动铺分类目录：空目录建 18 个分类 + 说明文件，幂等，已有内容不动', () => {
  const root = mkdtempSync(join(tmpdir(), 'qq-pool-layout-'));
  try {
    const fresh = join(root, 'brand-new', 'nested');
    const first = ensurePoolLayout(fresh);
    assert.equal(first.created.length, DEFAULT_POOL_CATEGORIES.length);
    assert.equal(first.readmeWritten, true);
    assert.equal(first.keptExisting, false);
    for (const name of DEFAULT_POOL_CATEGORIES) {
      assert.equal(existsSync(join(fresh, name)), true, `应建出分类目录 ${name}`);
    }
    assert.equal(existsSync(join(fresh, POOL_README_NAME)), true);
    const readme = readFileSync(join(fresh, POOL_README_NAME), 'utf8');
    assert.ok(readme.includes('[表情:happy]'));

    // 幂等：再来一次不再“新建”，也不重复写说明
    const second = ensurePoolLayout(fresh);
    assert.equal(second.created.length, 0);
    assert.equal(second.readmeWritten, false);

    // 目录里已有用户自己的分类时：不建默认分类，也不删东西
    const mine = join(root, 'mine');
    mkdirSync(join(mine, 'dance'), { recursive: true });
    writeFileSync(join(mine, 'dance', 'a.png'), 'x');
    const kept = ensurePoolLayout(mine);
    assert.equal(kept.created.length, 0);
    assert.equal(kept.keptExisting, true);
    assert.equal(existsSync(join(mine, 'dance', 'a.png')), true);
    assert.equal(existsSync(join(mine, 'happy')), false);

    // 根目录已经有散图：也算“已经在用”，不铺分类
    const strayDir = join(root, 'stray');
    writeFileSync(join(root, 'stray.png'), 'x');
    mkdirSync(strayDir, { recursive: true });
    writeFileSync(join(strayDir, 'x.webp'), 'x');
    assert.equal(ensurePoolLayout(strayDir).created.length, 0);

    // 通过 StickerPool 扫描也会自动铺（用户只填路径即可）
    const viaScan = join(root, 'via-scan');
    const pool = new StickerPool(viaScan);
    assert.equal(pool.total, 0);
    assert.equal(existsSync(join(viaScan, 'happy')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
