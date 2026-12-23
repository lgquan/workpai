import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext, Script } from 'node:vm';
import { buildSessionHeader } from '@deepseek-ai/dsh-session';

import { createTestSession } from './test/session-fixture.mjs';
import { appendFileChanges, createExternalFileRecorder, fileChangesEvent, serveFileChanges } from './file-changes.mjs';
import { adaptFileChangesClient } from './file-changes-client.mjs';

const deliverables = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-deliverables/client')), 'utf8');
const adapt = adaptFileChangesClient('@deepseek-ai/dsh-client-ui-deliverables/client.js');

function loadCard() {
  // Expose the installed bundle's own response guards and components inside the test only.
  const source = adapt(deliverables).replace('return module.exports}', 'return {isChangesSummary,isChangesDiff,ReviewTab,Deliverables}}');
  let card;
  const jsx = (type, props) => ({ type, props });
  const react = { useState: value => [value], useMemo: fn => fn(), useEffect() {}, useCallback: fn => fn };
  const loader = {
    load({ factory }) {
      card = factory(name => name === 'react' ? react : { jsx, jsxs: jsx });
    },
  };
  runInNewContext(source, { window: { __ModuleLoader__: loader }, URLSearchParams });
  return card;
}

test('uses DSH snapshots for external edits and serves their recorded net changes and diffs', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'workpai-file-changes-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const edited = join(cwd, 'edited.txt');
  const unchanged = join(cwd, 'unchanged.txt');
  await writeFile(edited, 'keep\nold\n');
  await writeFile(unchanged, 'restore\n');
  const warnings = [];
  const recorder = createExternalFileRecorder({
    subprocess: { resolveExecutable: async () => { throw Error('test has no Git'); } },
    logger: { info() {}, warn(message) { warnings.push(message); } },
  });
  t.after(() => recorder.close());
  const run = recorder.begin(cwd);
  t.after(() => run.close());
  await run.beforeMutation(edited);
  await writeFile(edited, 'keep\nthrowaway\n');
  run.settledTool();
  await run.beforeMutation(edited);
  await writeFile(edited, 'keep\nnew\nextra\n');
  run.settledTool();
  await run.beforeMutation(unchanged);
  await writeFile(unchanged, 'reverted before settlement\n');
  await writeFile(unchanged, 'restore\n');
  run.settledTool();
  const changes = await run.finish(new AbortController().signal);
  assert.deepEqual(warnings, []);
  assert.deepEqual(changes.summary, {
    cwd, files: [{ path: 'edited.txt', display: 'edited.txt', added: 2, deleted: 1 }], total: 1, added: 2, deleted: 1,
  });
  const header = buildSessionHeader('file-changes-test', { cwd: join(cwd, 'original') });
  const session = createTestSession(header.id, [], header);
  const seq = appendFileChanges(session, 4, changes);
  const legacy = structuredClone(changes);
  delete legacy.summary.cwd;
  const oldSeq = appendFileChanges(session, 4, legacy, { announce: false, reportId: 'group-delivery' });
  const announced = session.snapshotEvents().find(event => event.type === 'workspace/changes');
  const ctx = { sessions: { get: id => id === session.id ? session : undefined } };
  function get(kind, target, index) {
    const url = new URL(`http://localhost/api/changes.${kind}?sessionId=${session.id}&seq=${target}&index=${index}`);
    return serveFileChanges(ctx, new Request(url), url.pathname, url.searchParams);
  }
  const { isChangesSummary, isChangesDiff } = loadCard();
  const summary = await (await get('summary', announced.seq, 0)).json();
  assert.deepEqual(summary, { turn: 4, ...changes.summary });
  assert.ok(isChangesSummary(summary));
  const oldSummary = await (await get('summary', oldSeq, 0)).json();
  assert.deepEqual(oldSummary, { ...summary, cwd: header.cwd });
  assert.ok(isChangesSummary(oldSummary));
  const diff = await (await get('diff', seq, 0)).json();
  assert.ok(isChangesDiff(diff));
  assert.deepEqual(diff.hunks[0].lines, [' keep', '-old', '+new', '+extra']);
  assert.equal(session.snapshotEvents().filter(event => event.type === fileChangesEvent).length, 2);
  assert.equal((await get('diff', seq, 8)).status, 404);
});

