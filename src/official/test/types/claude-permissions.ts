import type { CanUseTool, HookCallback, Options, PostToolUseFailureHookInput } from '@anthropic-ai/claude-agent-sdk';
import { sdkMemoryOptions, sdkWorkerOptions } from '../../typed/worker/claude-options.js';
import { sdkPermissions } from '../../typed/worker/claude-permissions.js';
import type { ToolPolicy } from '../../typed/worker/claude-permissions.js';

declare const policy: ToolPolicy;
declare const request: Parameters<typeof sdkWorkerOptions>[0];
declare const memory: Parameters<typeof sdkMemoryOptions>[0];
declare const failed: PostToolUseFailureHookInput;

const options: Options = sdkWorkerOptions(request, policy);
const canUse: CanUseTool = sdkPermissions(policy).canUseTool;
canUse('Write', { file_path: 'out.txt' }, { signal: policy.signal, toolUseID: 'id', requestId: 'request' });
policy.onFailure(failed, 'interrupted');
sdkMemoryOptions({ ...memory, allowedTools: ['read_task_evidence'] });

// @ts-expect-error A denied permission needs a user-visible reason.
const noReason: CanUseTool = async () => ({ behavior: 'deny' });
// @ts-expect-error An updated input must be an object.
const wrongInput: CanUseTool = async () => ({ behavior: 'allow', updatedInput: 'yes' });
// @ts-expect-error A hook decision differs from the permission callback response.
const badHook: HookCallback = async () => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'yes' } });
// @ts-expect-error The error hook cannot mark a tool completed.
policy.onFailure(failed, 'completed');
// @ts-expect-error A permission callback needs the SDK request ID.
canUse('Write', {}, { toolUseID: 'id', signal: policy.signal });
// @ts-expect-error An SDK settings source must not be supplied instead of a named tool list.
sdkMemoryOptions({ ...memory, allowedTools: 'all' });
// @ts-expect-error The Worker does not accept a permission mode from caller-supplied query options.
sdkWorkerOptions({ ...request, permissionMode: 'bypassPermissions' }, policy);
// @ts-expect-error Upstream hook callbacks cannot return a bare boolean.
sdkPermissions({ ...policy, decide: async () => true });
