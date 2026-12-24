import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  createProjectTasks: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../index.legacy.mjs');

export const createProjectTasks = legacy.createProjectTasks;
