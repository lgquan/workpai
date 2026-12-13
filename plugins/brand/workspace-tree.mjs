import { readFileSync } from 'node:fs';

const workspaceFactory = 'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-workspace`,';
const pickerFactory = 'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-directory-picker-native`,';
const projectDialog = readFileSync(new URL('./project-dialog.js', import.meta.url), 'utf8');

// DSH 0.2.2-rc.5 exposes workspace menu contributions, but the grouped tree
// has no row-layout slot. Adapt the published tree without replacing its rows
// or writing into node_modules. Recheck these anchors when upgrading DSH.
const changes = [
  ['将把“{name}”从工作区列表中移除。文件夹与会话记录会保留，其会话将显示在“未分组”下。',
    '将移除“{name}”，并删除项目助手的对话记录。项目文件夹和项目会话记录会保留，仍可搜索到这些会话。'],
  ['This removes “{name}” from the workspace list. The folder and session logs will be kept. Its sessions will appear under Ungrouped.',
    'This removes “{name}” and deletes its project assistant chat. The project folder is kept, and its project conversations remain searchable.'],
  ['label:t(`workspace.add`),shortcutKeys:addShortcut?.keys', 'label:workspacePins.addProjectLabel,shortcutKeys:addShortcut?.keys'],
  ['"aria-label":t(`workspace.add`),"aria-keyshortcuts":addShortcut?.aria',
    '"aria-label":workspacePins.addProjectLabel,"aria-keyshortcuts":addShortcut?.aria'],
  [
    '{id:`flat`,label:t(`groupBy.flat`),icon:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.IconFlatListOutlineRegular,{})},',
    '',
  ],
  [
    'if(id===`workspace`||id===`workspace-tree`||id===`flat`)onGroupPick(id);',
    'if(id===`workspace`||id===`workspace-tree`)onGroupPick(id);',
  ],
  [
    'setGroupBy:(d,mode)=>{d.groupBy=mode}',
    'setGroupBy:(d,mode)=>{d.groupBy=mode===`workspace-tree`?`workspace-tree`:`workspace`}',
  ],
  [
    'const groupBy=useStore(s=>s.groupBy);',
    `const savedGroupBy = useStore(s => s.groupBy);
    const groupBy = savedGroupBy === 'workspace-tree' ? 'workspace-tree' : 'workspace';
    react.useEffect(() => {
      if (savedGroupBy !== groupBy) actions.setGroupBy(groupBy);
    }, [actions, savedGroupBy, groupBy]);`,
  ],
  [
    'for(const g of groupByWorkspace(list,workspaces,archived,rowState.archivedFilter,view.ungroupedOrder)){const expanded=',
    'for(const g of groupByWorkspace(list,workspaces,archived,rowState.archivedFilter,view.ungroupedOrder)){if(g.workspaceId===void 0)continue;const expanded=',
  ],
  [
    'function WorkspaceHoverContent({label,cwd,createdAt,t})',
    'function WorkspaceHoverContent({label,cwd,createdAt,t,workspaceId})',
  ],
  [
    'className:Rows_module_css_default.hoverPath,children:cwd}),(0,react_jsx_runtime.jsx)(`div`,{className:Rows_module_css_default.hoverTime',
    `className:Rows_module_css_default.hoverPath,children:cwd}),
      window.workPaiWorkspaceNote && react.createElement(window.workPaiWorkspaceNote, { workspaceId }),
      (0,react_jsx_runtime.jsx)(\`div\`,{className:Rows_module_css_default.hoverTime`,
  ],
  [
    'createdAt:row.createdAt,t}),openDelayMs:800,grouped:true,disabled:menuOpen',
    'createdAt:row.createdAt,t,workspaceId:row.workspaceId}),openDelayMs:800,grouped:true,disabled:menuOpen',
  ],
  [
    'const renameTarget=request.action===`rename`?request:null;',
    'const editNote = request.action === `edit-note`;const renameTarget=request.action===`rename`||editNote?request:null;',
  ],
  [
    'children:[(0,react_jsx_runtime.jsx)(`input`,{className:WorkspaceBrowser_module_css_default.renameInput,value:renameDraft',
    `children:[editNote ? react.createElement('textarea', {
      className: WorkspaceBrowser_module_css_default.renameInput + ' workpai-note-input',
      value: renameDraft, rows: 2, required: true, maxLength: 4000, disabled: renaming,
      'aria-label': t('field.workspaceName'), 'data-modal-autofocus': true,
      onFocus: event => event.target.select(),
      onChange: event => { setRenameDraft(event.target.value); setRenameError(null); },
    }) : (0,react_jsx_runtime.jsx)(\`input\`,{className:WorkspaceBrowser_module_css_default.renameInput,value:renameDraft`,
  ],
  [
    'function WorkspaceDialogs(',
    `window.workPaiProjectNoteDialog = function ProjectNoteDialog({ project, close, save, text }) {
      const labels = {
        'rename.workspace.title': text('修改备注', 'Edit project note'),
        'field.workspaceName': text('备注', 'Note'),
        rename: text('保存', 'Save'), cancel: text('取消', 'Cancel'), close: text('关闭', 'Close'),
      };
      return react.createElement(WorkspaceDialogs, {
        request: { action: 'edit-note', workspaceId: project.id, displayTitle: project.note, storedTitle: project.note },
        workspaces: [], renameWorkspace: save, settleWorkspaceAction: close, t: key => labels[key],
      });
    };
    function WorkspaceDialogs(`,
  ],
  [
    'const[errorOpen,setErrorOpen]=(0,react.useState)(false);const[modalError,setModalError]=(0,react.useState)(null);const[flowOpen,setFlowOpen]',
    'const[flowOpen,setFlowOpen]',
  ],
  [
    /const closeModal=\(\)=>\{setErrorOpen\(false\);setModalError\(null\)\};const adoptDirectory=.*?(?=const listSettled=addOnly)/u,
    `const openDirectoryFlow = react.useCallback(() => {
      onClose();
      setFlowOpen(true);
    }, [onClose]);`,
  ],
  [
    /const flowOwner=\{open:flowOpen,busy:pickingFolder,.*?(?=const handleSelect=)/u,
    `const flowOwner = {
      open: flowOpen, busy: pickingFolder,
      async onPicked(project) {
        setPickingFolder(true);
        try {
          const workspace = await createWorkspace(project);
          setFlowOpen(false);
          onPick(workspace.workspaceId);
        } finally {
          setPickingFolder(false);
        }
      },
      onCancel: () => setFlowOpen(false),
    };`,
  ],
  [
    /renderDirectoryFlow\(flowOwner\),\(0,react_jsx_runtime\.jsx\)\(_deepseek_ai_dsh_client_ui_primitives\.Modal,\{open:errorOpen.*?children:modalError\}\)\}\)(?=\]\}\)\}function surfaceFlow)/u,
    'renderDirectoryFlow(flowOwner)',
  ],
  [
    'function sessionVisible(session,current,archived,archivedFilter){if(session.origin===`subagent`)return false;',
    'function sessionVisible(session,current,archived,archivedFilter){if(window.isWorkPaiGlobalRouter?.(session.id)||session.origin===`subagent`||/^workpai-(?:standard-executor|worker|claude|task-question)-/u.test(session.id))return false;',
  ],
  [
    'register(`fork`,300,[`session/fork`],target=>allowed(target,`session/fork`)?[{id:`fork`,label:t(`menu.fork`),icon:{key:`workspace.fork`},commandId:`session.fork`,run:()=>{actions.forkSession(target.sessionId)}}]:[]);',
    'register(`fork`,300,[`session/fork`],(target,signal)=>allowed(target,`session/fork`)?(window.workPaiChatBranchMenu?.(target,signal)??[{id:`fork`,label:t(`menu.fork`),icon:{key:`workspace.fork`},commandId:`session.fork`,run:()=>{actions.forkSession(target.sessionId)}}]):[]);',
  ],
  [
    'async forkSession(sessionId,onCreated,options){return this.sessions.fork(',
    'async forkSession(sessionId,onCreated,options){const branch=window.workPaiCreateChatBranch?.(sessionId);if(branch){const id=await branch;onCreated?.(id);return id}return this.sessions.fork(',
  ],
  [
    'onSessionRevealed,shortcuts}){const panelActive=',
    `onSessionRevealed,shortcuts,workspacePins}){
      const { ids: pinnedIds, expanded: pinsExpanded, label: pinnedLabel, projectsExpanded, projectsLabel } = workspacePins;
      const panelActive=`,
  ],
  [
    'const[storedWatermarks,setStoredWatermarks]',
    `react.useEffect(() => {
      if (revealGroup !== undefined) {
        window.workPaiWorkspacePins?.setSectionExpanded(pinnedIds.has(revealGroup), true);
      }
    }, [pinnedIds, revealGroup]);
    const[storedWatermarks,setStoredWatermarks]`,
  ],
  [
    'const paths=[...keysByPath.keys()];return new Map(workspaces.map(workspace=>{const path=owningParentFolder(workspace.path,paths);return[workspace.workspaceId,path===void 0?void 0:keysByPath.get(path)]}))},[nestWorkspaces,workspaces]);',
    `const unpinnedPaths = workspaces.filter(workspace => !pinnedIds.has(workspace.workspaceId)).map(workspace => workspace.path);
      return new Map(workspaces.map(workspace => {
        const path = pinnedIds.has(workspace.workspaceId) ? undefined : owningParentFolder(workspace.path, unpinnedPaths);
        return [workspace.workspaceId, keysByPath.get(path)];
      }));
    }, [nestWorkspaces, workspaces, pinnedIds]);`,
  ],
  [
    'parents.get(workspaceDrag.workspaceId)===parents.get(group.key);const watermark=',
    `parents.get(workspaceDrag.workspaceId) === parents.get(group.key)
      && pinnedIds.has(workspaceDrag.workspaceId) === pinnedIds.has(group.workspaceId);
    const watermark=`,
  ],
  [
    'node.id===revealSessionId&&group.key===revealGroup?',
    '(pinnedIds.has(group.workspaceId) ? pinsExpanded : projectsExpanded) && node.id===revealSessionId&&group.key===revealGroup?',
  ],
  [
    'const siblings=workspaces.filter(workspace=>parents.get(workspace.workspaceId)===owner);',
    `const siblings = workspaces.filter(workspace => parents.get(workspace.workspaceId) === owner
      && pinnedIds.has(workspace.workspaceId) === pinnedIds.has(activeDrag.workspaceId));`,
  ],
  [
    'const workspaceDropAtListStart=rootGroups[0]?.workspaceId!==void 0&&workspaceDrag?.over?.id===rootGroups[0].workspaceId&&workspaceDrag.over.half===`before`;',
    'const workspaceDropAtListStart = false;',
  ],
  [
    'const groupRows=rootGroups.map(group=>renderGroup(group,0));',
    `const pinnedGroups = rootGroups.filter(group => pinnedIds.has(group.workspaceId));
    const regularGroups = rootGroups.filter(group => !pinnedIds.has(group.workspaceId));
    const groupRows = [
      react.createElement('div', {
        key: 'pinned-workspaces', id: 'workpai-pinned-workspaces', role: 'group',
        'aria-label': pinnedLabel, hidden: !pinsExpanded,
      }, pinnedGroups.map(group => renderGroup(group, 0))),
      workspaceSectionToggle(workspacePins, false),
      react.createElement('div', {
        key: 'regular-workspace-rows', id: 'workpai-projects', 'data-workpai-regular-workspaces': '', role: 'group',
        'aria-label': projectsLabel, hidden: !projectsExpanded,
      }, groups.length === 0 ? react.createElement(EmptySessions, { rowState, onLeaveArchivedOnly, t })
        : regularGroups.map(group => renderGroup(group, 0))),
    ];`,
  ],
  [
    'children:[groups.length===0&&(0,react_jsx_runtime.jsx)(EmptySessions,{rowState,onLeaveArchivedOnly,t}),groupRows]',
    'children:groupRows',
  ],
  [
    'const home=useHostInfo(info=>info.home);const shortcuts=',
    `const workspacePins = react.useSyncExternalStore(subscribeWorkspacePins, readWorkspacePins);
    const home=useHostInfo(info=>info.home);const shortcuts=`,
  ],
  [
    'workspaceReady,nestWorkspaces:groupBy===`workspace-tree`,',
    'workspaceReady,workspacePins,nestWorkspaces:groupBy===`workspace-tree`,',
  ],
  [
    'children:groupBy===`flat`?t(`section.sessions`):t(`section.workspaces`)}),wide&&',
    'children:normalizedQuery!==``?t(`section.sessions`):null}),wide&&',
  ],
  [
    'onClose:()=>{closeAddWorkspace()}})]}),!wide&&',
    `onClose:()=>{closeAddWorkspace()}})]}),
    wide && normalizedQuery === '' && react.createElement('div', {
      className: 'workpai-workspace-section-heading',
    }, workspaceSectionToggle(workspacePins, true)), !wide&&`,
  ],
];

