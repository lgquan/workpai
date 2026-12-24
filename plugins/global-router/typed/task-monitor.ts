import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  createTaskMonitor: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../task-monitor.legacy.mjs');

export const createTaskMonitor = legacy.createTaskMonitor;
