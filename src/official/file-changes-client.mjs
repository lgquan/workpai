import { adaptClientModule, replaceClientAnchors } from './client-module.mjs';

const packageName = '@deepseek-ai/dsh-client-ui-deliverables';

const replacements = [
  // Worker changes belong to the turn even when developer tools are hidden.
  ['useShowCodeDiff,renderSlot})', 'useProjection,renderSlot})'],
  ['const showCodeDiff=useShowCodeDiff(value=>value);const cwd=useSessions(state=>selectSessionDirectory(state,sessionId));',
    "const directory=useSessions(state=>selectSessionDirectory(state,sessionId));const cwd=useProjection('workPaiWorktreeDirectory')??directory;"],
  ['const announced=showCodeDiff?matched.changes:null;', 'const announced=matched.changes;'],
  [',showCodeDiff:ctx.configForms.developerTools.enabled', ''],
  ['children:{"deliverables.file.actions":{kind:`list`,scope:`session`}},',
    'children:{"deliverables.file.actions":{kind:`list`,scope:`session`},"workpai.worktree.changes-action":{kind:`list`,scope:`session`}},'],
  ['children:[changes!==null&&(0,react_jsx_runtime.jsx)(TurnChangedFiles,',
    'children:[changes!==null&&renderSlot(`workpai.worktree.changes-action`,{}),changes!==null&&(0,react_jsx_runtime.jsx)(TurnChangedFiles,'],
  // The sidebar owns the registered chat. Review addresses can name the
  // separate Claude view that published the summary and comparison.
  ['function ReviewTab({useTabInfo,sessionId,', 'function ReviewTab({useTabInfo,sessionId:sidebarSessionId,useProjection,'],
  ['const{seq}=coordinates;const cwd=useSessions(sessions=>selectSessionDirectory(sessions,sessionId));',
    `const { seq, sessionId } = coordinates;
     const directory = useSessions(sessions => selectSessionDirectory(sessions, sessionId) ?? selectSessionDirectory(sessions, sidebarSessionId));
     const cwd = useProjection('workPaiWorktreeDirectory') ?? directory;`],
];

export function adaptFileChangesClient(bundle) {
  if (!bundle.includes(`${packageName}/client.js`)) return;
  return source => adaptClientModule(source, packageName, module =>
    replaceClientAnchors(module, replacements, 'DSH file changes client contract changed'));
}
