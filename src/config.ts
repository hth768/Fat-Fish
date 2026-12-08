import schema from './config-schema.json' with { type: 'json' };
import { settings, saveSettings, type Fields, type ApiRequest } from './storage.ts';

const items = new Map(schema.flatMap((section) => section.items.map((item) => [item.key, item] as const)));
export const configDefaults: Fields = Object.fromEntries(
  [...items].map(([key, item]) => [key, item.default])
);

function values(): Fields {
  return { ...configDefaults, ...settings() };
}

export function configRoute({ method, path, body }: ApiRequest) {
  const current = values();
  const app = { port: 8900, auto_open_browser: true, theme: 'dark', ...current.app };
  if (method === 'GET' && path === '/api/config') {
    return {
      app,
      sections: schema.map((section) => ({
        ...section,
        items: section.items.map(({ default: _default, ...item }) => ({
          ...item,
          value: item.type === 'json' ? JSON.stringify(current[item.key], null, 2) : current[item.key],
        })),
      })),
    };
  }
  if (method === 'POST' && path === '/api/app/settings') {
    Object.assign(app, body);
    if (!Number.isInteger(Number(app.port)) || app.port < 1 || app.port > 65535) {
      return { ok: false, error: '端口超出范围' };
    }
    saveSettings({ app });
    return { ok: true, app };
  }
  if (method !== 'POST' || path !== '/api/config/save') return;
  const patch: Fields = {};
  const errors: string[] = [];
  for (const [key, raw] of Object.entries(body.values || {})) {
    const item = items.get(key);
    if (!item) {
      errors.push('未知配置项 ' + key);
      continue;
    }
    let value: unknown = raw;
    switch (item.type) {
      case 'bool':
        value = typeof raw === 'string' ? /^(1|true|on|是|yes)$/i.test(raw.trim()) : Boolean(raw);
        break;
      case 'int':
      case 'float':
        value = Number(raw);
        if (!Number.isFinite(value)) {
          errors.push(key + ' 需要数字');
          continue;
        }
        if (item.type === 'int') value = Math.trunc(value as number);
        break;
      case 'json':
        try {
          value = typeof raw === 'string' ? JSON.parse(raw) : raw;
        } catch {
          errors.push(key + ' 需要有效的 JSON');
          continue;
        }
        if (
          Array.isArray(item.default)
            ? !Array.isArray(value) || !value.every((x) => typeof x === 'string')
            : !value || typeof value !== 'object' || Array.isArray(value)
        ) {
          errors.push(key + ' 格式无效');
          continue;
        }
        break;
      case 'select':
        if (!('options' in item) || !item.options?.includes(String(raw))) {
          errors.push(key + ' 选项无效');
          continue;
        }
        value = String(raw);
        break;
      default:
        value = String(raw ?? '');
    }
    patch[key] = value;
  }
  if (Object.keys(patch).length) saveSettings(patch);
  return { ok: errors.length === 0, applied: Object.keys(patch).sort(), errors };
}
