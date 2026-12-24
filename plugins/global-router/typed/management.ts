import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  managementGuidance: (...args: unknown[]) => unknown;
  createManagement: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../management.legacy.mjs');

export const managementGuidance = legacy.managementGuidance;
export const createManagement = legacy.createManagement;
