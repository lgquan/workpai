import type { BrowserState, Control, PageOutcome, StepInput } from './page.js';

type Candidate = {
  node: Control; name: string; role: string; rect: DOMRect;
  tint?: string; destination?: string; action: string | null;
};
export type VoiceMarker = {
  runId: string; clear(): void; query?: string; color?: string; items: Candidate[];
  index?: number; layer: HTMLDivElement; revision?: number; moved?: boolean;
};
export type VoiceInput = {
  runId: string;
  target?: { documentId: string; url: string };
  allowClick?: boolean;
} & (
  | { kind: 'scroll'; previous?: number; amount: number; direction: 'up' | 'down' }
  | { kind: 'bind' | 'clear' | 'clearPreview' }
  | { kind: 'context'; nearby?: boolean; excerpt?: boolean }
  | { kind: 'pick' | 'find'; name?: string; color?: string; index?: number; next?: boolean;
      preview?: boolean; click?: boolean; requirePreview?: number; revision?: number }
);
interface VoiceContext {
  state: BrowserState;
  visible(node: Element): boolean;
  describe(node: Control): { role: string; name: string };
  remember(node: Control, description: { role: string; name: string }): string;
  operate(kind: 'plan' | 'act', args: StepInput): PageOutcome;
}

// Runs in the same isolated world as browserPage. Keep references here, never in the language model.
export function voicePage(input: VoiceInput, { state, visible, describe, remember, operate }: VoiceContext): PageOutcome {
  const { kind, runId, target } = input;
  const title = document.title.trim().slice(0, 60) || location.hostname;
  if (target && (target.documentId !== state.page || target.url !== location.href)) return { status: 'stale' };
  if (kind === 'bind') {
    return { status: 'ready', label: title, binding: { origin: location.origin, url: location.href, documentId: state.page } };
  }
  if (!target) return { status: 'stale' };

  const previous = state.voice?.runId === runId ? state.voice : undefined;
  const preview = state.voicePreview?.runId === runId ? state.voicePreview : undefined;
  if (kind === 'scroll') {
    preview?.clear();
    previous?.clear();
    const before = scrollY;
    if (input.previous !== undefined && before !== input.previous) return { status: 'stale' };
    const delta = Math.round(innerHeight * input.amount) * (input.direction === 'up' ? -1 : 1);
    window.scrollBy({ top: delta, behavior: 'instant' });
    const after = scrollY;
    return { status: before === after ? 'boundary' : 'scrolled', before, after };
  }

  // Only saturated, solid sRGB fills qualify for a color cue. Other visual questions use the regular image tool.
  function colorName(node: Element) {
    const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/u.exec(getComputedStyle(node).backgroundColor);
    if (!rgb) return;
    const [red, green, blue] = rgb.slice(1).map(Number);
    const max = Math.max(red, green, blue);
    const range = max - Math.min(red, green, blue);
    if (max < 60 || range < max * 0.35) return;
    const hue = 60 * (max === red ? (green - blue) / range : max === green ? 2 + (blue - red) / range : 4 + (red - green) / range);
    if (hue < -30) return 'purple';
    if (hue < 15) return 'red';
    if (hue < 43) return 'orange';
    if (hue < 72) return 'yellow';
    if (hue < 161) return 'green';
    if (hue < 195) return 'cyan';
    return hue < 258 ? 'blue' : 'purple';
  }

  function candidates(query?: string, color?: string) {
    const found = [];
    for (const node of document.querySelectorAll<Control>('button,a[href],summary,[role=button],[role=link],[role=tab]')) {
      if (node.matches('input,textarea,select,:disabled,[aria-disabled=true]') || node.closest('[inert],[contenteditable=true]')
        || !visible(node)) continue;
      const rect = node.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      if (!rect.width || !rect.height || !node.contains(document.elementFromPoint(x, y))) continue;
      const { name, role } = describe(node);
      if ((!name && !color) || (query && !name.toLowerCase().includes(query))) continue;
      const tint = colorName(node);
      if (color && tint !== color) continue;
      found.push({ node, name, role, rect, tint, destination: node.href, action: node.getAttribute('data-action') });
      if (found.length === 30) break;
    }
    return found.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
  }

  function unchanged(before: Candidate[], now: Candidate[]) {
    return before.length === now.length && before.every((item, index) => {
      const latest = now[index];
      return item.node === latest.node && item.name === latest.name && item.tint === latest.tint
        && item.role === latest.role && item.destination === latest.destination && item.action === latest.action
        && (['top', 'left', 'width', 'height'] as const).every(key => Math.abs(item.rect[key] - latest.rect[key]) < 2);
    });
  }

  // Both nearby labels and page excerpts require an explicit request for text.
  const privateText = /密码|口令|验证码|密钥|令牌|身份证|银行卡|手机号|邮箱|\b(?:password|passcode|secret|token|otp|api[ _-]?key|verification code)\b|\S+@\S+|(?:\d[ -]?){6}|[a-z0-9_-]{24}/iu;
  function visibleText(selected?: Candidate) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const nearby = [];
    const target = selected?.rect;
    for (let scanned = 0; scanned < 3000 && walker.nextNode(); scanned++) {
      const text = walker.currentNode;
      if (!(text instanceof Text)) continue;
      const parent = text.parentElement;
      const value = text.data.trim().replace(/\s+/gu, ' ');
      if (!value || value.length > 160 || !parent || privateText.test(value)) continue;
      if (parent.closest('form,input,textarea,select,button,a,output,label,script,style,[contenteditable],[inert],[hidden],[aria-hidden=true],'
        + '[role=button],[role=textbox],[role=searchbox],[role=combobox],[role=link],[role=option],[data-private]')
        || !visible(parent) || privateText.test(parent.previousElementSibling?.textContent?.slice(-60) ?? '')) continue;
      range.selectNodeContents(text);
      const rect = range.getBoundingClientRect();
      if (!rect.width || !rect.height || rect.left < 0 || rect.top < 0 || rect.right > innerWidth || rect.bottom > innerHeight) continue;
      if (document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2) !== parent) continue;
      if (!target) {
        nearby.push({ value, distance: 0 });
        if (nearby.length === 40) break;
        continue;
      }
      const dx = Math.max(0, target.left - rect.right, rect.left - target.right);
      const dy = Math.max(0, target.top - rect.bottom, rect.top - target.bottom);
      if (dx > 240 || dy > 64) continue;
      nearby.push({ value, distance: dx + dy * 2 });
    }
    if (!target) return nearby.map(item => item.value).join('\n').slice(0, 1600);
    return nearby.sort((a, b) => a.distance - b.distance).slice(0, 4).map(item => item.value).join(' · ').slice(0, 200);
  }

  if (kind === 'context') {
    const items = candidates();
    const current = previous && unchanged(previous.items, candidates(previous.query, previous.color));
    const names = items.filter(item => !privateText.test(item.name)).slice(0, 12).map(item => item.name.slice(0, 40));
    const selection = current && previous.index !== undefined ? previous.items[previous.index] : undefined;
    const selected = selection && !privateText.test(selection.name) ? selection.name.slice(0, 60) : undefined;
    const nearby = selected && input.nearby ? visibleText(selection) || undefined : undefined;
    const excerpt = input.excerpt ? visibleText() || undefined : undefined;
    return { context: JSON.stringify({ origin: location.origin, title: privateText.test(title) ? undefined : title,
      selected, color: selected ? selection?.tint : undefined, controls: names, nearby, excerpt }) };
  }

  if (input.kind !== 'pick' && input.kind !== 'find') return { status: 'stopped' };
  const pick = kind === 'pick';
  const query = pick ? previous?.query : input.name;
  const color = pick ? previous?.color : input.color;
  const items = candidates(query, color);
  preview?.clear();
  if (!input.preview) previous?.clear();
  const checkPreview = input.click && preview && preview.query === query && preview.color === color;
  if ((pick && (!previous || previous.moved || !unchanged(previous.items, items)))
      || (input.requirePreview && (!checkPreview || preview.revision !== input.requirePreview))
      || (checkPreview && (preview.moved || !unchanged(preview.items, items)))) {
    return { status: 'stale' };
  }
  if (!items.length) return { status: 'not_found' };
  if (items.length > 9) return { status: 'narrow' };
  let index = items.length === 1 ? 0 : undefined;
  if (pick) {
    index = input.index ?? previous?.index;
    if (input.next && items.length > 1) index = ((index ?? 0) + 1) % items.length;
  }
  const chosen = index === undefined ? undefined : items[index];
  if (index !== undefined && !chosen) return { status: 'not_found' };

  if (input.click && chosen) {
    // Let the existing browser policy check the exact node, action hint and destination again.
    // Voice shortcuts only activate low-impact navigation. All other actions require user takeover.
    if (!input.allowClick || (!pick && query && chosen.name.toLowerCase() !== query)) return { status: 'needs_user' };
    const { node, name, role } = chosen;
    if (!name || node.hasAttribute('download')) return { status: 'needs_user' };
    const step = { action: 'click' as const, target: { ref: remember(node, { name, role }) } };
    const plan = operate('plan', { step });
    if (!plan.ok || plan.confirm || (plan.destination && URL.parse(plan.destination)?.origin !== location.origin)) {
      return { status: 'needs_user' };
    }
    const result = operate('act', { step, expected: plan.ref, destination: plan.destination });
    return { status: result.ok ? 'clicked' : 'needs_user' };
  }

  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important';
  const shadow = layer.attachShadow({ mode: 'closed' });
  function draw(item: Candidate, number = 0) {
    const { left, top, width, height } = item.rect;
    const marker = document.createElement('div');
    marker.style.cssText = 'position:absolute;box-sizing:border-box;pointer-events:none;border-radius:8px;'
      + 'box-shadow:0 0 0 2px #fff,0 0 0 4px #078366,0 4px 12px #06372833;'
      + 'left:' + left + 'px;top:' + top + 'px;width:' + width + 'px;height:' + height + 'px';
    if (!chosen) {
      const badge = document.createElement('span');
      badge.style.cssText = 'position:absolute;left:0;top:0;background:#076c55;color:white;border-radius:99px;'
        + 'width:20px;text-align:center;font:600 13px/20px system-ui;box-shadow:0 0 0 1px white';
      badge.textContent = String(number + 1);
      marker.append(badge);
    }
    shadow.append(marker);
  }
  if (chosen) draw(chosen);
  else items.forEach(draw);
  const slot = input.preview ? 'voicePreview' : 'voice';
  state[slot]?.clear();
  // A partial transcript only covers the last confirmed marker. Withdrawing it restores that exact reference.
  if (input.preview) previous?.layer.style.setProperty('display', 'none', 'important');
  document.documentElement.append(layer);
  const events = new AbortController();
  let pending: number | undefined;
  // Follow a color cue while the user is silent. A moved target must be named again before clicking.
  const observer = new MutationObserver(() => {
    if (pending) return;
    pending = requestAnimationFrame(() => {
      pending = undefined;
      if (target.url !== location.href || !layer.isConnected) return clear();
      const current = candidates(query, color);
      if (unchanged(marker.items, current)) return;
      if (!color || !chosen || current.length !== 1) return clear();
      marker.moved = true;
      marker.items = current;
      shadow.replaceChildren();
      draw(current[0]);
    });
  });
  observer.observe(document.documentElement, { attributes: true, childList: true, subtree: true, characterData: true });
  const clear = () => {
    events.abort();
    observer.disconnect();
    if (pending) cancelAnimationFrame(pending);
    clearTimeout(expiry);
    layer.remove();
    if (state[slot] === marker) delete state[slot];
    if (input.preview && previous && state.voice === previous) previous.layer.style.removeProperty('display');
  };
  const expiry = setTimeout(clear, input.preview ? 1800 : 12_000);
  const left = scrollX;
  const top = scrollY;
  window.addEventListener('scroll', event => {
    // The browser may deliver the preceding instant scroll after this marker was drawn.
    if (event.target !== document || scrollX !== left || scrollY !== top) clear();
  }, { capture: true, signal: events.signal });
  for (const type of ['resize', 'pagehide', 'pointerdown', 'pointermove', 'keydown', 'visibilitychange']) {
    window.addEventListener(type, clear, { capture: true, signal: events.signal });
  }
  const marker: VoiceMarker = { runId, clear, query, color, items, index, layer, revision: input.revision };
  state[slot] = marker;
  return { status: chosen ? 'marked' : 'ambiguous', count: items.length, label: chosen?.name.slice(0, 60) };
}
