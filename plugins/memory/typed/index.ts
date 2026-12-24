import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  createWorkspaceMemory: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../index.legacy.mjs');

export const createWorkspaceMemory = legacy.createWorkspaceMemory;
