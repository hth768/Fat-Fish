import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { complete, type CompletionOptions } from './providers.ts';
import { engineDir, settings, type Fields } from './storage.ts';
import sharp from 'sharp';

// Optional dependency: the rest of the application can run without local model support.
const transformersPackage: string = '@huggingface/transformers';
interface CaptionModel {
  (pixels: unknown, options: { max_new_tokens: number }): Promise<{ generated_text: string }[]>;
  dispose(): Promise<void>;
}

const defaultModel = 'Qwen/Qwen2.5-VL-3B-Instruct';
let loaded: { key: string; model: CaptionModel } | undefined;
let inference: Promise<void> = Promise.resolve();
const captionsByModel = new WeakMap<CaptionModel, WeakMap<Fields, string>>();

export function localVisionPath(name: string, cache: string) {
  const candidates = [resolve(name), join(cache, name)];
  if (!isAbsolute(name) && /^[\w.-]+\/[\w.-]+$/.test(name)) {
    const id = 'models--' + name.replace('/', '--');
    for (const base of [join(cache, 'hub', id), join(cache, id)]) {
      const refs = join(base, 'refs', 'main'),
        snapshots = join(base, 'snapshots');
      if (existsSync(refs)) {
        const hash = readFileSync(refs, 'utf8').trim();
        if (/^[a-f0-9]{7,64}$/i.test(hash)) candidates.push(join(snapshots, hash));
      }
      if (existsSync(snapshots)) {
        for (const entry of readdirSync(snapshots, { withFileTypes: true })) {
          if (entry.isDirectory()) candidates.push(join(snapshots, entry.name));
        }
      }
    }
  }
  const found = candidates.find(
    (dir) => existsSync(join(dir, 'config.json')) && existsSync(join(dir, 'onnx')),
  );
  if (!found)
    throw Error(
      '找不到兼容的本地视觉 ONNX 模型。请选择含 config.json、分词器、预处理器和 onnx/ 的 Transformers.js image-to-text 模型目录，或配置本机视觉服务。',
    );
  return found;
}
function withModel<T>(cfg: Fields, job: (model: CaptionModel) => Promise<T>) {
  const next = inference.then(async () => {
    const name = String(cfg.LOCAL_VL_MODEL || defaultModel);
    const key = localVisionPath(name, cfg.HF_HOME || join(engineDir, 'hf_cache'));
    if (loaded?.key !== key) {
      if (loaded) await loaded.model.dispose();
      loaded = undefined;
      const { pipeline } = await import(transformersPackage);
      const quantized = readdirSync(join(key, 'onnx')).some((file) => /_quantized\.onnx$/i.test(file));
      const model = await pipeline('image-to-text', key, {
        local_files_only: true,
        device: 'cpu',
        dtype: quantized ? 'q8' : 'fp32',
      });
      loaded = { key, model };
    }
    return job(loaded.model);
  });
  inference = next.then(
    () => {},
    () => {},
  );
  return next;
}
export async function preloadVision() {
  const cfg = settings();
  if (cfg.ENABLE_LOCAL_VL && cfg.PRELOAD_LOCAL_VL && !cfg.LOCAL_VL_BASE_URL)
    await withModel(cfg, async () => {});
}
export async function captionVisionMessages(
  messages: Fields[],
  describe: (blob: Blob) => Promise<string>,
  cache = new WeakMap<Fields, string>(),
  signal?: AbortSignal,
) {
  const conversation: Fields[] = [],
    captions: string[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content) || !message.content.some((p: Fields) => p.type === 'image_url')) {
      conversation.push(message);
      continue;
    }
    const parts: Fields[] = [];
    for (const part of message.content as Fields[]) {
      signal?.throwIfAborted();
      if (part.type !== 'image_url') {
        parts.push(part);
        continue;
      }
      let caption = cache.get(part);
      if (!caption) {
        const url = String(part.image_url?.url || ''),
          comma = url.indexOf(',');
        const header = /^data:(image\/(?:jpeg|png|gif|webp));base64$/i.exec(url.slice(0, comma));
        if (!header || comma < 0 || url.length - comma > 48 * 1024 * 1024)
          throw Error('图片需为 JPEG、PNG、GIF 或 WebP 的 base64 附件，且小于 36 MiB');
        const blob = new Blob([Uint8Array.from(Buffer.from(url.slice(comma + 1), 'base64'))], {
          type: header[1].toLowerCase(),
        });
        caption = (await describe(blob)).trim();
        if (!caption) throw Error('ONNX 模型未返回图像描述');
        cache.set(part, caption);
      }
      captions.push(caption);
      parts.push({ type: 'text', text: '本地图像识别结果：' + caption });
    }
    conversation.push({
      ...message,
      content: parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('\n') : parts,
    });
  }
  if (!captions.length) throw Error('缺少视觉输入');
  return { messages: conversation, captions };
}
async function localComplete(cfg: Fields, messages: Fields[], options: CompletionOptions): Promise<Fields> {
  const model = String(cfg.LOCAL_VL_MODEL || defaultModel);
  if (cfg.LOCAL_VL_BASE_URL) {
    const url = new URL(String(cfg.LOCAL_VL_BASE_URL));
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username ||
      url.password
    )
      throw Error('本机视觉服务需填写回环地址');
    if (!url.pathname.endsWith('/chat/completions'))
      url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions';
    const timeout = AbortSignal.timeout(120000);
    const payload: Fields = { model, messages, stream: false };
    if (options.tools?.length) payload.tools = options.tools;
    const result = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      body: JSON.stringify(payload),
    });
    if (!result.ok) throw Error('本机视觉服务 HTTP ' + result.status);
    const message = ((await result.json()) as Fields).choices?.[0]?.message;
    const calls = message?.tool_calls;
    if (!message?.content?.trim() && !calls?.length) throw Error('本机视觉服务未返回可用描述或工具调用');
    if (
      calls &&
      (!Array.isArray(calls) ||
        calls.some(
          (call) =>
            !call?.id ||
            typeof call.function?.name !== 'string' ||
            typeof call.function?.arguments !== 'string',
        ))
    )
      throw Error('本机视觉服务返回了无效工具调用');
    return { ...message, role: 'assistant' };
  }
  const captioned = await withModel(cfg, async (model) => {
    const { RawImage } = await import(transformersPackage);
    const cache = captionsByModel.get(model) || new WeakMap<Fields, string>();
    captionsByModel.set(model, cache);
    return captionVisionMessages(
      messages,
      async (blob) => {
        const { data, info } = await sharp(Buffer.from(await blob.arrayBuffer()), {
          limitInputPixels: 50000000,
        })
          .rotate()
          .resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: 'white' })
          .toColourspace('srgb')
          .raw()
          .toBuffer({ resolveWithObject: true });
        options.signal?.throwIfAborted();
        const result = await model(new RawImage(data, info.width, info.height, info.channels), {
          max_new_tokens: 96,
        });
        return result[0]?.generated_text || '';
      },
      cache,
      options.signal,
    );
  });
  options.signal?.throwIfAborted();
  try {
    return await complete(captioned.messages, {
      ...options,
      capability: options.tools?.length ? 'tools' : 'chat',
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    if (options.tools?.length) throw error;
    return { role: 'assistant', content: '本地图像识别结果：\n' + captioned.captions.join('\n') };
  }
}
export async function completeVision(messages: Fields[], options: CompletionOptions = {}): Promise<Fields> {
  const cfg = settings(),
    errors: string[] = [];
  if (cfg.ENABLE_CLOUD_VL !== false) {
    try {
      return await complete(messages, { ...options, capability: 'vision' });
    } catch (error) {
      options.signal?.throwIfAborted();
      errors.push(String((error as Error).message));
    }
  }
  if (cfg.ENABLE_LOCAL_VL) {
    try {
      return await localComplete(cfg, messages, options);
    } catch (error) {
      options.signal?.throwIfAborted();
      errors.push(String((error as Error).message));
    }
  }
  throw Error(errors.join('；') || '请在配置页开启本地或云端视觉');
}
