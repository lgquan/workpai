import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AUDIO_REALTIME_MODEL, DEFAULT_AUDIO_REALTIME_VOICE, REALTIME_VOICES,
} from './realtime-voices.js';
import { defaultTtsVoiceForRegion, TTS_MODEL, TTS_VOICES } from './tts-voices.js';
import type { CallSettings, SettingsInput, VoiceOption } from './settings-types.js';

export type * from './settings-types.js';
export {
  AUDIO_REALTIME_MODEL, BAILIAN_REALTIME_MODELS, DEFAULT_AUDIO_REALTIME_VOICE,
  DEFAULT_REALTIME_MODEL, DEFAULT_REALTIME_VOICE, REALTIME_VOICES,
} from './realtime-voices.js';

export const SETTINGS_SCHEMA_VERSION = 9;
export const DEFAULT_REALTIME_RATE_MULTIPLIER = 1;
export const MAX_HOTWORDS = 2_000;
export const DASHSCOPE_API_KEY_REF = 'DASHSCOPE_API_KEY';

const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9_./:-]{0,127}$/;
const VOICE_ID = /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,127}$/u;

interface StoredSettings extends Omit<SettingsInput, 'model'> {
  model?: string;
  modelVoices?: Record<string, string>;
  platform?: 'modelgo' | 'bailian';
  websocketUrls?: { bailian?: string };
  bailian?: { model?: string; voices?: Record<string, string> };
}

export function settingsPath(env = process.env) {
  const root = String(env.DSH_HOME ?? '').trim() || join(homedir(), '.dsh');
  return join(root, 'screen-voice-realtime.settings.json');
}

function parseRealtimeEndpoint(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !value.trim()) return;
  try {
    const url = new URL(value.trim());
    const query = [...url.searchParams];
    const validQuery = query.length === 0
      || (query.length === 1 && query[0][0] === 'model' && MODEL_ID.test(query[0][1]));
    if (url.protocol !== 'wss:' || url.username || url.password
      || url.port || url.hash || url.pathname !== '/api-ws/v1/realtime' || !validQuery) return;
    url.search = '';
    if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(url.hostname)) {
      return url;
    }
  } catch { /* Report malformed addresses through the same validation path. */ }
}

export function normalizeRealtimeWebSocketUrl(value: unknown, { strict = false } = {}) {
  const endpoint = parseRealtimeEndpoint(value);
  if (endpoint) return endpoint.toString();
  if (strict) {
    if (value === undefined || (typeof value === 'string' && !value.trim())) {
      throw new Error('请填写阿里云百炼业务空间的 WebSocket API 地址。');
    }
    throw new Error('WebSocket API 地址须使用阿里云百炼的官方 wss://…/api-ws/v1/realtime 地址');
  }
  return '';
}

function normalizeIdentifier(value: unknown, fallback: string, format: RegExp, label: string, strict: boolean) {
  if (value === undefined) return fallback;
  const requested = typeof value === 'string' ? value.trim() : '';
  if (format.test(requested)) return requested;
  if (strict) throw new Error(label + ' ID 无效');
  return fallback;
}

function normalizeHotwords(value: unknown, strict: boolean): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    if (strict) throw new Error('热词须为字符串列表');
    return [];
  }
  const hotwords = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') {
      if (strict) throw new Error('每个热词须为字符串');
      continue;
    }
    const word = entry.trim();
    if (/[\r\n\u2028\u2029]/.test(word)) {
      if (strict) throw new Error('每个热词只能占一行');
      continue;
    }
    if (!word || hotwords.has(word)) continue;
    if (hotwords.size === MAX_HOTWORDS) {
      if (strict) throw new Error(`热词最多保留 ${MAX_HOTWORDS} 条`);
      break;
    }
    hotwords.add(word);
  }
  return [...hotwords];
}

function normalizeVoice(value: unknown, region: 'cn-beijing' | 'ap-southeast-1', strict: boolean, {
  catalog, fallback, label, model,
}: { catalog: readonly VoiceOption[]; fallback: string; label: string; model: string }) {
  const voice = normalizeIdentifier(value, fallback, VOICE_ID, label, strict);
  const option = catalog.find(item => item.id === voice);
  if (!option) {
    if (strict) throw new Error(`该${label}与 ${model} 不兼容`);
    return fallback;
  }
  if (option.region && option.region !== region) {
    if (strict) throw new Error(`该${label}仅支持百炼北京地域`);
    return fallback;
  }
  return voice;
}

export function buildRealtimeWebSocketUrl(websocketUrl: string) {
  const url = new URL(normalizeRealtimeWebSocketUrl(websocketUrl, { strict: true }));
  url.searchParams.set('model', AUDIO_REALTIME_MODEL);
  return url.toString();
}

