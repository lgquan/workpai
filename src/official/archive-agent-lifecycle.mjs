import { isExecutorChild } from './executor-identity.mjs';

export function trackArchiveAgentLifecycle(ctx) {
  // The pinned DSH API controller keeps only `.agent` from create/resume.
  // Capture its handle while preserving Cordis's original caller context.
  const agents = ctx.agents[Symbol.for('cordis.original')];
  const handles = new WeakMap();
  if (agents) {
    for (const method of ['create', 'resume']) {
      const original = agents[method];
      if (typeof original !== 'function') continue;
      agents[method] = async function (...args) {
        const handle = await Reflect.apply(original, this, args);
        handles.set(handle.agent, handle);
        return handle;
      };
    }
  }

  return async id => {
    const agent = ctx.agents.get(id);
    const handle = agent && handles.get(agent);
    if (!handle) return;
    const { header } = agent.session;
    // Native subagent routing retains its own handles. Ordinary Agents and
    // WorkPai's executor children can use their exact loop-owned disposer.
    if (header.origin === 'subagent' && !isExecutorChild(header)) return;
    const isIdle = () => ctx.agents.get(id) === agent && ctx.sessions.get(id) === agent.session
      && agent.status === 'idle' && !agent.inbox.hasPending;
    if (!isIdle()) return;
    // DSH also reports maintenance as idle. Wait for it to settle before closing the log.
    await agent.whenIdle();
    if (!isIdle()) return;
    if (!await ctx.sessions.flush(agent.session)) throw new Error('Could not flush the archived session before disposal');
    if (!isIdle()) return;
    await agent.whenIdle();
    if (!isIdle()) return;
    await handle.dispose();
  };
}
