import { appendFile, mkdir, readFile, readdir, stat, unlink } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { arch, platform, release } from 'node:os';
import { zipSync, strToU8 } from 'fflate';
import { z } from 'zod';

const logDirectory = 'logs';
const maxFileBytes = 5 * 1024 * 1024;
const maxTotalBytes = 100 * 1024 * 1024;
const retentionMs = 30 * 24 * 60 * 60_000;
const exportLimit = 100 * 1024 * 1024;
const appVersion = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
const eventCode = /^[a-z][a-z0-9_.-]{2,95}$/u;
const componentCode = /^[a-z][a-z0-9-]{1,31}$/u;
const categoryValues = ['app', 'feature', 'model', 'error'];
const categories = new Set(categoryValues);
const desktopTimingFields = [
  'frameAgeMs', 'captureMs', 'sampleIntervalMs', 'encodeMs', 'quotaWaitMs',
  'headersMs', 'firstContentMs', 'bodyCompleteMs', 'finishMs', 'validatedMs',
];
const safeFields = new Set([
  'operationId', 'batchId', 'sessionId', 'workspaceId', 'category', 'stage', 'outcome', 'attempt', 'turnCount',
  'firstTurnId', 'lastTurnId', 'durationMs', 'modelProvider', 'model', 'modelRouteId', 'artifactId', 'errorName', 'errorCode',
  'errorCategory', 'httpStatus', 'sdkSubtype', 'sdkErrorCode', 'retryAt', 'startedAt', 'finishedAt',
  'appVersion', 'runtimeVersion', 'platform', 'loggerName', 'logSequence',
  'modelCalls', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'audioTokens', 'imageTokens', 'reasoningTokens', 'monotonicMs',
  'requestedEffort', 'actualEffort', 'controlCount', 'targetCount', 'imageCount', 'goalVersion',
  'proposalId', 'observation', 'priorStep', 'previous', 'prerequisite', 'misses', 'samples', 'remainingInputs', 'remainingObservations',
  'sequenceIndex', 'visited', 'truncated',
  ...desktopTimingFields, 'imageBytes', 'requestBytes', 'streamed',
  'nativeDispatchMs', 'nativeCompleteMs', 'firstChangeMs', 'pointerArrived', 'localChanged', 'remoteChanged', 'surfaceChanged', 'focusChanged', 'caretChanged',
]);
// Validate the desktop-specific fields both on the channel and at the
// file boundary. In particular a rejection reason can be a provider error.
const desktopCodes = new Map([
  ['native', new Set(['expand', 'collapse', 'select', 'toggle', 'invoke', 'setValue'])],
  ['uiaKind', new Set(['tree', 'hit-test'])],
  ['reason', new Set(['authority', 'surface', 'focus', 'identity', 'condition', 'invalid', 'unsupported',
    'receipt', 'shadow', 'expired', 'rejected', 'dependency'])],
]);
const desktopCode = (key: string, value: unknown) => typeof value === 'string' && desktopCodes.get(key)?.has(value) ? value : undefined;
const proposalParent = (value: unknown) => typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value) ? value : undefined;
const stringFields = new Set([
  'operationId', 'batchId', 'sessionId', 'workspaceId', 'category', 'stage', 'outcome', 'firstTurnId', 'lastTurnId',
  'modelProvider', 'model', 'modelRouteId', 'artifactId', 'errorName', 'errorCode', 'errorCategory', 'sdkSubtype', 'sdkErrorCode',
  'retryAt', 'startedAt', 'finishedAt', 'appVersion', 'runtimeVersion', 'platform', 'loggerName', 'logSequence',
  'requestedEffort', 'actualEffort', 'proposalId', 'previous', 'prerequisite',
]);
const endpoint = z.strictObject({
  range: z.enum(['24h', '7d', '30d', 'all', 'custom']).default('24h'),
  from: z.string().datetime().optional(), to: z.string().datetime().optional(),
  categories: z.array(z.enum(categoryValues)).min(1).max(categoryValues.length).default(categoryValues),
  sessionFilter: z.array(z.string().min(1).max(512)).max(8).default([]),
  sessionIds: z.array(z.string().min(1).max(512)).max(8).default([]),
  includeConversation: z.boolean().default(false), includeTools: z.boolean().default(false),
});
const utcDay = (value: number) => new Date(value).toISOString().slice(0, 10).replaceAll('-', '');
const safeComponent = (value: string) => componentCode.test(value) ? value : 'host';
const safeEvent = (value: string) => eventCode.test(value) ? value : 'diagnostics.invalid-event';
const safeString = (value: unknown, limit = 512) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(0, limit) : undefined;

