import { settings, type Fields } from '../storage.ts';
const reads = new Set([
  'state',
  'health',
  'location',
  'world',
  'players',
  'entities',
  'blocks',
  'look',
  'terrain',
  'mods',
  'nav',
  'inventory',
  'recipes',
  'trades',
  'path',
]);
export async function feiyuApi(action: string, params: Fields = {}, signal?: AbortSignal): Promise<Fields> {
  if (action !== 'control' && !reads.has(action)) throw Error('未知 FeiyuAPI 接口');
  const base = 'http://127.0.0.1:' + Number(settings().MINECRAFT_HTTP_PORT || 8765) + '/api/';
  const post = action === 'control';
  const response = await fetch(base + action + (post ? '' : '?' + new URLSearchParams(params)), {
    method: post ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: post ? JSON.stringify(params) : undefined,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
  });
  if (!response.ok) throw Error('FeiyuAPI HTTP ' + response.status);
  return (await response.json()) as Fields;
}
