import { fileURLToPath } from 'node:url';
import type { InferenceSession } from 'onnxruntime-node';

const SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 512;
const CONTEXT_SAMPLES = 64;
const FRAME_BYTES = FRAME_SAMPLES * 2;
const STATE_SHAPE = [2, 1, 128];
const STATE_LENGTH = 2 * 128;
const SPEECH_THRESHOLD = 0.5;

export interface SileroVad {
  readonly frameBytes: number;
  isSpeech(pcm: Uint8Array): Promise<boolean>;
  reset(): void;
}

interface SileroModel {
  session: InferenceSession;
  Tensor: typeof import('onnxruntime-node').Tensor;
}

let model: Promise<SileroModel> | undefined;

function loadModel(): Promise<SileroModel> {
  model ??= (async () => {
    const { InferenceSession, Tensor } = await import('onnxruntime-node');
    const path = fileURLToPath(new URL('../assets/silero-vad.onnx', import.meta.url));
    const session = await InferenceSession.create(path, {
      executionProviders: ['cpu'],
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
    });
    return { session, Tensor };
  })().catch((cause: unknown) => {
    model = undefined;
    throw new Error('无法加载 Silero 语音检测模型。请检查插件的 onnxruntime-node 依赖和 assets/silero-vad.onnx。', { cause });
  });
  return model;
}

export async function createSileroVad(): Promise<SileroVad> {
  const { session, Tensor } = await loadModel();
  const sampleRate = new Tensor('int64', BigInt64Array.of(BigInt(SAMPLE_RATE)), []);
  let context = new Float32Array(CONTEXT_SAMPLES);
  let state = new Float32Array(STATE_LENGTH);
  let generation = 0;
  let pending: Promise<unknown> = Promise.resolve();

  return {
    frameBytes: FRAME_BYTES,

    async isSpeech(pcm) {
      if (pcm.byteLength !== FRAME_BYTES) throw new Error('Silero 语音检测需要完整的 32 毫秒 PCM 音频帧。');
      // Copy PCM before queuing because capture buffers can be reused.
      const samples = new Float32Array(CONTEXT_SAMPLES + FRAME_SAMPLES);
      const frame = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      for (let index = 0; index < FRAME_SAMPLES; index++) {
        samples[CONTEXT_SAMPLES + index] = frame.getInt16(index * 2, true) / 32_768;
      }
      const currentGeneration = generation;
      const inference = pending.then(async () => {
        if (currentGeneration !== generation) return false;
        samples.set(context);
        try {
          const { output, stateN } = await session.run({
            input: new Tensor('float32', samples, [1, samples.length]),
            state: new Tensor('float32', state, STATE_SHAPE),
            sr: sampleRate,
          });
          if (currentGeneration !== generation) return false;
          const probability = output?.data[0];
          const nextState = stateN?.data;
          if (typeof probability !== 'number' || !Number.isFinite(probability)
            || !(nextState instanceof Float32Array) || nextState.length !== STATE_LENGTH) {
            throw new Error('模型返回了无效的语音概率或状态。');
          }
          state = Float32Array.from(nextState);
          context = samples.slice(-CONTEXT_SAMPLES);
          return probability >= SPEECH_THRESHOLD;
        } catch (cause) {
          if (currentGeneration !== generation) return false;
          throw new Error('Silero 语音检测推理失败，请重新通话。', { cause });
        }
      });
      pending = inference.catch(() => {});
      return inference;
    },

    reset() {
      generation++;
      context = new Float32Array(CONTEXT_SAMPLES);
      state = new Float32Array(STATE_LENGTH);
    },
  };
}
