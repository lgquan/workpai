import type { voicePage, VoiceInput, VoiceMarker } from './voice-page.js';

export type Control = HTMLElement & {
  type?: string;
  form?: HTMLFormElement | null;
  formAction?: string;
  formTarget?: string;
  href?: string;
  value?: string;
  labels?: NodeListOf<HTMLLabelElement> | null;
};
type Description = { name: string; role: string; actionHint?: string | null };
export type BrowserState = {
  refs: Map<string, Description & { node: Control }>;
  next: number;
  page: string;
  voice?: VoiceMarker;
  voicePreview?: VoiceMarker;
};
declare global { var workPaiBrowserPage: BrowserState | undefined; }
export type PageTarget = { name: string; role?: string } | { ref: string };
type Step = {
  action: 'click' | 'fill' | 'press' | 'scroll' | 'wait';
  target?: PageTarget;
  text?: string;
  key?: string;
  direction?: 'up' | 'down';
};
export type StepInput = {
  step: Step; expected?: string; destination?: string; approved?: boolean; fullAccess?: boolean;
};
export type PageOutcome = {
  ok?: boolean; confirm?: boolean; ref?: string; destination?: string; error?: string;
  [field: string]: unknown;
};
type PageInput = StepInput | VoiceInput | { query?: string; resetRefs?: boolean };

