import { join } from 'node:path';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import type { Factory } from '../../src/plugins/contract.ts';
import { dataDir, settings, writeAtomic } from '../../src/storage.ts';
import { glmSettings, glmSpeech, openLocal, generateLocal } from '../../src/plugins/voice.ts';
export const createPlugin: Factory = (ctx) => {
  let ready = false,
    engine = '',
    local: Awaited<ReturnType<typeof openLocal>> | undefined;
  const ctl = new AbortController(),
    pending = new Map<string, Promise<void>>();
  const base = () =>
    String(ctx.config.url || settings().VOXCPM_TTS_URL || 'http://127.0.0.1:8765').replace(/\/$/, '');
  async function init() {
    const s = settings(),
      preference =
        ctx.config.engine === 'auto' || !ctx.config.engine
          ? s.VOICE_TTS_ENGINE || 'voxcpm'
          : ctx.config.engine;
    ready = false;
    engine = preference;
    if (engine === 'onnx') {
      local = await openLocal(ctx.config);
      ready = true;
      return;
    }
    if (engine === 'glm' && glmSettings().key) {
      ready = true;
      return;
    }
    engine = 'voxcpm';
    try {
      const r = await fetch(base() + '/health', { signal: AbortSignal.timeout(4000) });
      if (!r.ok || !((await r.json()) as { ready: boolean }).ready) throw Error('未就绪');
      ready = true;
    } catch (err) {
      if (glmSettings().key) {
        engine = 'glm';
        ready = true;
      } else throw Error('VoxCPM 服务未就绪 ' + base() + '，' + String(err));
    }
  }
  async function generate(text: string) {
    const s = settings(),
      payload = {
        text,
        voice_desc: s.VOXCPM_VOICE_DESC || '',
        speed: s.VOXCPM_VOICE_SPEED || 1,
        inference_timesteps: s.VOXCPM_INFERENCE_TIMESTEPS || 25,
      };
    if (engine === 'onnx')
      return generateLocal(local, text, payload.speed, Number(ctx.config.speaker_id) || 0, ctl.signal);
    if (engine === 'glm') return glmSpeech(text, ctl.signal);
    try {
      const r = await fetch(base() + '/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(1000 * (s.VOXCPM_TIMEOUT_SECONDS || 180))]),
      });
      if (!r.ok) throw Error('VoxCPM HTTP ' + r.status);
      return Buffer.from(await r.arrayBuffer());
    } catch (err) {
      if (ctl.signal.aborted || !glmSettings().key) throw err;
      return glmSpeech(text, ctl.signal);
    }
  }
  return {
    start: init,
    configure: init,
    stop() {
      ctl.abort();
      ready = false;
      local = undefined;
    },
    status: () => ({ ready, engine, url: base() }),
    async invoke(action, args) {
      const text = String(args.text || '').trim();
      if (action !== 'tts' || !text) throw Error('需要合成文本');
      const s = settings(),
        signature = JSON.stringify([
          engine,
          ctx.config,
          base(),
          s.VOXCPM_VOICE_DESC,
          s.VOXCPM_VOICE_SPEED,
          s.VOXCPM_INFERENCE_TIMESTEPS,
          s.TTS_VOICE,
          text,
        ]);
      const cache = s.VOXCPM_ENABLE_CACHE !== false,
        token = cache ? createHash('sha256').update(signature).digest('hex') : randomUUID();
      const dir = join(dataDir, 'media'),
        path = join(dir, 'tts_' + token + '.wav');
      if (!existsSync(path)) {
        if (!pending.has(path))
          pending.set(
            path,
            generate(text).then((bytes) => {
              ctl.signal.throwIfAborted();
              writeAtomic(path, bytes);
            }),
          );
        try {
          await pending.get(path);
        } finally {
          pending.delete(path);
        }
        if (cache) {
          const keep = Math.max(1, Number(s.VOXCPM_CACHE_MAX_FILES ?? 200)),
            files = readdirSync(dir)
              .filter((f) => /^tts_[0-9a-f]{64}\.wav$/.test(f))
              .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
              .sort((a, b) => b.t - a.t);
          for (const { f } of files.slice(keep)) unlinkSync(join(dir, f));
        }
      }
      if (args.play !== false) ctx.publish({ type: 'audio', path }, args.session);
      return { path };
    },
  };
};
