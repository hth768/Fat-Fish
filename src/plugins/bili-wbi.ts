import { createHash } from 'node:crypto';
const order = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39,
  12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63,
  57, 62, 11, 36, 20, 34, 44, 52,
];
export function sign(params: Record<string, unknown>, image: string, sub: string, ts: number) {
  const keys = [image, sub].map((s) => s.split('/').at(-1)?.split('.')[0] || '').join('');
  if (keys.length < 64) throw Error('B站 WBI 密钥不完整');
  const salt = order
    .slice(0, 32)
    .map((i) => keys[i])
    .join('');
  const clean = Object.fromEntries(
    Object.entries({ ...params, wts: ts })
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, String(v).replace(/[!'()*]/g, '')]),
  );
  const query = new URLSearchParams(clean);
  // urlencode follows percent encoding for RFC3986-unreserved characters including '~'.
  const canonical = query.toString().replace(/%7E/gi, '~');
  return {
    ...clean,
    w_rid: createHash('md5')
      .update(canonical + salt)
      .digest('hex'),
  };
}
