import type { Frame, Failure } from './host-protocol.js';

type Incoming = Exclude<Frame, { type: 'error' }>
  | { type: 'error'; failure?: Failure; message?: string }
  | { type: 'local-error'; error: unknown };
type Injection = { placement?: 'head' | 'body' } & (
  | { kind: 'global'; name: string; value: unknown }
  | { kind: 'script' | 'style'; text: string }
  | { kind: 'script-src' | 'script-preload'; src: string }
  | { kind: 'html'; html: string }
);
type AudioPacket = { text: string } | { audio: string };
type VoiceOrigin = { originConversationId?: string; originInForeground?: boolean };
export interface RendererBridge {
  boot(): Promise<{ injections: Injection[]; systemLanguage: string }>;
  pickWorkspace(): Promise<string | null>;
  nextStream(id: string): void;
  endStream(id: string): void;
  sendStream(id: string, value: unknown): void;
  closeStream(id: string): void;
  openStream(id: string, endpoint: string, payload: unknown, hasUplink: boolean): Promise<void>;
  onStream(listener: (frame: Frame & { id: string }) => void): () => void;
  setTitlebarTheme(dark: boolean): void;
  settings?(action: 'locale', language: string): Promise<unknown>;
  openVoice(sessionId: string, source?: VoiceOrigin): Promise<unknown>;
  onVoiceSession(listener: (sessionId: string | null) => void): () => void;
  onOpenConversation?(listener: (conversationId: string) => void): () => void;
  conversationView?(id: string | null, removed?: readonly string[]): void;
}

// Electron's Chromium supports the Uint8Array base64 methods beyond the ES2022 lib.
interface VoiceBytes extends Uint8Array { toBase64(): string }
interface VoiceByteConstructor {
  new(data: ArrayBuffer): VoiceBytes;
  fromBase64(input: string): VoiceBytes;
}

