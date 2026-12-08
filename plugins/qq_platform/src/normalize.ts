import { nowIso, shortTime } from 'cortico/core/util.ts';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { faceName, faceIdByName } from './qface-map.ts';
import { customSticker, STICKER_POOL_SENTINEL } from './sticker-tag.ts';
import type { OneBotSegment } from './types.ts';

/**
 * 把「表情包:文件名」解析成表情包目录内的绝对路径，越界一律拒绝。
 *
 * 这个标记的文本来自**入站消息**，也就是群友可控内容。若直接 `join(emojiDir, fname)`，
 * `..\..\` 能一路逃出表情包目录，指向本机任意文件，再作为图片发出去——等于把
 * 「读取任意文件并外传」的能力交给任何能发言的人。这里做三重收敛：
 *   1. 拒绝绝对路径与含 `..` 的名字；
 *   2. 解析后必须仍落在 emojiDir 之内（含符号链接指向的真实路径再验一次）；
 *   3. 必须是普通文件。
 * 精确文件名不存在时，会在同一目录内补全或替换常见图片扩展名；任何候选都不满足时，
 * 返回空值，由发送端报告失败。
 */
function resolveEmojiFile(emojiDir: string, fname: string): string | null {
  try {
    if (!fname || fname.length > 200) return null;
    if (isAbsolute(fname) || /^[a-zA-Z]:/.test(fname) || fname.includes('\0')) return null;
    // 归一化各平台分隔符后，任何 `..` 片段都直接拒绝
    const unified = fname.replace(/[\\/]/g, sep);
    if (unified.split(sep).some((seg) => seg === '..')) return null;

    const base = resolve(emojiDir);
    const candidates = [resolve(base, unified)];
    const imageExtensions = ['.gif', '.png', '.jpg', '.jpeg', '.webp'];
    const extension = /\.[a-z0-9]{2,5}$/i;
    if (extension.test(unified)) {
      // 模型有时会根据经验猜扩展名；保留原名优先，再尝试常见图片扩展名。
      for (const ext of imageExtensions) {
        const swapped = resolve(base, unified.replace(extension, ext));
        if (!candidates.includes(swapped)) candidates.push(swapped);
      }
    } else {
      // 索引里可能只保存了不带扩展名的 hash 文件名。
      for (const ext of imageExtensions) candidates.push(resolve(base, unified + ext));
    }

    // 符号链接再验一次真实路径，防止「目录内软链指向目录外」
    const realBase = realpathSync(base);
    for (const target of candidates) {
      const rel = relative(base, target);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;

      let realTarget = '';
      try {
        realTarget = realpathSync(target);
      } catch {
        continue; // 当前候选不存在，继续尝试其它扩展名
      }
      const realRel = relative(realBase, realTarget);
      if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) continue;

      if (statSync(realTarget).isFile()) return target;
    }
    return null; // 所有候选都不存在或越界
  } catch {
    return null;
  }
}

// 仅供测试断言路径收敛用（命名空间导出不进入运行时契约）。
export const __resolveEmojiFileForTest = resolveEmojiFile;

export function resolveLibraryImage(name: string, dirs: string[]): string | null {
  for (const dir of new Set(dirs.filter(Boolean))) {
    const file = resolveEmojiFile(dir, name);
    if (file) return file;
  }
  return null;
}

/** 图片库使用同一套目录边界检查，但目录与 emojiDir 永远分开。 */
function resolveImageFile(imageDir: string, fname: string): string | null {
  return resolveEmojiFile(imageDir, fname);
}

export const __resolveImageFileForTest = resolveImageFile;

