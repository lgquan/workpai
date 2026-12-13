import { appendFile, mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { arch, platform, release } from 'node:os';
import { zipSync, strToU8 } from 'fflate';
import { z } from 'zod';

const logDirectory = 'logs';
const maxFileBytes = 5 * 1024 * 1024;
const maxTotalBytes = 100 * 1024 * 1024;
const retentionMs = 30 * 24 * 60 * 60_000;
const exportLimit = 100 * 1024 * 1024;
const appVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const eventCode = /^[a-z][a-z0-9_.-]{2,95}$/u;
const componentCode = /^[a-z][a-z0-9-]{1,31}$/u;
const categoryValues = ['app', 'feature', 'model', 'error'];
const categories = new Set(categoryValues);
const safeFields = new Set([
  'operationId', 'batchId', 'sessionId', 'workspaceId', 'category', 'stage', 'outcome', 'attempt', 'turnCount',
  'firstTurnId', 'lastTurnId', 'durationMs', 'modelProvider', 'model', 'modelRouteId', 'artifactId', 'errorName', 'errorCode',
  'errorCategory', 'httpStatus', 'sdkSubtype', 'sdkErrorCode', 'retryAt', 'startedAt', 'finishedAt',
  'appVersion', 'runtimeVersion', 'platform', 'loggerName', 'logSequence',
  'modelCalls', 'inputTokens', 'outputTokens',
]);
const stringFields = new Set([
  'operationId', 'batchId', 'sessionId', 'workspaceId', 'category', 'stage', 'outcome', 'firstTurnId', 'lastTurnId',
  'modelProvider', 'model', 'modelRouteId', 'artifactId', 'errorName', 'errorCode', 'errorCategory', 'sdkSubtype', 'sdkErrorCode',
  'retryAt', 'startedAt', 'finishedAt', 'appVersion', 'runtimeVersion', 'platform', 'loggerName', 'logSequence',
]);
const endpoint = z.strictObject({
  range: z.enum(['24h', '7d', '30d', 'all', 'custom']).default('24h'),
  from: z.string().datetime().optional(), to: z.string().datetime().optional(),
  categories: z.array(z.enum(categoryValues)).min(1).max(categoryValues.length).default(categoryValues),
  sessionFilter: z.array(z.string().min(1).max(512)).max(8).default([]),
  sessionIds: z.array(z.string().min(1).max(512)).max(8).default([]),
  includeConversation: z.boolean().default(false), includeTools: z.boolean().default(false),
});
const utcDay = value => new Date(value).toISOString().slice(0, 10).replaceAll('-', '');
const safeComponent = value => componentCode.test(value) ? value : 'host';
const safeEvent = value => eventCode.test(value) ? value : 'diagnostics.invalid-event';
const safeString = (value, limit = 512) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, limit) : undefined;

function timestampRange(input, now) {
  const end = input.range === 'custom' ? Date.parse(input.to) : now;
  const start = input.range === 'custom' ? Date.parse(input.from)
    : input.range === 'all' ? 0
      : now - ({ '24h': 24, '7d': 7 * 24, '30d': 30 * 24 }[input.range] * 60 * 60_000);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('invalid-range');
  return { start, end };
}

function sanitizeFields(fields = {}) {
  const result = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!safeFields.has(key)) continue;
    if (stringFields.has(key)) {
      if (['errorCode', 'sdkErrorCode'].includes(key) && (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,96}$/u.test(value))) continue;
      const clean = safeString(value, ['sessionId', 'workspaceId', 'firstTurnId', 'lastTurnId'].includes(key) ? 512 : 256);
      if (clean !== undefined) result[key] = clean;
    } else if (Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  if (!categories.has(result.category)) delete result.category;
  return result;
}

function matches(event, selection, range) {
  const at = Date.parse(event.timestamp);
  return Number.isFinite(at) && at >= range.start && at <= range.end
    && selection.categories.includes(event.category)
    && (!selection.sessionFilter.length || selection.sessionFilter.includes(event.sessionId));
}

function rangeFromRequest(input, now) {
  if (input.range === 'custom' && (!input.from || !input.to)) throw new Error('invalid-range');
  return timestampRange(input, now);
}

