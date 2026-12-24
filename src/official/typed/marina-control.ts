import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  recordDesktopEvent: (...args: unknown[]) => unknown;
  openMarinaControl: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-control.legacy.mjs');

export const recordDesktopEvent = legacy.recordDesktopEvent;
export const openMarinaControl = legacy.openMarinaControl;
