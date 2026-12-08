import { fork, type ChildProcess } from 'node:child_process';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { type Factory } from './contract.ts';
import { root, settings, type Fields } from '../storage.ts';

type Request = {
  method: string;
  path: string;
  raw: Buffer;
  body: Fields;
  headers: IncomingMessage['headers'];
};
export class HttpError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}
export function service(
  moduleUrl: string,
  name: string,
  defaultPort: number,
  handler: () => (r: Request) => unknown,
): Factory {
  if (process.argv[1] === fileURLToPath(moduleUrl) && process.argv[2] === '--serve') {
    const route = handler();
    const server = createServer(async (req, res) => {
      try {
        if (req.headers.origin) {
          const origin = new URL(req.headers.origin);
          if (origin.host !== req.headers.host) throw new HttpError(403, '请求来源无效');
        }
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of req) {
          length += chunk.length;
          if (length > 2 * 1024 * 1024) throw new HttpError(413, '请求过大');
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks),
          body = raw.length ? JSON.parse(raw.toString()) : {};
        const path = (req.url || '/').split('?')[0];
        const result = await route({ method: req.method || 'GET', path, raw, body, headers: req.headers });
        if (result === undefined) throw new HttpError(404, 'not found');
        if (typeof result === 'string') {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(result);
        } else {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(result));
        }
      } catch (err) {
        res.writeHead(err instanceof HttpError ? err.code : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      }
    });
    server.on('error', (err) => {
      process.send?.({ error: err.message }, () => process.exit(1));
    });
    server.listen(Number(process.argv[3]), '127.0.0.1', () =>
      process.send?.({ ready: true, port: (server.address() as { port: number }).port }),
    );
    process.on('disconnect', () => {
      server.closeAllConnections();
      server.close(() => process.exit(0));
    });
  }
  return (ctx) => {
    let child: ChildProcess | undefined,
      port = defaultPort,
      ready = false;
    return {
      async start() {
        const cfg = settings();
        port = Number(ctx.config.port ?? cfg[name.toUpperCase() + '_PORT'] ?? defaultPort);
        const p = fork(fileURLToPath(moduleUrl), ['--serve', String(port)], {
          cwd: root,
          execArgv: ['--import', 'tsx'],
          stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
          windowsHide: true,
        });
        child = p;
        p.on('exit', () => {
          ready = false;
        });
        await new Promise<void>((yes, no) => {
          const timer = setTimeout(() => {
            p.kill();
            no(new Error('服务启动超时'));
          }, 15000);
          const fail = (err: Error) => {
            clearTimeout(timer);
            no(err);
          };
          p.once('error', fail);
          p.once('exit', (code) => fail(new Error('服务退出: ' + code)));
          p.once('message', (msg: Fields) => {
            clearTimeout(timer);
            if (msg.ready) {
              port = msg.port;
              ready = true;
              yes();
            } else no(new Error(String(msg.error)));
          });
        });
      },
      async stop() {
        const p = child;
        child = undefined;
        if (!p || p.exitCode !== null || p.signalCode) return;
        const exited = once(p, 'exit');
        const timer = setTimeout(() => p.kill(), 2000);
        try {
          if (p.connected) p.disconnect();
          else p.kill();
          await exited;
        } finally {
          clearTimeout(timer);
        }
      },
      status: () => ({ running: ready, ready, port, pid: child?.pid }),
    };
  };
}
