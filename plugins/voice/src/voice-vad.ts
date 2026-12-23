export type VoiceVadEvent =
  | { type: 'started'; sample: number }
  | { type: 'audio'; audio: Uint8Array }
  | { type: 'manual-available' }
  | { type: 'ended'; reason: 'silence'; sample: number }
  | { type: 'ended'; reason: 'manual' };

const FRAME_MS = 10;
const CONFIRM_FRAMES = 100 / FRAME_MS;
const PRE_ROLL_FRAMES = 400 / FRAME_MS;
const MANUAL_THRESHOLD_MS = 40_000;

function silenceLimitMs(voicedSpanMs: number): number {
  if (voicedSpanMs <= 5_000) return 800;
  if (voicedSpanMs <= 10_000) return 1_200;
  if (voicedSpanMs <= 20_000) return 1_500;
  if (voicedSpanMs <= MANUAL_THRESHOLD_MS) return 3_000;
  return 10_000;
}

export class AdaptiveVoiceVad {
  private readonly sampleRate: number;
  private readonly frameSamples: number;
  private readonly frameBytes: number;
  private readonly voicedEnergy: number;
  private remainder = new Uint8Array();
  private readonly preRoll: Uint8Array[] = [];
  private candidateFrames = 0;
  private recording = false;
  private manualAvailable = false;
  private streamSamples = 0;
  private elapsedSamples = 0;
  private lastVoicedSamples = 0;

  constructor({ sampleRate = 16_000, rmsThreshold = 0.015 } = {}, private readonly silenceLimit = silenceLimitMs) {
    if (!Number.isSafeInteger(sampleRate) || sampleRate < 100) throw new RangeError('Invalid PCM sample rate');
    if (!Number.isFinite(rmsThreshold) || rmsThreshold <= 0 || rmsThreshold > 1) throw new RangeError('Invalid PCM RMS threshold');
    this.sampleRate = sampleRate;
    this.frameSamples = Math.round(sampleRate * FRAME_MS / 1_000);
    this.frameBytes = this.frameSamples * 2;
    this.voicedEnergy = this.frameSamples * (rmsThreshold * 32_768) ** 2;
  }

  get isRecording(): boolean {
    return this.recording;
  }

  get canFinishManually(): boolean {
    return this.manualAvailable;
  }

  get processedSamples(): number {
    return this.streamSamples;
  }

  /**
   * A classified PCM block supplies one decision for all 10 ms frames completed by this push.
   * Any partial frame carries over and takes the next block's decision when completed.
   */
  push(pcm: Uint8Array, voiced?: boolean): VoiceVadEvent[] {
    if (pcm.byteLength === 0) return [];
    let input = pcm;
    if (this.remainder.byteLength > 0) {
      input = new Uint8Array(this.remainder.byteLength + pcm.byteLength);
      input.set(this.remainder);
      input.set(pcm, this.remainder.byteLength);
    }

    const events: VoiceVadEvent[] = [];
    const pendingAudio: Uint8Array[] = [];
    let offset = 0;
    while (offset + this.frameBytes <= input.byteLength) {
      const frame = input.subarray(offset, offset + this.frameBytes);
      const frameVoiced = voiced ?? this.isVoiced(frame);
      offset += this.frameBytes;
      this.streamSamples += this.frameSamples;
      if (!this.recording) {
        this.addCandidate(frame, frameVoiced, events, pendingAudio);
        continue;
      }

      pendingAudio.push(frame);
      this.elapsedSamples += this.frameSamples;
      if (frameVoiced) this.lastVoicedSamples = this.elapsedSamples;
      const voicedSpanMs = this.lastVoicedSamples * 1_000 / this.sampleRate;
      if (voicedSpanMs > MANUAL_THRESHOLD_MS && !this.manualAvailable) {
        this.manualAvailable = true;
        this.emitAudio(events, pendingAudio);
        events.push({ type: 'manual-available' });
      }

      // Measure the utterance through the last voiced frame. Trailing silence
      // must never move an utterance into a longer timeout bucket.
      const silenceMs = (this.elapsedSamples - this.lastVoicedSamples) * 1_000 / this.sampleRate;
      if (silenceMs >= this.silenceLimit(voicedSpanMs)) {
        this.emitAudio(events, pendingAudio);
        this.resetUtterance();
        events.push({ type: 'ended', reason: 'silence', sample: this.streamSamples });
      }
    }
    this.remainder = Uint8Array.from(input.subarray(offset));
    this.emitAudio(events, pendingAudio);
    return events;
  }

  finish(tail?: Uint8Array): VoiceVadEvent[] {
    const events: VoiceVadEvent[] = [];
    if (this.recording) {
      const totalBytes = this.remainder.byteLength + (tail?.byteLength ?? 0);
      if (totalBytes >= 2) {
        const audio = new Uint8Array(totalBytes);
        audio.set(this.remainder);
        if (tail) audio.set(tail, this.remainder.byteLength);
        events.push({ type: 'audio', audio: audio.subarray(0, totalBytes - totalBytes % 2) });
      }
      events.push({ type: 'ended', reason: 'manual' });
    }
    this.reset();
    return events;
  }

  reset(): void {
    this.remainder = new Uint8Array();
    this.streamSamples = 0;
    this.resetUtterance();
  }

  private addCandidate(frame: Uint8Array, voiced: boolean, events: VoiceVadEvent[], pendingAudio: Uint8Array[]): void {
    this.preRoll.push(Uint8Array.from(frame));
    if (this.preRoll.length > PRE_ROLL_FRAMES) this.preRoll.shift();
    this.candidateFrames = voiced ? this.candidateFrames + 1 : 0;
    if (this.candidateFrames < CONFIRM_FRAMES) return;

    this.recording = true;
    this.elapsedSamples = this.candidateFrames * this.frameSamples;
    this.lastVoicedSamples = this.elapsedSamples;
    events.push({ type: 'started', sample: this.streamSamples - this.elapsedSamples });
    pendingAudio.push(...this.preRoll);
    this.preRoll.length = 0;
  }

  private isVoiced(frame: Uint8Array): boolean {
    const samples = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    let energy = 0;
    for (let index = 0; index < frame.byteLength; index += 2) {
      const sample = samples.getInt16(index, true);
      energy += sample * sample;
    }
    return energy >= this.voicedEnergy;
  }

  private emitAudio(events: VoiceVadEvent[], frames: Uint8Array[]): void {
    if (frames.length === 0) return;
    const audio = new Uint8Array(frames.length * this.frameBytes);
    for (let index = 0; index < frames.length; index += 1) {
      audio.set(frames[index], index * this.frameBytes);
    }
    events.push({ type: 'audio', audio });
    frames.length = 0;
  }

  private resetUtterance(): void {
    this.preRoll.length = 0;
    this.candidateFrames = 0;
    this.recording = false;
    this.manualAvailable = false;
    this.elapsedSamples = 0;
    this.lastVoicedSamples = 0;
  }
}
