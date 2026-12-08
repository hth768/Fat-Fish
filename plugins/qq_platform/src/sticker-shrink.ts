/**
 * 表情池图片发送前压缩尺寸。
 *
 * 为什么单独一个模块：池里的图常是几千像素的原图（有的整张 QQ 截图、有的几百 KB 的 GIF），
 * 直接发出去又慢又占带宽。这里在发送前读文件头拿到宽高，超过 `maxSide` 就用 ffmpeg 等比缩到框内，
 * 结果写进缓存目录复用（同一张图、同一尺寸只压一次）。
 *
 * 刻意不依赖 cortico 框架，`node --test` 能直接导入（框架包只在应用运行时存在）。
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { extname, join } from 'node:path';

export type ImageKind = 'jpeg' | 'png' | 'gif' | 'webp' | 'bmp' | 'unknown';

export interface ImageSize {
  width: number;
  height: number;
  kind: ImageKind;
}

export interface ShrinkLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}

/** 只读文件头拿宽高，避免为了判定尺寸去调 ffprobe（多一个外部依赖、也多一次进程）。 */
export function parseImageSize(buf: Uint8Array): ImageSize | null {
  const b = buf;
  const at = (i: number) => b[i] ?? 0;

  // PNG：89 50 4E 47 0D 0A 1A 0A + IHDR，宽高在 16/20（大端）
  if (
    b.length >= 24 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47 &&
    at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a
  ) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height, kind: 'png' };
    return null;
  }

  // GIF：GIF87a / GIF89a，逻辑屏幕宽高在 6/8（小端）
  if (b.length >= 10 && at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) {
    const width = at(6) | (at(7) << 8);
    const height = at(8) | (at(9) << 8);
    if (width > 0 && height > 0) return { width, height, kind: 'gif' };
    return null;
  }

  // BMP：BM，宽高在 18/22（小端，高可为负）
  if (b.length >= 26 && at(0) === 0x42 && at(1) === 0x4d) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const width = Math.abs(view.getInt32(18, true));
    const height = Math.abs(view.getInt32(22, true));
    if (width > 0 && height > 0) return { width, height, kind: 'bmp' };
    return null;
  }

  // WebP：RIFF....WEBP，三种子格式
  if (
    b.length >= 30 && at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 &&
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50
  ) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const chunk = String.fromCharCode(at(12), at(13), at(14), at(15));
    if (chunk === 'VP8 ') {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      if (width > 0 && height > 0) return { width, height, kind: 'webp' };
      return null;
    }
    if (chunk === 'VP8L') {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height, kind: 'webp' };
      return null;
    }
    if (chunk === 'VP8X') {
      const width = 1 + (at(24) | (at(25) << 8) | (at(26) << 16));
      const height = 1 + (at(27) | (at(28) << 8) | (at(29) << 16));
      if (width > 0 && height > 0) return { width, height, kind: 'webp' };
      return null;
    }
    return null;
  }

  // JPEG：FF D8 之后逐段扫，遇到 SOF 系列取宽高
  if (b.length >= 4 && at(0) === 0xff && at(1) === 0xd8) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let offset = 2;
    while (offset + 9 < b.length) {
      if (at(offset) !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = at(offset + 1);
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const length = view.getUint16(offset + 2, false);
      if (length < 2) return null;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        const height = view.getUint16(offset + 5, false);
        const width = view.getUint16(offset + 7, false);
        if (width > 0 && height > 0) return { width, height, kind: 'jpeg' };
        return null;
      }
      offset += 2 + length;
    }
    return null;
  }

  return null;
}

/** 等比缩到 maxSide×maxSide 的框内，最短边至少 1px。 */
export function fitWithin(width: number, height: number, maxSide: number): { width: number; height: number } {
  const limit = Math.max(1, Math.floor(maxSide));
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  if (w <= limit && h <= limit) return { width: w, height: h };
  const scale = Math.min(limit / w, limit / h);
  return {
    width: Math.max(1, Math.min(limit, Math.round(w * scale))),
    height: Math.max(1, Math.min(limit, Math.round(h * scale))),
  };
}

/** 是否需要压缩：maxSide<=0 视为关闭；非有限值也视为关闭。 */
export function needsShrink(size: { width: number; height: number }, maxSide: number): boolean {
  if (!Number.isFinite(maxSide) || maxSide <= 0) return false;
  const limit = Math.floor(maxSide);
  return size.width > limit || size.height > limit;
}

