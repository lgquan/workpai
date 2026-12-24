import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  patternProbe: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-desktop-patterns.legacy.mjs');

export const patternProbe = legacy.patternProbe;
