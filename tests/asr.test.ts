import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { RuntimeVoiceCfg } from '../plugins/qq_platform/src/voice.ts';
import { transcribeAudioBytes } from '../plugins/qq_platform/src/voice.ts';
import { decodeWav } from '../plugins/qq_platform/src/asr/native.ts';

function stereoPcm() {
  const b = Buffer.alloc(48);
  b.write('RIFF');
  b.writeUInt32LE(40, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(2, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(64000, 28);
  b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(4, 40);
  b.writeInt16LE(8192, 44);
  b.writeInt16LE(24576, 46);
  return b;
}

test('WAV 校验、混合声道和数据视图偏移', () => {
  const wav = stereoPcm();
  const padded = Buffer.concat([Buffer.alloc(13), wav]);
  const decoded = decodeWav(padded.subarray(13));
  assert.equal(decoded.sampleRate, 16000);
  assert.deepEqual([...decoded.samples], [0.5]);
  assert.throws(() => decodeWav(wav.subarray(0, 43)), /WAV/);
});

test('通过兼容服务发送 WAV 与 OpenAI multipart', async (t) => {
  const calls: Array<{ path: string; key: string; type: string; body: Buffer }> = [];
  const server = createServer(async (r, s) => {
    const chunks: Buffer[] = [];
    for await (const chunk of r) chunks.push(chunk);
    calls.push({
      path: r.url || '',
      key: r.headers.authorization || '',
      type: r.headers['content-type'] || '',
      body: Buffer.concat(chunks),
    });
    s.writeHead(200, { 'content-type': 'application/json' }).end('{"text":"识别结果"}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const wav = stereoPcm();
  for (const path of ['/asr', '/v1', '/audio/transcriptions']) {
    assert.equal(
      await transcribeAudioBytes(wav, {
        transcribeUrl: base + path,
        asrApiKey: 'test-key',
        asrModel: 'test-model',
        transcribeTimeout: 3000,
      } as RuntimeVoiceCfg),
      '识别结果'
    );
  }
  assert.deepEqual(
    calls.map((c) => c.path),
    ['/asr', '/v1/audio/transcriptions', '/audio/transcriptions']
  );
  assert.deepEqual(calls[0].body, wav);
  for (const c of calls.slice(1)) {
    assert.match(c.type, /multipart\/form-data/);
    assert.ok(c.body.includes(wav));
    assert.ok(c.body.includes(Buffer.from('test-model')));
    assert.equal(c.key, 'Bearer test-key');
  }
});
