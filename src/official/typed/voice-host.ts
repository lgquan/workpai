import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  marinaVoiceOperations: (...args: unknown[]) => unknown;
  openVoiceStream: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../voice-host.legacy.mjs');

export const marinaVoiceOperations = legacy.marinaVoiceOperations;
export const openVoiceStream = legacy.openVoiceStream;