export function normalizeCallSettings(value: SettingsInput | null = {}, { strict = false } = {}): CallSettings {
  const websocketUrl = normalizeRealtimeWebSocketUrl(value?.websocketUrl, { strict });
  if (strict && value?.model !== undefined && value.model !== AUDIO_REALTIME_MODEL) {
    throw new Error('实时语音模型须使用 Audio 3.1 Flash');
  }
  if (strict && value?.ttsModel !== undefined && value.ttsModel !== TTS_MODEL) {
    throw new Error(`朗读模型须使用 ${TTS_MODEL}`);
  }
  const region = websocketUrl.includes('.ap-southeast-1.maas.aliyuncs.com/') ? 'ap-southeast-1' : 'cn-beijing';
  const requestedRate = value?.rateMultiplier;
  const numericRate = typeof requestedRate === 'number'
    || (typeof requestedRate === 'string' && requestedRate.trim() !== '')
    ? Number(requestedRate)
    : NaN;
  const rate = Number.isFinite(numericRate) ? numericRate : DEFAULT_REALTIME_RATE_MULTIPLIER;
  return {
    schemaVersion: SETTINGS_SCHEMA_VERSION,
    websocketUrl,
    model: AUDIO_REALTIME_MODEL,
    voice: normalizeVoice(value?.voice, region, strict, {
      catalog: REALTIME_VOICES, fallback: DEFAULT_AUDIO_REALTIME_VOICE, label: '音色', model: 'Audio 3.1 Flash',
    }),
    ttsModel: TTS_MODEL,
    ttsVoice: normalizeVoice(value?.ttsVoice, region, strict, {
      catalog: TTS_VOICES, fallback: defaultTtsVoiceForRegion(region), label: 'TTS 音色', model: TTS_MODEL,
    }),
    rateMultiplier: Math.round(Math.max(0.5, Math.min(2, rate)) * 10) / 10,
    hotwords: normalizeHotwords(value?.hotwords, strict),
    autoReadReplies: value?.autoReadReplies === true,
  };
}

function migrateStoredSettings(value: StoredSettings | null): SettingsInput | null {
  if (!value) return null;
  if ((value.schemaVersion ?? 0) >= SETTINGS_SCHEMA_VERSION) {
    const { websocketUrl, voice, ttsVoice, rateMultiplier, hotwords, autoReadReplies } = value;
    return { websocketUrl, voice, ttsVoice, rateMultiplier, hotwords, autoReadReplies };
  }
  const usedBailian = value.platform === 'bailian'
    || (value.platform === undefined && Boolean(parseRealtimeEndpoint(value.websocketUrl)));
  const websocketUrl = value.websocketUrls?.bailian ?? (usedBailian ? value.websocketUrl : undefined);
  const savedBailian = usedBailian || Boolean(parseRealtimeEndpoint(websocketUrl));
  const activeAudioVoice = usedBailian && value.model === AUDIO_REALTIME_MODEL ? value.voice : undefined;
  const savedAudioVoice = savedBailian
    ? value.bailian?.voices?.[AUDIO_REALTIME_MODEL] ?? value.modelVoices?.[AUDIO_REALTIME_MODEL]
    : undefined;
  return {
    websocketUrl,
    voice: activeAudioVoice ?? savedAudioVoice,
    rateMultiplier: value.rateMultiplier,
    hotwords: value.hotwords,
  };
}

export async function readCallSettings(env = process.env) {
  try {
    const raw = await readFile(settingsPath(env), 'utf8');
    return normalizeCallSettings(migrateStoredSettings(JSON.parse(raw.replace(/^\uFEFF/, ''))));
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || error instanceof SyntaxError) return normalizeCallSettings();
    throw error;
  }
}

async function persistCallSettings(normalized: CallSettings, env: NodeJS.ProcessEnv) {
  const target = settingsPath(env);
  const temporary = target + '.' + randomUUID() + '.tmp';
  await mkdir(dirname(target), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
  return normalized;
}

const pendingWrites = new Map<string, Promise<CallSettings>>();

function queueSettingsWrite(env: NodeJS.ProcessEnv, next: () => CallSettings | Promise<CallSettings>) {
  const path = settingsPath(env);
  const write = (pendingWrites.get(path) ?? Promise.resolve()).catch(() => {}).then(async () => {
    return persistCallSettings(await next(), env);
  });
  pendingWrites.set(path, write);
  return write.finally(() => { if (pendingWrites.get(path) === write) pendingWrites.delete(path); });
}

export function writeCallSettings(value: SettingsInput, env = process.env) {
  return queueSettingsWrite(env, async () => {
    const settings = normalizeCallSettings(value, { strict: true });
    if (value?.autoReadReplies === undefined) settings.autoReadReplies = (await readCallSettings(env)).autoReadReplies;
    return settings;
  });
}

export function writeReadAloudPreference(autoReadReplies: boolean, env = process.env) {
  return queueSettingsWrite(env, async () => ({ ...await readCallSettings(env), autoReadReplies }));
}
