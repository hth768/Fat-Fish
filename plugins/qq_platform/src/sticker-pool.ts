/**
 * 表情池：把一个本地文件夹当作「随机表情包池」。
 *
 * 约定：一级子目录名 = 分类名（happy / sad / angry / 开心 …），子目录里的图片属于该分类；
 * 直接放在根目录的图片归入 `随机` 分类。只读、不写文件，扫描结果缓存 60 秒，
 * 所以往目录里丢新图不用重启插件，一分钟内自动生效。
 *
 * 发送侧由 `[表情]` / `[表情:分类]` 标记触发（见 normalize.ts 的 markStickerPoolTag）；
 * 是否真的附图由 config.stickerPoolChance（0–100）掷骰决定。
 */
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';

/** 表情池只认这些图片后缀。 */
const POOL_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);

/** 直接放在池根目录的散图归到这个分类（只用于展示，`[表情]` 本身就是全池随机）。 */
export const STICKER_POOL_ROOT_CATEGORY = '随机';

/**
 * 表情池的默认分类：把「表情池目录」指向一个新的空文件夹时，按这些名字自动建好子目录，
 * 用户把图片拖进去就能用，不必自己起名。顺序即说明文件里的展示顺序。
 */
export const DEFAULT_POOL_CATEGORIES: readonly string[] = [
  'happy',
  'sad',
  'angry',
  'surprised',
  'confused',
  'shy',
  'like',
  'sigh',
  'sleep',
  'fool',
  'baka',
  'cpu',
  'meow',
  'see',
  'reply',
  'morning',
  'givemoney',
  'color',
];

/** 自动生成目录时附带的说明文件名（不是图片，扫描时忽略）。 */
export const POOL_README_NAME = '如何添加表情.md';

/** 各分类对应的中文提示，用在自动生成的说明文件里。 */
const CATEGORY_HINTS: Record<string, string> = {
  happy: '开心、笑、高兴',
  sad: '难过、哭、委屈',
  angry: '生气、愤怒',
  surprised: '惊讶、震惊',
  confused: '疑惑、问号',
  shy: '害羞、脸红',
  like: '喜欢、比心、点赞',
  sigh: '叹气、无奈',
  sleep: '睡觉、困',
  fool: '傻、憨、沙雕',
  baka: '笨蛋、八嘎',
  cpu: '脑子、烧脑',
  meow: '猫、喵',
  see: '看看、围观',
  reply: '回复、应答',
  morning: '早上好、早安',
  givemoney: '给钱、打钱',
  color: '颜色、调色',
};

export interface PoolLayoutResult {
  /** 本次新建的分类子目录名（已存在的不列）。 */
  created: string[];
  /** 是否本次写出/补上了说明文件。 */
  readmeWritten: boolean;
  /** 目录本来就非空（非空时**不建**分类目录，只补说明文件）。 */
  keptExisting: boolean;
}

/** 说明文件正文。 */
export function poolReadmeText(): string {
  const lines: string[] = [
    '# 表情池怎么用',
    '',
    '这个文件夹是 QQ 扩展「表情池」的图库：**一级子目录名就是分类名**，把图片丢进对应子目录即可，',
    '文件名随意，支持 `jpg / jpeg / png / gif / webp / bmp`。',
    '**直接放在本文件旁边（根目录）的图片**统一算「随机」，分类缺图时也可能抽到它们。',
    '',
    '## 分类目录',
    '',
  ];
  for (const name of DEFAULT_POOL_CATEGORIES) {
    lines.push(`- \`${name}\`：${CATEGORY_HINTS[name] ?? ''}`);
  }
  lines.push(
    '',
    '## 怎么让它发图',
    '',
    '模型在回复里写标记，标记本身不会发出去：',
    '',
    '- `[表情]` —— 全池随机抽一张；',
    '- `[表情:happy]` 或 `[表情:开心]` —— 从对应分类抽（中英文/近义词都认，分类写错会回退全池随机）。',
    '',
    '是否真的附图由设置里的「表情池附加概率(%)」掷骰决定，一条回复最多 1 张。',
    '',
    '## 可以自己改',
    '',
    '- 可以新建别的分类目录（例如 `dance`），然后写 `[表情:dance]`；',
    '- 用不上的分类目录直接删掉即可；',
    '- 目录内容有 60 秒缓存，加完图稍等一下就生效，不用重启插件。',
    '',
    '> 本文件由扩展自动生成，删掉也没关系（下次扫描会补一份）。',
    '',
  );
  return lines.join('\n');
}

