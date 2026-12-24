import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  preferNativeClick: (...args: unknown[]) => unknown;
  planDesktopStep: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-control-planner.legacy.mjs');

export const preferNativeClick = legacy.preferNativeClick;
export const planDesktopStep = legacy.planDesktopStep;
