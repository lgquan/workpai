
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
// @ts-expect-error The shared screenshot helper remains a JavaScript module in this migration batch.
import { createScreenshotSelection, screenshotSelectionSchema } from '../../playwright-check/screenshots.mjs';
import { saveSidebarScreenshot, sidebarBrowserHandoffMs, sidebarBrowserTools, sidebarBrowserToolTimeoutMs } from './tools.js';
import type { Attachment, BrowserResponse, BrowserInput, ToolOperation } from './tools.js';

type ModelSelection = { provider: string; model: string };
type Binding = { lease: string; origin?: string; documentId?: string; url?: string };
type ApprovalDetails = { action?: string; origin?: string; title?: string; label?: string };
type ConfirmAction = (details: ApprovalDetails, signal: AbortSignal) => Promise<boolean>;
type BrowserRequest = {
  operation: ToolOperation | 'capture' | 'end' | 'resume' | 'cancel_handoff';
  sessionId?: string; runId?: string; input?: BrowserInput; target?: Binding; access?: string;
};
type BrowserResult = BrowserResponse & { status?: string; tab?: string; origin?: string; id?: string; completed?: unknown };
type ControlBrowser = (request: BrowserRequest, signal: AbortSignal, confirm?: ConfirmAction) => Promise<BrowserResult | undefined>;
type Agent = { id: string; ctx: { tools: { register(tool: RegisteredTool): void } } };
type QuestionAnswer = { answers: readonly { id: string; selected: readonly string[] }[] };
type BrowserContext = {
  on(name: 'agent/pre-step', listener: (event: { agent: Agent; turn: number; signal: AbortSignal; modelSelection?: ModelSelection }, next: () => unknown) => unknown): () => void;
  on(name: 'session/event', listener: (session: { id: string }, event: { type: string; data?: { turn?: number } }) => unknown): () => void;
  on(name: 'agent/status', listener: (event: { agent: Agent; status: string }) => unknown): () => void;
  approval: { request(input: { agent: Agent; callId: string; toolName: string; reason: string; signal: AbortSignal }): Promise<string> };
  userQuestions: { ask(input: { agent: Agent; signal: AbortSignal; wait: { callId: string }; questions: readonly unknown[] }): Promise<QuestionAnswer> };
  attachments: { saveImage(input: { data: Buffer; mediaType: string; name: string }): Promise<Attachment>; readImage(attachment: Attachment, signal: AbortSignal): Promise<{ data: Uint8Array }> };
  llm?: { resolveModelInfo(provider: string, model: string, signal: AbortSignal): Promise<{ inputModalities?: readonly string[] }> };
};
type ToolOutput = { schema: unknown; render(input: unknown, value: Record<string, unknown>): readonly Record<string, unknown>[]; presentationMeta?(input: unknown, value: Record<string, unknown>): Record<string, unknown> };
type RegisteredTool = {
  name: string; description: string; parameters: unknown; timeoutMs?: number;
  output: ToolOutput; execute(input: unknown, exec: ToolExecution): Promise<Record<string, unknown>>;
};
type ToolExecution = { signal: AbortSignal; callId?: string; name?: string };
type ScreenshotSelection = ReturnType<typeof createScreenshotSelection>;
const actions: Record<string, string> = { read: '读取网页', screenshot: '截取网页', click: '点击', fill: '填写', press: '按键' };

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object'; }