// Executed in a dedicated isolated world of the bound Chromium guest.
export function browserPage(command: 'inspect' | 'voice' | 'act' | 'plan' | 'snapshot', input: PageInput,
  origin: string, voice?: typeof voicePage): PageOutcome {
  if (location.origin !== origin || !document.body) return { error: '页面已导航或尚未就绪。' };
  const state: BrowserState = globalThis.workPaiBrowserPage ??= {
    refs: new Map(), next: 0, page: crypto.getRandomValues(new Uint32Array(2)).join('-'),
  };
  if (command === 'voice' && 'kind' in input && (input.kind === 'clear' || input.kind === 'clearPreview')) {
    if (state.voicePreview?.runId === input.runId) state.voicePreview.clear();
    if (input.kind === 'clear' && state.voice?.runId === input.runId) state.voice.clear();
    return { status: 'stopped' };
  }
  function remember(node: Control, description: Description) {
    const ref = `${state.page}-e${++state.next}`;
    state.refs.set(ref, { node, ...description });
    if (state.refs.size > 400) {
      const first = state.refs.keys().next();
      if (!first.done) state.refs.delete(first.value);
    }
    return ref;
  }
  const clean = (value: unknown) => String(value ?? '').replace(/\s+/gu, ' ').trim();
  const visible = (node: Element) => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const nodes = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=searchbox],[role=textbox],[contenteditable=true]';
  const inputRole: Record<string, string> = { button: 'button', submit: 'button', reset: 'button', search: 'searchbox',
    checkbox: 'checkbox', radio: 'radio', number: 'spinbutton', range: 'slider', image: 'button' };
  const role = (node: Control) => node.getAttribute('role') || ({
    A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button',
  } as Record<string, string>)[node.tagName] || inputRole[node.type ?? ''] || 'textbox';
  const name = (node: Control) => clean(node.getAttribute('aria-label')
    || node.getAttribute('aria-labelledby')?.split(/\s+/u).map(id => document.getElementById(id)?.innerText).join(' ')
    || Array.from(node.labels ?? [], label => label.innerText).join(' ')
    || node.getAttribute('placeholder') || node.innerText
    || (role(node) === 'button' && node.tagName === 'INPUT' ? node.value : '') || node.getAttribute('title')).slice(0, 180);
  const describe = (node: Control) => ({ role: role(node), name: name(node) });
  const sensitive = (node: Control) => node instanceof HTMLInputElement && (node.type === 'password'
    || /(?:password|one-time-code|^cc-)/iu.test(node.autocomplete));
  const verification = /验证码|动态口令|一次性密码|\b(?:otp|captcha|verification code|one[ -]time (?:code|password))\b/iu;
  for (const field of document.querySelectorAll<HTMLInputElement>('input:not([type=hidden])')) {
    if (field.type === 'password' || /password|one-time-code/iu.test(field.autocomplete)
      || verification.test([field.placeholder, field.getAttribute('aria-label'), field.name, field.id].join(' '))) {
      if (visible(field)) {
        state.voicePreview?.clear();
        state.voice?.clear();
        return { status: 'needs_user' };
      }
    }
  }
  if (command === 'inspect') return { documentId: state.page, url: location.href };
  if (command === 'voice') {
    if (!voice || !('kind' in input)) return { status: 'unavailable' };
    return voice(input, { state, visible, describe, remember, operate: (kind, args) => browserPage(kind, args, origin) });
  }
  const matches = (node: Control, target: { role?: string; name: string }) => visible(node) && !sensitive(node)
    && (!target.role || role(node) === target.role) && name(node).toLowerCase() === target.name.toLowerCase();
  function resolveTarget(target?: PageTarget) {
    if (!target) return [];
    if ('ref' in target) {
      const saved = state.refs.get(target.ref);
      return saved?.node.isConnected && matches(saved.node, saved) ? [saved.node] : [];
    }
    return [...document.querySelectorAll<Control>(nodes)].filter(node => matches(node, target));
  }
  function snapshot(query = '') {
    const root = document.querySelector<HTMLElement>('main,[role=main]') ?? document.body;
    const text = root.innerText.trim();
    const offset = query ? text.toLowerCase().indexOf(query.toLowerCase()) : 0;
    const start = Math.max(0, offset - (query ? 900 : 0));
    const controls = [];
    for (const node of document.querySelectorAll<Control>(nodes)) {
      if (!visible(node) || sensitive(node)) continue;
      const description = describe(node);
      if (query && !description.name.toLowerCase().includes(query.toLowerCase())) continue;
      const ref = remember(node, description);
      controls.push({ ref, ...description, section: clean(node.closest('form,nav,section,[role=search]')
        ?.querySelector<HTMLElement>('legend,h1,h2,h3')?.innerText).slice(0, 100) || undefined });
      if (controls.length === 60) break;
    }
    return { title: document.title.slice(0, 300), url: location.href, text: offset < 0 ? '' : text.slice(start, start + 6500),
      truncated: offset >= 0 && (start > 0 || text.length > start + 6500), controls };
  }
  if (command === 'snapshot') {
    if ('resetRefs' in input && input.resetRefs) state.refs.clear();
    return snapshot('query' in input ? input.query : undefined);
  }
  if (!('step' in input)) return { error: '缺少网页操作步骤。' };
  const { action, target, text, key, direction } = input.step;
  if (action === 'wait') {
    const root = document.querySelector<HTMLElement>('main,[role=main]') ?? document.body;
    const ready = text ? root.innerText.toLowerCase().includes(text.toLowerCase())
      : resolveTarget(target).length === 1;
    return { ready };
  }
  if (action === 'scroll') {
    if (command === 'act') window.scrollBy(0, Math.round(innerHeight * (direction === 'up' ? -0.8 : 0.8)));
    return { ok: true };
  }
  const [node, duplicate] = resolveTarget(target);
  if (duplicate) return { error: '找到多个同名控件，请重新查看页面并使用控件引用。' };
  if (!node || node.matches(':disabled,[aria-disabled=true]') || node.closest('[inert]')) {
    return { error: '控件已失效或无法操作，请重新查看页面。' };
  }
  const label = name(node);
  const expected = input.expected && state.refs.get(input.expected);
  if (input.expected && (!expected || expected.node !== node || !matches(node, expected))) {
    return { error: '确认后控件发生变化，请重新查看页面。' };
  }
  if (action === 'fill' && (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
      || node.readOnly || (node instanceof HTMLInputElement && !['text', 'search', 'email', 'tel', 'url', 'number'].includes(node.type ?? '')))) {
    return { error: '请选择可编辑的文字输入框。' };
  }
  const form = node.form;
  const link = action === 'click' && node instanceof HTMLAnchorElement && node.hasAttribute('href')
    && !node.hasAttribute('download') && !node.target && URL.parse(node.href);
  const navigation = link && ['http:', 'https:'].includes(link.protocol) && !link.username && !link.password;
  const formAction = node.hasAttribute('formaction') && 'formAction' in node ? node.formAction : form?.action;
  const destination = navigation ? link.href : formAction;
  const activate = action === 'click' || (action === 'press' && key === 'Enter');
  const submit = form && activate && (['submit', 'image'].includes(node.type ?? '')
    || (action === 'press' && node instanceof HTMLInputElement));
  const searchLabel = /^(?:搜索|搜寻|查询|查找|search\b|find\b)/iu.test(label);
  const searchForm = form?.getAttribute('role') === 'search';
  const searchField = node instanceof HTMLInputElement && (role(node) === 'searchbox'
    || (node.type === 'text' && (searchLabel || searchForm)));
  const searchButton = role(node) === 'button' && (searchLabel || (submit && searchForm));
  const search = (searchField || searchButton) && (!form || (form.method === 'get' && !form.target && !('formTarget' in node && node.formTarget)
    && !node.hasAttribute('formmethod') && URL.parse(destination ?? '')?.origin === origin));
  const menuLabel = /^(?:展开菜单|打开菜单|收起菜单|菜单|下一页|上一页|(?:open |close )?menu|next page|previous page)$/iu.test(label);
  const menu = action === 'click' && !submit && (menuLabel || node.tagName === 'SUMMARY' || node.hasAttribute('aria-expanded')
    || node.matches('[aria-haspopup="menu"],[aria-haspopup="true"],[role="tab"]')
    || (origin === 'https://github.com' && !form && node.matches('button[aria-label="Open user navigation menu"]')
      && node.closest('header, [role=banner], .AppHeader')));

  // Evaluate the control again at execution time, including implicit submission with Enter.
  const destructive = /删除|移除|清空|销毁|注销|撤销|解绑|重置|\b(?:delete|remove|erase|destroy|revoke|reset|uninstall|discard|clear all)\b/iu;
  const external = /发布|发送|提交|保存|转发|分享|邀请|授权|确认|同意|合并|上传|\b(?:publish|send|save|share|invite|authorize|confirm|approve|merge|upload|deploy)\b|\bpost (?:comment|reply|message|now)\b|^(?:post|release)$/iu;
  const payment = /支付|付款|转账|购买|下单|结算|订阅|充值|打赏|\b(?:pay|payment|purchase|buy|checkout|transfer|subscribe|place order)\b/iu;
  const hasImpact = (value: unknown) => {
    const intent = clean(value).replace(/([a-z])([A-Z])/gu, '$1 $2').replace(/[_-]/gu, ' ');
    return destructive.test(intent) || external.test(intent) || payment.test(intent)
      || (!search && /\bsubmit\b|^(?:ok|yes|确定|是)$/iu.test(intent));
  };
  const targetUrl = destination && URL.parse(destination);
  const actionHint = node.getAttribute('data-action');
  const consequential = activate && (
    [label, node.innerText, node.title, node.getAttribute('name'), node.id, actionHint].some(hasImpact)
    || (targetUrl && (navigation || submit) && [targetUrl.pathname, targetUrl.searchParams.get('action')].some(hasImpact))
  );
  const ambiguous = activate && ((!label && role(node) === 'button' && !menu && !search)
    || (node instanceof HTMLAnchorElement && !navigation));
  const automatic = navigation || search || menu || input.fullAccess === true;
  const confirm = !automatic || Boolean(consequential || ambiguous || (submit && !search));
  if (command === 'plan') {
    const ref = remember(node, { ...describe(node), actionHint });
    return { ok: true, confirm, label, ref, destination };
  }
  if (!expected || expected.actionHint !== actionHint) {
    return { error: '控件的操作已变化，请重新查看页面。' };
  }
  if (input.destination !== destination) return { error: '控件的目标地址已变化，请重新查看页面。' };
  if (confirm && !input.approved) return { error: '控件需要用户确认。' };
  if (action === 'fill') {
    node.focus({ preventScroll: true });
    const prototype = node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const set = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
    if (!set) return { error: '输入框无法设置值。' };
    set.call(node, text);
    node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (action === 'click') {
    if (navigation) location.assign(link.href);
    else {
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      node.click();
    }
  } else if (action === 'press') {
    node.focus({ preventScroll: true });
    const proceed = node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, composed: true }));
    if (proceed && key === 'Enter' && form && node instanceof HTMLInputElement) form.requestSubmit();
    node.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, composed: true }));
  }
  return { ok: true, label };
}
