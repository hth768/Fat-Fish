import type { OneBotSegment } from './types.ts';

/** A forward node can contain structured segments or the serialized OneBot CQ format. */
export function forwardSegments(raw: unknown): OneBotSegment[] {
  if (Array.isArray(raw)) return raw.filter(seg => seg && typeof seg.type === 'string' && seg.data && typeof seg.data === 'object');
  if (typeof raw !== 'string') return [];
  const segments: OneBotSegment[] = [];
  let start = 0;
  for (const match of raw.matchAll(/\[CQ:(image|sticker|video),([^\[\]]*)\]/g)) {
    if (start < match.index!) segments.push({ type: 'text', data: { text: raw.slice(start, match.index) } });
    const data = { file: '', url: '', file_id: '' };
    for (const param of match[2].split(',')) {
      const equals = param.indexOf('=');
      const key = param.slice(0, equals);
      if (equals > 0 && (key === 'url' || key === 'file' || key === 'file_id')) {
        data[key] = param.slice(equals + 1).replaceAll('&#44;', ',').replaceAll('&#91;', '[').replaceAll('&#93;', ']').replaceAll('&amp;', '&');
      }
    }
    segments.push({ type: match[1] as 'image' | 'sticker' | 'video', data });
    start = match.index! + match[0].length;
  }
  if (start < raw.length) segments.push({ type: 'text', data: { text: raw.slice(start) } });
  return segments;
}

// Forward nodes are supplied by third parties. Fetch protocol media from QQ CDNs,
// never a node-provided local path, arbitrary host, or redirect target.
export function qqMediaUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password) return;
  if (/(^|\.)(qpic\.cn|qlogo\.cn|gtimg\.(cn|com)|store\.qq\.com)$/.test(url.hostname)
    || ['multimedia.nt.qq.com.cn', 'multimedia.nt.qq.com', 'grouptalk.c2c.qq.com', 'gxh.vip.qq.com'].includes(url.hostname)) return url.href;
}
