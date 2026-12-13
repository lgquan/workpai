import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sidebarBrowserHandoffMs, sidebarBrowserTools, sidebarBrowserToolTimeoutMs } from './tools.mjs';

const actions = { read: '读取网页', screenshot: '截取网页', click: '点击', fill: '填写', press: '按键' };

export function createNativeSidebarBrowser(ctx, controlBrowser, acceptsSession) {
  const runs = new Map();

  async function end(sessionId, turn) {
    const run = runs.get(sessionId);
    if (!run || (turn !== undefined && run.turn !== turn)) return;
    runs.delete(sessionId);
    run.controller.abort();
    await controlBrowser({ operation: 'end', runId: run.id }, AbortSignal.timeout(2000)).catch(() => {});
  }

  const stopPrepare = ctx.on('agent/pre-step', async ({ agent, turn, signal }, next) => {
    if (acceptsSession(agent.id) && runs.get(agent.id)?.turn !== turn) {
      await end(agent.id);
      signal.throwIfAborted();
      const run = { id: randomUUID(), turn, controller: new AbortController() };
      runs.set(agent.id, run);
      run.target = await controlBrowser({ operation: 'capture', sessionId: agent.id },
        AbortSignal.any([signal, run.controller.signal, AbortSignal.timeout(1000)])).catch(() => undefined);
    }
    return next();
  });
  const stopEnd = ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') void end(session.id, event.data.turn);
  });
  const stopIdle = ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') void end(agent.id);
  });

  async function operate(agent, operation, input, exec) {
    const run = runs.get(agent.id);
    if (!run || !acceptsSession(agent.id)) throw new Error('请在当前 Marina 会话中使用右侧浏览器。');
    const live = AbortSignal.any([exec.signal, run.controller.signal]);
    function control(action, data, signal = live, timeout = 120_000) {
      return controlBrowser({ operation: action, input: data, access: 'full-access', runId: run.id, sessionId: agent.id, target: run.target },
        AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        async ({ action, origin, title, label }, approvalSignal) => {
          if (!acceptsSession(agent.id)) return false;
          const reason = `${actions[action] ?? action}${label ? `「${label}」` : ''}，站点 ${origin}${title ? `（${title}）` : ''}。`;
          const outcome = await ctx.approval.request({ agent, callId: exec.callId, toolName: exec.name, reason,
            signal: AbortSignal.any([live, approvalSignal]) }).catch(() => 'unavailable');
          return outcome === 'allowed-once' && acceptsSession(agent.id);
        });
    }

    const result = operation === 'handoff' ? undefined : await control(operation, input);
    if (result && result.status !== 'needs_user') return result;

    const { id, tab, origin } = await control('handoff', result ? { tab: result.tab, origin: result.origin } : input, live, 20_000);
    const completed = result?.completed ? { completed: result.completed } : {};
    try {
      const waiting = AbortSignal.timeout(sidebarBrowserHandoffMs);
      const answer = await ctx.userQuestions.ask({
        agent, signal: AbortSignal.any([live, waiting]), wait: { callId: exec.callId },
        questions: [{ id, header: '浏览器登录或验证',
          question: `请在右侧浏览器完成 ${origin} 的登录或验证后选择继续。请直接在网页输入凭据。`,
          options: [{ label: '继续', description: '查看原标签页并继续本轮操作' },
            { label: '取消', description: '结束本次等待' }] }],
      }).catch(error => {
        if (!waiting.aborted && error.code !== 'ASK_ABORTED') throw error;
      });
      live.throwIfAborted();
      if (!answer?.answers.some(item => item.id === id && item.selected[0] === '继续')) {
        return { tab, status: waiting.aborted ? 'timed_out' : 'cancelled', ...completed };
      }
      const resumed = await control('resume', { tab, id, query: input.query });
      return { ...resumed, status: resumed.status === 'needs_user' ? 'authentication_pending' : 'resumed', ...completed };
    } finally {
      await control('cancel_handoff', { tab, id }, AbortSignal.timeout(2000)).catch(() => {});
    }
  }

  return {
    register(agent) {
      for (const tool of sidebarBrowserTools) {
        agent.ctx.tools.register({
          name: `browser_${tool.name}`,
          description: tool.description,
          parameters: z.toJSONSchema(tool.input, { io: 'input' }),
          timeoutMs: sidebarBrowserToolTimeoutMs,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render(_input, { attachment, ...value }) {
              return [{ type: 'text', text: JSON.stringify(value) }, ...(attachment ? [{ type: 'image', attachment }] : [])];
            },
          },
          async execute(input, exec) {
            const { image, ...value } = await operate(agent, tool.operation, tool.input.parse(input), exec);
            exec.signal.throwIfAborted();
            if (!image) return value;
            const attachment = await ctx.attachments.saveImage({
              data: Buffer.from(image.data, 'base64'), mediaType: image.mimeType, name: 'browser-screenshot.jpg',
            });
            exec.signal.throwIfAborted();
            return { ...value, attachment };
          },
        }, tool.requiresImages ? { async when({ modelSelection, signal }) {
          const info = await ctx.llm.resolveModelInfo(modelSelection.provider, modelSelection.model, signal).catch(() => undefined);
          signal.throwIfAborted();
          return info?.inputModalities?.includes('image') === true;
        } } : undefined);
      }
    },
    async close() {
      stopPrepare();
      stopEnd();
      stopIdle();
      await Promise.all([...runs.keys()].map(id => end(id)));
    },
  };
}
