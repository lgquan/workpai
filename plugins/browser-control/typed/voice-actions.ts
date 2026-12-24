type Scroll = { kind: 'scroll'; direction: 'up' | 'down'; amount: number; previous?: number };
type Find = { kind: 'find'; name: string; color?: string; click: boolean; requirePreview?: number; preview?: boolean; revision?: number };
type Action = Scroll | Find | { kind: 'pick'; next?: boolean; index?: number; click?: boolean };
type Request = Action | { kind: 'bind' | 'clear' | 'clearPreview' | 'screenshot' } | { kind: 'context'; nearby: boolean; excerpt: boolean };
type Binding = { lease: string; documentId?: string; origin?: string; url?: string };
type Result = {
  status?: string; binding?: Binding; count?: number; label?: string; before?: number; after?: number;
  context?: string; image?: { data: string; mimeType: string };
};
type VoiceOptions = {
  sessionId: string; language?: string; access?: string; onStop?(): void;
  controlBrowser?(request: {
    operation: 'voice'; input: Request; target?: Binding; runId: string; sessionId: string; access: string;
  }, signal: AbortSignal): Promise<Result | undefined>;
};

import { randomUUID } from 'node:crypto';

const ordinal = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];
const englishOrdinal = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth'];
const colors: Record<string, string> = { 蓝: 'blue', 绿: 'green', 红: 'red', 黄: 'yellow', 青: 'cyan', 紫: 'purple', 橙: 'orange' };

// Only consume complete, local commands. Questions, quotes and compound instructions belong to Marina.
export function command(text: unknown): Action | { kind: 'cancel' } | { kind: 'again' } | undefined {
  if (typeof text !== 'string' || text.length > 100) return;
  const phrase = text.trim().toLowerCase().replace(/[。！!.,，]+$/u, '').trim()
    .replace(/^(?:麻烦|请)?(?:帮我|给我|请)?(?:把页面|把网页|页面|网页)?\s*/u, '')
    .replace(/^please\s+/u, '').replace(/\s+please$/u, '');
  if (/^(?:停|停下|停止|暂停|停一停|等|稍等|等一等|先停)(?:一下|下|吧)?(?:鼠标|滚动|翻页|操作)?$/u.test(phrase)
      || /^(?:(?:先)?(?:不要|别)(?:动|点|点击|下载|操作)(?:了)?|只看(?:看)?|取消刚才的操作|stop|pause|wait|don't click|just look)$/u.test(phrase)) {
    return { kind: 'cancel' };
  }
  if (/^(?:再(?:来|翻|滚)?(?:一点点?|一下)|继续(?:翻|滚动)?|a little more|more|again|continue)$/u.test(phrase)) {
    return { kind: 'again' };
  }
  if (/^(?:换(?:另一个|下一个)|另一个|the other one|next one)$/u.test(phrase)) return { kind: 'pick', next: true };
  const scroll = /^(?:再)?(?:往|向)?(上|下)(?:翻|滑动?|滚动?|拉)(?:一下|一点点?|一页|半页|一屏|一些)?(?:吧)?$/u.exec(phrase)
    ?? /^(?:再)?(?:往|向)(上|下)(?:一点点?|一些)$/u.exec(phrase)
    ?? /^(?:scroll|page)\s+(up|down)(?:\s+(?:a bit|a little|one page))?$/u.exec(phrase);
  if (scroll) {
    const direction = ['上', 'up'].includes(scroll[1]) ? 'up' : 'down';
    const amount = /半页/u.test(phrase) ? 0.5 : /一页|一屏|page/u.test(phrase) ? 0.8 : 0.22;
    return { kind: 'scroll', direction, amount };
  }
  if (/^(?:点一下|点击|点它|点击它|点这个|click|click it)$/u.test(phrase)) return { kind: 'pick', click: true };
  const choice = /^(点一下|点击|点|选中|选择|选|指一下|指)?第([一二三四五六七八九1-9])个(?:按钮|链接)?$/u.exec(phrase)
    ?? /^(?:(click|choose|select|show)\s+)?(?:the\s+)?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)(?: one)?$/u.exec(phrase);
  if (choice) {
    const index = /\d/u.test(choice[2]) ? Number(choice[2]) - 1 : Math.max(ordinal.indexOf(choice[2]), englishOrdinal.indexOf(choice[2]));
    return { kind: 'pick', click: /^(?:点|click)/u.test(choice[1]), index };
  }
  const corrected = /^(?:[蓝绿红黄青紫橙]色(?:的)?(?:按钮)?[，…、。 ]*)?(?:改成|换成)([蓝绿红黄青紫橙]色)(?:的)?(?:按钮)?[，, ]*只(?:指出来|标出来|看)$/u.exec(phrase);
  if (corrected) return { kind: 'find', name: '', color: colors[corrected[1][0]], click: false };
  const find = /^(指一下|指出来?|指给我看|标出|标一下|高亮|点一下|点击|点)(?:那个|这个)?\s*([^，。!?？；,;]{1,48}?)(?:在(?:哪儿?|哪里)|的位置)?[？?]?$/u.exec(phrase)
    ?? /^(show me|highlight|point to|click)\s+(?:the\s+)?([a-z0-9][a-z0-9 _-]{0,47})$/u.exec(phrase);
  if (!find || /项目|会话|聊天|发给|告诉|然后|接着|之后|再帮|不要|如何|怎么|什么|是否|^第[一二三四五六七八九1-9]?$|(?:\band\b|\bthen\b|\bmessage\b)/u.test(find[2])) return;
  const click = /^(?:点|click)/u.test(find[1]);
  if (click && /[?？]|在哪|的位置/u.test(phrase)) return;
  let name = find[2].replace(/(?:按钮|链接| button| link)$/u, '').trim();
  const tint = /^(?:([蓝绿红黄青紫橙])色(?:的)?|(blue|green|red|yellow|cyan|purple|orange)(?: |$))/u.exec(name);
  const color = tint ? colors[tint[1]] ?? tint[2] : undefined;
  if (tint) name = name.slice(tint[0].length).trim();
  if (!name && !color) return;
  return { kind: 'find', name, color, click };
}

