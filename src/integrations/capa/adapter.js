import { setTimeout as delay } from 'node:timers/promises';
import { capaConfiguration } from './config.js';
import { CapaError, disconnected, capaId, capaQuery, capaResponse } from './contract.js';

const authRequired = () => new CapaError(403, 'CAPA_OPS_AUTH_REQUIRED', 'Individual OPS authorization is required to view CAPA.');
const unavailable = () => new CapaError(503, 'CAPA_CONNECTION_ERROR', 'Unable to connect to OPS CAPA. Try again later.');
function bounded(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(unavailable());
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

// credentialProvider is a future trusted server-side integration, never a request
// header/session-token fallback. The running server intentionally supplies none.
// Its future implementation must verify issuance, delegation, identity mapping,
// refresh/revocation and namespace restrictions with OPS before being installed.
export function createCapaAdapter({ env = process.env, credentialProvider, fetchImpl = fetch, configuration } = {}) {
  // Only trusted server code can inject a transport configuration. The guarded
  // development simulator uses this seam with an in-memory fetch implementation.
  const config = configuration ?? capaConfiguration(env);
  function ready() {
    if (!config.ready || typeof credentialProvider !== 'function') throw disconnected();
  }
  async function read(context, path, query, id) {
    ready();
    const identity = context?.identity;
    if (!identity || !Number.isSafeInteger(identity.userId) || !identity.issuer || !identity.subject) throw authRequired();
    const signal = AbortSignal.timeout(config.timeoutMs);
    try {
      const credential = await bounded(credentialProvider(Object.freeze({ ...identity }), { signal }), signal);
      const now = Date.now();
      if (!credential || credential.verified !== true || credential.managementUserId !== identity.userId
          || credential.managementIssuer !== identity.issuer || credential.managementSubject !== identity.subject
          || typeof credential.resourceSubject !== 'string' || !credential.resourceSubject || credential.issuer !== config.issuer || credential.audience !== config.audience
          || credential.clientId !== config.clientId || !Array.isArray(credential.scopes)
          || credential.scopes.length !== 1 || credential.scopes[0] !== config.scope
          || !Number.isFinite(credential.expiresAt) || credential.expiresAt <= now || credential.expiresAt - now > 300000
          || !Number.isFinite(credential.notBefore) || credential.notBefore > now
          || typeof credential.accessToken !== 'string' || credential.accessToken.length > 8192
          || !/^[A-Za-z0-9\-._~+/]+=*$/.test(credential.accessToken)) throw authRequired();
      const url = `${config.baseUrl}/${path}${query ? `?${query}` : ''}`;
      for (let attempt = 0; ; attempt++) {
        if (signal.aborted) throw unavailable();
        if (Date.now() >= credential.expiresAt) throw authRequired();
        let response;
        try {
          response = await bounded(fetchImpl(url, { method: 'GET', redirect: 'error', cache: 'no-store', signal,
            headers: { Accept: 'application/json', Authorization: `Bearer ${credential.accessToken}` } }), signal);
        } catch {
          if (attempt >= config.maxRetries || signal.aborted) throw unavailable();
          await delay(100 * (2 ** attempt) + Math.floor(Math.random() * 100), undefined, { signal });
          continue;
        }
        if (response.status >= 500) {
          await response.body?.cancel();
          if (attempt >= config.maxRetries) throw unavailable();
          await delay(100 * (2 ** attempt) + Math.floor(Math.random() * 100), undefined, { signal });
          continue;
        }
        if (response.status !== 200) {
          await response.body?.cancel();
          if (response.status === 401) throw authRequired();
          if (response.status === 403) throw new CapaError(403, 'CAPA_FORBIDDEN', 'Your OPS account is not authorized to view CAPA.');
          if (response.status === 404) throw new CapaError(503, 'CAPA_UPSTREAM_UNAVAILABLE', 'The OPS CAPA endpoint or report is unavailable.');
          throw new CapaError(502, 'CAPA_UPSTREAM_ERROR', 'OPS could not complete this CAPA read request.');
        }
        if (!/^application\/json\b/i.test(response.headers.get('content-type') || '')) {
          await response.body?.cancel();
          throw new CapaError(502, 'CAPA_INVALID_RESPONSE', 'OPS returned an unexpected CAPA response.');
        }
        const reader = response.body?.getReader();
        if (!reader) throw unavailable();
        const chunks = []; let bytes = 0;
        try {
          while (true) {
            const part = await bounded(reader.read(), signal);
            if (part.done) break;
            bytes += part.value.byteLength;
            if (bytes > 2 * 1024 * 1024) {
              await reader.cancel();
              throw new CapaError(502, 'CAPA_INVALID_RESPONSE', 'OPS returned an oversized CAPA response.');
            }
            chunks.push(part.value);
          }
          let body;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
          catch { throw new CapaError(502, 'CAPA_INVALID_RESPONSE', 'OPS returned an invalid CAPA response.'); }
          return capaResponse(body, query, id);
        } finally { reader.releaseLock(); }
      }
    } catch (error) {
      if (error instanceof CapaError) throw error;
      // Never reflect provider errors, token contents or upstream report bodies.
      throw unavailable();
    }
  }
  async function list(context, input) {
    const query = capaQuery(input);
    return read(context, 'reports', query);
  }
  return Object.freeze({
    list,
    detail(context, id) { return read(context, `reports/${capaId(id)}`, null, id); },
    async dashboard(context) {
      ready();
      const results = await Promise.all([null, 'Open', 'Closed'].map(status => {
        const query = new URLSearchParams({ page: '1', pageSize: '1' });
        if (status) query.set('status', status);
        return list(context, query);
      }));
      return { counts: { total: results[0].pagination.total, open: results[1].pagination.total, closed: results[2].pagination.total },
        capabilities: results[0].capabilities, source: 'OPS', consistency: 'separate_ops_snapshots', retrievedAt: new Date().toISOString() };
    },
  });
}
