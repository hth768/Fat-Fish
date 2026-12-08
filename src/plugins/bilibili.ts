import { sign } from './bili-wbi.ts';
import { randomUUID } from 'node:crypto';
import { settings, type Fields } from '../storage.ts';
const web = 'https://api.bilibili.com',
  live = 'https://api.live.bilibili.com',
  dm = 'https://api.vc.bilibili.com';
export const hosts = { web, live, dm };
export async function bili(
  base: string,
  path: string,
  params: Fields = {},
  signal?: AbortSignal,
  post = false,
): Promise<Fields> {
  const s = settings();
  const headers = {
    'User-Agent': 'Mozilla/5.0',
    Referer: 'https://www.bilibili.com/',
    Cookie: [
      ['SESSDATA', s.BILIBILI_SESSDATA],
      ['bili_jct', s.BILIBILI_CSRF],
      ['DedeUserID', s.BILIBILI_UID],
      ['buvid3', s.BILIBILI_BUVID3],
    ]
      .filter((k) => k[1])
      .map(([k, v]) => k + '=' + v)
      .join('; '),
  };
  const query = new URLSearchParams(params);
  const response = await fetch(base + path + (post ? '' : '?' + query), {
    method: post ? 'POST' : 'GET',
    body: post ? query : undefined,
    headers,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error('B站 HTTP ' + response.status);
  const body = (await response.json()) as Fields;
  if (body.code !== 0) throw new Error('B站 ' + body.code + ': ' + body.message);
  return body.data || {};
}
let wbiCache: { img: string; sub: string; at: number } | undefined;
export async function signed(base: string, path: string, params: Fields, signal?: AbortSignal) {
  if (!wbiCache || Date.now() - wbiCache.at > 3600000) {
    const res = await fetch(web + '/x/web-interface/nav', {
      headers: { Referer: 'https://www.bilibili.com' },
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10000)]),
    });
    const pair = ((await res.json()) as Fields).data?.wbi_img;
    if (!pair?.img_url || !pair?.sub_url) throw Error('无法获取 B站 WBI 密钥');
    wbiCache = { img: pair.img_url, sub: pair.sub_url, at: Date.now() };
  }
  return bili(base, path, sign(params, wbiCache.img, wbiCache.sub, Math.floor(Date.now() / 1000)), signal);
}
export async function sendDM(uid: string, text: string, signal?: AbortSignal) {
  const s = settings(),
    own = String(s.BILIBILI_UID || (await bili(web, '/x/web-interface/nav', {}, signal)).mid || '');
  if (!own || !s.BILIBILI_CSRF) throw new Error('发送 B站私信需要登录');
  const chars = [...text],
    size = Math.max(20, Number(s.BILIBILI_DM_MAX_CHARS || 500));
  for (let i = 0; i < chars.length; i += size) {
    await bili(
      dm,
      '/web_im/v1/web_im/send_msg',
      {
        'msg[sender_uid]': own,
        'msg[receiver_id]': uid,
        'msg[receiver_type]': '1',
        'msg[msg_type]': '1',
        'msg[content]': JSON.stringify({ content: chars.slice(i, i + size).join('') }),
        'msg[dev_id]': randomUUID(),
        'msg[timestamp]': String(Date.now()),
        csrf: s.BILIBILI_CSRF,
        csrf_token: s.BILIBILI_CSRF,
      },
      signal,
      true,
    );
  }
}
export async function video(bvid: string, signal?: AbortSignal) {
  const v = await bili(web, '/x/web-interface/view', { bvid }, signal);
  let transcript = '';
  const player = await signed(web, '/x/player/wbi/v2', { aid: v.aid, cid: v.cid }, signal);
  const sub = player.subtitle?.subtitles?.[0]?.subtitle_url;
  if (sub) {
    const u = new URL(sub, 'https://www.bilibili.com');
    if (u.protocol === 'https:' && /\.(hdslb\.com|bilibili\.com|bilivideo\.com)$/.test(u.hostname)) {
      const response = await fetch(u, {
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(12000)]),
        redirect: 'error',
      });
      if (response.ok)
        transcript = (((await response.json()) as Fields).body || [])
          .map((r: Fields) => r.content)
          .join('\n')
          .slice(0, 10000);
    }
  }
  return { title: String(v.title), text: [v.title, v.desc, transcript].filter(Boolean).join('\n') };
}
