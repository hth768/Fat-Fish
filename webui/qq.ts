import bundle from '../plugins/qq_platform/src/console/client.ts';
import type { WebUiPanelContext, WebUiStreamHandlers } from 'cortico/web/shared/client-panel.ts';
import { input, select, textarea, checkbox } from 'cortico/web/client/ui/fields.ts';
import { sheet, rowbar, button, msgline } from 'cortico/web/client/ui/sheet.ts';

const panelRoot = document.querySelector<HTMLElement>('#qq-panel')!,
  status = document.querySelector<HTMLElement>('#qq-status')!;
const bot = new URL(location.href).searchParams.get('bot_id') || 'feiyu';
let controller: AbortController | undefined;
async function request(path: string, body?: unknown, signal?: AbortSignal) {
  const response = await fetch('/api/qq/' + path + '?bot_id=' + encodeURIComponent(bot), {
    method: body ? 'POST' : 'GET',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok || result?.error) throw new Error(result.error || response.statusText);
  return result;
}
async function mount(id: string) {
  controller?.abort();
  panelRoot.replaceChildren();
  controller = new AbortController();
  const signal = controller.signal;
  const ui = {
    input: input.bind(null, document, signal),
    checkbox: checkbox.bind(null, document, signal),
    select: select.bind(null, document, signal),
    textarea: textarea.bind(null, document, signal),
    button: button.bind(null, document, signal),
    sheet: sheet.bind(null, document),
    rowbar: rowbar.bind(null, document),
    msgline: msgline.bind(null, document),
    toast: (message: string) => {
      status.textContent = message;
    },
  };
  const ctx = {
    pageId: 'world:qqbot',
    panelId: id,
    language: 'zh',
    root: panelRoot,
    signal,
    ui,
    invoke: (method: string, args: unknown[] = []) => request('panel', { panel: id, method, args }, signal),
    setConfig: (group: string, values: Record<string, unknown>) =>
      request('settings', { group, values }, signal).then(() => '已保存'),
    stream: (handlers: WebUiStreamHandlers) => {
      const source = new EventSource('/api/qq/events?bot_id=' + encodeURIComponent(bot));
      source.onopen = () => handlers.open?.();
      source.onmessage = (e) => handlers.message(e.data);
      source.onerror = () => handlers.close?.(true);
      signal.addEventListener('abort', () => source.close(), { once: true });
      return { dispose: () => source.close() };
    },
  };
  const view = bundle.panels[id];
  if (!view) throw new Error('没有对应面板');
  const disposable = await view.mount(ctx as unknown as WebUiPanelContext);
  if (disposable) {
    if (signal.aborted) disposable.dispose();
    else signal.addEventListener('abort', () => disposable.dispose(), { once: true });
  }
}
async function boot() {
  const { panels, lamps } = await request('panels');
  status.textContent = lamps.map((v: { label: string; hint: string }) => v.label + ' · ' + v.hint).join('　');
  const nav = document.querySelector('nav')!;
  for (const p of panels) {
    const b = document.createElement('button');
    b.className = 'btn';
    b.textContent = p.title;
    b.onclick = () => mount(p.id).catch((e) => (status.textContent = e.message));
    nav.append(b);
  }
  if (panels.length) await mount(panels[0].id);
}
void boot().catch((e) => {
  status.textContent = e.message;
});
