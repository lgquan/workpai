import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Script } from 'node:vm';
import { workerComposerAdapter } from '../../src/official/worker/native-composer.mjs';
import { createGlobalRouter, globalRouterId, globalRouterName, globalRouterRestriction, isGlobalRouter } from './index.mjs';
import { globalRouterClientAdapter } from './native-client.mjs';

test('global chat and worker composer adapt the same installed DSH bundle', async () => {
  const source = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-conversation/client')), 'utf8');
  const bundle = '@deepseek-ai/dsh-client-ui-conversation/client.js';
  const patched = globalRouterClientAdapter(bundle)(workerComposerAdapter(bundle)(source));
  assert.doesNotThrow(() => new Script(patched));
  const header = patched.slice(patched.indexOf('function ConversationHeader('), patched.indexOf('const DEFAULT_VIEW_ID='));
  assert.match(header, /const blank=!window\.isWorkPaiGlobalRouter\?\.\(sessionId\)/u);
  assert.match(header, /blank&&ConversationRoot_module_css_default\.headerBlank/u);
  assert.match(header, /renderSlot\(`conversation\.session\.header`,\{hideChrome:blank\}\)/u);
  assert.match(patched, /isWorkPaiGlobalRouter\?\.\(summary\.id\)\?window\.workPaiGlobalRouterName:summary\.displayTitle/u);
  assert.match(patched, /hero&&!globalChat&&heroWorkspaceRow/u);
  assert.match(patched, /isWorkPaiGlobalRouter\?\.\(session\.sessionId\)&&viewId===`workpai-workspace-memory`/u);
  assert.match(patched, /conversation\.input\.model/u);
  assert.ok(patched.includes('renderSlot(`conversation.input.right`,{}),sessionId'));
});

