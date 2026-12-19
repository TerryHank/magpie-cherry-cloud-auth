import { createHash, createPrivateKey, randomBytes, randomUUID, sign } from 'node:crypto';

export const providerId = 'cherry-cloud';
export const cloudOrigin = 'https://cloud.cherryai.com.cn';
const signatureVersion = 'cherry-device-signature-v2';
const seedPrefix = Buffer.from('302e020100300506032b657004220420', 'hex');

export function decodeCredentials(auth) {
  let value;
  if (auth?.type !== 'oauth') throw new Error('Use the Cherry Cloud sign-in button in Magpie.');
  value = auth;
  const result = {
    origin: value.origin || cloudOrigin,
    refreshToken: value.refresh,
    sessionId: value.sessionId,
    deviceId: value.deviceId,
    devicePrivateKey: value.devicePrivateKey,
    machineCode: value.machineCode,
    accessToken: value.access,
    expiresAt: value.expires,
    updatedAt: value.updatedAt,
    accountId: value.accountId,
    displayName: value.displayName,
    modelCatalog: Array.isArray(value.modelCatalog) ? value.modelCatalog : [],
  };
  let url;
  try { url = new URL(result.origin); } catch { throw new Error('The Cherry Cloud origin is invalid.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Use an HTTPS cloud origin without a path, credentials or query.');
  result.origin = url.origin;
  for (const key of ['refreshToken', 'sessionId', 'deviceId', 'devicePrivateKey', 'machineCode']) {
    if (typeof result[key] !== 'string' || !result[key] || result[key].length > 16384) throw new Error('The Cherry Cloud session configuration is incomplete.');
    if (key !== 'devicePrivateKey' && /[\r\n]/.test(result[key])) throw new Error('The Cherry Cloud session configuration has an invalid field.');
  }
  return result;
}

function privateKey(material) {
  if (material.includes('BEGIN')) return createPrivateKey(material.replaceAll('\\n', '\n'));
  const bytes = /^[a-fA-F0-9]{64}$/.test(material) ? Buffer.from(material, 'hex') : Buffer.from(material, 'base64');
  return createPrivateKey({ key: bytes.length === 32 ? Buffer.concat([seedPrefix, bytes]) : bytes, format: 'der', type: 'pkcs8' });
}

export function signedHeaders(credentials, method, target, body, token, idempotency) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const requestId = randomUUID();
  const digest = createHash('sha256').update(body).digest('hex');
  const canonical = [signatureVersion, method.toUpperCase(), target, timestamp, requestId, digest, idempotency || '', credentials.machineCode].join('\n');
  let signature;
  try { signature = sign(null, Buffer.from(canonical), privateKey(credentials.devicePrivateKey)).toString('base64url'); }
  catch { throw new Error('The session device key could not sign this request.'); }
  const headers = new Headers({
    'content-type': 'application/json',
    'cherry-device-id': credentials.deviceId,
    'cherry-request-id': requestId,
    'cherry-timestamp': timestamp,
    'cherry-body-sha256': digest,
    'cherry-signature-version': '2',
    'cherry-machine-code': credentials.machineCode,
    'cherry-signature': signature,
  });
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (idempotency) headers.set('idempotency-key', idempotency);
  return headers;
}

// activeEntitlements returns the currently active plan entitlements of the
// account snapshot (/api/v1/account). A paid Cherry Plus plan lists the model
// ids the account may call; the free standalone model needs no entitlement.
export function activeEntitlements(account) {
  const list = Array.isArray(account?.entitlements) ? account.entitlements : [];
  return list.filter((item) => item && (item.status === 'active' || item.state === 'active'));
}

// entitlementModelIds collects the model ids the account is entitled to via its
// active plans. Returns null when no entitlement data is available, so callers
// can fall back to the catalog's own free flag.
export function entitlementModelIds(account) {
  const active = activeEntitlements(account);
  const all = new Set();
  const free = new Set();
  const paid = new Set();
  for (const entitlement of active) {
    if (!Array.isArray(entitlement.model_ids)) continue;
    for (const id of entitlement.model_ids) {
      if (typeof id !== 'string' || !id) continue;
      all.add(id);
      if (entitlement.is_free === true) free.add(id);
      else if (entitlement.is_free === false) paid.add(id);
    }
  }
  if (!all.size) return null;
  return { all, free, paid };
}

// usableModel decides whether a catalog entry is callable by this account:
// an AMD model only when it is not activation-locked, a standalone model (the
// free one) always, otherwise only when an active entitlement names it.
export function usableModel(model, ids) {
  if (!model || typeof model.id !== 'string' || !model.id) return false;
  if (model.provider === 'amd') return model.activation_required !== true;
  if (model.standalone === true) return true;
  if (ids) return ids.all.has(model.id);
  return model.is_free === true && model.activation_required !== true;
}

