import { basename, relative } from 'node:path';
import { z } from 'zod';
import { searchTokens } from '../../src/official/search-text.mjs';
import { sessionIdSchema, workerReadShape } from '../project-tasks/schema.mjs';

const input = z.strictObject({
  workspaceId: sessionIdSchema.optional(),
  query: z.string().trim().min(1).max(240).optional().describe('要找的项目、会话主题或原话短语。'),
  keywords: z.array(z.string().trim().min(1).max(48)).max(5).optional().describe('补充用户叫法、同义词、技术术语或曾用名。'),
  originals: z.boolean().optional().describe('需要核实原话或摘要不足时，用具体关键词分页查项目对话片段。'),
  offset: workerReadShape.offset,
});
const normalize = text => text.normalize('NFKC').toLowerCase();
const unique = values => [...new Set(values.filter(Boolean))];
const recent = (a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '') || a.conversationId.localeCompare(b.conversationId);
const shorten = (text, limit) => text.length <= limit ? text : text.slice(0, limit) + '…';

function searchTerms(query, keywords) {
  const phrase = normalize(query);
  const words = unique(searchTokens(phrase).split(' ')).filter(word => word.length > 1 || word === phrase);
  const alternatives = keywords.map(normalize);
  // Duration aliases also cover logs that express the same interval in milliseconds.
  for (const [, value] of phrase.matchAll(/(?<![一二两三四五六七八九十\d.])(\d{1,6}|[一二两三四五六七八九十])\s*(?:分钟|分鐘|min(?:utes?)?\b)/gu)) {
    const minutes = Number(value) || '一二三四五六七八九十'.indexOf(value.replace('两', '二')) + 1;
    const seconds = minutes * 60;
    alternatives.push(`${seconds}秒`, `${seconds} 秒`, `${seconds}s`, `${seconds * 1000}ms`);
  }
  const terms = unique([phrase, ...alternatives, ...words]).slice(0, 32);
  const weights = new Map(terms.map(term => [term, alternatives.includes(term) ? 4 : 2]));
  weights.set(phrase, 10);
  return {
    query: unique([phrase, ...alternatives]).join(' '),
    match(value) {
      const text = normalize(value);
      const hits = terms.filter(term => text.includes(term));
      const score = hits.reduce((total, term) => total + weights.get(term), 0);
      return { score, hits };
    },
  };
}

function excerpt(text, hits) {
  const index = hits.length ? normalize(text).indexOf(hits[0]) : 0;
  const start = Math.max(0, index - 75);
  return (start ? '…' : '') + shorten(text.slice(start), 260);
}

function memoryEvidence({ record, reference }) {
  if (reference.kind === 'message') return [{ kind: 'message', reference, conversationId: record.conversationId,
    at: record.occurredAt, text: record.excerpt, role: record.role, messageId: record.messageId }];
  if (reference.kind === 'decision') {
    return unique(record.sourceRefs.map(row => row.conversationId)).map(conversationId => ({
      kind: 'decision', reference, conversationId, at: record.recordedAt, text: [record.title, record.body].join(' '),
    }));
  }
  const { title, summary, tags, items, project, conversationId, finishedAt } = record;
  return [{ kind: 'segment', reference, conversationId, at: finishedAt, project, tags,
    summary: [title, summary].join(' · '),
    text: [title, summary, ...tags, ...items.flatMap(item => [item.title, item.text])].join(' ') }];
}

function describeProject(evidence) {
  const details = evidence.filter(row => row.project).slice(0, 8);
  const latest = evidence.filter(row => row.kind === 'segment' || row.kind === 'task').slice(0, 3);
  return {
    sources: unique([...details, ...latest]),
    fields: {
      purpose: details.find(row => row.project.purpose)?.project.purpose,
      aliases: unique(details.flatMap(row => row.project.aliases)).slice(0, 8),
      technologies: unique(details.flatMap(row => row.project.technologies)).slice(0, 8),
      topics: unique(latest.flatMap(row => row.tags)).slice(0, 8).map(tag => shorten(tag, 60)),
      recentWork: latest.map(row => ({ at: row.at, conversationId: row.conversationId, text: shorten(row.summary ?? row.text, 100) })),
    },
  };
}

