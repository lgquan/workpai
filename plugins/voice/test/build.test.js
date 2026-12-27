import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Script, createContext } from 'node:vm';
import test from 'node:test';
import {
  AUDIO_REALTIME_MODEL, BAILIAN_REALTIME_MODELS, DASHSCOPE_API_KEY_REF, DEFAULT_AUDIO_REALTIME_VOICE,
  REALTIME_VOICES, normalizeCallSettings,
} from '../lib/settings.js';
import { TTS_VOICES } from '../lib/tts-voices.js';

const slotKey = (name, id) => `${name}:${id}`;

async function loadClient(native = false, fixture = {}) {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
  const states = [];
  const effects = new Map();
  const intervals = new Map();
  const timeouts = new Map();
  let clipboard = '', copyAllowed = true, selectedText = '';
  const copyHelpers = new Set();
  let scrollTop = 0;
  const transcript = {
    scrollHeight: 760, clientHeight: 305, writes: 0,
    get scrollTop() { return scrollTop; },
    set scrollTop(value) { this.writes++; scrollTop = Math.min(value, this.scrollHeight - this.clientHeight); },
    scrollTo({ top }) { this.scrollTop = top; },
  };
  let hook = 0, snapshot, pendingEffects = [], now = 100_000;
  const depsChanged = (before, next) => !before || !next || before.length !== next.length || next.some((value, index) => !Object.is(value, before[index]));
  const effectHook = (run, dependencies) => {
    const index = hook++;
    const previous = effects.get(index);
    if (previous && !depsChanged(previous.dependencies, dependencies)) return;
    pendingEffects.push(() => { previous?.cleanup?.(); effects.set(index, { dependencies, cleanup: run() }); });
  };
  const flushEffects = () => { const pending = pendingEffects; pendingEffects = []; for (const run of pending) run(); };
  const MarkdownText = () => { throw new Error('Host Markdown rendering is outside the loader mock'); };
  const Switch = () => { throw new Error('Host Switch rendering is outside the loader mock'); };
  let dialogProps;
  const dictionaryDialog = {
    open: false,
    shows: 0,
    closes: 0,
    showModal() {
      assert.equal(this.open, false);
      this.open = true;
      this.shows++;
    },
    close() {
      if (!this.open) return;
      this.open = false;
      this.closes++;
      queueMicrotask(() => dialogProps?.onClose?.({ currentTarget: this, target: this }));
    },
  };
  const locale = {
    getSnapshot: () => ({ active: fixture.language ?? 'zh' }),
    subscribe: () => () => {},
    resolveText: labels => labels[fixture.language ?? 'zh'],
  };
  const react = {
    Fragment: 'fragment',
    createElement(type, props, ...children) {
      if (props?.className === 'dsc-call-transcript' && props.ref) props.ref.current = transcript;
      if (type === 'dialog' && props?.id === 'dsc-dictionary-dialog') {
        dialogProps = props;
        if (typeof props.ref === 'function') props.ref(dictionaryDialog);
        else if (props.ref) props.ref.current = dictionaryDialog;
      }
      return { type, props, children: children.flat(Infinity) };
    },
    useState(initial) {
      const index = hook++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value; }];
    },
    useEffect: effectHook, useLayoutEffect: effectHook,
    useRef(initial) { const index = hook++; if (!(index in states)) states[index] = { current: initial }; return states[index]; },
    useSyncExternalStore: (_subscribe, getSnapshot, getServerSnapshot) =>
      getServerSnapshot === getSnapshot ? snapshot ?? getSnapshot() : getSnapshot(),
  };
  let plugin;
  const style = { dataset: {}, isConnected: false };
  const copyShell = { appendChild(node) { node.nativeVisible = true; copyHelpers.add(node); } };
  const document = {
    querySelector: selector => selector === '.dsc-call-shell' ? copyShell : null,
    createElement(tag) {
      if (tag === 'style') return style;
      assert.equal(tag, 'textarea');
      return { value: '', style: {}, setAttribute() {}, select() { selectedText = this.nativeVisible ? this.value : ''; }, remove() { copyHelpers.delete(this); } };
    },
    // Native CSS hides host-page elements outside the call shell. Selecting
    // those helpers cannot copy even when Chromium reports command success.
    body: { appendChild(node) { node.nativeVisible = !native; copyHelpers.add(node); } },
    execCommand(command) { assert.equal(command, 'copy'); if (copyAllowed) clipboard = selectedText; return copyAllowed; },
    head: { appendChild() {} }, documentElement: { dataset: {} },
  };
  const events = new EventTarget();
  const operationStates = [];
  const window = {
    localStorage: fixture.localStorage,
    screenVoiceDesktop: fixture.nativeDesktop ? { openSocket: () => new WebSocketMock() } : fixture.desktop,
    screenVoiceNative: {
      setCompact() {},
      setOperating(active, returnFocus = false, paused = false) { operationStates.push({ active, returnFocus, paused }); },
      close() {},
    },
    location: { search: '', hash: native ? '#screenVoiceNative=1&screenVoiceSession=' + (fixture.sessionId ?? 'session-1') : '', href: 'http://fixture.invalid/', origin: 'http://fixture.invalid' },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    setInterval(callback, ms) { assert.equal(ms, 1000); const id = Symbol('interval'); intervals.set(id, callback); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout(callback) { const id = Symbol('timeout'); timeouts.set(id, callback); return id; },
    clearTimeout(id) { timeouts.delete(id); },
    __ModuleLoader__: { load(definition) {
      assert.equal(definition.id, 'voice');
      plugin = definition.factory(id => {
        if (id === 'react') return react;
        assert.equal(id, '@deepseek-ai/dsh-client-ui-primitives');
        return { MarkdownText, Switch };
      });
    } },
  };
  const sockets = [];
  const microphone = { stops: 0, enabled: true, stop() { this.stops++; } };
  class WebSocketMock extends EventTarget {
    static OPEN = 1; readyState = 0;
    sent = [];
    constructor() {
      super();
      sockets.push(this);
      if (fixture.ready) queueMicrotask(() => {
        if (this.readyState !== 0) return;
        this.readyState = WebSocketMock.OPEN;
        this.dispatchEvent(new Event('open'));
        queueMicrotask(() => this.receive(fixture.ready));
      });
    }
    receive(event) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) })); }
    send(message) { this.sent.push(message); }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  const processor = { connect() {}, disconnect() {} };
  class AudioContextMock extends EventTarget {
    currentTime = 0;
    sampleRate = 16_000;
    destination = {};
    async resume() {}
    async close() {}
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createScriptProcessor() { return processor; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
  }
  class Clock extends Date { static now() { return now; } }
  // Match DSH's browser loader with a controllable wall clock, without Node globals.
  new Script(source, { filename: 'client.js' }).runInContext(createContext({
    window, document, URL, URLSearchParams, queueMicrotask, Date: Clock, WebSocket: WebSocketMock,
    AudioContext: AudioContextMock, AbortController,
    navigator: { mediaDevices: { async getUserMedia() {
      await fixture.microphonePermission;
      return { getTracks: () => [microphone] };
    } } },
    fetch: fixture.fetch ?? (async () => ({ ok: true, json: async () => ({ ok: true }) })),
  }));
  const slots = new Map();
  const injectedSlots = new Set();
  let chatEntries = fixture.chatEntries ?? [];
  const chatListeners = new Set();
  const release = plugin.apply({
    locale,
    sessions: { scope: sessionId => sessionId },
    conversation: { input: { for: sessionId => ({ notify: (kind, text) => fixture.notify?.(sessionId, kind, text) }) } },
    uiWorkspace: { openSession() {} },
    remote: { credentials: fixture.credentials },
    contextMenus: fixture.contextMenus,
    get uiConversation() { throw new Error('floating replies must not subscribe to host process records'); },
    slots: {
      entriesOfSlot: name => name === 'conversation.chat.node' ? chatEntries : [],
      subscribe: (name, listener) => {
        assert.equal(name, 'conversation.chat.node');
        chatListeners.add(listener);
        return () => chatListeners.delete(listener);
      },
      inject: (name, register) => {
        injectedSlots.add(name);
        return register();
      },
      register: (options, component) => {
        const key = slotKey(options.name, options.id);
        slots.set(key, { options, component });
        return () => slots.delete(key);
      },
    },
  });
  const renderCall = () => {
    hook = 0;
    const entry = slots.get(slotKey('shell.overlay', 'screen-voice-call-window')).component();
    const tree = typeof entry.type === 'function' ? entry.type(entry.props) : entry;
    flushEffects();
    return tree;
  };
  return {
    slots, injectedSlots, MarkdownText, Switch, transcript, sockets, microphone, dictionaryDialog, events, operationStates,
    sendAudio(level = 0) { processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024).fill(level) } }); },
    setChatEntries(entries) { chatEntries = entries; for (const listener of chatListeners) listener(); },
    get chatListenerCount() { return chatListeners.size; },
    get clipboard() { return clipboard; },
    get copyHelpers() { return copyHelpers.size; },
    get pendingTimeouts() { return timeouts.size; },
    setCopyAllowed(value) { copyAllowed = value; },
    expireTimeouts() { const pending = [...timeouts.values()]; timeouts.clear(); for (const tick of pending) tick(); },
    get intervalCount() { return intervals.size; },
    advance(ms) { now += ms; for (const tick of intervals.values()) tick(); },
    dispose() { for (const { cleanup } of effects.values()) cleanup?.(); effects.clear(); release(); },
    renderLauncher(sessionId) {
      hook = 0;
      const entry = slots.get(slotKey('conversation.input.right', 'screen-voice-call')).component({ sessionId });
      entry.type(entry.props);
      flushEffects();
    },
    renderSettings() {
      hook = 0;
      const entry = slots.get(slotKey('settings.section', 'screen-voice-settings')).component();
      const tree = entry.type(entry.props);
      flushEffects();
      return tree;
    },
    renderCall(messages, activities = [], patch = {}) {
      snapshot = { state: 'listening', muted: false, speakerEnabled: true, spokenPendingTaskIds: [], messages, activities, approvals: [], error: null, ...patch };
      renderCall();
      return renderCall();
    },
    renderLiveCall: renderCall,
  };
}

function find(tree, id) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (tree.props?.id === id) return tree;
  for (const child of tree.children || []) {
    const match = find(child, id);
    if (match) return match;
  }
}

function findAll(tree, predicate) {
  if (!tree || typeof tree !== 'object') return [];
  return [...(predicate(tree) ? [tree] : []), ...(tree.children || []).flatMap(child => findAll(child, predicate))];
}

function hasClass(node, name) {
  return node.props?.className?.split(' ').includes(name);
}

function textContent(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (typeof node?.type === 'function' && typeof node.props?.text === 'string') return node.props.text;
  return (node?.children || []).map(textContent).join('');
}

test('compiled browser plugin loads through DSH without Node globals and disposes slots', async () => {
  const client = await loadClient();
  const settingsId = 'screen-voice-settings';
  const sectionKey = slotKey('settings.section', settingsId);
  const iconKey = slotKey('settings.section.icon', settingsId);
  const overlayKey = slotKey('shell.overlay', 'screen-voice-call-window');
  const callKey = slotKey('conversation.input.right', 'screen-voice-call');
  const section = client.slots.get(sectionKey);
  const icon = client.slots.get(iconKey);
  assert.deepEqual([section.options.order, icon.options.order], [60, 60]);
  assert.equal(typeof section.options.label === 'function' ? section.options.label() : section.options.label, '语音');
  assert.deepEqual([...client.injectedSlots].sort(), ['conversation.input.right', 'settings.section', 'settings.section.icon']);
  assert.ok(client.slots.has(callKey));
  assert.equal(client.slots.has(slotKey('settings.plugins.tab', settingsId)), false);
  assert.equal(client.slots.has(overlayKey), false);
  const iconTree = icon.component({ size: 24, active: false });
  const [glyph] = findAll(iconTree, node => node.type === 'svg');
  assert.deepEqual([glyph.props.width, glyph.props.height], [24, 24]);
  const headings = findAll(client.renderSettings(), node => node.type === 'h2' && hasClass(node, 'dsc-settings-name'));
  assert.deepEqual(headings.map(textContent), ['语音']);
  client.dispose();
  assert.equal(client.slots.size, 0);
  const native = await loadClient(true);
  assert.ok(native.slots.has(overlayKey));
  assert.equal(native.slots.has(sectionKey), false);
  assert.equal(native.slots.has(iconKey), false);
  native.dispose();
  assert.equal(native.slots.size, 0);
});

