import { adaptClientModule, replaceClientAnchors } from './client-module.js';

const workspace = '@deepseek-ai/dsh-client-ui-workspace';
const controller = '@deepseek-ai/dsh-api-session-controller';

// Only an explicit New may reset a saved blank. Startup also connects to a
// workspace when its selection is missing, and may retry without a preset.
export function adaptDraftPermissionClient(bundle: string) {
  const navigation = bundle.includes(`${workspace}/client.js`);
  const sessions = bundle.includes(`${controller}/client.js`);
  if (!navigation && !sessions) return;
  return (source: string) => {
    if (navigation) source = adaptClientModule(source, workspace, module => replaceClientAnchors(module, [
      ['this.connectBlank(workspaceId,reuse)', 'this.connectBlank(workspaceId,{...reuse,workPaiNewChat:true})'],
      // Share a pending creation as usual. Only a pending restore of an existing
      // blank needs a separate New request, so the explicit reset isn't lost.
      ['inflight.agentPreset===reuse.agentPreset',
        'inflight.agentPreset===reuse.agentPreset&&!(inflight.restoringBlank&&reuse.workPaiNewChat)'],
      ['const attempt=this.createInWorkspace(workspace,reuse)',
        'const pending={...reuse};const attempt=this.createInWorkspace(workspace,pending)'],
      ['{agentPreset:reuse.agentPreset,attempt}', '{agentPreset:reuse.agentPreset,restoringBlank:pending.restoringBlank,attempt}'],
      ['return this.createNamed({workspaceId:workspace.workspaceId,...blank===void 0?{}:{sessionId:blank}',
        `options.restoringBlank = blank !== undefined && !options.workPaiNewChat;
         return this.createNamed({workspaceId:workspace.workspaceId,...blank===void 0?{}:{sessionId:blank,workPaiNewChat:options.workPaiNewChat}`],
    ], 'DSH workspace draft navigation changed'));
    // The DSH session manager copies only known fields into the RPC payload.
    if (sessions) source = adaptClientModule(source, controller, module => replaceClientAnchors(module, [
      ['const result=await this.remote.session.create(payload);',
        'if(opts.workPaiNewChat===true)payload.workPaiNewChat=true;const result=await this.remote.session.create(payload);'],
    ], 'DSH session creation changed'));
    return source;
  };
}
