import { readFileSync } from 'node:fs';

const workspaceFactory = 'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-workspace`,';
const pickerFactory = 'window.__ModuleLoader__.load({id:`@deepseek-ai/dsh-client-ui-directory-picker-native`,';
const projectDialog = readFileSync(new URL('./project-dialog.js', import.meta.url), 'utf8');

// DSH 0.2.2-rc.5 exposes workspace menu contributions, but the grouped tree
// has no row-layout slot. Adapt the published tree without replacing its rows
// or writing into node_modules. Recheck these anchors when upgrading DSH.
const changes = [
  [
    'const workspaces=workspaceSnapshot.items;',
    `const { standaloneIds } = react.useSyncExternalStore(subscribeWorkspacePins, readWorkspacePins);
    const workspaces = react.useMemo(() => workspaceSnapshot.items.filter(row => !standaloneIds.has(row.workspaceId)),
      [workspaceSnapshot.items, standaloneIds]);`,
  ],
  [
    'storedWorkspaces.map(workspace=>({...workspace,title:workspaceDisplayTitle(workspace.title,defaultWorkspaceName)})),[storedWorkspaces,defaultWorkspaceName]',
    `storedWorkspaces.map(workspace => ({ ...workspace, title: workspacePins.standaloneIds.has(workspace.workspaceId)
        ? workspacePins.chatLabel : workspaceDisplayTitle(workspace.title, defaultWorkspaceName) })),
      [storedWorkspaces, defaultWorkspaceName, workspacePins.standaloneIds, workspacePins.chatLabel]`,
  ],
  [
    'workspace?.workspaceId??recentWorkspace(workspaces.items,sessions.byId)',
    'workspace?.workspaceId ?? recentWorkspace(workspaces.items.filter(row => !readWorkspacePins().standaloneIds.has(row.workspaceId)), sessions.byId)',
  ],
  [
    'startSession(workspaceId,options){const{agentPreset,...draft}=',
    `startSession(workspaceId,options){
      if (workspaceId === undefined && window.workPaiWorkspacePins) {
        window.workPaiWorkspacePins.newChat(options);
        return;
      }
      const{agentPreset,...draft}=`,
  ],
  [
    'function SessionTree({list,useSessionStatus,startSession,open,workspaces,',
    'function SessionTree({list,useSessionStatus,startSession,open,workspaces:allWorkspaces,',
  ],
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
    `onSessionRevealed,shortcuts,workspacePins,orderedFlatSessionIds}){
      const { ids: pinnedIds, expanded: pinsExpanded, label: pinnedLabel, projectsExpanded, projectsLabel } = workspacePins;
      const { standaloneIds, recentExpanded, recentLabel } = workspacePins;
      const workspaces = react.useMemo(() => allWorkspaces.filter(row => !standaloneIds.has(row.workspaceId)),
        [allWorkspaces, standaloneIds]);
      const panelActive=`,
  ],
  [
    'const[storedWatermarks,setStoredWatermarks]',
    `const standalone = react.useMemo(() => {
      const ids = new Set(allWorkspaces.filter(row => standaloneIds.has(row.workspaceId)).flatMap(row => row.sessionIds));
      return deriveFlat(list, orderedFlatSessionIds.filter(id => ids.has(id)), rowState, statuses);
    }, [allWorkspaces, standaloneIds, orderedFlatSessionIds, list, rowState, statuses]);
    const revealChat = revealSessionId && standalone.find(node => node.id === revealSessionId);
    react.useEffect(() => {
      if (revealChat) window.workPaiWorkspacePins?.setSectionExpanded(revealChat.pinned ? 'pinned' : 'recent', true);
      else if (revealGroup) {
        window.workPaiWorkspacePins?.setSectionExpanded(pinnedIds.has(revealGroup) ? 'pinned' : 'projects', true);
      }
    }, [pinnedIds, revealGroup, revealChat]);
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
    'async pinSession(sessionId){await this.workspaces.pinSession(sessionId);',
    `async pinSession(sessionId){await this.workspaces.pinSession(sessionId);
      revealStandaloneSection(this.workspaces, sessionId, 'pinned');`,
  ],
  [
    'async unpinSession(sessionId){await this.workspaces.unpinSession(sessionId)}',
    `async unpinSession(sessionId){await this.workspaces.unpinSession(sessionId);
      revealStandaloneSection(this.workspaces, sessionId, 'recent');}`,
  ],
  [
    'const rowKeys=groups.length===0?[`empty`]:[];',
    "const rowKeys = groups.length === 0 && standalone.length === 0 && rowState.archivedFilter === 'only' ? ['empty'] : [];",
  ],
  // Each temporary chat owns a workspace. Use the native flat order across them,
  // keeping other sessions in that order and project-specific orders independent.
  [
    'const group=groups.find(candidate=>candidate.key===activeDrag.accountKey);',
    `if (activeDrag.accountKey === FLAT_SESSION_ORDER_KEY) {
      const order = sessionDragOrder(orderedFlatSessionIds, standalone, activeDrag, over);
      if (order !== undefined) setSessionOrder(activeDrag.accountKey, order);
      return;
    }
    const group=groups.find(candidate=>candidate.key===activeDrag.accountKey);`,
  ],
  // Share the native drag handlers, including blank-row and pinned-row rules.
  [
    /(const renderGroup=\(group,depth\)=>\{[\s\S]*?sessions\.map\(node=>\{)(const sameGroupDrag=[\s\S]*?;)(?=return\(0,react_jsx_runtime\.jsx\)\(SessionNodeItem,)/u,
    (_, renderGroup, handlers) => `function sessionRowDrag(node, accountKey) {
      ${handlers.replaceAll('group.key', 'accountKey')}
      return dragProps;
    }
    ${renderGroup}const dragProps = sessionRowDrag(node, group.key);`,
  ],
  [
    'const groupRows=rootGroups.map(group=>renderGroup(group,0));',
    `const pinnedGroups = rootGroups.filter(group => pinnedIds.has(group.workspaceId));
    const regularGroups = rootGroups.filter(group => !pinnedIds.has(group.workspaceId));
    function renderChat(node) {
      const expanded = node.pinned ? pinsExpanded : recentExpanded;
      rowKeys.push('session:' + node.id);
      return react.createElement(SessionNodeItem, {
        key: node.id, node, currentId: current, now, onOpen: open, onRenameRequest: onSessionRenameRequest,
        renderSlot, renderFactorySlot, useContextMenu, useContextMenuTarget, home, useSessionAccess, t,
        drag: sessionRowDrag(node, FLAT_SESSION_ORDER_KEY),
        onReveal: expanded && node.id === revealSessionId ? () => onSessionRevealed(node.id) : undefined,
      });
    }
    const newShortcut = shortcuts.find(row => row.id === 'session.new');
    const groupRows = [
      react.createElement('div', {
        key: 'pinned-workspaces', id: 'workpai-pinned-workspaces', role: 'group',
        'aria-label': pinnedLabel, hidden: !pinsExpanded,
      }, pinnedGroups.map(group => renderGroup(group, 0)), standalone.filter(node => node.pinned).map(renderChat)),
      workspaceSectionToggle(workspacePins, 'projects'),
      react.createElement('div', {
        key: 'regular-workspace-rows', id: 'workpai-projects', 'data-workpai-regular-workspaces': '', role: 'group',
        'aria-label': projectsLabel, hidden: !projectsExpanded,
      }, regularGroups.map(group => renderGroup(group, 0))),
      react.createElement('div', { key: 'recent-heading', className: 'workpai-chat-section-heading' },
        workspaceSectionToggle(workspacePins, 'recent'),
        react.createElement(_deepseek_ai_dsh_client_ui_primitives.Tooltip, {
          label: t('actions.newSession'), shortcutKeys: newShortcut?.keys, side: 'bottom', align: 'end', delayMs: 500, portal: true,
        }, react.createElement('button', {
          type: 'button', className: Rows_module_css_default.iconButton,
          'aria-label': t('actions.newSession.aria', { name: recentLabel }), 'aria-keyshortcuts': newShortcut?.aria,
          onClick: () => startSession(),
        }, react.createElement(_deepseek_ai_dsh_client_ui_primitives.IconNewChatOutlineRegular, { size: 14 })))),
      react.createElement('div', {
        key: 'recent-chats', id: 'workpai-recent', role: 'group', 'aria-label': recentLabel, hidden: !recentExpanded,
      }, standalone.filter(node => !node.pinned).map(renderChat)),
      groups.length === 0 && standalone.length === 0 && rowState.archivedFilter === 'only'
        && react.createElement(EmptySessions, { key: 'empty', rowState, onLeaveArchivedOnly, t }),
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
    'workspaceReady,workspacePins,orderedFlatSessionIds,nestWorkspaces:groupBy===`workspace-tree`,',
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
    }, workspaceSectionToggle(workspacePins, 'pinned')), !wide&&`,
  ],
];

const pinsBridge = `
window.workPaiWorkspaceTreeReady = true;
const emptyWorkspacePins = { standaloneIds: new Set(window.workPaiStandaloneIds), recentExpanded: true, recentLabel: 'Temporary chats', chatLabel: 'Temporary chat', ids: new Set(), expanded: true, label: 'Pinned', projectsExpanded: true, projectsLabel: 'Projects', addProjectLabel: 'Add project' };
function workspaceSectionToggle(preferences, section) {
  const pinned = section === 'pinned';
  const expanded = pinned ? preferences.expanded : preferences[section + 'Expanded'];
  const target = pinned ? 'workpai-pinned-workspaces' : 'workpai-' + section;
  return react.createElement('button', {
    key: target + '-toggle', type: 'button', className: 'workpai-workspace-section-toggle',
    'aria-expanded': expanded, 'aria-controls': target,
    onClick: () => window.workPaiWorkspacePins?.setSectionExpanded(section, !expanded),
  }, pinned ? preferences.label : preferences[section + 'Label'], react.createElement('span', { 'aria-hidden': true }));
}
function revealStandaloneSection(workspaces, sessionId, section) {
  const { standaloneIds } = readWorkspacePins();
  if (workspaces.list.getSnapshot().items.some(row => standaloneIds.has(row.workspaceId) && row.sessionIds.includes(sessionId))) {
    window.workPaiWorkspacePins?.setSectionExpanded(section, true);
  }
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
    factory = factory.replace(anchor, typeof replacement === 'function' ? replacement : () => replacement);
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