type Selection = z.infer<typeof endpoint>;
type Range = { start: number; end: number };
type Fields = Record<string, unknown>;
type Transcript = {
  timestamp: string | number; role: string; text?: string; tool?: string; target?: string; arguments?: unknown;
};
interface Sessions {
  listSessions?(signal: AbortSignal): Promise<unknown>;
  readSession?(id: string, range: Range, options: { includeTools: boolean; signal: AbortSignal }): Promise<Iterable<Transcript>>;
}
type Level = 'debug' | 'info' | 'warn' | 'error';
type LogMessage = { type: Level; name: string; sn: string | number; args?: unknown[] };
interface LogSink { write(level: Level, event: string, fields: Fields): unknown }
const eventShape = z.looseObject({ timestamp: z.string(), category: z.string(), sessionId: z.string().optional() });

// Keep original shell input in the conversation and omit it from shareable diagnostics.
function diagnosticRow(row: Transcript): Transcript {
  const args = row.arguments;
  if (!row.tool || !args || typeof args !== 'object' || !('command' in args)) return row;
  const { command: _command, ...rest } = args;
  return { ...row, arguments: Object.keys(rest).length ? rest : undefined };
}

function parseEvent(line: string): z.infer<typeof eventShape> {
  // Validate the line while preserving the original property order. The
  // diagnostic export is byte-for-byte derived from the stored JSONL, so
  // returning Zod's reconstructed object would reorder `category` ahead of
  // the metadata fields written by `createDiagnostics`.
  const parsed: unknown = JSON.parse(line);
  const result = eventShape.safeParse(parsed);
  if (!result.success) throw result.error;
  return parsed as z.infer<typeof eventShape>;
}

function timestampRange(input: Selection, now: number) {
  const end = input.range === 'custom' ? Date.parse(input.to ?? '') : now;
  const start = input.range === 'custom' ? Date.parse(input.from ?? '')
    : input.range === 'all' ? 0
      : now - ({ '24h': 24, '7d': 7 * 24, '30d': 30 * 24 }[input.range] * 60 * 60_000);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error('invalid-range');
  return { start, end };
}

function sanitizeFields(fields: Fields = {}) {
  const result: Fields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'parentProposalId' && proposalParent(value)) result[key] = value;
    if (desktopCode(key, value)) result[key] = value;
    if (!safeFields.has(key)) continue;
    if (stringFields.has(key)) {
      if (['errorCode', 'sdkErrorCode'].includes(key) && (typeof value !== 'string' || !/^[A-Za-z0-9_.-]{1,96}$/u.test(value))) continue;
      const clean = safeString(value, ['sessionId', 'workspaceId', 'firstTurnId', 'lastTurnId'].includes(key) ? 512 : 256);
      if (clean !== undefined) result[key] = clean;
    } else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  if (typeof result.category !== 'string' || !categories.has(result.category)) delete result.category;
  return result;
}

function matches(event: z.infer<typeof eventShape>, selection: Selection, range: Range) {
  const at = Date.parse(event.timestamp);
  return Number.isFinite(at) && at >= range.start && at <= range.end
    && selection.categories.includes(event.category)
    && (!selection.sessionFilter.length || selection.sessionFilter.includes(event.sessionId ?? ''));
}

function rangeFromRequest(input: Selection, now: number) {
  if (input.range === 'custom' && (!input.from || !input.to)) throw new Error('invalid-range');
  return timestampRange(input, now);
}