/** 把 OneBot 消息段数组渲染为对模型友好的纯文本（含引用/表情/@ 标注）。 */
export function renderIncoming(
  segments: OneBotSegment[] | string | undefined,
  ctx: { timezone: string; selfId: number; replyText?: string; replyRef?: string; fileNames?: (string | null)[] },
): string {
  if (typeof segments === 'string') return segments;
  if (!segments || !Array.isArray(segments)) return '';
  const out: string[] = [];
  let fileIndex = 0;
  if (ctx.replyText && ctx.replyRef) {
    out.push(`「引用 ${ctx.replyRef}${ctx.replyText ? '：' + ctx.replyText : ''}」`);
  }
  for (const seg of segments) {
    switch (seg.type) {
      case 'text':
        out.push(seg.data.text ?? '');
        break;
      case 'at':
        out.push(formatMention(seg.data.qq, seg.data.name, ctx.selfId));
        break;
      case 'face':
        out.push(`[表情${seg.data.id}：${faceName(Number(seg.data.id))}]`);
        break;
      case 'image':
        out.push(seg.data.summary ? `[图片：${seg.data.summary}]` : '[图片]');
        break;
      case 'markdown':
        // QQ 机器人（官方 bot / 第三方 bot）发的图文卡片是 markdown 段，
        // 原样落到 default 只会剩一个 [markdown] 占位，正文全丢。
        out.push(renderMarkdownSegments(String((seg.data as { content?: string }).content ?? '')) || '[卡片]');
        break;
      case 'record':
        out.push('[语音]');
        break;
      case 'video':
        out.push('[视频]');
        break;
      case 'file':
        // 文件名来自外部消息，不能原样拼进提示词；world 会在成功落盘后补充
        // 由内容哈希生成的固定文件名，未能下载时只保留中性占位。
        if (ctx.fileNames) {
          const file = ctx.fileNames[fileIndex++];
          out.push(file ? `[文件:${file}]` : '[文件未保存：未取得下载地址或下载/保存失败]');
        } else out.push('[文件]');
        break;
      case 'forward':
        out.push('[合并转发消息]');
        break;
      case 'json':
      case 'xml': {
        const card = parseJsonCard(seg.data.data);
        out.push(card ? `[卡片：${card}]` : '[卡片]');
        break;
      }
      default:
        out.push(`[${seg.type}]`);
    }
  }
  return out.join('').trim();
}

