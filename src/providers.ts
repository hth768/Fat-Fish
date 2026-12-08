import { join } from 'node:path';
import presets from './provider-presets.json' with { type: 'json' };
import { engineDir, readJson, saveSettings, settings, type Fields, type ApiRequest } from './storage.ts';

const capabilities = ['chat', 'reasoning', 'vision', 'role'];
const slots: Record<string, string[]> = { main: ['chat', 'reasoning'], vision: ['vision'], role: ['role'] };

function registry() {
  const overlay = settings();
  const disk = readJson<Fields>(overlay.AI_PROVIDERS_JSON_PATH || join(engineDir, 'ai_providers.json'), {});
  const providers: Record<string, Fields> = Object.create(null);
  for (const layer of [disk, overlay]) {
    for (const [name, entry] of Object.entries(layer.AI_PROVIDERS || {})) {
      providers[name] = { ...providers[name], ...(entry as Fields) };
    }
  }
  for (const name of overlay.AI_DELETED_PROVIDERS || []) delete providers[name];
  const routing: Record<string, string[]> = {
    chat: [],
    reasoning: [],
    tools: [],
    vision: [],
    ...disk.AI_CAPABILITY_ROUTING,
    ...overlay.AI_CAPABILITY_ROUTING,
  };
  const roles: Fields = { ...disk.AI_ROLE_ROUTING, ...overlay.AI_ROLE_ROUTING };
  return { providers, routing, roles };
}

function apiKey(provider: Fields) {
  const key = String(provider.api_key || '');
  const env = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(key);
  return env ? process.env[env[1]] || '' : key;
}

function candidatesFor(reg: ReturnType<typeof registry>, capability: string): string[] {
  const { providers, routing } = reg;
  const names = (cap: string) => [
    ...(routing[cap] || []),
    ...Object.keys(providers).filter((n) => providers[n].capabilities?.includes(cap)),
  ];
  const fallback = ['tools', 'role', 'reasoning'].includes(capability) ? names('chat') : [];
  return [...new Set([...names(capability), ...fallback])];
}

function modelFor(provider: Fields, capability: string, role?: string): string {
  return String(
    (role && provider.models?.[role]) ||
      provider.models?.[capability] ||
      provider.models?.chat ||
      provider.default_model ||
      ''
  );
}

export function modelCapabilities(): { chatModel: string; visionModel: string; acceptsImages: boolean } {
  const reg = registry(),
    cfg = settings();
  function active(capability: string) {
    for (const name of candidatesFor(reg, capability)) {
      const p = reg.providers[name];
      if (p && apiKey(p)) {
        const model = modelFor(p, capability);
        if (model) return model;
      }
    }
    return '';
  }
  const visionModel = active('vision');
  return {
    chatModel: active('chat'),
    visionModel,
    acceptsImages: Boolean((cfg.ENABLE_CLOUD_VL !== false && visionModel) || cfg.ENABLE_LOCAL_VL),
  };
}

function promote(names: string[], id: string) {
  return [id, ...names.filter((name) => name !== id)];
}

function saveProvider(body: Fields, slot?: string) {
  const { providers, routing, roles } = registry();
  const name = slot || String(body.name || '').trim();
  if (!name || ['__proto__', 'constructor', 'prototype'].includes(name))
    throw new Error('请填写有效模型名称');
  const provided = Array.isArray(body.capabilities) ? body.capabilities : [body.capabilities];
  const caps = slot ? slots[slot] : capabilities.filter((cap) => provided.includes(cap));
  if (!caps.length) throw new Error('请至少选择一种能力');
  const preset = String(body.preset || '');
  const info = Object.hasOwn(presets, preset) ? presets[preset as keyof typeof presets] : undefined;
  const old = providers[name] || {};
  const rawKey = String(body.api_key || '').trim();
  const key = !rawKey || rawKey.includes('****') ? old.api_key : rawKey;
  const model = String(body.model || body.custom_model || '').trim();
  const url = String(body.base_url || info?.base_url || '').trim();
  const style = body.api_style || info?.api_style || 'openai';
  if (!key || !model || !URL.canParse(url) || !['https:', 'http:'].includes(new URL(url).protocol)) {
    throw new Error('请填写 API Key、有效的 Base URL 和模型名');
  }
  if (!['openai', 'anthropic'].includes(style)) throw new Error('未知 API 格式');
  const provider = {
    ...old,
    api_key: key,
    default_model: model,
    preset,
    base_url: url,
    api_style: style,
    models: Object.fromEntries(caps.map((c) => [c, model])),
    capabilities: caps,
  };
  for (const [cap, names] of Object.entries(routing)) routing[cap] = names.filter((n) => n !== name);
  for (const cap of caps) routing[cap] = promote(routing[cap] || [], name);
  if (caps.includes('role')) roles['*'] = { capability: 'role', model };
  const overlay = settings();
  saveSettings({
    AI_PROVIDERS: { ...overlay.AI_PROVIDERS, [name]: provider },
    AI_CAPABILITY_ROUTING: routing,
    AI_ROLE_ROUTING: roles,
    AI_DELETED_PROVIDERS: (overlay.AI_DELETED_PROVIDERS || []).filter((n: string) => n !== name),
  });
  return {
    ok: true,
    name,
    model,
    provider: name,
    reload: true,
    reload_err: null,
    routing: slot ? routing[caps[0]] : routing,
  };
}

