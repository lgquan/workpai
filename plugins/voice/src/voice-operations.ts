import type {
  DesktopControlState, DesktopPointer, VoiceEvent, VoiceProviderEvent, VoiceProviderSession, VoiceScreenCapture,
} from './voice-types.js';

type ControlStatus = DesktopControlState & {
  type: 'status';
  message: string;
  target?: string;
};
type ControlEvent = ControlStatus | { type: 'stopped' } | DesktopPointer | VoiceProviderEvent;

export interface DesktopControl {
  transcript(update: { id: string; revision: number; text: string; tail: string; final: boolean }): void;
  text(text: string): void | Promise<void>;
  pause(): void | Promise<void>;
  resume(): void | Promise<void>;
  close(): void | Promise<void>;
}

/** Only the trusted native Marina host supplies this capability. */
export interface OperationFactory {
  (options: {
    sessionId: string;
    language: 'zh' | 'en';
    signal: AbortSignal;
    emit(event: ControlEvent): void;
  }): Promise<DesktopControl>;
  unavailable?(options?: { checkCredentials: boolean }): Promise<string | undefined>;
  callAvailable?(): Promise<boolean>;
  captureScreen?: VoiceScreenCapture;
}

type Microphone = Pick<VoiceProviderSession, 'appendAudio' | 'commitAudio' | 'drainAudio' | 'close'>;
type OpenMicrophone = (signal: AbortSignal, emit: (event: VoiceProviderEvent) => void) => Promise<Microphone>;

interface Connection {
  abort: AbortController;
  language: 'zh' | 'en';
  client?: DesktopControl;
  status?: ControlStatus;
  microphone?: Microphone;
  hadMicrophone?: boolean;
  listening?: AbortController;
  correction?: 'required' | 'listening';
  revisions: Map<string, { revision: number; hadWords: boolean }>;
  revision: number;
  opening?: Promise<void>;
}

async function closeClient(client?: DesktopControl): Promise<void> {
  await client?.close();
}

/** The carrier exclusively routes input here from entry until explicit exit. */
export class VoiceOperations {
  private current?: Connection;
  private nextRevision = 0;
  private releasing = Promise.resolve();
  private microphoneTransition = Promise.resolve();

  constructor(
    private sessionId: string,
    private connect: OperationFactory,
    private send: (event: VoiceEvent) => void,
    private suspendCall: () => Promise<void>,
    private restoreCall: (released: Promise<void>) => Promise<void>,
    private openMicrophone: OpenMicrophone,
  ) {}

  get active() { return this.current !== undefined; }

  appendAudio(pcm: Uint8Array): void {
    const current = this.current;
    if (current?.status?.mode === 'desktop') current.microphone?.appendAudio(pcm);
  }

  control(frame: Record<string, unknown>): void {
    const current = this.current;
    if (frame.type === 'operation.control' && frame.action === 'desktop') {
      if (current) return;
      if (frame.id !== 'desktop') return;
      this.start(frame.language === 'en' ? 'en' : 'zh');
      return;
    }
    if (!current) return;
    if (frame.type === 'speaker.set' && typeof frame.enabled === 'boolean') {
      this.send({ type: 'speaker.updated', enabled: false });
      return;
    }
    if (frame.type === 'audio.commit') current.microphone?.commitAudio();
    if (frame.type === 'audio.ready' && current.status?.openingAudio === current.revision
      && frame.revision === current.revision) {
      delete current.status.openingAudio;
      void this.resume(current).catch(() => this.failed(current));
      return;
    }
    if (frame.type !== 'operation.control') return;
    if (frame.action === 'stop' || frame.action === 'exit') {
      this.exit();
      return;
    }
    void this.dispatch(current, frame).catch(() => this.failed(current));
  }

