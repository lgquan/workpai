import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  checkView: (...args: unknown[]) => unknown;
  controlIdentities: (...args: unknown[]) => unknown;
  documentIdentity: (...args: unknown[]) => unknown;
  prepareInput: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../marina-desktop-agent.legacy.mjs');

export const checkView = legacy.checkView;
export const controlIdentities = legacy.controlIdentities;
export const documentIdentity = legacy.documentIdentity;
export const prepareInput = legacy.prepareInput;