export function providerRoute({ method, path, body }: ApiRequest) {
  if (!/^\/api\/providers(?:\/|$)/.test(path)) return;
  const { providers, routing, roles } = registry();
  const slot = path.split('/')[3] || '';
  if (method === 'GET' && slot === 'presets') return { presets };
  const view = (p: Fields) => ({
    preset: p.preset || '',
    base_url: p.base_url || '',
    api_style: p.api_style || 'openai',
    model: p.default_model || p.models?.chat || '',
    has_key: Boolean(apiKey(p)),
  });
  if (method === 'GET' && !slot)
    return {
      presets,
      routing,
      role_routing: roles,
      models: Object.entries(providers).map(([name, p]) => ({
        ...view(p),
        name,
        capabilities: p.capabilities || [],
        active: Object.fromEntries(capabilities.map((c) => [c, routing[c]?.[0] === name])),
      })),
    };
  if (method === 'GET' && Object.hasOwn(slots, slot)) {
    const p = providers[slot];
    return {
      presets,
      slot,
      available: Object.keys(providers).sort(),
      current: p ? { ...view(p), api_key: apiKey(p) ? '****' : '' } : null,
    };
  }
  if (method !== 'POST') return;
  try {
    if (!slot || Object.hasOwn(slots, slot)) return saveProvider(body, slot || undefined);
    const name = String(body.name || '');
    if (!providers[name]) throw new Error('模型不存在 ' + name);
    if (slot === 'delete') {
      const overlay = settings();
      const next = { ...overlay.AI_PROVIDERS };
      delete next[name];
      for (const [cap, names] of Object.entries(routing)) routing[cap] = names.filter((n) => n !== name);
      if (roles['*']?.capability === 'role') {
        if (routing.role?.[0]) roles['*'].model = providers[routing.role[0]].default_model;
        else delete roles['*'];
      }
      saveSettings({
        AI_PROVIDERS: next,
        AI_CAPABILITY_ROUTING: routing,
        AI_ROLE_ROUTING: roles,
        AI_DELETED_PROVIDERS: [...new Set([...(overlay.AI_DELETED_PROVIDERS || []), name])],
      });
      return { ok: true, name };
    }
    if (slot === 'activate') {
      const cap = String(body.capability);
      if (!capabilities.includes(cap) || !providers[name].capabilities?.includes(cap))
        throw new Error('模型未配置该能力');
      routing[cap] = promote(routing[cap] || [], name);
      if (cap === 'role') roles['*'] = { capability: cap, model: providers[name].default_model };
      saveSettings({ AI_CAPABILITY_ROUTING: routing, AI_ROLE_ROUTING: roles });
      return { ok: true, capability: cap, name };
    }
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

function anthropicBlock(block: Fields): Fields {
  if (block.type !== 'image_url') return block;
  const url = block.image_url?.url;
  const match = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(url);
  return {
    type: 'image',
    source: match ? { type: 'base64', media_type: match[1], data: match[2] } : { type: 'url', url },
  };
}

function anthropicMessages(messages: Fields[]) {
  const conversation: Fields[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    const role = message.role === 'tool' ? 'user' : message.role;
    const blocks: Fields[] = [];
    if (message.role === 'tool') {
      blocks.push({ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content });
    } else {
      if (Array.isArray(message.content)) blocks.push(...message.content.map(anthropicBlock));
      else if (message.content) blocks.push({ type: 'text', text: message.content });
      for (const call of message.tool_calls || [])
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.function.name,
          input: JSON.parse(call.function.arguments || '{}'),
        });
    }
    const previous = conversation.at(-1);
    if (previous?.role === role && previous) previous.content.push(...blocks);
    else conversation.push({ role, content: blocks });
  }
  return conversation;
}

export interface CompletionOptions {
  model?: string;
  provider?: string;
  tools?: Fields[];
  signal?: AbortSignal;
  capability?: string;
  role?: string;
  think?: boolean | string;
  onDelta?: (text: string, reasoning: boolean) => void;
}