export function createNativeSidebarBrowser(ctx: BrowserContext, controlBrowser: ControlBrowser, acceptsSession: (id: string) => boolean) {
  type Run = { id: string; turn: number; controller: AbortController; screenshots: ScreenshotSelection; target?: Binding; modelSelection?: ModelSelection };
  const runs = new Map<string, Run>();

  async function end(sessionId: string, turn?: number): Promise<void> {
    const run = runs.get(sessionId);
    if (!run || (turn !== undefined && run.turn !== turn)) return;
    runs.delete(sessionId);
    run.controller.abort();
    run.screenshots.settle();
    await controlBrowser({ operation: 'end', runId: run.id }, AbortSignal.timeout(2000)).catch(() => {});
  }

  const stopPrepare = ctx.on('agent/pre-step', async ({ agent, turn, signal, modelSelection }, next) => {
    if (!acceptsSession(agent.id)) return next();
    if (runs.get(agent.id)?.turn !== turn) {
      await end(agent.id);
      signal.throwIfAborted();
      const controller = new AbortController();
      const run: Run = { id: randomUUID(), turn, controller,
        screenshots: createScreenshotSelection(ctx.attachments, controller.signal) };
      runs.set(agent.id, run);
      const captured = await controlBrowser({ operation: 'capture', sessionId: agent.id },
        AbortSignal.any([signal, run.controller.signal, AbortSignal.timeout(1000)])).catch(() => undefined);
      const lease = captured?.tab ?? captured?.lease;
      run.target = typeof lease === 'string' ? { lease, origin: captured?.origin } : undefined;
    }
    const run = runs.get(agent.id);
    if (run) run.modelSelection = modelSelection;
    return next();
  });
  const stopEnd = ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') void end(session.id, event.data?.turn);
  });
  const stopIdle = ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') void end(agent.id);
  });

  function currentRun(agent: Agent): Run {
    const run = runs.get(agent.id);
    if (!run || !acceptsSession(agent.id)) throw new Error('请在当前 Marina 会话中使用右侧浏览器。');
    return run;
  }

  async function operate(run: Run, agent: Agent, operation: ToolOperation, input: BrowserInput, exec: ToolExecution): Promise<BrowserResult> {
    const live = AbortSignal.any([exec.signal, run.controller.signal]);
    function control(action: ToolOperation | 'resume' | 'handoff' | 'cancel_handoff', data: BrowserInput, signal = live, timeout = 120_000): Promise<BrowserResult | undefined> {
      return controlBrowser({ operation: action, input: data, access: 'full-access', runId: run.id, sessionId: agent.id, target: run.target },
        AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        async ({ action, origin, title, label }, approvalSignal) => {
          if (!acceptsSession(agent.id)) return false;
          const reason = `${actions[action ?? ''] ?? action ?? ''}${label ? `「${label}」` : ''}，站点 ${origin ?? ''}${title ? `（${title}）` : ''}。`;
          const outcome = await ctx.approval.request({ agent, callId: exec.callId ?? '', toolName: exec.name ?? '', reason,
            signal: AbortSignal.any([live, approvalSignal]) }).catch(() => 'unavailable');
          return outcome === 'allowed-once' && acceptsSession(agent.id);
        });
    }

    const result = operation === 'handoff' ? undefined : await control(operation, input);
    if (result && result.status !== 'needs_user') return result;

    const handoff = await control('handoff', result ? { tab: result.tab, origin: result.origin } : input, live, 20_000);
    if (!handoff?.id || !handoff.tab || !handoff.origin) throw new Error('浏览器接管请求创建失败。');
    const { id, tab, origin } = handoff;
    const completed = result?.completed ? { completed: result.completed } : {};
    try {
      const waiting = AbortSignal.timeout(sidebarBrowserHandoffMs);
      const answer = await ctx.userQuestions.ask({
        agent, signal: AbortSignal.any([live, waiting]), wait: { callId: exec.callId ?? '' },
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
      return { ...(resumed ?? {}), status: resumed?.status === 'needs_user' ? 'authentication_pending' : 'resumed', ...completed };
    } finally {
      await control('cancel_handoff', { tab, id }, AbortSignal.timeout(2000)).catch(() => {});
    }
  }

  return {
    register(agent: Agent): void {
      for (const tool of sidebarBrowserTools) {
        agent.ctx.tools.register({
          name: `browser_${tool.name}`,
          description: tool.description,
          parameters: z.toJSONSchema(tool.input, { io: 'input' }),
          timeoutMs: sidebarBrowserToolTimeoutMs,
          output: {
            schema: { type: 'object', additionalProperties: true },
            render(_input, { attachment, savedImage, ...value }) {
              return [{ type: 'text', text: JSON.stringify(value) }, ...(attachment ? [{ type: 'image', attachment }] : [])];
            },
            ...(tool.operation === 'screenshot' && {
              presentationMeta(_input, { savedImage }) {
                return savedImage ? { workPaiImagesOnlySaved: true, workPaiSavedImage: savedImage } : {};
              },
            }),
          },
          async execute(input: unknown, exec: ToolExecution): Promise<Record<string, unknown>> {
            const run = currentRun(agent);
            const parsed = tool.input.parse(input);
            if (!record(parsed)) throw new Error('浏览器工具输入无效。');
            const { image, ...value } = await operate(run, agent, tool.operation, parsed, exec);
            exec.signal.throwIfAborted();
            if (!image) return value;
            const live = AbortSignal.any([exec.signal, run.controller.signal]);
            const { attachment } = await saveSidebarScreenshot(image, ctx.attachments, live);
            const selection = run.modelSelection;
            const info = selection && ctx.llm && await ctx.llm.resolveModelInfo(selection.provider, selection.model, live).catch(() => undefined);
            live.throwIfAborted();
            currentRun(agent);
            const screenshots = run.screenshots.register([{ attachment }]);
            return info?.inputModalities?.includes('image')
              ? { ...value, screenshots, attachment }
              : { ...value, screenshots, savedImage: attachment, imageNote: '截图已保存供用户查看。当前模型不支持图像输入。' };
          },
        });
      }
      agent.ctx.tools.register({
        name: 'browser_present_screenshots',
        description: 'Select 1–9 screenshots from this turn by screenshots[].id for display after the final answer. Each successful selection replaces the previous one. Gallery keeps the originals. Grid makes a labeled contact sheet.',
        parameters: z.toJSONSchema(screenshotSelectionSchema, { io: 'input' }),
        output: {
          schema: { type: 'object', additionalProperties: true },
          // Display only. Assistant images in model history can break the next request.
          render(_input, { preview }) { return [{ type: 'text', text: preview }]; },
          presentationMeta(_input, { images }) { return { workPaiReplyImages: images }; },
        },
        async execute(input: unknown, exec: ToolExecution): Promise<Record<string, unknown>> {
          const run = currentRun(agent);
          const { preview } = await run.screenshots.present(screenshotSelectionSchema.parse(input), exec.signal);
          currentRun(agent);
          return { preview, images: run.screenshots.current() };
        },
      });
    },
    async close() {
      stopPrepare();
      stopEnd();
      stopIdle();
      await Promise.all([...runs.keys()].map(id => end(id)));
    },
  };
}