function rank(scope, evidence, terms, originals) {
  const { workspace, visible } = scope;
  const name = workspace.title || basename(workspace.path);
  const profile = describeProject(evidence);
  const projectMatch = terms.match([name, basename(workspace.path), profile.fields.purpose,
    ...profile.fields.aliases, ...profile.fields.technologies].join(' '));
  const bySession = Map.groupBy(evidence, row => row.conversationId);
  const results = [];
  for (const conversation of visible.values()) {
    const { conversationId, title } = conversation;
    const rows = bySession.get(conversationId) ?? [];
    if (originals && !rows.length) continue;
    const titleMatch = terms.match(title ?? '');
    const ranked = rows.map(row => ({ row, ...terms.match(row.text) })).sort((a, b) => b.score - a.score);
    const best = ranked[0];
    const contentScore = best?.score ?? 0;
    const score = originals ? contentScore : contentScore + titleMatch.score + projectMatch.score * 0.25;
    if (terms.query && !score) continue;
    const projectOnly = !originals && projectMatch.score > 0 && !titleMatch.score && !contentScore;
    const history = rows.filter(row => row.kind === 'segment' || row.kind === 'task').slice(0, 2);
    const summary = unique(history.map(row => shorten(row.summary, 130))).join(' · ');
    const sources = unique([contentScore && best.row, ...history, ...profile.sources]);
    const result = { ...conversation, workspaceId: workspace.id, name, directory: workspace.path,
      matched: originals ? best.hits : unique([...titleMatch.hits, ...(best?.hits ?? []), ...projectMatch.hits]),
      projectOnly, summary: summary || undefined, summaryAt: history[0]?.at };
    if (best?.score) {
      const { kind, at, role, messageId, taskId, actor, text } = best.row;
      result.evidence = { kind, at, role, messageId, taskId, actor, text: excerpt(text, best.hits) };
    }
    results.push({ score, result, sources, profile: profile.fields });
  }
  return results;
}

function sessionEvidence(projects, services, { workspace, visible }, query) {
  let evidence = [];
  let partial = false;
  try {
    evidence = projects.discoveryRecords(workspace.id, visible, query).flatMap(memoryEvidence);
  } catch { partial = true; }
  try {
    for (const task of services.sessionTasks(workspace.id, visible)) {
      evidence.push({ kind: 'task', at: task.updatedAt, taskId: task.id, actor: task.actor, tags: task.tags,
        conversationId: task.conversationId, dependencies: task.dependencies,
        summary: [task.title, task.status, task.progress, task.nextStep].filter(Boolean).join(' · '),
        text: [task.title, task.goal, task.progress, task.nextStep, ...task.tags].filter(Boolean).join(' ') });
    }
  } catch { partial = true; }
  try {
    for (const worker of services.projectActivity(workspace.path, new Set(visible.keys()))) {
      if (visible.has(worker.conversationId) && worker.title) {
        evidence.push({ kind: 'worker', at: worker.updatedAt, conversationId: worker.conversationId, text: worker.title });
      }
    }
  } catch { partial = true; }
  evidence.sort((a, b) => b.at.localeCompare(a.at));
  return { evidence, partial };
}

const temporaryInput = z.strictObject({
  query: z.string().trim().min(1).max(240).optional(),
  keywords: input.shape.keywords,
  from: z.iso.date().optional(), to: z.iso.date().optional(),
  history: z.boolean().optional().describe('仅在用户明确要求查旧记录或全部历史时启用，包含超过三十天且无摘要的会话。'),
  active: z.boolean().optional().describe('只查运行、排队、待答复和待审批的临时会话，跨全部日期。'),
  originals: z.boolean().optional().describe('需要核对原话或标题摘要不足时，按关键词分页查聊天片段。'),
  offset: workerReadShape.offset,
});