async function consumeStream(response: Response, emit: NonNullable<CompletionOptions['onDelta']>) {
  if (!response.body) throw new Error('供应商没有返回流');
  let buffer = '',
    content = '',
    reason = '',
    finished = false;
  const calls: Fields[] = [];
  function consume(line: string) {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      finished = true;
      return;
    }
    const frame = JSON.parse(data);
    if (frame.error) throw new Error('模型输出流中断');
    const choice = frame.choices?.[0];
    if (choice?.finish_reason) finished = true;
    const delta = choice?.delta;
    if (!delta) return;
    if (delta.content) {
      content += delta.content;
      emit(delta.content, false);
    }
    if (delta.reasoning_content) {
      reason += delta.reasoning_content;
      emit(delta.reasoning_content, true);
    }
    for (const part of delta.tool_calls || []) {
      if (!Number.isInteger(part.index) || part.index < 0) throw Error('工具调用索引无效');
      const call = (calls[part.index] ||= {
        id: '',
        type: 'function',
        function: { name: '', arguments: '' },
      });
      if (part.id) call.id = part.id;
      call.function.name += part.function?.name || '';
      call.function.arguments += part.function?.arguments || '';
    }
  }
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf('\n')) >= 0) {
      consume(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
    }
  }
  if (buffer) consume(buffer);
  if (!finished) throw Error('模型输出流提前结束');
  if (!content && !calls.length) throw Error('模型没有返回消息');
  return {
    role: 'assistant',
    content,
    ...(calls.length ? { tool_calls: calls } : {}),
    ...(reason ? { reasoning_content: reason } : {}),
  };
}

export async function complete(messages: Fields[], options: CompletionOptions = {}): Promise<Fields> {
  options.signal?.throwIfAborted();
  const reg = registry();
  const { providers, roles } = reg;
  const role = options.role ? roles[options.role] || roles['*'] || {} : {};
  const capability = options.capability || role.capability || (options.tools?.length ? 'tools' : 'chat');
  const candidates = options.provider ? [options.provider] : candidatesFor(reg, capability);
  const failures: string[] = [];
  for (const name of candidates) {
    options.signal?.throwIfAborted();
    const provider = providers[name];
    if (!provider || !apiKey(provider)) continue;
    const model = options.model || role.model || modelFor(provider, capability, options.role);
    const anthropic = provider.api_style === 'anthropic';
    const base = String(provider.base_url || '').replace(/\/+$/, '');
    const url = anthropic ? base.replace(/(?:\/v1)?$/, '/v1') + '/messages' : base + '/chat/completions';
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    let emitted = false;
    try {
      const payload: Fields = {
        ...provider.extra_body,
        model,
        messages,
        stream: Boolean(options.onDelta && !anthropic),
      };
      if (anthropic) {
        headers['x-api-key'] = apiKey(provider);
        headers['anthropic-version'] = '2023-06-01';
        payload.max_tokens = provider.max_tokens || 4096;
        payload.system = messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('\n\n');
        payload.messages = anthropicMessages(messages);
        if (options.tools?.length)
          payload.tools = options.tools.map((t) => ({
            name: t.function.name,
            description: t.function.description,
            input_schema: t.function.parameters,
          }));
      } else {
        headers.authorization = 'Bearer ' + apiKey(provider);
        if (options.tools?.length) payload.tools = options.tools;
        if (options.think && provider.think_body) Object.assign(payload, provider.think_body);
        else if (provider.think_param) payload.thinking = { type: options.think ? 'enabled' : 'disabled' };
        if (options.think && provider.reasoning_effort_param)
          payload[provider.reasoning_effort_param] = options.think === 'high' ? 'high' : 'medium';
      }
      const timeout = AbortSignal.timeout(120_000);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('HTTP ' + response.status);
      }
      if (
        payload.stream &&
        options.onDelta &&
        response.headers.get('content-type')?.includes('text/event-stream')
      ) {
        return await consumeStream(response, (s, r) => {
          emitted = true;
          options.onDelta!(s, r);
        });
      }
      const data = (await response.json()) as Fields;
      let message: Fields | undefined = data.choices?.[0]?.message;
      if (anthropic && Array.isArray(data.content)) {
        const toolCalls = data.content
          .filter((b: Fields) => b.type === 'tool_use')
          .map((b: Fields) => ({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input) },
          }));
        message = {
          role: 'assistant',
          content: data.content
            .filter((b: Fields) => b.type === 'text')
            .map((b: Fields) => b.text)
            .join(''),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        };
      }
      if (!message || (!message.content && !message.tool_calls?.length)) throw new Error('模型没有返回消息');
      if (options.onDelta && message.content) options.onDelta(message.content, false);
      return message;
    } catch (error) {
      options.signal?.throwIfAborted();
      if (emitted) throw error;
      failures.push(name + ' (' + (error as Error).message + ')');
    }
  }
  throw new Error(
    failures.length ? '模型请求失败 ' + failures.join('、') : '请先在配置页添加可用的模型供应商'
  );
}