test('voice settings reflect language changes without reloading the plugin', async () => {
  const fixture = { language: 'zh' };
  const client = await loadClient(false, fixture);
  try {
    const section = client.slots.get(slotKey('settings.section', 'screen-voice-settings'));
    for (const [language, title] of [['zh', '语音'], ['en', 'Voice'], ['zh', '语音']]) {
      fixture.language = language;
      assert.equal(section.options.label(), title);
      const headings = findAll(client.renderSettings(), node => hasClass(node, 'dsc-settings-name'));
      assert.deepEqual(headings.map(textContent), [title]);
    }
  } finally {
    client.dispose();
  }
});

test('stock chat renderers receive clean streaming, settled, and copy text without changing host nodes', async () => {
  const Assistant = () => null;
  const Footer = () => null;
  const User = () => null;
  const assistant = { options: { key: 'assistant-step' }, component: Assistant, children: Object.freeze({ reasoning: {} }) };
  const footer = { options: { key: 'turn-tail' }, component: Footer, children: Object.freeze({ actions: {} }) };
  const user = { options: { key: 'user' }, component: User };
  const client = await loadClient(false, { chatEntries: [assistant, user] });
  const buildNode = (status, text) => Object.freeze({ kind: 'assistant-step', data: Object.freeze({ status, blocks: Object.freeze([
    Object.freeze({ kind: 'text', text }), Object.freeze({ kind: 'reasoning', text: '[curious]语气分析' }),
  ]) }) });
  try {
    assert.equal(client.chatListenerCount, 1);
    assert.equal(user.component, User);
    const handler = () => {};
    const streaming = buildNode('running', '[excited]正文。[gig');
    const live = assistant.component({ node: streaming, openFile: handler });
    assert.equal(live.type, Assistant);
    assert.equal(live.props.openFile, handler);
    assert.equal(live.props.node.data.blocks[0].text, '正文。');
    assert.equal(live.props.node.data.blocks[1], streaming.data.blocks[1]);
    assert.equal(streaming.data.blocks[0].text, '[excited]正文。[gig');
    const literals = '\n`[giggles]` [sad](https://example.com) [unknown] [gi';
    const settled = buildNode('settled', '[excited]正文。[giggles][serious]补充。' + literals);
    assert.equal(assistant.component({ node: settled }).props.node.data.blocks[0].text, '正文。补充。' + literals);
    const ordinary = buildNode('settled', '普通正文。');
    assert.equal(assistant.component({ node: ordinary }).props.node, ordinary);

    client.setChatEntries([assistant, footer, user]);
    const reply = { blocks: [{ kind: 'text', text: '[voice:serious]可复制内容。' }] };
    const props = { node: { kind: 'turn-tail', data: { closing: reply } } };
    const tail = footer.component(props);
    assert.equal(tail.type, Footer);
    assert.equal(tail.props.node.data.closing.blocks[0].text, '可复制内容。');
    assert.equal(reply.blocks[0].text, '[voice:serious]可复制内容。');

    client.setChatEntries([footer]);
    assert.equal(assistant.component, Assistant);
  } finally {
    client.dispose();
  }
  assert.equal(footer.component, Footer);
  assert.equal(client.chatListenerCount, 0);
});

test('compiled settings show the voice selector and preserve an existing Bailian credential', async () => {
  const defaults = normalizeCallSettings({ websocketUrl: 'wss://workspace-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime', voice: 'anyuqing_v3.1' });
  const settingsPosts = [];
  const credentialWrites = [];
  const client = await loadClient(false, {
    fetch: async (path, options) => {
      assert.equal(path, '/screen-voice/settings');
      const value = options ? JSON.parse(options.body) : defaults;
      if (options) settingsPosts.push(value);
      return { ok: true, json: async () => ({ ok: true, ...normalizeCallSettings(value), voices: REALTIME_VOICES, models: BAILIAN_REALTIME_MODELS, ttsVoices: TTS_VOICES }) };
    },
    credentials: {
      async describe(refs) {
        assert.equal(refs.length, 1);
        assert.equal(refs[0], DASHSCOPE_API_KEY_REF);
        return { ok: true, value: { [DASHSCOPE_API_KEY_REF]: { configured: true } } };
      },
      async set(reference, value) {
        credentialWrites.push([reference, value]);
        return { ok: true };
      },
    },
  });
  const field = (tree, name) => find(tree, 'dsc-realtime-' + name);
  const ttsField = (tree, name) => find(tree, 'dsc-tts-' + name);
  const button = (tree, label) => findAll(tree, (node) => node.type === 'button' && textContent(node) === label)[0];
  let tree = client.renderSettings();
  assert.deepEqual(findAll(tree, (node) => ['input', 'select', 'textarea'].includes(node.type) && /^dsc-(realtime|tts)-/.test(node.props.id)).map((node) => node.props.id), [
    'dsc-realtime-url', 'dsc-realtime-api-key', 'dsc-tts-voice', 'dsc-realtime-rate',
  ]);
  assert.equal(field(tree, 'api-key').props.type, 'password');
  assert.equal(find(tree, 'dsc-ark-api-key'), undefined);
  assert.equal(find(tree, 'dsc-terra-api-key'), undefined);
  assert.equal(field(tree, 'url').props.value, '');
  assert.equal(field(tree, 'rate').props.value, '1.0');

  await new Promise((resolve) => setImmediate(resolve));
  tree = client.renderSettings();
  assert.equal(field(tree, 'api-key').props.placeholder, '留空表示不修改');
  assert.equal(field(tree, 'url').props.value, defaults.websocketUrl);
  assert.equal(field(tree, 'rate').props.value, '1.0');
  assert.equal(field(tree, 'model'), undefined);
  assert.equal(ttsField(tree, 'model'), undefined);
  const addressName = 'WebSocket API 地址（阿里云百炼）';
  const consoleUrl = 'https://bailian.console.aliyun.com/cn-beijing/model/settings/api-key';
  const addressLabel = findAll(tree, node => node.type === 'label' && node.props.htmlFor === 'dsc-realtime-url')[0];
  assert.ok(addressLabel, 'the WebSocket field has a label');
  const [addressField] = findAll(tree, node => hasClass(node, 'dsc-settings-field') && Boolean(find(node, 'dsc-realtime-url')));
  assert.ok(findAll(addressField, node => textContent(node) === addressName).length > 0);
  const [consoleLink] = findAll(addressField, node => node.type === 'a' && node.props.href === consoleUrl);
  assert.equal(textContent(consoleLink), '阿里云百炼');
  assert.equal(consoleLink.props.target, '_blank');
  assert.deepEqual(consoleLink.props.rel.split(/\s+/).sort(), ['noopener', 'noreferrer']);
  const ttsSelect = ttsField(tree, 'voice');
  const [voiceLabel] = findAll(tree, node => node.type === 'label' && node.props.htmlFor === ttsSelect.props.id);
  assert.equal(textContent(voiceLabel), '音色');
  assert.equal(ttsSelect.type, 'select');
  assert.equal(ttsSelect.props.disabled, false);
  assert.equal(ttsSelect.props.value, defaults.ttsVoice);
  assert.deepEqual(findAll(ttsSelect, node => node.type === 'option').map(option => option.props.value), TTS_VOICES.map(voice => voice.id));
  const voiceHelp = find(tree, 'dsc-tts-voice-hint');
  assert.match(textContent(voiceHelp), /查看官方说明和试听/);
  assert.equal(field(tree, 'hotwords').type, 'button');
  assert.equal(findAll(voiceHelp, node => node.type === 'a').length, 1);
  ttsSelect.props.onChange({ target: { value: 'longanlingxin_v3.1' } });
  assert.equal(ttsField(client.renderSettings(), 'voice').props.value, 'longanlingxin_v3.1');
  button(client.renderSettings(), '放弃').props.onClick();
  assert.equal(ttsField(client.renderSettings(), 'voice').props.value, defaults.ttsVoice);

  tree = client.renderSettings();
  ttsField(tree, 'voice').props.onChange({ target: { value: 'longanlingxin_v3.1' } });
  await button(client.renderSettings(), '保存').props.onClick();
  assert.deepEqual(settingsPosts, [{
    websocketUrl: defaults.websocketUrl,
    voice: defaults.voice,
    ttsVoice: 'longanlingxin_v3.1',
    rateMultiplier: 1,
    hotwords: [],
  }]);
  assert.deepEqual(credentialWrites, []);
  tree = client.renderSettings();
  assert.equal(field(tree, 'api-key').props.value, '');
  assert.equal(button(tree, '保存').props.disabled, true);
  client.dispose();
});

test('desktop voice settings only manage the Bailian credential', async t => {
  const writes = [], requests = [], descriptions = [];
  const client = await loadClient(false, {
    nativeDesktop: true,
    fetch: async (path, options) => {
      requests.push([path, options]);
      return { ok: true, json: async () => ({ ok: true, ...normalizeCallSettings(), voices: REALTIME_VOICES, ttsVoices: TTS_VOICES }) };
    },
    credentials: {
      async describe(refs) { descriptions.push(...refs); return { ok: true }; },
      async set(ref, value) { writes.push([ref, value]); return { ok: true }; },
    },
  });
  t.after(() => client.dispose());
  client.renderSettings();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(descriptions, [DASHSCOPE_API_KEY_REF]);
  assert.equal(find(client.renderSettings(), 'dsc-ark-api-key'), undefined);
  assert.equal(find(client.renderSettings(), 'dsc-terra-api-key'), undefined);
  assert.deepEqual(writes, []);
  assert.deepEqual(requests, [['/screen-voice/settings', undefined]]);
});

function readButton(client, sessionId, messageId) {
  const slot = client.slots.get(slotKey('conversation.chat.assistant-actions', 'screen-voice.read-message'));
  const entry = slot.component({ sessionId, messageId });
  return findAll(entry.type(entry.props), node => node.type === 'button')[0];
}

test('manual read-aloud reports exhausted free speech quota in the requesting conversation and resets the button', async t => {
  const notifications = [];
  const sessionId = 'workpai-claude-project';
  const client = await loadClient(false, {
    desktop: { async *readMessage() {
      yield { type: 'ready', rate: 1 };
      yield { type: 'error', code: 'FREE_TIER_ONLY' };
    } },
    notify: (...args) => notifications.push(args),
  });
  t.after(() => client.dispose());
  const button = () => readButton(client, sessionId, 'reply-1');
  button().props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(notifications.length, 1);
  const [target, kind, text] = notifications[0];
  assert.equal(target, sessionId);
  assert.equal(kind, 'error');
  assert.match(text, /百炼.*免费额度已用完.*免费额度用完即停/);
  assert.equal(button().props['aria-label'], '朗读');
});

