import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  globalRouterId: (...args: unknown[]) => unknown;
  globalRouterIdPattern: (...args: unknown[]) => unknown;
  globalRouterName: (...args: unknown[]) => unknown;
  isGlobalRouter: (...args: unknown[]) => unknown;
  createGlobalRouter: (...args: unknown[]) => unknown;
  globalRouterRestriction: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../index.legacy.mjs');

export const globalRouterId = legacy.globalRouterId;
export const globalRouterIdPattern = legacy.globalRouterIdPattern;
export const globalRouterName = legacy.globalRouterName;
export const isGlobalRouter = legacy.isGlobalRouter;
export const createGlobalRouter = legacy.createGlobalRouter;
export const globalRouterRestriction = legacy.globalRouterRestriction;