export function createDiagnostics(dataRoot, component, { now = Date.now, pid = process.pid, log = console,
  fileLimit = maxFileBytes, totalLimit = maxTotalBytes, ageLimit = retentionMs, exportSizeLimit = exportLimit } = {}) {
  const directory = join(dataRoot, logDirectory);
  const processComponent = safeComponent(component);
  const files = [];
  let sequence = 0;
  let currentPath;
  let currentBytes = 0;
  let pending = Promise.resolve();
  let lastPruned = 0;
  let closed = false;

  async function listFiles() {
    const entries = await readdir(directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const records = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^([a-z][a-z0-9-]{1,31})-\d+-\d{8}-\d{3}\.jsonl$/u.test(entry.name)) continue;
      const details = await stat(join(directory, entry.name)).catch(() => undefined);
      if (details?.isFile()) records.push({ path: join(directory, entry.name), name: entry.name, size: details.size, mtime: details.mtimeMs });
    }
    return records.sort((left, right) => left.mtime - right.mtime || left.name.localeCompare(right.name));
  }

  async function prune() {
    const records = await listFiles();
    const cutoff = now() - ageLimit;
    let bytes = records.reduce((total, record) => total + record.size, 0);
    for (const record of records) {
      if (record.path === currentPath) continue;
      if (record.mtime >= cutoff && bytes <= totalLimit) continue;
      await unlink(record.path).catch(() => {});
      bytes -= record.size;
    }
    lastPruned = now();
  }

  async function chooseFile(requiredBytes) {
    if (currentPath && !basename(currentPath).includes(`-${utcDay(now())}-`)) currentPath = undefined;
    if (currentPath && currentBytes + requiredBytes <= fileLimit) return;
    const date = utcDay(now());
    do {
      const name = `${processComponent}-${pid}-${date}-${String(sequence++).padStart(3, '0')}.jsonl`;
      currentPath = join(directory, name);
      currentBytes = await stat(currentPath).then(details => details.size).catch(() => 0);
    } while (currentBytes > 0 && currentBytes + requiredBytes > fileLimit);
  }

  async function append(record) {
    await mkdir(directory, { recursive: true });
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    await chooseFile(bytes);
    await appendFile(currentPath, line, { encoding: 'utf8' });
    currentBytes += bytes;
    if (now() - lastPruned > 60 * 60_000) await prune();
  }

  function write(level, event, fields = {}) {
    if (closed || !['debug', 'info', 'warn', 'error'].includes(level)) return Promise.resolve();
    const entry = { timestamp: new Date(now()).toISOString(), level, component: processComponent,
      event: safeEvent(event), ...sanitizeFields(fields) };
    pending = pending.then(() => append(entry)).catch(error => {
      log?.error?.('WorkPai diagnostics log write failed: %s', error?.code ?? error?.name ?? 'Error');
    });
    return pending;
  }

  async function readSelection(input) {
    const selection = endpoint.parse(input);
    const range = rangeFromRequest(selection, now());
    await pending;
    const records = await listFiles();
    const selected = [];
    let bytes = 0;
    for (const record of records) {
      if (record.mtime < range.start - 24 * 60 * 60_000 || record.mtime > range.end + 24 * 60 * 60_000) continue;
      const text = await readFile(record.path, 'utf8').catch(() => '');
      for (const line of text.split(/\r?\n/u)) {
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          if (!matches(event, selection, range)) continue;
          selected.push(event);
          bytes += Buffer.byteLength(line) + 1;
          if (bytes > exportSizeLimit) throw new Error('export-too-large');
        } catch (error) {
          if (error.message === 'export-too-large') throw error;
        }
      }
    }
    const earliest = selected[0]?.timestamp;
    const latest = selected.at(-1)?.timestamp;
    return { selection, range, events: selected, bytes, earliest, latest };
  }

  function archive(result, extra = []) {
    const generatedAt = new Date(now()).toISOString();
    const manifest = { formatVersion: 1, generatedAt, appVersion, platform: platform(), osRelease: release(),
      architecture: arch(), runtimeVersion: process.versions.electron ?? process.versions.node,
      range: { from: result.earliest, to: result.latest },
      categories: result.selection.categories, eventCount: result.events.length,
      includedSessionIds: result.selection.includeConversation ? result.selection.sessionIds : [],
      includesToolDetails: result.selection.includeTools };
    const content = { 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
      'logs/events.jsonl': strToU8(result.events.map(event => JSON.stringify(event)).join('\n') + (result.events.length ? '\n' : '')) };
    for (const file of extra) content[file.path] = strToU8(file.content);
    return zipSync(content, { level: 6 });
  }

  async function handleRequest(request, { listSessions, readSession } = {}) {
    const url = new URL(request.url);
    const prefix = '/api/workpai-diagnostics/';
    if (!url.pathname.startsWith(prefix)) return;
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site'
        || request.headers.get('x-workpai-diagnostics') !== '1') return new Response(null, { status: 403 });
    const action = url.pathname.slice(prefix.length);
    const input = await request.json().catch(() => undefined);
    try {
      if (action === 'sessions') {
        if (typeof listSessions !== 'function') return Response.json({ sessions: [] });
        return Response.json({ sessions: await listSessions(request.signal) }, { headers: { 'cache-control': 'no-store' } });
      }
      if (!['summary', 'preview', 'export'].includes(action)) return new Response(null, { status: 404 });
      const selection = endpoint.parse(input);
      const selected = await readSelection(selection);
      if (action === 'preview') {
        if (!selection.includeConversation || !selection.sessionIds.length || typeof readSession !== 'function') {
          return Response.json({ error: '请选择会话内容和目标会话后预览。' }, { status: 400 });
        }
        const rows = [];
        for (const sessionId of selection.sessionIds) {
          request.signal.throwIfAborted();
          const transcript = await readSession(sessionId, selected.range, { includeTools: selection.includeTools, signal: request.signal });
          for (const row of transcript) {
            rows.push({ sessionId, timestamp: row.timestamp, role: row.role,
              ...(row.text && { text: row.text.slice(0, 500) }),
              ...(row.tool && { tool: row.tool, target: row.target,
                arguments: JSON.stringify(row.arguments ?? null)?.slice(0, 500) }),
            });
            if (rows.length >= 30) break;
          }
          if (rows.length >= 30) break;
        }
        return Response.json({ rows, truncated: rows.length >= 30 }, { headers: { 'cache-control': 'no-store' } });
      }
      if (action === 'summary') {
        const counts = Object.fromEntries(categoryValues.map(category => [category,
          selected.events.filter(event => event.category === category).length]));
        return Response.json({ eventCount: selected.events.length, bytes: selected.bytes,
          actualFrom: selected.earliest ?? null, actualTo: selected.latest ?? null, counts },
        { headers: { 'cache-control': 'no-store' } });
      }
      const extra = [];
      if (selection.includeConversation) {
        if (typeof readSession !== 'function' || !selection.sessionIds.length) {
          return Response.json({ error: '请选择要附加的会话。' }, { status: 400 });
        }
        for (const sessionId of selection.sessionIds) {
          request.signal.throwIfAborted();
          const transcript = await readSession(sessionId, selected.range, { includeTools: selection.includeTools, signal: request.signal });
          const lines = [];
          let contentBytes = 0;
          for (const row of transcript) {
            const line = JSON.stringify(row);
            contentBytes += Buffer.byteLength(line) + 1;
            if (contentBytes + selected.bytes > exportSizeLimit) throw new Error('export-too-large');
            lines.push(line);
          }
          const content = lines.join('\n');
          extra.push({ path: `sessions/${encodeURIComponent(sessionId)}.jsonl`, content });
        }
      }
      const zip = archive(selected, extra);
      return new Response(zip, { headers: { 'content-type': 'application/zip',
        'content-disposition': `attachment; filename="workpai-diagnostics-${utcDay(now())}.zip"`, 'cache-control': 'no-store' } });
    } catch (error) {
      if (request.signal.aborted) return new Response(null, { status: 499 });
      if (error instanceof z.ZodError) return Response.json({ error: '请检查日志导出的筛选条件。' }, { status: 400 });
      if (error.message === 'invalid-range') return Response.json({ error: '请选择有效的日志时间范围。' }, { status: 400 });
      if (error.message === 'export-too-large') return Response.json({ error: '日志包超过 100 MiB，请缩小时间范围后重试。' }, { status: 413 });
      log?.error?.('WorkPai diagnostics export failed: %s', error?.code ?? error?.name ?? 'Error');
      return Response.json({ error: '无法生成诊断日志，请缩小范围后重试。' }, { status: 500 });
    }
  }

  return {
    write,
    flush: () => pending,
    async close() { closed = true; await pending; },
    handleRequest,
    async prune() { await pending; await prune(); },
  };
}

export const newOperationId = () => randomUUID();

export function connectCordisLogger(ctx, diagnostics) {
  return ctx.logger.exporter({
    export(message) {
      const error = message.args?.findLast?.(value => value instanceof Error);
      void diagnostics.write(message.type, `dsh.logger.${message.type}`, {
        category: message.type === 'error' || message.type === 'warn' ? 'error' : 'app',
          operationId: randomUUID(), loggerName: message.name, logSequence: message.sn,
          errorName: error?.name, errorCode: error?.code,
      });
    },
  });
}
