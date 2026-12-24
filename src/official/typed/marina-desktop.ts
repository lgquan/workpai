import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  createMarinaDesktop: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-desktop.legacy.mjs');

export const createMarinaDesktop = legacy.createMarinaDesktop;