test('opens only recorded, in-workspace changes via the DSH desktop service after recorder disposal', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'workpai-file-open-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'changed.txt');
  await writeFile(path, 'saved');
  const header = buildSessionHeader('file-open-test', { cwd });
  const session = createTestSession(header.id, [], header);
  const files = [{ path: 'changed.txt' }, { path: '../outside.txt' }, { path: 'gone.txt' }];
  const legacy = appendFileChanges(session, 1, { summary: { files, total: files.length } });
  appendFileChanges(session, 2, { summary: { cwd, files, total: files.length } });
  const seq = session.snapshotEvents().findLast(event => event.type === 'workspace/changes').seq;
  const opened = [];
  const ctx = {
    sessions: { get: id => id === session.id ? session : undefined },
    workspaceFiles: {
      stat(scope, name) {
        assert.deepEqual(scope, { sessionId: session.id, workspaceRoot: cwd });
        assert.equal(name, 'changed.txt');
        return { absolutePath: path };
      },
    },
    desktopFiles: {
      hostDesktop: () => ({ available: true }),
      applications: file => { assert.deepEqual(file, { path }); return [{ id: 'editor' }]; },
      open: file => opened.push(file),
    },
  };
  function route(method, overrides, headers) {
    const url = new URL('http://localhost/api/changes.open');
    url.search = new URLSearchParams({ sessionId: session.id, seq, index: 0, ...overrides });
    return serveFileChanges(ctx, new Request(url, { method, headers }), url.pathname, url.searchParams);
  }
  assert.deepEqual(await (await route('GET')).json(), [{ id: 'editor' }]);
  assert.deepEqual(opened, []);
  assert.equal((await route('POST', { seq: legacy })).status, 204);
  assert.equal((await route('POST', { application: 'editor' })).status, 204);
  assert.equal((await route('POST', { action: 'reveal' })).status, 204);
  assert.equal((await route('POST', { action: 'unknown' })).status, 400);
  assert.equal((await route('POST', { index: 'bad' })).status, 400);
  for (const index of [1, 2, 3]) assert.equal((await route('POST', { index })).status, 404);
  assert.equal((await route('POST', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(await route('POST', { seq: 1000 }), undefined);
  assert.deepEqual(opened, [{ path }, { path, application: 'editor' }, { path, action: 'reveal' }]);
});

test('the installed DSH card keeps its native turn tail, worktree action and Claude review coordinates', async () => {
  const schedules = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-schedule/client')), 'utf8');
  const result = adapt(schedules + '\n' + deliverables);
  assert.doesNotThrow(() => new Script(result));
  assert.ok(result.startsWith(schedules));
  assert.ok(result.endsWith(deliverables.slice(deliverables.indexOf('return module.exports}'))));
  assert.equal((result.slice(schedules.length).match(/name:`conversation\.chat\.turnTail`/gu) ?? []).length, 1);
  const { Deliverables, ReviewTab } = loadCard();
  const sessionId = 'workpai-claude-test';
  const summary = { turn: 1, cwd: '/branch', files: [{ path: 'edited.txt', display: 'edited.txt' }] };
  const props = {
    useSessions: select => select({ byId: { project: { cwd: '/project' } }, projectionsBySession: {} }),
    useProjection: key => key === 'workPaiWorktreeDirectory' ? '/branch' : null,
    useChangesSummary: select => select({ [`api/changes.summary?sessionId=${sessionId}&seq=42`]: summary }),
    usePresentedHost: () => null, usePresentedOpen: () => ({}), renderSlot: name => name, t: key => key,
  };
  const tail = Deliverables({
    ...props, sessionId, useContextMenu: () => ({}), matched: { presented: [], changes: { seq: 42 } },
  });
  assert.equal(tail.props.children[0], 'workpai.worktree.changes-action');
  assert.equal(tail.props.children[1].props.changes.cwd, '/branch');
  const review = ReviewTab({
    ...props, sessionId: 'project', useStore: () => undefined,
    useTabInfo: () => ({ tab: { contentId: `dsh-resource://changes-review/session/${sessionId}/42/1`, navigation: {} } }),
    useChangesDiff: select => {
      assert.equal(select({ [`api/changes.diff?sessionId=${sessionId}&seq=42&index=0`]: 'diff' }), 'diff');
    },
  });
  assert.equal(review.props['data-review-state'], 'ready');
});
