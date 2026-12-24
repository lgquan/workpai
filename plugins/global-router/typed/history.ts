import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  idleBoundaryEligible: (...args: unknown[]) => unknown;
  segmentBoundary: (...args: unknown[]) => unknown;
  readLog: (...args: unknown[]) => unknown;
  historyIndex: (...args: unknown[]) => unknown;
  historyPage: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../history.legacy.mjs');

export const idleBoundaryEligible = legacy.idleBoundaryEligible;
export const segmentBoundary = legacy.segmentBoundary;
export const readLog = legacy.readLog;
export const historyIndex = legacy.historyIndex;
export const historyPage = legacy.historyPage;
