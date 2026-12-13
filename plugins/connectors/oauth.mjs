import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';

export function oauthProvider(credentials, ref, signal, browser) {
  let record;
  let verifier;
  const state = randomUUID();
  const read = async () => {
    if (record) return record;
    const value = (await credentials.resolve(ref))?.value;
    try { record = value ? JSON.parse(value) ?? {} : {}; }
    catch { record = {}; }
    return record;
  };
  async function update(fields) {
    const next = { ...await read(), ...fields };
    signal.throwIfAborted();
    await credentials.set(ref, JSON.stringify(next));
    record = next;
  }
  return {
    get redirectUrl() { return browser?.redirectUrl ?? 'http://127.0.0.1/oauth/callback'; },
    get clientMetadata() { return { client_name: 'WorkPai', redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }; },
    state: () => state,
    clientInformation: async () => (await read()).client,
    saveClientInformation: client => update({ client }),
    tokens: async () => (await read()).tokens,
    saveTokens: async tokens => {
      const previous = (await read()).tokens;
      await update({ tokens: { ...tokens, refresh_token: tokens.refresh_token ??
        (previous?.issuer === tokens.issuer ? previous?.refresh_token : undefined) } });
    },
    discoveryState: async () => (await read()).discovery,
    saveDiscoveryState: discovery => update({ discovery }),
    invalidateCredentials: scope => update(scope === 'all' ? { client: undefined, tokens: undefined, discovery: undefined } :
      scope === 'client' ? { client: undefined } : scope === 'tokens' ? { tokens: undefined } :
      scope === 'discovery' ? { discovery: undefined } : {}),
    saveCodeVerifier: value => { verifier = value; },
    codeVerifier: () => verifier,
    redirectToAuthorization(url) {
      if (!browser) throw Object.assign(new Error('请重新授权连接器。'), { name: 'UnauthorizedError' });
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
        throw new Error('授权地址必须使用 HTTPS。');
      }
      if (url.username || url.password) throw new Error('授权地址无效。');
      browser.publish(url.href, state);
    },
  };
}

export async function oauthBrowser(signal, publish, authorize) {
  const code = Promise.withResolvers();
  code.promise.catch(() => {});
  let state;
  const server = createServer((request, response) => {
    const url = URL.parse(request.url, 'http://127.0.0.1');
    if (request.method !== 'GET' || url?.pathname !== '/oauth/callback' || !state || url.searchParams.get('state') !== state) {
      response.writeHead(404).end();
      return;
    }
    state = undefined;
    const value = url.searchParams.get('code');
    response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
      .end(value ? '已收到授权结果，请返回 WorkPai。' : '授权未完成，请返回 WorkPai。');
    if (value) code.resolve(value);
    else code.reject(new Error('授权未完成。'));
  });
  const cancel = () => code.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening', { signal });
    const redirectUrl = 'http://127.0.0.1:' + server.address().port + '/oauth/callback';
    await authorize({ redirectUrl, code: code.promise, publish: (url, expectedState) => { state = expectedState; publish(url); } });
  } finally {
    signal.removeEventListener('abort', cancel);
    server.close();
    server.closeAllConnections();
  }
}
