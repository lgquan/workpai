import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Script } from 'node:vm';
import { Session } from '@deepseek-ai/dsh-session';
import { appendFileChanges, createExternalFileRecorder, fileChangesEvent, serveFileChanges } from './file-changes.mjs';
import { adaptFileChangesClient } from './file-changes-client.mjs';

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
    files: [{ path: 'edited.txt', display: 'edited.txt', added: 2, deleted: 1 }], total: 1, added: 2, deleted: 1,
  });
  const session = Session.create('file-changes-test');
  const seq = appendFileChanges(session, 4, changes);
  appendFileChanges(session, 4, changes, { announce: false, reportId: 'group-delivery' });
  const announced = session.snapshotEvents().find(event => event.type === 'workspace/changes');
  const ctx = { sessions: { get: id => id === session.id ? session : undefined } };
  function get(kind, target, index) {
    const url = new URL(`http://localhost/api/changes.${kind}?sessionId=${session.id}&seq=${target}&index=${index}`);
    return serveFileChanges(ctx, new Request(url), url.pathname, url.searchParams);
  }
  const summary = await get('summary', announced.seq, 0);
  assert.deepEqual(await summary.json(), { turn: 4, ...changes.summary });
  const diff = await (await get('diff', seq, 0)).json();
  assert.deepEqual(diff.hunks[0].lines, [' keep', '-old', '+new', '+extra']);
  assert.equal(session.snapshotEvents().filter(event => event.type === fileChangesEvent).length, 2);
  assert.equal((await get('diff', seq, 8)).status, 404);
});

test('adapts the installed DSH card once for native turn tails and group deliveries', async () => {
  const source = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-deliverables/client')), 'utf8');
  const schedules = await readFile(new URL(import.meta.resolve('@deepseek-ai/dsh-client-ui-schedule/client')), 'utf8');
  const result = adaptFileChangesClient('@deepseek-ai/dsh-client-ui-deliverables/client.js')(schedules + '\n' + source);
  assert.doesNotThrow(() => new Script(result));
  assert.ok(result.startsWith(schedules));
  assert.match(result, /registerDeliverables\(`workpai\.worker\.changed-files`/u);
  assert.match(result, /function ReviewTab\(\{useTabInfo,sessionId:sidebarSessionId,/u);
  assert.match(result, /const\{seq,sessionId\}=coordinates;.*?changesSummaryUrl\(sessionId,seq\)/u);
});
