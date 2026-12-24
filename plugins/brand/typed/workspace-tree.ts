import { readFileSync } from 'node:fs';
import { NativeDirectoryFlow } from './project-dialog.js';

type Replacements = [string | RegExp, string | ((...args: string[]) => string)][];
interface ClientAdapter {
  adaptClientModule(source: string, name: string, adapt: (source: string) => string, config: { optional: boolean }): string;
  replaceClientAnchors(source: string, changes: Replacements, label: string): string;
}

const projectDialog = NativeDirectoryFlow.toString();
let glassTabsBundle: string | undefined;

// DSH exposes workspace menu contributions, but the grouped tree
// has no row-layout slot. Adapt the published tree without replacing its rows
// or writing into node_modules. Recheck these anchors when upgrading DSH.
const changes: Replacements = [
  // The column owns visibility. Old saved filters must not hide active conversations.
  ['const archivedFilter=useStore(s=>s.archivedFilter??`default`);',
    "const archivedFilter = workspacePins.activeColumn === 'archive' ? 'only' : 'default';"],
  // The view menu controls the tab, independently of the active column's session filter.
  ['"filterBy.label":`筛选会话`', '"filterBy.label":`归档会话`'],
  ['"filterBy.label":`Filter sessions`', '"filterBy.label":`Archived chats`'],
  ['"viewOptions.showArchived":`全部对话（显示已归档）`', '"viewOptions.showArchived":`显示已归档`'],
  ['"viewOptions.showArchived":`All conversations (show archived)`', '"viewOptions.showArchived":`Show archived`'],
  ['(ViewOptionsMenu,{groupBy,orderBy,archivedFilter,', '(ViewOptionsMenu,{groupBy,orderBy,workspacePins,archiveSort,setArchiveSort,'],
  ['onArchivedFilterPick:actions.setArchivedFilter,t}', 't}'],
  ['function ViewOptionsMenu({groupBy,orderBy,archivedFilter,onGroupPick,onOrderPick,onArchivedFilterPick,t})',
    'function ViewOptionsMenu({groupBy,orderBy,workspacePins,archiveSort,setArchiveSort,onGroupPick,onOrderPick,t})'],
  [/items:\[(\{type:`label`,id:`group-by`.*?\{type:`separator`,id:`archived-filter-separator`\}),/u,
    (_, sorting) => `items:[...(workspacePins.activeColumn === 'archive' ? [
      { type: 'label', id: 'order-by', text: t('orderBy.label') },
      ...(window.workPaiArchive?.sorts ?? []), { type: 'separator', id: 'archived-filter-separator' },
    ] : [${sorting}]),`],
  [/IconQueueOutlineRegular,\{\}\)\},\{id:`only-archived`.*?\],selectedIds:\[groupBy,orderBy,.*?\],onSelect:selectOption/u,
    `IconArchiveCheckOutlineRegular,{})}],
      selectedIds: [groupBy, workspacePins.activeColumn === 'archive' ? archiveSort : orderBy, workspacePins.archiveVisible ? 'show-archived' : 'hide-archived'],onSelect:selectOption`],
  ['[onArchivedFilterPick,onGroupPick,onOrderPick]', '[workspacePins.activeColumn,setArchiveSort,onGroupPick,onOrderPick]'],
  ['else if(id===`manual`||id===`updated`)onOrderPick(id);',
    `else if (workspacePins.activeColumn === 'archive' && window.workPaiArchive?.sorts.some(item => item.id === id)) setArchiveSort(id);
    else if (id === 'manual' || id === 'updated') onOrderPick(id);`],
  [/else if\(id===`hide-archived`\)onArchivedFilterPick.*?onArchivedFilterPick\(`only`\);/u,
    "else if (id === 'hide-archived' || id === 'show-archived') window.workPaiWorkspacePins?.setArchiveVisible(id === 'show-archived');"],
  ['showArchived:()=>{viewInstance.actions.setArchivedFilter(`show`)}',
    "showArchived:()=>window.workPaiWorkspacePins?.setActiveColumn('archive')"],
  ['在侧栏筛选“全部对话（显示已归档）”中恢复会话', '在侧栏「归档」中取消归档'],
  ['the “All conversations (show archived)” filter in the sidebar', 'Archive in the sidebar'],
  ['筛选已归档会话', '查看归档'],
  ['const guardedOpen=(0,react.useCallback)(sessionId=>{if(archivedSessionIds.includes(sessionId)){notifyArchivedNotOpenable();return}open(sessionId)},[archivedSessionIds,notifyArchivedNotOpenable,open]);',
    'const guardedOpen = open;'],
  ['row.archived?t(`toast.archivedNotOpenable`)', 'row.archived?t(`row.archived`)'],
  ['result.archived?t(`toast.archivedNotOpenable`)', 'result.archived?t(`row.archived`)'],
  ['if(!useSessionAccess(sessionId,archived?`workspace/unarchiveSession`:`workspace/archiveSession`))return null;',
    'if(!useSessionAccess(sessionId,archived?`workspace/unarchiveSession`:`workspace/archiveSession`)||archived)return null;'],
  [/result\.archived&&canUnarchive&&.*?IconUnarchiveOutlineRegular,\{size:14\}\)\}\)\}\)\}\)/u, 'null'],
  ['copyId(target.sessionId,true)', 'copyId(target.sessionId,!archived(target))'],
  ['const renamable=useSessionAccess(node.id,`session/rename`);',
    'const renamable=useSessionAccess(node.id,`session/rename`) && !row.archived;'],
  ['target=>allowed(target,`session/rename`)?', 'target=>!archived(target)&&allowed(target,`session/rename`)?'],
  // An explicit archive preview survives feed updates. Archiving a live chat still closes it.
  ['this.mainReference=reference;this.recentViews.show(reference.sessionId);',
    `this.mainReference = reference;
    this.archivePreview = this.workspaces.list.getSnapshot().archivedSessionIds.includes(reference.sessionId);
    this.recentViews.show(reference.sessionId);`],
  ['clearArchivedCurrent(){const current=this.mainReference?.sessionId;',
    `closeArchivePreview(id) {
      if (this.mainReference?.sessionId === id && this.workspaces.list.getSnapshot().archivedSessionIds.includes(id)) this.clearMain();
    }
    clearArchivedCurrent(){const current=this.mainReference?.sessionId;
    if (this.archivePreview) {
      this.archivePreview = this.workspaces.list.getSnapshot().archivedSessionIds.includes(current);
      return false;
    }`],
  ['async unarchiveSession(sessionId){await this.workspaces.unarchiveSession(sessionId)}',
    `async unarchiveSession(sessionId) {
      await this.workspaces.unarchiveSession(sessionId);
      const preferences = readWorkspacePins();
      if (preferences.activeColumn !== 'archive') return;
      const owner = owningGroupKey(this.workspaces.list.getSnapshot().items, sessionId);
      window.workPaiWorkspacePins?.setActiveColumn(preferences.standaloneIds.has(owner) ? 'chats' : 'projects');
      this.openSession(sessionId);
    }`],
  // DSH prunes view state for removed workspaces. Keep archive groups in their own namespace.
  ['actions.retainAccountKeys([``,FLAT_SESSION_ORDER_KEY,...workspaces.map(workspace=>workspace.workspaceId)])',
    `actions.retainAccountKeys(['', FLAT_SESSION_ORDER_KEY, 'archive:chats', 'archive:ungrouped',
      ...workspaces.flatMap(({ workspaceId }) => [workspaceId, 'archive:project:' + workspaceId])])`],
  // Archive search, filters and bulk selection operate on the same complete set of rows.
  ['if(normalizedQuery===``){setRemoteSearch(', "if(normalizedQuery === '' || archivedFilter === 'only'){setRemoteSearch("],
  ['[normalizedQuery,searchSessions]);','[normalizedQuery,searchSessions,archivedFilter]);'],
  ['children:wide&&(normalizedQuery!==``?', "children:wide&&(normalizedQuery !== '' && archivedFilter !== 'only' ?"],
  [
    'const workspaces=workspaceSnapshot.items;',
    `const { standaloneIds } = react.useSyncExternalStore(subscribeWorkspacePins, readWorkspacePins);
    const workspaces = react.useMemo(() => workspaceSnapshot.items.filter(row => !standaloneIds.has(row.workspaceId)),
      [workspaceSnapshot.items, standaloneIds]);`,
  ],
  [
    'storedWorkspaces.map(workspace=>({...workspace,title:workspaceDisplayTitle(workspace.title,defaultWorkspaceName)})),[storedWorkspaces,defaultWorkspaceName]',
    `storedWorkspaces.map(workspace => ({ ...workspace, title: workspacePins.standaloneIds.has(workspace.workspaceId)
        ? workspacePins.chatsLabel : workspaceDisplayTitle(workspace.title, defaultWorkspaceName) })),
      [storedWorkspaces, defaultWorkspaceName, workspacePins.standaloneIds, workspacePins.chatsLabel]`,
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
    'function SessionTree({list,useSessionStatus,startSession,open,workspaces,ungroupedSessionIds,rowState,',
    'function SessionTree({list,useSessionStatus,startSession,open,workspaces:allWorkspaces,ungroupedSessionIds,rowState:baseRowState,',
  ],
  ['将把“{name}”从工作区列表中移除。文件夹与会话记录会保留，其会话将显示在“未分组”下。',
    '将移除“{name}”，并删除项目助手的对话记录。项目文件夹和项目会话记录会保留，仍可搜索到这些会话。'],
  ['This removes “{name}” from the workspace list. The folder and session logs will be kept. Its sessions will appear under Ungrouped.',
    'This removes “{name}” and deletes its project assistant chat. The project folder is kept, and its project conversations remain searchable.'],
  ['label:t(`workspace.add`),shortcutKeys:addShortcut?.keys', 'label:workspacePins.addProjectLabel,shortcutKeys:addShortcut?.keys'],
  ['"aria-label":t(`workspace.add`),"aria-keyshortcuts":addShortcut?.aria',
    '"aria-label":workspacePins.addProjectLabel,"aria-keyshortcuts":addShortcut?.aria'],
  [
    '{id:`flat`,label:t(`groupBy.flat`),icon:(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.IconFlatListOutlineRegular,{})},',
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
    /const closeModal=\(0,react\.useCallback\)\(\(\)=>\{setErrorOpen\(false\);setModalError\(null\)\},\[\]\);const adoptDirectory=.*?(?=const listSettled=addOnly)/u,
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
    /renderDirectoryFlow\(flowOwner\),\(0,react_jsx_runtime\.jsx\)\(_deepseek_ai_dsh_client_ui_primitives_client\.Modal,\{open:errorOpen.*?children:modalError\}\)\}\)(?=\]\}\)\}function surfaceFlow)/u,
    'renderDirectoryFlow(flowOwner)',
  ],
  [
    'function sessionVisible(session,current,archived,archivedFilter){',
    `function sessionVisible(session,current,archived,archivedFilter){
      if(window.isWorkPaiGlobalRouter?.(session.id)||/^workpai-(?:standard-executor|worker|claude|task-question)-/u.test(session.id))return false;`,
  ],
  [
    'register(`fork`,300,[`session/fork`],target=>allowed(target,`session/fork`)?[{id:`fork`,label:t(`menu.fork`),icon:{key:`workspace.fork`},commandId:`session.fork`,run:()=>{actions.forkSession(target.sessionId)}}]:[]);',
    'register(`fork`,300,[`session/fork`],(target,signal)=>!archived(target)&&allowed(target,`session/fork`)?(window.workPaiChatBranchMenu?.(target,signal)??[{id:`fork`,label:t(`menu.fork`),icon:{key:`workspace.fork`},commandId:`session.fork`,run:()=>{actions.forkSession(target.sessionId)}}]):[]);',
  ],
  [
    'async forkSession(sessionId,onCreated,options){return this.sessions.fork(',
    'async forkSession(sessionId,onCreated,options){const branch=window.workPaiCreateChatBranch?.(sessionId);if(branch){const id=await branch;onCreated?.(id);return id}return this.sessions.fork(',
  ],
  [
    'onSessionRevealed,shortcuts}){const panelActive=',
    `onSessionRevealed,shortcuts,workspacePins,orderedFlatSessionIds,archiveQuery,archiveSort,openSearchResult}){
      const { activeColumn, standaloneIds, favoriteProjects, favoriteSessions } = workspacePins;
      const favorites = activeColumn === 'favorites';
      const rowState = react.useMemo(() => favorites
        ? { ...baseRowState, pinnedSessionIds: [...workspacePins.favoriteSessionPins] }
        : baseRowState, [baseRowState, favorites, workspacePins.favoriteSessionPins]);
      const pinnedIds = favorites ? workspacePins.favoriteProjectPins : workspacePins.ids;
      const workspaces = react.useMemo(() => {
        if (activeColumn === 'chats' || activeColumn === 'archive') return [];
        return allWorkspaces.filter(row => !standaloneIds.has(row.workspaceId)
          && (!favorites || favoriteProjects.has(row.workspaceId)));
      }, [allWorkspaces, standaloneIds, activeColumn, favorites, favoriteProjects]);
      const panelActive=`,
  ],
  [
    'const[storedWatermarks,setStoredWatermarks]',
    `const standalone = react.useMemo(() => {
      if (activeColumn === 'projects' || activeColumn === 'archive') return [];
      const chatIds = new Set(allWorkspaces
        .filter(row => standaloneIds.has(row.workspaceId)).flatMap(row => row.sessionIds));
      const ids = favorites ? chatIds.intersection(favoriteSessions) : chatIds;
      return deriveFlat(list, orderedFlatSessionIds.filter(id => ids.has(id)), rowState, statuses);
    }, [activeColumn, favorites, favoriteSessions, allWorkspaces, standaloneIds, orderedFlatSessionIds, list, rowState, statuses]);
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
    'const siblings=workspaces.filter(workspace=>parents.get(workspace.workspaceId)===owner);',
    `const siblings = workspaces.filter(workspace => parents.get(workspace.workspaceId) === owner
      && pinnedIds.has(workspace.workspaceId) === pinnedIds.has(activeDrag.workspaceId));`,
  ],
  [
    'const workspaceDropAtListStart=rootGroups[0]?.workspaceId!==void 0&&workspaceDrag?.over?.id===rootGroups[0].workspaceId&&workspaceDrag.over.half===`before`;',
    'const workspaceDropAtListStart = false;',
  ],
  [
    'const rowKeys=groups.length===0?[`empty`]:[];',
    `if (activeColumn === 'archive' && window.workPaiArchive) {
      return react.createElement(window.workPaiArchive.List, {
        groups: archiveGroups(list, allWorkspaces, workspacePins, rowState, statuses, t),
        archiveIds: rowState.archivedSessionIds, sort: archiveSort, query: archiveQuery,
        ready: workspaceReady && list.phase === 'ready', renderRows,
      });
    }
    return renderRows();
    function renderRows(archive) {
    const rowKeys = [];`,
  ],
  [
    'resetKey:JSON.stringify([animationResetKey,watermarkMotionKey])',
    'resetKey:JSON.stringify([animationResetKey,watermarkMotionKey,activeColumn])',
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
    `function renderChat(node) {
      rowKeys.push('session:' + node.id);
      if (archive?.selectRow) return archive.selectRow(node);
      return react.createElement(SessionNodeItem, {
        key: node.id, node, currentId: current, now, onOpen: archiveQuery ? openSearchResult : open, onRenameRequest: onSessionRenameRequest,
        renderSlot, renderFactorySlot, useContextMenu, useContextMenuOpener, home, useSessionAccess, t,
        drag: sessionRowDrag(node, FLAT_SESSION_ORDER_KEY),
        onReveal: node.id === revealSessionId ? () => onSessionRevealed(node.id) : undefined,
      });
    }
    const groupRows = [];
    if (archive) {
      for (const group of archive.groups) {
        const key = 'archive:' + group.key;
        const expanded = archive.expanded(key, groupExpansion[key] ?? true);
        const toggle = () => archive.toggle(key, !expanded, setGroupExpanded);
        if (group.workspaceId !== undefined) {
          // Reuse the folder row without a path or create action. Archive expansion is independent.
          rowKeys.push('workspace:' + key);
          groupRows.push(react.createElement('div', { key, className: WorkspaceBrowser_module_css_default.groupSection },
            react.createElement(ProjectRow, {
              group: { key, workspaceId: group.workspaceId, label: group.title, expanded,
                containsCurrent: group.nodes.some(node => node.id === current) },
              renderFactorySlot, useContextMenu, useContextMenuOpener, t, actions: { reorder: false },
              onToggle: toggle,
            }), expanded && group.nodes.map(renderChat)));
          continue;
        }
        rowKeys.push(key);
        groupRows.push(react.createElement('details', { key, 'data-row-key': key, open: expanded, className: 'workpai-archive-group' },
          react.createElement('summary', { onClick(event) { event.preventDefault(); toggle(); } },
            react.createElement(_deepseek_ai_dsh_client_ui_primitives_client.IconChevronDownOutlineRegular, { size: 14, 'aria-hidden': true }),
            react.createElement('span', null, group.title)), expanded && group.nodes.map(renderChat)));
      }
    }
    for (const pinned of [true, false]) {
      for (const group of rootGroups) {
        if (pinnedIds.has(group.workspaceId) === pinned) groupRows.push(renderGroup(group, 0));
      }
      for (const node of standalone) {
        if (node.pinned === pinned) groupRows.push(renderChat(node));
      }
    }
    if (groupRows.length === 0 && workspaceReady && list.phase === 'ready') {
      rowKeys.push('empty');
      groupRows.push(react.createElement('div', {
        key: 'empty', 'data-row-key': 'empty', className: 'workpai-sidebar-empty', role: 'status',
      }, archive?.emptyLabel ?? workspacePins.emptyLabels[activeColumn]));
    }`,
  ],
  [
    'children:[groups.length===0&&(0,react_jsx_runtime.jsx)(EmptySessions,{rowState,onLeaveArchivedOnly,t}),groupRows]',
    'children:groupRows',
  ],
  [
    '}function FlatList({list,sessionIds,rowState,',
    '}}function FlatList({list,sessionIds,rowState,',
  ],
  [
    'const home=useHostInfo(info=>info.home);const shortcuts=',
    `const workspacePins = react.useSyncExternalStore(subscribeWorkspacePins, readWorkspacePins);
    const [archiveSort, setArchiveSort] = react.useState('archived');
    const home=useHostInfo(info=>info.home);const shortcuts=`,
  ],
  [
    'workspaceReady,nestWorkspaces:groupBy===`workspace-tree`,',
    'workspaceReady,workspacePins,orderedFlatSessionIds,archiveQuery:normalizedQuery,archiveSort,openSearchResult,nestWorkspaces:groupBy===`workspace-tree`,',
  ],
  [
    'children:groupBy===`flat`?t(`section.sessions`):t(`section.workspaces`)}),wide&&',
    'children:normalizedQuery!==``?t(`section.sessions`):null}),wide&&',
  ],
  [
    'onPick:pickWorkspace,onClose:closePicker})]}),!wide&&',
    `onPick:pickWorkspace,onClose:closePicker})]}),
    wide && normalizedQuery === '' && react.createElement(WorkspaceColumnTabs, { preferences: workspacePins }), !wide&&`,
  ],
  [
    'directoryFlowAvailable&&(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip,{label:workspacePins.addProjectLabel',
    `wide && workspacePins.activeColumn === 'chats' && !wsPickerOpen
      ? newTemporaryChat(shortcuts, startSession, t)
      : workspacePins.activeColumn !== 'archive' && directoryFlowAvailable&&(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip,{label:workspacePins.addProjectLabel`,
  ],
  [
    'closeAddWorkspace();startSession(workspaceId,{clearPreviousDraft:false})',
    "closeAddWorkspace();window.workPaiWorkspacePins?.setActiveColumn('projects');startSession(workspaceId,{clearPreviousDraft:false})",
  ],
  [
    '[archivedSessionIds,changeSearchExpanded,notifyArchivedNotOpenable,open]',
    '[actions,archivedSessionIds,changeSearchExpanded,open,workspaces,workspacePins.standaloneIds]',
  ],
  [
    'if(archivedSessionIds.includes(sessionId)){notifyArchivedNotOpenable();return}setRevealSessionId(sessionId);setQuery(``);',
    `const owner = owningGroupKey(workspaces, sessionId);
    const chat = workspacePins.standaloneIds.has(owner);
    if (archivedSessionIds.includes(sessionId)) {
      const group = chat ? 'chats' : owner ? 'project:' + owner : 'ungrouped';
      actions.setGroupExpanded('archive:' + group, true);
    } else {
      window.workPaiWorkspacePins?.setActiveColumn(chat ? 'chats' : 'projects');
    }
    setRevealSessionId(sessionId);setQuery('');`,
  ],
  // Favorites have independent pins. Both the row action and context menu use the same source.
  [
    'const pinned=ctx.workspaces.list.getSnapshot().pinnedSessionIds.includes(target.sessionId);',
    'const pinned=workspaceSessionPinned(readWorkspacePins(), target.sessionId, ctx.workspaces.list.getSnapshot().pinnedSessionIds.includes(target.sessionId));',
  ],
  [
    'const pinned=usePinned(set=>set.has(sessionId));',
    `const preferences = react.useSyncExternalStore(subscribeWorkspacePins, readWorkspacePins);
    const pinned = workspaceSessionPinned(preferences, sessionId, usePinned(set => set.has(sessionId)));`,
  ],
  [
    'async pinSession(sessionId){await this.workspaces.pinSession(sessionId);',
    'async pinSession(sessionId){if (window.workPaiWorkspacePins?.pinFavorite(sessionId, true)) return; await this.workspaces.pinSession(sessionId);',
  ],
  [
    'async unpinSession(sessionId){await this.workspaces.unpinSession(sessionId)}',
    'async unpinSession(sessionId){if (window.workPaiWorkspacePins?.pinFavorite(sessionId, false)) return; await this.workspaces.unpinSession(sessionId)}',
  ],
];

const pinsBridge = `
window.workPaiWorkspaceTreeReady = true;
window.workPaiGlass = WorkPaiGlassTabs;
const emptyWorkspacePins = {
  standaloneIds: new Set(window.workPaiStandaloneIds), ids: new Set(), activeColumn: 'projects', archiveVisible: true,
  favoriteProjects: new Set(), favoriteSessions: new Set(), favoriteProjectPins: new Set(), favoriteSessionPins: new Set(),
  favoritesLabel: 'Favorites', projectsLabel: 'Projects', chatsLabel: 'Chats', archiveLabel: 'Archive', ungroupedLabel: 'Ungrouped chats', columnsLabel: 'Workspace sections',
  emptyLabels: {}, addProjectLabel: 'Add project',
};
function workspaceSessionPinned(preferences, id, pinned) {
  return preferences.activeColumn === 'favorites' ? preferences.favoriteSessionPins.has(id) : pinned;
}
// The lens caches its selected text color. Remeasure it after an app or system theme switch.
function subscribeSidebarTheme(notify) {
  const observer = new MutationObserver(notify);
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] });
  return () => observer.disconnect();
}
// An empty DSH shell can still have a saved Claude transcript. Keep the live draft state untouched.
function archiveCatalog(list, ids) {
  const byId = { ...list.byId };
  for (const id of ids) {
    const row = byId[id];
    if (row?.blank) byId[id] = { ...row, blank: false, title: row.title || row.displayTitle };
  }
  return { ...list, byId };
}
function archiveGroups(list, workspaces, preferences, rowState, statuses, t) {
  const chats = { title: preferences.chatsLabel };
  const ungrouped = { title: preferences.ungroupedLabel };
  const owners = new Map();
  for (const workspace of workspaces) {
    const owner = preferences.standaloneIds.has(workspace.workspaceId) ? chats : workspace;
    for (const id of workspace.sessionIds) owners.set(id, owner);
  }
  const groups = new Map();
  const ids = rowState.archivedSessionIds.toReversed();
  for (const node of deriveFlat(archiveCatalog(list, ids), ids, rowState, statuses)) {
    const owner = owners.get(node.id) ?? ungrouped;
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push({ ...node, title: node.title || list.byId[node.id]?.displayTitle || displayTitle(node, t) });
  }
  return [...groups].map(([owner, nodes]) => ({
    key: owner === chats ? 'chats' : owner === ungrouped ? 'ungrouped' : 'project:' + owner.workspaceId,
    workspaceId: owner.workspaceId, title: owner.title, nodes,
  }));
}
function WorkspaceColumnTabs({ preferences }) {
  const dark = react.useSyncExternalStore(subscribeSidebarTheme, () => document.body.hasAttribute('data-ds-dark-theme'));
  return react.createElement(WorkPaiGlassTabs.GlassTabs, {
    key: dark + ':' + preferences.archiveVisible, 'aria-label': preferences.columnsLabel,
    value: preferences.activeColumn,
    onValueChange: value => window.workPaiWorkspacePins?.setActiveColumn(value),
    className: 'workpai-sidebar-tabs',
    options: [
      { value: 'favorites', label: preferences.favoritesLabel },
      { value: 'projects', label: preferences.projectsLabel },
      { value: 'chats', label: preferences.chatsLabel },
      ...(preferences.archiveVisible ? [{ value: 'archive', label: preferences.archiveLabel }] : []),
    ],
  });
}
function newTemporaryChat(shortcuts, startSession, t) {
  const shortcut = shortcuts.find(row => row.id === 'session.new');
  return react.createElement(_deepseek_ai_dsh_client_ui_primitives_client.Tooltip, {
    label: t('actions.newSession'), shortcutKeys: shortcut?.keys, side: 'bottom', delayMs: 500, portal: true,
  }, react.createElement('button', {
    type: 'button', className: WorkspaceBrowser_module_css_default.iconButton,
    'aria-label': t('actions.newSession'), 'aria-keyshortcuts': shortcut?.aria, onClick: () => startSession(),
  }, react.createElement(_deepseek_ai_dsh_client_ui_primitives_client.IconNewChatOutlineRegular, { size: 16 })));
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

export function workspaceAdapters({ adaptClientModule, replaceClientAnchors }: ClientAdapter) {
  return { withPinnedWorkspaceTree, withProjectDialog };

  function withPinnedWorkspaceTree(source: string) {
    const adapted = adaptClientModule(source, '@deepseek-ai/dsh-client-ui-workspace', module => {
      const factory = replaceClientAnchors(module, changes, 'DSH workspace tree anchor changed');
      glassTabsBundle ??= readFileSync(new URL('../glass-tabs.bundle.js', import.meta.url), 'utf8');
      return factory.replace('function SessionTree(', () => `${glassTabsBundle}\n${pinsBridge}\nfunction SessionTree(`);
    }, { optional: true });
    // The upstream source map no longer matches this combined response.
    return adapted === source ? source : adapted.replace(/^\/\/# sourceMappingURL=.*$/mu, '');
  }

  // The web host's auto picker normally wires these slots to a provider. Electron
  // always uses the native provider, with the same access gate for all three slots.
  function withProjectDialog(source: string) {
    const adapted = adaptClientModule(source, '@deepseek-ai/dsh-client-ui-directory-picker-native', module =>
      replaceClientAnchors(module, [
        [/function NativeDirectoryFlow\(props\).*?(?=const inject=)/u, projectDialog],
        ['const inject=[`slots`,`uiWorkspace`,`remoteAccess`];', 'const inject=[`slots`,`uiWorkspace`,`remoteAccess`,`locale`];'],
        ['const injected=()=>({pick});', 'const injected=()=>({pick,text:(zh,en)=>ctx.locale.resolveText({zh,en})});'],
        ['()=>ctx.slots.registerFactory({name:`directory.browser.native`,scope:`root`,inject:injected},NativeDirectoryFlow)',
          `function* registerProjectDialog() {
            yield ctx.slots.registerFactory({ name: 'directory.browser.native', scope: 'root', inject: injected }, NativeDirectoryFlow);
            function ProjectDialogOutlet({ renderFactorySlot, open, busy, onPicked, onCancel }) {
              return renderFactorySlot('directory.browser.native', { open, busy, onPicked, onCancel }, { fallback: null });
            }
            for (const name of ['conversation.hero.workspace.directoryFlow', 'sidebar.workspaces.directoryFlow', 'workspace.picker.directoryFlow']) {
              yield ctx.slots.inject(name, () => ctx.slots.register({ name }, ProjectDialogOutlet));
            }
          }`],
      ], 'DSH native directory picker anchors changed'), { optional: true });
    return adapted === source ? source : adapted.replace(/^\/\/# sourceMappingURL=.*$/mu, '');
  }
}
