import { activeEntitlements, createCloudClient, decodeCredentials, providerId, cloudOrigin } from './cloud-client.mjs';
import { beginBrowserLogin } from './login.mjs';

function observeResponse(response, onDone) {
  const started = performance.now();
  let firstOutput = 0;
  let characters = 0;
  let tokens = null;
  let buffer = '';
  let json = '';
  let oversized = false;
  let ended = false;
  const decoder = new TextDecoder();
  const streaming = response.headers.get('content-type')?.includes('text/event-stream');
  const event = (value) => {
    const usage = value.usage || value.message?.usage;
    const count = usage?.completion_tokens ?? usage?.output_tokens;
    if (Number.isFinite(count) && count >= 0) tokens = count;
    let text = '';
    for (const choice of value.choices || []) {
      const message = choice.delta || choice.message || {};
      text += typeof message.content === 'string' ? message.content : '';
      text += typeof message.reasoning_content === 'string' ? message.reasoning_content : '';
    }
    text += typeof value.delta?.text === 'string' ? value.delta.text : '';
    text += typeof value.delta?.thinking === 'string' ? value.delta.thinking : '';
    if (text) {
      if (!firstOutput) firstOutput = performance.now();
      characters += Array.from(text).length;
    }
  };
  const finish = (cancelled = false) => {
    if (ended) return;
    ended = true;
    if (!streaming && !oversized && json) { try { event(JSON.parse(json)); } catch {} }
    const count = tokens ?? (characters ? Math.ceil(characters / 3) : null);
    const duration = streaming && firstOutput ? performance.now() - firstOutput : performance.now() - started;
    try { onDone({ status: response.status, cancelled, tokens: count, estimated: tokens === null, tokensPerSecond: count !== null ? Math.round(count * 10000 / Math.max(1, duration)) / 10 : null, basis: streaming && firstOutput ? 'generation' : 'request', at: new Date().toISOString() }); } catch {}
  };
  if (!response.body) { finish(); return response; }
  const reader = response.body.getReader();
  const body = new ReadableStream({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) { finish(); controller.close(); return; }
        const text = decoder.decode(result.value, { stream: true });
        if (streaming) {
          buffer += text;
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end).trimEnd();
            buffer = buffer.slice(end + 1);
            if (line.length <= 65536 && line.startsWith('data:') && line.slice(5).trim() !== '[DONE]') {
              try { event(JSON.parse(line.slice(5))); } catch {}
            }
          }
          if (buffer.length > 65536) buffer = '';
        } else if (!oversized) {
          json += text;
          if (json.length > 262144) { json = ''; oversized = true; }
        }
        controller.enqueue(result.value);
      } catch (error) { finish(true); controller.error(error); }
    },
    async cancel(reason) { finish(true); await reader.cancel(reason); },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

// entitlementPlan returns the active paid plan's name (Cherry Plus) from the
// account snapshot, so paid models can be tagged and the usage card named.
function entitlementPlan(account) {
  const active = activeEntitlements(account);
  const primary = active.find((item) => item?.is_free !== true) ?? active[0];
  return primary?.plan?.display_name ?? primary?.plan?.name ?? primary?.plan_name ?? '';
}

function entitlementUntil(account) {
  const active = activeEntitlements(account);
  const primary = active.find((item) => item?.is_free !== true) ?? active[0];
  return primary?.expires_at ?? primary?.period_end ?? undefined;
}

// usageFromAccount turns the account snapshot's quota pools into Magpie usage
// windows. Unknown shapes yield fewer fields rather than invented numbers.
function usageFromAccount(account) {
  const active = activeEntitlements(account);
  const paid = active.filter((item) => item?.is_free !== true);
  const primary = paid[0] ?? active[0];
  const windows = [];
  const pools = [
    ...(Array.isArray(account?.quota_pools) ? account.quota_pools : []),
    ...active.flatMap((entitlement) => (Array.isArray(entitlement.quota_pools) ? entitlement.quota_pools : [])),
  ];
  const seen = new Set();
  for (const pool of pools) {
    if (!pool || !Array.isArray(pool.windows)) continue;
    if (pool.allocation_id && seen.has(pool.allocation_id)) continue;
    if (pool.allocation_id) seen.add(pool.allocation_id);
    const covered = Array.isArray(pool.model_ids) ? pool.model_ids.length : 0;
    pool.windows.forEach((window, index) => {
      const limit = Number(window?.limit_units);
      const usedUnits = Number(window?.used_units);
      if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(usedUnits)) return;
      const used = Math.max(0, (usedUnits / limit) * 100);
      const remaining = Math.max(0, Math.ceil(((limit - usedUnits) / limit) * 100));
      const entry = {
        name: pool.display_name || window.name || window.label || (pool.windows.length > 1 ? `月度额度 ${index + 1}` : '额度'),
        used,
        display: `剩余 ${remaining}%`,
      };
      const span = Number(window?.duration_seconds);
      if (Number.isFinite(span) && span > 0) entry.span = Math.round(span);
      const resetsAt = window.next_recovery_at ?? window.resets_at ?? window.resetsAt ?? window.period_end ?? primary?.expires_at;
      if (resetsAt) entry.resetsAt = resetsAt;
      if (covered > 0) entry.display += ` · 覆盖 ${covered} 个模型`;
      windows.push(entry);
    });
  }
  return { windows };
}

