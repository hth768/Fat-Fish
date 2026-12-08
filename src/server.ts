import { createServer, type ServerResponse, type IncomingMessage } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Runtime } from './runtime.ts';
import { appearanceRoute, iconFile } from './appearance.ts';
import { providerRoute } from './providers.ts';
import { memoryRoute } from './memory.ts';
import { mediaRoute } from './media.ts';
import { configRoute } from './config.ts';
import { settings, root, safeId, type Fields, type ApiRequest } from './storage.ts';

async function bodyOf(req: IncomingMessage): Promise<Fields> {
  if (
    !String(req.headers['content-type'] || '')
      .toLowerCase()
      .startsWith('application/json')
  )
    throw new Error('需要 JSON 请求');
  let count = 0;
  const parts: Buffer[] = [];
  for await (const part of req) {
    count += part.length;
    if (count > 64 * 1024 * 1024) throw new Error('请求超过 64 MB');
    parts.push(part);
  }
  const input = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}', (key, v) => {
    if (['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error('不支持该字段');
    return v;
  });
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('需要 JSON 对象');
  return input;
}
export function makeServer() {
  const recent: Fields[] = [],
    debug: Fields[] = [],
    clients = new Map<ServerResponse, string>();
  const scope = new WeakMap<Fields, string>();
  let seq = 0;
  const publish = (ev: Fields, session?: string) => {
    const event = { ...ev, ...(session ? { session } : {}), ts: Date.now() / 1000, id: ++seq };
    if (session) scope.set(event, session);
    if (ev.type === 'debug') {
      if (!settings().app?.debug) return;
      debug.push(event);
      if (debug.length > 600) debug.shift();
    } else if (ev.type !== 'voice_room') {
      recent.push(event);
      if (recent.length > 200) recent.shift();
    }
    for (const [res, sub] of clients)
      if (!session || sub === session) {
        if (res.writableLength > 1024 * 1024) {
          res.destroy();
          continue;
        }
        res.write('data: ' + JSON.stringify(event) + '\n\n');
      }
  };
  const runtime = new Runtime(publish);
  const server = createServer(async (req, res) => {
    const json = (value: unknown, status = 200) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify(value));
    };
    try {
      if (!['GET', 'POST', 'HEAD'].includes(req.method || ''))
        return json({ error: 'method not allowed' }, 405);
      const origin = 'http://127.0.0.1:' + req.socket.localPort,
        local = 'http://localhost:' + req.socket.localPort;
      if (
        ![origin, local].includes('http://' + req.headers.host) ||
        (req.headers.origin && ![origin, local].includes(req.headers.origin))
      )
        return json({ error: '仅允许本机控制台请求' }, 403);
      const url = new URL(req.url || '/', origin),
        path = url.pathname;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!path.startsWith('/api/')) {
        const files: Record<string, [string, string]> = {
          '/': [join(root, 'webui/index.html'), 'text/html'],
          '/index.html': [join(root, 'webui/index.html'), 'text/html'],
          '/static/voice-capture.js': [join(root, '_build/webui/voice-capture.js'), 'text/javascript'],
          '/static/app.js': [join(root, '_build/webui/app.js'), 'text/javascript'],
          '/static/styles.css': [join(root, 'webui/styles.css'), 'text/css'],
          '/static/icon.png': [iconFile('icon.png'), 'image/png'],
          '/static/favicon.ico': [iconFile('favicon.ico'), 'image/x-icon'],
          '/favicon.ico': [iconFile('favicon.ico'), 'image/x-icon'],
          '/qq': [join(root, 'webui/qq.html'), 'text/html'],
          '/static/qq.js': [join(root, '_build/webui/qq.js'), 'text/javascript'],
        };
        const asset = files[path];
        if (!asset || !existsSync(asset[0]))
          return json({ error: '资源不存在，请先运行 npm run build' }, 404);
        res.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : readFileSync(asset[0]));
        return;
      }
      const method = req.method!,
        body = method === 'POST' ? await bodyOf(req) : {},
        bot = safeId(String(body.bot_id || url.searchParams.get('bot_id') || 'feiyu'));
      const input: ApiRequest = { method, path, query: url.searchParams, body, bot };
      if (!runtime.list().some((s) => s.id === bot)) return json({ error: 'Bot 不存在' }, 404);
      const stream = () => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(': open\n\n');
      };
      const heartbeat = () => {
        const id = setInterval(() => res.write(': ping\n\n'), 15000);
        res.once('close', () => clearInterval(id));
      };
      if (method === 'GET' && path === '/api/events') {
        stream();
        heartbeat();
        clients.set(res, url.searchParams.get('session') || 'web');
        res.once('close', () => clients.delete(res));
        for (const ev of recent.filter((e) => !scope.has(e) || scope.get(e) === clients.get(res)).slice(-40))
          res.write('data: ' + JSON.stringify(ev) + '\n\n');
        return;
      }
      if (method === 'GET' && path === '/api/recent') return json({ events: recent.slice(-60) });
      if (method === 'GET' && path === '/api/debug/log')
        return json({ enabled: !!settings().app?.debug, log: debug });
      if (method === 'GET' && path === '/api/boot/status')
        return json({ ready: true, core: runtime.running() });
      if (method === 'GET' && path === '/api/status') {
        const view = (await runtime.plugins(bot).route({ ...input, path: '/api/plugins' })) as Fields;
        const all: Fields[] = view?.items || [],
          brains = all.filter((p) => p.kind === 'brain');
        return json({
          core: runtime.running(),
          starting: runtime.starting,
          time: new Date().toISOString(),
          port: req.socket.localPort,
          plugins: all,
          registry: all,
          brains,
          counts: { plugins_total: all.length, plugins_running: all.filter((p) => p.running).length },
        });
      }
      if (path.startsWith('/api/qq/')) {
        const action = path.slice(8);
        if (method === 'GET' && action === 'events') {
          const callbacks: (() => void)[] = [];
          stream();
          heartbeat();
          res.once('close', () => callbacks.forEach((f) => f()));
          await runtime.plugins(bot).call('qq_platform', 'stream', {
            panel: 'events',
            socket: {
              send: (s: string) => res.write('data: ' + s + '\n\n'),
              close: () => res.end(),
              onClose: (f: () => void) => callbacks.push(f),
            },
          });
          return;
        }
        if (
          (method === 'GET' && action === 'panels') ||
          (method === 'POST' && ['panel', 'settings'].includes(action))
        )
          return json(await runtime.plugins(bot).call('qq_platform', action, body));
        return json({ error: 'not found' }, 404);
      }
      if (method === 'POST' && path === '/api/builder/chat/stream') {
        stream();
        await runtime.builder.route(input, (frame) => {
          if (!res.destroyed) res.write('data: ' + JSON.stringify(frame) + '\n\n');
        });
        res.end();
        return;
      }
      for (const route of [
        () => runtime.route(input),
        () => appearanceRoute(input),
        () => configRoute(input),
        () => providerRoute(input),
        () => memoryRoute(input),
        () => mediaRoute(input, req.headers.range),
        () => runtime.plugins(bot).route(input),
        () => runtime.builder.route(input),
      ]) {
        const result = await route();
        if (result === undefined) continue;
        if (result instanceof Response) {
          res.writeHead(result.status, Object.fromEntries(result.headers));
          if (result.body)
            await pipeline(
              Readable.fromWeb(result.body as import('node:stream/web').ReadableStream<Uint8Array>),
              res,
            );
          else res.end();
          return;
        }
        return json(result);
      }
      json({ error: 'not found' }, 404);
    } catch (e) {
      if (res.destroyed) return;
      const message = e instanceof Error ? e.message : String(e);
      if (res.headersSent) {
        res.end('data: ' + JSON.stringify({ type: 'error', error: message }) + '\n\n');
        return;
      }
      json({ ok: false, error: message }, 400);
    }
  });
  return {
    server,
    runtime,
    async close() {
      for (const res of clients.keys()) res.end();
      const closed = new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
      server.closeAllConnections();
      await Promise.all([closed, runtime.core('stop')]);
    },
  };
}