  private async dispatch(current: Connection, frame: Record<string, unknown>): Promise<void> {
    const client = current.client;
    const english = current.language === 'en';
    if (frame.action === 'pause') {
      if (frame.openingLost === true) current.correction = 'required';
      return this.pause(current, english ? 'Paused' : '已暂停');
    }
    const text = frame.action === 'desktopText' && typeof frame.text === 'string' ? frame.text.trim() : '';
    if (frame.action !== 'resume' && (!text || text.length > 4_000 || current.status?.mode === 'disconnected')) return;
    if (!client) {
      if (!current.abort.signal.aborted) return;
      this.start(current.language, text);
      return;
    }
    const revision = current.revision;
    // Apply typed corrections while the old plan is still frozen.
    if (text) await client.text(text);
    if (this.current !== current || current.revision !== revision || current.abort.signal.aborted) return;
    if (text && current.correction) {
      const listening = current.correction === 'listening';
      current.correction = undefined;
      if (listening) return this.resume(current);
    }
    // A second correction may arrive while the first one is reopening the mic.
    // Only the owner of that handshake can release the frozen queue.
    if (current.status?.mode !== 'desktop' && !current.listening) {
      await this.listen(current);
      if (this.current !== current || current.revision !== revision || current.abort.signal.aborted) return;
      if (!current.microphone && current.hadMicrophone && !text) {
        // A spoken correction may still be in the renderer's opening buffer.
        // Do not reactivate an older plan if its input path failed to reopen.
        current.correction = 'required';
        this.update(current, { type: 'status', mode: 'paused', needsCorrection: true, message: english
          ? 'Transcription unavailable. Resume and repeat, or type your instruction.'
          : '转写未恢复，请重试后重新说一遍，或输入文字。' });
        return;
      }
      if (frame.buffering === true && current.microphone) {
        // The ordered carrier will send the opening PCM followed by audio.ready.
        // Until then the native queue remains frozen, including the previous goal.
        this.update(current, { type: 'status', mode: 'desktop', openingAudio: revision,
          message: english ? 'Listening for corrections…' : '正在接收补充指令…' });
        return;
      }
      await this.resume(current);
    }
  }

  private async resume(current: Connection): Promise<void> {
    const revision = current.revision;
    const before = current.status;
    await current.microphone?.drainAudio?.();
    if (this.current !== current || current.revision !== revision || current.abort.signal.aborted) return;
    if (current.correction) {
      // Reconnecting the microphone is not confirmation of the old plan.
      // Keep native input and semantic scheduling paused until the replacement
      // is in the queue, where it must be reconciled before any dispatch.
      current.correction = 'listening';
      this.update(current, { type: 'status', mode: 'desktop', activity: 'waiting', needsCorrection: true, message: current.language === 'en'
        ? 'Listening. Tasks remain paused. Repeat or type the last instruction.'
        : '正在收音，任务仍暂停。请重说或输入刚才的指令。' });
      return;
    }
    await current.client?.resume();
    if (this.current === current && current.revision === revision && current.status === before) {
      this.update(current, { type: 'status', mode: 'desktop', message: current.language === 'en' ? 'Listening' : '正在聆听' });
    }
  }

  private async pause(current: Connection, message: string, needsCorrection?: true): Promise<void> {
    // Freeze the input lane before discarding open transcripts. Invalidating
    // an utterance itself triggers a synchronous queue update in the host.
    if (!current.client) this.release(current);
    const paused = current.client?.pause();
    if (current.status?.mode !== 'paused' || current.status.message !== message || current.listening) {
      this.update(current, { type: 'status', mode: 'paused', message, needsCorrection });
    }
    await paused;
  }

  private lostTranscription(current: Connection): void {
    current.correction = 'required';
    const message = current.language === 'en'
      ? 'Transcription interrupted. Resume and repeat the last instruction, or type it.'
      : '转写中断，已暂停。请继续后重说最后一条指令，或输入文字。';
    void this.pause(current, message, true).catch(() => this.failed(current));
  }

  private start(language: 'zh' | 'en', text = ''): void {
    const current: Connection = {
      language, abort: new AbortController(), revisions: new Map(), revision: ++this.nextRevision,
    };
    this.current = current;
    this.send({
      type: 'operation.state', active: true, mode: 'hold', desktop: { mode: 'desktop' },
      message: language === 'en' ? 'Starting desktop control…' : '正在启动桌面控制…',
    });
    this.send({ type: 'speaker.updated', enabled: false });
    this.send({ type: 'audio.manual_submit', enabled: false });
    if (!current.abort.signal.aborted) {
      current.opening = this.open(current, text).catch(() => this.failed(current));
    }
  }

  private async open(current: Connection, text: string): Promise<void> {
    const { signal } = current.abort;
    await Promise.all([this.suspendCall(), this.releasing]);
    if (signal.aborted) return;
    const listening = this.listen(current);
    const client = await this.connect({
      sessionId: this.sessionId, signal, language: current.language,
      emit: event => {
        if (signal.aborted || current !== this.current) return;
        if (event.type === 'status') this.update(current, event);
        else if (event.type === 'stopped') this.exit();
        else if (event.type === 'closed') this.failed(current);
        else if (event.type === 'desktop.pointer' || event.type === 'error' || event.type.startsWith('output_text.')) {
          this.send(event);
        }
      },
    });
    await listening;
    if (signal.aborted) {
      await client.close();
      return;
    }
    current.client = client;
    this.update(current, current.status ?? {
      type: 'status', mode: 'desktop', message: current.language === 'en' ? 'Listening' : '正在聆听',
    });
    if (text && current.status?.mode === 'desktop' && !signal.aborted) await client.text(text);
  }