/** 压缩输出用的扩展名：webp/bmp 统一转 png，其余保持原样。 */
export function shrinkExt(kind: ImageKind, file: string): string {
  if (kind === 'webp' || kind === 'bmp') return '.png';
  if (kind === 'png' || kind === 'jpeg' || kind === 'gif') return kind === 'jpeg' ? '.jpg' : `.${kind}`;
  return extname(file).toLowerCase() || '.png';
}

/** ffmpeg 参数：GIF 走两遍调色板保持动画，其余单遍 lanczos 缩放。 */
export function buildShrinkArgs(input: string, output: string, target: { width: number; height: number }, kind: ImageKind): string[] {
  const scale = `scale=${target.width}:${target.height}:flags=lanczos`;
  const head = ['-hide_banner', '-loglevel', 'error', '-y', '-i', input];
  if (kind === 'gif') {
    return [
      ...head,
      '-vf',
      `${scale},split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=3`,
      '-loop', '0',
      output,
    ];
  }
  if (kind === 'png') return [...head, '-vf', scale, '-compression_level', '9', output];
  return [...head, '-vf', scale, '-q:v', '4', output];
}

export interface ShrinkOptions {
  maxSide: number;
  cacheDir: string;
  /** ffmpeg 候选可执行文件（按顺序试，全失败就返回原图）。 */
  ffmpegCandidates: string[];
  log?: ShrinkLogger;
  /** 测试注入用：返回 true 表示成功产出输出文件。 */
  run?: (candidates: string[], args: string[]) => Promise<boolean>;
}

function runFfmpeg(candidates: string[], args: string[], index = 0): Promise<boolean> {
  if (index >= candidates.length) return Promise.resolve(false);
  const bin = candidates[index];
  const output = args[args.length - 1];
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean, retry: boolean) => {
      if (settled) return;
      settled = true;
      if (retry) void runFfmpeg(candidates, args, index + 1).then(resolve);
      else resolve(ok);
    };
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(bin, args, { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    } catch {
      finish(false, true);
      return;
    }
    const timer = setTimeout(() => {
      try { proc.kill(); } catch { /* ignore */ }
      finish(false, true);
    }, 20000);
    proc.on('error', () => { clearTimeout(timer); finish(false, true); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 && existsSync(output)) finish(true, false);
      else finish(false, true);
    });
  });
}

/**
 * 需要时把图片等比压到 maxSide 以内，返回可直接发送的文件路径。
 * 失败/未超限/读不到尺寸都返回原路径，绝不阻断发送。
 */
export async function shrinkSticker(file: string, opts: ShrinkOptions): Promise<string> {
  const { maxSide, cacheDir, ffmpegCandidates } = opts;
  if (!Number.isFinite(maxSide) || maxSide <= 0) return file;
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return file;
  }
  if (!stat.isFile() || stat.size === 0) return file;
  let size: ImageSize | null = null;
  try {
    size = parseImageSize(readFileSync(file));
  } catch {
    return file;
  }
  if (!size || !needsShrink(size, maxSide)) return file;

  const target = fitWithin(size.width, size.height, maxSide);
  const ext = shrinkExt(size.kind, file);
  const key = createHash('sha256')
    .update(`${file}|${stat.size}|${Math.floor(stat.mtimeMs)}|${maxSide}`)
    .digest('hex')
    .slice(0, 16);
  const output = join(cacheDir, `shrink-${key}${ext}`);
  if (existsSync(output)) return output;

  const candidates = ffmpegCandidates.filter(Boolean);
  if (!candidates.length) {
    opts.log?.warn('图片压缩：没有可用的 ffmpeg，按原图发送', { file });
    return file;
  }

  try {
    mkdirSync(cacheDir, { recursive: true });
  } catch {
    return file;
  }
  const temp = `${output.slice(0, -ext.length)}.${randomUUID()}.tmp${ext}`;
  const args = buildShrinkArgs(file, temp, target, size.kind);
  const run = opts.run ?? ((bins, a) => runFfmpeg(bins, a));
  const ok = await run(candidates, args);
  if (!ok) {
    try { if (existsSync(temp)) unlinkSync(temp); } catch { /* ignore */ }
    opts.log?.warn('图片压缩：ffmpeg 未成功，按原图发送', { file, target });
    return file;
  }
  try {
    if (statSync(temp).size >= stat.size && size.kind !== 'gif') {
      unlinkSync(temp);
      return file;
    }
    renameSync(temp, output);
  } catch {
    try { if (existsSync(temp)) unlinkSync(temp); } catch { /* ignore */ }
    return file;
  }
  opts.log?.info('图片压缩：已缩到目标尺寸', {
    file,
    output,
    from: `${size.width}x${size.height}`,
    to: `${target.width}x${target.height}`,
  });
  return output;
}