/** 机器人 markdown 段 → 可读文字：图片语法→[图片]，链接只留文字，去掉标题/加粗标记。 */
export function renderMarkdownSegments(content: string): string {
  return String(content ?? '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[图片]')
    .replace(/\[\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function formatMention(qq: string | number, name: string | undefined, selfId: number): string {
  const id = Number(qq);
  if (id === selfId) return '@我';
  return name ? `@${name}` : `@${qq}`;
}

/** 纯文本形态（无引用），用于历史/搜索展示。 */
export function renderSegmentsPlain(segments: OneBotSegment[] | string | undefined): string {
  if (typeof segments === 'string') return segments;
  if (!segments || !Array.isArray(segments)) return '';
  return segments
    .map((seg) => {
      switch (seg.type) {
        case 'text':
          return seg.data.text ?? '';
        case 'at':
          return `@${seg.data.name ?? seg.data.qq}`;
        case 'face':
          return `[表情${seg.data.id}]`;
        case 'image':
          return '[图片]';
        case 'markdown':
          return renderMarkdownSegments(String((seg.data as { content?: string }).content ?? '')) || '[卡片]';
        case 'record':
          return '[语音]';
        case 'video':
          return '[视频]';
        case 'file':
          return '[文件]';
        case 'forward':
          return '[合并转发]';
        default:
          return `[${seg.type}]`;
      }
    })
    .join('');
}

/**
 * 把待发送文本构建为 OneBot 发送段（对齐 fat-fish parse_reply_segments）：
 *   - [表情包:文件名] → image 段（本地文件，位于 emojiDir 下；缺扩展名或写错常见扩展名时自动修正，仍找不到则回调 onMissing）
 *   - [图片:文件名] → image 段（本地文件，位于 imageDir 下；目录与 emojiDir 分开）
 *   - [表情N] / [表情N:名称] → face 段
 *   - [中文表情名]（命中映射，如 [旺柴]/[笑哭]）→ face 段
 *   - @名字 / @QQ号 → at 段
 *   - 其它 [..] → 普通文本（保留方括号原样）
 * 对应库目录为空时也回调 onMissing。
 */
export function buildOutgoing(text: string, emojiDir = '', imageDir = '', imageTransport: 'path' | 'base64' = 'path', stickerDir = emojiDir, onMissing?: (kind: string, name: string, dirs: string[], reason: string) => void): OneBotSegment[] {
  const imageSegment = (file: string): OneBotSegment | null => {
    try {
      if (statSync(file).size > 64 * 1024 * 1024) return null;
    } catch { return null; }
    if (imageTransport === 'base64') {
      try {
        return { type: 'image', data: { file: `base64://${readFileSync(file).toString('base64')}` } };
      } catch {
        return null;
      }
    }
    return { type: 'image', data: { file } };
  };
  const segments: OneBotSegment[] = [];
  const re = /\[((?:表情包:|图片:)[^\[\]]*|[^\[\]]{1,40})\]|@([^\s@，,。！？!?；;：:()[\]{}<>]{1,30})/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last && text[m.index - 1] === '\\' && /^(表情包|图片):/.test(m[1] ?? '')) {
      segments.push({ type: 'text', data: { text: text.slice(last, m.index - 1) + m[0] } });
      last = re.lastIndex;
      continue;
    }
    if (m.index > last) segments.push({ type: 'text', data: { text: text.slice(last, m.index) } });
    if (m[1] !== undefined) {
      const inner = m[1];
      const whole = m[0];
      if (inner.startsWith('表情包:') || inner.startsWith('图片:')) {
        const sticker = inner.startsWith('表情包:');
        const fname = inner.slice(inner.indexOf(':') + 1).trim();
        const dirs = sticker ? [stickerDir, emojiDir] : [imageDir];
        const file = resolveLibraryImage(fname, dirs);
        const segment = file ? imageSegment(file) : null;
        if (segment?.type === 'image') segments.push(sticker ? customSticker(segment.data.file) : segment);
        else onMissing?.(sticker ? '表情包' : '图片', fname.slice(0, 200).replace(/[\r\n\x00-\x1f]/g, ' '), dirs, file ? '文件不可读取或超过 64 MiB' : '文件不存在或不是安全的库内文件');
      } else if (/^表情\s*\d+(?:[:：][^\]]*)?$/.test(inner)) {
        const id = inner.match(/^表情\s*(\d+)/)![1];
        segments.push({ type: 'face', data: { id: Number(id) } });
      } else {
        const fid = faceIdByName(inner);
        if (fid !== null) segments.push({ type: 'face', data: { id: fid } });
        else segments.push({ type: 'text', data: { text: whole } });
      }
    } else if (m[2] !== undefined) {
      // @名字 / @QQ号 → at 段。但 @all / @全体成员 / @everyone 一律视为普通文本：
      // at 全体是受 qq_admin（action=at_all）+ admin.enabled 授权保护的高危操作，
      // 不能在普通回复正文里被「写个 @all 就绕过去」。
      const mention = m[2];
      const isAtAll = /^all$|^全体成员$|^everyone$/i.test(mention);
      if (isAtAll) {
        segments.push({ type: 'text', data: { text: '@' + mention } });
      } else {
        segments.push({ type: 'at', data: { qq: mention, name: /^(\d{5,})$/.test(mention) ? undefined : mention } });
      }
    }
    last = re.lastIndex;
  }
  if (last < text.length) segments.push({ type: 'text', data: { text: text.slice(last) } });
  if (segments.length === 0 && !last) segments.push({ type: 'text', data: { text } });
  return segments;
}

export interface SplitReplyOptions {
  atPosition?: 'head' | 'tail';
  /** 是否按句拆分（false 则整段作为一条）。 */
  splitBySentence: boolean;
  /** 每条消息最多容纳句数。 */
  sentencesPerMessage: number;
  /** 单条消息字节上限，超过则对文字再按字节硬切。 */
  maxBytes: number;
  /** 短句合并阈值：一句的「字数」低于该值时不单独成条，并入相邻一条（0=关闭）。 */
  minSentenceChars?: number;
  /** 整段字数达到该值时放弃拆句、整段作为一条发送（0=关闭）。 */
  noSplitChars?: number;
  /** 整段字数达到该值时改用「合并转发」一张卡片发送（0=关闭）。 */
  forwardChars?: number;
}

/**
 * 「字数」：不计空白和标点/符号的可见字符数（中文一字记 1，英文一个字母记 1，emoji 不计）。
 * 用它判断「太棒了！」这类短句：标点不算字，所以是 3 字而不是 4。
 */
