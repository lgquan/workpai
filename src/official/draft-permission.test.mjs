import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Exercise the installed navigation and session manager as served by the desktop,
// including the manager's request allowlist, without starting a renderer or a model.
async function navigation(host, rpc, workspace, draft) {
  const boot = host.boot();
  async function bundle(name) {
    const { src } = boot.find(row => row.kind === 'script-preload' && row.src.includes(`@deepseek-ai/${name}/client.js`));
    const response = await host.fetch(new Request(new URL(src, 'dsh-app://app/')));
    assert.equal(response.status, 200);
    return response.text();
  }
  const workspaceClient = await bundle('dsh-client-ui-workspace');
  const controller = await bundle('dsh-api-session-controller');
  const create = controller.match(/async create\(opts=\{\}\)\{const shared=.*?(?=async fork\(opts\))/su)[0];
  const manager = runInNewContext(`({${create}})`, { workspaceAttachSessionId: () => undefined });
  manager.recordMutation = () => {};
  manager.remote = { session: { create: request => rpc('session/create', request) } };
  const connect = workspaceClient.match(/connectWorkspace\(workspaceId,options=.*?(?=async forkSession\()/su)[0];
  const restore = workspaceClient.match(/async restoreSelection\(workspaces,sessions\).*?(?=async initializeDefaultWorkspace\()/su)[0];
  const Navigation = runInNewContext(`(class {${connect}${restore}})`, {
    AbortSignal, recentWorkspace: () => workspace.workspaceId, sessionCreateErrorOf: error => error,
    readWorkspacePins: () => ({ standaloneIds: new Set() }),
  });
  const workspaces = { items: [workspace], archivedSessionIds: [] };
  const sessions = { ids: [draft.id], byId: { [draft.id]: draft } };
  const ui = Object.assign(new Navigation(), {
    ctx: { layout: { beginNavigation: () => new AbortController().signal } }, lifetime: new AbortController(),
    connecting: new Map(), workspaces: { list: { getSnapshot: () => workspaces } },
    sessions: { list: { getSnapshot: () => sessions }, refreshProjections: async () => {},
      async create(request) {
        const result = await manager.create(request);
        if (!result.ok) throw Object.assign(new Error(result.error.code), { rpcError: result.error });
        return result.value.sessionId;
      } },
    replaceMain(id) { this.selected = id; },
  });
  return {
    async restore(saved) {
      ui.selection = { getSnapshot: () => saved };
      ui.selected = undefined;
      await ui.restoreSelection(workspaces, sessions);
      return ui.selected;
    },
    async start() { await ui.openWorkspace(workspace.workspaceId); return ui.selected; },
    async overlap() {
      const requests = [];
      const create = ui.sessions.create;
      ui.sessions.create = request => { requests.push(request); return create(request); };
      try { await Promise.all([this.restore({}), this.start()]); }
      finally { ui.sessions.create = create; }
      return { requests, selected: ui.selected };
    },
  };
}

test('project permission survives startup fallback and missing presets; only explicit New resets a blank', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'workpai-blank-')));
  let host;
  t.after(async () => {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, { HOME: root, USERPROFILE: root, WORKPAI_DATA_DIR: root });
  const { createHost } = await import('./host.mjs');
  const store = new Map();
  host = await createHost({ dataRoot: join(root, 'host'), desktopPath: root, credentialCrypto: {
    encrypt(value) { const id = randomUUID(); store.set(id, value); return id; }, decrypt: id => store.get(id),
  } });
  async function api(path, body, method = body ? 'POST' : 'GET') {
    const response = await host.fetch(new Request('dsh-app://app/api/' + path, { method,
      headers: { 'content-type': 'application/json', 'x-workpai-worker': '1' }, body: JSON.stringify(body) }));
    assert.equal(response.status, 200, path);
    return response.json();
  }
  const rpc = async (method, request) => (await api(method, {
    type: 'client-request', method, rpcId: randomUUID(), payload: { args: { request } },
  })).result;
  async function project(title) {
    const path = join(root, title);
    await mkdir(path);
    const { workspace } = (await rpc('workspace/create', { path, title, note: 'Test' })).value;
    const { sessionId } = (await rpc('session/create', { workspaceId: workspace.workspaceId })).value;
    workspace.sessionIds.push(sessionId);
    return workspace;
  }
  const work = await project('first');
  const [id] = work.sessionIds;
  const [other] = (await project('second')).sessionIds;
  const set = (id, access) => api(`worker/conversations/${id}/workpai-project-worker`, { access }, 'PATCH');
  const permission = async id => (await api('worker?conversationId=' + id)).projectWorker.access;
  const draft = { id, cwd: work.path, blank: true, projectionValues: { agentPreset: 'workpai-coordinator' } };
  const nav = await navigation(host, rpc, work, draft);
  await set(id, 'read-only');
  await set(other, 'workspace-write');
  assert.equal(await permission(id), 'read-only');
  for (const [saved, preset] of [[{}, 'workpai-coordinator'], [{ sessionId: id }, undefined],
    [{ sessionId: id }, 'unavailable-preset'], [{ sessionId: id }, 'workpai-coordinator']]) {
    draft.projectionValues.agentPreset = preset;
    assert.equal(await nav.restore(saved), id);
    assert.equal(await permission(id), 'read-only');
  }
  assert.equal(await nav.start(), id);
  assert.equal(await permission(id), 'workspace-write');
  await set(id, 'full-access');
  await set(other, 'read-only');
  assert.equal((await nav.overlap()).selected, id);
  assert.equal(await permission(id), 'read-only');
  draft.blank = false;
  const { requests, selected } = await nav.overlap();
  assert.equal(requests.length, 1, 'without a blank, startup and New share one creation');
  assert.notEqual(selected, id);
  assert.equal(await permission(selected), 'read-only');
});
