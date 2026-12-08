import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { existsSync, createWriteStream, statSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const modelFiles = [
  {
    name: 'model_q8.onnx',
    size: 239234116,
    hash: '6887cdd6fc94c3e4cb5aea8b62dead45229643708d20b8ec8a4a736dfb45f6af',
  },
  {
    name: 'tokens.txt',
    size: 315894,
    hash: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  },
];
export function asrModelDir(configured?: string): string {
  const packageDir = fileURLToPath(new URL('../../../', import.meta.url));
  return resolve(
    configured?.trim() ||
      process.env.QQBOT_ASR_MODEL_DIR ||
      join(packageDir, 'models', process.env.QQBOT_ASR_MODEL_NAME || 'sherpa-onnx-sense-voice')
  );
}
function modelFile(dir: string) {
  return ['model_q8.onnx', 'model.int8.onnx', 'model.onnx']
    .map((f) => join(dir, f))
    .find((f) => existsSync(f) && statSync(f).size > 0);
}
export function hasAsrModel(dir: string) {
  const tokens = join(dir, 'tokens.txt');
  return Boolean(modelFile(dir)) && existsSync(tokens) && statSync(tokens).size > 0;
}

const installing = new Map<string, Promise<void>>();
export function downloadAsrModel(dir: string, onProgress: (text: string) => void = () => {}): Promise<void> {
  dir = resolve(dir);
  const active = installing.get(dir);
  if (active) return active;
  const task = install(dir, onProgress).finally(() => installing.delete(dir));
  installing.set(dir, task);
  return task;
}
async function install(dir: string, progress: (text: string) => void) {
  if (hasAsrModel(dir)) return;
  await mkdir(dir, { recursive: true });
  const staging = join(dir, '.download-' + randomUUID());
  await mkdir(staging);
  try {
    for (const { name, size, hash } of modelFiles) {
      progress('正在下载 ' + name);
      const url =
        'https://www.modelscope.cn/models/xiaowangge/sherpa-onnx-sense-voice-small/resolve/master/' + name;
      const response = await fetch(url, { signal: AbortSignal.timeout(900_000) });
      if (!response.ok || !response.body) throw new Error(name + ' 下载失败，HTTP ' + response.status);
      const digest = createHash('sha256');
      let bytes = 0;
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          if (bytes > size) {
            callback(new Error(name + ' 长度不符'));
            return;
          }
          digest.update(chunk);
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.from(response.body),
        verify,
        createWriteStream(join(staging, name), { flags: 'wx' })
      );
      if (bytes !== size || digest.digest('hex') !== hash) throw new Error(name + ' 完整性校验失败');
    }
    // 将权重最后发布，识别器只会看见完整的模型和词表。
    for (const { name } of [...modelFiles].reverse()) await rename(join(staging, name), join(dir, name));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function decodeWav(bytes: Uint8Array) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length < 44 || b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('需要 WAV 音频');
  }
  let format = 0,
    channels = 0,
    rate = 0,
    bits = 0,
    align = 0;
  let audio: Buffer | undefined;
  for (let i = 12; i + 8 <= b.length;) {
    const tag = b.toString('ascii', i, i + 4),
      n = b.readUInt32LE(i + 4),
      start = i + 8;
    if (tag === 'fmt ' && n >= 16 && start + n <= b.length) {
      format = b.readUInt16LE(start);
      channels = b.readUInt16LE(start + 2);
      rate = b.readUInt32LE(start + 4);
      align = b.readUInt16LE(start + 12);
      bits = b.readUInt16LE(start + 14);
      if (format === 65534 && n >= 40) format = b.readUInt16LE(start + 24);
    } else if (tag === 'data') {
      audio = b.subarray(start, Math.min(start + n, b.length));
      break;
    }
    i = start + n + (n % 2);
  }
  if (
    !audio ||
    channels < 1 ||
    channels > 32 ||
    ![16, 24, 32, 8].includes(bits) ||
    align !== (channels * bits) / 8 ||
    rate < 4000 ||
    rate > 384000 ||
    !(format === 1 || (format === 3 && bits === 32))
  )
    throw new Error('不支持的 WAV 编码');
  const samples = new Float32Array(Math.floor(audio.length / align));
  if (!samples.length) throw new Error('WAV 音频为空');
  const width = bits / 8;
  for (let frame = 0; frame < samples.length; frame++) {
    let total = 0;
    for (let c = 0; c < channels; c++) {
      const i = frame * align + c * width;
      total +=
        format === 3
          ? audio.readFloatLE(i)
          : bits === 8
            ? (audio[i] - 128) / 128
            : audio.readIntLE(i, width) / 2 ** (bits - 1);
    }
    samples[frame] = Number.isFinite(total) ? Math.min(1, Math.max(-1, total / channels)) : 0;
  }
  return { samples, sampleRate: rate };
}

interface AsrStream {
  acceptWaveform(wav: ReturnType<typeof decodeWav>): void;
}
interface OfflineRecognizer {
  createStream(): AsrStream;
  decodeAsync(s: AsrStream): Promise<{ text: string }>;
}
let cached: { dir: string; recognizer: Promise<OfflineRecognizer> } | undefined;
export async function transcribeWav(bytes: Uint8Array, modelDir?: string): Promise<string> {
  const wav = decodeWav(bytes);
  const dir = asrModelDir(modelDir);
  if (!cached || cached.dir !== dir) {
    const model = modelFile(dir);
    if (!model || !hasAsrModel(dir))
      throw new Error('本地语音模型缺失，请在语音模型面板下载模型，或设置模型目录');
    const binding = createRequire(import.meta.url)('sherpa-onnx-node') as {
      OfflineRecognizer: { createAsync(config: unknown): Promise<OfflineRecognizer> };
    };
    const recognizer = binding.OfflineRecognizer.createAsync({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        senseVoice: { model, language: 'auto', useInverseTextNormalization: 1 },
        tokens: join(dir, 'tokens.txt'),
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
      decodingMethod: 'greedy_search',
    });
    cached = { dir, recognizer };
    void recognizer.catch(() => {
      if (cached?.recognizer === recognizer) cached = undefined;
    });
  }
  const recognizer = await cached.recognizer;
  const stream = recognizer.createStream();
  stream.acceptWaveform(wav);
  const result = await recognizer.decodeAsync(stream);
  return result.text.replace(/<\|[^|]*\|>/g, '').trim();
}
