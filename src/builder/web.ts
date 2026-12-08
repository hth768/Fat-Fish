import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { get as getHttp } from 'node:http';
import { get as getHttps } from 'node:https';
import { integer, prefs } from './workspace.ts';
import { settings, type Fields } from '../storage.ts';

function allowed() {
  if (!prefs().web_enabled) throw Error('构建助手联网功能已关闭');
}
function isPublic(ip: string) {
  if (isIP(ip) === 6) return /^[23][0-9a-f]{3}:/i.test(ip) && !/^2001:(?:db8|0):/i.test(ip);
  const [a, b] = ip.split('.').map(Number);
  return (
    a > 0 &&
    a < 224 &&
    a !== 10 &&
    a !== 127 &&
    !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) &&
    !(a === 192 && b === 168) &&
    !(a === 100 && b >= 64 && b <= 127) &&
    !(a === 198 && [18, 19].includes(b))
  );
}
export async function download(input: string, hops = 0): Promise<Buffer> {
  allowed();
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || hops > 5)
    throw Error('不支持的网页地址或重定向次数过多');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const records = await lookup(host, { all: true });
  if (!records.length || records.some((r) => !isPublic(r.address))) throw Error('联网工具仅支持公网地址');
  const chosen = records[0];
  const get = url.protocol === 'https:' ? getHttps : getHttp;
  const res = await new Promise<import('node:http').IncomingMessage>((ok, fail) => {
    const req = get(
      url,
      {
        signal: AbortSignal.timeout(30000),
        agent: false,
        family: chosen.family,
        headers: { 'user-agent': 'Fat-Fish Builder' },
        lookup: (_host, _opts, cb) => cb(null, chosen.address, chosen.family),
      },
      ok,
    );
    req.on('error', fail);
  });
  if ([301, 302, 303, 307, 308].includes(res.statusCode || 0) && res.headers.location) {
    res.destroy();
    return download(new URL(res.headers.location, url).href, hops + 1);
  }
  if (!res.statusCode || res.statusCode >= 400) {
    res.destroy();
    throw Error('HTTP ' + res.statusCode);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const bytes of res) {
    const chunk = Buffer.from(bytes);
    size += chunk.length;
    if (size > 12 * 1024 * 1024) {
      res.destroy();
      throw Error('下载限制为 12 MB');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function webpage(url: string, cap: number) {
  const src = (await download(url)).toString('utf8');
  const text = src
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { ok: true, url, text: text.slice(0, cap), truncated: text.length > cap };
}
async function search(query: string, limit: number, cap: number) {
  if (!query.trim()) throw Error('搜索词为空');
  const s = settings(),
    providers = Object.values(s.AI_PROVIDERS || {}) as Fields[];
  const errors: string[] = [];
  for (const service of ['deepseek', 'glm']) {
    const prefix = service.toUpperCase();
    const provider = providers.find((p) =>
      String(p.base_url).includes(service === 'glm' ? 'bigmodel' : service),
    );
    const key = s[prefix + '_API_KEY'] || provider?.api_key || process.env[prefix + '_API_KEY'];
    if (!key) continue;
    const direct = service === 'deepseek';
    const base = String(
      s[prefix + '_BASE_URL'] ||
        provider?.base_url ||
        (direct ? 'https://api.deepseek.com' : 'https://open.bigmodel.cn/api/paas/v4'),
    ).replace(/\/+$/, '');
    try {
      const url = base + (direct ? '/responses' : '/chat/completions');
      const payload = direct
        ? { model: 'deepseek-v4-flash', input: query, tools: [{ type: 'web_search' }], tool_choice: 'auto' }
        : {
            model: 'glm-4-flash',
            messages: [{ role: 'user', content: query }],
            tools: [{ type: 'web_search', web_search: { enable: true, search_result: true } }],
          };
      const response = await fetch(url, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        signal: AbortSignal.timeout(90000),
        body: JSON.stringify(payload),
        redirect: 'error',
      });
      if (!response.ok) throw Error('HTTP ' + response.status);
      const json = (await response.json()) as Fields;
      const parts = (json.output || []).flatMap((o: Fields) => o.content || []);
      const answer =
        json.output_text ||
        parts
          .map((p: Fields) => p.text)
          .filter(Boolean)
          .join('\n') ||
        json.choices?.[0]?.message?.content;
      if (!answer) throw Error('搜索后端未返回正文');
      const sources = [
        ...new Set<string>(
          [
            ...parts.flatMap((p: Fields) => (p.annotations || []).map((a: Fields) => a.url)),
            ...(json.web_search || []).map((r: Fields) => r.link),
            ...(String(answer).match(/https?:\/\/[^\s<>"）)\]]+/g) || []),
          ].filter((s): s is string => typeof s === 'string'),
        ),
      ].slice(0, limit);
      return { ok: true, query, answer: String(answer).slice(0, cap), sources, backend: service };
    } catch (err) {
      errors.push(service + ' ' + String(err));
    }
  }
  throw Error(errors.join(' / ') || '请配置 DeepSeek 或 GLM 联网搜索供应商');
}
export function web(name: 'fetch_url', a: Fields): ReturnType<typeof webpage>;
export function web(name: 'web_search', a: Fields): ReturnType<typeof search>;
export function web(name: string, a: Fields): Promise<Fields>;
export async function web(name: string, a: Fields) {
  allowed();
  const s = prefs(),
    cap = integer(a.max_chars || s.web_max_chars, 1000, s.web_max_chars);
  if (name === 'fetch_url') return webpage(a.url, cap);
  const multi = async (urls: string[]) =>
    Promise.all(
      urls.slice(0, s.web_max_pages).map(async (url) => {
        try {
          return await webpage(url, cap);
        } catch (error) {
          return { ok: false, url, error: String(error) };
        }
      }),
    );
  if (name === 'fetch_urls') return { ok: true, items: await multi(a.urls || []) };
  const result = await search(String(a.query || ''), integer(a.max_results || 6, 1, 20), cap);
  if (name === 'web_research')
    return {
      ...result,
      pages: await multi(result.sources.slice(0, integer(a.pages || 3, 1, s.web_max_pages))),
    };
  return result;
}
