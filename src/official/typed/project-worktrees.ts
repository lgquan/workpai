type LegacyProjectWorktrees = {
  createProjectWorktrees(ctx: unknown, dataRoot: string): Promise<unknown>;
  worktreeFileSidebarAdapter(bundle: string): ((source: string) => string) | undefined;
};

const legacy = await import('../project-worktrees.legacy.mjs') as unknown as LegacyProjectWorktrees;
export const createProjectWorktrees = legacy.createProjectWorktrees;
export const worktreeFileSidebarAdapter = legacy.worktreeFileSidebarAdapter;
