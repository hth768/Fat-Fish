import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import colors from './themes.json' with { type: 'json' };
import { dataDir, root, readJson, writeJson, writeAtomic, type ApiRequest } from './storage.ts';

const path = join(dataDir, 'appearance.json'),
  background = join(dataDir, 'appearance_bg');
export function iconFile(name: string) {
  const custom = join(dataDir, name);
  return existsSync(custom) ? custom : join(root, 'webui', name);
}
function bytes(uri: string) {
  const match = /^data:image\/(?:png|jpeg|webp|gif|bmp|x-icon);base64,([\s\w+/=]+)$/i.exec(uri);
  if (!match) throw new Error('请选择图片');
  const buffer = Buffer.from(match[1], 'base64');
  if (buffer.length > 8 * 1024 * 1024) throw new Error('图片上限 8 MB');
  return buffer;
}
export async function appearanceRoute({ method, path: url, query, body }: ApiRequest) {
  if (!url.startsWith('/api/appearance')) return;
  const cur = readJson(path, { theme: 'midnight', title: '肥鱼娘 · App 控制台', bg: '' });
  if (method === 'GET' && url === '/api/appearance/bg') {
    if (!existsSync(background)) return new Response(null, { status: 404 });
    const data = readFileSync(background),
      info = await sharp(data).metadata();
    return new Response(data, { headers: { 'content-type': 'image/' + info.format } });
  }
  if (method === 'POST' && url === '/api/appearance/icon/reset') {
    for (const name of ['icon.png', 'favicon.ico']) rmSync(join(dataDir, name), { force: true });
    return { ok: true, ts: Date.now() };
  }
  if (method === 'POST' && url === '/api/appearance/icon') {
    const png = await sharp(bytes(body.icon_data))
      .resize(256, 256, { fit: 'contain', background: '#00000000' })
      .png()
      .toBuffer();
    const header = Buffer.alloc(22);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(1, 4);
    header.writeUInt16LE(1, 10);
    header.writeUInt16LE(32, 12);
    header.writeUInt32LE(png.length, 14);
    header.writeUInt32LE(22, 18);
    writeAtomic(join(dataDir, 'icon.png'), png);
    writeAtomic(join(dataDir, 'favicon.ico'), Buffer.concat([header, png]));
    return { ok: true, ts: Date.now() };
  }
  if (url !== '/api/appearance') return;
  if (method === 'POST') {
    if (Object.hasOwn(colors.THEMES, body.theme)) cur.theme = body.theme;
    if (typeof body.title === 'string') cur.title = body.title.trim().slice(0, 40) || '肥鱼娘 · App 控制台';
    if (body.clear_bg) {
      cur.bg = '';
      rmSync(background, { force: true });
    } else if (body.bg_data) {
      const data = bytes(body.bg_data);
      await sharp(data).metadata();
      writeAtomic(background, data);
      cur.bg = 'local';
    } else if (typeof body.bg === 'string') {
      if (body.bg && !/^https?:\/\//i.test(body.bg) && body.bg !== 'local') throw new Error('背景地址无效');
      cur.bg = body.bg;
    }
    writeJson(path, cur);
  }
  const theme = query.get('theme') || cur.theme;
  const base =
    theme === 'light'
      ? colors._LIGHT
      : { ...colors._DARK, ...colors._DARK_VARIANTS[theme as keyof typeof colors._DARK_VARIANTS] };
  const [accent, accent2] =
    colors._ACCENTS[theme as keyof typeof colors._ACCENTS] || colors._ACCENTS.midnight;
  return {
    ...cur,
    themes: colors.THEMES,
    vars: { ...base, '--accent': accent, '--accent2': accent2, '--radius': '12px' },
    bg_url:
      cur.bg === 'local'
        ? existsSync(background)
          ? '/api/appearance/bg?v=' + statSync(background).mtimeMs
          : ''
        : cur.bg,
  };
}
