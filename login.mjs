import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { once } from 'node:events';
import { createCloudClient } from './cloud-client.mjs';

function safeFailure(error) {
  const code = typeof error?.code === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(error.code) ? ` (${error.code})` : '';
  return new Error(`Cherry Cloud sign-in could not complete${code}. Try the sign-in button again.`);
}

export async function beginBrowserLogin({ signal, createAccount, fetcher = fetch } = {}) {
  const create = createAccount || (await import('@cherryinternal/accounts-portal/client')).createCherryAccount;
  const host = Object.values(networkInterfaces()).flat().find((value) => value?.internal && value.family === 'IPv4')?.address;
  if (!host) throw new Error('This computer has no IPv4 loopback interface for the sign-in callback.');
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
  const devicePrivateKey = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
  const machineCode = randomBytes(32).toString('base64url');
  const values = new Map();
  const controller = new AbortController();
  let callbackPath = '';
  let account;
  let processing = false;
  let settled = false;
  let timer;
  let resolveCompletion;
  const completion = new Promise((resolve) => { resolveCompletion = resolve; });
  const server = createServer(async (request, response) => {
    if (request.method !== 'GET' || request.headers.host !== `${host}:${server.address()?.port}` || (request.url || '').length > 8192) { response.writeHead(400).end(); return; }
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (!callbackPath || url.pathname !== callbackPath) { response.writeHead(404).end(); return; }
    if (processing || settled) { response.writeHead(409).end(); return; }
    processing = true;
    try {
      try { await account.completeSignIn(url.toString()); }
      catch { response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('登录回调未通过验证。请使用刚打开的登录页面继续。'); return; }
      const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'darwin' : 'linux';
      const entry = await account.enterCloud({ publicKey, machineCode, platform, clientVersion: '0.1.0' });
      const token = entry.tokenSet;
      const device = entry.account?.device;
      if (!token?.access_token || !token.refresh_token || !token.session_id || !device?.id) throw new Error('The cloud session response is incomplete.');
      const origin = new URL(entry.apiOrigin).origin;
      if (!['https://cloud.cherryai.com.cn', 'https://cloud.cherryai.com'].includes(origin)) throw new Error('The cloud origin is not an official Cherry Cloud region.');
      const result = { type: 'success', origin, refresh: token.refresh_token, access: token.access_token, expires: Date.now() + (Number(token.expires_in) || 3600) * 1000, sessionId: token.session_id, deviceId: device.id, devicePrivateKey, machineCode, updatedAt: Date.now(), accountId: entry.account?.account?.id, displayName: entry.account?.account?.display_name };
      try {
        const initial = { ...result, type: 'oauth' };
        const cloud = createCloudClient({ getAuth: async () => initial, saveAuth: async () => {}, lock: async (run) => run(initial), fetcher });
        result.modelCatalog = await cloud.models();
      } catch { result.modelCatalog = []; }
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end('Cherry Cloud 登录完成，可以关闭此页并返回 Magpie。');
      settle(result);
    } catch (error) {
      response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('Cherry Cloud 未完成会话创建，请返回 Magpie 重试登录。');
      settle({ type: 'failed', error: safeFailure(error).message });
    } finally { processing = false; }
  });
  server.keepAliveTimeout = 1000;
  server.requestTimeout = 10000;
  server.maxConnections = 4;
  const abort = () => settle({ type: 'failed', error: 'Cherry Cloud sign-in was cancelled.' });
  const settle = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    controller.abort();
    values.clear();
    server.close();
    server.closeIdleConnections();
    resolveCompletion(result);
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) { abort(); return { type: 'failed', error: 'Cherry Cloud sign-in was cancelled.' }; }
  try {
    server.listen(0, host);
    await once(server, 'listening');
    const port = server.address().port;
    account = create({
      client: 'community_desktop',
      platform: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
      appVersion: '0.1.0',
      redirectUri: (registration) => {
        const url = new URL(registration.redirectUri);
        if (url.protocol !== 'http:' || url.hostname !== host) throw new Error('The registered cloud callback is not this computer’s loopback interface.');
        url.port = String(port);
        callbackPath = url.pathname;
        return url.toString();
      },
      storage: { get: async (key) => values.get(key) ?? null, set: async (key, value) => { values.set(key, value); }, delete: async (key) => { values.delete(key); } },
      crypto: { randomBytes: (length) => new Uint8Array(randomBytes(length)), sha256: async (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest()) },
      fetch: (input, init) => fetcher(input, { ...init, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30000), ...(init?.signal ? [init.signal] : [])]) }),
    });
    const started = await account.beginSignIn();
    if (settled) return { type: 'failed', error: 'Cherry Cloud sign-in was cancelled.' };
    const url = new URL(started.url);
    if (url.protocol !== 'https:') throw new Error('The cloud sign-in address is not HTTPS.');
    timer = setTimeout(() => settle({ type: 'failed', error: 'Cherry Cloud sign-in expired. Press the sign-in button again.' }), 10 * 60 * 1000);
    timer.unref();
    return { url: url.toString(), instructions: '在 Cherry Cloud 官方网页完成登录。完成后自动返回 Magpie，无需复制 token。', method: 'auto', async callback(code, context = {}) {
      const cancel = () => settle({ type: 'failed', error: 'Cherry Cloud sign-in was cancelled.' });
      context.signal?.addEventListener('abort', cancel, { once: true });
      try { if (context.signal?.aborted) cancel(); return await completion; }
      finally { context.signal?.removeEventListener('abort', cancel); }
    } };
  } catch (error) {
    settle({ type: 'failed', error: safeFailure(error).message });
    throw safeFailure(error);
  }
}
