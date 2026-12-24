import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  editorProbe: (...args: unknown[]) => unknown;
  describeControls: (...args: unknown[]) => unknown;
  createControlLookup: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-desktop-apps.legacy.mjs');

export const editorProbe = legacy.editorProbe;
export const describeControls = legacy.describeControls;
export const createControlLookup = legacy.createControlLookup;
