import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  focusedEditorAtClick: (...args: unknown[]) => unknown;
  dispatchedButtons: (...args: unknown[]) => unknown;
  namedControls: (...args: unknown[]) => unknown;
  desktopCoverage: (...args: unknown[]) => unknown;
  locationSource: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-desktop-coverage.legacy.mjs');

export const focusedEditorAtClick = legacy.focusedEditorAtClick;
export const dispatchedButtons = legacy.dispatchedButtons;
export const namedControls = legacy.namedControls;
export const desktopCoverage = legacy.desktopCoverage;
export const locationSource = legacy.locationSource;