test('manual read-aloud distinguishes missing settings and empty audio without exposing transport errors', async t => {
  const notices = [];
  const client = await loadClient(false, {
    language: 'en',
    desktop: { async *readMessage(_sessionId, messageId) {
      if (messageId === 'missing') yield { type: 'error', code: 'NOT_CONFIGURED' };
      else if (messageId === 'empty') yield { type: 'error', code: 'NO_AUDIO' };
      else throw new Error('internal transport details');
    } },
    notify: (_target, _kind, text) => notices.push(text),
  });
  t.after(() => client.dispose());
  for (const messageId of ['missing', 'empty', 'failed']) {
    readButton(client, 'workpai-claude-project', messageId).props.onClick();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(notices.length, 3);
  assert.match(notices[0], /API key.*Settings.*Voice/);
  assert.match(notices[1], /no audio/);
  assert.match(notices[2], /temporarily unavailable/);
  assert.doesNotMatch(notices[2], /internal transport details/);
});

test('automatic reading and late failures after stopping or switching conversations stay silent', async t => {
  const notifications = [];
  const sessionId = 'workpai-claude-project';
  const response = Promise.withResolvers();
  const client = await loadClient(false, {
    desktop: {
      async *readAloud() { yield { type: 'error', code: 'FREE_TIER_ONLY' }; },
      async *readMessage(_sessionId, messageId) {
        await response.promise;
        if (messageId === 'stop') throw new Error('stream cancelled');
        yield { type: 'error', code: 'FREE_TIER_ONLY' };
      },
    },
    notify: (...args) => notifications.push(args),
  });
  t.after(() => client.dispose());
  client.renderLauncher(sessionId);
  await new Promise(resolve => setImmediate(resolve));
  const click = messageId => readButton(client, sessionId, messageId).props.onClick();
  click('stop');
  click('stop');
  assert.equal(readButton(client, sessionId, 'stop').props['aria-label'], '朗读');
  click('switch');
  client.renderLauncher('workpai-claude-another');
  response.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notifications, []);
});

test('voice settings and all project session menus share a single saved read-aloud switch', async () => {
  const sessionId = 'workpai-claude-project';
  const actions = [];
  const requests = [];
  const settings = normalizeCallSettings();
  const client = await loadClient(false, {
    desktop: { readAloud() {} },
    contextMenus: { register(contribution) { actions.push(contribution); return () => actions.pop(); } },
    fetch: async (path, options) => {
      assert.equal(path, '/screen-voice/settings');
      const body = options?.body && JSON.parse(options.body);
      if (body) {
        requests.push(body);
        Object.assign(settings, body);
      }
      const value = { ...settings, voices: REALTIME_VOICES, models: BAILIAN_REALTIME_MODELS, ttsVoices: TTS_VOICES };
      return { ok: true, json: async () => ({ ok: true, ...value }) };
    },
  });
  try {
    client.renderSettings();
    await new Promise(resolve => setImmediate(resolve));
    const [toggle] = findAll(client.renderSettings(), node => node.type === client.Switch && node.props.label === '回复自动朗读');
    assert.equal(toggle.props.className, 'dsc-auto-read-switch');
    assert.equal(toggle.props.checked, false);
    assert.match(textContent(find(client.renderSettings(), 'dsc-auto-read-hint')), /配置百炼地址和 API Key 后即可朗读/);
    toggle.props.onChange(true);
    await findAll(client.renderSettings(), node => node.type === 'button' && textContent(node) === '保存')[0].props.onClick();
    assert.deepEqual(requests[0], { autoReadReplies: true });
    const [menu] = actions;
    assert.equal(menu.target, 'sessionHeader');
    const signal = new AbortController().signal;
    assert.equal((await menu.resolve({ sessionId: 'global' }, signal)).length, 0);
    const [item] = await menu.resolve({ sessionId }, signal);
    assert.equal(item.label, '关闭自动朗读');
    await item.run();
    assert.deepEqual(requests[1], { autoReadReplies: false });
    assert.equal((await menu.resolve({ sessionId: 'workpai-claude-another' }, signal))[0].label, '开启自动朗读');
  } finally { client.dispose(); }
  assert.equal(actions.length, 0);
});

test('Audio settings save after the credential and offer voices for the workspace region', async () => {
  const bailianAddress = 'wss://workspace-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime';
  const singaporeAddress = 'wss://workspace-test.AP-SOUTHEAST-1.MAAS.ALIYUNCS.COM/api-ws/v1/realtime';
  let persisted = normalizeCallSettings({ voice: 'anyuqing_v3.1' });
  const calls = [];
  let completeCredential;
  const client = await loadClient(false, {
    fetch: async (path, options) => {
      assert.equal(path, '/screen-voice/settings');
      if (options?.method === 'POST') {
        const body = JSON.parse(options.body);
        calls.push(['settings', body]);
        persisted = normalizeCallSettings(body, { strict: true });
      }
      return { ok: true, json: async () => ({ ok: true, ...persisted, voices: REALTIME_VOICES, models: BAILIAN_REALTIME_MODELS, ttsVoices: TTS_VOICES }) };
    },
    credentials: {
      async describe(refs) {
        assert.equal(refs.length, 1);
        assert.equal(refs[0], DASHSCOPE_API_KEY_REF);
        return { ok: true, value: { [DASHSCOPE_API_KEY_REF]: { configured: false } } };
      },
      async set(ref, value) {
        calls.push(['credential', ref, value]);
        await new Promise(resolve => { completeCredential = resolve; });
        return { ok: true };
      },
    },
  });
  const field = (name) => find(client.renderSettings(), 'dsc-realtime-' + name);
  const ttsVoiceField = () => find(client.renderSettings(), 'dsc-tts-voice');
  const change = (name, value) => field(name).props.onChange({ target: { value } });
  const save = () => findAll(client.renderSettings(), node => hasClass(node, 'dsc-settings-save') && textContent(node) === '保存')[0].props.onClick();
  const ttsOptionValues = () => findAll(ttsVoiceField(), node => node.type === 'option').map(node => node.props.value);

  client.renderSettings();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(field('url').props.value, '');
  assert.equal(field('api-key').props.value, '');
  assert.equal(ttsVoiceField().props.value, 'longfeifei_v3.1');
  assert.equal(ttsOptionValues()[0], 'longfeifei_v3.1');
  assert.notEqual(field('api-key').props.placeholder, '留空表示不修改');
  change('api-key', ' bailian-test-key ');
  await save();
  assert.deepEqual(calls, []);
  assert.match(textContent(client.renderSettings()), /请输入阿里云百炼业务空间/);
  change('url', bailianAddress);
  assert.equal(field('url').props.value, bailianAddress);

  const saving = save();
  assert.deepEqual(calls, [['credential', DASHSCOPE_API_KEY_REF, 'bailian-test-key']]);
  assert.equal(persisted.websocketUrl, '');
  completeCredential();
  await saving;
  const expected = {
    websocketUrl: bailianAddress, voice: 'anyuqing_v3.1', ttsVoice: 'longfeifei_v3.1', rateMultiplier: persisted.rateMultiplier, hotwords: [],
  };
  assert.deepEqual(calls[1], ['settings', expected]);
  assert.equal(persisted.websocketUrl, bailianAddress);
  assert.equal(field('api-key').props.value, '');
  assert.equal(field('api-key').props.placeholder, '留空表示不修改');

  assert.equal(field('voice'), undefined);
  assert.equal(field('hotwords').type, 'button');
  const ttsVoiceLabel = id => textContent(findAll(ttsVoiceField(), node => node.type === 'option' && node.props.value === id)[0]);
  const ttsVoiceHint = () => textContent(find(client.renderSettings(), 'dsc-tts-voice-hint'));
  assert.ok(ttsOptionValues().includes('longfeifei_v3.1'));
  assert.equal(ttsVoiceLabel('yuxiaoyun_v3.1'), '于小云 · 女声 · 普通话 · 元气、亲切、自然（广告营销、广播、客服助手、旁白）');
  assert.equal(ttsVoiceLabel('xunanchuan_v3.1'), '许南川 · 男声 · 多语种与方言');
  assert.equal(ttsVoiceLabel('loongstella_v3.1'), 'Stella · 女声 · 普通话 · 飒爽利落女（新闻播报）');
  ttsVoiceField().props.onChange({ target: { value: 'yuxiaoyun_v3.1' } });
  assert.match(ttsVoiceHint(), /元气、亲切、自然（广告营销、广播、客服助手、旁白）/);
  change('url', singaporeAddress);
  assert.deepEqual(ttsOptionValues(), TTS_VOICES.filter(voice => !voice.region).map(voice => voice.id));
  assert.equal(ttsVoiceField().props.value, 'longanlingxin_v3.1');
  change('url', bailianAddress);
  assert.equal(ttsVoiceField().props.value, 'yuxiaoyun_v3.1');
  change('rate', '1.4');
  await save();
  assert.equal(persisted.model, AUDIO_REALTIME_MODEL);
  assert.equal(persisted.voice, 'anyuqing_v3.1');
  assert.equal(persisted.rateMultiplier, 1.4);
  change('url', singaporeAddress);
  await save();
  assert.equal(persisted.voice, DEFAULT_AUDIO_REALTIME_VOICE);
  assert.equal(persisted.ttsVoice, 'longanlingxin_v3.1');
  assert.equal(calls.filter(([type]) => type === 'credential').length, 1);
  client.dispose();
});

