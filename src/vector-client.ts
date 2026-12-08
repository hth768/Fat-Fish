import { settings, type Fields } from './storage.ts';
import { hybridSearch, indexHistory } from './vector-memory.ts';

const ports = new Set<() => number | undefined>();

export function registerMemoryServer(port: () => number | undefined) {
  ports.add(port);
  return () => ports.delete(port);
}

async function rpc<T>(
  method: string,
  args: unknown[],
  bot: string,
  signal?: AbortSignal
): Promise<T | undefined> {
  const config = settings();
  const livePort = [...ports].map((p) => p()).find(Boolean);
  if (!livePort && !config.ENABLE_MEMORY_SERVER) return;
  const host = livePort ? '127.0.0.1' : config.MEMORY_SERVER_HOST || '127.0.0.1';
  const port = livePort || config.plugin_config?.sidecar_memory?.port || config.MEMORY_SERVER_PORT || 8766;
  const deadline = AbortSignal.timeout(120000);
  let response: Response;
  try {
    response = await fetch('http://' + host + ':' + port + '/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ module: 'vector_memory', func: method, args, kwargs: { agent_id: bot } }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
  } catch (err) {
    signal?.throwIfAborted();
    // The request was never delivered. Retrying an ambiguous write could append it twice.
    if (
      ['ECONNREFUSED', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'].includes(
        (err as { cause?: { code: string } }).cause?.code || ''
      )
    )
      return;
    throw err;
  }
  if (!response.ok) throw Error('向量服务 HTTP ' + response.status);
  const payload = (await response.json()) as Fields;
  if (!payload.ok) throw Error(String(payload.error || '向量服务调用失败'));
  return payload.result;
}

export async function recallHistory(
  bot: string,
  uid: string,
  query: string,
  limit: number,
  signal?: AbortSignal
) {
  return (
    (await rpc<string[]>('hybrid_search', [uid, query, limit], bot, signal)) ??
    (await hybridSearch(bot, uid, query, limit, signal))
  );
}

export async function indexTurn(bot: string, uid: string, texts: string[], signal?: AbortSignal) {
  // The legacy index_history RPC returns JSON null after committing.
  if ((await rpc<null>('index_history', [uid, texts], bot, signal)) === undefined)
    await indexHistory(bot, uid, texts, signal);
}
