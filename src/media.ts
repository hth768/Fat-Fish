import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import {
  asrModelDir,
  downloadAsrModel,
  hasAsrModel,
  transcribeWav,
} from '../plugins/qq_platform/src/asr/native.ts';
import { dataDir, engineDir, root, settings, writeAtomic, type ApiRequest, type Fields } from './storage.ts';

const run = promisify(execFile);
const types: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.weba': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
};
const extensions = new Map(Object.entries(types).map(([ext, type]) => [type, ext]));
extensions.set('image/jpg', '.jpg');
extensions.set('audio/x-wav', '.wav');
const mediaDir = join(dataDir, 'media'),
  formats = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,flv,mpegts,mpeg,ogg,asf,wav,mp3,flac,aac';
function modelDir() {
  const cfg = settings(),
    qq = cfg.plugin_config?.qq_platform?.asr || cfg.CORTICO_WORLDS?.qqbot?.asr;
  const packed = join(engineDir, 'models', 'sherpa-onnx-sense-voice');
  return asrModelDir(
    cfg.ASR_MODEL_DIR ||
      qq?.localModelPath ||
      process.env.QQBOT_ASR_MODEL_DIR ||
      (hasAsrModel(packed) ? packed : undefined),
  );
}
function decode(input: unknown, kind: string) {
  if (typeof input !== 'string' || !input) throw Error('媒体附件为空');
  const comma = input.indexOf(',');
  if (comma < 0 || comma > 180) throw Error('附件需要浏览器 data URL');
  const fields = input.slice(5, comma).toLowerCase().split(';'),
    mime = fields[0];
  if (
    !input.startsWith('data:') ||
    !mime.startsWith(kind + '/') ||
    !extensions.has(mime) ||
    fields.at(-1) !== 'base64'
  )
    throw Error('媒体格式不支持');
  const encoded = input.slice(comma + 1),
    limit = kind === 'image' ? 16 * 1024 * 1024 : 64 * 1024 * 1024;
  if (
    encoded.length > Math.ceil(limit / 3) * 4 ||
    !encoded ||
    !/^[a-z0-9+/]+={0,2}$/i.test(encoded) ||
    encoded.length % 4 === 1
  )
    throw Error('无效或过大的媒体附件');
  const bytes = Buffer.from(encoded, 'base64');
  return { bytes, ext: extensions.get(mime)! };
}
function save(bytes: Buffer, ext: string) {
  const path = join(mediaDir, randomUUID() + ext);
  writeAtomic(path, bytes);
  return path;
}
export function mediaBinary(tool: 'ffmpeg' | 'ffprobe') {
  const cfg = settings(),
    key = tool.toUpperCase() + '_PATH';
  if (cfg[key] || process.env[key]) return String(cfg[key] || process.env[key]);
  const specified = cfg.FFMPEG_PATH || process.env.FFMPEG_PATH;
  if (tool === 'ffprobe' && specified && /ffmpeg(?:\.exe)?$/i.test(specified)) {
    const candidate = specified.replace(/ffmpeg(?=(?:\.exe)?$)/i, 'ffprobe');
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  const exe = process.platform === 'win32' ? tool + '.exe' : tool;
  for (const tools of [join(engineDir, 'tools'), join(root, 'tools')]) {
    const pack = join(tools, 'ffmpeg'),
      dirs = [tools, pack, join(pack, 'bin')];
    if (statSync(pack, { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of readdirSync(pack, { withFileTypes: true })) {
        if (entry.isDirectory() && /^ffmpeg/i.test(entry.name)) dirs.push(join(pack, entry.name, 'bin'));
      }
    }
    for (const dir of dirs) {
      const file = join(dir, exe);
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    }
  }
  return tool;
}
async function convert(path: string, args: string[], maxBuffer = 16 * 1024 * 1024) {
  try {
    const { stdout } = await run(
      mediaBinary('ffmpeg'),
      [
        '-nostdin',
        '-hide_banner',
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        formats,
        '-i',
        path,
        ...args,
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer, timeout: 120000, windowsHide: true },
    );
    if (!stdout.length) throw Error('解码结果为空');
    return stdout;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      throw Error('请安装 FFmpeg 或在配置中设置 FFMPEG_PATH');
    throw Error(
      '媒体转换失败：' + String((err as { stderr?: Buffer }).stderr || (err as Error).message).slice(-350),
    );
  }
}
const wav = (path: string) =>
  convert(
    path,
    ['-vn', '-t', '600', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav'],
    20 * 1024 * 1024,
  );
async function timeline(path: string) {
  const cfg = settings(),
    requested = Number(cfg.VIDEO_MAX_FRAMES || 24),
    frames = Math.min(36, Math.max(1, Math.floor(requested) || 24));
  let duration = 0;
  try {
    const result = await run(
      mediaBinary('ffprobe'),
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        formats,
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        path,
      ],
      { timeout: 15000, windowsHide: true },
    );
    duration = Number.parseFloat(result.stdout);
  } catch {
    /* FFmpeg alone is sufficient for short clips. */
  }
  const count =
    Number.isFinite(duration) && duration > 0
      ? Math.max(1, Math.min(frames, Math.ceil(duration * Math.min(24, Number(cfg.VIDEO_EXTRACT_FPS) || 24))))
      : frames;
  const rate = duration > 0 && Number.isFinite(duration) ? count / duration : 2;
  const cols = Math.min(4, count),
    rows = Math.ceil(count / cols);
  const filter =
    'fps=fps=' +
    rate.toFixed(8) +
    ':round=up,scale=320:320:force_original_aspect_ratio=decrease,pad=320:320:(ow-iw)/2:(oh-ih)/2,tile=' +
    cols +
    'x' +
    rows;
  return convert(path, ['-an', '-vf', filter, '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe']);
}
function imagePart(bytes: Buffer) {
  return { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + bytes.toString('base64') } };
}
export async function chatMedia(body: Fields): Promise<{ parts: Fields[]; text: string }> {
  const parts: Fields[] = [],
    notes: string[] = [];
  const images = body.images || [];
  if (!Array.isArray(images) || images.length > 24) throw Error('一次最多支持 24 张图片');
  for (const image of images) {
    const { bytes, ext } = decode(image, 'image');
    const raster = await sharp(bytes, { limitInputPixels: 50000000 })
      .rotate()
      .resize({ width: 1536, height: 1536, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: 'white' })
      .jpeg({ quality: 86 })
      .toBuffer();
    save(bytes, ext);
    parts.push(imagePart(raster));
  }
  if (body.video) {
    const { bytes, ext } = decode(body.video, 'video'),
      file = save(bytes, ext);
    parts.push(imagePart(await timeline(file)));
    notes.push('附图为视频按时间顺序从左至右、从上至下排列的采样画面。');
    if (settings().ENABLE_VIDEO_AUDIO !== false && hasAsrModel(modelDir())) {
      let audio: Buffer | undefined;
      try {
        audio = await wav(file);
      } catch (err) {
        if (!/does not contain any stream|matches no streams/i.test(String(err))) throw err;
      }
      if (audio) {
        const text = await transcribeWav(audio, modelDir());
        if (text) notes.push('视频语音：' + text);
      }
    }
  }
  if (body.audio) {
    if (settings().ENABLE_VOICE_ASR === false) throw Error('语音识别已关闭');
    const { bytes, ext } = decode(body.audio, 'audio'),
      file = save(bytes, ext);
    if (!hasAsrModel(modelDir())) throw Error('尚未安装语音识别模型，请在配置页安装本地语音模型');
    let text: string;
    if (ext === '.wav') {
      try {
        text = await transcribeWav(bytes, modelDir());
      } catch (err) {
        if (!String(err).includes('WAV')) throw err;
        text = await transcribeWav(await wav(file), modelDir());
      }
    } else text = await transcribeWav(await wav(file), modelDir());
    if (!text) throw Error('未识别到有效语音');
    notes.push('语音转写：' + text);
  }
  return { parts, text: notes.join('\n') };
}

function under(base: string, path: string) {
  const rel = relative(realpathSync(base), path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
async function serveFile(input: string | null, range?: string) {
  if (!input || input.includes('\0')) return new Response('missing path', { status: 400 });
  const dirs = [root, engineDir, dataDir].filter(existsSync);
  const candidates = isAbsolute(input) ? [input] : [resolve(engineDir, input), resolve(root, input)];
  const path = candidates.find(existsSync);
  if (!path) return new Response(null, { status: 404 });
  const actual = realpathSync(path),
    type = types[extname(actual).toLowerCase()];
  if (!type || !dirs.some((base) => under(base, actual))) return new Response(null, { status: 403 });
  const handle = await open(actual, 'r');
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      await handle.close();
      return new Response(null, { status: 404 });
    }
    const headers: Record<string, string> = {
      'content-type': type,
      'accept-ranges': 'bytes',
      'cache-control': 'private, no-cache',
      'x-content-type-options': 'nosniff',
    };
    let start = 0,
      end = st.size - 1;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        start = match[1] ? Number(match[1]) : Math.max(0, st.size - Number(match[2]));
        end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
      }
      if (!match || !(match[1] || match[2]) || start > end || start < 0 || !Number.isSafeInteger(start)) {
        await handle.close();
        return new Response(null, { status: 416, headers: { 'content-range': 'bytes */' + st.size } });
      }
      headers['content-range'] = 'bytes ' + start + '-' + end + '/' + st.size;
    }
    headers['content-length'] = String(end - start + 1);
    if (!st.size) {
      await handle.close();
      return new Response(null, { headers });
    }
    const stream = Readable.toWeb(handle.createReadStream({ start, end })) as ReadableStream<
      Uint8Array<ArrayBuffer>
    >;
    return new Response(stream, { status: range ? 206 : 200, headers });
  } catch (err) {
    await handle.close();
    throw err;
  }
}
const installer = { running: false, percent: 0, log: [] as string[], done: false, error: '', nvidia: false };
function installState() {
  const model = modelDir(),
    present = hasAsrModel(model);
  return {
    ...installer,
    log: [...installer.log],
    model_dir: model,
    model_present: present,
    engine: 'sherpa-onnx',
    device: 'cpu',
  };
}
async function install() {
  try {
    createRequire(import.meta.url)('sherpa-onnx-node');
    await downloadAsrModel(modelDir(), (msg) => {
      installer.log.push(msg);
      installer.percent = msg.includes('tokens') ? 95 : 10;
    });
    installer.percent = 100;
    installer.done = true;
    installer.log.push('本地语音模型已就绪');
  } catch (err) {
    installer.error = String(err);
    installer.log.push(installer.error);
  } finally {
    installer.running = false;
  }
}
export async function mediaRoute(req: ApiRequest, range?: string): Promise<Response | Fields | undefined> {
  if (req.path === '/api/file' && req.method === 'GET') return serveFile(req.query.get('path'), range);
  if (req.path !== '/api/system/install_local_deps') return;
  if (req.method === 'GET') return installState();
  if (req.method !== 'POST') return;
  if (req.body.mode === 'cuda')
    return { ok: false, error: '当前内置语音识别引擎使用 CPU', status: installState() };
  if (installer.running) return { ok: false, status: installState() };
  Object.assign(installer, { running: true, percent: 0, done: false, error: '', log: [] });
  void install();
  return { ok: true, status: installState() };
}
