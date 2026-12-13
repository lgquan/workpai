// Executed in a dedicated isolated world of the bound Chromium guest.
export function browserPage(command, input, origin) {
  if (location.origin !== origin || !document.body) return { error: '页面已导航或尚未就绪。' };
  const state = globalThis.workPaiBrowserPage ??= {
    refs: new Map(), next: 0, page: crypto.getRandomValues(new Uint32Array(2)).join('-'),
  };
  function remember(node, description) {
    const ref = `${state.page}-e${++state.next}`;
    state.refs.set(ref, { node, ...description });
    if (state.refs.size > 400) state.refs.delete(state.refs.keys().next().value);
    return ref;
  }
  const clean = value => String(value ?? '').replace(/\s+/gu, ' ').trim();
  const visible = node => node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const nodes = 'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=searchbox],[role=textbox],[contenteditable=true]';
  const inputRole = { button: 'button', submit: 'button', reset: 'button', search: 'searchbox',
    checkbox: 'checkbox', radio: 'radio', number: 'spinbutton', range: 'slider', image: 'button' };
  const role = node => node.getAttribute('role') || ({
    A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button',
  })[node.tagName] || inputRole[node.type] || 'textbox';
  const name = node => clean(node.getAttribute('aria-label')
    || node.getAttribute('aria-labelledby')?.split(/\s+/u).map(id => document.getElementById(id)?.innerText).join(' ')
    || Array.from(node.labels ?? [], label => label.innerText).join(' ')
    || node.getAttribute('placeholder') || node.innerText
    || (role(node) === 'button' && node.tagName === 'INPUT' ? node.value : '') || node.getAttribute('title')).slice(0, 180);
  const describe = node => ({ role: role(node), name: name(node) });
  const sensitive = node => node instanceof HTMLInputElement && (node.type === 'password'
    || /(?:password|one-time-code|^cc-)/iu.test(node.autocomplete));
  const authentication = [...document.querySelectorAll('input[type=password],input[autocomplete~="current-password"],input[autocomplete~="new-password"],input[autocomplete~="one-time-code"]')]
    .some(visible);
  if (authentication) return { status: 'needs_user' };
  if (command === 'inspect') return { documentId: state.page, url: location.href };
  const matches = (node, target) => visible(node) && !sensitive(node)
    && (!target.role || role(node) === target.role) && name(node).toLowerCase() === target.name.toLowerCase();
  function resolveTarget(target) {
    if (target.ref) {
      const saved = state.refs.get(target.ref);
      return saved?.node.isConnected && matches(saved.node, saved) ? [saved.node] : [];
    }
    return [...document.querySelectorAll(nodes)].filter(node => matches(node, target));
  }
  function snapshot(query = '') {
    const root = document.querySelector('main,[role=main]') ?? document.body;
    const text = root.innerText.trim();
    const offset = query ? text.toLowerCase().indexOf(query.toLowerCase()) : 0;
    const start = Math.max(0, offset - (query ? 900 : 0));
    const controls = [];
    for (const node of document.querySelectorAll(nodes)) {
      if (!visible(node) || sensitive(node)) continue;
      const description = describe(node);
      if (query && !description.name.toLowerCase().includes(query.toLowerCase())) continue;
      const ref = remember(node, description);
      controls.push({ ref, ...description, section: clean(node.closest('form,nav,section,[role=search]')
        ?.querySelector('legend,h1,h2,h3')?.innerText).slice(0, 100) || undefined });
      if (controls.length === 60) break;
    }
    return { title: document.title.slice(0, 300), url: location.href, text: offset < 0 ? '' : text.slice(start, start + 6500),
      truncated: offset >= 0 && (start > 0 || text.length > start + 6500), controls };
  }
  if (command === 'snapshot') {
    if (input.resetRefs) state.refs.clear();
    return snapshot(input.query);
  }
  const { action, target, text, key, direction } = input.step;
  if (action === 'wait') {
    const root = document.querySelector('main,[role=main]') ?? document.body;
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
  if (input.expected && (state.refs.get(input.expected)?.node !== node || !matches(node, state.refs.get(input.expected)))) {
    return { error: '确认后控件发生变化，请重新查看页面。' };
  }
  if (action === 'fill' && (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
      || node.readOnly || (node instanceof HTMLInputElement && !['text', 'search', 'email', 'tel', 'url', 'number'].includes(node.type)))) {
    return { error: '请选择可编辑的文字输入框。' };
  }
  const form = node.form;
  const search = (role(node) === 'searchbox' || form?.getAttribute('role') === 'search')
    && form?.method === 'get' && new URL(form.action, location.href).origin === origin
    && !form.target && node instanceof HTMLInputElement;
  const link = action === 'click' && node instanceof HTMLAnchorElement && node.hasAttribute('href')
    && !node.hasAttribute('download') && !node.target && URL.parse(node.href);
  const navigation = link && ['http:', 'https:'].includes(link.protocol) && !link.username && !link.password;
  const githubAccountMenu = action === 'click' && origin === 'https://github.com' && !form
    && node.matches('button[aria-label="Open user navigation menu"]')
    && node.closest('header, [role=banner], .AppHeader');
  const confirm = !navigation && !githubAccountMenu && !(search && (action === 'fill' || (action === 'press' && key === 'Enter')));
  const destination = navigation ? link.href : form?.action;
  if (command === 'plan') {
    const ref = remember(node, describe(node));
    return { ok: true, confirm, label, ref, destination };
  }
  if (input.destination !== destination) return { error: '控件的目标地址已变化，请重新查看页面。' };
  if (confirm && !input.approved) return { error: '控件需要用户确认。' };
  if (action === 'fill') {
    node.focus({ preventScroll: true });
    const prototype = node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, text);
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