/**
 * 保证表情池目录可用：
 * - 目录不存在就创建；
 * - 目录为空就按 {@link DEFAULT_POOL_CATEGORIES} 建好分类子目录，并写一份说明文件；
 * - 目录里已有内容时**绝不改动已有文件**，只在缺说明文件时补一份。
 *
 * 任何一步失败都只记日志、不抛错，扫描继续按空池处理。
 */
export function ensurePoolLayout(dir: string, log?: StickerPoolLogger): PoolLayoutResult {
  const result: PoolLayoutResult = { created: [], readmeWritten: false, keptExisting: false };
  if (!dir) return result;
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    log?.warn('表情池：目录无法创建', { dir, err: String(e) });
    return result;
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (e) {
    log?.warn('表情池：目录不可读', { dir, err: String(e) });
    return result;
  }
  const hasContent = entries.some((name) => {
    if (name === POOL_README_NAME) return false;
    try {
      const st = statSync(join(dir, name));
      // 任何子目录都算「用户已有分类」；根目录图片算「随机」也说明用户已经在用了。
      return st.isDirectory() || POOL_EXTS.has(extname(name).toLowerCase());
    } catch {
      return false;
    }
  });
  result.keptExisting = hasContent;
  if (!hasContent) {
    for (const name of DEFAULT_POOL_CATEGORIES) {
      const target = join(dir, name);
      try {
        if (statSync(target).isDirectory()) continue;
      } catch {
        try {
          mkdirSync(target);
          result.created.push(name);
        } catch {
          /* 单个分类建不出来不影响其它分类 */
        }
      }
    }
    if (result.created.length > 0) {
      log?.info('表情池：已自动建好分类目录', { dir, created: result.created.length });
    }
  }
  if (!entries.includes(POOL_README_NAME)) {
    try {
      writeFileSync(join(dir, POOL_README_NAME), poolReadmeText(), 'utf8');
      result.readmeWritten = true;
    } catch {
      /* 只读目录等情况下不写说明 */
    }
  }
  return result;
}

/**
 * 分类名别名：左边是 COO 可能写的词（中文/英文/近义），右边是目录名。
 * 目录名本身的大小写、前缀匹配由 resolveCategory 负责，这张表只补「同义不同名」。
 */
