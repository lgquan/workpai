import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToHost } from 'node:timers/promises';
import { z } from 'zod';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import type { WorkerUsage } from './worker/usage.js';
import type { openWorkerState } from './worker/worker-state.js';

export interface UsageReceipt {
  requestId: string;
  startedAt: string | number | Date;
  usage?: WorkerUsage;
  success?: boolean;
}
interface UsageEvent {
  type: string;
  time?: number;
  data: {
    usage?: WorkerUsage;
    stream?: { time?: number; chunk?: { type: string; usage?: WorkerUsage } }[];
    turn?: number;
    step?: number;
  };
}
type WorkerJournal = Pick<Awaited<ReturnType<typeof openWorkerState>>, 'usageHistory'>;
interface RouterJournal {
  usageHistory(signal: AbortSignal): AsyncIterable<{ id: string; events: Iterable<UsageEvent> }>;
}

// Old Worker metrics store untyped request arrays. A valid request with incomplete counts still counts once.
function isReceipt(value: unknown): value is UsageReceipt {
  return !!value && typeof value === 'object' && 'requestId' in value && typeof value.requestId === 'string'
    && 'startedAt' in value && (typeof value.startedAt === 'string' || typeof value.startedAt === 'number');
}

function dayKey(date: Date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function firstDay(today: Date) {
  const monday = new Date(today);
  monday.setDate(today.getDate() - (today.getDay() + 6) % 7 - 52 * 7);
  return dayKey(monday);
}

function tokenCount(usage: WorkerUsage | undefined, separateCache: boolean) {
  if (!usage) return null;
  const counts = [usage.inputTokens, usage.outputTokens];
  if (separateCache) counts.push(usage.cacheReadTokens ?? 0, usage.cacheWriteTokens ?? 0);
  if (!counts.every((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) return null;
  const total = counts.reduce((sum, value) => sum + value, 0);
  return Number.isSafeInteger(total) ? total : null;
}

// The DSH waterfall wraps one adapter dispatch. Only its last usage chunk is cumulative.
export function observeModelUsage(record: (receipt: UsageReceipt, separateCache: boolean) => void) {
  return async function* (options: Pick<GenerateOptions, 'signal'>, next: () => AsyncIterable<StreamChunk> | Iterable<StreamChunk>) {
    const startedAt = Date.now();
    let usage;
    let success = false;
    let observed = false;
    const cancelled = options.signal?.aborted;
    try {
      for await (const chunk of next()) {
        observed = true;
        if (chunk.type === 'usage') usage = chunk.usage;
        if (chunk.type === 'finish') success = !['aborted', 'error'].includes(chunk.reason.kind);
        yield chunk;
      }
    } finally {
      if (observed && !cancelled) record({ requestId: randomUUID(), startedAt, usage, success }, true);
    }
  };
}

// Historical DSH logs can contain both an attempt and a settlement for one step.
function* marinaReceipts(id: string, events: Iterable<UsageEvent>, cutoff: number) {
  let attempt = 0;
  let pending: UsageReceipt | undefined;
  for (const { type, time, data } of events) {
    if (type === 'llm/retry-started') attempt++;
    if (type !== 'assistant/message' && type !== 'assistant/attempt') continue;
    const usage = data.usage ?? data.stream?.findLast(item => item.chunk?.type === 'usage')?.chunk?.usage;
    const startedAt = data.stream?.[0]?.time ?? time;
    if (!usage || startedAt == null || !(startedAt < cutoff)) continue;
    const requestId = `${id}/${data.turn}/${data.step}/${attempt}`;
    if (pending && pending.requestId !== requestId) yield pending;
    pending = { requestId, startedAt, usage, success: type === 'assistant/message' };
  }
  if (pending) yield pending;
}

export function openDailyUsage(dataRoot: string, warn: (error: unknown) => void) {
  let connection: DatabaseSync | undefined;
  let closed = false;
  const controller = new AbortController();
  let backfill: Promise<void> | undefined;
  let failure = false;
  function reportFailure(error: unknown) {
    if (!failure && !closed) warn(error);
    failure = true;
  }
  try {
    const db = connection = new DatabaseSync(join(dataRoot, 'usage.sqlite'), { timeout: 100 });
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS tracking (id INTEGER PRIMARY KEY CHECK(id = 1), since INTEGER, position INTEGER, done INTEGER);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, day TEXT NOT NULL, tokens INTEGER, success INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS receipt_day ON receipts(day);
      CREATE TABLE IF NOT EXISTS daily (day TEXT PRIMARY KEY, requests INTEGER, tokens INTEGER, known INTEGER, successes INTEGER);
      CREATE TRIGGER IF NOT EXISTS add_receipt AFTER INSERT ON receipts BEGIN
        INSERT INTO daily VALUES (new.day, 1, coalesce(new.tokens, 0), new.tokens IS NOT NULL, new.success)
        ON CONFLICT(day) DO UPDATE SET requests=requests+1, tokens=tokens+excluded.tokens,
          known=known+excluded.known, successes=successes+excluded.successes;
      END;
      CREATE TRIGGER IF NOT EXISTS complete_receipt AFTER UPDATE ON receipts BEGIN
        UPDATE daily SET tokens=tokens+coalesce(new.tokens, 0)-coalesce(old.tokens, 0),
          known=known+(new.tokens IS NOT NULL)-(old.tokens IS NOT NULL), successes=successes+new.success-old.success
          WHERE day=old.day;
      END;
    `);
    db.prepare('INSERT OR IGNORE INTO tracking VALUES (1, ?, 0, 0)').run(Date.now());
    const tracking = z.object({ done: z.number(), since: z.number(), position: z.number() })
      .parse(db.prepare('SELECT * FROM tracking').get());
    const write = db.prepare(`INSERT INTO receipts VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET tokens=coalesce(excluded.tokens, tokens), success=max(success, excluded.success)
      WHERE (tokens IS NULL AND excluded.tokens IS NOT NULL) OR excluded.success>success`);
    const read = db.prepare('SELECT * FROM daily WHERE day BETWEEN ? AND ? ORDER BY day');
    let oldest = '';
    function prune(today: Date) {
      const start = firstDay(today);
      if (start === oldest) return;
      db.prepare('DELETE FROM receipts WHERE day < ?').run(start);
      db.prepare('DELETE FROM daily WHERE day < ?').run(start);
      oldest = start;
    }
    prune(new Date());
    function insert({ requestId, startedAt, usage, success }: UsageReceipt, separateCache: boolean) {
      const date = new Date(startedAt);
      if (typeof requestId !== 'string' || !requestId || !Number.isFinite(date.getTime())) return;
      const day = dayKey(date);
      if (day < oldest) return;
      write.run(requestId, day, tokenCount(usage, separateCache), Number(Boolean(success ?? usage?.complete)));
    }
    function record(receipt: UsageReceipt, separateCache = false) {
      if (closed) return;
      try {
        prune(new Date());
        insert(receipt, separateCache);
      } catch (error) { reportFailure(error); }
    }
    // Keep transactions short even for a single long-running conversation. Never yield with a write lock.
    async function importBatch(samples: Iterable<UsageReceipt>, separateCache: boolean) {
      let batchSize = 0;
      try {
        for (const sample of samples) {
          if (closed) return;
          if (!db.isTransaction) db.exec('BEGIN IMMEDIATE');
          insert(sample, separateCache);
          if (++batchSize === 250) {
            db.exec('COMMIT');
            batchSize = 0;
            await yieldToHost();
          }
        }
        if (db.isTransaction) db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    }
    async function importHistory(workers: WorkerJournal, router: RouterJournal) {
      if (tracking.done) return;
      await yieldToHost();
      while (!closed) {
        const rows = workers.usageHistory(tracking.position);
        if (!rows.length) break;
        const samples = rows.flatMap(row => row.turns.flatMap(turn => (turn.requests ?? []).filter(isReceipt)));
        await importBatch(samples, false);
        if (closed) return;
        tracking.position = rows[rows.length - 1].position;
        db.prepare('UPDATE tracking SET position=?').run(tracking.position);
        await yieldToHost();
      }
      if (closed) return;
      for await (const { id, events } of router.usageHistory(controller.signal)) {
        if (closed) return;
        await importBatch(marinaReceipts(id, events, tracking.since), true);
        await yieldToHost();
      }
      if (!closed) {
        db.exec('UPDATE tracking SET done=1');
        tracking.done = 1;
      }
    }
    return {
      record,
      start(workers: WorkerJournal, router: RouterJournal) {
        backfill ??= importHistory(workers, router).catch(reportFailure);
        return backfill;
      },
      response() {
        try {
          const today = new Date();
          const days = read.all(firstDay(today), dayKey(today));
          return Response.json({ days, since: dayKey(new Date(tracking.since)), partial: failure || !tracking.done },
            { headers: { 'cache-control': 'no-store' } });
        } catch (error) {
          reportFailure(error);
          return new Response(null, { status: 503 });
        }
      },
      async close() {
        closed = true;
        controller.abort();
        await backfill;
        db.close();
      },
    };
  } catch (error) {
    connection?.close();
    reportFailure(error);
  }
}
