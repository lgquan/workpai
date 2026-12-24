import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  withNavigation: (...args: unknown[]) => unknown;
  chooseNavigation: (...args: unknown[]) => unknown;
  predictNavigation: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-navigation.legacy.mjs');

export const withNavigation = legacy.withNavigation;
export const chooseNavigation = legacy.chooseNavigation;
export const predictNavigation = legacy.predictNavigation;