test('the personal dictionary edits a modal draft and persists it through settings save', async (t) => {
  const bailianAddress = 'wss://workspace-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime';
  const legacyWords = ['DeepSeek Harness', '旧词', 'alpha10', 'ALPHA2'];
  const sortedWords = ['旧词', 'ALPHA2', 'alpha10', 'DeepSeek Harness'];
  const editedWords = ['阿里云', 'ALPHA2', 'alpha10', 'DeepSeek Harness'];
  let persisted = normalizeCallSettings({
    websocketUrl: bailianAddress, model: AUDIO_REALTIME_MODEL, hotwords: legacyWords,
  });
  const savedWords = [];
  const client = await loadClient(false, {
    fetch: async (path, options) => {
      assert.equal(path, '/screen-voice/settings');
      if (options?.method === 'POST') {
        const body = JSON.parse(options.body);
        savedWords.push(body.hotwords);
        persisted = normalizeCallSettings(body, { strict: true });
      }
      return { ok: true, json: async () => ({ ok: true, ...persisted, voices: REALTIME_VOICES, models: BAILIAN_REALTIME_MODELS, ttsVoices: TTS_VOICES }) };
    },
  });
  t.after(() => client.dispose());

  const opener = () => find(client.renderSettings(), 'dsc-realtime-hotwords');
  const dialog = () => find(client.renderSettings(), 'dsc-dictionary-dialog');
  const control = name => find(dialog(), 'dsc-dictionary-' + name);
  const click = name => {
    const button = control(name);
    assert.ok(button, name);
    assert.notEqual(button.props.disabled, true, name);
    return button.props.onClick();
  };
  const rowButton = label => findAll(dialog(), node => node.type === 'button' && node.props['aria-label'] === label)[0];
  const rows = () => findAll(dialog(), node => node.type === 'li' && hasClass(node, 'dsc-dictionary-row'));
  const words = () => rows().map(row => findAll(row, node => node.type === 'button' && node.props['aria-label']?.startsWith('编辑 '))[0].props['aria-label'].slice(3));
  const topEditor = () => findAll(dialog(), node => hasClass(node, 'dsc-dictionary-panel'))[0].children.find(child => hasClass(child, 'dsc-dictionary-editor'));
  const inputId = 'dsc-dictionary-input';
  const write = value => control('input').props.onChange({ target: { value }, currentTarget: { value } });
  const search = value => control('search').props.onChange({ target: { value }, currentTarget: { value } });
  const saveButton = () => findAll(client.renderSettings(), node => hasClass(node, 'dsc-settings-save') && textContent(node) === '保存')[0];
  const open = () => {
    opener().props.onClick();
    assert.equal(dialog().type, 'dialog');
    assert.equal(client.dictionaryDialog.open, true);
  };

  client.renderSettings();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opener().type, 'button');
  open();
  assert.equal(client.dictionaryDialog.shows, 1);
  assert.deepEqual(words(), sortedWords);
  assert.equal(control('search').props.type, 'search');
  assert.equal(control('search').props.value, '');
  search('  aLpHa  ');
  assert.deepEqual(words(), ['ALPHA2', 'alpha10']);
  search('词');
  assert.deepEqual(words(), ['旧词']);
  search('找不到的词');
  assert.deepEqual(words(), []);
  assert.match(textContent(dialog()), /没有找到匹配的词条/);
  click('done');
  await Promise.resolve();
  assert.equal(saveButton().props.disabled, true);
  assert.deepEqual(savedWords, []);
  assert.deepEqual(persisted.hotwords, legacyWords);

  open();
  assert.equal(control('search').props.value, '');
  assert.deepEqual(words(), sortedWords);

  click('add');
  assert.equal(find(topEditor(), inputId)?.type, 'input');
  assert.ok(rows().every(row => !find(row, inputId)));
  write('  DeepSeek Harness  ');
  click('commit-word');
  assert.equal(control('input').props['aria-invalid'], true);
  assert.match(textContent(control('word-error')), /已在词库中/);
  assert.deepEqual(words(), sortedWords);
  click('cancel-word');

  click('add');
  write('  百炼  ');
  click('commit-word');
  const wordsAfterAdd = ['百炼', ...sortedWords];
  assert.deepEqual(words(), wordsAfterAdd);
  rowButton('编辑 旧词').props.onClick();
  assert.equal(find(topEditor(), inputId), undefined);
  const rowList = rows();
  const editingRow = rowList[1];
  assert.equal(find(editingRow, inputId).props.value, '旧词');
  assert.ok(rowList.every((row, index) => index === 1 || !find(row, inputId)));
  assert.equal(find(editingRow, 'dsc-dictionary-commit-word')?.type, 'button');
  assert.equal(find(editingRow, 'dsc-dictionary-cancel-word')?.type, 'button');
  write('阿里云');
  assert.equal(find(rows()[1], inputId).props.value, '阿里云');
  click('cancel-word');
  assert.deepEqual(words(), wordsAfterAdd);
  assert.ok(rows().every(row => !find(row, inputId)));

  search('旧');
  assert.deepEqual(words(), ['旧词']);
  rowButton('编辑 旧词').props.onClick();
  assert.equal(find(rows()[0], inputId).props.value, '旧词');
  write('阿里云');
  click('commit-word');
  search('');
  assert.deepEqual(words(), ['阿里云', '百炼', 'ALPHA2', 'alpha10', 'DeepSeek Harness']);
  search('炼');
  assert.deepEqual(words(), ['百炼']);
  rowButton('删除 百炼').props.onClick();
  search('');
  assert.deepEqual(words(), editedWords);

  click('clear');
  assert.deepEqual(words(), editedWords);
  click('cancel-clear');
  click('done');
  await Promise.resolve();
  assert.equal(client.dictionaryDialog.open, false);
  assert.deepEqual(savedWords, [], 'completing the dialog only changes the settings draft');
  assert.deepEqual(persisted.hotwords, legacyWords);

  open();
  assert.deepEqual(words(), editedWords);
  click('clear');
  click('confirm-clear');
  assert.deepEqual(words(), []);
  click('cancel');
  await Promise.resolve();
  open();
  assert.deepEqual(words(), editedWords);

  rowButton('删除 阿里云').props.onClick();
  client.dictionaryDialog.close();
  await Promise.resolve();
  open();
  assert.deepEqual(words(), editedWords);
  click('done');
  await Promise.resolve();

  open();
  assert.deepEqual(words(), editedWords);
  click('done');
  await Promise.resolve();
  await saveButton().props.onClick();
  assert.deepEqual(savedWords, [editedWords]);
  assert.deepEqual(persisted.hotwords, editedWords);

  open();
  click('clear');
  click('confirm-clear');
  click('done');
  await Promise.resolve();
  await saveButton().props.onClick();
  assert.deepEqual(persisted.hotwords, []);

  open();
  const closeCount = client.dictionaryDialog.closes;
  client.dispose();
  assert.equal(client.dictionaryDialog.open, false);
  assert.equal(client.dictionaryDialog.closes, closeCount + 1);
});

test('finish-speech control tracks readiness, hides on submit, and sends one frame per utterance', async () => {
  const client = await loadClient(true, {
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 }, manualSubmitEnabled: true },
  });
  const control = (tree, label) => findAll(tree, node => node.props?.['aria-label'] === label)[0];
  const finish = tree => control(tree, '点击以发送');
  try {
    assert.equal(finish(client.renderLiveCall()), undefined);
    await new Promise(resolve => setImmediate(resolve));
    let tree = client.renderLiveCall();
    assert.ok(finish(tree));
    const actions = findAll(tree, node => ['dsc-finish-speech', 'dsc-composer', 'dsc-controls'].includes(node.props?.className));
    assert.deepEqual(actions.map(node => node.props.className), ['dsc-finish-speech', 'dsc-composer', 'dsc-controls']);
    assert.deepEqual(finish(tree).children, ['点击以发送']);
    const [socket] = client.sockets;
    control(tree, '收起窗口').props.onClick();
    tree = client.renderLiveCall();
    assert.equal(finish(tree), undefined, 'compact window leaves room for the existing buttons');
    control(tree, '展开窗口').props.onClick();
    const click = finish(client.renderLiveCall()).props.onClick;
    click();
    click();
    assert.equal(finish(client.renderLiveCall()), undefined);
    assert.deepEqual(socket.sent.map(frame => JSON.parse(frame).type), ['audio.finish']);
    socket.receive({ type: 'audio.manual_submit', enabled: false });
    assert.equal(finish(client.renderLiveCall()), undefined);
    socket.receive({ type: 'audio.manual_submit', enabled: true });
    assert.ok(finish(client.renderLiveCall()));
    control(client.renderLiveCall(), '静音').props.onClick();
    assert.equal(finish(client.renderLiveCall()), undefined);
    assert.deepEqual(socket.sent.map(frame => JSON.parse(frame).type), ['audio.finish', 'audio.commit']);
    control(client.renderLiveCall(), '打开麦克风').props.onClick();
    socket.receive({ type: 'audio.manual_submit', enabled: true });
    assert.ok(finish(client.renderLiveCall()));
    socket.close();
    assert.equal(finish(client.renderLiveCall()), undefined);
    assert.equal(client.microphone.stops, 1);
  } finally {
    client.dispose();
  }
});

test('Marina shares only during ordinary calls and returns from mouse control with sharing off', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true, allowScreenSharing: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const control = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0]?.props;
  assert.doesNotMatch(textContent(client.renderLiveCall()), /打开下方的共享按钮/u);
  assert.equal(control('共享屏幕')['aria-pressed'], false);
  control('共享屏幕').onClick();
  socket.receive({ type: 'screen-sharing.updated', enabled: true });
  const stale = control('停止共享屏幕');
  assert.equal(stale['aria-pressed'], true);
  assert.equal(control('控制桌面').disabled, false);
  assert.deepEqual(socket.sent.map(JSON.parse), [{ type: 'screen-sharing.set', enabled: true }]);
  control('控制桌面').onClick();
  stale.onClick();
  socket.receive({ type: 'operation.state', active: true, mode: 'continuous', desktop: { mode: 'desktop' } });
  stale.onClick();
  socket.receive({ type: 'screen-sharing.updated', enabled: true });
  assert.equal(control('停止共享屏幕'), undefined);
  assert.equal(control('共享屏幕'), undefined);
  assert.equal(socket.sent.length, 2);
  control('退出操作').onClick();
  socket.receive({ type: 'call.availability', desktopOnly: true });
  socket.receive({ type: 'operation.state', active: false, mode: 'hold', message: '' });
  assert.equal(control('共享屏幕'), undefined);
  socket.receive({ type: 'call.availability', desktopOnly: false });
  assert.equal(control('共享屏幕')['aria-pressed'], false);
  assert.equal(client.sockets.length, 1);
});

test('Marina desktop control follows the session without exposing model or workflow details', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    localStorage: { getItem: () => 'terra' },
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true, allowScreenSharing: false,
      decisionModels: [{ id: 'configured:' + 'a'.repeat(64), label: 'LegacyVision', providerLabel: 'OldProvider' }],
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const control = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0]?.props;
  const composer = () => findAll(client.renderLiveCall(), node => node.type === 'textarea')[0]?.props;
  const visibleText = () => textContent(client.renderLiveCall());
  const sent = () => socket.sent.filter(item => typeof item === 'string').map(JSON.parse);

  assert.equal(findAll(client.renderLiveCall(), node => node.type === 'select').length, 0);
  assert.doesNotMatch(visibleText(), /Marina|LegacyVision|OldProvider|DeepSeek|百炼|控制整个桌面|Ctrl\+Alt\+Space|停手 1 秒|等你操作完再继续/u);
  const staleSpeaker = control('关闭扬声器');
  assert.equal(control('共享屏幕'), undefined);
  assert.equal(control('控制桌面').disabled, false);
  composer().onChange({ target: { value: '留到通话里再发' } });
  control('控制桌面').onClick();
  control('控制桌面').onClick();
  client.sendAudio();
  assert.deepEqual(sent(), [
    { type: 'operation.control', action: 'desktop', language: 'zh', id: 'desktop' },
  ]);
  assert.deepEqual(client.operationStates, [{ active: true, returnFocus: true, paused: false }]);

  socket.receive({ type: 'operation.state', active: true, mode: 'continuous', target: '整个桌面',
    message: '等你操作完再继续', desktop: { mode: 'desktop', activity: 'interacting', pending: 2, waitUntil: 101000 } });
  assert.doesNotMatch(visibleText(), /Marina|DeepSeek|整个桌面|待办 2 项|等你操作完再继续|停手 1 秒|Ctrl\+Alt\+Space|暂停/u);
  assert.equal(client.intervalCount, 0);
  assert.equal(control('暂停')?.['aria-keyshortcuts'], 'Control+Alt+Space');
  assert.ok(control('退出操作'));
  assert.equal(findAll(client.renderLiveCall(), node => node.type === 'select').length, 0);

  socket.receive({ type: 'speaker.updated', enabled: false });
  assert.equal(composer().value, '');
  assert.equal(control('桌面控制仅提供文字回复').disabled, true);
  const count = socket.sent.length;
  staleSpeaker.onClick();
  control('桌面控制仅提供文字回复').onClick();
  assert.equal(socket.sent.length, count);
  socket.receive({ type: 'speaker.updated', enabled: true });
  socket.receive({ type: 'speech.turn.started', enabled: true });
  socket.receive({ type: 'output_audio.started' });
  assert.equal(control('桌面控制仅提供文字回复')['aria-pressed'], false);
  assert.doesNotMatch(visibleText(), /正在回复/u);
  control('静音').onClick();
  assert.ok(control('打开麦克风'));
  control('退出操作').onClick();
  socket.receive({ type: 'operation.state', active: false, mode: 'hold', message: '' });
  socket.receive({ type: 'speaker.updated', enabled: true });
  assert.equal(composer().value, '留到通话里再发');
  assert.equal(control('关闭扬声器').disabled, false);
});