(() => {
  const scope = globalThis as typeof globalThis & {
    officialDesktop: RendererBridge;
    __DSH_BOOT_READY__?: PromiseWithResolvers<void>;
    __DSH_TRANSPORT__?: { fetch: typeof fetchLocal; openStream: typeof openStream; ownsHost: true };
    __DSH_FILE_UPLOAD__?: { fetch: typeof fetchLocal };
    __DSH_DIRECTORY_PICKER__?: { pick: () => Promise<string | null> };
    __DSH_LOCALE__?: { read(): { languages: string[]; preference: null }; onChange(language: string): void };
    screenVoiceNative?: { close(): void };
    screenVoiceDesktop?: {
      open(id: string): Promise<unknown>;
      openSocket(id: string): DesktopVoiceSocket;
      readAloud(id: string, signal: AbortSignal): AsyncIterable<unknown>;
      readMessage(id: string, messageId: string, signal: AbortSignal): AsyncIterable<unknown>;
      onCallChanged: RendererBridge['onVoiceSession'];
    };
    workPaiMarinaOrigin?(id: string): VoiceOrigin | undefined;
  };
  const desktop = scope.officialDesktop;
  const bytes = Uint8Array as VoiceByteConstructor & Uint8ArrayConstructor;
  const fetchLocal = (input: string | URL, init?: RequestInit) => globalThis.fetch(localUrl(input), init);
  const nonce = document.currentScript?.nonce ?? '';
  const baseUrl = new URL(document.baseURI);
  const boot = scope.__DSH_BOOT_READY__ ??= Promise.withResolvers();
  const streams = new Map<string, StreamReceiver>();
  void boot.promise.catch(() => {});

  function brandLoadingPage() {
    const root = document.getElementById('root');
    if (!root) return;

    // DSH mounts its loading card before the brand plugin can register its slots.
    const observer = new MutationObserver(replaceWordmark);
    function replaceWordmark() {
      const wordmark = root?.querySelector(':scope > [data-dsh-boot] > div > :first-child');
      if (!wordmark) return;
      observer.disconnect();
      if (wordmark.textContent !== 'HARNESS') return;

      const logo = new Image(61, 61);
      logo.alt = 'WorkPai';
      logo.src = '/workpai-logo.png';
      logo.style.display = 'block';
      wordmark.replaceChildren(logo);
    }
    observer.observe(root, { childList: true });
    replaceWordmark();
  }

  function localUrl(input: string | URL) {
    const url = new URL(input, baseUrl);
    if (url.protocol !== baseUrl.protocol || url.host !== baseUrl.host || url.username || url.password) {
      throw new Error('DSH 客户端资源必须来自本地应用。');
    }
    return url.href;
  }

  function loadScript(src: string) {
    return new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = localUrl(src);
      script.addEventListener('load', () => {
        script.remove();
        resolve();
      }, { once: true });
      script.addEventListener('error', () => {
        script.remove();
        reject(new Error(`无法加载 DSH 客户端资源 ${src}`));
      }, { once: true });
      document.head.append(script);
    });
  }

  async function applyInjections(rows: readonly Injection[]) {
    // The official client expects boot injections in their original order.
    for (const row of rows) {
      const target = row.placement === 'body' ? document.body : document.head;
      switch (row.kind) {
        case 'global':
          Reflect.set(globalThis, row.name, row.value);
          break;
        case 'script': {
          const script = document.createElement('script');
          script.nonce = nonce;
          script.textContent = row.text;
          target.append(script);
          break;
        }
        case 'script-src':
          await loadScript(row.src);
          break;
        case 'script-preload':
          // The matching script-src row owns the actual request.
          break;
        case 'style': {
          const style = document.createElement('style');
          style.textContent = row.text;
          document.head.append(style);
          break;
        }
        case 'html':
          target.insertAdjacentHTML('beforeend', row.html);
          break;
        default:
          throw new Error(`无法应用 DSH 启动配置 ${Reflect.get(row, 'kind')}`);
      }
    }
  }

  function streamError(failure?: Failure, fallback?: string) {
    const error = new Error(failure?.message ?? fallback ?? 'DSH 本地事件流已中断。');
    // Gateway restores remote business errors and carrier errors differently.
    return Object.assign(error, { dshRemoteStreamFailure: failure?.kind === 'remote' ? failure : { kind: 'carrier' } });
  }

  class StreamReceiver {
    stopped = Promise.withResolvers<void>();
    terminal?: Incoming;
    waiting?: (value: Incoming) => void;

    receive(frame: Incoming) {
      if (this.terminal) return;
      if (frame.type !== 'item') {
        this.terminal = frame;
        this.stopped.resolve();
      }
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve?.(frame);
    }

    next(id: string) {
      if (this.terminal) return this.terminal;
      const response = Promise.withResolvers<Incoming>();
      this.waiting = response.resolve;
      desktop.nextStream(id);
      return response.promise;
    }
  }

  async function sendUplink(id: string, uplink: AsyncIterable<unknown>, receiver: StreamReceiver) {
    const iterator = uplink[Symbol.asyncIterator]();
    let exhausted = false;
    try {
      while (!receiver.terminal) {
        const next = await Promise.race([iterator.next(), receiver.stopped.promise]);
        if (receiver.terminal || !next) break;
        if (next.done) {
          exhausted = true;
          desktop.endStream(id);
          return;
        }
        desktop.sendStream(id, next.value);
      }
    } catch (error) {
      receiver.receive({ type: 'local-error', error });
    } finally {
      // Returning an async generator may wait for its outstanding next().
      if (!exhausted) void Promise.resolve().then(() => iterator.return?.()).catch(() => {});
    }
  }

  async function* openStream(endpoint: string, payload: unknown, signal: AbortSignal, uplink?: AsyncIterable<unknown>) {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const receiver = new StreamReceiver();
    const abort = () => receiver.receive({ type: 'local-error', error: signal.reason });
    signal.addEventListener('abort', abort, { once: true });
    streams.set(id, receiver);
    try {
      const opening = desktop.openStream(id, endpoint, payload, Boolean(uplink)).catch(error => {
        if (!receiver.terminal) receiver.receive({ type: 'error', message: error.message });
      });
      await Promise.race([opening, receiver.stopped.promise]);
      signal.throwIfAborted();
      if (uplink && !receiver.terminal) void sendUplink(id, uplink, receiver);
      for (;;) {
        const frame = await receiver.next(id);
        signal.throwIfAborted();
        switch (frame.type) {
          case 'item':
            yield frame.value;
            break;
          case 'end':
            return;
          case 'error':
            throw streamError(frame.failure, frame.message);
          case 'local-error':
            throw frame.error;
          default:
            throw streamError(undefined, 'DSH 本地事件流收到未知响应。');
        }
      }
    } finally {
      signal.removeEventListener('abort', abort);
      streams.delete(id);
      receiver.receive({ type: 'end' });
      desktop.closeStream(id);
    }
  }

  // The voice plugin uses the same control messages and PCM frames in its Web and Electron clients.
  class DesktopVoiceSocket extends EventTarget {
    readyState: number = WebSocket.CONNECTING;
    #abort = new AbortController();
    #uplink!: ReadableStreamDefaultController<AudioPacket>;

    constructor(sessionId: string) {
      super();
      const uplink = new ReadableStream<AudioPacket>({ start: controller => { this.#uplink = controller; } });
      queueMicrotask(() => { void this.#receive(sessionId, uplink); });
    }

    async #receive(sessionId: string, uplink: ReadableStream<AudioPacket>) {
      if (this.#abort.signal.aborted) return;
      this.readyState = WebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
      try {
        for await (const frame of openStream('screen-voice/session', { sessionId }, this.#abort.signal, uplink)) {
          if (!frame || typeof frame !== 'object') throw new Error('Invalid voice frame');
          const data = 'audio' in frame && typeof frame.audio === 'string' ? bytes.fromBase64(frame.audio).buffer
            : 'text' in frame && typeof frame.text === 'string' ? frame.text : undefined;
          if (data === undefined) throw new Error('Invalid voice frame');
          this.dispatchEvent(new MessageEvent('message', { data }));
        }
      } catch (error) {
        if (!this.#abort.signal.aborted) {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', message: error instanceof Error ? error.message : String(error) }) }));
        }
      } finally {
        this.close();
      }
    }

    send(data: string | ArrayBuffer) {
      if (this.readyState !== WebSocket.OPEN) throw new DOMException('语音连接尚未打开。', 'InvalidStateError');
      const frame = typeof data === 'string' ? { text: data } : { audio: new bytes(data).toBase64() };
      this.#uplink.enqueue(frame);
    }

    close() {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.CLOSED;
      this.#abort.abort();
      this.dispatchEvent(new Event('close'));
    }
  }

  async function start() {
    if (!scope.screenVoiceNative && 'windowControlsOverlay' in navigator && (navigator.windowControlsOverlay as { visible: boolean })?.visible) {
      document.documentElement.setAttribute('data-workpai-titlebar', '');
    }
    scope.__DSH_TRANSPORT__ = { fetch: fetchLocal, openStream, ownsHost: true };
    scope.__DSH_FILE_UPLOAD__ = { fetch: fetchLocal };
    scope.__DSH_DIRECTORY_PICKER__ = { pick: async () => await desktop.pickWorkspace() ?? null };
    scope.screenVoiceDesktop = {
      open: sessionId => desktop.openVoice(sessionId, scope.workPaiMarinaOrigin?.(sessionId)),
      openSocket: sessionId => new DesktopVoiceSocket(sessionId),
      readAloud: (sessionId, signal) => openStream('screen-voice/read-aloud', { sessionId }, signal),
      readMessage: (sessionId, messageId, signal) => openStream('screen-voice/read-message', { sessionId, messageId }, signal),
      onCallChanged: desktop.onVoiceSession,
    };
    const unsubscribe = desktop.onStream(frame => streams.get(frame.id)?.receive(frame));
    window.addEventListener('pagehide', () => {
      unsubscribe();
      for (const [id, receiver] of streams) {
        receiver.receive({ type: 'end' });
        desktop.closeStream(id);
      }
    }, { once: true });

    const [{ injections, systemLanguage }] = await Promise.all([
      desktop.boot(),
      document.readyState === 'loading'
        ? new Promise(resolve => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
        : undefined,
    ]);
    const titleElement = document.querySelector('title');
    if (titleElement) {
      const productName = document.title;
      // The official client adds its build-time product name when the active panel changes.
      const titleObserver = new MutationObserver(() => {
        const title = document.title.replace(/(^| — )DeepSeek Harness$/u, (_, separator) => separator + productName);
        if (title !== document.title) document.title = title;
      });
      titleObserver.observe(titleElement, { childList: true, characterData: true, subtree: true });
      window.addEventListener('pagehide', () => titleObserver.disconnect(), { once: true });
    }
    // Let the DSH settings store adopt the saved choice over the system default.
    scope.__DSH_LOCALE__ = {
      read: () => ({ languages: [systemLanguage], preference: null }),
      onChange(language) {
        void desktop.settings?.('locale', language)
          .catch(() => console.warn('Could not sync the WorkPai update language.'));
      },
    };
    await applyInjections(injections);
    if (document.documentElement.hasAttribute('data-workpai-titlebar')) {
      const updateTitlebar = () => desktop.setTitlebarTheme(document.body.hasAttribute('data-ds-dark-theme'));
      const observer = new MutationObserver(updateTitlebar);
      observer.observe(document.body, { attributeFilter: ['data-ds-dark-theme'] });
      updateTitlebar();
      window.addEventListener('pagehide', () => observer.disconnect(), { once: true });
    }
    boot.resolve();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('readystatechange', brandLoadingPage, { once: true });
  } else {
    brandLoadingPage();
  }
  void start().catch(error => {
    boot.reject(error);
    scope.screenVoiceNative?.close();
  });
})();
