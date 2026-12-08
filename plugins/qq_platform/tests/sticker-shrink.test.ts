import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  buildShrinkArgs,
  fitWithin,
  needsShrink,
  parseImageSize,
  shrinkExt,
  shrinkFolder,
  shrinkSticker,
} from '../src/sticker-shrink.ts';

function pngHeader(width: number, height: number, padTo = 40): Buffer {
  const buf = Buffer.alloc(padTo);
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

test('图片头解析：PNG / GIF / JPEG / WebP / BMP 都能读出宽高', () => {
  assert.deepEqual(parseImageSize(pngHeader(1920, 1080)), { width: 1920, height: 1080, kind: 'png' });

  const gif = Buffer.alloc(16);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(320, 6);
  gif.writeUInt16LE(240, 8);
  assert.deepEqual(parseImageSize(gif), { width: 320, height: 240, kind: 'gif' });

  // JPEG：SOI + APP0 段 + SOF0（高 480、宽 640）
  const jpeg = Buffer.alloc(40);
  jpeg.set([0xff, 0xd8], 0);
  jpeg.set([0xff, 0xe0, 0x00, 0x10], 2);
  jpeg.set([0xff, 0xc0, 0x00, 0x11, 0x08], 20);
  jpeg.writeUInt16BE(480, 25);
  jpeg.writeUInt16BE(640, 27);
  assert.deepEqual(parseImageSize(jpeg), { width: 640, height: 480, kind: 'jpeg' });

  // WebP（VP8 有损）：RIFF....WEBP VP8 [size][frame tag 3][sync 3][w 2][h 2]
  const webp = Buffer.alloc(32);
  webp.write('RIFF', 0, 'ascii');
  webp.writeUInt32LE(24, 4);
  webp.write('WEBP', 8, 'ascii');
  webp.write('VP8 ', 12, 'ascii');
  webp.writeUInt32LE(10, 16);
  webp.writeUInt16LE(800, 26);
  webp.writeUInt16LE(600, 28);
  assert.deepEqual(parseImageSize(webp), { width: 800, height: 600, kind: 'webp' });

  const bmp = Buffer.alloc(30);
  bmp.write('BM', 0, 'ascii');
  bmp.writeInt32LE(300, 18);
  bmp.writeInt32LE(-200, 22);
  assert.deepEqual(parseImageSize(bmp), { width: 300, height: 200, kind: 'bmp' });

  assert.equal(parseImageSize(Buffer.from('not an image at all')), null);
});

test('原地压缩 BMP 使用同种编码的输出后缀，不把 PNG 数据写进 BMP 文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shrink-bmp-'));
  try {
    const original = Buffer.alloc(80); original.write('BM'); original.writeInt32LE(800,18); original.writeInt32LE(600,22);
    const file = join(dir,'a.bmp'); writeFileSync(file,original);
    const result = await shrinkFolder(dir, {maxSide:250,ffmpegCandidates:['fake'],run:async (_bins,args)=>{
      const output = args.at(-1)!; assert.ok(output.endsWith('.bmp'));
      const resized=Buffer.from(original);resized.writeInt32LE(250,18);resized.writeInt32LE(188,22);writeFileSync(output,resized);return true;
    }});
    assert.equal(result.shrunk,1);assert.ok(existsSync(file));
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('等比缩放到框内：保持比例、最长边等于上限、短边不为 0', () => {
  assert.deepEqual(fitWithin(1000, 500, 250), { width: 250, height: 125 });
  assert.deepEqual(fitWithin(500, 1000, 250), { width: 125, height: 250 });
  assert.deepEqual(fitWithin(300, 300, 250), { width: 250, height: 250 });
  assert.deepEqual(fitWithin(10, 10, 250), { width: 10, height: 10 });
  assert.deepEqual(fitWithin(1000, 1, 250), { width: 250, height: 1 });
});

test('是否需要压缩：两边都不超限就不动，0 视为关闭', () => {
  assert.equal(needsShrink({ width: 250, height: 250 }, 250), false);
  assert.equal(needsShrink({ width: 251, height: 10 }, 250), true);
  assert.equal(needsShrink({ width: 10, height: 251 }, 250), true);
  assert.equal(needsShrink({ width: 4000, height: 4000 }, 0), false);
  assert.equal(needsShrink({ width: 4000, height: 4000 }, Number.NaN), false);
});

test('压缩参数：GIF 走调色板两遍、其余 lanczos、webp/bmp 转 png', () => {
  const target = fitWithin(1000, 800, 250);
  const gifArgs = buildShrinkArgs('a.gif', 'b.gif', target, 'gif');
  assert.ok(gifArgs.join(' ').includes('palettegen'));
  assert.ok(gifArgs.includes('-loop'));
  const jpgArgs = buildShrinkArgs('a.jpg', 'b.jpg', target, 'jpeg');
  assert.ok(jpgArgs.join(' ').includes(`scale=${target.width}:${target.height}:flags=lanczos`));
  assert.equal(shrinkExt('webp', 'a.webp'), '.png');
  assert.equal(shrinkExt('bmp', 'a.bmp'), '.png');
  assert.equal(shrinkExt('jpeg', 'a.jpeg'), '.jpg');
  assert.equal(shrinkExt('gif', 'a.gif'), '.gif');
});

test('批量压缩整个目录：只压超限的、原地替换、dryRun 只统计', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shrink-folder-'));
  try {
    mkdirSync(join(dir, 'happy'));
    mkdirSync(join(dir, 'sad'));
    const big = join(dir, 'happy', 'big.png');
    const small = join(dir, 'sad', 'small.png');
    const root = join(dir, 'root.png');
    writeFileSync(big, pngHeader(800, 600, 200));
    writeFileSync(small, pngHeader(100, 100));
    writeFileSync(root, pngHeader(640, 480, 120));
    writeFileSync(join(dir, 'readme.txt'), 'not an image');

    const dry = await shrinkFolder(dir, {
      maxSide: 250,
      ffmpegCandidates: ['ffmpeg'],
      dryRun: true,
      run: async () => { throw new Error('dryRun 不应调用 ffmpeg'); },
    });
    assert.equal(dry.scanned, 3);
    assert.equal(dry.shrunk, 0);
    assert.equal(dry.wouldShrink.length, 2);
    assert.equal(statSync(big).size, 200, 'dryRun 不能改文件');

    let runs = 0;
    const res = await shrinkFolder(dir, {
      maxSide: 250,
      ffmpegCandidates: ['ffmpeg'],
      run: async (_bins, args) => {
        runs += 1;
        writeFileSync(args[args.length - 1], Buffer.alloc(40));
        return true;
      },
    });
    assert.equal(runs, 2);
    assert.equal(res.scanned, 3);
    assert.equal(res.shrunk, 2);
    assert.equal(res.skipped, 1);
    assert.equal(res.failed, 0);
    assert.equal(statSync(big).size, 40, '原地替换成压缩结果');
    assert.equal(statSync(root).size, 40);
    assert.equal(statSync(small).size, pngHeader(100, 100).length, '未超限的不动');
    assert.ok(res.bytesAfter < res.bytesBefore);
    // 原文件名保留（池的分类/文件引用不变）
    assert.equal(existsSync(big), true);
    assert.equal(existsSync(join(dir, 'happy', 'big.png')).valueOf(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('压图：未超限不动原图；超限才产出缓存文件；同图第二次命中缓存', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shrink-test-'));
  try {
    const small = join(dir, 'small.png');
    writeFileSync(small, pngHeader(100, 100));
    assert.equal(await shrinkSticker(small, { maxSide: 250, cacheDir: join(dir, 'cache'), ffmpegCandidates: ['ffmpeg'] }), small);

    const big = join(dir, 'big.png');
    writeFileSync(big, pngHeader(1200, 900, 64));
    let runs = 0;
    const run = async (_bins: string[], args: string[]) => {
      runs += 1;
      writeFileSync(args.at(-1)!, Buffer.alloc(20));
      return true;
    };
    const first = await shrinkSticker(big, { maxSide: 250, cacheDir: join(dir, 'cache'), ffmpegCandidates: ['ffmpeg'], run });
    assert.notEqual(first, big);
    assert.ok(first.startsWith(join(dir, 'cache')));
    assert.equal(statSync(first).isFile(), true);
    assert.equal(runs, 1);

    const second = await shrinkSticker(big, { maxSide: 250, cacheDir: join(dir, 'cache'), ffmpegCandidates: ['ffmpeg'], run });
    assert.equal(second, first);
    assert.equal(runs, 1, '第二次应命中缓存，不再调 ffmpeg');

    // ffmpeg 失败 → 原图（不阻断发送）
    const big2 = join(dir, 'big2.png');
    writeFileSync(big2, pngHeader(1200, 900, 64));
    const failed = await shrinkSticker(big2, {
      maxSide: 250,
      cacheDir: join(dir, 'cache'),
      ffmpegCandidates: ['ffmpeg'],
      run: async () => false,
    });
    assert.equal(failed, big2);

    // 没有 ffmpeg 候选 → 原图
    const noBin = await shrinkSticker(big2, { maxSide: 250, cacheDir: join(dir, 'cache2'), ffmpegCandidates: [] });
    assert.equal(noBin, big2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
