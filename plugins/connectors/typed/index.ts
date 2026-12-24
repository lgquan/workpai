import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  apply: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../index.legacy.mjs');

export const apply = legacy.apply;