export default {
  id: providerId,
  async server(input) {
    const accounts = new Map();
    const getState = async (getAuth) => {
      const value = decodeCredentials(await getAuth());
      const key = `${value.origin}/${value.sessionId}/${value.deviceId}`;
      let state = accounts.get(key);
      if (!state) {
        state = { getAuth, origin: value.origin, models: [], last: null };
        state.client = createCloudClient({
          getAuth: () => state.getAuth(),
          saveAuth: (auth) => input.client.auth.set({ path: { id: providerId }, body: auth }),
          lock: (fn) => input.client.auth.lock({ path: { id: providerId } }, fn),
        });
        accounts.set(key, state);
      }
      state.getAuth = getAuth;
      return state;
    };
    const mapModels = (state, models) => {
      const planName = entitlementPlan(state.account);
      return Object.fromEntries(models.map((model) => {
        const bare = model.id.startsWith('amd/') ? model.id.slice(4) : model.id;
        const id = bare !== model.id && models.some((candidate) => candidate.id === bare) ? model.id : bare;
        const isFree = model.is_free === true || model.provider === 'amd' || model.standalone === true;
        const anthropic = model.endpoint_type === 'anthropic-messages' || model.endpoint_type === 'anthropic_messages';
        const entry = {
          id,
          name: model.display_name || model.id,
          api: { id: model.id, url: `${state.origin}/v1`, npm: anthropic ? '@ai-sdk/anthropic' : '@ai-sdk/openai-compatible' },
          limit: { context: Number(model.context_window) || 0, output: Number(model.max_output_tokens) || 0 },
          capabilities: { reasoning: !!model.capabilities?.includes('reasoning'), toolcall: !!model.capabilities?.includes('function-call'), attachment: !!model.capabilities?.includes('image-recognition'), input: { text: true, image: !!model.capabilities?.includes('image-recognition') }, output: { text: true } },
        };
        if (isFree) {
          entry.free = true;
          entry.cost = { input: 0, output: 0, cache: { read: 0, write: 0 } };
        }
        const tag = model.provider === 'amd' ? 'AMD · 免费' : isFree ? '免费' : (planName || '付费');
        entry.tag = tag;
        return [id, entry];
      }));
    };
    const modelsFor = async (state) => {
      const models = await state.client.models();
      state.account = await state.client.account().catch(() => state.account);
      state.models = models;
      await input.client.auth.lock({ path: { id: providerId } }, async (stored) => {
        if (stored && JSON.stringify(stored.modelCatalog) !== JSON.stringify(models)) await input.client.auth.set({ path: { id: providerId }, body: { ...stored, modelCatalog: models } });
      });
      return mapModels(state, models);
    };
    return {
      async config(config) {
        config.provider ??= {};
        config.provider[providerId] ??= { name: 'Cherry Cloud', npm: '@ai-sdk/openai-compatible', api: `${cloudOrigin}/v1`, models: {} };
      },
      auth: {
        provider: providerId,
        methods: [{ type: 'oauth', label: '登录 Cherry Cloud', async authorize(values, { signal } = {}) { return beginBrowserLogin({ signal }); } }],
        async loader(getAuth) {
          const state = await getState(getAuth);
          return {
            baseURL: `${state.origin}/v1`,
            apiKey: 'managed-by-cherry-cloud',
            async fetch(url, init) {
              const request = new Request(url, init);
              let model = '';
              try { model = JSON.parse(await request.clone().text()).model || ''; } catch {}
              const response = await state.client.fetch(request);
              return observeResponse(response, (result) => {
                state.last = { ...result, model };
                const id = model.startsWith('amd/') ? model.slice(4) : model;
                const label = result.tokensPerSecond === null ? result.status < 400 ? '最近成功' : `失败 ${result.status}` : `${result.estimated ? '≈' : ''}${result.tokensPerSecond.toFixed(1)} tok/s`;
                input.magpie?.tag?.(providerId, { [id]: label });
              });
            },
          };
        },
        async usage(getAuth) {
          const state = await getState(getAuth);
          const account = await state.client.account().catch(() => state.account);
          if (account) state.account = account;
          if (!state.models.length) await modelsFor(state);
          const last = state.last;
          const speed = last?.tokensPerSecond !== null && last?.tokensPerSecond !== undefined ? `${last.estimated ? '≈' : ''}${last.tokensPerSecond.toFixed(1)} tok/s · ${last.tokens} token` : '等待模型请求';
          const quota = account ? usageFromAccount(account) : { windows: [] };
          const plan = entitlementPlan(account) || `Cherry Cloud · 可用 ${state.models.length}`;
          const until = entitlementUntil(account);
          const user = account?.account?.display_name || undefined;
          return {
            plan,
            ...(until ? { until } : {}),
            ...(user ? { user } : {}),
            windows: [
              ...quota.windows,
              { name: '最近速度', display: speed, aside: true },
              { name: '接入方式', display: '插件维护会话与签名；Magpie 处理路由、接口转换和流式输出', aside: true },
            ],
            actions: input.magpie?.cardActions ? [{ id: 'refresh', label: '刷新模型目录' }, { id: 'details', label: '接入说明' }] : undefined,
          };
        },
        async action(getAuth, provider, { id }) {
          if (id === 'details') return { message: 'Cherry Cloud 云端直连，流量通过 Magpie 网关；没有独立桥进程、托盘或插件页面。' };
          if (id !== 'refresh') throw new Error('Unknown action.');
          const state = await getState(getAuth);
          await modelsFor(state);
          return { message: `已读取 ${state.models.length} 个可用模型。` };
        },
      },
      provider: {
        id: providerId,
        localModels: true,
        async models(provider, { auth, local } = {}) {
          if (!auth) return provider.models;
          const state = await getState(async () => auth);
          if (local) {
            state.models = Array.isArray(auth.modelCatalog) ? auth.modelCatalog : state.models;
            return mapModels(state, state.models);
          }
          return modelsFor(state);
        },
      },
    };
  },
};