function temporaryCandidates(chats, { from, to, query, originals, active, history }, terms, running, projects, services) {
  const indexed = query && !originals ? projects.matchingSessions(terms.query) : new Set();
  const cutoff = Date.now() - (query ? 30 : 7) * 86400000;
  const start = from && Date.parse(from + 'T00:00:00');
  const end = to && Date.parse(to + 'T23:59:59.999');
  const candidates = [];
  const older = [];
  for (const { workspace, conversation, blank } of chats) {
    const { conversationId, title } = conversation;
    const workers = (running.get(conversationId) ?? []).filter(run => relative(workspace.path, run.directory) === '');
    if (active && !workers.length) continue;
    const score = query ? terms.match([title, ...workers.map(row => row.title)].join(' ')).score : 0;
    if (query && !originals && !score && !indexed.has(conversationId)) continue;
    const activity = services.projectActivityAt?.(conversationId, workspace.path);
    const priority = workers.length || conversation.pinned || conversation.following;
    if (blank && !title && !priority && !Number.isFinite(activity)) continue;
    const timestamps = [activity, Date.parse(conversation.updatedAt), ...workers.map(run => Date.parse(run.updatedAt))];
    const at = Math.max(...timestamps.filter(Number.isFinite));
    if ((start !== undefined && at < start) || (end !== undefined && (!Number.isFinite(at) || at > end))) continue;
    const updatedAt = Number.isFinite(at) ? new Date(at).toISOString() : undefined;
    const candidate = { workspace, conversation: { ...conversation, updatedAt }, workers, score };
    if (priority || history || from || to || at >= cutoff) candidates.push(candidate);
    else if (query) older.push(candidate);
  }
  // Filter before pagination and original-message reads. An enabled switch alone is insufficient.
  if (older.length) {
    const summarized = projects.summarizedSessions(older.map(({ workspace, conversation }) => [workspace.id, conversation.conversationId]));
    for (const candidate of older) {
      if (summarized.has(candidate.conversation.conversationId)) candidates.push(candidate);
    }
  }
  return candidates.sort((a, b) => b.score - a.score || recent(a.conversation, b.conversation));
}

export function temporaryDiscovery(projects, services, chatsFor) {
  return {
    name: 'find_temporary_sessions',
    description: '临时会话列表默认近七天。query 查近三十天及更早有摘要的会话。置顶、在办和跟进中的会话免时限。'
      + '用户明确要求查历史用 history=true，或按用户指定的最近活动日期传 from、to（本地日期）。'
      + '原话模式即使本页没有命中也按 nextOffset 继续。返回的编号可用于查进度、续办和跟进。',
    parameters: z.toJSONSchema(temporaryInput, { io: 'input' }),
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_input, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    async execute(raw, { signal }, record) {
      const filters = temporaryInput.parse(raw);
      const { query = '', keywords = [], active, originals, from, to, offset = 0 } = filters;
      if (!query && (originals || keywords.length)) throw new Error('请提供查找关键词。');
      if (from && to && from > to) throw new Error('请核对起止日期。');
      if (active && (from || to)) throw new Error('查询正在执行的临时会话时请省略日期。');
      const terms = searchTerms(query, keywords);
      const running = Map.groupBy(services.pendingProjectRuns?.() ?? [], run => run.conversationId);
      const chats = await chatsFor(signal, active ? running : undefined);
      const candidates = temporaryCandidates(chats, filters, terms, running, projects, services);
      const pageSize = originals ? 12 : 6;
      const references = [];
      const matches = [];
      let partial = false;
      // Only the selected page needs memory documents or original-message verification.
      for (const { workspace, conversation, workers, score } of candidates.slice(offset, offset + pageSize)) {
        signal.throwIfAborted();
        const id = workspace.id;
        const ids = new Set([conversation.conversationId]);
        const source = { ...conversation, workspaceId: id, directory: workspace.path };
        if (workers.length) source.workers = workers.slice(0, 3).map(({ runId, phase, title }) => ({ runId, phase, title }));
        let evidence;
        if (originals) {
          const result = await projects.discoveryMessages(id, ids, terms.query, signal);
          partial ||= result.incomplete;
          evidence = result.records.flatMap(memoryEvidence);
        } else {
          evidence = projects.discoveryRecords(id, ids, terms.query).flatMap(memoryEvidence);
        }
        const best = evidence.map(row => ({ row, ...terms.match(row.text) }))
          .sort((a, b) => b.score - a.score || b.row.at.localeCompare(a.row.at))[0];
        if (!best?.score && (originals || (query && !score))) continue;
        if (best) {
          const { kind, at, role, messageId, summary, text, reference } = best.row;
          source.evidence = { kind, at, role, messageId, text: excerpt(best.score ? text : summary ?? text, best.hits) };
          references.push(reference);
        }
        references.push({ workspaceId: id, kind: 'progress', revision: 1, grantId: 0,
          id: JSON.stringify([workspace.path, conversation.conversationId]) });
        matches.push(source);
      }
      const sources = references.filter(row => row.kind !== 'progress');
      if (sources.length && !await projects.verifyGlobalReferences(sources, signal)) throw new Error('临时会话已变化，请重新查询。');
      signal.throwIfAborted();
      record(references);
      return JSON.parse(JSON.stringify({ matches, partial, nextOffset: offset + pageSize < candidates.length ? offset + pageSize : null }));
    },
  };
}