export function createDiagnostics(dataRoot: string, component: string, { now = Date.now, pid = process.pid, log = console,
  fileLimit = maxFileBytes, totalLimit = maxTotalBytes, ageLimit = retentionMs, exportSizeLimit = exportLimit } = {}) {
  const directory = join(dataRoot, logDirectory);
  const processComponent = safeComponent(component);
  let sequence = 0;
  let currentPath: string | undefined;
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

  async function chooseFile(requiredBytes: number) {
    if (currentPath && !basename(currentPath).includes(`-${utcDay(now())}-`)) currentPath = undefined;
    if (currentPath && currentBytes + requiredBytes <= fileLimit) return currentPath;
    const date = utcDay(now());
    do {
      const name = `${processComponent}-${pid}-${date}-${String(sequence++).padStart(3, '0')}.jsonl`;
      currentPath = join(directory, name);
      currentBytes = await stat(currentPath).then(details => details.size).catch(() => 0);
    } while (currentBytes > 0 && currentBytes + requiredBytes > fileLimit);
    return currentPath;
  }

  async function append(record: Fields) {
    await mkdir(directory, { recursive: true });
    const line = `${JSON.stringify(record)}\n`;
    const bytes = Buffer.byteLength(line);
    const file = await chooseFile(bytes);
    await appendFile(file, line, { encoding: 'utf8' });
    currentBytes += bytes;
    if (now() - lastPruned > 60 * 60_000) await prune();
  }

  function write(level: Level, event: string, fields: Fields = {}) {
    if (closed || !['debug', 'info', 'warn', 'error'].includes(level)) return Promise.resolve();
    const entry = { timestamp: new Date(now()).toISOString(), level, component: processComponent,
      event: safeEvent(event), ...sanitizeFields(fields) };
    pending = pending.then(() => append(entry)).catch(error => {
      log?.error?.('WorkPai diagnostics log write failed: %s', error instanceof Error ? ('code' in error ? error.code : error.name) : 'Error');
    });
    return pending;
  }

  async function readSelection(input: unknown) {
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
          const event = parseEvent(line);
          if (!matches(event, selection, range)) continue;
          selected.push(event);
          bytes += Buffer.byteLength(line) + 1;
          if (bytes > exportSizeLimit) throw new Error('export-too-large');
        } catch (error) {
          if (error instanceof Error && error.message === 'export-too-large') throw error;
        }
      }
    }
    const earliest = selected[0]?.timestamp;
    const latest = selected.at(-1)?.timestamp;
    return { selection, range, events: selected, bytes, earliest, latest };
  }

  function archive(result: Awaited<ReturnType<typeof readSelection>>, extra: { path: string; content: string }[] = []) {
    const generatedAt = new Date(now()).toISOString();
    const manifest = { formatVersion: 1, generatedAt, appVersion, platform: platform(), osRelease: release(),
      architecture: arch(), runtimeVersion: process.versions.electron ?? process.versions.node,
      range: { from: result.earliest, to: result.latest },
      categories: result.selection.categories, eventCount: result.events.length,
      includedSessionIds: result.selection.includeConversation ? result.selection.sessionIds : [],
      includesToolDetails: result.selection.includeTools };
    const content: Record<string, Uint8Array> = { 'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
      'logs/events.jsonl': strToU8(result.events.map(event => JSON.stringify(event)).join('\n') + (result.events.length ? '\n' : '')) };
    for (const file of extra) content[file.path] = strToU8(file.content);
    return zipSync(content, { level: 6 });
  }

  async function handleRequest(request: Request, { listSessions, readSession }: Sessions = {}) {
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
          for (const entry of transcript) {
            const row = diagnosticRow(entry);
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
            const line = JSON.stringify(diagnosticRow(row));
            contentBytes += Buffer.byteLength(line) + 1;
            if (contentBytes + selected.bytes > exportSizeLimit) throw new Error('export-too-large');
            lines.push(line);
          }
          const content = lines.join('\n');
          extra.push({ path: `sessions/${encodeURIComponent(sessionId)}.jsonl`, content });
        }
      }
      const zip = archive(selected, extra);
      return new Response(new Uint8Array(zip), { headers: { 'content-type': 'application/zip',
        'content-disposition': `attachment; filename="workpai-diagnostics-${utcDay(now())}.zip"`, 'cache-control': 'no-store' } });
    } catch (error) {
      if (request.signal.aborted) return new Response(null, { status: 499 });
      if (error instanceof z.ZodError) return Response.json({ error: '请检查日志导出的筛选条件。' }, { status: 400 });
      if (error instanceof Error && error.message === 'invalid-range') return Response.json({ error: '请选择有效的日志时间范围。' }, { status: 400 });
      if (error instanceof Error && error.message === 'export-too-large') return Response.json({ error: '日志包超过 100 MiB，请缩小时间范围后重试。' }, { status: 413 });
      log?.error?.('WorkPai diagnostics export failed: %s', error instanceof Error ? ('code' in error ? error.code : error.name) : 'Error');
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

export function connectDesktopDiagnostics(diagnostics: LogSink, detailed = process.env.WORKPAI_DESKTOP_TRACE === '1') {
  const trace = channel('workpai.marina.desktop');
  const actions = new Set(['click', 'clickAt', 'clickText', 'next', 'sequence', 'finish', 'askCount', 'point', 'pass', 'wait', 'auto']);
  const blocked = new Set(['foreground', 'window-changed', 'stale', 'expired', 'unclear', 'pending', 'count',
    'missing-frame', 'pass', 'click-mismatch', 'unmatched']);
  const stages = new Set(['connect', 'preview', 'preview-result', 'preview-missed', 'capture', 'frame', 'upload',
    'shortcut', 'prepare', 'authority', 'annotation',
    'resolution', 'evidence', 'watch', 'replan', 'blackboard', 'experience', 'goal-wait', 'prediction', 'coverage',
    'speech', 'transcribed', 'text', 'observe', 'proposal', 'dispatch', 'sent', 'early', 'recheck', 'blocked',
    'commit', 'progress', 'response', 'parse', 'audit', 'interrupt', 'utterance-start', 'utterance-end',
    'task-result', 'usage', 'yield', 'revoke', 'stop', 'segment', 'disconnect', 'receipt', 'request', 'stable', 'video',
    'first', 'retry', 'model-error', 'quota-wait', 'locate', 'uia', 'intent-input', 'intent-snapshot', 'intent-tail', 'intent-rewrite', 'intent-applied', 'intent-goal', 'goal-result']);
  const labels = new Set(['speech', 'observation', 'preview', 'move', 'click', 'double_click', 'right_click',
    'offered', 'picked', 'missed', 'ready', 'started', 'annotate', 'point', 'circle', 'box', 'label', 'clear',
    'full', 'crop', 'before', 'reference', 'detail', 'missing-receipt', 'quota-refresh', 'final-disputed',
    'audit-recheck', 'dependency', 'surface', 'focus', 'target', 'overlay', 'stable', 'uncertain-input',
    'scroll', 'mouse_down', 'mouse_up', 'drag', 'drag_path', 'key', 'hotkey', 'type', 'wait', 'observe', 'zoom',
    'ask', 'done', 'stop', 'paused', 'missing-frame', 'stale', 'invalid-proposal', 'invalid-region',
    'target-or-focus-changed', 'pending', 'unconfirmed-repeat', 'rejected-scroll', 'window-changed', 'timeout', 'interrupted',
    'invalid-size', 'invalid-json', 'invalid-shape', 'invalid-done', 'invalid-fields', 'invalid-evidence',
    'missing-field', 'invalid-schema', 'invalid-coordinate', 'invalid-control', 'invalid-prerequisite', 'invalid-combination', 'invalid-input',
    'invalid-expect', 'missing-kind', 'native-frame', 'pause', 'segment', 'audit', 'escape', 'takeover', 'activity', 'locked', 'unavailable',
    'local', 'native', 'audio', 'video', 'prefix', 'replay', 'pass', 'accepted', 'rejected', 'dispatched', 'unknown',
    'observed', 'add', 'revise', 'cancel', 'resume', 'hit', 'miss', 'ambiguous', 'blocked', 'aborted', 'proposed',
    'partial', 'complete', 'learned', 'suggested', 'adopted', 'invalidated', 'eligible', 'derived', 'discarded', 'fallback',
    'structured', 'incomplete', 'canvas', 'changed', 'visual', 'fused', 'marker', 'tree', 'hit-test',
    'cancelled', 'message', 'suggest', 'selection', 'prepare', 'image', 'stream', 'invalid',
    'match', 'mismatch', 'held', 'budget', 'loop', 'available', 'empty', 'foreground', 'semantic', 'decision', 'verification']);
  const effortLabel = (value: unknown) => typeof value === 'string' && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(value) ? value : undefined;
  const uuid = (value: unknown) => typeof value === 'string' && /^(?:(?:speech|prefix|observation):)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(value) ? value : undefined;
  const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
  const flag = (value: unknown) => typeof value === 'boolean' ? Number(value) : undefined;
  function record(message: unknown) {
    if (!message || typeof message !== 'object') return;
    const { event, kind, status, reason, source, task, request, frame, at, input, cachedInput, output, audio,
    image, imageCount, reasoning, step, ready, duration, model, requested, effort, controls, targets, version,
    proposalId, observation, priorStep, previous, prerequisite, misses, samples, remainingInputs, remainingObservations,
    dispatchedAt, completedAt, parentProposalId, sequenceIndex, native, visited, truncated } = message as Fields;
    const { response, timing } = message as Fields;
    const feedback = response && typeof response === 'object' ? response as Fields : undefined;
    const metrics = timing && typeof timing === 'object' ? timing as Fields : undefined;
    if (typeof event !== 'string') return;
    if (detailed && stages.has(event)) {
      const label = typeof status === 'string' ? status : reason ?? kind;
      const routeId = typeof source === 'string' && /^configured:[a-f0-9]{64}$/u.test(source)
        ? source.slice('configured:'.length) : undefined;
      let outcome = typeof label === 'string' && labels.has(label) ? label : undefined;
      if (event === 'preview-result' && typeof ready === 'boolean') outcome = ready ? 'ready' : 'missed';
      const durations: Fields = {};
      if (metrics) {
        for (const field of desktopTimingFields) durations[field] = time(metrics[field]);
      }
      void diagnostics.write('info', 'app.marina.desktop.trace', {
        category: 'feature', stage: event, outcome,
        ...durations, imageBytes: metrics?.imageBytes, requestBytes: metrics?.requestBytes, streamed: metrics?.streamed,
        durationMs: time(duration),
        modelProvider: routeId ? 'configured' : typeof source === 'string' && ['uia', 'deepseek', 'verification'].includes(source) ? source : undefined,
        modelRouteId: routeId,
        model: !routeId && model === 'deepseek-v4-1-flash-261214' ? model : undefined,
        requestedEffort: effortLabel(requested), actualEffort: effortLabel(effort),
        httpStatus: typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined,
        operationId: uuid(task), batchId: uuid(request), artifactId: uuid(frame), attempt: step,
        proposalId: uuid(proposalId), observation, priorStep, misses, samples, remainingInputs, remainingObservations,
        parentProposalId: proposalParent(parentProposalId), sequenceIndex, native: desktopCode('native', native),
        uiaKind: event === 'uia' ? desktopCode('uiaKind', kind) : undefined, visited, truncated: flag(truncated),
        reason: desktopCode('reason', reason),
        previous: typeof previous === 'string' && ['none', 'applied', 'absent', 'unclear'].includes(previous) ? previous : undefined,
        prerequisite: typeof prerequisite === 'string' && ['independent', 'dependent', 'observe'].includes(prerequisite) ? prerequisite : undefined,
        controlCount: controls, targetCount: targets, goalVersion: version,
        monotonicMs: time(at), nativeDispatchMs: time(dispatchedAt), nativeCompleteMs: time(completedAt),
        firstChangeMs: time(feedback?.firstChangeMs), pointerArrived: flag(feedback?.arrived),
        localChanged: flag(feedback?.localChanged), remoteChanged: flag(feedback?.remoteChanged),
        surfaceChanged: flag(feedback?.surfaceChanged), focusChanged: flag(feedback?.focusChanged), caretChanged: flag(feedback?.caretChanged),
        inputTokens: input, cachedInputTokens: cachedInput, outputTokens: output, audioTokens: audio,
        imageTokens: image, imageCount, reasoningTokens: reasoning,
      });
    }
    if ((event !== 'reject' && event !== 'result') || typeof status !== 'string' || !blocked.has(status)) return;
    void diagnostics.write('info', 'app.marina.desktop.blocked', {
      category: 'feature', stage: typeof kind === 'string' && actions.has(kind) ? kind : 'other', outcome: status,
    });
  }
  trace.subscribe(record);
  return () => trace.unsubscribe(record);
}

export function connectCordisLogger(ctx: { logger: { exporter(handler: { export(message: LogMessage): void }): () => void } }, diagnostics: LogSink) {
  return ctx.logger.exporter({
    export(message) {
      const error = message.args?.findLast?.(value => value instanceof Error);
      void diagnostics.write(message.type, `dsh.logger.${message.type}`, {
        category: message.type === 'error' || message.type === 'warn' ? 'error' : 'app',
          operationId: randomUUID(), loggerName: message.name, logSequence: message.sn,
          errorName: error?.name, errorCode: error && 'code' in error ? error.code : undefined,
      });
    },
  });
}