test('the global logo and wordmark can render independent actions in the installed sidebar', async () => {
  const source = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-sidebar/client')), 'utf8');
  const conversation = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-conversation/client')), 'utf8');
  const bundle = '/plugins/@deepseek-ai/dsh-client-ui-sidebar/client.js?include=@deepseek-ai/dsh-client-ui-conversation/client.js';
  const patched = globalRouterClientAdapter(bundle)(source + '\n' + conversation);
  assert.doesNotThrow(() => new Script(patched));
  assert.match(patched, /hero&&!globalChat&&heroWorkspaceRow/u);
  assert.match(patched, /renderSlot\(`sidebar\.brand\.mark`,\{size:24,wide:true\}/u);
  assert.ok(patched.includes('label:globalLogoRail?()=>window.workPaiGlobalRouterName+'));
  assert.ok(patched.includes('` · 个人助理`:` · Personal assistant`):toggleLabel'));
});

test('only Marina can list current sidebar projects, read the local clock and consult product help', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-global-project-list-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspaces = Array.from({ length: 51 }, (_, index) => ({
    id: `project-${index}`, title: `项目 ${index}`, path: join(directory, 'private'), sessionIds: ['private-session'],
  }));
  const tools = new Map();
  let persona;
  let created;
  const ctx = {
    storageDomain: { open: async () => ({ table: () => new Map() }) },
    workspaceRegistry: { list: () => workspaces },
    on(_event, handler) { created = handler; return () => {}; },
  };
  const router = await createGlobalRouter(ctx, directory);
  t.after(() => router.close());
  const agentContext = {
    systemPrompt: {
      section: section => { persona = section.text; },
      getSectionOrder() {}, suppressRuntimeContext() {}, context() {}, getContextOrder() {},
    },
    tools: { register: tool => tools.set(tool.name, tool), restrict() {}, setRoot() {} },
  };
  created({ agent: { id: 'unrelated', ctx: agentContext } });
  assert.equal(tools.has('list_projects'), false);
  assert.equal(tools.has('current_time'), false);
  assert.equal(tools.has('lookup_workpai_help'), false);
  created({ agent: { id: globalRouterId, ctx: agentContext } });
  assert.match(persona, /你叫 Marina，中文名是玛瑞娜，昵称是娜娜/u);
  assert.match(persona, /用 list_projects 查项目列表/u);
  const list = tools.get('list_projects');
  const request = { signal: new AbortController().signal };
  assert.match(persona, /lookup_workpai_help/u);
  const help = tools.get('lookup_workpai_help');
  const { lookupWorkPaiHelp } = await import('../../src/official/worker/workpai-help.mjs');
  const input = { query: '怎样设置项目权限？' };
  assert.deepEqual(help.execute(input, request), lookupWorkPaiHelp(input));
  assert.equal(help.execute(input, request).sections[0].topic, 'permissions');
  assert.equal(help.execute({ ...input, path: 'private' }, request).status, 'invalid_input');
  assert.throws(() => help.execute(input, { signal: AbortSignal.abort() }), /aborted/iu);
  assert.equal(tools.has('manage_skills'), false);
  const first = list.execute({}, request);
  assert.deepEqual(first, { total: 51, nextOffset: 50,
    projects: workspaces.slice(0, 50).map(({ id, title }) => ({ workspaceId: id, name: title })) });
  assert.deepEqual(list.execute({ offset: first.nextOffset }, request), { total: 51, nextOffset: null,
    projects: [{ workspaceId: 'project-50', name: '项目 50' }] });
  workspaces.shift();
  workspaces[0].title = '更新后的项目名称';
  assert.deepEqual(list.execute({}, request).projects[0], { workspaceId: 'project-1', name: '更新后的项目名称' });
  assert.equal(list.execute({}, request).total, 50);
  assert.equal(tools.has('search_project_memory'), false);
  assert.match(persona, /调用 current_time/u);
  const before = Date.now();
  const clock = tools.get('current_time').execute({}, request);
  assert.ok(Date.parse(clock.utc) >= before && Date.parse(clock.utc) <= Date.now());
  assert.equal(clock.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.ok(clock.localTime);
});

test('global chat admits native attachments and compaction and guards operations across session rotations', async () => {
  function rpc(method, args, acceptsInput) {
    const url = new URL('http://localhost/api/' + method);
    const request = new Request(url, { method: 'POST', body: JSON.stringify({ rpcId: 'fixture', payload: { args } }) });
    return globalRouterRestriction(request, url.pathname, url.searchParams, () => Response.json({
      result: { ok: true, value: [{ name: 'compact' }, { name: 'goal' }] },
    }), acceptsInput);
  }
  const sessionId = globalRouterId;
  assert.equal(await rpc('session/prompt', { request: { sessionId, content: [{ type: 'text', text: 'hello' }] } }), undefined);
  const attachments = { request: { sessionId, content: [{ type: 'file', receiptId: 'fixture' }, { type: 'image', mediaType: 'image/png', data: 'data' }] } };
  assert.equal(await rpc('session/prompt', attachments), undefined);
  assert.equal((await (await rpc('session/prompt', attachments, () => false)).json()).result.ok, false);
  const upload = new URL('http://localhost/api/session/uploadFileBinary?sessionId=' + sessionId);
  const request = new Request(upload, { method: 'POST' });
  assert.equal(await globalRouterRestriction(request, upload.pathname, upload.searchParams), undefined);
  assert.equal((await globalRouterRestriction(request, upload.pathname, upload.searchParams, undefined, () => false)).status, 403);
  assert.equal(await rpc('commands/execute', { agentId: sessionId, line: '/compact', submittedAttachments: [] }), undefined);
  const catalog = await rpc('commands/list', { agentId: sessionId });
  assert.deepEqual((await catalog.json()).result.value, []);
  assert.equal(await rpc('commands/list', { agentId: 'another-session' }), undefined);
  assert.equal(await rpc('workspace/archiveSession', { request: { sessionId: 'another-session' } }), undefined);
  for (const request of [
    rpc('session/prompt', { request: { sessionId, content: [{ type: 'tool_result' }] } }),
    rpc('workspace/archiveSession', { request: { sessionId } }),
    rpc('workspace/unarchiveSession', { request: { sessionId: `${sessionId}-12345678-1234-1234-1234-123456789abc` } }),
    rpc('session/rename', { request: { sessionId, title: 'Greeting' } }),
    rpc('terminal/create', { agentId: sessionId }),
    rpc('commands/execute', { agentId: sessionId, line: '/goal' }),
  ]) {
    const response = await request;
    assert.equal((await response.json()).result.ok, false);
  }
});

test('a confirmed reset resumes with the same replacement after a failed removal, without allowing input to the old session', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-global-reset-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = new Map();
  const agents = new Map();
  const selected = { provider: 'test', model: 'fixture', reasoningEffort: 'high' };
  const prompts = [];
  const uploads = [];
  let modalities = ['text', 'image'];
  let modelUnavailable = false;
  let rejectImagesAtPrompt = false;
  async function upload({ sessionId, data, name, mediaType }) {
    const chunks = [];
    for await (const chunk of data) chunks.push(chunk);
    if (name === 'bad.txt') throw Object.assign(new Error('invalid fixture'), { code: 'session/attachment-invalid' });
    const receiptId = 'receipt-' + (uploads.length + 1);
    uploads.push({ sessionId, name, mediaType, data: Buffer.concat(chunks) });
    return { receiptId };
  }
  const ctx = {
    storageDomain: { open: async () => ({ table: () => ({ get: key => state.get(key), put: async (key, value) => state.set(key, value) }) }) },
    sessionPersistence: { stat: async id => agents.get(id)?.session },
    sessions: { get: id => agents.get(id)?.session, flush: async () => true },
    agents: { get: id => agents.get(id) },
    llm: { async resolveModelInfo() {
      if (modelUnavailable) throw Object.assign(new Error('model removed'), { code: 'UNKNOWN_MODEL' });
      return { inputModalities: modalities };
    } },
    attachments: { imageLimits: { mediaTypes: ['image/png'], maxImageBytes: 1000, maxImagesPerMessage: 1, maxMessageImageBytes: 1000 } },
    fileUploads: { uploadStream: upload, uploadImageStream: upload },
    sessionTitle: { get: session => session.title, rename: (session, title) => { session.title = { title, source: { kind: 'user' } }; } },
    on: () => () => {}, logger: { warn() {} },
    sessionController: {
      async prompt(request) {
        if (rejectImagesAtPrompt && request.content.some(part => part.type === 'file'
          && uploads[Number(part.receiptId.slice(8)) - 1]?.mediaType)) {
          throw Object.assign(new Error('model changed'), { code: 'session/attachment-invalid',
            details: { reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES' } });
        }
        prompts.push(request);
        return { accepted: true };
      },
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) }; },
      async create({ sessionId, cwd, agentPreset }) {
        let selection;
        agents.set(sessionId, {
          session: { header: { cwd, agentPreset } }, status: 'idle', inbox: { hasPending: false }, whenIdle: async () => {},
          model: { current: () => selection, select: next => { selection = next; } },
        });
        return { sessionId };
      },
    },
  };
  function request(router, action, sessionId) {
    const url = new URL(`http://localhost/api/global-router/${action}`);
    return router.handle(new Request(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
    }), url.pathname);
  }

  const original = await createGlobalRouter(ctx, directory, async () => { throw new Error('transient deletion error'); });
  assert.deepEqual(await (await request(original, 'open')).json(), { sessionId: globalRouterId });
  agents.get(globalRouterId).model.select(selected);
  assert.deepEqual(await original.currentModel(), selected);
  ctx.sessionTitle.rename(agents.get(globalRouterId).session, '花花');
  assert.deepEqual(await (await request(original, 'open')).json(), { sessionId: globalRouterId });
  assert.equal(agents.get(globalRouterId).session.title.title, 'Marina');
  assert.deepEqual(agents.get(globalRouterId).model.current(), selected);
  const release = original.trackVoice(globalRouterId);
  assert.equal((await request(original, 'reset', globalRouterId)).status, 409);
  assert.equal(state.size, 0);
  release();
  assert.equal((await request(original, 'reset', globalRouterId)).status, 500);
  const next = state.get('current').sessionId;
  assert.ok(isGlobalRouter(next));
  assert.notEqual(next, globalRouterId);
  assert.equal(original.acceptsInput(next), false);
  assert.equal(original.acceptsInput(globalRouterId), false);
  assert.equal(await original.currentModel(), undefined);
  await original.close();

  const restarted = await createGlobalRouter(ctx, directory, async id => {
    assert.equal(id, globalRouterId);
    agents.delete(id);
  });
  await restarted.recover();
  assert.deepEqual(await (await request(restarted, 'reset', globalRouterId)).json(), { sessionId: next });
  assert.deepEqual(agents.get(next).model.current(), selected);
  assert.deepEqual(await restarted.currentModel(), selected);
  assert.equal(agents.get(next).session.title.title, globalRouterName);
  assert.deepEqual([...agents.keys()], [next]);
  assert.equal(restarted.acceptsInput(next), true);
  assert.equal(restarted.acceptsInput(globalRouterId), false);
  assert.deepEqual(await restarted.submitWechat('wechat-1', '娜娜，你在吗？', new AbortController().signal), { accepted: true });
  assert.deepEqual(prompts, [{ requestId: 'wechat-1', sessionId: next, mode: 'queue',
    content: [{ type: 'text', text: '娜娜，你在吗？' }] }]);
  const signal = new AbortController().signal;
  const image = { type: 'image', data: Buffer.from('89504e470d0a1a0a', 'hex') };
  const file = { type: 'file', name: '记录.txt', data: Buffer.from('微信文件') };
  assert.deepEqual(await restarted.submitWechat('wechat-2', '', signal, [image, file]), { accepted: true });
  assert.deepEqual(uploads, [
    { sessionId: next, name: '微信图片.png', mediaType: 'image/png', data: image.data },
    { sessionId: next, name: '记录.txt', mediaType: undefined, data: file.data },
  ]);
  assert.deepEqual(prompts.at(-1), { requestId: 'wechat-2', sessionId: next, mode: 'queue',
    content: [{ type: 'file', receiptId: 'receipt-1' }, { type: 'file', receiptId: 'receipt-2' }] });

  modalities = ['text'];
  const rejected = await restarted.submitWechat('wechat-3', '', signal, [image]);
  assert.equal(rejected.accepted, false);
  assert.match(rejected.notices[0], /模型不支持图片/u);
  assert.equal(uploads.length, 2);
  assert.equal(prompts.length, 2);

  modelUnavailable = true;
  const unavailable = await restarted.submitWechat('wechat-missing-model', '', signal, [image]);
  assert.equal(unavailable.accepted, false);
  assert.match(unavailable.notices[0], /当前的模型不可用/u);
  modelUnavailable = false;

  modalities = ['text', 'image'];
  rejectImagesAtPrompt = true;
  const mixed = await restarted.submitWechat('wechat-4', '请读文件', signal, [image, file, { ...file, name: 'bad.txt' }]);
  assert.equal(mixed.accepted, true);
  assert.match(mixed.notices.join('\n'), /无法加入 Marina 会话/u);
  assert.match(mixed.notices.join('\n'), /模型不支持图片/u);
  assert.deepEqual(prompts.at(-1).content, [{ type: 'text', text: '请读文件' }, { type: 'file', receiptId: 'receipt-4' }]);
  await restarted.close();
});

