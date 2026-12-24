import { loadLegacy } from './legacy-loader.js';

type LegacyModule = {
  knowledgeFilesRoot: (...args: unknown[]) => unknown;
  knowledgeFileStat: (...args: unknown[]) => unknown;
  allocateKnowledgeName: (...args: unknown[]) => unknown;
  knowledgeFileVersion: (...args: unknown[]) => unknown;
  queueKnowledgeFileOperation: (...args: unknown[]) => unknown;
  applyKnowledgeFileOperations: (...args: unknown[]) => unknown;
  prepareKnowledgeFolder: (...args: unknown[]) => unknown;
};
const legacy = await loadLegacy<LegacyModule>('../knowledge-folder.legacy.mjs');

export const knowledgeFilesRoot = legacy.knowledgeFilesRoot;
export const knowledgeFileStat = legacy.knowledgeFileStat;
export const allocateKnowledgeName = legacy.allocateKnowledgeName;
export const knowledgeFileVersion = legacy.knowledgeFileVersion;
export const queueKnowledgeFileOperation = legacy.queueKnowledgeFileOperation;
export const applyKnowledgeFileOperations = legacy.applyKnowledgeFileOperations;
export const prepareKnowledgeFolder = legacy.prepareKnowledgeFolder;
