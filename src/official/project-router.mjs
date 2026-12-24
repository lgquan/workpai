import { ledgerReadSchema } from '../../plugins/project-tasks/schema.mjs';
import { createProjectRouter as create } from './generated/project-router.js';

export { isProjectRouterMention, projectRouterReply } from './generated/project-router.js';
export const createProjectRouter = create.bind(null, ledgerReadSchema);
