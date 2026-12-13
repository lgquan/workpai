import type { CallSettings } from '../../src/settings-types.js';
import type { VoiceAudioProfile, VoiceEvent } from '../../src/voice-types.js';
import type { PluginContext } from '../../src/host-types.js';
import { buildCaptureArgs } from '../../src/capture.js';

// This function is compiled only, never emitted or executed.
function contracts(settings: CallSettings, host: PluginContext) {
  settings.model = 'qwen-audio-3.1-realtime-flash';
  settings.voice = 'longanqian_v3.1';
  // @ts-expect-error The voice adapter only supports Audio 3.1.
  settings.model = 'qwen3.8-omni-flash-realtime';
  settings.rateMultiplier = 1.1;
  // @ts-expect-error The API key belongs in the credential store.
  settings.apiKey = 'secret';
  // @ts-expect-error A saved playback rate is numeric.
  settings.rateMultiplier = '1.1';
  const audio: VoiceAudioProfile = { inputSampleRate: 16000, outputSampleRate: 24000, format: 'pcm_s16le' };
  // @ts-expect-error Unsupported audio encoding cannot cross the playback boundary.
  const invalidAudio: VoiceAudioProfile = { ...audio, format: 'wav' };
  const event: VoiceEvent = { type: 'output_audio.delta', responseId: 'u', audio: new Uint8Array() };
  // @ts-expect-error Audio events carry bytes, not text.
  const invalidEvent: VoiceEvent = { type: 'output_audio.delta', responseId: 'u', audio: 'text' };
  host.get?.('screenVoice');
  // @ts-expect-error Host service names must match the integration contract.
  host.get?.('screenVoce');
  buildCaptureArgs('frame.png', { maxWidth: null });
  // @ts-expect-error Native-resolution capture uses null, never a string.
  buildCaptureArgs('frame.png', { maxWidth: 'native' });
  return { audio, event, invalidEvent, invalidAudio };
}
void contracts;
