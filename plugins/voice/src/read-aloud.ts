import { randomUUID } from 'node:crypto';
import { MarkdownFenceFilter } from './call-text.js';
import { readCallSettings, type CallSettings } from './settings.js';
import { startVoiceTts, VoiceTtsError, voiceTtsFailure } from './voice-tts.js';
import type { ReadAloudOutput, VoiceTtsFailureCode } from './voice-types.js';

export type ProjectReadAloudEvent = { requestId: string } & (
  { type: 'start'; planning?: true }
  | { type: 'finish' | 'cancel' }
  | { type: 'text'; id: string; text: string; partial: boolean; location?: { turn: number; step: number } }
  | { type: 'bind'; id: string; messageId: string }
);
export type ReadAloudFrame = ({ type: 'ready'; rate: number } & ({
  playbackId: string; messageId: string; location?: { turn: number; step: number }; textFinished?: true; planning?: true;
}
  | { playbackId?: never; messageId?: never })) | { type: 'audio'; audio: string }
  | { type: 'error'; code: VoiceTtsFailureCode }
  | { type: 'flush' | 'stop' } | { type: 'bind'; id: string; messageId: string }
  | { type: 'text-finished'; playbackId: string };

interface CallPlayback {
  begin(id: string): ReadAloudOutput | undefined;
  cancel(): void;
}

// undefined means the main window owns audio. null means the call owns audio
// but cannot accept a reply from this conversation.
type CallTarget = CallPlayback | null | undefined;
type StandaloneSettings = Pick<CallSettings, 'websocketUrl' | 'ttsVoice' | 'rateMultiplier'>;

