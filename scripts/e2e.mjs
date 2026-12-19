import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, createHash, verify, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCloudClient, signedHeaders } from '../cloud-client.mjs';
import { beginBrowserLogin } from '../login.mjs';
import plugin from '../index.mjs';

const pair = generateKeyPairSync('ed25519');
const fixtureOrigin = 'https://fixture.cherry.test';
let auth = { type: 'oauth', origin: fixtureOrigin, refresh: randomUUID(), access: '', expires: 0, sessionId: randomUUID(), deviceId: randomUUID(), devicePrivateKey: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'), machineCode: randomUUID() };
let refreshes = 0;
let signatures = 0;
let rejectNext = false;
let notifyCancel;
const cancellationStarted = new Promise((resolve) => { notifyCancel = resolve; });
const chatIds = [];
const stream = 'data: {"choices":[{"delta":{"content":"测试 OK"}}]}\n\ndata: {"usage":{"completion_tokens":4},"choices":[]}\n\ndata: [DONE]\n\n';
const catalog = [
  { id: 'amd/fast-model', display_name: 'AMD free', is_free: true, provider: 'amd', context_window: 100000, max_output_tokens: 2000, capabilities: ['function-call'] },
  { id: 'other-free', display_name: 'Other free', is_free: true, standalone: true, context_window: 200000, max_output_tokens: 4000, capabilities: ['reasoning'] },
  { id: 'paid-model', display_name: 'Paid model', is_free: false, endpoint_type: 'openai-chat-completions', context_window: 1000000, max_output_tokens: 393216, capabilities: ['function-call', 'reasoning', 'image-recognition'] },
  { id: 'amd/locked', is_free: true, activation_required: true },
];
const account = {
  account: { display_name: 'Tester' },
  entitlements: [{ plan_name: 'Cherry Plus', is_free: false, status: 'active', model_ids: ['paid-model'], expires_at: '2027-01-19T15:59:59Z' }],
  quota_pools: [{ allocation_id: 'pool-1', display_name: '月度共享额度', model_ids: ['paid-model'], windows: [{ duration_seconds: 2678400, limit_units: 160000000, used_units: 13156, next_recovery_at: '2027-01-19T15:59:59Z' }] }],
};
const server = createServer(async (request, response) => {
  let body = '';
  for await (const bytes of request) body += bytes;
  const idempotency = request.headers['idempotency-key'] || '';
  const digest = createHash('sha256').update(body).digest('hex');
  const canonical = ['cherry-device-signature-v2', request.method, request.url, request.headers['cherry-timestamp'], request.headers['cherry-request-id'], digest, idempotency, auth.machineCode].join('\n');
  const valid = request.headers['cherry-device-id'] === auth.deviceId && request.headers['cherry-body-sha256'] === digest && verify(null, Buffer.from(canonical), pair.publicKey, Buffer.from(request.headers['cherry-signature'] || '', 'base64url'));
  if (!valid) { response.writeHead(401).end(); return; }
  signatures += 1;
  response.setHeader('content-type', 'application/json');
  if (request.url === '/api/v1/product-sessions/refresh') {
    assert.equal(idempotency, '');
    const data = JSON.parse(body);
    if (data.refresh_token !== auth.refresh) { response.writeHead(401).end(); return; }
    refreshes += 1;
    response.end(JSON.stringify({ token_set: { access_token: `access-${randomUUID()}`, refresh_token: `refresh-${randomUUID()}`, expires_in: 3600 } }));
    return;
  }
  if (request.headers.authorization !== `Bearer ${auth.access}`) { response.writeHead(401).end(); return; }
  if (request.url.startsWith('/v1/models')) { assert.equal(idempotency, ''); response.end(JSON.stringify({ data: catalog })); return; }
  if (request.url.startsWith('/api/v1/account')) { assert.equal(idempotency, ''); response.end(JSON.stringify(account)); return; }
  assert.match(idempotency, /^[A-Za-z0-9_-]{43}$/);
  chatIds.push(idempotency);
  if (rejectNext) { rejectNext = false; response.writeHead(401).end(); return; }
  const data = JSON.parse(body);
  if (data.model === 'cancel') { notifyCancel(); return; }
  if (data.model === 'redirect') { response.writeHead(307, { location: 'https://unconfigured.invalid/' }).end(); return; }
  if (data.stream) {
    response.setHeader('content-type', 'text/event-stream');
    for (const byte of Buffer.from(stream)) response.write(Buffer.from([byte]));
    response.end();
  } else response.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }], usage: { completion_tokens: 1 } }));
});
server.listen(0, 'localhost');
await once(server, 'listening');
const transportOrigin = `http://localhost:${server.address().port}`;
const nativeFetch = globalThis.fetch;
const fetcher = (url, init) => {
  const source = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
  if (source.origin !== fixtureOrigin) throw new Error('The E2E fixture blocked an unexpected outbound origin.');
  return nativeFetch(new URL(`${source.pathname}${source.search}`, transportOrigin), init);
};
let gate = Promise.resolve();
const lock = async (run) => {
  const previous = gate;
  let release;
  gate = new Promise((resolve) => { release = resolve; });
  await previous;
  try { return await run(auth); } finally { release(); }
};
const saveAuth = async (value) => { auth = value; };
const client = () => createCloudClient({ getAuth: async () => auth, saveAuth, lock, fetcher });
const request = (model, streaming = false, signal) => new Request(`${fixtureOrigin}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer should-not-reach-cloud' }, body: JSON.stringify({ model, stream: streaming, messages: [{ role: 'user', content: 'ping' }] }), signal });
const checks = [];
try {
  const first = client(), second = client();
  const lists = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? first : second).models()));
  assert.equal(refreshes, 1);
  assert.equal(lists[0].length, 3);
  assert.ok(lists[0].some((model) => model.id === 'paid-model'));
  assert.ok(!lists[0].some((model) => model.id === 'amd/locked'));
  checks.push('device signatures verified by real HTTP server', 'one rotating refresh across concurrent clients', 'paid models included and activation-locked models excluded');
  rejectNext = true;
  const response = await first.fetch(request('amd/fast-model'));
  assert.equal((await response.json()).choices[0].message.content, 'OK');
  assert.equal(refreshes, 2);
  assert.equal(chatIds.at(-1), chatIds.at(-2));
  checks.push('one renewal and safe idempotent replay after 401');
  const signed = signedHeaders({ deviceId: auth.deviceId, machineCode: auth.machineCode, devicePrivateKey: auth.devicePrivateKey }, 'GET', '/v1/models', '', auth.access, '');
  signed.set('cherry-signature', 'invalid');
  const refused = await nativeFetch(`${transportOrigin}/v1/models`, { headers: signed });
  assert.equal(refused.status, 401);
  checks.push('invalid signature rejected');
  await assert.rejects(first.fetch('https://unconfigured.invalid/v1/chat/completions'));
  await assert.rejects(first.fetch(`${fixtureOrigin}/unexpected`));
  await assert.rejects(first.fetch(request('redirect')));
  checks.push('unconfigured origin and path rejected', 'redirect not followed');
  const controller = new AbortController();
  const pending = first.fetch(request('cancel', false, controller.signal));
  await cancellationStarted;
  controller.abort();
  await assert.rejects(pending, (error) => error.name === 'AbortError');
  checks.push('request cancellation forwarded');
  globalThis.fetch = fetcher;
  const tags = [];
  const hooks = await plugin.server({ client: { auth: { set: async ({ body }) => saveAuth(body), lock: async (args, run) => lock(run) } }, magpie: { cardActions: true, tag: (provider, value) => { tags.push({ provider, models: Object.keys(value) }); } } });
  const config = {};
  await hooks.config(config);
  assert.equal(config.provider['cherry-cloud'].api, 'https://cloud.cherryai.com.cn/v1');
  const models = await hooks.provider.models({ models: {} }, { auth });
  assert.equal(models['fast-model'].api.id, 'amd/fast-model');
  const loader = await hooks.auth.loader(async () => auth);
  assert.equal(loader.baseURL, `${fixtureOrigin}/v1`);
  assert.equal(loader.apiKey, 'managed-by-cherry-cloud');
  const streamed = await loader.fetch(request('amd/fast-model', true));
  assert.equal(await streamed.text(), stream);
  const usage = await hooks.auth.usage(async () => auth);
  const quotaWindow = usage.windows.find((w) => w.name === '月度共享额度');
  assert.ok(quotaWindow && quotaWindow.display.includes('剩余 100%') && quotaWindow.display.includes('覆盖 1 个模型'));
  assert.equal(quotaWindow.resetsAt, '2027-01-19T15:59:59Z');
  assert.equal(usage.plan, 'Cherry Plus');
  assert.equal(usage.user, 'Tester');
  assert.ok(usage.windows.some((w) => w.display.includes('4 token')));
  assert.equal(tags.length, 1);
  assert.deepEqual(usage.actions.map((action) => action.id), ['refresh', 'details']);
  assert.equal(hooks.auth.methods[0].type, 'oauth');
  checks.push('Magpie provider uses direct cloud transport', 'byte-preserving UTF-8 SSE', 'actual token usage observed', 'quota window from account snapshot', 'native model tags and card actions', 'native browser sign-in button');
} finally {
  globalThis.fetch = nativeFetch;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

let redirect;
let storage;
let usedDevice;
const fixtureAccount = (options) => {
  storage = options.storage;
  return {
    async beginSignIn() {
      redirect = options.redirectUri({ redirectUri: 'http://127.0.0.1/cloud-auth/callback' });
      await storage.set('identity-token', 'fixture-only');
      return { url: 'https://fixture.cherry.test/authorize' };
    },
    async completeSignIn(url) { if (new URL(url).searchParams.get('state') !== 'fixture-state') throw new Error('State mismatch'); },
    async enterCloud(device) { usedDevice = device; return { apiOrigin: 'https://cloud.cherryai.com.cn', tokenSet: { access_token: 'fixture-access', refresh_token: 'fixture-refresh', session_id: 'fixture-session', expires_in: 3600 }, account: { device: { id: 'fixture-device' }, account: { id: 'fixture-account' } } }; },
  };
};
const loginFetch = async (url) => new Response(JSON.stringify(String(url).includes('/api/v1/account') ? account : { data: catalog }), { headers: { 'content-type': 'application/json' } });
const flow = await beginBrowserLogin({ createAccount: fixtureAccount, fetcher: loginFetch });
const bad = await nativeFetch(`${redirect}?state=wrong`);
assert.equal(bad.status, 400);
await bad.text();
const good = await nativeFetch(`${redirect}?state=fixture-state`);
assert.equal(good.status, 200);
await good.text();
const signedIn = await flow.callback();
assert.equal(signedIn.type, 'success');
assert.equal(usedDevice.publicKey.length, 43);
assert.equal(signedIn.machineCode.length, 43);
assert.equal(signedIn.modelCatalog.length, 3);
assert.equal(await storage.get('identity-token'), null);
checks.push('real callback listener rejects wrong state before success', 'new device credentials generated per login', 'portal identity tokens stay in memory and are cleared');
const cancellation = new AbortController();
const cancelled = await beginBrowserLogin({ signal: cancellation.signal, createAccount: fixtureAccount, fetcher: loginFetch });
cancellation.abort();
assert.equal((await cancelled.callback()).type, 'failed');
checks.push('cancelled sign-in closes its callback listener');
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
assert.equal(manifest.magpie.page, undefined);
assert.equal(manifest.magpie.panels, undefined);
for (const file of ['index.mjs', 'cloud-client.mjs']) {
  const source = await readFile(join(root, file), 'utf8');
  assert.equal(source.includes('127.0.0.1'), false);
  assert.equal(source.includes('18889'), false);
  assert.equal(source.includes('createServer'), false);
}
checks.push('no plugin page, tray process or local model relay');
const artifact = join(root, '.openbot-build');
await mkdir(artifact, { recursive: true });
const report = { passed: true, at: new Date().toISOString(), checks, verifiedSignatures: signatures, refreshes };
await writeFile(join(artifact, 'e2e.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
