import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { browserPage } from './page.js';
import { voicePage } from './voice-page.js';

const isolatedWorld = 671;

type AnyRecord = Record<string, unknown>;
type BrowserGuest = {
  isDestroyed(): boolean;
  getURL(): string;
  getTitle(): string;
  isLoadingMainFrame(): boolean;
  executeJavaScriptInIsolatedWorld(world: number, scripts: readonly { code: string }[]): Promise<PageResult>;
  capturePage(rect?: unknown, options?: { stayHidden?: boolean }): Promise<CapturedImage>;
};
type CapturedImage = {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width: number }): CapturedImage;
  toJPEG(quality: number): { toString(encoding: 'base64'): string };
};
type PageResult = {
  status?: string;
  lease?: string;
  documentId?: string;
  url?: string;
  origin?: string;
  ready?: boolean;
  confirm?: boolean;
  label?: string;
  ref?: string;
  destination?: unknown;
  binding?: AnyRecord;
  error?: string;
  [key: string]: unknown;
};
type RendererResult = PageResult & {
  status?: string;
  closedLeases?: string[];
  closed?: number;
  skipped?: number;
};
type BrowserOwner = { send(channel: 'official:browser-control', payload: AnyRecord): void };
type BrowserRun = { tabs: Map<string, string | undefined>; inspected: Map<string, string>; current?: string; revealed: boolean };
type Handoff = { id: string; runId: string; origin: string };
type CloseTarget = { kind: 'current' } | { kind: 'tab'; tab: string } | { kind: 'matching'; query: string } | { kind: 'all' };
type Operation = 'read' | 'open' | 'close' | 'act' | 'screenshot' | 'handoff' | 'resume' | 'capture' | 'end' | 'cancel_handoff' | 'voice';
type BrowserInput = AnyRecord & { tab?: string; url?: string; query?: string; steps?: readonly BrowserStep[]; target?: CloseTarget; origin?: string; id?: string; kind?: string; preview?: boolean };
type BrowserStep = { action: 'fill' | 'click' | 'press' | 'scroll' | 'wait'; text?: string; key?: string; target?: AnyRecord; timeoutMs?: number };
type ConfirmAction = (details: AnyRecord) => Promise<boolean | undefined> | boolean | undefined;
type BrowserRequest = { operation: Operation; sessionId: string; runId: string; target?: { lease: string; origin?: string; documentId?: string; url?: string }; input: BrowserInput; access?: string };
type BrowserResolveGuest = (lease: string) => BrowserGuest | undefined;

function address(value: string): URL | undefined {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : undefined;
}

