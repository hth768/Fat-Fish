import { service } from '../../src/plugins/sidecar.ts';
import type { Factory } from '../../src/plugins/contract.ts';
import { registerMemoryServer } from '../../src/vector-client.ts';
import {
  addVector,
  clearVectors,
  embeddings,
  hybridSearch,
  indexHistory,
  searchSimilar,
  semanticSearch,
  vectorStats,
} from '../../src/vector-memory.ts';

const createServer = service(import.meta.url, 'memory_server', 8766, () => async ({ path, method, body }) => {
  if (path === '/health' && method === 'GET') return { ok: true, ready: true, modules: ['vector_memory'] };
  if (path !== '/call' || method !== 'POST') return;
  if (body.module !== 'vector_memory') throw Error('不支持该模块');
  const args = body.args || [],
    opts = body.kwargs || {};
  const arg = (name: string, i: number) => opts[name] ?? args[i];
  const bot = (i: number) => String(arg('agent_id', i) || 'feiyu');
  const uid = String(arg('user_id', 0) ?? ''),
    count = Number(arg('top_k', 2) ?? 5),
    query = String(arg('query', 1) || '');
  let result: unknown = null;
  switch (body.func) {
    case 'generate_embedding':
      [result] = await embeddings([String(arg('text', 0) || '')]);
      break;
    case 'generate_embeddings_batch':
      result = await embeddings(arg('texts', 0));
      break;
    case 'get_vector_stats':
      result = vectorStats(bot(0));
      break;
    case 'clear_vectors':
      clearVectors(bot(1), uid);
      break;
    case 'add_vector':
      addVector(bot(3), uid, String(arg('text', 1)), arg('vector', 2));
      break;
    case 'index_history':
      await indexHistory(bot(2), uid, arg('texts', 1));
      break;
    case 'search_similar':
      result = searchSimilar(bot(3), uid, arg('query_vector', 1), count);
      break;
    case 'hybrid_search':
      result = await hybridSearch(bot(3), uid, query, count);
      break;
    case 'semantic_search':
      result = await semanticSearch(bot(3), uid, query, count);
      break;
    default:
      throw Error('未知记忆操作 ' + body.func);
  }
  return { ok: true, result };
});

export const createPlugin: Factory = (ctx) => {
  const server = createServer(ctx);
  let unregister: (() => void) | undefined;
  return {
    ...server,
    async start() {
      await server.start();
      unregister = registerMemoryServer(() => {
        const status = server.status?.();
        return status?.ready ? Number(status.port) : undefined;
      });
    },
    async stop() {
      unregister?.();
      await server.stop();
    },
  };
};
