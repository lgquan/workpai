import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { Context } from '@deepseek-ai/cordis';
import { buildSessionHeader } from '@deepseek-ai/dsh-session';
import { createArchiveDeletion } from './delete.mjs';
import { executorSessionId, standardExecutorSessionId } from '../../src/official/executor-identity.mjs';

const sessionId = 'archive-test-session';
const executorId = executorSessionId(sessionId);
const standardId = standardExecutorSessionId(sessionId);

async function setup(t, { releaseIdleAgent, useJsonl = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'workpai-archive-test-'));
  const runtime = useJsonl ? new Context() : undefined;
  t.after(async () => {
    await runtime?.fiber.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const sessionDir = join(home, 'sessions', 'project', sessionId);
  const log = join(sessionDir, 'session.v4.jsonl.zstd');
  const oldLog = join(sessionDir, 'session.v3.jsonl.zstd');
  const staged = join(home, 'deleted-session-staging');
  const stagedDir = join(staged, createHash('sha256').update(sessionId, 'utf16le').digest('hex'));
  const stagedChild = stagedDir + '-executor';
  const stagedStandard = stagedDir + '-standard-executor';
  if (runtime) {
    // Load the same JSONL plugin as the installed DSH base profile.
    const fromDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'));
    const fromBase = createRequire(fromDsh.resolve('@deepseek-ai/dsh-base/package.json'));
    const jsonl = fromBase('@deepseek-ai/dsh-session-persistence-jsonl');
    await runtime.plugin(jsonl, { root: join(home, 'sessions') }).await();
  } else {
    await mkdir(sessionDir, { recursive: true });
    await writeFile(log, 'latest');
    await writeFile(oldLog, 'older');
  }

  const archive = new Set([sessionId]);
  const cache = new Set([sessionId]);
  const membership = new Set([sessionId]);
  const removed = [];
  const listeners = new Set();
  const conditions = { attached: false, worker: false, voice: false, dependent: false, corrupt: false };
  const child = { active: false, writer: false, voice: false, forged: false, orphan: false };
  const childDir = join(home, 'sessions', 'project', executorId);
  const childLog = join(childDir, 'session.v4.jsonl.zstd');
  const childOldLog = join(childDir, 'session.v3.jsonl.zstd');
  const standardDir = join(home, 'sessions', 'project', standardId);
  const standardLog = join(standardDir, 'session.v4.jsonl.zstd');
  const standard = { active: false, scheduled: false, dependent: false, forged: false };
  const directories = new Map([[sessionId, log], [executorId, childLog], [standardId, standardLog]]);
  const childHeaders = new Map();
  const workerDeletes = [];
  let tail = Promise.resolve();
  const writers = new Set();
  let beforeMove;
  let failArchiveWrite = false;
  const registry = {
    get archivedSessionIds() { return [...archive]; },
    list: () => [{ detachSession: id => membership.delete(id) }],
    unarchiveSession(id) {
      const operation = tail.then(async () => {
        if (!archive.has(id)) return;
        const results = await Promise.allSettled([...listeners].map(listener => listener({ sessionId: id })));
        const errors = results.filter(result => result.status === 'rejected');
        if (errors.length) throw new AggregateError(errors.map(result => result.reason));
        if (failArchiveWrite) {
          failArchiveWrite = false;
          throw new Error('simulated storage failure');
        }
        archive.delete(id);
      });
      tail = operation.catch(() => {});
      return operation;
    },
  };
  async function findLog(id) {
    const path = directories.get(id);
    return path && access(path).then(() => path, () => undefined);
  }
  const ctx = {
    workspaceRegistry: registry,
    sessionPersistence: runtime?.sessionPersistence ?? {
      async hasStoredJsonl(id) { return Boolean(await findLog(id)); },
      async stat(id) {
        if ((conditions.corrupt && id === sessionId) || (child.orphan && id === executorId)) return;
        const path = await findLog(id);
        if (!path) return;
        const header = childHeaders.get(id) ?? { id, ...(id !== sessionId && { parentSession: sessionId }) };
        if (id === executorId) Object.assign(header, { origin: 'subagent', isSeeded: child.forged });
        if (id === standardId) Object.assign(header, { agentPreset: standard.forged ? 'wrong' : 'standard', isSeeded: false });
        return { header, location: { kind: 'jsonl', path } };
      },
      async list() {
        const result = (await Promise.all([...directories.keys()].map(id => this.stat(id)))).filter(Boolean);
        if (conditions.dependent) result.push({ header: { parentSession: sessionId, origin: 'subagent' } });
        if (standard.dependent) result.push({ header: { parentSession: standardId, origin: 'subagent' } });
        return result;
      },
      async open(id, mode) {
        assert.equal(mode, 'write');
        if (writers.has(id) || (id === executorId && child.writer)) {
          throw Object.assign(new Error('simulated writer'), { name: 'SessionAlreadyOwnedError' });
        }
        writers.add(id);
        return { async close() { writers.delete(id); } };
      },
    },
    storageDomain: { get: () => ({ table: () => cache }) },
    emit: (_, id) => removed.push(id),
    async waterfall(...args) {
      if (args[1]?.sessionId === standardId && standard.scheduled) return [{ kind: 'schedule' }];
      if (writers.has(sessionId) && beforeMove) {
        const act = beforeMove;
        beforeMove = undefined;
        await act();
      }
      return args.at(-1)();
    },
    sessions: { get: id => (id === sessionId && conditions.attached) || (id === executorId && child.active)
      || (id === standardId && standard.active) },
    agents: { get: () => undefined },
    screenVoice: {
      get sessions() {
        if (conditions.voice) return new Map([[1, { info: { agentSessionId: sessionId } }]]);
        return child.voice ? new Map([[1, { info: { agentSessionId: executorId } }]]) : new Map();
      },
    },
    logger: { warn() {} },
    on(_, listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const workers = {
    hasPendingConversationWork: () => conditions.worker,
    async deleteConversation(id) { workerDeletes.push(id); },
  };
  const release = releaseIdleAgent && (id => releaseIdleAgent(id, conditions));
  let deletion = createArchiveDeletion(ctx, home, workers, undefined, release);
  t.after(() => deletion.close());
  function call(id = sessionId, method = 'DELETE') {
    const url = new URL(`/api/session-archive/${encodeURIComponent(id)}`, 'http://127.0.0.1');
    return deletion.handle(new Request(url, { method }), url.pathname);
  }
  return { archive, cache, membership, removed, conditions, registry, call, deletion, sessionDir, oldLog, log, staged, stagedDir, workerDeletes,
    persistence: ctx.sessionPersistence,
    child, childDir, childLog, childOldLog, stagedChild, standard, standardDir, standardLog, stagedStandard,
    async addExecutor() {
      await mkdir(childDir, { recursive: true });
      await writeFile(childLog, 'child');
      await writeFile(childOldLog, 'old child generation');
      cache.add(executorId);
      membership.add(executorId);
    },
    async addStandard() {
      await mkdir(standardDir, { recursive: true });
      await writeFile(standardLog, 'Standard executor');
      cache.add(standardId);
      membership.add(standardId);
    },
    async addChild(id, parentSession, origin = 'subagent') {
      const dir = join(home, 'sessions', 'project', id);
      const path = join(dir, 'session.v4.jsonl.zstd');
      await mkdir(dir);
      await writeFile(path, 'child data');
      directories.set(id, path);
      childHeaders.set(id, { id, parentSession, ...(origin && { origin }), isSeeded: true });
      cache.add(id);
      membership.add(id);
      return path;
    },
    beforeMove(action) { beforeMove = action; },
    async restartDeletion() {
      await deletion.close();
      deletion = createArchiveDeletion(ctx, home, workers, undefined, release);
      await deletion.recover();
      await deletion.repairExecutorArchives();
    },
    failNextArchiveWrite() { failArchiveWrite = true; } };
}

async function storeLog(persistence, id, meta) {
  const writer = await persistence.create(buildSessionHeader(id, meta));
  try {
    await writer.flush();
  } finally {
    await writer.close();
  }
  return (await persistence.stat(id)).location.path;
}

test('deletes an archived DSH JSONL session without optional executor logs', async t => {
  const { persistence, call, archive } = await setup(t, { useJsonl: true });
  const path = await storeLog(persistence, sessionId);
  const response = await call();
  assert.equal(response.status, 204, await response.text());
  assert.equal(archive.size, 0);
  await assert.rejects(access(path), { code: 'ENOENT' });
});

test('preserves both DSH JSONL files when the executor header is unreadable', async t => {
  const { persistence, call, archive, workerDeletes } = await setup(t, { useJsonl: true });
  const parent = await storeLog(persistence, sessionId);
  const child = await storeLog(persistence, executorId, { parentSession: sessionId, origin: 'subagent' });
  await writeFile(child, zstdCompressSync(Buffer.from('invalid header\n')));
  assert.equal(await persistence.stat(executorId), undefined);
  const response = await call();
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /无法验证此会话的日志/u);
  assert(archive.has(sessionId));
  assert.deepEqual(workerDeletes, []);
  await access(parent);
  await access(child);
});

test('keeps the archive and main log when a missing executor log cannot be confirmed', async t => {
  const { persistence, call, archive, log, workerDeletes } = await setup(t);
  for (const probe of [undefined, async () => undefined]) {
    persistence.hasStoredJsonl = probe;
    const response = await call();
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /无法验证此会话的日志/u);
    assert(archive.has(sessionId));
    await access(log);
    assert.deepEqual(workerDeletes, []);
  }
});

test('deletes all log generations and associated indexes only after confirming archived state', async t => {
  const fixture = await setup(t);
  assert.equal((await fixture.call(sessionId, 'GET')).status, 405);
  assert.equal((await fixture.call('unarchived')).status, 409);
  await access(fixture.log);
  assert.equal((await fixture.call()).status, 204);
  await assert.rejects(access(fixture.log), { code: 'ENOENT' });
  await assert.rejects(access(fixture.oldLog), { code: 'ENOENT' });
  await assert.rejects(access(fixture.stagedDir), { code: 'ENOENT' });
  assert.equal(fixture.archive.size + fixture.cache.size + fixture.membership.size, 0);
  assert.deepEqual(fixture.removed, [sessionId]);
});

test('keeps conversations with active apps, dependent histories or unverifiable logs', async t => {
  const { conditions, call, archive, log } = await setup(t);
  for (const condition of Object.keys(conditions)) {
    conditions[condition] = true;
    assert.equal((await call()).status, 409, condition);
    await access(log);
    assert(archive.has(sessionId), condition);
    conditions[condition] = false;
  }
});

test('releases only a verified archived idle session before acquiring its log writer', async t => {
  const released = [];
  let canRelease = false;
  const { conditions, call, archive, log } = await setup(t, {
    releaseIdleAgent(id, state) {
      released.push(id);
      if (canRelease && id === sessionId) state.attached = false;
    },
  });
  conditions.attached = true;
  for (const condition of ['worker', 'voice', 'corrupt']) {
    conditions[condition] = true;
    assert.equal((await call()).status, 409, condition);
    assert.deepEqual(released, []);
    conditions[condition] = false;
  }
  assert.equal((await call()).status, 409);
  assert(released.includes(sessionId));
  await access(log);
  assert(archive.has(sessionId));

  canRelease = true;
  assert.equal((await call()).status, 204);
  await assert.rejects(access(log), { code: 'ENOENT' });
  assert(!archive.has(sessionId));
});

test('an earlier restoration wins over a confirmed delete', async t => {
  const { call, registry, log } = await setup(t);
  const restore = registry.unarchiveSession(sessionId);
  assert.equal((await call()).status, 409);
  await restore;
  await access(log);
});

test('clears an archived placeholder whose log is already missing', async t => {
  const fixture = await setup(t);
  await rm(fixture.sessionDir, { recursive: true });
  assert.equal((await fixture.call()).status, 204);
  assert.equal(fixture.archive.size + fixture.cache.size + fixture.membership.size, 0);
});

test('resumes interrupted deletes and prevents restoration of staged history', async t => {
  const fixture = await setup(t);
  fixture.failNextArchiveWrite();
  assert.equal((await fixture.call()).status, 500);
  await access(fixture.stagedDir);
  assert(fixture.archive.has(sessionId));
  await assert.rejects(fixture.registry.unarchiveSession(sessionId), AggregateError);
  assert.equal((await fixture.call()).status, 204);
  await assert.rejects(access(fixture.stagedDir), { code: 'ENOENT' });
});

test('startup cleans an interrupted deletion after the log directory was moved', async t => {
  const fixture = await setup(t);
  await mkdir(fixture.staged);
  await rename(fixture.sessionDir, fixture.stagedDir);
  await fixture.deletion.recover();
  await assert.rejects(access(fixture.stagedDir), { code: 'ENOENT' });
  assert.equal(fixture.archive.size + fixture.cache.size + fixture.membership.size, 0);
});

test('cascades only the deterministic executor child and removes its indexes', async t => {
  const fixture = await setup(t);
  await fixture.addExecutor();
  fixture.archive.add(executorId);
  assert.equal((await fixture.call(executorId)).status, 409);
  fixture.archive.delete(executorId);
  assert.equal((await fixture.call()).status, 204);
  for (const path of [fixture.log, fixture.childLog, fixture.childOldLog, fixture.stagedDir, fixture.stagedChild]) {
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
  assert.equal(fixture.archive.size + fixture.cache.size + fixture.membership.size, 0);
  assert.deepEqual(fixture.removed, [executorId, sessionId]);
});

test('startup clears the stray archive flag of an owned Standard executor while keeping both histories', async t => {
  const fixture = await setup(t);
  await fixture.addStandard();
  fixture.archive.delete(sessionId);
  fixture.archive.add(standardId);
  const missing = 'unrelated-archive';
  fixture.archive.add(missing);
  await fixture.restartDeletion();
  assert.deepEqual([...fixture.archive], [missing]);
  await access(fixture.log);
  await access(fixture.standardLog);
  assert.deepEqual(fixture.workerDeletes, []);
});

test('leaves both histories intact on an unrelated, active or unverifiable child', async t => {
  const fixture = await setup(t);
  await fixture.addExecutor();
  fixture.conditions.dependent = true;
  assert.equal((await fixture.call()).status, 409);
  fixture.conditions.dependent = false;
  for (const condition of ['active', 'writer', 'voice', 'forged', 'orphan']) {
    fixture.child[condition] = true;
    assert.equal((await fixture.call()).status, 409, condition);
    await access(fixture.log);
    await access(fixture.childLog);
    await assert.rejects(access(fixture.stagedChild), { code: 'ENOENT' });
    assert(fixture.archive.has(sessionId), condition);
    fixture.child[condition] = false;
  }
  assert.equal((await fixture.call()).status, 204);
});

test('recovery finishes a deletion interrupted between moving the executor and parent', async t => {
  const fixture = await setup(t);
  await fixture.addExecutor();
  await mkdir(fixture.staged);
  await rename(fixture.childDir, fixture.stagedChild);
  await fixture.deletion.recover();
  await assert.rejects(access(fixture.log), { code: 'ENOENT' });
  await assert.rejects(access(fixture.stagedChild), { code: 'ENOENT' });
  assert.equal(fixture.archive.size + fixture.cache.size + fixture.membership.size, 0);
});

test('archives and purges both executor histories after recovering a partially staged Standard companion', async t => {
  const fixture = await setup(t);
  await fixture.addExecutor();
  await fixture.addStandard();
  fixture.archive.add(standardId);
  assert.equal((await fixture.call(standardId)).status, 409);
  fixture.archive.delete(standardId);
  await mkdir(fixture.staged);
  await rename(fixture.standardDir, fixture.stagedStandard);
  await fixture.deletion.recover();
  for (const path of [fixture.log, fixture.childLog, fixture.standardLog, fixture.stagedDir, fixture.stagedChild, fixture.stagedStandard]) {
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
  assert.equal(fixture.archive.size + fixture.cache.size + fixture.membership.size, 0);
  assert.deepEqual(fixture.removed, [executorId, standardId, sessionId]);
});

test('cascades the complete owned subagent tree and worker records across an archive write retry', async t => {
  const fixture = await setup(t);
  await fixture.addStandard();
  const first = await fixture.addChild('first-child', sessionId);
  const nested = await fixture.addChild('nested-child', 'first-child');
  const executorChild = await fixture.addChild('executor-child', standardId);
  const fork = await fixture.addChild('independent-fork', sessionId, false);
  const unrelated = await fixture.addChild('other-child', 'other-session');
  fixture.archive.add('nested-child');
  fixture.failNextArchiveWrite();
  assert.equal((await fixture.call()).status, 500);
  assert.ok(fixture.archive.has(sessionId));
  await fixture.restartDeletion();
  for (const path of [first, nested, executorChild, fixture.standardLog, fixture.log]) {
    await assert.rejects(access(path), { code: 'ENOENT' });
  }
  await access(fork);
  await access(unrelated);
  assert.deepEqual([...fixture.archive], []);
  assert.deepEqual(fixture.workerDeletes, [sessionId, sessionId]);
});

test('leaves linked histories when the ordinary executor is scheduled, active, unverifiable or has native descendants', async t => {
  const fixture = await setup(t);
  await fixture.addExecutor();
  await fixture.addStandard();
  for (const condition of Object.keys(fixture.standard)) {
    fixture.standard[condition] = true;
    assert.equal((await fixture.call()).status, 409, condition);
    await access(fixture.log);
    await access(fixture.childLog);
    await access(fixture.standardLog);
    assert(fixture.archive.has(sessionId), condition);
    fixture.standard[condition] = false;
  }
  assert.equal((await fixture.call()).status, 204);
});

test('rolls back the child move if staging the parent fails', async t => {
  const fixture = await setup(t);
  await fixture.addExecutor();
  await fixture.addStandard();
  const displacedParent = fixture.sessionDir + '-displaced';
  fixture.beforeMove(() => rename(fixture.sessionDir, displacedParent));
  assert.equal((await fixture.call()).status, 500);
  await access(fixture.childLog);
  await access(fixture.standardLog);
  await assert.rejects(access(fixture.stagedChild), { code: 'ENOENT' });
  await assert.rejects(access(fixture.stagedStandard), { code: 'ENOENT' });
  assert(fixture.archive.has(sessionId));
  assert.deepEqual(fixture.removed, []);
  await rename(displacedParent, fixture.sessionDir);
  assert.equal((await fixture.call()).status, 204);
});
