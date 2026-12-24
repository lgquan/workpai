import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  createMarinaQueue: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-queue.legacy.mjs');

export const createMarinaQueue = legacy.createMarinaQueue;