export function projectDiscovery(projects, services, scopesFor) {
  return {
    name: 'find_project_sessions',
    description: '按内容定位项目和会话。传 query 和可选 keywords，按相关程度返回项目画像、会话摘要、匹配证据和 link。'
      + '仅传 workspaceId 可浏览该项目的会话。原话模式逐页检查会话，即使本页无命中也按 nextOffset 继续。',
    parameters: z.toJSONSchema(input, { io: 'input' }),
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_input, result) => [{ type: 'text', text: JSON.stringify(result) }] },
    async execute(raw, { signal }, record) {
      const { workspaceId, query = '', keywords = [], originals = false, offset = 0 } = input.parse(raw);
      if (!query && (!workspaceId || originals || keywords.length)) throw new Error('请提供查找关键词。');
      const terms = searchTerms(query, keywords);
      const scopes = await scopesFor(workspaceId, signal);
      if (workspaceId && !scopes.length) throw new Error('项目已移除或编号无效，请重新查询项目列表。');
      const candidates = [];
      let partial = scopes.some(({ workspace, visible }) => workspace.sessionIds.length > visible.size);
      let scanned = 0;
      const pageSize = originals ? 12 : 6;
      for (const scope of scopes) {
        signal.throwIfAborted();
        const { workspace, visible } = scope;
        let evidence = [];
        if (originals) {
          const start = Math.max(0, offset - scanned);
          const end = Math.max(0, offset + pageSize - scanned);
          const selected = [...visible.keys()].slice(start, end);
          scanned += visible.size;
          if (!selected.length) continue;
          const matches = await projects.discoveryMessages(workspace.id, new Set(selected), terms.query, signal);
          partial ||= matches.incomplete;
          evidence = matches.records.flatMap(memoryEvidence);
        } else {
          const result = sessionEvidence(projects, services, scope, terms.query);
          partial ||= result.partial;
          evidence = result.evidence;
        }
        candidates.push(...rank(scope, evidence, terms, originals));
      }
      candidates.sort((a, b) => Number(a.result.projectOnly) - Number(b.result.projectOnly)
        || b.score - a.score || recent(a.result, b.result));
      const page = originals ? candidates : candidates.slice(offset, offset + pageSize);
      const references = [];
      const profiles = [];
      for (const [id, rows] of Map.groupBy(page, row => row.result.workspaceId)) {
        const used = new Set(rows.map(row => row.result.conversationId));
        for (const source of unique(rows.flatMap(row => row.sources))) {
          if (source.reference) references.push(source.reference);
          for (const dependency of source.dependencies ?? []) used.add(dependency);
          used.add(source.conversationId);
        }
        references.push({ workspaceId: id, kind: 'progress', revision: 1, grantId: 0,
          id: JSON.stringify([rows[0].result.directory, ...[...used].sort()]) });
        if (!originals) profiles.push({ workspaceId: id, ...rows[0].profile });
      }
      signal.throwIfAborted();
      const total = originals ? scanned : candidates.length;
      const nextOffset = offset + pageSize < total ? offset + pageSize : null;
      if (references.length && !await projects.verifyGlobalReferences(references.filter(row => row.kind !== 'progress'), signal)) {
        throw new Error('项目资料已变化，请重新查找。');
      }
      signal.throwIfAborted();
      record(references);
      return JSON.parse(JSON.stringify({ matches: page.map(row => row.result), profiles, partial, nextOffset }));
    },
  };
}
