window.__ModuleLoader__.load({
  id: 'session-archive',
  factory: require => {
    const { createElement: h, useCallback, useEffect, useMemo, useState, useSyncExternalStore } = require('react');
    const {
      Button, IconArchiveOutlineRegular, IconChevronDownOutlineRegular, IconFolderOpenOutlineRegular,
      IconSearchOutlineRegular, Input, Menu, Modal,
    } = require('@deepseek-ai/dsh-client-ui-primitives');
    const section = { id: 'session-archive', order: 70 };
    const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
    const titleOrder = new Intl.Collator('zh-CN', { numeric: true });
    const archiveApi = '/api/session-archive';
    const sorts = [
      { id: 'archived', label: '最近归档' },
      { id: 'updated', label: '更新时间' },
      { id: 'created', label: '创建时间' },
      { id: 'title', label: '按标题' },
    ];
    const ranges = [
      { id: 'all', label: '全部时间' },
      { id: '7', label: '近 7 天' },
      { id: '30', label: '近 30 天' },
      { id: '90', label: '近 90 天' },
      { id: '365', label: '近一年' },
      { id: 'custom', label: '自定义范围' },
    ];
    const ungrouped = 'ungrouped';
    const projectId = workspace => workspace ? `project:${workspace.workspaceId}` : ungrouped;

    function ArchiveMenu({ label, value, items, onChange, disabled }) {
      const [open, setOpen] = useState(false);
      return h(Menu, {
        open, items, selectedId: value, onClose: () => setOpen(false), portal: true, compact: true,
        className: 'workpai-session-archive-menu',
        onSelect: id => { setOpen(false); onChange(id); },
        anchor: h(Button, {
          className: 'workpai-session-archive-filter', variant: 'outline', size: 'sm', disabled,
          'aria-haspopup': 'menu', 'aria-expanded': open,
          onClick: () => setOpen(previous => !previous),
        }, label, h(IconChevronDownOutlineRegular, { size: 12, 'aria-hidden': true })),
      });
    }

    function useStore(store) {
      const subscribe = useCallback(listener => store.subscribe(listener), [store]);
      const getSnapshot = useCallback(() => store.getSnapshot(), [store]);
      return useSyncExternalStore(subscribe, getSnapshot);
    }

    function useArchiveSearch(query, revision, archiveIds) {
      const [result, setResult] = useState(null);
      useEffect(() => {
        if (!query) return;
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(async () => {
          try {
            const response = await fetch(`${archiveApi}/search?${new URLSearchParams({ q: query })}`, { signal });
            if (!response.ok) throw new Error();
            const { ids, partial } = await response.json();
            if (!signal.aborted) setResult({ query, revision, archiveIds, ids: new Set(ids), partial });
          } catch {
            if (!signal.aborted) setResult({ query, revision, archiveIds, error: true });
          }
        }, 250);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [archiveIds, query, revision]);
      return query && result?.query === query && result.revision === revision && result.archiveIds === archiveIds
        ? result : null;
    }

    function useCreationTimes(enabled, archiveIds) {
      const [metadata, setMetadata] = useState(null);
      useEffect(() => {
        if (!enabled || metadata?.archiveIds === archiveIds) return;
        const controller = new AbortController();
        const { signal } = controller;
        fetch(`${archiveApi}/metadata`, { signal }).then(async response => {
          if (!response.ok) throw new Error();
          const { createdAt } = await response.json();
          if (!signal.aborted) setMetadata({ archiveIds, createdAt });
        }).catch(() => {
          if (!signal.aborted) setMetadata({ archiveIds, error: true });
        });
        return () => controller.abort();
      }, [archiveIds, enabled, metadata]);
      return metadata?.archiveIds === archiveIds ? metadata : null;
    }

    function dateBounds(range, startDate, endDate) {
      if (range === 'all') return [-Infinity, Infinity];
      if (range === 'custom') {
        const start = startDate ? new Date(`${startDate}T00:00:00`) : null;
        const end = endDate ? new Date(`${endDate}T00:00:00`) : null;
        end?.setDate(end.getDate() + 1);
        return [start?.getTime() ?? -Infinity, end?.getTime() ?? Infinity];
      }
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - Number(range) + 1);
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      return [start.getTime(), end.getTime()];
    }

    async function deleteArchivedSession(id) {
      try {
        const response = await fetch(`${archiveApi}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (response.status === 204) return '';
        const failure = await response.json().catch(() => null);
        return typeof failure?.error === 'string' && failure.error ? failure.error : '删除失败，请重试。';
      } catch {
        return '无法连接本地会话服务，请重试。';
      }
    }

    function ArchiveSection({ sessions, workspaces }) {
      const catalog = useStore(sessions.list);
      const workspace = useStore(workspaces.list);
      const [search, setSearch] = useState('');
      const [searchRevision, setSearchRevision] = useState(0);
      const [project, setProject] = useState('all');
      const [sort, setSort] = useState('archived');
      const [range, setRange] = useState('all');
      const [startDate, setStartDate] = useState('');
      const [endDate, setEndDate] = useState('');
      const [checked, setChecked] = useState(() => new Set());
      const [confirmation, setConfirmation] = useState(null);
      const [progress, setProgress] = useState(0);
      const [deleted, setDeleted] = useState(() => new Set());
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [failures, setFailures] = useState([]);
      const query = search.trim();
      const bodySearch = useArchiveSearch(query, searchRevision, workspace.archivedSessionIds);
      const searching = Boolean(query && !bodySearch);
      const metadata = useCreationTimes(sort === 'created', workspace.archivedSessionIds);
      const deleting = progress > 0;
      const loading = workspace.phase === 'pending' || catalog.phase === 'pending';
      const [start, end] = dateBounds(range, startDate, endDate);
      const invalidRange = !(start < end);

      const [workspaceBySession, projectItems] = useMemo(() => {
        const owners = new Map();
        const items = [{ id: 'all', label: '所有项目' }];
        for (const item of workspace.items) {
          for (const id of item.sessionIds) owners.set(id, item);
          items.push({ id: projectId(item), label: item.title });
        }
        items.push({ id: ungrouped, label: '未分组会话' });
        return [owners, items];
      }, [workspace.items]);
      const activeProject = projectItems.some(item => item.id === project) ? project : 'all';
      const rows = useMemo(() => {
        if (invalidRange) return [];
        const matchesTitle = query.toLocaleLowerCase();
        const visible = [];
        for (const id of workspace.archivedSessionIds.toReversed()) {
          if (window.isWorkPaiGlobalRouter?.(id)) continue;
          if (deleted.has(id)) continue;
          const owner = workspaceBySession.get(id);
          if (activeProject !== 'all' && activeProject !== projectId(owner)) continue;
          const entry = catalog.byId[id];
          const title = entry?.displayTitle || id;
          const updatedAt = entry?.updatedAt || 0;
          if ((Number.isFinite(start) || Number.isFinite(end)) && (!updatedAt || updatedAt < start || updatedAt >= end)) continue;
          if (query && !title.toLocaleLowerCase().includes(matchesTitle) && !bodySearch?.ids?.has(id)) continue;
          visible.push({ id, title, entry, owner, updatedAt, createdAt: metadata?.createdAt?.[id] || 0 });
        }
        if (sort === 'updated') visible.sort((a, b) => b.updatedAt - a.updatedAt);
        if (sort === 'created') visible.sort((a, b) => b.createdAt - a.createdAt);
        if (sort === 'title') visible.sort((a, b) => titleOrder.compare(a.title, b.title));
        return visible;
      }, [activeProject, bodySearch, catalog.byId, deleted, end, invalidRange, metadata, query, sort, start, workspace.archivedSessionIds, workspaceBySession]);
      const visibleIds = useMemo(() => new Set(rows.map(row => row.id)), [rows]);
      useEffect(() => {
        if (searching) return;
        setChecked(previous => {
          const visible = new Set([...previous].filter(id => visibleIds.has(id)));
          return visible.size === previous.size ? previous : visible;
        });
      }, [searching, visibleIds]);
      const selectedRows = rows.filter(row => checked.has(row.id));
      const groups = new Map();
      for (const row of rows) {
        const key = projectId(row.owner);
        if (!groups.has(key)) groups.set(key, { title: row.owner?.title ?? '未分组会话', rows: [] });
        groups.get(key).rows.push(row);
      }

      function updateSearch(value) {
        if (value.trim() !== query) {
          setSearchRevision(previous => previous + 1);
          setChecked(new Set());
        }
        setSearch(value);
      }

      function changeFilter(update, value) {
        if (searching) setChecked(new Set());
        update(value);
      }

      function changeCheck(id, value) {
        setChecked(previous => {
          const next = new Set(previous);
          if (value) next.add(id);
          else next.delete(id);
          return next;
        });
      }

      function confirmRows(targets, batch = false) {
        setNotice('');
        setFailures([]);
        setError('');
        setConfirmation({ targets, batch });
      }

      function closeConfirmation() {
        if (deleting) return;
        setConfirmation(null);
        setError('');
      }

      async function deleteSessions() {
        if (!confirmation || deleting) return;
        const { targets, batch } = confirmation;
        const failed = [];
        setError('');
        try {
          for (const [index, { id, title }] of targets.entries()) {
            setProgress(index + 1);
            const archived = workspaces.list.getSnapshot().archivedSessionIds.includes(id);
            const reason = archived ? await deleteArchivedSession(id) : '会话已从归档移出。';
            if (reason) failed.push({ id, title, reason });
            else setDeleted(previous => new Set([...previous, id]));
          }
          if (!batch && failed.length) {
            setError(failed[0].reason);
            return;
          }
          const count = targets.length - failed.length;
          const summary = [];
          if (count) summary.push(`已永久删除 ${count} 条会话`);
          if (failed.length) summary.push(`${failed.length} 条未能删除`);
          setFailures(failed);
          setNotice(batch ? `${summary.join('，')}。` : `已永久删除「${targets[0].title}」。`);
          setConfirmation(null);
        } finally {
          setProgress(0);
        }
      }

      function renderRow(row) {
        const { id, title, entry, updatedAt, createdAt } = row;
        const timestamp = sort === 'created' ? createdAt : updatedAt;
        const date = timestamp ? new Date(timestamp) : null;
        return h('li', { key: id, className: 'workpai-session-archive-row' },
          h('input', {
            type: 'checkbox', className: 'workpai-session-archive-checkbox', 'aria-label': `选择 ${title}`,
            checked: checked.has(id), disabled: deleting || searching,
            onChange: event => changeCheck(id, event.target.checked),
          }),
          h('div', { className: 'workpai-session-archive-details' },
            h('span', { className: 'workpai-session-archive-name' }, title),
            h('div', { className: 'workpai-session-archive-meta' },
              date?.getTime() > 0 && h('time', { dateTime: date.toISOString() },
                `${sort === 'created' ? '创建于' : '更新于'} ${dateFormat.format(date)}`),
              !entry && !loading && h('span', null, '会话详情不可用'),
              entry && sort === 'created' && metadata && !createdAt && h('span', null, '创建时间未知'))),
          h(Button, {
            variant: 'outline', size: 'sm', 'aria-label': `永久删除 ${title}`, disabled: deleting,
            onClick: () => confirmRows([row]),
          }, '永久删除'));
      }

      const filtered = query || activeProject !== 'all' || range !== 'all';
      const emptyMessage = loading ? '正在加载归档会话…' : filtered ? '没有符合条件的会话。' : '暂无已归档的会话。';
      const allSelected = rows.length > 0 && selectedRows.length === rows.length;
      const partiallySelected = selectedRows.length > 0 && !allSelected;
      const confirmationDescription = confirmation?.batch ? `将永久删除选中的 ${confirmation.targets.length} 条会话记录。`
        : confirmation && `将永久删除「${confirmation.targets[0].title}」的会话记录。`;
      return h('section', { className: 'workpai-session-archive', 'aria-labelledby': 'workpai-session-archive-title' },
        h('h2', { id: 'workpai-session-archive-title' }, '归档'),
        h('div', { className: 'workpai-session-archive-tools' },
          h(Input, {
            type: 'search', className: 'workpai-session-archive-search', placeholder: '搜索标题或正文',
            'aria-label': '搜索标题或正文', disabled: deleting, value: search, maxLength: 200,
            icon: h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }),
            onChange: event => updateSearch(event.target.value),
          }),
          h('div', { className: 'workpai-session-archive-filters' },
            h(ArchiveMenu, {
              label: sort === 'archived' ? '全部聊天' : sorts.find(item => item.id === sort).label,
              value: sort, items: sorts, onChange: setSort, disabled: deleting,
            }),
            h(ArchiveMenu, {
              label: projectItems.find(item => item.id === activeProject).label,
              value: activeProject, items: projectItems, onChange: id => changeFilter(setProject, id), disabled: deleting,
            }),
            h(ArchiveMenu, {
              label: range === 'all' ? '时间范围' : ranges.find(item => item.id === range).label,
              value: range, items: ranges, onChange: id => changeFilter(setRange, id), disabled: deleting,
            })),
          range === 'custom' && h('div', { className: 'workpai-session-archive-dates' },
            h('label', null, '起始日期', h('input', {
              type: 'date', value: startDate, disabled: deleting, 'aria-invalid': invalidRange,
              onChange: event => changeFilter(setStartDate, event.target.value),
            })),
            h('label', null, '结束日期', h('input', {
              type: 'date', value: endDate, disabled: deleting, 'aria-invalid': invalidRange,
              onChange: event => changeFilter(setEndDate, event.target.value),
            })))),
        invalidRange && h('p', { className: 'workpai-session-archive-error', role: 'alert' }, '结束日期应等于或晚于起始日期。'),
        h('div', { className: 'workpai-session-archive-selection' },
          h('label', { className: 'workpai-session-archive-select-all' },
            h('input', {
              type: 'checkbox', className: 'workpai-session-archive-checkbox', checked: allSelected,
              disabled: !rows.length || searching || deleting,
              ref: input => { if (input) input.indeterminate = partiallySelected; },
              onChange: event => setChecked(event.target.checked ? new Set(visibleIds) : new Set()),
            }), '全选当前结果'),
          h('span', { role: 'status' }, `已选 ${selectedRows.length} 条`),
          selectedRows.length > 0 && h(Button, {
            size: 'sm', variant: 'primary', className: 'workpai-session-archive-bulk-delete workpai-session-archive-danger',
            disabled: searching || deleting,
            onClick: () => confirmRows(selectedRows, true),
          }, '批量永久删除')),
        searching && h('p', { className: 'workpai-session-archive-empty', role: 'status' }, '正在搜索会话正文…'),
        (bodySearch?.partial || bodySearch?.error) && h('p', { className: 'workpai-session-archive-empty', role: 'status' },
          bodySearch.error ? '正文搜索暂不可用，当前显示标题匹配。' : '部分会话正文未能检索，仍显示标题匹配及已找到的正文匹配。'),
        sort === 'created' && !metadata && h('p', { className: 'workpai-session-archive-empty', role: 'status' },
          '正在读取会话创建时间…'),
        sort === 'created' && metadata?.error && h('p', { className: 'workpai-session-archive-empty', role: 'status' },
          '创建时间暂不可用，当前按最近归档排序。'),
        h('p', { className: 'workpai-session-archive-notice', role: 'status' }, notice),
        failures.length > 0 && h('ul', { className: 'workpai-session-archive-failures', 'aria-label': '未能删除的会话' },
          failures.map(({ id, title, reason }) => h('li', { key: id }, `「${title}」${reason}`))),
        workspace.state === 'error' && h('p', { className: 'workpai-session-archive-error', role: 'alert' },
          '无法更新归档列表。'),
        rows.length > 0 ? h('div', { className: 'workpai-session-archive-groups', role: 'group', 'aria-label': '已归档会话' },
          [...groups].map(([id, group]) => h('details', { key: id, open: true, className: 'workpai-session-archive-group' },
            h('summary', null,
              h(IconChevronDownOutlineRegular, { size: 14, className: 'workpai-session-archive-chevron', 'aria-hidden': true }),
              h(IconFolderOpenOutlineRegular, { size: 16, className: 'workpai-session-archive-folder', 'aria-hidden': true }),
              h('span', null, group.title),
              h('small', null, `${group.rows.length} 条`)),
            h('ul', { className: 'workpai-session-archive-list', 'aria-label': group.title }, group.rows.map(renderRow)))))
          : !searching && !invalidRange && workspace.state !== 'error'
            && h('p', { className: 'workpai-session-archive-empty', role: 'status' }, emptyMessage),
        h(Modal, {
          open: confirmation !== null,
          tone: 'warning',
          title: confirmation?.batch ? '批量永久删除会话？' : '永久删除会话？',
          description: confirmationDescription ? `${confirmationDescription}该会话的子会话及关联的执行记录会一并删除。此操作无法撤销。工作区文件和共享附件会保留。` : '',
          closeLabel: '关闭',
          onClose: closeConfirmation,
          footer: h('div', { className: 'workpai-session-archive-confirm-actions' },
            h(Button, { variant: 'outline', 'data-modal-autofocus': '', disabled: deleting, onClick: closeConfirmation }, '取消'),
            h(Button, {
              variant: 'primary', className: confirmation?.batch ? 'workpai-session-archive-danger' : undefined,
              disabled: deleting, onClick: deleteSessions,
            }, '永久删除')),
        }, deleting && h('p', { role: 'status' }, `正在删除 ${progress} / ${confirmation.targets.length}…`),
        error && h('p', { className: 'workpai-session-archive-error', role: 'alert' }, error)));
    }

    return {
      inject: ['slots', 'sessions', 'workspaces'],
      apply(ctx) {
        const stopSection = ctx.slots.inject('settings.section', () => ctx.slots.register({
          ...section,
          name: 'settings.section',
          label: () => '归档',
          inject: () => ({ sessions: ctx.sessions, workspaces: ctx.workspaces }),
        }, ArchiveSection));
        const stopIcon = ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          ...section,
          name: 'settings.section.icon',
        }, ({ size }) => h(IconArchiveOutlineRegular, { size, 'aria-hidden': true })));

        return () => {
          stopIcon();
          stopSection();
        };
      },
    };
  },
});
