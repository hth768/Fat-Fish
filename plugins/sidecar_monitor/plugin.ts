import { service } from '../../src/plugins/sidecar.ts';
import { settings, type Fields } from '../../src/storage.ts';
export const createPlugin = service(import.meta.url, 'monitor', 8770, () => {
  const since = Date.now();
  let latest: Fields = {};
  return async ({ path, method, body }) => {
    if (method === 'GET' && path === '/health') return { ok: true };
    if (method === 'POST' && path === '/status') {
      latest = { ...body, ts: body.ts ?? Date.now() / 1000 };
      return { ok: true };
    }
    if (method === 'GET' && path === '/status') {
      const cfg = settings(),
        sidecars: Fields = {};
      await Promise.all(
        Object.entries({ memory: cfg.MEMORY_SERVER_PORT || 8766, telemetry: cfg.TELEMETRY_PORT || 8771 }).map(
          async ([name, port]) => {
            try {
              sidecars[name] = (
                await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(1500) })
              ).ok;
            } catch {
              sidecars[name] = false;
            }
          },
        ),
      );
      return {
        ok: true,
        monitor_uptime_s: (Date.now() - since) / 1000,
        sidecars,
        bot: latest.core,
        bot_pushed_ts: latest.ts,
        memory_sidecar: latest.memory_sidecar,
        providers: latest.providers,
        vision: latest.vision,
      };
    }
    if (method === 'GET' && (path === '/' || path === '/index.html'))
      return '<!doctype html><meta charset="utf-8"><title>肥鱼娘运行监控</title><h1>肥鱼娘运行监控</h1><pre id="out"></pre><script>async function load(){out.textContent=JSON.stringify(await(await fetch("/status")).json(),null,2)}load();setInterval(load,2000)</script>';
  };
});