export const STICKER_CATEGORY_ALIASES: Record<string, string> = {
  // 英文近义
  joy: 'happy',
  smile: 'happy',
  laugh: 'happy',
  cheer: 'happy',
  cry: 'sad',
  unhappy: 'sad',
  sorrow: 'sad',
  anger: 'angry',
  mad: 'angry',
  rage: 'angry',
  confuse: 'confused',
  puzzled: 'confused',
  question: 'confused',
  surprise: 'surprised',
  shock: 'surprised',
  wow: 'surprised',
  blush: 'shy',
  shyness: 'shy',
  sleepy: 'sleep',
  tired: 'sleep',
  sighing: 'sigh',
  helpless: 'sigh',
  love: 'like',
  heart: 'like',
  thumbs: 'like',
  look: 'see',
  peek: 'see',
  watch: 'see',
  cat: 'meow',
  kitty: 'meow',
  silly: 'fool',
  stupid: 'fool',
  dumb: 'fool',
  idiot: 'baka',
  money: 'givemoney',
  cash: 'givemoney',
  pay: 'givemoney',
  goodmorning: 'morning',
  dawn: 'morning',
  answer: 'reply',
  respond: 'reply',
  colour: 'color',
  palette: 'color',
  brain: 'cpu',
  thinking: 'cpu',
  // 中文
  开心: 'happy',
  高兴: 'happy',
  快乐: 'happy',
  笑: 'happy',
  大笑: 'happy',
  微笑: 'happy',
  嘿嘿: 'happy',
  难过: 'sad',
  伤心: 'sad',
  悲伤: 'sad',
  哭: 'sad',
  流泪: 'sad',
  委屈: 'sad',
  生气: 'angry',
  愤怒: 'angry',
  火大: 'angry',
  气死: 'angry',
  怒: 'angry',
  疑惑: 'confused',
  困惑: 'confused',
  不懂: 'confused',
  问号: 'confused',
  迷茫: 'confused',
  惊讶: 'surprised',
  震惊: 'surprised',
  吃惊: 'surprised',
  哇: 'surprised',
  害羞: 'shy',
  脸红: 'shy',
  羞: 'shy',
  羞涩: 'shy',
  睡觉: 'sleep',
  困: 'sleep',
  困了: 'sleep',
  睡: 'sleep',
  叹气: 'sigh',
  无奈: 'sigh',
  唉: 'sigh',
  摆烂: 'sigh',
  喜欢: 'like',
  爱: 'like',
  心: 'like',
  比心: 'like',
  点赞: 'like',
  赞: 'like',
  看: 'see',
  看看: 'see',
  围观: 'see',
  偷看: 'see',
  猫: 'meow',
  喵: 'meow',
  猫猫: 'meow',
  小猫咪: 'meow',
  蠢: 'fool',
  傻: 'fool',
  沙雕: 'fool',
  憨: 'fool',
  笨蛋: 'baka',
  白痴: 'baka',
  八嘎: 'baka',
  钱: 'givemoney',
  给钱: 'givemoney',
  打钱: 'givemoney',
  要钱: 'givemoney',
  发财: 'givemoney',
  早上好: 'morning',
  早安: 'morning',
  早晨: 'morning',
  回复: 'reply',
  回话: 'reply',
  应答: 'reply',
  颜色: 'color',
  配色: 'color',
  色彩: 'color',
  调色: 'color',
  大脑: 'cpu',
  脑子: 'cpu',
  烧脑: 'cpu',
  处理器: 'cpu',
};

export interface StickerPoolCategory {
  name: string;
  count: number;
}

export interface StickerPoolEntry {
  /** 图片绝对路径。 */
  file: string;
  /** 所在分类（根目录散图为 `随机`）。 */
  category: string;
}

/** 插件 logger 的最小子集，方便单测注入假 logger。 */
export interface StickerPoolLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

/**
 * 骰子：命中返回 true。
 * chance<=0 永不附；chance>=100 必定附；其余按百分比命中。
 */
export function shouldAttachSticker(chance: number, random: () => number = Math.random): boolean {
  if (!Number.isFinite(chance) || chance <= 0) return false;
  if (chance >= 100) return true;
  return random() * 100 < chance;
}

export class StickerPool {
  private readonly dir: string;
  private readonly log?: StickerPoolLogger;
  private readonly ttlMs: number;
  private cache: { at: number; files: Map<string, string[]>; total: number } | null = null;
  private warnedKey = '';

  constructor(dir: string, log?: StickerPoolLogger, ttlMs = 60_000) {
    this.dir = dir;
    this.log = log;
    this.ttlMs = ttlMs;
  }

  get directory(): string {
    return this.dir;
  }

  /** 目录内容变了想立刻重扫时调用（一般靠 ttl 自动过期即可）。 */
  clearCache(): void {
    this.cache = null;
  }

  /**
   * 立刻扫描一次并返回总张数。扫描时会先 {@link ensurePoolLayout}：
   * 目录不存在就建、空目录铺好默认分类子目录并写说明文件。
   */
  prepare(): number {
    return this.scan().total;
  }

  /** 同一句告警只打一次，避免每条消息刷日志。 */
  private warnOnce(key: string, message: string, meta?: Record<string, unknown>): void {
    if (this.warnedKey === key) return;
    this.warnedKey = key;
    this.log?.warn(message, meta);
  }

