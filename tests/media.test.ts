import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

const tmp = mkdtempSync(join(tmpdir(), 'fat-fish-media-'));
process.env.FAT_FISH_DATA_DIR = join(tmp, 'appdata');
process.env.FAT_FISH_ENGINE_DIR = join(tmp, 'engine');
process.env.QQBOT_ASR_MODEL_DIR = join(tmp, 'no-model');
const { chatMedia, mediaRoute, mediaBinary } = await import('../src/media.ts');
const media = join(process.env.FAT_FISH_DATA_DIR, 'media');
const req = (file: string) => ({
  path: '/api/file',
  method: 'GET',
  body: {},
  query: new URLSearchParams({ path: file }),
  bot: 'feiyu',
});
after(() => rmSync(tmp, { recursive: true, force: true }));
test('images become vision inputs, file streaming supports range, protected locations stay private', async () => {
  const png = await sharp({ create: { width: 12, height: 12, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  const { parts } = await chatMedia({ images: ['data:image/png;base64,' + png.toString('base64')] });
  assert.match(parts[0].image_url.url, /^data:image\/jpeg;base64,/);
  const file = join(media, readdirSync(media)[0]);
  const slice = (await mediaRoute(req(file), 'bytes=1-3')) as Response;
  assert.equal(slice.status, 206);
  assert.deepEqual(Buffer.from(await slice.arrayBuffer()), png.subarray(1, 4));
  const suffix = (await mediaRoute(req(file), 'bytes=-2')) as Response;
  assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), png.subarray(-2));
  assert.equal(((await mediaRoute(req(file), 'bytes=99999-')) as Response).status, 416);
  const neighbor = join(tmp, 'appdata-other');
  mkdirSync(neighbor);
  writeFileSync(join(neighbor, 'photo.png'), png);
  assert.equal(((await mediaRoute(req(join(neighbor, 'photo.png')))) as Response).status, 403);
  writeFileSync(join(media, 'secrets.json'), '{}');
  assert.equal(((await mediaRoute(req(join(media, 'secrets.json')))) as Response).status, 403);
  await assert.rejects(() => chatMedia({ images: ['data:text/html;base64,QQ=='] }), /格式/);
  await assert.rejects(() => chatMedia({ audio: 'data:audio/wav;base64,QQ==' }), /模型/);
});
test(
  'video produces a decodable ordered contact sheet',
  { skip: spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status !== 0 },
  async () => {
    const fixture = execFileSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=48x48:r=4:d=1',
        '-c:v',
        'libvpx',
        '-f',
        'webm',
        'pipe:1',
      ],
      { windowsHide: true },
    );
    const converted = await chatMedia({ video: 'data:video/webm;base64,' + fixture.toString('base64') });
    const meta = await sharp(
      Buffer.from(converted.parts[0].image_url.url.split(',')[1], 'base64'),
    ).metadata();
    assert.equal(meta.format, 'jpeg');
    assert.ok(meta.width >= 320);
    assert.match(converted.text, /时间顺序/);
  },
);
test('portable tools pack is usable without updating PATH', () => {
  const dir = join(process.env.FAT_FISH_ENGINE_DIR!, 'tools', 'ffmpeg', 'ffmpeg-distribution', 'bin');
  mkdirSync(dir, { recursive: true });
  for (const name of ['ffmpeg', 'ffprobe'] as const) {
    const path = join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
    writeFileSync(path, '');
    assert.equal(mediaBinary(name), process.env[name.toUpperCase() + '_PATH'] || path);
  }
});
