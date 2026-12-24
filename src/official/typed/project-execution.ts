import type { ServiceState, Draft } from './worker/service-task.js';

type LegacyProjectExecution = {
  maxProjectCriteria: number;
  nextAutomaticProject(state: ServiceState): unknown;
  projectExecutionDetails(state: ServiceState, conversationId: string, workspace: string | undefined, id: string): unknown;
  projectExecutionSnapshot(state: ServiceState, conversationId: string, workspace: string | undefined): unknown;
  prepareProjectDraft(state: Draft, input: Record<string, unknown>): unknown;
  advanceAutomaticProject(state: Draft, execution: unknown, dispatch: unknown, isArchived: unknown): Promise<unknown>;
  applyProjectAction(state: Draft, input: Record<string, unknown>): Promise<unknown>;
};

const legacy = await import('../project-execution.legacy.mjs') as unknown as LegacyProjectExecution;
export const maxProjectCriteria = legacy.maxProjectCriteria;
export const nextAutomaticProject = legacy.nextAutomaticProject;
export const projectExecutionDetails = legacy.projectExecutionDetails;
export const projectExecutionSnapshot = legacy.projectExecutionSnapshot;
export const prepareProjectDraft = legacy.prepareProjectDraft;
export const advanceAutomaticProject = legacy.advanceAutomaticProject;
export const applyProjectAction = legacy.applyProjectAction;