export interface ShrinkFolderResult {
  /** 扫到的图片文件数（含未超限的）。 */
  scanned: number;
  /** 实际压缩并替换成功的张数。 */
  shrunk: number;
  /** 未超限、不需要压缩的张数。 */
  skipped: number;
  /** 压缩失败或读不出尺寸的张数。 */
  failed: number;
  /** 所有图片压缩前的字节数。 */
  bytesBefore: number;
  /** 压缩后的字节数（失败/跳过的按原大小计）。 */
  bytesAfter: number;
  /** 预览模式下本会压缩的文件（dryRun 时填）。 */
  wouldShrink: string[];
}

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);

function listImages(dir: string, depth: number, out: string[]): void {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0) listImages(full, depth - 1, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (IMAGE_EXT.has(ext)) out.push(full);
  }
}

export interface ShrinkFolderOptions extends Omit<ShrinkOptions, 'cacheDir'> {
  /** true 只统计、不改文件。 */
  dryRun?: boolean;
  /** 递归层数（表情池是一级目录=分类，默认 2 层足够）。 */
  depth?: number;
}

/**
 * 把整个表情池目录里超过 maxSide 的图**原地**压一次（一次性的整理动作，发送时不必再压）。
 * 压缩失败的文件原样保留，返回值里给出统计。
 */
export async function shrinkFolder(dir: string, opts: ShrinkFolderOptions): Promise<ShrinkFolderResult> {
  const result: ShrinkFolderResult = { scanned: 0, shrunk: 0, skipped: 0, failed: 0, bytesBefore: 0, bytesAfter: 0, wouldShrink: [] };
  const maxSide = opts.maxSide;
  const files: string[] = [];
  listImages(dir, Math.max(0, Math.min(5, opts.depth ?? 2)), files);
  const candidates = opts.ffmpegCandidates.filter(Boolean);
  const run = opts.run ?? ((bins: string[], a: string[]) => runFfmpeg(bins, a));
  for (const file of files) {
    result.scanned += 1;
    let stat;
    try {
      stat = statSync(file);
    } catch {
      result.failed += 1;
      continue;
    }
    result.bytesBefore += stat.size;
    result.bytesAfter += stat.size;
    let size: ImageSize | null = null;
    try {
      size = parseImageSize(readFileSync(file));
    } catch {
      size = null;
    }
    if (!size) {
      if (IMAGE_EXT.has(extname(file).toLowerCase())) result.failed += 1;
      continue;
    }
    if (!needsShrink(size, maxSide)) {
      result.skipped += 1;
      continue;
    }
    if (opts.dryRun) {
      result.wouldShrink.push(file);
      result.skipped += 1;
      continue;
    }
    if (!candidates.length) {
      result.failed += 1;
      continue;
    }
    const target = fitWithin(size.width, size.height, maxSide);
    // 原地整理必须保持编码与扩展名一致，WebP/BMP 不套用缓存路径的转 PNG 策略。
    const ext = extname(file).toLowerCase();
    const temp = `${file.slice(0, file.length - extname(file).length)}.${randomUUID()}.tmp${ext}`;
    const ok = await run(candidates, buildShrinkArgs(file, temp, target, size.kind));
    if (!ok) {
      try { if (existsSync(temp)) unlinkSync(temp); } catch { /* ignore */ }
      result.failed += 1;
      opts.log?.warn('表情池压缩：单张失败，保留原图', { file });
      continue;
    }
    try {
      const after = statSync(temp).size;
      renameSync(temp, file);
      result.bytesAfter += after - stat.size;
      result.shrunk += 1;
    } catch {
      try { if (existsSync(temp)) unlinkSync(temp); } catch { /* ignore */ }
      result.failed += 1;
    }
  }
  if (result.shrunk > 0) {
    opts.log?.info('表情池压缩：完成', {
      dir,
      scanned: result.scanned,
      shrunk: result.shrunk,
      skipped: result.skipped,
      failed: result.failed,
      savedBytes: result.bytesBefore - result.bytesAfter,
    });
  }
  return result;
}
