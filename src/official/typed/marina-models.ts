import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  createMarinaModels: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-models.legacy.mjs');

export const createMarinaModels = legacy.createMarinaModels;
