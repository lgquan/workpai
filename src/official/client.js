(() => {
  const desktop = globalThis.officialDesktop;
  const nonce = document.currentScript.nonce;
  const baseUrl = new URL(document.baseURI);
  const boot = globalThis.__DSH_BOOT_READY__ ??= Promise.withResolvers();
  const streams = new Map();
  void boot.promise.catch(() => {});

  function brandLoadingPage() {
    const root = document.getElementById('root');
    if (!root) return;

    // DSH mounts its loading card before the brand plugin can register its slots.
    const observer = new MutationObserver(replaceWordmark);
    function replaceWordmark() {
      const wordmark = root.querySelector(':scope > [data-dsh-boot] > div > :first-child');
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

  function localUrl(input) {
    const url = new URL(input, baseUrl);
    if (url.protocol !== baseUrl.protocol || url.host !== baseUrl.host || url.username || url.password) {
      throw new Error('DSH 客户端资源必须来自本地应用。');
    }
    return url.href;
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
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

  async function applyInjections(rows) {
    // The official client expects boot injections in their original order.
    for (const row of rows) {
      const target = row.placement === 'body' ? document.body : document.head;
      switch (row.kind) {
        case 'global':
          globalThis[row.name] = row.value;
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
          throw new Error(`无法应用 DSH 启动配置 ${row.kind}`);
      }
    }
  }

  function streamError(failure, fallback) {
    const error = new Error(failure?.message ?? fallback ?? 'DSH 本地事件流已中断。');
    // Gateway restores remote business errors and carrier errors differently.
    error.dshRemoteStreamFailure = failure?.kind === 'remote' ? failure : { kind: 'carrier' };
    return error;
  }

  class StreamReceiver {
    stopped = Promise.withResolvers();
    terminal;
    waiting;

    receive(frame) {
      if (this.terminal) return;
      if (frame.type !== 'item') {
        this.terminal = frame;
        this.stopped.resolve();
      }
      const resolve = this.waiting;
      this.waiting = undefined;
      resolve?.(frame);
    }

    next(id) {
      if (this.terminal) return this.terminal;
      const response = Promise.withResolvers();
      this.waiting = response.resolve;
      desktop.nextStream(id);
      return response.promise;
    }
  }

  async function sendUplink(id, uplink, receiver) {
    const iterator = uplink[Symbol.asyncIterator]();
    let exhausted = false;
    try {
      while (!receiver.terminal) {
        const next = await Promise.race([iterator.next(), receiver.stopped.promise]);
        if (receiver.terminal) break;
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

  async function* openStream(endpoint, payload, signal, uplink) {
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
    readyState = WebSocket.CONNECTING;
    #abort = new AbortController();
    #uplink;

    constructor(sessionId) {
      super();
      const uplink = new ReadableStream({ start: controller => { this.#uplink = controller; } });
      queueMicrotask(() => { void this.#receive(sessionId, uplink); });
    }

    async #receive(sessionId, uplink) {
      if (this.#abort.signal.aborted) return;
      this.readyState = WebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
      try {
        for await (const frame of openStream('screen-voice/session', { sessionId }, this.#abort.signal, uplink)) {
          const data = frame.audio === undefined ? frame.text : Uint8Array.fromBase64(frame.audio).buffer;
          this.dispatchEvent(new MessageEvent('message', { data }));
        }
      } catch (error) {
        if (!this.#abort.signal.aborted) {
          this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'error', message: error.message }) }));
        }
      } finally {
        this.close();
      }
    }

    send(data) {
      if (this.readyState !== WebSocket.OPEN) throw new DOMException('语音连接尚未打开。', 'InvalidStateError');
      const frame = typeof data === 'string' ? { text: data } : { audio: new Uint8Array(data).toBase64() };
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
    if (!window.screenVoiceNative && navigator.windowControlsOverlay?.visible) {
      document.documentElement.setAttribute('data-workpai-titlebar', '');
    }
    const fetchLocal = (input, init) => globalThis.fetch(localUrl(input), init);
    globalThis.__DSH_TRANSPORT__ = { fetch: fetchLocal, openStream, ownsHost: true };
    globalThis.__DSH_FILE_UPLOAD__ = { fetch: fetchLocal };
    globalThis.__DSH_DIRECTORY_PICKER__ = { pick: async () => await desktop.pickWorkspace() ?? null };
    globalThis.screenVoiceDesktop = {
      open: sessionId => desktop.openVoice(sessionId, window.workPaiMarinaOrigin?.(sessionId)),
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
    globalThis.__DSH_LOCALE__ = {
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
    window.screenVoiceNative?.close();
  });
})();
