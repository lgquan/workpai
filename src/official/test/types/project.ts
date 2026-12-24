import { projectAttachments, requestUuid } from '../../typed/project-delegation.js';
import { isProjectRouterMention } from '../../typed/project-router.js';
import { maxProjectCriteria } from '../../typed/project-execution.js';
import { worktreeFileSidebarAdapter } from '../../typed/project-worktrees.js';

const id: string = requestUuid('request', 'message');
const attachments = projectAttachments([{ type: 'text', text: 'hello' }, { type: 'file', attachment: { attachmentId: 'file' } }]);
const files: unknown[] = attachments.fileAttachments;
const mention: boolean = isProjectRouterMention('@项目助手 请检查');
const criteria: number = maxProjectCriteria;
const adapter: ((source: string) => string) | undefined = worktreeFileSidebarAdapter('');
void [id, files, mention, criteria, adapter];

// @ts-expect-error IDs are generated from strings only.
requestUuid(123, 'message');