  private listen(current: Connection): Promise<void> {
    if (current.listening || current.abort.signal.aborted) return this.microphoneTransition;
    const listening = current.listening = new AbortController();
    this.microphoneTransition = this.microphoneTransition.then(() => this.acquireMicrophone(current, listening.signal));
    return this.microphoneTransition;
  }

  private async acquireMicrophone(current: Connection, signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      if (this.connect.callAvailable && !await this.connect.callAvailable()) return;
      signal.throwIfAborted();
      const mic = await this.openMicrophone(signal, event => {
        if (signal.aborted || current !== this.current) return;
        if (event.type === 'closed' || event.type === 'error' || event.type === 'transcription.failed') {
          return this.lostTranscription(current);
        }
        if (!current.client || current.status?.mode !== 'desktop') return;
        if (event.type !== 'transcription.started' && event.type !== 'transcription.updated'
          && event.type !== 'transcription.completed' && event.type !== 'transcription.discarded') return;
        const id = event.utteranceId;
        const previous = current.revisions.get(id);
        const revision = (previous?.revision ?? 0) + 1;
        const final = event.type === 'transcription.completed' || event.type === 'transcription.discarded';
        const text = 'text' in event && typeof event.text === 'string' ? event.text : '';
        const tail = event.type === 'transcription.updated' ? event.provisional ?? '' : '';
        if (final && !text.trim() && previous?.hadWords) return this.lostTranscription(current);
        if (final) current.revisions.delete(id);
        else current.revisions.set(id, { revision, hadWords: previous?.hadWords || !!text.trim() || !!tail.trim() });
        this.send(event);
        current.client.transcript({ id, revision, text, tail, final });
        if (!signal.aborted && final && text.trim() && current.correction) {
          const listening = current.correction === 'listening';
          current.correction = undefined;
          if (listening) void this.resume(current).catch(() => this.failed(current));
        }
      });
      if (signal.aborted) await mic.close();
      else {
        current.microphone = mic;
        current.hadMicrophone = true;
      }
    } catch {
      // Initial setup can fail without a microphone configuration. Text remains available.
      if (!signal.aborted) this.send({ type: 'error', recoverable: true, message: current.language === 'en'
        ? 'Transcription unavailable. Type a desktop command instead.' : '语音转写暂不可用，请输入桌面指令。' });
    }
  }

  private stopListening(current: Connection): void {
    current.revision = ++this.nextRevision;
    if (current.correction) current.correction = 'required';
    current.listening?.abort();
    current.listening = undefined;
    if (current.microphone) this.microphoneTransition = current.microphone.close().catch(() => {});
    current.microphone = undefined;
    const pending = current.revisions;
    current.revisions = new Map();
    for (const [id, { revision }] of pending) {
      this.send({ type: 'transcription.discarded', utteranceId: id });
      current.client?.transcript({ id, revision: revision + 1, text: '', tail: '', final: true });
    }
  }

  private update(current: Connection, status: ControlStatus): void {
    if (current !== this.current) return;
    current.status = status;
    if (status.mode !== 'desktop') this.stopListening(current);
    const { type, message, target, ...desktop } = status;
    this.send({
      type: 'operation.state', active: true, message, target,
      mode: current.client && desktop.mode === 'desktop' && desktop.openingAudio === undefined ? 'continuous' : 'hold',
      desktop: { ...desktop,
        ...(current.client && status.mode === 'desktop' && !current.microphone && { transcriptionUnavailable: true }) },
    });
  }

  private failed(current: Connection): void {
    if (this.current !== current || current.abort.signal.aborted) return;
    this.release(current);
    // Provider exceptions may include request headers. Keep diagnostics local.
    const disconnected: ControlStatus = {
      type: 'status', mode: 'disconnected',
      message: current.language === 'en' ? 'Check voice settings and your network, then retry.'
        : '请检查语音设置和网络后重试。',
    };
    this.update(current, disconnected);
    // The settings can change between opening the call and starting control.
    // Only the trusted factory may provide a more specific configuration hint.
    void this.connect.unavailable?.({ checkCredentials: true }).then(message => {
      if (message && this.current === current && current.status === disconnected) {
        this.update(current, { ...disconnected, message });
      }
    }).catch(() => {});
  }

  private release(current: Connection): void {
    if (current.abort.signal.aborted) return;
    const client = current.client;
    current.client = undefined;
    current.abort.abort();
    this.stopListening(current);
    this.releasing = Promise.allSettled([current.opening, this.microphoneTransition, closeClient(client)]).then(() => {});
  }

  close(): void {
    const current = this.current;
    this.current = undefined;
    if (current) this.release(current);
  }

  private exit(): void {
    this.close();
    void this.restoreCall(this.releasing);
  }
}