test('desktop pause, resume and stop stay available as icon controls', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const control = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0];
  const sent = () => socket.sent.filter(item => typeof item === 'string').map(JSON.parse);
  control('控制桌面').props.onClick();
  socket.receive({ type: 'operation.state', active: true, mode: 'continuous', desktop: { mode: 'desktop' } });
  const pause = control('暂停');
  assert.ok(pause);
  assert.equal(textContent(pause), '');
  assert.equal(pause.props['aria-keyshortcuts'], 'Control+Alt+Space');
  pause.props.onClick();
  assert.equal(sent().at(-1).action, 'pause');

  socket.receive({ type: 'operation.state', active: true, mode: 'hold', desktop: { mode: 'paused' }, message: '已暂停' });
  const resume = control('继续控制桌面');
  assert.ok(resume);
  assert.equal(textContent(resume), '');
  assert.equal(resume.props['aria-keyshortcuts'], 'Control+Alt+Space');
  assert.doesNotMatch(textContent(client.renderLiveCall()), /暂停|继续控制桌面/u);
  resume.props.onClick();
  assert.equal(sent().at(-1).action, 'resume');

  socket.receive({ type: 'operation.state', active: true, mode: 'hold', desktop: { mode: 'paused', needsCorrection: true },
    message: '转写中断，请重说最后一条指令。' });
  assert.match(textContent(client.renderLiveCall()), /转写中断/u);
  socket.receive({ type: 'operation.state', active: true, mode: 'hold', desktop: { mode: 'disconnected' },
    message: '请检查语音设置和网络后重试。' });
  assert.match(textContent(client.renderLiveCall()), /检查语音设置/u);
  assert.equal(control('桌面控制仅提供文字回复').props.disabled, true);
  control('重试连接').props.onClick();
  assert.equal(sent().at(-1).action, 'resume');
  socket.receive({ type: 'operation.state', active: true, mode: 'continuous', desktop: { mode: 'desktop' } });
  assert.doesNotMatch(textContent(client.renderLiveCall()), /转写中断|检查语音设置/u);
  const stop = control('停止');
  assert.ok(stop);
  assert.equal(textContent(stop), '');
  assert.equal(stop.props['aria-keyshortcuts'], 'Escape');
  client.events.dispatchEvent(new CustomEvent('screen-voice-shortcuts', { detail: { pause: false, stop: false } }));
  assert.equal(control('暂停').props['aria-keyshortcuts'], undefined);
  assert.equal(control('停止').props['aria-keyshortcuts'], undefined);
  stop.props.onClick();
  assert.equal(sent().at(-1).action, 'stop');
  assert.doesNotMatch(textContent(client.renderLiveCall()), /Ctrl\+Alt\+Space|Escape/u);
});

test('when both modes are unavailable, retry refreshes the session model without a model picker', async t => {
  const fixture = {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: false, desktopOnly: true,
      desktopUnavailable: 'Marina 当前会话模型暂不支持桌面控制。', message: '普通语音通话暂不可用',
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  };
  const client = await loadClient(true, fixture);
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const tree = client.renderLiveCall();
  const control = findAll(tree, node => node.props?.['aria-label'] === '控制桌面')[0];
  assert.equal(findAll(tree, node => node.type === 'select').length, 0);
  assert.equal(control.props.disabled, true);
  assert.match(textContent(tree), /Marina 当前会话模型暂不支持桌面控制/u);
  assert.doesNotMatch(textContent(tree), /请选择.*模型|DeepSeek Flash.*整理任务|Ctrl\+Alt\+Space/u);
  assert.equal(findAll(tree, node => node.type === 'textarea').length, 0);
  const [idle] = client.sockets;
  const retry = findAll(tree, node => hasClass(node, 'dsc-call-retry'))[0].props.onClick;
  fixture.ready = { ...fixture.ready, allowDesktopControl: true, desktopOnly: false, desktopUnavailable: undefined };
  retry();
  retry();
  assert.equal(idle.readyState, 3);
  assert.equal(client.sockets.length, 2);
  await new Promise(resolve => setImmediate(resolve));
  idle.receive({ type: 'call.availability', desktopOnly: true, message: 'stale connection' });
  const restored = client.renderLiveCall();
  assert.doesNotMatch(textContent(restored), /stale connection|暂不支持桌面控制/u);
  assert.equal(findAll(restored, node => hasClass(node, 'dsc-call-retry')).length, 0);
  assert.equal(findAll(restored, node => node.type === 'textarea').length, 1);
  assert.equal(findAll(restored, node => node.props?.['aria-label'] === '控制桌面')[0].props.disabled, false);
});

test('desktop commands have a separate draft, pause while editing and resume only on explicit send', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const control = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0]?.props;
  const composer = () => findAll(client.renderLiveCall(), node => node.type === 'textarea')[0]?.props;
  const send = () => control('发送并继续控制');
  const state = (mode, channel = 'hold') => socket.receive({
    type: 'operation.state', active: true, mode: channel, desktop: { mode },
  });
  const latest = () => JSON.parse(socket.sent.at(-1));
  const enter = { key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() {} };
  const chat = composer();
  chat.onChange({ target: { value: '普通通话草稿' } });
  control('控制桌面').onClick();
  state('desktop');
  assert.equal(composer().placeholder, '输入桌面指令…');
  assert.equal(composer().value, '');
  composer().onChange({ target: { value: '选择第二行' } });
  assert.ok(send().disabled, 'cannot resume while connecting');
  state('desktop', 'continuous');
  composer().onFocus();
  assert.equal(latest().action, 'pause');
  state('paused');
  const paused = socket.sent.length;
  composer().onKeyDown({ ...enter, nativeEvent: { isComposing: true } });
  composer().onKeyUp(enter);
  composer().onKeyDown({ ...enter, shiftKey: true });
  composer().onKeyUp(enter);
  composer().onKeyDown(enter);
  composer().onKeyDown({ ...enter, repeat: true });
  assert.equal(socket.sent.length, paused, 'wait for Enter release, ignoring IME confirmation and Shift+Enter');
  composer().onKeyUp(enter);
  composer().onKeyUp(enter);
  assert.equal(socket.sent.length, paused + 1);
  assert.deepEqual(latest(), { type: 'operation.control', action: 'desktopText', text: '选择第二行', buffering: true });
  assert.equal(composer().value, '');
  assert.match(textContent(client.renderLiveCall()), /选择第二行/u);
  assert.deepEqual(client.operationStates.at(-1), { active: true, returnFocus: true, paused: false });
  state('desktop', 'continuous');
  composer().onFocus();
  composer().onChange({ target: { value: '  向右移动一格 ' } });
  const click = send().onClick;
  click();
  click();
  assert.deepEqual(latest(), { type: 'operation.control', action: 'desktopText', text: '向右移动一格', buffering: true });
  assert.equal(client.operationStates.filter(event => event.returnFocus).length, 3);
  state('paused');
  composer().onChange({ target: { value: '长'.repeat(4001) } });
  const count = socket.sent.length;
  send().onClick();
  assert.match(textContent(client.renderLiveCall()), /4000/u);
  assert.equal(composer().value.length, 4001);
  composer().onChange({ target: { value: '待发桌面指令' } });
  const stale = send().onClick;
  control('静音').onClick();
  assert.equal(send().disabled, false, 'muting the microphone keeps desktop text usable');
  control('打开麦克风').onClick();
  state('disconnected');
  assert.equal(composer(), undefined);
  stale();
  socket.receive({ type: 'operation.state', active: false, message: '' });
  stale();
  assert.equal(composer().value, '普通通话草稿');
  assert.equal(socket.sent.length, count);
});

test('Marina keyboard recall focuses only a paused desktop command and returns focus on send', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const control = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0]?.props;
  const composer = () => findAll(client.renderLiveCall(), node => node.type === 'textarea')[0].props;
  const recall = () => client.events.dispatchEvent(new Event('screen-voice-command'));
  const state = mode => {
    socket.receive({
      type: 'operation.state', active: true, mode: mode === 'paused' ? 'hold' : 'continuous',
      desktop: { mode },
    });
    client.renderLiveCall();
  };
  control('控制桌面').onClick();
  state('desktop');
  const focusEvents = [];
  composer().ref.current = {
    style: { setProperty() {} }, scrollHeight: 36,
    focus() { focusEvents.push('focus'); composer().onFocus(); },
    blur() { focusEvents.push('blur'); },
  };
  recall();
  assert.deepEqual(focusEvents, [], 'recall during active control must leave the target focused');
  const beforePause = socket.sent.length;
  state('paused');
  assert.deepEqual(client.operationStates.at(-1), { active: true, returnFocus: false, paused: true });
  assert.deepEqual(focusEvents, [], 'takeover alone does not steal the keyboard');
  recall();
  assert.deepEqual(focusEvents, ['focus']);
  assert.equal(socket.sent.length, beforePause, 'recall does not send another pause or resume');
  composer().onChange({ target: { value: '移动到下一行' } });
  control('发送并继续控制').onClick();
  assert.deepEqual(JSON.parse(socket.sent.at(-1)), { type: 'operation.control', action: 'desktopText', text: '移动到下一行', buffering: true });
  assert.deepEqual(client.operationStates.at(-1), { active: true, returnFocus: true, paused: false });
  assert.deepEqual(focusEvents, ['focus', 'blur']);
  state('desktop');
  recall();
  state('paused');
  socket.receive({ type: 'operation.state', active: false });
  client.renderLiveCall();
  recall();
  assert.deepEqual(focusEvents, ['focus', 'blur'], 'resume and exit both remove the recall listener');
});

test('Marina delivers the spoken opening before live PCM without delaying corrections or replaying stale audio', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const control = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0].props;
  const state = (mode, channel = 'hold') => socket.receive({
    type: 'operation.state', active: true, mode: channel, desktop: { mode },
  });
  const levels = () => socket.sent.filter(value => typeof value !== 'string').map(value => new Int16Array(value)[0]);
  control('控制桌面').onClick();
  client.sendAudio(1);
  state('desktop');
  client.sendAudio(-1);
  state('desktop', 'continuous');
  assert.deepEqual(levels(), [32767, -32767], 'bounded ASR catch-up drains before live audio');
  for (let i = 1; i <= 8; i++) {
    client.sendAudio(0);
    assert.equal(levels().length, i + 2);
  }
  assert.deepEqual(levels(), [32767, -32767, ...Array(8).fill(0)]);
  state('disconnected');
  client.sendAudio(1);
  state('desktop', 'continuous');
  client.sendAudio(0.5);
  assert.equal(levels().at(-1), 16384);
  const resume = () => findAll(client.renderLiveCall(), node => node.type === 'button'
    && node.props?.['aria-label'] === '继续控制桌面')[0].props.onClick();
  state('paused');
  resume();
  client.sendAudio(1);
  control('静音').onClick();
  state('desktop', 'continuous');
  control('打开麦克风').onClick();
  client.sendAudio(0);
  assert.equal(levels().at(-1), 0);
  state('paused');
  resume();
  client.sendAudio(1);
  client.advance(4001);
  state('desktop', 'continuous');
  assert.match(textContent(client.renderLiveCall()), /请重新说一遍/u);
  assert.equal(JSON.parse(socket.sent.at(-1)).action, 'pause');
  state('desktop', 'continuous');
  client.sendAudio(-0.5);
  assert.equal(levels().at(-1), 0, 'a command suffix alone must not be sent after losing its prefix');
  state('paused');
  resume();
  client.sendAudio(-0.5);
  state('desktop', 'continuous');
  assert.equal(levels().at(-1), -16383, 'only a fresh command is accepted after explicit resume');
});