export function createBrowserControl(owner: BrowserOwner, resolveGuest: BrowserResolveGuest) {
  const pending = new Map<string, { resolve(value: RendererResult): void; reject(reason: unknown): void; kind: string; sessionId: string }>();
  const busy = new Set<string>();
  const runs = new Map<string, BrowserRun>();
  const handoffs = new Map<string, Handoff>();
  const closing = new Set<string>();

  function rendererResult(id: string, result: RendererResult) {
    pending.get(id)?.resolve(result);
  }

  async function renderer(kind: string, sessionId: string, details: AnyRecord, signal: AbortSignal): Promise<RendererResult> {
    const requestId = randomUUID();
    let resolve!: (value: RendererResult) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<RendererResult>((resolveValue, rejectValue) => { resolve = resolveValue; reject = rejectValue; });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(kind === 'open' ? 9000 : 700)]);
    const abort = () => reject(deadline.reason);
    deadline.throwIfAborted();
    deadline.addEventListener('abort', abort, { once: true });
    pending.set(requestId, { resolve, reject, kind, sessionId });
    try {
      owner.send('official:browser-control', { id: requestId, kind, sessionId, ...details });
      return await promise;
    } finally {
      deadline.removeEventListener('abort', abort);
      pending.delete(requestId);
    }
  }

  async function closeTabs(sessionId: string, run: BrowserRun, target: CloseTarget, signal: AbortSignal): Promise<AnyRecord> {
    if ([...pending.values()].some(request => request.kind === 'open' && request.sessionId === sessionId)) {
      throw new Error('本会话正在打开网页，请等标签页打开后再关闭。');
    }
    const lease = target.kind === 'current' ? run.current
      : target.kind === 'tab' ? target.tab : undefined;
    if (['current', 'tab'].includes(target.kind) && (!lease || !run.tabs.has(lease))) {
      throw new Error('本轮没有绑定要关闭的浏览器标签。可以按标签标题或网址指定。');
    }
    closing.add(sessionId);
    try {
      const result = await renderer('close', sessionId, {
        target, lease, protectedLeases: [...new Set([...busy, ...handoffs.keys()])],
      }, signal);
      if (!result?.status) throw new Error('请打开本条会话后再关闭右侧浏览器标签。');
      const { closedLeases = [], ...summary } = result;
      for (const active of runs.values()) {
        for (const closed of closedLeases) {
          active.tabs.delete(closed);
          active.inspected.delete(closed);
        }
        if (active.current && closedLeases.includes(active.current)) active.current = undefined;
      }
      return summary;
    } finally {
      closing.delete(sessionId);
    }
  }

  async function confirm(guest: BrowserGuest, page: PageResult, action: string, confirmAction: ConfirmAction | undefined, signal: AbortSignal, details: AnyRecord = {}) {
    signal.throwIfAborted();
    const allowed = await confirmAction?.({
      action, origin: page.origin, title: guest.getTitle().slice(0, 180), ...details,
    });
    signal.throwIfAborted();
    if (allowed !== true) return false;
    const current = await inspectPage(guest, signal);
    if (page.documentId !== current.documentId || page.url !== current.url) {
      throw new Error('等待确认期间网页发生变化，请重新查看页面。');
    }
    return true;
  }

  function getGuest(lease: string): BrowserGuest {
    const guest = resolveGuest(lease);
    if (!guest || guest.isDestroyed()) throw new Error('绑定的浏览器标签已关闭或失效。');
    return guest;
  }

  async function evaluate(guest: BrowserGuest, origin: string, command: string, input: AnyRecord, signal: AbortSignal): Promise<PageResult> {
    signal.throwIfAborted();
    if (address(guest.getURL())?.origin !== origin) throw new Error('标签已跳转到其他站点，请先查看新页面。');
    const handler = command === 'voice' ? `,${voicePage.toString()}` : '';
    const code = `(${browserPage.toString()})(${JSON.stringify(command)},${JSON.stringify(input)},${JSON.stringify(origin)}${handler})`;
    const result = await guest.executeJavaScriptInIsolatedWorld(isolatedWorld, [{ code }]);
    signal.throwIfAborted();
    if (result?.error) throw new Error(result.error);
    return result;
  }

  async function inspectPage(guest: BrowserGuest, signal: AbortSignal): Promise<PageResult & { origin: string }> {
    const expiry = Date.now() + 4500;
    while (guest.isLoadingMainFrame() && Date.now() < expiry) await delay(80, undefined, { signal });
    const url = address(guest.getURL());
    if (!url) throw new Error('网页尚未加载完成。');
    return { ...await evaluate(guest, url.origin, 'inspect', {}, signal), origin: url.origin };
  }

  async function screenshot(guest: BrowserGuest, origin: string, signal: AbortSignal, target?: AnyRecord): Promise<PageResult> {
    const before = await evaluate(guest, origin, 'inspect', {}, signal);
    if (before.status === 'needs_user') return before;
    if (target && (target.documentId !== before.documentId || target.url !== before.url)) return { status: 'stale' };
    let image = await guest.capturePage(undefined, { stayHidden: true });
    const after = await evaluate(guest, origin, 'inspect', {}, signal);
    if (after.status === 'needs_user') return after;
    if (before.documentId !== after.documentId || before.url !== after.url) {
      throw new Error('截图期间网页发生跳转，请重新查看当前页面。');
    }
    if (image.isEmpty()) throw new Error('网页当前无法截图，请打开对应的右侧标签后重试。');
    const { width, height } = image.getSize();
    const scale = 1600 / Math.max(width, height);
    if (scale < 1) image = image.resize({ width: Math.max(1, Math.round(width * scale)) });
    return { url: after.url, width: image.getSize().width, height: image.getSize().height,
      image: { data: image.toJPEG(82).toString('base64'), mimeType: 'image/jpeg' } };
  }

  async function runSteps(guest: BrowserGuest, origin: string, input: BrowserInput & { steps: readonly BrowserStep[] }, signal: AbortSignal, confirmAction: ConfirmAction | undefined, fullAccess: boolean): Promise<PageResult> {
    const completed: AnyRecord[] = [];
    for (const [index, step] of input.steps.entries()) {
      try {
        if (step.action === 'wait') {
          const expiry = Date.now() + (step.timeoutMs ?? 4500);
          while (true) {
            const result = await evaluate(guest, origin, 'plan', { step }, signal);
            if (result.status === 'needs_user') return { ...result, completed };
            if (result.ready) break;
            if (Date.now() >= expiry) throw new Error('等待页面结果超时，请先核对提交是否已生效。');
            await delay(125, undefined, { signal });
          }
          completed.push({ index, action: step.action });
          continue;
        }
        const plan = await evaluate(guest, origin, 'plan', { step, fullAccess }, signal);
        if (plan.status === 'needs_user') return { ...plan, completed };
        if (plan.confirm) {
          const page = await evaluate(guest, origin, 'inspect', {}, signal);
          if (page.status === 'needs_user') return { ...page, completed };
          if (!await confirm(guest, { ...page, origin }, step.action, confirmAction, signal, {
            label: plan.label, preview: step.text?.slice(0, 400) ?? step.key,
          })) throw new Error('用户取消了此步骤。');
        }
        const result = await evaluate(guest, origin, 'act', {
          step, fullAccess, expected: plan.ref, approved: plan.confirm, destination: plan.destination,
        }, signal);
        if (result.status === 'needs_user') return { ...result, completed };
        completed.push({ index, action: step.action, target: result.label });
      } catch (error: unknown) {
        signal.throwIfAborted();
        return { status: 'stopped', completed, failedStep: index, reason: error instanceof Error ? error.message : String(error) };
      }
    }
    return { status: 'completed', completed };
  }

  // Voice actions never reveal an old tab. The selected, visible guest must still match the initial binding.
  async function voice(sessionId: string, runId: string, target: BrowserRequest['target'], input: BrowserInput, access: string | undefined, signal: AbortSignal): Promise<PageResult> {
    const clear = input.kind === 'clear' || input.kind === 'clearPreview';
    if (!clear && !['read-only', 'workspace-write', 'full-access'].includes(access ?? '')) return { status: 'needs_user' };
    const selected = () => renderer('voice', sessionId, {}, signal);
    const { lease } = (clear ? target : await selected()) ?? {};
    if (!lease || (target && lease !== target.lease)) return { status: target ? 'stale' : 'unavailable' };
    if (!clear && (busy.has(lease) || closing.has(sessionId))) return { status: 'busy' };
    if (!clear && handoffs.has(lease)) return { status: 'needs_user' };
    const guest = getGuest(lease);
    const url = address(guest.getURL());
    if (!url || guest.isLoadingMainFrame() || (target && target.origin !== url.origin)) return { status: 'stale' };
    // A canceled preview can still be finishing in Chromium after the host has discarded its reply.
    // It only paints an overlay. Let the final command follow it immediately in the same isolated world.
    const lock = !clear && !input.preview;
    if (lock) busy.add(lease);
    try {
      if (input.kind === 'screenshot') {
        if (!target) return { status: 'unavailable' };
        const result = await screenshot(guest, url.origin, signal, target);
        if ((await selected())?.lease !== lease) return { status: 'stale' };
        return result;
      }
      const result = await evaluate(guest, url.origin, 'voice', {
        ...input, runId, target, allowClick: access === 'full-access',
      }, signal);
      if (result.status === 'ready' && result.binding) result.binding.lease = lease;
      return result;
    } finally {
      if (lock) busy.delete(lease);
    }
  }

  async function handle({ operation, sessionId, runId, target, input, access }: BrowserRequest, signal: AbortSignal, confirmAction?: ConfirmAction): Promise<unknown> {
    if (operation === 'voice') return voice(sessionId, runId, target, input, access, signal);
    if (operation === 'capture') {
      const { lease } = await renderer('capture', sessionId, {}, signal) ?? {};
      const url = lease && address(getGuest(lease).getURL());
      return url ? { lease, origin: url.origin } : undefined;
    }
    if (operation === 'end') {
      runs.delete(runId);
      for (const [lease, handoff] of handoffs) {
        if (handoff.runId === runId) handoffs.delete(lease);
      }
      return;
    }
    if (operation === 'cancel_handoff') {
      const tab = input.tab;
      const handoff = tab ? handoffs.get(tab) : undefined;
      if (tab && handoff?.runId === runId && handoff.id === input.id) handoffs.delete(tab);
      return;
    }
    if (closing.has(sessionId)) throw new Error('本会话正在关闭浏览器标签，请稍后再试。');
    let run = runs.get(runId);
    if (!run) {
      run = { tabs: new Map(), inspected: new Map(), current: target?.lease, revealed: false };
      if (target) run.tabs.set(target.lease, undefined);
      runs.set(runId, run);
    }
    if (operation === 'close') {
      if (!input.target) throw new Error('请选择要关闭的浏览器标签。');
      return closeTabs(sessionId, run, input.target, signal);
    }
    let lease = input.tab ?? run.current;
    if (operation === 'open') {
      if (!input.url) throw new Error('请输入有效的 HTTP 或 HTTPS 网页地址。');
      const url = address(input.url);
      if (!url) throw new Error('请输入有效的 HTTP 或 HTTPS 网页地址。');
      ({ lease } = await renderer('open', sessionId, { url: url.href }, signal) ?? {});
      if (!lease) throw new Error('请先打开本条会话，再新建右侧网页标签。');
      run.tabs.set(lease, url.origin);
      run.current = lease;
      run.revealed = true;
    }
    if (!lease || !run.tabs.has(lease)) throw new Error('本轮没有绑定浏览器标签。先选中右侧的网页重新发送，或指定要打开的网址。');
    const handoff = handoffs.get(lease);
    if (operation === 'resume') {
      if (handoff?.runId !== runId || handoff.id !== input.id) throw new Error('此浏览器接管请求已经结束。');
    } else if (handoff) {
      throw new Error('这个浏览器标签正在等待用户完成操作。');
    }
    if (busy.has(lease)) throw new Error('这个浏览器标签已有操作在执行，请稍后再试。');
    busy.add(lease);
    try {
      let guest;
      const deadline = Date.now() + 7000;
      while (operation === 'open' && Date.now() < deadline) {
        guest = resolveGuest(lease);
        if (guest && address(guest.getURL()) && !guest.isLoadingMainFrame()) break;
        await delay(80, undefined, { signal });
      }
      guest = getGuest(lease);
      const currentPage = await inspectPage(guest, signal);
      const { origin, status } = currentPage;
      const inspected = run.inspected.get(lease);
      if (operation === 'handoff' && (input.origin ? input.origin !== origin : status !== 'needs_user' && inspected !== origin)) {
        throw new Error('请先查看当前网页，再请求用户接管。');
      }
      if (!run.revealed || operation === 'handoff') {
        const { lease: shown } = await renderer('reveal', sessionId, { lease }, signal).catch(() => undefined) ?? {};
        signal.throwIfAborted();
        if (shown === lease) run.revealed = true;
      }
      if (operation === 'handoff') {
        const id = randomUUID();
        handoffs.set(lease, { id, runId, origin });
        return { tab: lease, origin, id };
      }
      if (status === 'needs_user') return { status, tab: lease, origin };

      if (operation === 'act' && inspected !== origin) throw new Error('请先查看当前页面，再操作其中的控件。');
      const canRead = ['read-only', 'workspace-write', 'full-access'].includes(access ?? '') || inspected === origin
        || (operation === 'open' && run.tabs.get(lease) === origin)
        || (operation === 'resume' && (handoff?.origin === origin || run.tabs.get(lease) === origin));
      if (!canRead) {
        const action = operation === 'screenshot' ? 'screenshot' : 'read';
        if (!await confirm(guest, currentPage, action, confirmAction, signal)) throw new Error('用户取消了网页读取。');
      }
      run.inspected.set(lease, origin);
      if (operation === 'screenshot') return { tab: lease, origin, ...await screenshot(guest, origin, signal) };
      let action;
      if (operation === 'act') {
        const steps = input.steps;
        if (!steps) throw new Error('请提供要执行的浏览器操作步骤。');
        action = await runSteps(guest, origin, { ...input, steps }, signal, confirmAction, access === 'full-access');
        if (action.status === 'needs_user') return { tab: lease, origin, ...action };
        const next = await inspectPage(guest, signal).catch(() => undefined);
        signal.throwIfAborted();
        if (next?.status === 'needs_user') return { ...action, tab: lease, origin: next.origin, status: next.status };
        if (next?.origin !== origin) return { tab: lease, ...action, note: '页面已改变，请重新查看标签页。' };
      }
      const readPage = evaluate(guest, origin, 'snapshot', { query: input.query, resetRefs: operation === 'resume' }, signal);
      const page = action ? await readPage.catch(() => undefined) : await readPage;
      signal.throwIfAborted();
      if (!page) return { tab: lease, ...action, note: '页面已改变，请重新查看标签页。' };
      return page.status === 'needs_user' ? { ...action, tab: lease, origin, status: page.status }
        : { tab: lease, ...action, page };
    } finally {
      if (operation === 'resume') handoffs.delete(lease);
      busy.delete(lease);
    }
  }

  return { handle, rendererResult };
}
