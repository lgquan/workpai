import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  name: (...args: unknown[]) => unknown;
  inject: (...args: unknown[]) => unknown;
  apply: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../cordis.legacy.mjs');

export const name = legacy.name;
export const inject = legacy.inject;
export const apply = legacy.apply;