test('invalidating a used project source fences the old provider stream and preserves local history', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'workpai-project-grant-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = new Map();
  const agents = new Map();
  const listeners = new Map();
  const deleted = [];
  const cancelled = [];
  const uses = new Map([[globalRouterId, [{ workspaceId: 'project', id: 'record', kind: 'segment', revision: 1, grantId: 0 }]]]);
  const selected = { provider: 'fixture', model: 'original' };
  let sourceCurrent = true;
  let notify;
  const memory = {
    open() {},
    projectUses: id => uses.get(id) ?? [],
    retire: id => uses.delete(id),
    shouldResume: () => false,
  };
  const projects = {
    onGlobalChange(listener) { notify = listener; return () => { notify = undefined; }; },
    globalReferencesCurrent(records) { return !records.length || sourceCurrent; },
    async verifyGlobalReferences(records) { return this.globalReferencesCurrent(records); },
  };
  const ctx = {
    storageDomain: { open: async () => ({ table: () => ({ get: key => state.get(key), put: async (key, value) => state.set(key, value) }) }) },
    agents: { get: id => agents.get(id), currentInitiator: () => undefined },
    sessionPersistence: { stat: async id => agents.get(id)?.session },
    sessions: { get: id => agents.get(id)?.session, flush: async () => true },
    sessionTitle: { get: session => session.title, rename: (session, title) => { session.title = { title, source: { kind: 'user' } }; } },
    on(name, handler) { listeners.set(name, handler); return () => listeners.delete(name); },
    logger: { warn() {} },
    sessionController: {
      async resolveAgent(sessionId) { return { agent: agents.get(sessionId) }; },
      async create({ sessionId, cwd, agentPreset }) {
        let model = selected;
        agents.set(sessionId, {
          session: { id: sessionId, header: { cwd, agentPreset } }, status: 'idle', inbox: { hasPending: false },
          whenIdle: async () => {},
          cancel: () => cancelled.push(sessionId),
          model: { current: () => model, select: value => { model = value; } },
        });
        return { sessionId };
      },
    },
  };
  const start = () => createGlobalRouter(ctx, directory, async id => { deleted.push(id); agents.delete(id); }, memory, projects);
  let router = await start();
  const request = (pathname, body = {}, header = {}) => router.handle(new Request(`http://localhost${pathname}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...header }, body: JSON.stringify(body),
  }), pathname);
  const open = async () => (await request('/api/global-router/open')).json();
  assert.equal((await open()).sessionId, globalRouterId);
  assert.equal(await request('/api/workspace/global-memory-access', { workspaceId: 'project', enabled: false }), undefined);
  const streaming = listeners.get('llm/stream')({ sessionId: globalRouterId }, async function* () {
    yield 'authorized';
    yield 'late';
  });
  assert.deepEqual(await streaming.next(), { value: 'authorized', done: false });
  sourceCurrent = false;
  notify();
  await assert.rejects(streaming.next(), /项目记忆的访问范围已变化/u);
  assert.equal(router.acceptsInput(globalRouterId), false);
  const { sessionId } = await open();
  assert.notEqual(sessionId, globalRouterId);
  assert.deepEqual(agents.get(sessionId).model.current(), selected);
  assert.deepEqual(deleted, []);
  assert.ok(cancelled.includes(globalRouterId));
  assert.equal((await (await request('/api/global-router/status')).json()).history[0].sessionId, globalRouterId);
  const blocked = listeners.get('llm/stream')({ sessionId: globalRouterId, purpose: 'compaction' }, () => {
    assert.fail('retired compaction reached provider');
  });
  await assert.rejects(blocked.next(), /当前的 Marina/u);
  await router.close();
  router = await start();
  await router.recover();
  assert.deepEqual(await open(), { sessionId });
  assert.equal((await request('/api/global-router/reset', { sessionId })).status, 200);
  assert.deepEqual(new Set(deleted), new Set([sessionId, globalRouterId]));
  await router.close();
});
