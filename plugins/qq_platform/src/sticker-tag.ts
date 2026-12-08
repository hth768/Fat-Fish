/**
 * 表情池发送标记的解析与定位。
 *
 * 独立成模块（不依赖 cortico 运行时），这样 `node --test` 可以直接单测。
 * 流程：`[表情]` / `[表情:分类]` → 换成不可见哨兵 → 按句拆分成多条气泡后，
 * 用哨兵找回标记所在的那条，把图片插进去（图片和文字同一条 send_msg 发出）。
 */
import type { OneBotSegment } from './types.ts';
import type { ReplyForwardNode } from './normalize.ts';

/** 表情池触发标记：`[表情]`（全池随机）或 `[表情:分类]`（指定分类）。半角/全角括号与冒号都认。 */
export const STICKER_POOL_TAG_RE = /[[［]表情(?:[:：]([^[［\]］]{0,40}))?[\]］]/g;

/** 整条正文只有这一个标记（允许前后空白）：即「单发表情」。 */
const STICKER_POOL_TAG_ONLY_RE = /^\s*[[［]表情(?:[:：][^[［\]］]{0,40})?[\]］]\s*$/;

/** 是否「单发表情」：正文里除了一个 `[表情]` / `[表情:分类]` 之外没有任何别的字。 */
export function isSoloStickerTag(text: string): boolean {
  return STICKER_POOL_TAG_ONLY_RE.test(text);
}

/**
 * 标记定位哨兵（U+2063 不可见分隔符）：拆句会把正文重新分组成多条消息，
 * 用哨兵标记「表情该挂在哪一句」，等分组定了再换成 image 段，发送前一定删干净。
 */
export const STICKER_POOL_SENTINEL = '\u2063';

export interface StickerPoolTagHit {
  /** 第一个标记换成哨兵、其余标记删掉后的正文。 */
  text: string;
  /** 第一个标记里写的分类（`[表情]` 为 null）。 */
  category: string | null;
  /** 正文里出现了几个标记（一条回复只会附一张图）。 */
  count: number;
}

/**
 * 标记两侧都紧贴正文时补的停顿符。模型常写成「好耶[表情]那我们出发吧」这种
 * 「两句话直接顶在一起」的形式，标记本身不发出，去掉后就成了「好耶那我们出发吧」，
 * 两句粘成一整句、中间没有任何标点。补一个逗号即可，不影响原意也不改拆句规则。
 */
const STICKER_POOL_JOIN_COMMA = '，';

/** 这个字符算「正文」吗（非空白、非标点/符号）。只有两侧都是正文时才需要补逗号。 */
function isBodyChar(ch: string): boolean {
  return !!ch && !/\s/.test(ch) && !/[\p{P}\p{S}]/u.test(ch);
}

/** 去掉正文里所有定位哨兵（不附图时用，保留补上的停顿符）。 */
export function dropStickerSentinel(text: string): string {
  return text.split(STICKER_POOL_SENTINEL).join('');
}

/** 把第一个 `[表情…]` 标记换成哨兵、其余标记删掉，保留标记所在的句子位置。 */
export function markStickerPoolTag(text: string): StickerPoolTagHit {
  let count = 0;
  let category: string | null = null;
  let out = '';
  let last = 0;
  const re = new RegExp(`(?:${STICKER_POOL_TAG_RE.source})+`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const slashes = /\\+$/.exec(text.slice(0, m.index))?.[0].length ?? 0;
    if (slashes % 2) continue;
    const tags = [...m[0].matchAll(new RegExp(STICKER_POOL_TAG_RE.source, 'g'))];
    const first = count === 0;
    count += tags.length;
    if (first) category = (tags[0][1] ?? '').trim() || null;
    out += text.slice(last, m.index);
    // 标记前后都是正文（如「好耶[表情]那我们」）时补一个逗号，
    // 这样标记换成图片、或者被删掉之后，两句话之间仍有停顿。
    const prev = m.index > 0 ? text[m.index - 1] : '';
    const next = m.index + m[0].length < text.length ? text[m.index + m[0].length] : '';
    if (isBodyChar(prev) && isBodyChar(next)) out += STICKER_POOL_JOIN_COMMA;
    out += first ? STICKER_POOL_SENTINEL : '';
    last = m.index + m[0].length;
  }
  out += text.slice(last);
  return { text: out, category, count };
}

/** 去掉正文里所有表情池标记（不附图时用）。 */
export function stripStickerPoolTags(text: string): string {
  return dropStickerSentinel(markStickerPoolTag(text).text);
}

/** NapCat 的自定义表情图片子类型。普通图片不带这个标记。 */
export function customSticker(file: string): OneBotSegment {
  return { type: 'image', data: { file, sub_type: 1, summary: '[动画表情]' } };
}

/** 在一条消息的段里找到哨兵：删掉哨兵并把图片插到同一气泡；找不到返回 false。 */
function placeStickerInSegs(segs: OneBotSegment[], file: string): boolean {
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.type !== 'text') continue;
    const data = seg.data as { text?: string };
    if (typeof data.text !== 'string' || !data.text.includes(STICKER_POOL_SENTINEL)) continue;
    const cleaned = data.text.split(STICKER_POOL_SENTINEL).join('');
    if (cleaned.trim()) {
      data.text = cleaned;
      segs.splice(i + 1, 0, customSticker(file));
    } else {
      // 标记单独占了一条（比如整句只有 [表情]）：这条就只发图片
      segs.splice(i, 1, customSticker(file));
    }
    return true;
  }
  return false;
}

/** 兜底清掉残留哨兵（避免不可见字符发到 QQ）。 */
function scrubStickerSentinels(segs: OneBotSegment[]): void {
  for (const seg of segs) {
    if (seg.type !== 'text') continue;
    const data = seg.data as { text?: string };
    if (typeof data.text === 'string' && data.text.includes(STICKER_POOL_SENTINEL)) {
      data.text = data.text.split(STICKER_POOL_SENTINEL).join('');
    }
  }
}

/**
 * 把表情池图片挂到哨兵所在的那条气泡（同一条 send_msg），这样图紧跟着那句话，
 * 而不是像现有拆句逻辑那样被抽到最后一条消息。找不到哨兵时退回最后一条。
 */
export function attachStickerPoolImage(groups: OneBotSegment[][], file: string): boolean {
  for (const group of groups) if (placeStickerInSegs(group, file)) return true;
  for (const group of groups) scrubStickerSentinels(group);
  if (groups.length) {
    groups[groups.length - 1].push(customSticker(file));
    return true;
  }
  return false;
}

/** 合并转发版：把图片挂到哨兵所在的 node 内容里，找不到退回最后一个 node。 */
export function attachStickerPoolImageToNodes(nodes: ReplyForwardNode[], file: string): boolean {
  for (const node of nodes) if (placeStickerInSegs(node.data.content, file)) return true;
  for (const node of nodes) scrubStickerSentinels(node.data.content);
  if (nodes.length) {
    nodes[nodes.length - 1].data.content.push(customSticker(file));
    return true;
  }
  return false;
}

/** 清掉分组里所有残留哨兵（「表情单独发一条」时用）。 */
export function scrubStickerPoolSentinels(groups: OneBotSegment[][]): void {
  for (const group of groups) scrubStickerSentinels(group);
}

/** 一条只含图片的消息段（「表情单独发一条」时插在最前面）。 */
export function stickerImageSegments(file: string): OneBotSegment[] {
  return [customSticker(file)];
}
