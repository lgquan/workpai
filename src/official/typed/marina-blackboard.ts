import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  createDesktopBlackboard: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-blackboard.legacy.mjs');

export const createDesktopBlackboard = legacy.createDesktopBlackboard;
