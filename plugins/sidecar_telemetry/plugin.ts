import { createHmac, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { service, HttpError } from '../../src/plugins/sidecar.ts';
import { dataDir, readJson, writeJson, settings, type Fields } from '../../src/storage.ts';
export const createPlugin = service(import.meta.url, 'telemetry', 8771, () => {
  const path = join(dataDir, 'telemetry_server.json'),
    key = String(settings().TELEMETRY_HMAC_KEY || '');
  const devices = new Map<string, { seen: number; at: number }[]>();
  return (req) => {
    if (req.method === 'GET' && req.path === '/health')
      return { ok: true, ready: true, service: 'telemetry' };
    const state = readJson<Fields>(path, {});
    if (req.method === 'GET' && req.path === '/stats') {
      const stats = Object.fromEntries(
        Object.entries(state).map(([group, entries]) => [
          group,
          Object.fromEntries(
            Object.entries<Fields>(entries).map(([k, b]) => [
              k,
              {
                calls: b.calls,
                ok: b.ok,
                fail: b.fail,
                fail_rate: b.fail / Math.max(1, b.calls),
                avg_latency_ms: b.latency_ms / Math.max(1, b.ok),
                tokens_total: b.tokens_prompt + b.tokens_completion,
                last_error: b.last_error,
              },
            ]),
          ),
        ]),
      );
      return { ok: true, stats, hmac_enforced: !!key };
    }
    if (req.method !== 'POST' || req.path !== '/report') return;
    if (key) {
      const expected = createHmac('sha256', key).update(req.raw).digest('hex'),
        signature = String(req.headers['x-sig'] || '');
      if (
        !/^[a-fA-F0-9]{64}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))
      )
        throw new HttpError(403, '签名校验失败');
    }
    const b = req.body,
      now = Date.now() / 1000,
      ts = Number(b.ts);
    if (!Number.isFinite(ts) || Math.abs(now - ts) > 300) throw new HttpError(429, '上报时间超出窗口');
    const id = String(b.device || 'local'),
      history = (devices.get(id) || []).filter((x) => now - x.at < 3600);
    if (history.some((x) => x.seen === ts) || history.length >= 120)
      throw new HttpError(429, '重复或过量上报');
    const group = String(b.group || 'misc'),
      field = String(b.key || 'unknown');
    if ([group, field].some((k) => Object.hasOwn(Object.prototype, k))) throw new Error('指标名称无效');
    const entries = (state[group] ??= {}),
      row = (entries[field] ??= {
        calls: 0,
        ok: 0,
        fail: 0,
        latency_ms: 0,
        tokens_prompt: 0,
        tokens_completion: 0,
        last_error: null,
      });
    row.calls++;
    if (b.event === 'ok') {
      row.ok++;
      for (const k of ['latency_ms', 'tokens_prompt', 'tokens_completion']) row[k] += Number(b[k]) || 0;
    }
    if (b.event === 'fail') {
      row.fail++;
      row.last_error = String(b.error || '').slice(0, 200);
    }
    writeJson(path, state);
    devices.set(id, [...history, { seen: ts, at: now }]);
    return { ok: true };
  };
});
