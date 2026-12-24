type LegacyWorkspaceProjects = {
  createWorkspaceProjects(ctx: unknown, reconcileProjectAssistants?: () => void, reviews?: unknown, options?: unknown): Promise<unknown>;
};

const legacy = await import('../workspace-projects.legacy.mjs') as unknown as LegacyWorkspaceProjects;
export const createWorkspaceProjects = legacy.createWorkspaceProjects;