export function completedSpeechLength(text: string): number {
  let end = 0;
  for (const match of text.matchAll(/(?:[。！？!?；;\n]+|\.(?=\s|$))[”’）」』"']*/gu)) {
    end = match.index + match[0].length;
  }
  return end;
}

interface SpeechMessage {
  messageId: string;
  location?: { turn: number; step: number };
  text: string;
  tail: string;
  filter: MarkdownFenceFilter;
  output?: ReadAloudOutput | null;
  finished?: true;
}

class ReadAloudTurn {
  private messages = new Map<string, SpeechMessage>();

  constructor(readonly requestId: string, readonly call: CallTarget, private begin: (message: SpeechMessage) => ReadAloudOutput | undefined) {}

  text({ id, text, partial, location }: Extract<ProjectReadAloudEvent, { type: 'text' }>): void {
    let message = this.messages.get(id);
    if (!message) {
      message = { messageId: id, location, text: '', tail: '', filter: new MarkdownFenceFilter() };
      this.messages.set(id, message);
    }
    if (message.finished) return;
    if (text.startsWith(message.text)) {
      message.tail += message.filter.push(text.slice(message.text.length));
      message.text = text;
    }
    if (!partial) this.finishMessage(message);
    else {
      const end = completedSpeechLength(message.tail);
      this.append(message, message.tail.slice(0, end));
      message.tail = message.tail.slice(end);
    }
  }

  bind(id: string, messageId: string): void {
    const message = this.messages.get(id);
    if (message) message.messageId = messageId;
  }

  private append(message: SpeechMessage, text: string): void {
    if (!text.trim()) return;
    if (message.output === undefined) message.output = this.begin(message) ?? null;
    message.output?.append(text);
  }

  private finishMessage(message: SpeechMessage): void {
    if (message.finished) return;
    message.finished = true;
    this.append(message, message.tail + message.filter.finish());
    message.tail = '';
    message.output?.finish();
  }

  finish(): void {
    for (const message of this.messages.values()) this.finishMessage(message);
  }
}

/** Only live events from the currently subscribed project session can create speech. */
export class ProjectReadAloud {
  private subscriptions = new Map<string, ReadAloudSubscription>();
  private manual?: AbortController;

  constructor(
    private loadKey: () => Promise<string>,
    private activeCall: (sessionId: string) => CallTarget,
    private loadSettings = readCallSettings,
    private synthesize = startVoiceTts,
    private reportFailure: (error: VoiceTtsError) => void = () => {},
  ) {}

  open(conversationId: string, sessionId: string, signal: AbortSignal): ReadableStream<ReadAloudFrame> {
    signal.throwIfAborted();
    this.subscriptions.get(conversationId)?.close();
    const subscription = new ReadAloudSubscription(() => this.activeCall(sessionId),
      this.loadSettings, this.loadKey, this.synthesize, this.reportFailure);
    const close = () => subscription.close();
    subscription.onClose = () => {
      if (this.subscriptions.get(conversationId) === subscription) this.subscriptions.delete(conversationId);
      signal.removeEventListener('abort', close);
    };
    this.subscriptions.set(conversationId, subscription);
    signal.addEventListener('abort', close, { once: true });
    return subscription.stream;
  }

  update(conversationId: string, event: ProjectReadAloudEvent): void {
    if (this.manual) return;
    this.subscriptions.get(conversationId)?.update(event);
  }

  playMessage(sessionId: string, markdown: string, signal: AbortSignal): ReadableStream<ReadAloudFrame> {
    signal.throwIfAborted();
    const filter = new MarkdownFenceFilter();
    const text = (filter.push(markdown) + filter.finish()).trim();
    const lifetime = new AbortController();
    const playbackSignal = AbortSignal.any([signal, lifetime.signal]);
    let cancelled = false;
    return new ReadableStream<ReadAloudFrame>({
      start: async controller => {
        try {
          if (!text || this.activeCall(sessionId) !== undefined) return;
          this.stopStandalone();
          this.manual = lifetime;
          const settings = await this.loadSettings();
          if (playbackSignal.aborted) return;
          if (!settings.websocketUrl) throw new VoiceTtsError('NOT_CONFIGURED');
          const apiKey = (await this.loadKey()).trim();
          if (playbackSignal.aborted) return;
          if (!apiKey) throw new VoiceTtsError('NOT_CONFIGURED');
          controller.enqueue({ type: 'ready', rate: settings.rateMultiplier });
          const synthesis = this.synthesize({ websocketUrl: settings.websocketUrl, voice: settings.ttsVoice, apiKey,
            signal: playbackSignal, onAudio: pcm => {
              if (playbackSignal.aborted) return;
              if ((controller.desiredSize ?? 0) <= 0) { lifetime.abort(); return; }
              controller.enqueue({ type: 'audio', audio: Buffer.from(pcm).toString('base64') });
            } });
          synthesis.appendText(text);
          synthesis.finish();
          await synthesis.done;
        } catch (error) {
          if (!playbackSignal.aborted) {
            const failure = voiceTtsFailure(error);
            this.reportFailure(failure);
            controller.enqueue({ type: 'error', code: failure.code });
          }
        } finally {
          if (this.manual === lifetime) this.manual = undefined;
          if (!cancelled) controller.close();
        }
      },
      cancel: () => { cancelled = true; lifetime.abort(); },
    }, { highWaterMark: 256 });
  }

  stopAll(): void {
    for (const subscription of this.subscriptions.values()) subscription.stop();
  }

  stopMessage(conversationId: string, playbackId: string): void {
    this.subscriptions.get(conversationId)?.stopMessage(playbackId);
  }

  closeSession(conversationId: string): void {
    this.subscriptions.get(conversationId)?.close();
  }

  stopStandalone(): void {
    this.manual?.abort();
    this.manual = undefined;
    for (const subscription of this.subscriptions.values()) subscription.stopStandalone();
  }

  close(): void {
    this.manual?.abort();
    for (const subscription of this.subscriptions.values()) subscription.close();
  }
}

class ReadAloudSubscription {
  private controller!: ReadableStreamDefaultController<ReadAloudFrame>;
  private turn?: ReadAloudTurn;
  private call?: CallPlayback;
  private standalone = new AbortController();
  private playing?: { id: string; lifetime: AbortController };
  private queue = Promise.resolve();
  private closed = false;
  onClose?: () => void;

  readonly stream = new ReadableStream<ReadAloudFrame>({
    start: controller => { this.controller = controller; },
    cancel: () => this.close(false),
  }, { highWaterMark: 256 });

  constructor(
    private activeCall: () => CallTarget,
    private loadSettings: () => Promise<CallSettings>,
    private loadKey: () => Promise<string>,
    private synthesize: typeof startVoiceTts,
    private reportFailure: (error: VoiceTtsError) => void,
  ) {}

  private send(frame: ReadAloudFrame): void {
    if (this.closed) return;
    if ((this.controller.desiredSize ?? 0) <= 0) { this.close(); return; }
    this.controller.enqueue(frame);
  }

  update(event: ProjectReadAloudEvent): void {
    if (event.type === 'start') {
      if (this.turn?.requestId === event.requestId) return;
      const call = this.activeCall();
      if (call === null) return;
      this.call = call ?? this.call;
      const settings = this.loadSettings().then(value => value.autoReadReplies ? value : undefined, () => undefined);
      const lifetime = this.standalone.signal;
      this.turn = new ReadAloudTurn(event.requestId, call, message => {
        return this.openMessage(message, settings, call, lifetime, event.planning === true);
      });
      return;
    }
    const turn = this.turn;
    if (turn?.requestId !== event.requestId) return;
    if (event.type === 'text') turn.text(event);
    else if (event.type === 'bind') {
      turn.bind(event.id, event.messageId);
      if (!turn.call) this.send({ type: 'bind', id: event.id, messageId: event.messageId });
    }
    else if (event.type === 'cancel') this.stop();
    else {
      turn.finish();
      this.turn = undefined;
    }
  }

  private openMessage(message: SpeechMessage, settings: Promise<StandaloneSettings | undefined>, call: CallTarget,
    standalone: AbortSignal, planning: boolean): ReadAloudOutput {
    const lifetime = new AbortController();
    const signal = AbortSignal.any([standalone, lifetime.signal]);
    const pending: string[] = [];
    let resolveFinished!: () => void;
    const finished = new Promise<void>(resolve => { resolveFinished = resolve; });
    let playbackId: string | undefined;
    let textFinished = false;
    let output: ReadAloudOutput | undefined;
    let accepting = true;
    const open = async () => {
      const configured = await settings;
      if (!configured || signal.aborted) { accepting = false; pending.length = 0; return; }
      if (call) {
        output = call.begin(`auto-read:${randomUUID()}`);
        for (const text of pending.splice(0)) output?.append(text);
        if (!output) accepting = false;
        await finished;
        if (!signal.aborted) output?.finish();
        return;
      }
      if (!configured.websocketUrl) return;
      const apiKey = (await this.loadKey()).trim();
      if (!apiKey || signal.aborted) return;
      const playback = { id: randomUUID(), lifetime };
      playbackId = playback.id;
      this.playing = playback;
      this.send({ type: 'ready', rate: configured.rateMultiplier, playbackId: playback.id, messageId: message.messageId,
        ...(message.location && { location: message.location }), ...(textFinished && { textFinished: true }),
        ...(planning && { planning: true }) });
      const tts = this.synthesize({ websocketUrl: configured.websocketUrl, voice: configured.ttsVoice, apiKey, signal,
        onAudio: pcm => { if (!signal.aborted) this.send({ type: 'audio', audio: Buffer.from(pcm).toString('base64') }); },
      });
      output = { append: text => tts.appendText(text), finish: () => tts.finish() };
      for (const text of pending.splice(0)) output.append(text);
      void finished.then(() => output?.finish());
      await tts.done;
    };
    const run = async () => {
      try { await open(); }
      catch (error) {
        if (!signal.aborted) this.reportFailure(voiceTtsFailure(error));
      }
      finally {
        if (this.playing?.lifetime === lifetime) {
          this.playing = undefined;
          if (!standalone.aborted) this.send({ type: 'flush' });
        }
        accepting = false;
        pending.length = 0;
        signal.removeEventListener('abort', resolveFinished);
      }
    };
    signal.addEventListener('abort', resolveFinished, { once: true });
    if (call) void run();
    else this.queue = this.queue.then(run);
    return {
      append: text => {
        if (!accepting || signal.aborted) return;
        if (output) output.append(text);
        else pending.push(text);
      },
      finish: () => {
        textFinished = true;
        if (playbackId && !signal.aborted) this.send({ type: 'text-finished', playbackId });
        resolveFinished();
      },
    };
  }

  stopMessage(playbackId: string): void {
    if (this.playing?.id === playbackId) this.playing.lifetime.abort();
  }

  stopStandalone(): void {
    if (!this.turn?.call) this.turn = undefined;
    this.standalone.abort();
    this.standalone = new AbortController();
    this.send({ type: 'stop' });
  }

  stop(): void {
    this.turn = undefined;
    this.call?.cancel();
    this.call = undefined;
    this.stopStandalone();
  }

  close(end = true): void {
    if (this.closed) return;
    this.closed = true;
    this.stop();
    if (end) this.controller.close();
    this.onClose?.();
  }
}
