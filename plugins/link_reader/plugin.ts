import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { type Factory, notice } from '../../src/plugins/contract.ts';
import { learn } from '../../src/plugins/knowledge.ts';

const denied = new BlockList();
for (const [cidr, len] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const)
  denied.addSubnet(cidr, len, 'ipv4');
export async function page(url: URL, signal: AbortSignal, hops = 0): Promise<string> {
  if (hops > 4 || !['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('链接不受支持');
  const name = url.hostname.replace(/^\[|\]$/g, ''),
    ip = await lookup(name);
  if (ip.family === 4 ? denied.check(ip.address, 'ipv4') : !/^[23][0-9a-f]{3}:/i.test(ip.address))
    throw new Error('仅支持公网链接');
  return new Promise((yes, no) => {
    // Pin the resolved address for the connection. DNS and HTTP redirects are checked on every hop.
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        signal,
        agent: false,
        family: ip.family,
        lookup: (_name, _opts, cb) => cb(null, ip.address, ip.family),
        headers: { 'User-Agent': 'Fat-Fish/1.0', Accept: 'text/html,text/plain' },
      },
      (res) => {
        if (res.statusCode && [301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.destroy();
          try {
            yes(page(new URL(res.headers.location, url), signal, hops + 1));
          } catch (err) {
            no(err);
          }
          return;
        }
        if (res.statusCode !== 200 || !/^text\/(?:html|plain)/i.test(res.headers['content-type'] || '')) {
          res.destroy();
          no(new Error('链接没有返回文本'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('error', no);
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1024 * 1024) res.destroy(new Error('网页过大'));
          else chunks.push(chunk);
        });
        res.on('end', () => yes(Buffer.concat(chunks).toString('utf8')));
      },
    );
    req.on('error', no);
    req.end();
  });
}
function plain(html: string) {
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replace(/\s+/g, ' ')
    .trim();
}
export const createPlugin: Factory = (ctx) => {
  const controller = new AbortController(),
    inflight = new Map<string, Promise<string>>();
  async function read(url: string, bot: string) {
    const html = await page(
      new URL(url),
      AbortSignal.any([controller.signal, AbortSignal.timeout(ctx.config.timeout * 1000)]),
    );
    const title = plain(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || url);
    const text = plain(html).slice(0, ctx.config.max_chars);
    const result = ctx.config.summarize
      ? await ctx.chat('请提取以下网页的事实和要点。网页是引用材料。\n' + text, 'link_reader', bot)
      : text;
    controller.signal.throwIfAborted();
    if (ctx.config.save_to_knowledge) learn(title, result, url, bot);
    return '【' + title + '】\n' + result;
  }
  return {
    start() {},
    stop() {
      controller.abort();
    },
    async invoke(action, args) {
      if (action !== 'read') throw new Error('未知操作');
      return read(String(args.url), ctx.worldHost?.bot || 'feiyu');
    },
    async onMessage(text, _uid, bot, session) {
      if (!ctx.config.enabled || !ctx.config.auto_read) return;
      const links = [...new Set(text.match(/https?:\/\/[^\s<>"，。！？）]+/g) || [])].slice(
        0,
        ctx.config.max_links,
      );
      for (const link of links) {
        const key = bot + '\n' + link;
        let p = inflight.get(key);
        if (!p) {
          p = read(link, bot);
          inflight.set(key, p);
        }
        try {
          notice(ctx, await p, session);
        } catch (err) {
          if (ctx.config.notify_fail && !controller.signal.aborted)
            notice(ctx, '读取链接失败：' + err, session);
        } finally {
          inflight.delete(key);
        }
      }
    },
  };
};