const pinsBridge = `
window.workPaiWorkspaceTreeReady = true;
const emptyWorkspacePins = { ids: new Set(), expanded: true, label: 'Pinned', projectsExpanded: true, projectsLabel: 'Projects', addProjectLabel: 'Add project' };
function workspaceSectionToggle(preferences, pinned) {
  const expanded = pinned ? preferences.expanded : preferences.projectsExpanded;
  const target = pinned ? 'workpai-pinned-workspaces' : 'workpai-projects';
  return react.createElement('button', {
    key: target + '-toggle', type: 'button', className: 'workpai-workspace-section-toggle',
    'aria-expanded': expanded, 'aria-controls': target,
    onClick: () => window.workPaiWorkspacePins?.setSectionExpanded(pinned, !expanded),
  }, pinned ? preferences.label : preferences.projectsLabel, react.createElement('span', { 'aria-hidden': true }));
}
function readWorkspacePins() {
  return window.workPaiWorkspacePins?.getSnapshot() ?? emptyWorkspacePins;
}
function subscribeWorkspacePins(onChange) {
  const readyEvent = 'workpai-workspace-pins-ready';
  let unsubscribe = window.workPaiWorkspacePins?.subscribe(onChange);
  function reconnect() {
    unsubscribe?.();
    unsubscribe = window.workPaiWorkspacePins?.subscribe(onChange);
    onChange();
  }
  window.addEventListener(readyEvent, reconnect);
  return () => {
    window.removeEventListener(readyEvent, reconnect);
    unsubscribe?.();
  };
}
`;

