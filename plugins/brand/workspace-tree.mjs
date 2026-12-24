import { adaptClientModule, replaceClientAnchors } from '../../src/official/client-module.mjs';
import { workspaceAdapters } from './generated/workspace-tree.js';

export const { withPinnedWorkspaceTree, withProjectDialog } = workspaceAdapters({ adaptClientModule, replaceClientAnchors });
