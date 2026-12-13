import { z } from 'zod';

const identifier = z.string().min(1).max(512);
const modelSelection = z.strictObject({ provider: identifier, model: identifier }).nullable();
const scopeInput = z.strictObject({ sessionId: identifier });
const source = z.strictObject({ conversationId: identifier, messageId: identifier });
const actions = {
  list: scopeInput,
  status: scopeInput,
  preferences: scopeInput.extend({ enabled: z.boolean() }),
  sharing: scopeInput.extend({ shared: z.boolean() }),
  retry: scopeInput,
  search: scopeInput.extend({ query: z.string().trim().min(1).max(400), scope: z.enum(['session', 'workspace']).optional() }),
  original: scopeInput.extend({ source }),
  locate: scopeInput.extend({ source }),
  history: scopeInput.extend({ id: identifier }),
  save: scopeInput.extend({ decision: z.unknown() }),
  delete: scopeInput.extend({ id: identifier, revision: z.number().int().positive() }),
  settings: z.discriminatedUnion('operation', [
    z.strictObject({ operation: z.literal('read') }),
    z.strictObject({ operation: z.literal('update'), organizerModel: modelSelection,
      defaultEnabled: z.boolean(), defaultShared: z.boolean().optional() }),
  ]),
};

export async function handleWorkspaceMemory(memory, request, pathname, isProjectSession, log, locateSource) {
  const prefix = '/api/workpai-memory/';
  if (!pathname.startsWith(prefix)) return;
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  if (request.headers.get('sec-fetch-site') === 'cross-site' || request.headers.get('x-workpai-memory') !== '1') {
    return new Response(null, { status: 403 });
  }
  const action = pathname.slice(prefix.length);
  if (!Object.hasOwn(actions, action)) return new Response(null, { status: 404 });
  if (action === 'sharing' && memory.shareWorkspace) return new Response(null, { status: 404 });
  const parsed = actions[action].safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) return Response.json({ error: '请检查记忆操作的参数。' }, { status: 400 });
  const input = parsed.data;
  const { signal } = request;
  try {
    if (action === 'settings') {
      const result = input.operation === 'read'
        ? { ...memory.settings(), models: await memory.settingsModels() }
        : await memory.updateSettings({ organizerModel: input.organizerModel,
          defaultEnabled: input.defaultEnabled, defaultShared: input.defaultShared });
      return Response.json(result, { headers: { 'cache-control': 'no-store' } });
    }
    const workspace = memory.workspaceFor(input.sessionId);
    if (!workspace || !await isProjectSession(input.sessionId, signal) || memory.workspaceFor(input.sessionId)?.id !== workspace.id) {
      return Response.json({ error: '请在未归档的项目会话中打开工作区记忆。' }, { status: 404 });
    }
    const workspaceId = workspace.id;
    let result;
    switch (action) {
      case 'status': result = memory.status(workspaceId, input.sessionId); break;
      case 'list': result = { ...memory.status(workspaceId, input.sessionId),
        decisions: memory.sessionDecisions(workspaceId, input.sessionId), segments: memory.sessionSegments(workspaceId, input.sessionId) }; break;
      case 'preferences': result = memory.setEnabled(workspaceId, input.sessionId, input.enabled); break;
      case 'sharing': result = memory.setShared(workspaceId, input.sessionId, input.shared); break;
      case 'retry': result = memory.retryOrganization(workspaceId, input.sessionId); break;
      case 'search':
        result = input.scope === 'workspace'
          ? await memory.lookup(workspaceId, input.query, signal, input.sessionId)
          : await memory.lookupSession(workspaceId, input.sessionId, input.query, signal);
        break;
      case 'original':
        if (!memory.shareWorkspace && input.source.conversationId !== input.sessionId) {
          return Response.json({ original: null }, { headers: { 'cache-control': 'no-store' } });
        }
        result = { original: await memory.readOriginal(workspaceId, input.source, signal, input.sessionId) ?? null }; break;
      case 'locate': {
        if (!memory.shareWorkspace && input.source.conversationId !== input.sessionId) {
          return Response.json({ error: '当前记忆页只能打开本会话原文。' }, { status: 404 });
        }
        const context = await memory.sourceContext(workspaceId, input.source, signal, input.sessionId);
        if (!context) {
          return Response.json({ error: '原文不可用。' }, { status: 404 });
        }
        result = await locateSource(workspace, input.source, signal);
        if (!memory.canReadConversation(workspaceId, input.sessionId, input.source.conversationId)) {
          return Response.json({ error: '原文不可用。' }, { status: 404 });
        }
        if (memory.workspaceFor(input.source.conversationId)?.id !== workspaceId) {
          return Response.json({ error: '来源会话的工作区已变化。' }, { status: 409 });
        }
        if (!result.anchor) result = { ...result, context };
        break;
      }
      case 'history': result = { versions: memory.shareWorkspace ? memory.decisionHistory(workspaceId, input.id, input.sessionId)
        : memory.sessionDecisionHistory(workspaceId, input.id, input.sessionId) }; break;
      case 'save': {
        const decision = input.decision;
        if (decision?.sourceRefs?.some(source => source.conversationId !== input.sessionId)) {
          return Response.json({ error: '会话记忆只能引用当前会话的原话。' }, { status: 403 });
        }
        if (decision?.id && !memory.sessionDecisionHistory(workspaceId, decision.id, input.sessionId).length) {
          return Response.json({ error: '找不到当前会话的这条记忆。' }, { status: 404 });
        }
        result = { record: await memory.writeDecision(workspaceId, decision, signal, input.sessionId) }; break;
      }
      case 'delete': {
        if (!memory.sessionDecisionHistory(workspaceId, input.id, input.sessionId).length) {
          return Response.json({ error: '找不到当前会话的这条记忆。' }, { status: 404 });
        }
        memory.deleteDecision(workspaceId, input.id, input.revision, input.sessionId);
        result = {}; break;
      }
    }
    if (memory.workspaceFor(input.sessionId)?.id !== workspaceId) {
      return Response.json({ error: '会话的工作区已变化，请重新打开记忆。' }, { status: 409 });
    }
    return Response.json(result, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    if (signal.aborted) return new Response(null, { status: 499 });
    if (error instanceof z.ZodError) return Response.json({ error: '请填写记忆标题、内容及用户确认出处。' }, { status: 400 });
    if (error.status) return Response.json({ error: error.message }, { status: error.status });
    log.warn('Workspace memory request failed: %s', error.message);
    return Response.json({ error: '工作区记忆暂时不可用，请重试。' }, { status: 500 });
  }
}
