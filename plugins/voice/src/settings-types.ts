import type { AUDIO_REALTIME_MODEL } from './realtime-voices.js';
import type { TTS_MODEL } from './tts-voices.js';

/** Persisted connection and playback settings. The API key lives in DSH credentials. */
export interface CallSettings {
  schemaVersion: number;
  websocketUrl: string;
  model: typeof AUDIO_REALTIME_MODEL;
  voice: string;
  ttsModel: typeof TTS_MODEL;
  ttsVoice: string;
  rateMultiplier: number;
  hotwords: string[];
  autoReadReplies: boolean;
}

export interface SettingsInput {
  schemaVersion?: number;
  websocketUrl?: string;
  model?: typeof AUDIO_REALTIME_MODEL;
  voice?: string;
  ttsModel?: typeof TTS_MODEL;
  ttsVoice?: string;
  rateMultiplier?: number | string;
  hotwords?: string[];
  autoReadReplies?: boolean;
}

export interface RealtimeModelOption {
  readonly id: string;
  readonly defaultVoice: string;
}

export interface VoiceOption {
  readonly id: string;
  readonly label: string;
  readonly chinese: string;
  readonly style: string;
  readonly scenario?: string;
  readonly gender?: '男声' | '女声';
  readonly region?: 'cn-beijing';
}

export interface SettingsResponse extends CallSettings {
  ok: true;
  voices: readonly VoiceOption[];
  ttsVoices: readonly VoiceOption[];
  models: readonly RealtimeModelOption[];
}
