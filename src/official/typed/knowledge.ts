import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  knowledgeTool: (...args: unknown[]) => unknown;
  knowledgeGuidance: (...args: unknown[]) => unknown;
  maxKnowledgeText: (...args: unknown[]) => unknown;
  searchKnowledge: (...args: unknown[]) => unknown;
  knowledgeReader: (...args: unknown[]) => unknown;
  createKnowledgeBase: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../knowledge.legacy.mjs');

export const knowledgeTool = legacy.knowledgeTool;
export const knowledgeGuidance = legacy.knowledgeGuidance;
export const maxKnowledgeText = legacy.maxKnowledgeText;
export const searchKnowledge = legacy.searchKnowledge;
export const knowledgeReader = legacy.knowledgeReader;
export const createKnowledgeBase = legacy.createKnowledgeBase;