export function withPinnedWorkspaceTree(source) {
  const start = source.indexOf(workspaceFactory);
  if (start === -1) return source;
  const end = source.indexOf('return module.exports}});', start);
  if (end === -1) throw new Error('DSH workspace client factory changed.');
  let factory = source.slice(start, end);
  for (const [anchor, replacement] of changes) {
    const matches = typeof anchor === 'string' ? factory.split(anchor).length - 1
      : [...factory.matchAll(new RegExp(anchor.source, 'gu'))].length;
    if (matches !== 1) {
      throw new Error(`DSH workspace tree anchor changed: ${String(anchor).slice(0, 60)}`);
    }
    factory = factory.replace(anchor, () => replacement);
  }
  factory = factory.replace('function SessionTree(', `${pinsBridge}\nfunction SessionTree(`);
  // The upstream source map no longer matches this combined response.
  return (source.slice(0, start) + factory + source.slice(end)).replace(/^\/\/# sourceMappingURL=.*$/mu, '');
}

// Keep DSH's slot installation in all picker surfaces. The desktop occupant
// submits a structured project and uses the original native picker on demand.
export function withProjectDialog(source) {
  const factory = source.indexOf(pickerFactory);
  if (factory === -1) return source;
  const start = source.indexOf('function NativeDirectoryFlow(', factory);
  const end = source.indexOf('const inject=[`slots`,`uiWorkspace`,`remoteAccess`];', start);
  const injected = 'const injected=()=>({pick});';
  const tail = source.indexOf('return module.exports}});', factory);
  const insert = source.indexOf(injected, end);
  if (start === -1 || end === -1 || tail === -1 || insert === -1 || insert > tail) {
    throw new Error('DSH native directory picker anchors changed.');
  }
  return (source.slice(0, start) + projectDialog + source.slice(end, insert)
    + 'const injected=()=>({pick,text:(zh,en)=>ctx.locale.resolveText({zh,en})});'
    + source.slice(insert + injected.length))
    .replace('const inject=[`slots`,`uiWorkspace`,`remoteAccess`];', 'const inject=[`slots`,`uiWorkspace`,`remoteAccess`,`locale`];')
    .replace(/^\/\/# sourceMappingURL=.*$/mu, '');
}
