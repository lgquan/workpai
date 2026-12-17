import { createHash } from 'node:crypto';
import { z } from 'zod';

const selection = z.strictObject({
  conversationId: z.string().min(1).max(512),
  runId: z.string().min(1).max(512),
  channel: z.enum(['desktop', 'wechat', 'cancel']),
  bindingVersion: z.string().max(64).optional(),
});
const reply = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const unavailable = () => reply({ code: 'run_unavailable', error: '本轮任务已结束或发生变化，请重新打开菜单。' }, 409);
const changed = () => reply({ code: 'wechat_unavailable', error: '请检查微信绑定和最近私聊，重新打开菜单。' }, 409);
const version = (target, conversationId, runId) =>
  createHash('sha256').update(JSON.stringify([target, conversationId, runId])).digest('hex');

export function createDesktopFollowup(ctx, projects, { projectActivity, followups }, monitor,
  { current, locate, openDesktop, recordDesktop }) {
  function active(conversationId) {
    if (ctx.workspaceRegistry.archivedSessionIds.includes(conversationId)) return;
    const workspace = projects.workspaceFor(conversationId);
    if (!workspace || !projects.accessibleConversationIds(workspace.id).includes(conversationId)) return;
    const runs = projectActivity(workspace.path, new Set([conversationId]))
      .filter(run => run.conversationId === conversationId);
    // The latest message may still be queued behind the visible turn.
    const task = runs.find(run => run.status === 'running') ?? runs.filter(run => run.status === 'queued')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!task || task.phase === 'stopping') return;
    return { workspaceId: workspace.id, directory: workspace.path, conversationId, runId: task.runId };
  }

  function state(conversationId) {
    const run = active(conversationId);
    if (!run) return { conversationId, wechatAvailable: false };
    const { runId } = run;
    const target = followups.desktopTarget();
    const selected = monitor.destination(runId);
    return {
      conversationId, runId, wechatAvailable: Boolean(target),
      channel: selected && (selected === 'desktop' ? 'desktop' : 'wechat'),
      bindingVersion: target && version(target, conversationId, runId),
    };
  }

  async function change({ conversationId, runId, channel, bindingVersion }, signal) {
    const run = active(conversationId);
    if (!run || run.runId !== runId) return unavailable();
    if (channel === 'cancel') {
      await monitor.cancel(runId);
      return reply(state(conversationId));
    }
    const destination = channel === 'desktop' ? 'desktop' : followups.desktopTarget();
    if (channel === 'wechat' && (!destination || bindingVersion !== version(destination, conversationId, runId))) return changed();
    // The user can request a follow-up without ever having opened Marina.
    const { sessionId: origin } = await openDesktop();
    function validate() {
      signal.throwIfAborted();
      const latest = active(conversationId);
      if (latest?.runId !== runId || latest.workspaceId !== run.workspaceId || latest.directory !== run.directory
          || !current(origin)) throw unavailable();
      if (channel === 'wechat' && destination !== followups.desktopTarget()) throw changed();
    }
    let source;
    try {
      source = await locate(run.workspaceId, conversationId, signal, references => {
        validate();
        recordDesktop(origin, references);
      });
    } catch (error) {
      validate();
      throw error;
    }
    await monitor.follow({ ...run, title: source.title, origin, destination }, validate);
    if (channel === 'wechat' && followups.accepts(destination) === false) return changed();
    return reply(state(conversationId));
  }

  return async function handleDesktop(request) {
    if (request.headers.get('sec-fetch-site') === 'cross-site') return reply({}, 403);
    try {
      if (request.method === 'GET') {
        const id = new URL(request.url).searchParams.get('conversationId');
        if (!id || id.length > 512) return reply({ error: '会话标识无效。' }, 400);
        return reply(state(followups.conversationId(id)));
      }
      if (request.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'GET, POST' } });
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return reply({ error: '请求格式无效。' }, 415);
      }
      const input = selection.safeParse(await request.json().catch(() => null));
      if (!input.success) return reply({ error: '跟进选项无效。' }, 400);
      return await change(input.data, request.signal);
    } catch (error) {
      if (error instanceof Response) return error;
      if (error?.status === 404) return request.method === 'GET' ? reply({ wechatAvailable: false }) : unavailable();
      ctx.logger.warn('Could not update desktop follow-up: %s', error.name);
      return reply({ error: '暂时无法更新跟进，请重试。' }, 500);
    }
  };
}