test('resume and fast typed corrections flush opening PCM once and never send a truncated command', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const button = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0].props;
  const state = (mode, openingAudio) => socket.receive({
    type: 'operation.state', active: true, mode: mode === 'desktop' && openingAudio === undefined ? 'continuous' : 'hold',
    desktop: { mode, openingAudio },
  });
  const latest = () => JSON.parse(socket.sent.at(-1));
  const audio = () => socket.sent.filter(frame => typeof frame !== 'string').map(frame => new Int16Array(frame)[0]);
  const resume = () => client.events.dispatchEvent(new Event('screen-voice-resume'));
  button('控制桌面').onClick();
  state('desktop');
  button('桌面指令').onFocus();
  button('桌面指令').onChange({ target: { value: '改看第二条' } });
  button('发送并继续控制').onClick();
  assert.equal(latest().buffering, true);
  client.sendAudio(1);
  state('paused');
  client.sendAudio(-1);
  state('desktop', 5);
  assert.deepEqual(audio(), [32767, -32767]);
  assert.deepEqual(latest(), { type: 'audio.ready', revision: 5 });
  client.sendAudio(0);
  state('desktop');
  assert.deepEqual(audio(), [32767, -32767, 0]);
  state('paused');
  resume();
  assert.equal(latest().buffering, true);
  for (let frame = 0; frame < 63; frame++) client.sendAudio(1);
  state('desktop', 6);
  assert.equal(latest().action, 'pause', 'more than four seconds by sample count');
  assert.equal(latest().openingLost, true);
  state('paused');
  resume();
  client.sendAudio(1);
  state('disconnected');
  assert.match(textContent(client.renderLiveCall()), /开头的语音未送达/u);
  resume();
  client.sendAudio(0.5);
  state('desktop');
  assert.deepEqual(audio(), [32767, -32767, 0, 16384]);
  state('paused');
  resume();
  client.sendAudio(1);
  button('退出操作').onClick();
  state('desktop', 7);
  assert.equal(latest().action, 'exit');
  assert.equal(audio().length, 4);
});

test('desktop-only mode opens the microphone on demand and stops transmitting during pause, loss and exit', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true,
    ready: { type: 'ready', allowOperations: true, allowDesktopControl: true, desktopOnly: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  const [socket] = client.sockets;
  const field = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0]?.props;
  const button = label => findAll(client.renderLiveCall(), node => node.type === 'button' && node.props?.['aria-label'] === label)[0]?.props;
  const state = (mode, channel = 'hold') => socket.receive({
    type: 'operation.state', active: true, mode: channel, desktop: { mode },
  });
  const audioCount = () => socket.sent.filter(value => typeof value !== 'string').length;
  assert.equal(findAll(client.renderLiveCall(), node => node.type === 'textarea').length, 0);
  field('控制桌面').onClick();
  assert.equal('decisionModel' in JSON.parse(socket.sent.at(-1)), false);
  await flush();
  client.sendAudio(1);
  state('desktop');
  await flush();
  client.sendAudio();
  assert.equal(audioCount(), 0);
  state('desktop', 'continuous');
  client.sendAudio();
  assert.equal(audioCount(), 3);
  assert.equal(new Int16Array(socket.sent.find(frame => typeof frame !== 'string'))[0], 32767, 'initial phrase starts at the button press');
  button('暂停').onClick();
  client.sendAudio();
  state('paused');
  client.sendAudio();
  assert.equal(audioCount(), 3);
  button('继续控制桌面').onClick();
  assert.equal(JSON.parse(socket.sent.at(-1)).action, 'resume');
  state('disconnected');
  assert.equal(client.microphone.stops, 1);
  button('重试连接').onClick();
  assert.equal(JSON.parse(socket.sent.at(-1)).action, 'resume');
  state('desktop', 'continuous');
  await flush();
  client.sendAudio(0.5);
  assert.equal(audioCount(), 4);
  assert.equal(new Int16Array(socket.sent.at(-1))[0], 16384, 'clears pending audio before reconnect');
  field('退出操作').onClick();
  state('desktop', 'continuous');
  client.sendAudio();
  assert.equal(audioCount(), 4, 'late status cannot restart input during exit');
  socket.receive({ type: 'operation.state', active: false, message: '' });
  assert.equal(client.microphone.stops, 2);
});