export function countChars(text: string): number {
  let n = 0;
  for (const ch of text) {
    if (ch === STICKER_POOL_SENTINEL) continue; // 定位哨兵不可见、最终不发出，不算字
    if (/\s/.test(ch)) continue;
    if (/[\p{P}\p{S}]/u.test(ch)) continue;
    n += 1;
  }
  return n;
}

/**
 * 按字数算发送间隔（模拟真人节奏）：字数 ≤ minChars 取 minMs，≥ maxChars 取 maxMs，中间线性插值。
 * 参数非法（maxChars <= minChars、minMs > maxMs）时退化为安全取值，绝不抛错。
 */
export function sendIntervalForChars(
  chars: number,
  minChars: number,
  maxChars: number,
  minMs: number,
  maxMs: number,
): number {
  const loChars = Number.isFinite(minChars) && minChars > 0 ? minChars : 0;
  const hiChars = Number.isFinite(maxChars) && maxChars > loChars ? maxChars : loChars + 1;
  const loMs = Number.isFinite(minMs) && minMs >= 0 ? minMs : 0;
  const hiMsRaw = Number.isFinite(maxMs) && maxMs >= 0 ? maxMs : loMs;
  const hiMs = hiMsRaw < loMs ? loMs : hiMsRaw;
  const n = Number.isFinite(chars) && chars > 0 ? chars : 0;
  if (n <= loChars) return Math.round(loMs);
  if (n >= hiChars) return Math.round(hiMs);
  const t = (n - loChars) / (hiChars - loChars);
  return Math.round(loMs + (hiMs - loMs) * t);
}

/**
 * 短句并入相邻句：一句话字数不足 minChars 时，优先接到前一条尾巴上；
 * 若它排在最前面（前面还没东西），就先攒着、并进后面第一条（保持原顺序）。
 */
export function mergeShortSentences(sentences: string[], minChars: number): string[] {
  if (!(minChars > 0)) return sentences;
  const out: string[] = [];
  let carry = '';
  for (const s of sentences) {
    if (countChars(s) < minChars) {
      if (out.length) out[out.length - 1] += s;
      else carry += s;
      continue;
    }
    out.push(carry + s);
    carry = '';
  }
  if (carry) {
    if (out.length) out[out.length - 1] += carry;
    else out.push(carry);
  }
  return out;
}

/**
 * 把构建好的发送段拆成多条消息（对齐 fat-fish split_text_segments_by_sentence
 * + split_text_and_images）：文字按句标点或换行拆分，face 跟随最后一条，image 独立成条；
 * 单条仍超 maxBytes 时再按字节硬切。splitBySentence=false 则整体一条。
 */
export function splitReplyIntoMessages(segments: OneBotSegment[], opts: SplitReplyOptions): OneBotSegment[][] {
  const images = segments.filter((s) => s.type === 'image');
  const textParts = segments.filter((s) => s.type !== 'image');
  const groups: OneBotSegment[][] = [];

  if (textParts.length) {
    if (!opts.splitBySentence) {
      groups.push(textParts);
    } else {
      const fullText = textParts
        .filter((s) => s.type === 'text')
        .map((s) => (s.data as { text?: string }).text ?? '')
        .join('');
      const faces = textParts.filter((s) => s.type === 'face');
      const ats = textParts.filter((s) => s.type === 'at');
      const heads = textParts.filter((s) => s.type === 'reply');
      const sentences = splitSentences(fullText, opts.minSentenceChars ?? 0);
      if (sentences.length <= 1) {
        groups.push(textParts);
      } else {
        for (let i = 0; i < sentences.length; i += opts.sentencesPerMessage) {
          const chunk = sentences.slice(i, i + opts.sentencesPerMessage).join('');
          if (opts.maxBytes > 0 && Buffer.byteLength(chunk, 'utf8') > opts.maxBytes) {
            for (const sub of splitLongText(chunk, opts.maxBytes)) {
              groups.push([{ type: 'text', data: { text: sub } }]);
            }
          } else {
            groups.push([{ type: 'text', data: { text: chunk } }]);
          }
        }
        if (heads.length && groups.length) groups[0].unshift(...heads);
        if (faces.length && groups.length) groups[groups.length - 1].push(...faces);
        if (ats.length && groups.length) {
          if (opts.atPosition === 'tail') groups[groups.length - 1].push(...ats);
          else groups[0].unshift(...ats);
        }
      }
    }
  }
  // 即使关闭按句拆分或只有一句，也必须遵守字节上限；保留全部非文本段的位置。
  const bounded: OneBotSegment[][] = [];
  for (const group of groups) {
    let current: OneBotSegment[] = [];
    for (const segment of group) {
      if (segment.type !== 'text' || opts.maxBytes <= 0) { current.push(segment); continue; }
      const parts = splitLongText(String(segment.data.text ?? ''), opts.maxBytes);
      parts.forEach((part, i) => {
        current.push({ type: 'text', data: { text: part } });
        if (i < parts.length - 1) { bounded.push(current); current = []; }
      });
    }
    if (current.length) bounded.push(current);
  }
  for (const img of images) bounded.push([img]);
  return bounded.length ? bounded : [[{ type: 'text', data: { text: '' } }]];
}

