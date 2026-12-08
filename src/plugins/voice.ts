import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { settings, type Fields } from '../storage.ts';

export function wav(pcm: Buffer, rate: number) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
export async function openLocal(opts: Fields) {
  if (!opts.model || !opts.tokens || !existsSync(opts.model) || !existsSync(opts.tokens))
    throw Error('请选择 ONNX 语音模型和 tokens.txt');
  const { OfflineTts } = createRequire(import.meta.url)('sherpa-onnx-node');
  return await OfflineTts.createAsync({
    model: {
      vits: { model: opts.model, tokens: opts.tokens, lexicon: opts.lexicon || '' },
      numThreads: 2,
      debug: 0,
      provider: 'cpu',
    },
    maxNumSentences: 2,
  });
}
export async function generateLocal(tts: any, text: string, speed: number, sid: number, signal: AbortSignal) {
  const out = await tts.generateAsync({ text, speed, sid, onProgress: () => !signal.aborted });
  signal.throwIfAborted();
  const pcm = Buffer.alloc(out.samples.length * 2);
  out.samples.forEach((x: number, i: number) =>
    pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x)) * 32767), i * 2),
  );
  return wav(pcm, out.sampleRate || tts.sampleRate);
}
export function glmSettings() {
  const cfg = settings(),
    provider = Object.values<Fields>(cfg.AI_PROVIDERS || {}).find((p) => {
      try {
        return ['api.z.ai', 'open.bigmodel.cn', 'api.zhipuai.cn'].includes(new URL(p.base_url).hostname);
      } catch {
        return false;
      }
    });
  return {
    url: cfg.GLM_TTS_URL || 'https://api.z.ai/api/paas/v4/audio/speech',
    key: cfg.GLM_API_KEY || provider?.api_key || process.env.GLM_API_KEY || '',
    voice: cfg.TTS_VOICE || 'tongtong',
  };
}
export async function glmSpeech(text: string, signal: AbortSignal) {
  const { url, key, voice } = glmSettings();
  if (!key) throw Error('GLM 语音需要 API Key');
  const r = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'glm-tts', input: text, voice, response_format: 'pcm' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
  });
  if (!r.ok) throw Error('GLM TTS HTTP ' + r.status);
  const pcm = Buffer.from(await r.arrayBuffer());
  return pcm.subarray(0, 4).toString() === 'RIFF' ? pcm : wav(pcm, 24000);
}