export function createVoiceBrowser({ controlBrowser, sessionId, language = 'zh', access = 'read-only', onStop }: VoiceOptions) {
  const runId = randomUUID();
  const localize = (zh: string, en: string) => language === 'en' ? en : zh;
  let target: Binding | undefined;
  let lastScroll: { action: Scroll; position?: number; expires: number } | undefined;
  let pendingPreview: { action: Find; revision: number; settled: Promise<Result | undefined> } | undefined;
  let revision = 0;
  let lifetime = new AbortController();
  let closed = false;

  function resolveCommand(text: string) {
    const action = command(text);
    if (action?.kind === 'again' && /^(?:继续|more|again|continue)[。！!.,， ]*$/iu.test(text.trim())
      && (!lastScroll || Date.now() >= lastScroll.expires)) return;
    return action;
  }

  function feedback(result: Result) {
    const { status, count, label, before, after } = result;
    const messages: Record<string, [string, string]> = {
      ready: ['已连接右侧网页', 'Sidebar page connected'],
      marked: ['已标出目标', 'Target highlighted'],
      ambiguous: ['找到多个目标，请说第几个', 'Which numbered item?'],
      scrolled: ['页面已滚动', 'Page scrolled'],
      boundary: ['页面已到边界', 'Page limit reached'],
      clicked: ['已发出点击', 'Click sent'],
      stopped: ['已停止', 'Stopped'],
      needs_user: ['请在页面上手动操作', 'Please take over on the page'],
      unavailable: ['请在右侧打开网页，再重新开启语音操作', 'Open a sidebar page and restart voice control'],
      stale: ['请重新指定目标，已换页请重新开启语音操作', 'Select the target again. Restart voice control if the page changed.'],
      not_found: ['当前画面没有找到目标', 'Target not found in this view'],
      narrow: ['目标较多，请说得具体一些', 'Please describe the target more precisely'],
      no_direction: ['请先说往上或往下', 'Which direction, up or down?'],
      busy: ['页面正在操作，请稍后再试', 'The page is busy. Please try again.'],
      unverified: ['没有收到操作回执，请核对页面', 'Action result unknown. Please check the page.'],
    };
    const message = localize(...(messages[status ?? ''] ?? messages.unavailable));
    return { status, message, ...(count && { count }), ...(label && { target: label }),
      ...(Number.isFinite(before) && { before, after }) };
  }

  async function send(input: Request, signal?: AbortSignal): Promise<Result> {
    signal?.throwIfAborted();
    if (closed || !controlBrowser) return { status: 'unavailable' };
    const current = lifetime.signal;
    // Let any superseded isolated-world draw finish before the final command checks the same page.
    const pending = pendingPreview;
    if (pending && input.kind !== 'clear') {
      await pending.settled;
      signal?.throwIfAborted();
      if (current.aborted) return { status: 'stopped' };
      // An aborted IPC reply cannot establish that Chromium never displayed a marker.
      if (input.kind === 'find' && input.click && pending.action.name === input.name && pending.action.color === input.color) {
        input = { ...input, requirePreview: pending.revision };
      }
      if (!(input.kind === 'find' && input.preview) && pendingPreview === pending && ['clearPreview', 'scroll', 'pick', 'find'].includes(input.kind)) {
        pendingPreview = undefined;
      }
    }
    const live = AbortSignal.any([current, AbortSignal.timeout(input.kind === 'screenshot' ? 5000 : 1800),
      ...(signal ? [signal] : [])]);
    try {
      const result = await controlBrowser({ operation: 'voice', input, target, runId, sessionId, access }, live);
      live.throwIfAborted();
      return result ?? { status: 'unavailable' };
    } catch {
      signal?.throwIfAborted();
      if (current.aborted) return { status: 'stopped' };
      if (('click' in input && input.click) || input.kind === 'scroll') return { status: 'unverified' };
      return { status: 'unavailable' };
    }
  }

  async function start(signal?: AbortSignal) {
    const result = await send({ kind: 'bind' }, signal);
    if (result.status !== 'ready') return;
    target = result.binding;
    return feedback(result);
  }

  async function stop() {
    onStop?.();
    lifetime.abort();
    lifetime = new AbortController();
    lastScroll = undefined;
    pendingPreview = undefined;
    if (target) await send({ kind: 'clear' });
    return feedback({ status: 'stopped' });
  }

  return {
    start,
    matches: (text: string) => Boolean(resolveCommand(text)),
    async preview(text: string, signal?: AbortSignal) {
      const action = command(text);
      if (!target || action?.kind !== 'find') return;
      const request = send({ ...action, preview: true, revision: ++revision, click: false }, signal);
      pendingPreview = { action, revision, settled: request.catch(() => undefined) };
      return feedback(await request);
    },
    async clearPreview(signal?: AbortSignal) {
      if (target && pendingPreview) await send({ kind: 'clearPreview' }, signal);
    },
    async execute(text: string, signal?: AbortSignal) {
      let action = resolveCommand(text);
      if (!action) return;
      signal?.throwIfAborted();
      if (action.kind === 'cancel') return stop();
      if (!target) return feedback({ status: 'unavailable' });
      if (action.kind === 'again') {
        if (!lastScroll || Date.now() >= lastScroll.expires) return feedback({ status: 'no_direction' });
        action = { ...lastScroll.action, previous: lastScroll.position };
      }
      const result = await send(action, signal);
      lastScroll = result.status === 'scrolled' && action.kind === 'scroll' ? { action, position: result.after, expires: Date.now() + 12_000 } : undefined;
      return feedback(result);
    },
    async readContext(signal: AbortSignal | undefined, { nearby = false, excerpt = false } = {}) {
      if (!target) return;
      const result = await send({ kind: 'context', nearby, excerpt }, signal);
      return result.context;
    },
    async screenshot(signal?: AbortSignal) {
      if (!target) return;
      const result = await send({ kind: 'screenshot' }, signal);
      return result.image;
    },
    stop,
    async close() {
      if (closed) return;
      const cleanup = stop();
      closed = true;
      await cleanup;
      target = undefined;
    },
  };
}