  private scan(): { at: number; files: Map<string, string[]>; total: number } {
    const now = Date.now();
    if (this.cache && now - this.cache.at < this.ttlMs) return this.cache;
    const files = new Map<string, string[]>();
    let total = 0;
    const add = (category: string, file: string): void => {
      const list = files.get(category) ?? [];
      list.push(file);
      files.set(category, list);
      total += 1;
    };
    if (!this.dir) {
      this.cache = { at: now, files, total };
      return this.cache;
    }
    let entries: string[];
    try {
      // 目录不存在就建、空目录就铺好默认分类（用户填个新路径即可用）。
      ensurePoolLayout(this.dir, this.log);
      entries = readdirSync(this.dir);
    } catch (e) {
      this.warnOnce(`read:${this.dir}`, '表情池目录不可读，本轮不附加表情', { dir: this.dir, err: String(e) });
      this.cache = { at: now, files, total };
      return this.cache;
    }
    for (const name of entries) {
      const abs = join(this.dir, name);
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        let inner: string[];
        try {
          inner = readdirSync(abs);
        } catch {
          continue;
        }
        for (const file of inner) {
          if (!POOL_EXTS.has(extname(file).toLowerCase())) continue;
          const full = join(abs, file);
          try {
            if (!statSync(full).isFile()) continue;
          } catch {
            continue;
          }
          add(name, full);
        }
        continue;
      }
      if (st.isFile() && POOL_EXTS.has(extname(name).toLowerCase())) add(STICKER_POOL_ROOT_CATEGORY, abs);
    }
    this.cache = { at: now, files, total };
    return this.cache;
  }

  get total(): number {
    return this.scan().total;
  }

  /** 分类及张数（按名字排序），提供给提示词/排查用。 */
  categories(): StickerPoolCategory[] {
    const { files } = this.scan();
    return [...files.entries()]
      .map(([name, list]) => ({ name, count: list.length }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * 把 COO 写的分类词解析成池里真实存在的分类名：
   * 先查别名表，再按目录名（大小写不敏感）精确匹配，最后做前缀/包含匹配。
   */
  resolveCategory(raw?: string | null): string | null {
    const want = (raw ?? '').trim().toLowerCase();
    if (!want) return null;
    const { files } = this.scan();
    if (!files.size) return null;
    const alias = STICKER_CATEGORY_ALIASES[want];
    if (alias && files.has(alias)) return alias;
    for (const name of files.keys()) if (name.toLowerCase() === want) return name;
    for (const name of files.keys()) {
      const lower = name.toLowerCase();
      if (lower.startsWith(want) || want.startsWith(lower)) return name;
    }
    for (const [key, target] of Object.entries(STICKER_CATEGORY_ALIASES)) {
      if (!files.has(target)) continue;
      if (key.includes(want) || want.includes(key)) return target;
    }
    return null;
  }

  /** 抽一张：给了分类就用该分类（解析不到回退全池并告警），否则全池随机。 */
  pick(rawCategory?: string | null, random: () => number = Math.random): StickerPoolEntry | null {
    const { files, total } = this.scan();
    if (!total) return null;
    let category: string | null = null;
    if (rawCategory && rawCategory.trim()) {
      category = this.resolveCategory(rawCategory);
      if (!category) {
        this.warnOnce(`category:${rawCategory}`, '表情池分类未找到，本次改用全池随机', { category: rawCategory, dir: this.dir });
      }
    }
    const pool: StickerPoolEntry[] = [];
    if (category) {
      for (const file of files.get(category) ?? []) pool.push({ file, category });
    } else {
      for (const [name, list] of files) for (const file of list) pool.push({ file, category: name });
    }
    if (!pool.length) return null;
    const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(random() * pool.length)));
    return pool[idx];
  }

  /** 给提示词看的一行摘要：`happy(10)、sad(10)… 共 119 张`。 */
  summaryText(): string {
    const cats = this.categories();
    if (!cats.length) return '（表情池为空或目录不可读）';
    return `${cats.map((c) => `${c.name}(${c.count})`).join('、')}，共 ${this.total} 张`;
  }
}
