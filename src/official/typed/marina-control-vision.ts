import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  editDetail: (...args: unknown[]) => unknown;
  rememberVisual: (...args: unknown[]) => unknown;
  previousImage: (...args: unknown[]) => unknown;
  earlierImage: (...args: unknown[]) => unknown;
  sameClick: (...args: unknown[]) => unknown;
  replacedLanding: (...args: unknown[]) => unknown;
  changedWorkspace: (...args: unknown[]) => unknown;
  visualEvidence: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-control-vision.legacy.mjs');

export const editDetail = legacy.editDetail;
export const rememberVisual = legacy.rememberVisual;
export const previousImage = legacy.previousImage;
export const earlierImage = legacy.earlierImage;
export const sameClick = legacy.sameClick;
export const replacedLanding = legacy.replacedLanding;
export const changedWorkspace = legacy.changedWorkspace;
export const visualEvidence = legacy.visualEvidence;
