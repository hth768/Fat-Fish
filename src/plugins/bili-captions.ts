import { createServer, type Server } from 'node:http';
import { once } from 'node:events';

const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>直播字幕</title>
<style>body{margin:0;background:transparent;font:600 32px/1.45 "Microsoft YaHei",sans-serif;color:white}main{position:absolute;bottom:4%;left:3%;max-width:92%}p{display:table;background:rgba(0,0,0,.68);border-left:5px solid #73bbff;padding:6px 16px;margin:6px 0;border-radius:6px}p:not(:last-child){opacity:.6;font-size:.75em}</style>
<main aria-live="polite"></main><script>
const panel=document.querySelector('main'); let shown=0;
async function refresh(){try{const {lines}=await (await fetch('/api/lines')).json();
if(lines.length && lines[lines.length-1].id!==shown){shown=lines[lines.length-1].id;panel.replaceChildren(...lines.slice(-3).map(line=>{const p=document.createElement('p');p.textContent=line.text;return p}));}}finally{setTimeout(refresh,1000)}}
refresh();</script></html>`;

export class BiliCaptions {
  private server?: Server;
  private counter = 0;
  private lines: { id: number; text: string; ts: number }[] = [];
  async start(port: number) {
    if (this.server) return;
    const server = createServer((req, res) => {
      const path = req.url?.split('?')[0];
      if (req.method !== 'GET' || !['/', '/api/lines'].includes(path || '')) {
        res.writeHead(404).end();
        return;
      }
      res.setHeader('cache-control', 'no-store');
      res.setHeader(
        'content-type',
        path === '/' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
      );
      res.end(path === '/' ? page : JSON.stringify({ lines: this.lines }));
    });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    this.server = server;
  }
  push(raw: string) {
    const text = [...raw.trim()].slice(0, 120).join('');
    if (!text) return;
    this.lines.push({ id: ++this.counter, text, ts: Date.now() / 1000 });
    if (this.lines.length > 50) this.lines.shift();
  }
  port() {
    const addr = this.server?.address();
    return typeof addr === 'object' ? addr?.port : undefined;
  }
  async stop() {
    const server = this.server;
    this.server = undefined;
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    }
    this.lines = [];
  }
}
