import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import type { SkillDefinition } from '@deepseek-ai/dsh-skill';
import { bindSkillTools, loadOfficeSkillTool, planSkillActions } from '../../typed/worker/claude-skill-tools.js';

declare const authoring: Parameters<typeof bindSkillTools>[0];
declare const native: Parameters<typeof bindSkillTools>[1];
declare const skill: SkillDefinition;
const { skillGuidance, createSkillAuthorServer, createNativeSkillTools } = bindSkillTools(authoring, native);
const author = createSkillAuthorServer({
  reviewPlan: true, projectSkills: { enabled: () => true },
  skillManager(input) {
    const query: string | undefined = input.query;
    const offset: number | undefined = input.offset;
    // @ts-expect-error The retired search input is not a management filter.
    void input.nextStep;
    // @ts-expect-error Search is no longer a skill manager action.
    input.action === 'search';
    return { query, offset };
  },
  useSkill: id => id?.trim(),
});
const server: McpSdkServerConfigWithInstance = author.workpai_skill_author;
const options: Parameters<typeof createNativeSkillTools>[0] = {
  nativeSkills: [skill], runSignal: new AbortController().signal, reviewPlan: false, fileApprovalTimeoutSeconds: 600,
  async resolveNativeSkill(name, signal, { model }) {
    signal.throwIfAborted();
    return model && name === 'office-docx' ? skill : undefined;
  },
};
const tools = createNativeSkillTools(options);
const data: Record<string, unknown> | false | undefined = tools.inputFor(loadOfficeSkillTool, { name: 'office-docx' });
void [server, data, tools.servers('python'), skillGuidance(true)];

// @ts-expect-error Plan mode excludes installation.
planSkillActions.includes('install');
// @ts-expect-error Office aliases must identify supported formats.
bindSkillTools(authoring, { ...native, officeFormatSkills: ['office-pdf'] });
// @ts-expect-error The skill manager accepts validated tool arguments, not an ID.
createSkillAuthorServer({ reviewPlan: false, skillManager: (id: string) => id, useSkill: () => null });
// @ts-expect-error Loading an Office skill requires its complete DSH definition.
createNativeSkillTools({ ...options, resolveNativeSkill: async () => ({ name: 'office' }) });
// @ts-expect-error The approval timeout is supplied in numeric seconds.
createNativeSkillTools({ ...options, fileApprovalTimeoutSeconds: '600' });
// @ts-expect-error Permission lookup uses the full MCP name string.
tools.inputFor(123, {});
