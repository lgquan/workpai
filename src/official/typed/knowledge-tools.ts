import { loadLegacy } from './legacy-loader.js';

interface LegacyModule {
  knowledgeAdministratorId: string;
  readKnowledgeTool: string;
  manageKnowledgeTool: string;
  readKnowledgeActions: readonly string[];
  manageKnowledgeActions: readonly string[];
  readKnowledgeGuidance: string;
  manageKnowledgeGuidance: string;
  knowledgeScopeShape: Record<string, unknown>;
  isKnowledgeLibraryRequest(text: string): boolean;
  readKnowledgeShape: Record<string, unknown>;
  manageKnowledgeShape: Record<string, unknown>;
  readPersonalKnowledge(knowledge: unknown, input: unknown, libraryIds?: readonly string[]): unknown;
  prepareKnowledgeOperation(knowledge: unknown, input: unknown): unknown;
  managePersonalKnowledge(knowledge: unknown, input: unknown, newLibraryId?: string): unknown;
}
const legacy = await loadLegacy<LegacyModule>('../knowledge-tools.legacy.mjs');
export const knowledgeAdministratorId = legacy.knowledgeAdministratorId;
export const readKnowledgeTool = legacy.readKnowledgeTool;
export const manageKnowledgeTool = legacy.manageKnowledgeTool;
export const readKnowledgeActions = legacy.readKnowledgeActions;
export const manageKnowledgeActions = legacy.manageKnowledgeActions;
export const readKnowledgeGuidance = legacy.readKnowledgeGuidance;
export const manageKnowledgeGuidance = legacy.manageKnowledgeGuidance;
export const knowledgeScopeShape = legacy.knowledgeScopeShape;
export const isKnowledgeLibraryRequest = legacy.isKnowledgeLibraryRequest;
export const readKnowledgeShape = legacy.readKnowledgeShape;
export const manageKnowledgeShape = legacy.manageKnowledgeShape;
export const readPersonalKnowledge = legacy.readPersonalKnowledge;
export const prepareKnowledgeOperation = legacy.prepareKnowledgeOperation;
export const managePersonalKnowledge = legacy.managePersonalKnowledge;