test('web and Worker calls ignore operation events even when the flag is present', async t => {
  for (const nativeDesktop of [true, false]) {
    const client = await loadClient(true, {
      nativeDesktop,
      ready: { type: 'ready', worker: nativeDesktop, allowOperations: true,
        audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
    });
    t.after(() => client.dispose());
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    client.sockets[0].receive({ type: 'operation.state', active: true, mode: 'hold', message: '操作' });
    assert.doesNotMatch(textContent(client.renderLiveCall()), /操作|按住说话/u);
    assert.equal(findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-control-mouse')).length, 0);
    assert.equal(findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-desktop-model')).length, 0);
    assert.deepEqual(client.operationStates, []);
  }
});

test('the project call shows screen sharing in the first render and enables it after the host confirms support', async () => {
  const client = await loadClient(true, {
    sessionId: 'workpai-claude-fixture',
    ready: {
      type: 'ready', worker: true, allowScreenSharing: true,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
    },
  });
  const control = (tree, label) => findAll(tree, node => node.props?.['aria-label'] === label)[0];
  try {
    const first = client.renderLiveCall();
    assert.ok(control(first, '挂断'));
    const share = control(first, '共享屏幕');
    assert.ok(share, 'screen sharing appears with the other controls before connection');
    assert.equal(share.props.disabled, true);
    share.props.onClick();
    assert.deepEqual(client.sockets[0].sent, []);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(control(client.renderLiveCall(), '共享屏幕').props.disabled, false);
  } finally {
    client.dispose();
  }
});

test('the host can deny screen sharing in the project voice window', async () => {
  const client = await loadClient(true, {
    sessionId: 'workpai-claude-fixture',
    ready: {
      type: 'ready', worker: true, allowScreenSharing: false,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
    },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === '共享屏幕').length, 0);
  } finally {
    client.dispose();
  }
});

test('screen sharing is ordered before the next voice-window message on the same socket', async () => {
  const outOfBand = [];
  const client = await loadClient(true, {
    ready: {
      type: 'ready', screenSharing: false,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
    },
    async fetch(path, options) {
      if (path === '/screen-voice/call/state') {
        const state = JSON.parse(options.body);
        outOfBand.push(state);
        if (state.screenSharing) return new Promise(() => {});
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  const control = label => findAll(client.renderLiveCall(), node => node.props?.['aria-label'] === label)[0];
  const draft = text => findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-input'))[0]
    .props.onChange({ target: { value: text } });
  try {
    client.renderLiveCall();
    assert.equal(control('共享屏幕'), undefined);
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;

    draft('我屏幕上是什么？');
    control('共享屏幕').props.onClick();
    control('发送').props.onClick();
    assert.deepEqual(socket.sent.map(frame => JSON.parse(frame)), [
      { type: 'screen-sharing.set', enabled: true },
      { type: 'text.submit', text: '我屏幕上是什么？' },
    ]);
    assert.deepEqual(outOfBand, [], 'screen sharing must not be sent through a racing HTTP request');
    assert.equal(control('停止共享屏幕').props['data-active'], true);

    socket.receive({ type: 'screen-sharing.updated', enabled: true });
    draft('说一句话。');
    control('停止共享屏幕').props.onClick();
    control('发送').props.onClick();
    assert.deepEqual(socket.sent.slice(-2).map(frame => JSON.parse(frame)), [
      { type: 'screen-sharing.set', enabled: false },
      { type: 'text.submit', text: '说一句话。' },
    ]);
  } finally {
    client.dispose();
  }
});

test('disconnect during microphone permission releases a stream that arrives later', async () => {
  let allowMicrophone;
  const client = await loadClient(true, {
    microphonePermission: new Promise(resolve => { allowMicrophone = resolve; }),
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 }, manualSubmitEnabled: true },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;
    socket.close();
    allowMicrophone();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(client.microphone.stops, 1);
    assert.equal(findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-call-error')).length, 1);
  } finally {
    client.dispose();
  }
});

test('a call shows the speech quota error in the active language and keeps other service messages intact', async t => {
  const client = await loadClient(true, {
    nativeDesktop: true, language: 'en',
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const banner = () => textContent(findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-call-error'))[0]);
  socket.receive({ type: 'error', message: '百炼免费额度已用完。', ttsCode: 'FREE_TIER_ONLY', recoverable: true });
  assert.match(banner(), /free quota.*Bailian.*billing settings/i);
  socket.receive({ type: 'error', message: 'Transcription unavailable.' });
  assert.equal(banner(), 'Transcription unavailable.');
});

test('recoverable call errors clear after successful input or output while later errors remain visible', async (t) => {
  const client = await loadClient(true, {
    ready: {
      type: 'ready', speakerEnabled: false,
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
    },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const banner = () => findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-call-error'))[0];
  const refusal = '实时语音服务拒绝了一次请求。';
  const recoverable = { type: 'error', message: refusal, recoverable: true };

  socket.receive(recoverable);
  assert.equal(textContent(banner()), refusal);
  socket.receive({ type: 'transcription.started', utteranceId: 'input' });
  assert.equal(textContent(banner()), refusal);
  socket.receive({ type: 'transcription.completed', utteranceId: 'input', text: '正常输入。' });
  assert.equal(banner(), undefined);

  socket.receive(recoverable);
  socket.receive({ type: 'task.spoken.updated', taskId: 'task', text: '正常口语字幕。' });
  assert.equal(banner(), undefined);

  socket.receive(recoverable);
  const laterError = '实时语音服务未完成这次播报，任务结果已保留在 DSH。';
  socket.receive({ type: 'error', message: laterError });
  socket.receive({ type: 'output_text.done', utteranceId: 'another-reply', text: '另一轮答复。' });
  assert.equal(textContent(banner()), laterError);
});
test('a provider disconnect keeps its reason visible with the retry button', async (t) => {
  const client = await loadClient(true, {
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const reason = '实时语音服务未确认清理会话上下文，请重新通话。';

  socket.receive({ type: 'closed', reason });
  socket.close();

  const [banner] = findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-call-error'));
  assert.equal(textContent(banner), reason + '重试');
  assert.equal(client.microphone.stops, 1);
});

test('floating assistant delegates Markdown to the host while user messages stay plain text', async () => {
  const client = await loadClient(true);
  const assistant = '**重点**\n\n- 项目一\n- 项目二\n\n`inline`';
  const user = '**用户输入** <img src=x onerror=alert(1)>';
  const tree = client.renderCall([
    { id: 'user', role: 'user', text: user, live: false },
    { id: 'assistant', role: 'assistant', text: assistant, live: false },
    { id: 'empty', role: 'assistant', text: '', live: true },
  ]);
  const markdown = findAll(tree, node => node.type === client.MarkdownText);
  assert.equal(markdown.length, 1);
  assert.equal(markdown[0].props.text, assistant);
  assert.equal(markdown[0].props.streaming, false);
  assert.equal(markdown[0].props.variant, 'body');
  assert.equal(markdown[0].props.omitHtml, true);
  assert.equal(markdown[0].props.labels.code.copyLabel, '复制');
  assert.equal(markdown[0].props.labels.code.copiedLabel, '已复制');
  assert.equal(markdown[0].props.labels.footnotes, '脚注');
  const userMessage = findAll(tree, node => node.props?.className?.includes('dsc-message-user'))[0];
  assert.deepEqual(userMessage.children[0].children, [user]);
  assert.equal(findAll(tree, node => node.props?.dangerouslySetInnerHTML).length, 0);
  client.dispose();
});

test('streaming Markdown preserves the host cache labels through updates and compact toggles', async () => {
  const client = await loadClient(true);
  const render = (text, live) => client.renderCall([{ id: 'reply', role: 'assistant', text, live }]);
  let tree = render('这是 **重', true);
  let markdown = findAll(tree, node => node.type === client.MarkdownText)[0];
  const labels = markdown.props.labels;
  assert.equal(markdown.props.text, '这是 **重');
  assert.equal(markdown.props.streaming, true);

  tree = render('这是 **重点**\n\n- 下一项', true);
  markdown = findAll(tree, node => node.type === client.MarkdownText)[0];
  assert.equal(markdown.props.text, '这是 **重点**\n\n- 下一项');
  assert.equal(markdown.props.streaming, true);
  assert.strictEqual(markdown.props.labels, labels);
  findAll(tree, node => node.props?.['aria-label'] === '收起窗口')[0].props.onClick();

  tree = render('这是 **重点**\n\n- 下一项', false);
  assert.equal(tree.props['data-compact'], true);
  markdown = findAll(tree, node => node.type === client.MarkdownText)[0];
  assert.equal(markdown.props.streaming, false);
  assert.strictEqual(markdown.props.labels, labels);
  findAll(tree, node => node.props?.['aria-label'] === '展开窗口')[0].props.onClick();
  tree = render('这是 **重点**\n\n- 下一项', false);
  assert.equal(tree.props['data-compact'], false);
  assert.strictEqual(findAll(tree, node => node.type === client.MarkdownText)[0].props.labels, labels);
  client.dispose();
});

test('floating transcript keeps only chat text while the current phase and elapsed time stay visible', async () => {
  const client = await loadClient(true);
  const current = { id: 'turn-1', startedAt: 100_000, reasoning: '不展示的思考', tools: [{ id: 'search', name: 'web_search', status: 'running' }] };
  const labels = { queued: '正在等待处理...', thinking: '正在深度求索中...', tool: '正在调用工具...', responding: '正在回复...', approval: '等待权限确认...' };
  const messages = [{ id: 'answer', role: 'assistant', text: '**正常回复**', live: true }];
  for (const [phase, label] of Object.entries(labels)) {
    const tree = client.renderCall(messages, [{ ...current, phase, detail: '不展示的工具说明' }]);
    const transcript = findAll(tree, node => hasClass(node, 'dsc-call-transcript'))[0];
    assert.equal(textContent(transcript), '**正常回复**');
    assert.equal(findAll(tree, node => node.type === 'details').length, 0);
    assert.equal(textContent(findAll(tree, node => hasClass(node, 'dsc-call-progress-text'))[0]), label);
    assert.equal(textContent(findAll(tree, node => hasClass(node, 'dsc-call-progress-time'))[0]), '0秒');
  }
  assert.equal(client.intervalCount, 1);
  client.dispose();
  assert.equal(client.intervalCount, 0);
});

test('elapsed time continues through phases and compact toggles without restarting or adding timers', async () => {
  const client = await loadClient(true);
  const current = { id: 'turn-1', phase: 'thinking', startedAt: 100_000, reasoning: '', tools: [] };
  let tree = client.renderCall([], [current]);
  client.advance(5000);
  tree = client.renderCall([], [{ ...current, phase: 'tool' }]);
  const timer = () => findAll(tree, node => hasClass(node, 'dsc-call-progress-time'))[0];
  assert.equal(textContent(timer()), '5秒');
  assert.equal(timer().props['aria-hidden'], true, 'screen readers should not announce every tick');
  findAll(tree, node => node.props?.['aria-label'] === '收起窗口')[0].props.onClick();
  client.advance(2000);
  tree = client.renderCall([], [{ ...current, phase: 'responding' }]);
  assert.equal(tree.props['data-compact'], true);
  assert.equal(textContent(timer()), '7秒');
  findAll(tree, node => node.props?.['aria-label'] === '展开窗口')[0].props.onClick();
  tree = client.renderCall([], [current]);
  assert.equal(textContent(timer()), '7秒');
  assert.equal(client.intervalCount, 1);
  client.dispose();
  assert.equal(client.intervalCount, 0);
});

test('completed, interrupted and failed turns remove status and timer while preserving replies', async () => {
  const client = await loadClient(true);
  const current = { id: 'turn-1', startedAt: 100_000, reasoning: '', tools: [] };
  const messages = [{ id: 'answer', role: 'assistant', text: '保留的回答', live: false }];
  for (const phase of ['completed', 'interrupted', 'failed']) {
    client.renderCall(messages, [{ ...current, phase: 'thinking' }]);
    assert.equal(client.intervalCount, 1);
    const tree = client.renderCall(messages, [{ ...current, phase }]);
    assert.equal(findAll(tree, node => hasClass(node, 'dsc-call-progress')).length, 0);
    assert.equal(findAll(tree, node => node.type === client.MarkdownText && node.props.text === '保留的回答').length, 1);
    assert.equal(client.intervalCount, 0);
  }
  client.dispose();
});

test('elapsed time resumes from the activity start, formats minutes and resets for a new request', async () => {
  const client = await loadClient(true);
  const current = { id: 'reconnected', phase: 'thinking', startedAt: 85_000, reasoning: '', tools: [] };
  let tree = client.renderCall([], [current]);
  const elapsed = () => textContent(findAll(tree, node => hasClass(node, 'dsc-call-progress-time'))[0]);
  assert.equal(elapsed(), '15秒');
  client.advance(50_000);
  tree = client.renderCall([], [current]);
  assert.equal(elapsed(), '1分5秒');
  tree = client.renderCall([], [{ ...current, id: 'next', startedAt: 150_000 }]);
  assert.equal(elapsed(), '0秒');
  client.advance(3_661_000);
  tree = client.renderCall([], [{ ...current, id: 'next', startedAt: 150_000 }]);
  assert.equal(elapsed(), '1小时1分1秒');
  client.dispose();
});

test('a processing bar arriving after the user message keeps it visible before any AI reply', async () => {
  const client = await loadClient(true);
  const messages = [{ id: 'user', role: 'user', text: '上海人流最大的景点是哪个呀', live: false }];
  client.renderCall(messages);
  assert.equal(client.transcript.scrollTop, 455);
  // Activity arrives separately, without a new messages array or assistant text.
  client.transcript.clientHeight -= 23;
  const current = { id: 'turn-1', phase: 'thinking', startedAt: 100_000, reasoning: '', tools: [] };
  client.renderCall(messages, [current]);
  assert.equal(client.transcript.scrollTop, 478, 'follow the smaller viewport immediately');
  client.transcript.scrollTop = 100;
  const writes = client.transcript.writes;
  client.advance(1000);
  client.renderCall(messages, [current]);
  assert.equal(client.transcript.writes, writes, 'elapsed ticks must not scroll someone reading history');
  assert.equal(client.transcript.scrollTop, 100);
  client.renderCall(messages, [{ ...current, phase: 'tool' }]);
  assert.equal(client.transcript.writes, writes, 'busy phase changes keep the same viewport');
  client.dispose();
});

test('only the latest assistant reply gets a copy action after the whole host turn completes', async () => {
  const client = await loadClient(true);
  const previous = { id: 'old', role: 'assistant', text: '之前的回复', live: false, activityId: 'previous' };
  const latest = { id: 'latest', role: 'assistant', text: '最新回复', live: false, activityId: 'current' };
  const current = { id: 'current', phase: 'thinking', startedAt: 100_000, reasoning: '', tools: [] };
  const buttons = tree => findAll(tree, node => hasClass(node, 'dsc-copy'));
  for (const phase of ['queued', 'thinking', 'responding', 'tool', 'approval', 'failed', 'interrupted']) {
    assert.equal(buttons(client.renderCall([previous, latest], [{ ...current, phase }])).length, 0, phase);
  }
  // Text is complete at turn/end even while output_text.done waits for playback.
  let tree = client.renderCall([previous, { ...latest, live: true }], [{ ...current, phase: 'completed' }]);
  assert.equal(buttons(tree).length, 1);
  const replies = findAll(tree, node => hasClass(node, 'dsc-message-assistant'));
  assert.equal(findAll(replies[0], node => hasClass(node, 'dsc-copy')).length, 0);
  assert.equal(findAll(replies[1], node => hasClass(node, 'dsc-copy')).length, 1);
  assert.equal(buttons(tree)[0].props.title, undefined);
  assert.equal(buttons(tree)[0].props['aria-label'], '复制最新回复');
  tree = client.renderCall([previous, latest, { id: 'new', role: 'assistant', text: '', live: true }]);
  assert.equal(buttons(tree).length, 0, 'an empty new stream cannot leave the old copy button behind');
  tree = client.renderCall([previous], [{ ...current, phase: 'completed' }]);
  assert.equal(buttons(tree).length, 0, 'a completed newer turn cannot make an older reply look current');
  client.dispose();
});

test('reply copy uses the full displayed message, reports success and cleans up clipboard helpers', async () => {
  const client = await loadClient(true);
  const text = '**完整回复**\n\n- 第一项\n- 第二项\n\n`inline`';
  const messages = [{ id: 'reply', role: 'assistant', text, live: false }];
  const button = tree => findAll(tree, node => hasClass(node, 'dsc-copy'))[0];
  let tree = client.renderCall(messages);
  button(tree).props.onClick();
  tree = client.renderCall(messages);
  assert.equal(client.clipboard, text);
  assert.equal(client.copyHelpers, 0);
  assert.equal(textContent(button(tree)), '已复制');
  assert.equal(client.pendingTimeouts, 1);
  client.expireTimeouts();
  tree = client.renderCall(messages);
  assert.equal(textContent(button(tree)), '复制');
  assert.equal(client.pendingTimeouts, 0);
  client.setCopyAllowed(false);
  button(tree).props.onClick();
  tree = client.renderCall(messages);
  assert.equal(textContent(button(tree)), '复制失败');
  assert.equal(client.copyHelpers, 0);
  client.dispose();
  assert.equal(client.pendingTimeouts, 0);
});

test('the popup waits for spoken task results without rendering raw text or a copy action', async () => {
  const client = await loadClient(true, {
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;
    const activity = (id, phase) => socket.receive({
      type: 'call.activity',
      activity: { id, phase, startedAt: 100_000, reasoning: '', tools: [] },
    });
    const observation = (taskId, status, text, spokenPending) => socket.receive({
      type: 'task.observation', observation: { taskId, status, spokenPending, ...(text ? { voiceMessage: { id: taskId, text } } : {}) },
    });
    const spoken = (taskId, text, live = false) => socket.receive({
      type: live ? 'task.spoken.updated' : 'task.spoken', taskId, text,
    });
    const replies = tree => findAll(tree, node => node.type === client.MarkdownText).map(({ props }) => props.text);
    const copy = tree => findAll(tree, node => hasClass(node, 'dsc-copy'))[0];
    const status = tree => textContent(findAll(tree, node => hasClass(node, 'dsc-call-progress-text'))[0]);

    activity('first', 'thinking');
    observation('first', 'running', '正在准备内容。');
    assert.deepEqual(replies(client.renderLiveCall()), []);
    assert.equal(status(client.renderLiveCall()), '正在深度求索中...');
    activity('first', 'tool');
    assert.equal(status(client.renderLiveCall()), '正在调用工具...');

    activity('first', 'completed');
    observation('first', 'completed', '**第一项完整答复**', true);
    let tree = client.renderLiveCall();
    assert.deepEqual(replies(tree), []);
    assert.equal(status(tree), '');
    assert.equal(copy(tree), undefined);

    spoken('first', '第一项', true);
    spoken('first', '第一项口播', true);
    tree = client.renderLiveCall();
    assert.deepEqual(replies(tree), ['第一项口播']);
    assert.equal(status(tree), '');
    assert.equal(copy(tree), undefined);
    assert.equal(findAll(tree, node => node.type === client.MarkdownText)[0].props.streaming, true);

    activity('second', 'queued');
    assert.equal(status(client.renderLiveCall()), '正在等待处理...');
    activity('second', 'completed');
    observation('second', 'completed', undefined, true);
    spoken('first', '第一项口播。');
    observation('first', 'completed', '迟到的第一项完整答复', false);
    tree = client.renderLiveCall();
    assert.deepEqual(replies(tree), ['第一项口播。']);
    assert.equal(status(tree), '');
    assert.equal(copy(tree), undefined);

    spoken('second', '第二项口播。');
    observation('second', 'completed', '第二项完整答复', true);
    spoken('second', '迟到的第二项字幕', true);
    spoken('first', '第一项修订口播。');
    tree = client.renderLiveCall();
    assert.deepEqual(replies(tree), ['第一项修订口播。', '第二项口播。']);
    assert.equal(status(tree), '');
    copy(tree).props.onClick();
    assert.equal(client.clipboard, '第二项口播。');
  } finally {
    client.dispose();
  }
});

test('the popup shows completed text for a queued task until that task starts producing captions', async (t) => {
  const client = await loadClient(true, {
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  t.after(() => client.dispose());
  client.renderLiveCall();
  await new Promise(resolve => setImmediate(resolve));
  const [socket] = client.sockets;
  const activity = id => socket.receive({
    type: 'call.activity',
    activity: { id, phase: 'completed', startedAt: 100_000, reasoning: '', tools: [] },
  });
  const caption = (taskId, text, live) => socket.receive({
    type: live ? 'task.spoken.updated' : 'task.spoken', taskId, text,
  });
  const replies = () => findAll(client.renderLiveCall(), node => node.type === client.MarkdownText)
    .map(({ props }) => [props.text, props.streaming]);
  const copy = () => findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-copy'))[0];

  activity('first');
  caption('first', '第一项正在播报。', true);
  activity('second');
  socket.receive({
    type: 'task.observation',
    observation: {
      taskId: 'second', status: 'completed', spokenPending: true, showOriginalWhilePending: true,
      voiceMessage: { id: 'second', text: '**第二项完整答复**' },
    },
  });
  assert.deepEqual(replies(), [['第一项正在播报。', true], ['**第二项完整答复**', false]]);
  copy().props.onClick();
  assert.equal(client.clipboard, '**第二项完整答复**');

  caption('first', '第一项播报结束。', false);
  caption('second', '第二项口播', true);
  assert.deepEqual(replies(), [['第一项播报结束。', false], ['第二项口播', true]]);
  assert.equal(copy(), undefined);

  caption('second', '第二项口播。', false);
  assert.deepEqual(replies(), [['第一项播报结束。', false], ['第二项口播。', false]]);
  copy().props.onClick();
  assert.equal(client.clipboard, '第二项口播。');
});

for (const fromReady of [false, true]) {
  test(`the popup keeps the original Markdown for a narrated result ${fromReady ? 'on reconnect' : 'during a call'}`, async (t) => {
    const text = '**运行示例**\n\n```js\nconsole.log("ok");\n```\n\n运行后会打印 ok。';
    const activity = { id: 'task', phase: 'completed', startedAt: 100_000, reasoning: '', tools: [] };
    const observation = {
      taskId: 'task', status: 'completed', spokenPending: true, displayOriginal: true,
      voiceMessage: { id: 'task', text },
    };
    const client = await loadClient(true, {
      ready: {
        type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
        ...(fromReady ? { activity, result: { observation, spoken: '重连前的口语字幕。' }, spokenPendingTaskIds: ['task'] } : {}),
      },
    });
    t.after(() => client.dispose());
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;
    if (!fromReady) {
      socket.receive({ type: 'call.activity', activity });
      socket.receive({ type: 'task.observation', observation });
    }

    function assertOriginal() {
      const tree = client.renderLiveCall();
      const replies = findAll(tree, node => node.type === client.MarkdownText);
      assert.deepEqual(replies.map(({ props }) => [props.text, props.streaming]), [[text, false]]);
      const [copy] = findAll(tree, node => hasClass(node, 'dsc-copy'));
      assert.ok(copy);
      copy.props.onClick();
      assert.equal(client.clipboard, text);
    }

    assertOriginal();
    socket.receive({ type: 'task.spoken.updated', taskId: 'task', text: '播报中的纯文本。' });
    assertOriginal();
    socket.receive({ type: 'task.spoken', taskId: 'task', text: '正式口语字幕。' });
    assertOriginal();
  });
}

test('the popup restores pending spoken results from ready and shows full text only on terminal fallback', async () => {
  const client = await loadClient(true, {
    ready: {
      type: 'ready',
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
      activity: { id: 'task', phase: 'completed', startedAt: 100_000, reasoning: '', tools: [] },
      result: { observation: { taskId: 'task', status: 'completed', spokenPending: true }, spoken: '尚未播完' },
      spokenPendingTaskIds: ['older'],
    },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;
    const status = tree => textContent(findAll(tree, node => hasClass(node, 'dsc-call-progress-text'))[0]);
    const replies = tree => findAll(tree, node => node.type === client.MarkdownText).map(({ props }) => props.text);
    assert.equal(status(client.renderLiveCall()), '');
    assert.deepEqual(replies(client.renderLiveCall()), ['尚未播完']);
    assert.equal(findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-copy')).length, 0);
    socket.receive({ type: 'task.observation', observation: { taskId: 'task', status: 'completed', spokenPending: false,
      voiceMessage: { id: 'task', text: '以完整答复回退。' } } });
    assert.deepEqual(replies(client.renderLiveCall()), ['以完整答复回退。']);
    assert.equal(status(client.renderLiveCall()), '');
    socket.receive({ type: 'task.observation', observation: { taskId: 'older', status: 'completed', spokenPending: false } });
    assert.equal(status(client.renderLiveCall()), '');
    const [copy] = findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-copy'));
    copy.props.onClick();
    assert.equal(client.clipboard, '以完整答复回退。');
  } finally {
    client.dispose();
  }
});

test('discarded transcription clears only its live user bubble without showing an error', async () => {
  const client = await loadClient(true, {
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;
    socket.receive({ type: 'transcription.completed', utteranceId: 'final', text: '上一条已确认。' });
    socket.receive({ type: 'transcription.started', utteranceId: 'live' });
    socket.receive({ type: 'transcription.updated', utteranceId: 'live', text: '临时片段。' });
    socket.receive({ type: 'transcription.started', utteranceId: 'other' });
    socket.receive({ type: 'transcription.updated', utteranceId: 'other', text: '另一条临时字幕。' });
    const messages = () => findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-message-user')).map(textContent);
    assert.deepEqual(messages(), ['上一条已确认。', '临时片段。', '另一条临时字幕。']);
    socket.receive({ type: 'transcription.discarded', utteranceId: 'live' });
    socket.receive({ type: 'transcription.discarded', utteranceId: 'final' });
    assert.deepEqual(messages(), ['上一条已确认。', '另一条临时字幕。']);
    assert.equal(findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-call-error')).length, 0);
  } finally {
    client.dispose();
  }
});

test('continued speech updates one live user bubble across multiple fragments and late recognition', async () => {
  const client = await loadClient(true, {
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;
    const receive = (type, utteranceId, payload) => socket.receive({ type: 'transcription.' + type, utteranceId, ...payload });
    const messages = () => findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-message-user'))
      .map(node => [textContent(node), hasClass(node, 'dsc-live')]);

    receive('started', 'first');
    receive('updated', 'first', { text: '那你前面' });
    receive('continued', 'second', { previousUtteranceId: 'first' });
    receive('started', 'second');
    assert.deepEqual(messages(), [['那你前面', true]]);

    receive('completed', 'first', { text: '那你前面说的' });
    receive('updated', 'second', { text: '备份' });
    assert.deepEqual(messages(), [['那你前面说的 备份', true]]);
    receive('completed', 'second', { text: '备份方案' });
    assert.deepEqual(messages(), [['那你前面说的 备份方案', false]]);

    receive('continued', 'third', { previousUtteranceId: 'second' });
    receive('started', 'third');
    assert.deepEqual(messages(), [['那你前面说的 备份方案', true]]);
    receive('updated', 'first', { text: '迟到的旧增量' });
    receive('completed', 'third', { text: '现在还能用吗？' });
    assert.deepEqual(messages(), [['那你前面说的 备份方案 现在还能用吗？', false]]);

    receive('started', 'independent');
    receive('completed', 'independent', { text: '然后讲一下日志。' });
    assert.deepEqual(messages(), [
      ['那你前面说的 备份方案 现在还能用吗？', false], ['然后讲一下日志。', false],
    ]);
  } finally {
    client.dispose();
  }
});

test('continued captions retain confirmed text and omit discarded or failed fragments', async () => {
  const client = await loadClient(true, {
    ready: { type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 } },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const [socket] = client.sockets;
    const receive = (type, utteranceId, payload) => socket.receive({ type: 'transcription.' + type, utteranceId, ...payload });
    const messages = () => findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-message-user'))
      .map(node => [textContent(node), hasClass(node, 'dsc-live')]);
    const errors = () => findAll(client.renderLiveCall(), node => hasClass(node, 'dsc-call-error')).map(textContent);

    for (const [prefix, tail, type] of [
      ['已确认的第一条。', 'empty', 'discarded'], ['已确认的第二条。', 'broken', 'failed'],
    ]) {
      const first = `${tail}:prefix`;
      receive('started', first);
      receive('completed', first, { text: prefix });
      receive('continued', tail, { previousUtteranceId: first });
      receive('started', tail);
      receive('updated', tail, { text: '未确认的尾段' });
      assert.deepEqual(messages().at(-1), [prefix + ' 未确认的尾段', true]);
      receive(type, tail, type === 'failed' ? { message: '语音识别失败。' } : {});
      assert.deepEqual(messages().at(-1), [prefix, false]);
      assert.deepEqual(errors(), type === 'failed' ? ['语音识别失败。'] : []);
    }

    receive('started', 'failed-first');
    receive('updated', 'failed-first', { text: '语音服务未确认的开头' });
    receive('failed', 'failed-first', { message: '语音识别失败。' });
    receive('continued', 'valid-tail', { previousUtteranceId: 'failed-first' });
    receive('started', 'valid-tail');
    receive('completed', 'valid-tail', { text: '已确认的第三条。' });

    assert.deepEqual(messages(), [
      ['已确认的第一条。', false], ['已确认的第二条。', false], ['已确认的第三条。', false],
    ]);
  } finally {
    client.dispose();
  }
});

test('the popup restores a completed spoken result that has no raw text', async () => {
  const client = await loadClient(true, {
    ready: {
      type: 'ready',
      audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
      activity: { id: 'task', phase: 'completed', startedAt: 100_000, reasoning: '', tools: [] },
      result: { observation: { taskId: 'task', status: 'completed' }, spoken: '[voice:serious]已找到原因。' },
    },
  });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const tree = client.renderLiveCall();
    const [reply] = findAll(tree, node => node.type === client.MarkdownText);
    assert.equal(reply.props.text, '已找到原因。');
    assert.equal(findAll(tree, node => hasClass(node, 'dsc-call-progress')).length, 0);
    const [copy] = findAll(tree, node => hasClass(node, 'dsc-copy'));
    copy.props.onClick();
    assert.equal(client.clipboard, '已找到原因。');
  } finally {
    client.dispose();
  }
});

test('the popup hides speech tags in streamed captions, formal replies, and clipboard text', async () => {
  const client = await loadClient(true, { ready: {
    type: 'ready', audio: { format: 'pcm_s16le', inputSampleRate: 16_000, outputSampleRate: 24_000 },
  } });
  try {
    client.renderLiveCall();
    await new Promise(resolve => setImmediate(resolve));
    const socket = client.sockets.at(-1);
    const renders = () => findAll(client.renderLiveCall(), node => node.type === client.MarkdownText).map(node => node.props.text);
    socket.receive({ type: 'task.spoken.updated', taskId: 'task', text: '回答[gi' });
    assert.deepEqual(renders(), ['回答']);
    socket.receive({ type: 'task.spoken.updated', taskId: 'task', text: '回答[giggles][curious]继续。' });
    assert.deepEqual(renders(), ['回答继续。']);
    socket.receive({ type: 'task.observation', observation: {
      taskId: 'task', status: 'completed', displayOriginal: true,
      voiceMessage: { id: 'answer', text: '[serious]答复完成。`[giggles]`' },
    } });
    const tree = client.renderLiveCall();
    assert.deepEqual(renders(), ['答复完成。`[giggles]`']);
    const [copy] = findAll(tree, node => hasClass(node, 'dsc-copy'));
    copy.props.onClick();
    assert.equal(client.clipboard, '答复完成。`[giggles]`');
  } finally {
    client.dispose();
  }
});