/** 把 [表情N] 标记展开成可读名称（用于 env/正文展示）。 */
export function renderTextWithFaces(text: string): string {
  return text.replace(/\[表情(\d+)(?::[^\]]*)?\]/g, (_m, id) => `[表情${id}：${faceName(Number(id))}]`);
}

/** 把长文本按字节数切分为多条（fat-fish split_for_sending 思路）。 */
export function splitLongText(text: string, maxBytes: number): string[] {
  // 按 Unicode 码点累计 UTF-8 字节，避免拆开代理对或在很小的上限下无法前进。
  const limit = Number.isFinite(maxBytes) ? Math.max(4, Math.floor(maxBytes)) : Infinity;
  const chunks: string[] = [];
  let current = '', bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (current && bytes + size > limit) { chunks.push(current); current = ''; bytes = 0; }
    current += ch; bytes += size;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** 合并转发节点（OneBot node 段，身份由 world 层填成本 bot）。 */
export interface ReplyForwardNode {
  type: 'node';
  data: { user_id?: number; nickname?: string; content: OneBotSegment[] };
}

export type ReplyPlanMode = 'messages' | 'forward';

export interface ReplyPlan {
  mode: ReplyPlanMode;
  /** mode==='messages'：按顺序逐条发送的分组；forward 时为空数组。 */
  groups: OneBotSegment[][];
  /** mode==='forward'：合并转发节点；messages 时为空数组。 */
  nodes: ReplyForwardNode[];
  /** 命中的规则（排查用）。 */
  reason: 'split' | 'no-split' | 'forward';
  /** 整段「字数」（排查用）。 */
  chars: number;
}

/** 按句切分（同一套标点规则），供常规拆句与合并转发共用。 */
function splitSentences(fullText: string, minChars: number): string[] {
  const raw = fullText
    .split(/(?<=[。！？!?；;])|\r\n|[\r\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return mergeShortSentences(raw, minChars);
}

/** 合并转发：每个 node 放 sentencesPerMessage 句；表情跟最后一个文字 node，图片各占一个 node。 */
function buildForwardNodes(
  textParts: OneBotSegment[],
  images: OneBotSegment[],
  opts: SplitReplyOptions,
  minChars: number,
): ReplyForwardNode[] {
  const nodes: ReplyForwardNode[] = [];
  const fullText = textParts
    .filter((s) => s.type === 'text')
    .map((s) => (s.data as { text?: string }).text ?? '')
    .join('');
  const faces = textParts.filter((s) => s.type === 'face');
  // at / reply 段进不了纯文本 node，但丢掉就等于「@ 了却没 @ 到」，塞进第一个 node 的头部。
  const heads = textParts.filter((s) => s.type === 'reply');
  const ats = textParts.filter((s) => s.type === 'at');
  const sentences = splitSentences(fullText, minChars);
  const per = Math.max(1, opts.sentencesPerMessage || 1);
  for (let i = 0; i < sentences.length; i += per) {
    const chunk = sentences.slice(i, i + per).join('');
    // 单个 node 仍超字节上限时继续按字节切，避免协议端拒绝超大 node
    const pieces = opts.maxBytes > 0 ? splitLongText(chunk, opts.maxBytes) : [chunk];
    for (const piece of pieces) {
      nodes.push({ type: 'node', data: { content: [{ type: 'text', data: { text: piece } }] } });
    }
  }
  if (nodes.length && heads.length) nodes[0].data.content.unshift(...heads);
  if (nodes.length && ats.length) {
    if (opts.atPosition === 'tail') nodes[nodes.length - 1].data.content.push(...ats);
    else nodes[0].data.content.unshift(...ats);
  }
  if (nodes.length && faces.length) nodes[nodes.length - 1].data.content.push(...faces);
  for (const img of images) nodes.push({ type: 'node', data: { content: [img] } });
  return nodes;
}

/**
 * 决定这条回复怎么发：常规拆句（含短句合并）/ 超长整段一条 / 超长转合并转发。
 * 判断顺序按字数从大到小：≥forwardChars 转卡片，≥noSplitChars 整段，其余常规拆句。
 */
export function planReply(segments: OneBotSegment[], opts: SplitReplyOptions): ReplyPlan {
  const minChars = Math.max(0, opts.minSentenceChars ?? 0);
  const noSplitChars = Math.max(0, opts.noSplitChars ?? 0);
  const forwardChars = Math.max(0, opts.forwardChars ?? 0);
  const textParts = segments.filter((s) => s.type !== 'image');
  const images = segments.filter((s) => s.type === 'image');
  const fullText = textParts
    .filter((s) => s.type === 'text')
    .map((s) => (s.data as { text?: string }).text ?? '')
    .join('');
  const chars = countChars(fullText);

  if (forwardChars > 0 && chars >= forwardChars) {
    const nodes = buildForwardNodes(textParts, images, opts, minChars);
    if (nodes.length) return { mode: 'forward', groups: [], nodes, reason: 'forward', chars };
  }
  if (noSplitChars > 0 && chars >= noSplitChars) {
    return {
      mode: 'messages',
      groups: splitReplyIntoMessages(segments, { ...opts, splitBySentence: false }),
      nodes: [],
      reason: 'no-split',
      chars,
    };
  }
  return {
    mode: 'messages',
    groups: splitReplyIntoMessages(segments, { ...opts, minSentenceChars: minChars }),
    nodes: [],
    reason: 'split',
    chars,
  };
}

/** 解析 OneBot json 卡片描述（minimax / 掘地求生 / 红石等小游戏卡片）。 */
export function parseJsonCard(data: string | undefined): string | null {
  if (!data) return null;
  try {
    const card = JSON.parse(data);
    const detail = card?.meta?.detail_1 ?? card?.meta?.news;
    const prompt = detail?.text ?? card?.prompt;
    const title = [detail?.desc, detail?.title, prompt].find(v => typeof v === 'string' && v.trim())?.trim().slice(0, 200);
    // 只展示 B 站视频地址，不访问外部网络或携带分享跟踪参数。
    for (const raw of [detail?.qqdocurl, detail?.jumpUrl, detail?.url]) {
      if (typeof raw !== 'string' || raw.length > 4096) continue;
      let u: URL;
      try { u = new URL(raw); } catch { continue; }
      if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.port) continue;
      const short = u.hostname === 'b23.tv' && /^\/[a-z\d_-]{1,64}\/?$/i.test(u.pathname);
      const video = ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(u.hostname)
        && /^\/video\/(?:BV[a-z\d]{10}|av\d{1,20})\/?$/i.test(u.pathname);
      if (short || video) {
        const page = u.searchParams.get('p');
        return `${title || 'B站视频'} https://${u.hostname}${u.pathname}${video && page && /^[1-9]\d{0,4}$/.test(page) ? '?p=' + page : ''}`;
      }
    }
    if (title && /哔哩哔哩|bilibili|B站/i.test([detail?.title, detail?.appid === '1109937557' ? 'B站' : '', prompt].join(' '))) {
      return `${title}（未提供可用的视频链接，可在 B 站按标题搜索）`;
    }
    if (typeof prompt === 'string' && prompt.trim()) return prompt.trim().slice(0, 200);
    if (Array.isArray(card?.app) === false && typeof card?.text === 'string') return card.text.slice(0, 200);
  } catch {
    /* 非 JSON，忽略 */
  }
  return null;
}

/** 事件行时间戳前缀。 */
export function eventClock(timezone: string, d: Date = new Date()): string {
  return shortTime(timezone, d);
}

export function eventTs(timezone: string, d: Date = new Date()): string {
  return nowIso(timezone, d);
}
