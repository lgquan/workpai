import { setTimeout as delay } from 'node:timers/promises';
import { githubClientId, githubDeviceUrl, githubMcpUrl } from './github-oauth-config.mjs';
import { discoverTools, withConnector } from './transport.mjs';

const ref = 'WORKPAI_GITHUB_OAUTH_GRANT';
const invalidGrant = () => Object.assign(new Error('GitHub 授权已失效，请重新连接。'), { reauthorize: true });

export function persistentGithub({ credentials, lifetime, acceptTools, reportFailure,
  request = fetch, mcp = withConnector, wait = delay }) {
  let attempt;
  let grant;
  let refresh;
  let canceling;

  async function readGrant() {
    const record = await credentials.resolve(ref);
    const value = record?.source === 'file' ? record.value : undefined;
    if (!value) return undefined;
    try {
      const data = JSON.parse(value);
      if (data.clientId === githubClientId && data.flow === 'device' && typeof data.accessToken === 'string' &&
          Number.isFinite(data.expiresAt)) return data;
    } catch { /* A corrupt or obsolete grant needs authorization. */ }
  }

  async function post(path, fields, signal) {
    const response = await request('https://github.com' + path, {
      method: 'POST', redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: githubClientId, ...fields }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
    const data = await response.json();
    if (!response.ok && !data.error) throw new Error('GitHub 授权服务暂时不可用。');
    return data;
  }

  async function deviceAuthorization(signal, publish) {
    const code = await post('/login/device/code', {}, signal);
    if (code.error || typeof code.device_code !== 'string' || !code.device_code ||
        !/^[A-Z0-9-]{5,24}$/u.test(code.user_code ?? '') || code.verification_uri !== githubDeviceUrl ||
        !Number.isFinite(code.expires_in) || code.expires_in <= 0) throw new Error('GitHub 未返回有效的验证码。');
    const expires = Math.min(code.expires_in, 900) * 1000;
    const active = AbortSignal.any([signal, AbortSignal.timeout(expires)]);
    let interval = Math.max(5, Number(code.interval) || 5);
    publish(code.user_code);
    let transientFailures = 0;
    for (;;) {
      await wait(interval * 1000, undefined, { signal: active });
      active.throwIfAborted();
      let data;
      try {
        data = await post('/login/oauth/access_token', {
          device_code: code.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }, active);
      } catch (error) {
        active.throwIfAborted();
        if (++transientFailures >= 3) throw error;
        continue;
      }
      transientFailures = 0;
      if (data.error === 'authorization_pending') continue;
      if (data.error === 'slow_down') { interval = Math.max(interval + 5, Number(data.interval) || 0); continue; }
      if (data.error) throw invalidGrant();
      active.throwIfAborted();
      return data;
    }
  }

  async function saveGrant(data, signal, previous) {
    if (typeof data.access_token !== 'string' || !data.access_token ||
        data.token_type?.toLowerCase() !== 'bearer' || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
      throw new Error('GitHub 授权响应不完整。');
    }
    const now = Date.now();
    const next = { clientId: githubClientId, flow: 'device', accessToken: data.access_token,
      expiresAt: now + data.expires_in * 1000, refreshToken: data.refresh_token ?? previous?.refreshToken,
      refreshExpiresAt: Number.isFinite(data.refresh_token_expires_in)
        ? now + data.refresh_token_expires_in * 1000 : previous?.refreshExpiresAt };
    signal.throwIfAborted();
    await credentials.set(ref, JSON.stringify(next));
    grant = next;
    return next;
  }

  async function refreshGrant(previous) {
    const signal = AbortSignal.timeout(20_000);
    const data = await post('/login/oauth/access_token', { grant_type: 'refresh_token', refresh_token: previous.refreshToken }, signal);
    if (['bad_refresh_token', 'invalid_grant', 'expired_token', 'access_denied'].includes(data.error)) throw invalidGrant();
    if (data.error) throw new Error('GitHub 授权暂时无法刷新。');
    return saveGrant(data, signal, previous);
  }

  async function token(signal) {
    if (grant?.expiresAt > Date.now() + 60_000) return grant.accessToken;
    if (!grant?.refreshToken || (grant.refreshExpiresAt && grant.refreshExpiresAt <= Date.now())) throw invalidGrant();
    // A refresh may rotate the previous credential. Finish the bounded exchange
    // and persist its result even if the requesting turn stops.
    refresh ??= refreshGrant(grant).finally(() => { refresh = undefined; });
    const next = await refresh;
    signal.throwIfAborted();
    return next.accessToken;
  }

  async function invoke(signal, execute) {
    const accessToken = await token(signal);
    return mcp(githubMcpUrl, { Authorization: 'Bearer ' + accessToken }, signal, execute);
  }

  async function connect(current, restoring, retries = 2) {
    const signal = AbortSignal.any([lifetime, current.controller.signal, AbortSignal.timeout(restoring ? 45_000 : 960_000)]);
    let stage = 'restore';
    try {
      grant = await readGrant();
      signal.throwIfAborted();
      if (!grant && restoring) {
        if (attempt === current) attempt = undefined;
        return;
      }
      if (!grant) {
        stage = 'device';
        const data = await deviceAuthorization(signal, code => {
          current.phase = 'browser'; current.userCode = code;
        });
        delete current.userCode;
        current.phase = 'preparing';
        stage = 'save-grant';
        await saveGrant(data, signal);
        current.createdGrant = true;
        signal.throwIfAborted();
      }
      stage = 'identity';
      const tools = await invoke(signal, async (client, active) => {
        const profile = await client.callTool({ name: 'get_me', arguments: {} }, undefined, { signal: active });
        if (profile.isError || !profile.content?.length) throw new Error('GitHub 账号检查未通过。');
        return discoverTools(client, active);
      });
      stage = 'save';
      await acceptTools(tools, signal);
      signal.throwIfAborted();
      current.status = 'connected';
    } catch (error) {
      if (signal.aborted && current.controller.signal.aborted) {
        if (current.createdGrant && current.cancelLogin) await Promise.resolve(credentials.unset(ref)).catch(() => {});
        return;
      }
      if (attempt === current) {
        if (error.reauthorize || error.authRejected) {
          await Promise.resolve(credentials.unset(ref)).catch(() => {});
          grant = undefined;
        } else if (restoring && grant && retries > 0 && !current.controller.signal.aborted && !lifetime.aborted) {
          reportFailure?.(stage);
          await delay(retries === 2 ? 1000 : 3000, undefined,
            { signal: AbortSignal.any([lifetime, current.controller.signal]) }).catch(() => {});
          if (attempt === current && !current.controller.signal.aborted && !lifetime.aborted) {
            await connect(current, true, retries - 1);
          }
          return;
        }
        current.status = 'failed';
        current.failureStage = stage;
        reportFailure?.(stage);
      }
    }
  }

  function state() {
    const status = attempt?.status ?? 'idle';
    return { status, ...(status === 'pending' && { phase: attempt.phase,
      ...(attempt.userCode && { url: githubDeviceUrl, userCode: attempt.userCode }) }),
      ...(status === 'failed' && { failureStage: attempt.failureStage }) };
  }
  function start(restoring = false) {
    if (canceling) return state();
    if (['pending', 'connected'].includes(attempt?.status)) return state();
    const current = { controller: new AbortController(), status: 'pending', phase: restoring ? 'restoring' : 'preparing' };
    attempt = current;
    current.done = connect(current, restoring);
    return state();
  }
  async function cancel(cancelLogin = false, discard = false) {
    if (canceling) {
      await canceling;
      if (discard) return cancel(cancelLogin, true);
      return;
    }
    const current = attempt;
    attempt = undefined;
    if (current && current.status === 'pending') current.cancelLogin = cancelLogin;
    current?.controller.abort();
    canceling = (async () => {
      await current?.done;
      await refresh?.catch(() => {});
      if (discard) {
        await credentials.unset(ref);
        grant = undefined;
      }
    })().finally(() => { canceling = undefined; });
    await canceling;
  }
  return {
    start, state, restore: () => start(true), cancel,
    async disconnect() { await cancel(true, true); },
    async use(signal, execute) {
      if (attempt?.status !== 'connected') throw new Error('请先连接 GitHub。');
      const current = attempt;
      const active = AbortSignal.any([signal, lifetime, current.controller.signal]);
      try {
        return await invoke(active, execute);
      } catch (error) {
        if (attempt === current && (error.reauthorize || error.authRejected)) {
          current.status = 'failed';
          current.failureStage = 'identity';
          current.controller.abort();
          await credentials.unset(ref);
          grant = undefined;
        }
        throw error;
      }
    },
  };
}
