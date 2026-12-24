import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { bindBrowserCheck, bindTaskTools, createPlanTools, type TaskToolOptions } from '../../typed/worker/claude-task-tools.js';

declare const setup: Parameters<typeof bindTaskTools>[0];
const createTaskTools = bindTaskTools(setup);
const task: TaskToolOptions = {
  continuation: {
    history(offset) { return { text: 'history', nextOffset: offset + 1 }; },
    async image(id) { return { data: String(id), media_type: 'image/png' }; },
  },
  startParallelWork(jobs, signal) {
    signal?.throwIfAborted();
    return jobs.map(({ task, title }) => [task.trim(), title.trim()]);
  },
  async proposeProjectInstructions(patch, beforeSave) {
    await beforeSave?.('AGENTS.md');
    return { patch };
  },
};
const check = bindBrowserCheck({
  browserCheckApprovalMs: 600_000, browserCheckRunMs: 45_000,
  normalizeBrowserCheck: () => ({ path: 'index.html', widths: [1024] }),
});
declare const results: Parameters<typeof check>[1];
const server: McpSdkServerConfigWithInstance = check(async ({ path }) => ({ status: 'checked', path }), results);
const plan = createPlanTools(markdown => markdown.trim());
void [server, plan, createTaskTools(task)];

// @ts-expect-error Plans are submitted as Markdown strings.
createPlanTools((markdown: number) => markdown);
// @ts-expect-error A continuation offset must be numeric.
createTaskTools({ continuation: { history: () => ({ text: 'page', nextOffset: '1' }) } });
// @ts-expect-error A source image requires a MIME type.
createTaskTools({ continuation: { history: () => ({ text: '' }), image: async () => ({ data: 'abc' }) } });
// @ts-expect-error A parallel job must specify both its title and the work to do.
task.startParallelWork?.([{ title: 'test' }]);
// @ts-expect-error Browser checks must return the status of the inspection.
check(async () => ({ frames: [] }), results);
