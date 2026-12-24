import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { importConnectors, toolAllowed } from './config.mjs';
import { discoverTools, withTransport } from './transport.mjs';
import { oauthBrowser, oauthProvider } from './oauth.mjs';
import { connectorWorker } from './worker.mjs';
import { persistentGithub } from './github-oauth.mjs';
import { githubMcpUrl } from './github-oauth-config.mjs';

const route = '/api/connectors';
const github = { id: 'github', name: 'GitHub', description: '搜索仓库和代码、查看提交记录，管理 Issue、Pull Request 和评论。',
  url: 'https://github.com', headers: [], tools: [], connected: false };
const installed = entry => entry.id !== github.id || entry.installed === true || entry.lastTest?.ok === true;
const failure = (status, message) => Object.assign(new Error(message), { status });
const connectionFields = entry => ({
  transportType: entry.transportType ?? 'http', url: entry.url, auth: entry.auth ?? 'none',
  command: entry.command, args: entry.args, env: entry.env, headers: entry.headers, oauthRef: entry.oauthRef,
});
const sameConnection = (a, b) => JSON.stringify(connectionFields(a)) === JSON.stringify(connectionFields(b));

export async function apply(ctx, { dataRoot, diagnostics, githubOAuthDependencies = {} }) {
  const credentials = ctx.get('credentials');
  const registry = ctx.get('workspaceRegistry');
  const directory = join(dataRoot, 'connectors');
  const path = join(directory, 'connections.json');
  await mkdir(directory, { recursive: true });
  const saved = await readFile(path, 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const clean = saved.map(({ enabled, projects, selected, selectionSet, ...entry }) => {
    if (entry.id !== github.id) {
      // Legacy records only distinguished a successful connection from a subsequent disconnect.
      if (entry.autoConnect === undefined && (entry.connected || entry.lastTest?.ok)) {
        entry.autoConnect = Boolean(entry.connected);
      }
      entry.connected = false;
      entry.tools = [];
    }
    return [entry.id, entry];
  });
  let entries = new Map([[github.id, github], ...clean]);
  let tail = Promise.resolve();
  const lifetime = new AbortController();
  const oauthAttempts = new Map();
  const callQueues = new Map();
  const pendingProbes = new Map();
  const runningProbes = new Map();
  const localOnly = request => request.headers.get('sec-fetch-site') !== 'cross-site';

  function serialize(operation) {
    const pending = tail.then(() => {
      lifetime.signal.throwIfAborted();
      return operation();
    });
    tail = pending.catch(() => {});
    return pending;
  }

  async function commit(next, signal) {
    const temp = join(directory, randomUUID() + '.tmp');
    try {
      await writeFile(temp, JSON.stringify([...next.values()]), { flag: 'wx' });
      signal?.throwIfAborted();
      await rename(temp, path);
      entries = next;
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }

  function get(id) {
    const entry = entries.get(id);
    if (!entry) throw failure(404, '找不到连接器。');
    return entry;
  }

  async function save(config, previous) {
    const id = previous?.id ?? randomUUID();
    if ([...entries.values()].some(entry => entry.id !== id && entry.name.toLowerCase() === config.name.toLowerCase())) {
      throw failure(409, '已存在同名连接器。');
    }
    const created = [];
    const { headers, env, ...publicConfig } = config;
    const keepValues = previous && (previous.transportType ?? 'http') === config.transportType &&
      (config.transportType === 'stdio' ? previous.command === config.command : previous.url === config.url);
    async function seal(rows, existingRows) {
      const sealed = [];
      for (const row of rows) {
        let ref = keepValues && existingRows?.find(item => config.transportType === 'stdio'
          ? item.name === row.name : item.name.toLowerCase() === row.name.toLowerCase())?.ref;
        if (row.value !== undefined) {
          ref = 'WORKPAI_CONNECTOR_' + randomUUID().replaceAll('-', '').toUpperCase();
          await credentials.set(ref, row.value);
          created.push(ref);
        }
        if (!ref) throw failure(400, '请填写请求头或环境变量的值。');
        sealed.push({ name: row.name, ref });
      }
      return sealed;
    }
    let entry;
    try {
      entry = { ...publicConfig, id, paused: previous?.paused === true,
        headers: await seal(headers ?? [], previous?.headers),
        ...(env && { env: await seal(env, previous?.env) }),
        ...(config.auth === 'oauth' && { oauthRef: keepValues && previous.oauthRef || 'WORKPAI_CONNECTOR_OAUTH_' + randomUUID() }),
        connected: false, tools: [] };
      // Only reuse OAuth consent for the same saved authorization.
      if (!entry.oauthRef) entry.autoConnect = previous?.autoConnect !== false;
      else if (entry.oauthRef === previous?.oauthRef) entry.autoConnect = previous.autoConnect;
      await commit(new Map(entries).set(id, entry));
    } catch (error) {
      await Promise.allSettled(created.map(ref => credentials.unset(ref)));
      throw error;
    }
    cancelProbe(id);
    oauthAttempts.get(id)?.controller.abort();
    oauthAttempts.delete(id);
    scheduleProbe(entry);
    await forgetSecrets(previous, entry);
    return get(id);
  }

  async function forgetSecrets(previous, retained) {
    const refs = entry => [...(entry?.headers ?? []), ...(entry?.env ?? []), { ref: entry?.oauthRef }].map(row => row.ref).filter(Boolean);
    const keep = new Set(refs(retained));
    await Promise.allSettled(refs(previous).filter(ref => !keep.has(ref)).map(ref => credentials.unset(ref)));
  }

  async function connectionFor(entry) {
    async function values(rows) {
      return Promise.all((rows ?? []).map(async ({ name, ref }) => {
        const resolved = (await credentials.resolve(ref))?.value;
        if (resolved === undefined) throw failure(400, '连接器缺少已保存的凭据。');
        return [name, resolved];
      }));
    }
    const current = connectionFields(entry);
    return current.transportType === 'stdio'
      ? { ...current, env: Object.fromEntries(await values(entry.env)) }
      : { ...current, headers: new Headers(await values(entry.headers)) };
  }

  function diagnostic(entry, stage, outcome, extra = {}) {
    void diagnostics?.write(outcome === 'failed' ? 'warn' : 'info', 'connector.' + stage, {
      category: 'feature', operationId: entry.id, outcome, ...extra,
    }).catch(() => {});
  }

  const acceptGithubTools = (tools, signal) => serialize(async () => {
    signal.throwIfAborted();
    await commit(new Map(entries).set(github.id, { ...github, tools, installed: true, paused: get(github.id).paused === true,
      lastTest: { at: new Date().toISOString(), ok: true } }), signal);
    diagnostic(github, 'probe', 'completed');
  });
  const reportGithubFailure = stage => diagnostic(github, 'authorization', 'failed', { stage });
  const auth = persistentGithub({ ...githubOAuthDependencies, credentials, lifetime: lifetime.signal,
    acceptTools: acceptGithubTools, reportFailure: reportGithubFailure });
  const connected = entry => entry.id === github.id ? auth.state().status === 'connected' : entry.connected;

  const storedGithub = get(github.id);
  if (storedGithub.url !== github.url || storedGithub.headers.length) {
    await commit(new Map(entries).set(github.id, { ...github, tools: storedGithub.tools,
      installed: installed(storedGithub), paused: storedGithub.paused === true }));
    await forgetSecrets(storedGithub);
  } else if (saved.some(entry => ['enabled', 'projects', 'selected', 'selectionSet'].some(key => Object.hasOwn(entry, key)))) {
    await commit(entries);
  }
  auth.restore();
  for (const entry of entries.values()) scheduleProbe(entry);

  function cancelProbe(id) {
    pendingProbes.get(id)?.controller.abort();
    pendingProbes.delete(id);
  }

  function scheduleProbe(entry) {
    if (entry.id === github.id || !entry.autoConnect || entry.paused || entry.connected || lifetime.signal.aborted) return;
    pendingProbes.set(entry.id, { entry, controller: new AbortController() });
    startProbes();
  }

  function startProbes() {
    // Bound simultaneous process launches and remote handshakes for bulk imports.
    for (const job of pendingProbes.values()) {
      if (runningProbes.size >= 4 || lifetime.signal.aborted) break;
      if (runningProbes.has(job)) continue;
      const { entry, controller } = job;
      const signal = AbortSignal.any([lifetime.signal, controller.signal]);
      const done = probe(entry, signal).catch(() => {
        // An unchanged entry means persisting the probe result failed.
        if (!signal.aborted && entries.get(entry.id) === entry) {
          diagnostic(entry, 'probe', 'failed', { stage: 'save' });
        }
      }).finally(() => {
        runningProbes.delete(job);
        if (pendingProbes.get(entry.id) === job) pendingProbes.delete(entry.id);
        startProbes();
      });
      runningProbes.set(job, done);
    }
  }

  async function probe(entry, signal) {
    if (entry.id === github.id) {
      try {
        await auth.use(signal, async (client, active) => {
          const result = await client.callTool({ name: 'get_me', arguments: {} }, undefined, { signal: active });
          if (result.isError || !result.content?.length) throw new Error('GitHub 连接已失效。');
        });
        return entry;
      } catch {
        throw failure(400, 'GitHub 连接测试失败，请稍后重试。');
      }
    }
    let tools;
    try {
      const oauth = entry.oauthRef && oauthFor(entry, signal);
      tools = await withTransport(await connectionFor(entry), signal, discoverTools, oauth);
    } catch (error) {
      signal.throwIfAborted();
      diagnostic(entry, 'probe', 'failed');
      await serialize(async () => {
        if (signal.aborted || entries.get(entry.id) !== entry) return;
        const message = inputErrorMessages.has(error.message) ? error.message : '连接失败，请检查配置后重试。';
        await commit(new Map(entries).set(entry.id, {
          ...entry, connected: false, tools: [], lastTest: { at: new Date().toISOString(), ok: false, error: message },
        }), signal);
      });
      throw error;
    }
    return saveProbe(entry, tools, signal);
  }

  async function saveProbe(entry, tools, signal) {
    await serialize(async () => {
      signal.throwIfAborted();
      const current = get(entry.id);
      if (current !== entry) throw failure(409, '连接器已修改，请重新测试。');
      await commit(new Map(entries).set(entry.id, { ...current, autoConnect: true, connected: true, tools,
        lastTest: { at: new Date().toISOString(), ok: true } }), signal);
    });
    diagnostic(entry, 'probe', 'completed');
    return get(entry.id);
  }

  function present(entry) {
    const { id, name, description, url, tools, headers, lastTest, command, args, env, auth, toolFilter, supportsParallelToolCalls } = entry;
    const attempt = oauthAttempts.get(id);
    return { id, name, description: id === github.id ? github.description : description,
      url: id === github.id ? githubMcpUrl : url, transportType: entry.transportType ?? 'http',
      command, args, auth, toolFilter, supportsParallelToolCalls, env: env?.map(({ name }) => ({ name })),
      oauth: attempt && { status: attempt.status, url: attempt.url, error: attempt.error },
      lastTest, autoConnect: entry.autoConnect, connecting: pendingProbes.get(id)?.entry === entry,
      connected: connected(entry), installed: installed(entry), enabled: !entry.paused,
      tools: tools.map(({ name, description }) => ({ name, description })), headers: headers.map(({ name }) => ({ name })) };
  }

  function oauthFor(entry, signal, browser) {
    const guardedCredentials = {
      resolve: ref => credentials.resolve(ref),
      set: (ref, value) => serialize(() => {
        signal.throwIfAborted();
        if (entries.get(entry.id)?.oauthRef !== ref) throw new Error('连接器授权配置已修改。');
        return credentials.set(ref, value);
      }),
    };
    return oauthProvider(guardedCredentials, entry.oauthRef, signal, browser);
  }

  function authorize(entry) {
    if (!entry.oauthRef) throw failure(400, '此连接器未配置 OAuth。');
    if (oauthAttempts.get(entry.id)?.status === 'pending') return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(300_000)]);
    const attempt = { controller, status: 'pending' };
    oauthAttempts.set(entry.id, attempt);
    attempt.done = oauthBrowser(signal, url => { attempt.url = url; }, async browser => {
      const config = await connectionFor(entry);
      const provider = oauthFor(entry, signal, browser);
      let tools;
      try { tools = await withTransport(config, signal, discoverTools, provider); }
      catch (error) {
        if (!attempt.url) throw error;
        const code = await browser.code;
        attempt.url = undefined;
        tools = await withTransport(config, signal, discoverTools, provider, code);
      }
      signal.throwIfAborted();
      await saveProbe(entry, tools, signal);
    }).then(() => {
      if (oauthAttempts.get(entry.id) === attempt) oauthAttempts.delete(entry.id);
    }, () => {
      if (oauthAttempts.get(entry.id) !== attempt) return;
      if (controller.signal.aborted) oauthAttempts.delete(entry.id);
      else Object.assign(attempt, { status: 'failed', url: undefined, error: 'OAuth 授权未完成，请检查服务配置后重试。' });
    });
  }

  function invokeConnector(entry, signal, call) {
    if (entry.id === github.id) return auth.use(signal, call);
    const run = async () => {
      signal.throwIfAborted();
      if (entries.get(entry.id) !== entry) throw new Error('连接器已修改。');
      const oauth = entry.oauthRef && oauthFor(entry, signal);
      return withTransport(await connectionFor(entry), signal, call, oauth);
    };
    if (entry.supportsParallelToolCalls && !entry.oauthRef) return run();
    const pending = (callQueues.get(entry.id) ?? Promise.resolve()).then(run);
    const tail = pending.catch(() => {}).finally(() => { if (callQueues.get(entry.id) === tail) callQueues.delete(entry.id); });
    callQueues.set(entry.id, tail);
    return pending;
  }

  function projectAllows(id, sessionId) {
    return registry.get(id)?.sessionIds.includes(sessionId) && !registry.archivedSessionIds?.includes(sessionId);
  }

  ctx.provide('workPaiConnectors', {
    openWorker(workspaceId, sessionId, signal, acceptsImages) {
      if (!projectAllows(workspaceId, sessionId)) return;
      const items = [...entries.values()].filter(entry => !entry.paused && connected(entry))
        .map(entry => ({ ...entry, tools: entry.tools.filter(tool => toolAllowed(entry.toolFilter, tool.name)) }))
        .filter(entry => entry.tools.length);
      if (!items.length) return;
      const active = AbortSignal.any([signal, lifetime.signal]);
      return connectorWorker(items, async (snapshot, tool, args, toolSignal) => {
        const entry = entries.get(snapshot.id);
        const authorized = () => entry && entries.get(snapshot.id) === entry && !entry.paused && connected(entry)
          && projectAllows(workspaceId, sessionId) && entry.tools.some(item => item.name === tool) && toolAllowed(entry.toolFilter, tool);
        if (!authorized() || !sameConnection(entry, snapshot)) {
          throw new Error('连接器或当前项目会话已不可用。');
        }
        const signal = AbortSignal.any([active, toolSignal]);
        const call = (client, signal) => {
          if (!authorized()) throw new Error('连接器或当前项目会话已不可用。');
          return client.callTool({ name: tool, arguments: args }, undefined, { signal });
        };
        let result;
        try {
          result = await invokeConnector(entry, signal, call);
        } catch (error) {
          diagnostic(entry, 'call', 'failed', { workspaceId, sessionId });
          throw error;
        }
        if (!authorized()) throw new Error('连接器或当前项目会话已不可用。');
        diagnostic(entry, 'call', result.isError ? 'failed' : 'completed', { workspaceId, sessionId });
        return result;
      }, acceptsImages);
    },
    async fetch(request, pathname) {
      if (pathname !== route) return;
      if (!localOnly(request) || (request.method !== 'GET' && request.headers.get('x-workpai-connectors') !== '1')) {
        return new Response(null, { status: 403 });
      }
      if (request.method === 'GET') return Response.json({
        entries: [...entries.values()].map(present),
        githubAuth: auth.state(),
      });
      if (request.method !== 'POST') return new Response(null, { status: 405 });
      try {
        const raw = await request.text();
        if (raw.length > 256_000) throw failure(413, '连接器配置过大。');
        const input = JSON.parse(raw);
        const signal = AbortSignal.any([request.signal, lifetime.signal]);
        if (['oauth-start', 'probe'].includes(input.action) && pendingProbes.get(input.id)?.entry === get(input.id)) {
          throw failure(409, '正在连接，请稍后重试。');
        }
        if (input.action === 'oauth-start') {
          authorize(get(input.id));
          return Response.json({ ok: true });
        }
        if (input.action === 'oauth-cancel') {
          const attempt = oauthAttempts.get(input.id);
          attempt?.controller.abort();
          await attempt?.done;
          oauthAttempts.delete(input.id);
          return Response.json({ ok: true });
        }
        if (input.action === 'probe') return Response.json(present(await probe(get(input.id), signal)));
        if (input.action === 'github-authorize') return Response.json(auth.start());
        if (input.action === 'github-cancel') {
          await auth.cancel(true);
          return Response.json({ ok: true });
        }
        if (input.id === github.id && ['disconnect', 'delete'].includes(input.action)) {
          await auth.disconnect();
        }
        if (['disconnect', 'delete'].includes(input.action)) {
          const attempt = oauthAttempts.get(input.id);
          attempt?.controller.abort();
          await attempt?.done;
          oauthAttempts.delete(input.id);
        }
        const result = await serialize(async () => {
          if (input.action === 'import') {
            const result = [];
            for (const item of importConnectors(input.text)) {
              if (item.error) result.push({ name: item.name, error: item.error });
              else {
                try { await save(item.config); result.push({ name: item.name, imported: true }); }
                catch (error) { result.push({ name: item.name, error: error.status ? error.message : '保存失败。' }); }
              }
            }
            return { result };
          }
          if (input.action === 'edit-json') {
            const previous = get(input.id);
            if (previous.id === github.id) throw failure(400, 'GitHub 预设使用专用连接入口。');
            const items = importConnectors(input.text, true);
            if (items.length !== 1) throw failure(400, '编辑时请保留一条服务配置。');
            if (items[0].error) throw failure(400, items[0].error);
            return present(await save(items[0].config, previous));
          }
          const entry = get(input.id);
          if (input.action === 'set-enabled') {
            if (!installed(entry) || typeof input.enabled !== 'boolean') throw failure(400, '请先安装连接器。');
            if (input.enabled === !entry.paused) return present(entry);
            const next = { ...entry, paused: !input.enabled };
            await commit(new Map(entries).set(entry.id, next));
            cancelProbe(entry.id);
            scheduleProbe(next);
            return present(next);
          }
          if (input.action === 'disconnect' || input.action === 'delete') {
            const next = new Map(entries);
            if (input.action === 'delete' && entry.id === github.id) next.set(entry.id, github);
            else if (input.action === 'delete') next.delete(entry.id);
            else next.set(entry.id, { ...entry, connected: false,
              ...(entry.id !== github.id && { autoConnect: false, tools: [], lastTest: undefined }),
              ...(entry.oauthRef && { oauthRef: 'WORKPAI_CONNECTOR_OAUTH_' + randomUUID() }) });
            await commit(next);
            cancelProbe(entry.id);
            await forgetSecrets(entry, input.action === 'delete' || entry.id === github.id ? undefined : next.get(entry.id));
            return { ok: true };
          }
          throw failure(400, '未知的连接器操作。');
        });
        return Response.json(result);
      } catch (error) {
        const message = error instanceof z.ZodError ? '请检查连接器名称、地址、请求头或选项。'
          : error.status || inputErrorMessages.has(error.message) ? error.message : '暂时无法完成连接器操作。';
        return Response.json({ error: message }, { status: error.status ?? 400 });
      }
    },
  });
  ctx.effect(() => async () => {
    lifetime.abort();
    await auth.cancel();
    await Promise.allSettled(runningProbes.values());
    await Promise.allSettled([...oauthAttempts.values()].map(attempt => attempt.done));
    await tail;
  });
}

const inputErrorMessages = new Set(['JSON 格式无效。', '请输入以服务名称为键的 JSON 对象。', '每次可导入 1 到 50 个服务。',
  '连接器缺少已保存的凭据。', '认证失败，请检查凭据或重新授权。', '连接器请求超时。', 'MCP 请求失败，请检查服务地址、凭据和网络连接。',
  'MCP 进程连接失败，请检查启动命令、参数和环境变量。']);
