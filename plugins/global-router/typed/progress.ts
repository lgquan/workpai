import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  progressGuidance: (...args: unknown[]) => unknown;
  createProjectProgress: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../progress.legacy.mjs');

export const progressGuidance = legacy.progressGuidance;
export const createProjectProgress = legacy.createProjectProgress;