export function createCloudClient({ getAuth, saveAuth, lock, fetcher = fetch }) {
  let cached;
  let refreshing;

  const credentials = async (stored) => decodeCredentials(stored || await getAuth());

  const send = async (value, path, { method = 'GET', body = '', token, idempotency, signal, headers: original } = {}) => {
    const url = new URL(path, value.origin);
    if (url.origin !== value.origin || !['/v1/models', '/v1/chat/completions', '/v1/messages', '/api/v1/account', '/api/v1/product-sessions/refresh'].includes(url.pathname)) throw new Error('The cloud request target is not supported.');
    const headers = signedHeaders(value, method, `${url.pathname}${url.search}`, body, token, idempotency);
    for (const name of ['accept', 'anthropic-version', 'anthropic-beta']) {
      const field = original?.get(name);
      if (field) headers.set(name, field);
    }
    return fetcher(url, { method, headers, ...(method === 'GET' || method === 'HEAD' ? {} : { body }), signal, redirect: 'error' });
  };

  const persist = async (value) => {
    await saveAuth({ type: 'oauth', origin: value.origin, refresh: value.refreshToken, access: value.accessToken, expires: value.expiresAt, sessionId: value.sessionId, deviceId: value.deviceId, devicePrivateKey: value.devicePrivateKey, machineCode: value.machineCode, updatedAt: value.updatedAt, accountId: value.accountId, displayName: value.displayName, modelCatalog: value.modelCatalog });
  };

  const ensureToken = async (force = false) => {
    if (!force && cached?.accessToken && cached.expiresAt > Date.now() + 30000) return cached;
    if (refreshing) return refreshing;
    const previous = cached?.accessToken;
    refreshing = (async () => {
      let ran = false;
      const perform = async (stored) => {
        ran = true;
        const value = await credentials(stored);
        if (value.accessToken && value.expiresAt > Date.now() + 30000 && (!force || value.accessToken !== previous)) { cached = value; return value; }
        const response = await send(value, '/api/v1/product-sessions/refresh', { method: 'POST', body: JSON.stringify({ session_id: value.sessionId, refresh_token: value.refreshToken }), signal: AbortSignal.timeout(15000) });
        if (!response.ok) { await response.body?.cancel(); throw Object.assign(new Error(`Cherry Cloud refused session renewal (HTTP ${response.status}).`), { signIn: [400, 401, 403].includes(response.status) ? 'expired' : undefined }); }
        let data;
        try { data = await response.json(); } catch { throw new Error('Cherry Cloud returned an invalid renewal response.'); }
        const tokens = data.token_set || data;
        if (typeof tokens.access_token !== 'string' || !tokens.access_token || /[\r\n]/.test(tokens.access_token)) throw new Error('Cherry Cloud returned no valid access token.');
        const next = { ...value, accessToken: tokens.access_token, refreshToken: tokens.refresh_token || value.refreshToken, expiresAt: Date.now() + (Number(tokens.expires_in) || 3600) * 1000, updatedAt: Date.now() };
        await persist(next);
        cached = next;
        return next;
      };
      if (typeof lock !== 'function') throw new Error('Use a Magpie version with account renewal locks.');
      const result = await lock(perform);
      if (!ran) throw new Error('Update Magpie to a version with account renewal locks.');
      return result;
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  };

  const request = async (path, options = {}) => {
    const chat = ['/v1/chat/completions', '/v1/messages'].includes(new URL(path, cloudOrigin).pathname);
    const idempotency = chat ? randomBytes(32).toString('base64url') : undefined;
    let value = await ensureToken();
    let response = await send(value, path, { ...options, token: value.accessToken, idempotency });
    if (response.status === 401) {
      await response.body?.cancel();
      value = await ensureToken(true);
      response = await send(value, path, { ...options, token: value.accessToken, idempotency });
    }
    return response;
  };

  const catalogList = async () => {
    const response = await request('/v1/models?limit=1000&catalog=full');
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Cherry Cloud model list failed (HTTP ${response.status}).`); }
    let catalog;
    try { catalog = await response.json(); } catch { throw new Error('Cherry Cloud returned an invalid model list.'); }
    if (!Array.isArray(catalog.data)) throw new Error('Cherry Cloud returned an invalid model catalog.');
    return catalog.data.filter((model) => typeof model?.id === 'string' && model.id.length > 0 && model.id.length <= 256);
  };

  const accountSnapshot = async () => {
    const response = await request('/api/v1/account');
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Cherry Cloud account request failed (HTTP ${response.status}).`); }
    try { return await response.json(); } catch { throw new Error('Cherry Cloud returned an invalid account snapshot.'); }
  };

  return {
    async models() {
      const catalog = await catalogList();
      let ids = null;
      try { ids = entitlementModelIds(await accountSnapshot()); } catch { /* fall back to the catalog free flag */ }
      return catalog.filter((model) => usableModel(model, ids));
    },
    async account() {
      return accountSnapshot();
    },
    async fetch(input, init) {
      const inbound = new Request(input, init);
      const value = await credentials();
      const url = new URL(inbound.url);
      if (url.origin !== value.origin || !['/v1/chat/completions', '/v1/messages'].includes(url.pathname)) throw new Error('The model request must use the configured Cherry Cloud origin.');
      const body = await inbound.text();
      return request(`${url.pathname}${url.search}`, { method: inbound.method, body, headers: inbound.headers, signal: inbound.signal });
    },
  };
}
