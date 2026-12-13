window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.project-tasks.js',
  factory: require => {
    const { createElement: h, Fragment, useEffect, useRef, useState, useSyncExternalStore } = require('react');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    const { Button, IconFolderOpenOutlineRegular, IconPlusOutlineRegular, IconSearchOutlineRegular, Modal, Switch, Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives');

    const statuses = { pending: '待开始', in_progress: '进行中', in_review: '待验收', paused: '已暂停', blocked: '受阻',
      completed: '已完成', cancelled: '已取消', superseded: '已被替代' };
    const priorities = { high: '高', medium: '中', low: '低' };
    const schedules = { now: '现在', next: '下一批', later: '以后', deferred: '暂不做' };
    const summaryStatuses = ['pending', 'in_progress', 'in_review', 'paused', 'blocked', 'completed'];
    const artifactKinds = { file: '项目文件', link: '网页链接', git: 'Git 提交' };
    const artifactFields = { file: 'path', link: 'url', git: 'hash' };
    const columns = ['分组', '事项', '状态', '优先级', '当前进展', '下一步', '执行者', '计划完成', '实际完成', '关联产物', '备注'];
    const formatDateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
    const projectRecordLabel = '项目记录';
    const pageSize = 50;
    const stores = new Map();

    function getStore(workspaceId) {
      if (!stores.has(workspaceId)) stores.set(workspaceId, createSnapshotStore({}));
      return stores.get(workspaceId);
    }
    function publishStatus(store, { enabled, revision }) {
      const before = store.getSnapshot();
      if ((before.revision ?? -1) <= revision && (before.enabled !== enabled || before.revision !== revision)) {
        store.set({ enabled, revision });
      }
    }
    async function command(sessionId, action, fields, signal) {
      const response = await fetch('/api/workpai-project-tasks/command', {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'content-type': 'application/json', 'x-workpai-project-tasks': '1' },
        body: JSON.stringify({ sessionId, action, ...fields }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(result?.error || '暂时无法访问项目任务。');
      return result;
    }

    function ProjectManagementToggle({ sessionId, workspaceId }) {
      const store = getStore(workspaceId);
      const status = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [confirm, setConfirm] = useState(null);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        void command(sessionId, 'status', undefined, controller.signal).then(result => {
          if (!controller.signal.aborted) publishStatus(store, result);
        }).catch(error => {
          if (!controller.signal.aborted) setError(error.message);
        });
        return () => controller.abort();
      }, [sessionId, store]);
      async function save() {
        setSaving(true);
        setError('');
        try {
          publishStatus(store, await command(sessionId, 'configure', { enabled: confirm }));
          setConfirm(null);
        } catch (reason) { setError(reason.message); }
        finally { setSaving(false); }
      }
      const action = confirm ? '开启' : '关闭';
      return h('div', { className: 'workpai-memory-toggle' },
        h('div', { className: 'workpai-memory-toggle-group' },
          h('span', { 'aria-hidden': true }, projectRecordLabel),
          h(Switch, { label: projectRecordLabel, checked: status.enabled ?? false, disabled: status.enabled === undefined || saving,
            onChange: () => { setError(''); setConfirm(!status.enabled); } })),
        confirm === null && error && h('span', { role: 'alert' }, error),
        confirm !== null && h(Modal, {
          open: true, className: 'workpai-glass-dialog', title: action + projectRecordLabel + '？', closeLabel: '取消', onClose: () => { if (!saving) setConfirm(null); },
          description: confirm ? '从下一轮对话起，Worker 会随项目进展持续更新共用任务看板。点击会话顶部的「任务」，即可查看事项状态和下一步。'
            : '关闭后，Worker 将停止更新任务。你仍可在会话顶部的「任务」中查看进度和手动编辑。',
          footer: h(Fragment, null,
            h(Button, { variant: 'outline', disabled: saving, 'data-modal-autofocus': '', onClick: () => setConfirm(null) }, '取消'),
            h(Button, { variant: 'primary', disabled: saving, onClick: save }, saving ? '正在保存…' : '确认' + action)),
        }, error && h('p', { role: 'alert' }, error)));
    }

    function options(values) {
      return Object.entries(values).map(([value, label]) => h('option', { key: value, value }, label));
    }

    function artifactValue(item) {
      return item.path ?? item.url ?? item.hash ?? item.ref;
    }

    function artifactLabel(item) {
      return item.label ?? (item.kind === 'git' ? item.hash.slice(0, 8) : artifactValue(item));
    }

    function TaskStatus({ status }) {
      return h('span', { className: 'workpai-project-task-status', 'data-status': status }, statuses[status]);
    }

    function textCell(value) {
      return h('td', null, value && h('span', { className: 'workpai-project-task-preview' }, value));
    }

    function TaskPreviewCell({ value }) {
      const previewRef = useRef(null);
      const [clipped, setClipped] = useState(false);
      useEffect(() => {
        const preview = previewRef.current;
        if (!preview) {
          setClipped(false);
          return;
        }
        const measure = () => setClipped(preview.scrollHeight > preview.clientHeight || preview.scrollWidth > preview.clientWidth);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(preview);
        return () => observer.disconnect();
      }, [value]);

      if (!value) return h('td');
      return h(Tooltip, { label: value, disabled: !clipped, portal: true, side: 'bottom', delayMs: 180, maxWidth: 480, openOnClick: true },
        h('td', { tabIndex: clipped ? 0 : undefined }, h('span', { ref: previewRef, className: 'workpai-project-task-preview' }, value)));
    }

    function TaskEditor({ item, groups, submit }) {
      const [draft, setDraft] = useState(() => ({
        title: item?.title ?? '', status: item?.status ?? 'pending', nextStep: item?.nextStep ?? '',
        groupId: item?.groupId ?? '', schedule: item?.schedule ?? '', dueOn: item?.dueOn ?? '', goal: item?.goal ?? '',
        priority: item?.priority ?? '', progress: item?.progress ?? '', assignee: item?.assignee ?? '',
        blocker: item?.blocker ?? '', notes: item?.notes ?? '', acceptance: item?.acceptance?.join('\n') ?? '', archived: item?.archived ?? false,
      }));
      const [artifactKind, setArtifactKind] = useState('');
      const [artifact, setArtifact] = useState('');
      function change(name) {
        return { value: draft[name], onChange: event => setDraft(current => ({ ...current, [name]: event.target.value })) };
      }
      function save(event) {
        event.preventDefault();
        const fields = { title: draft.title.trim(), status: draft.status, archived: draft.archived };
        if (!fields.title) return;
        for (const key of ['nextStep', 'groupId', 'priority', 'progress', 'assignee', 'dueOn', 'goal', 'blocker', 'notes']) {
          fields[key] = draft[key].trim() || null;
        }
        if (item?.schedule) fields.schedule = draft.schedule || null;
        fields.acceptance = draft.acceptance.split('\n').map(line => line.trim()).filter(Boolean);
        if (item) {
          for (const key of Object.keys(fields)) {
            if (JSON.stringify(fields[key]) === JSON.stringify(item[key])) delete fields[key];
          }
        }
        submit(fields, artifactKind && artifact.trim() ? [{ kind: artifactKind, [artifactFields[artifactKind]]: artifact.trim() }] : []);
      }
      return h('form', { id: 'workpai-project-task-editor', className: 'workpai-project-task-editor', onSubmit: save },
        h('label', { className: 'workpai-project-task-wide' }, '事项', h('input', { required: true, maxLength: 240, ...change('title') })),
        h('label', null, '分组', h('select', { 'aria-label': '分组', ...change('groupId') }, h('option', { value: '' }, '未分组'),
          groups.map(group => h('option', { key: group.id, value: group.id }, group.name)))),
        h('label', null, '状态', h('select', { 'aria-label': '状态', ...change('status') }, options(statuses))),
        h('label', null, '优先级', h('select', { 'aria-label': '优先级', ...change('priority') }, h('option', { value: '' }, '未设置'), options(priorities))),
        h('label', null, '执行者', h('input', { 'aria-label': '执行者', maxLength: 240, ...change('assignee') })),
        h('label', null, '计划完成日', h('input', { type: 'date', ...change('dueOn') })),
        item?.schedule && h('label', null, '原计划安排', h('select', { 'aria-label': '原计划安排', ...change('schedule') }, h('option', { value: '' }, '未安排'), options(schedules))),
        h('label', { className: 'workpai-project-task-wide' }, '当前进展', h('textarea', { 'aria-label': '当前进展', rows: 2, maxLength: 8000, ...change('progress') })),
        h('label', { className: 'workpai-project-task-wide' }, '下一步', h('input', { maxLength: 8000, ...change('nextStep') })),
        h('label', { className: 'workpai-project-task-wide' }, '添加关联产物', h('select', { 'aria-label': '添加关联产物', value: artifactKind,
          onChange: event => { setArtifactKind(event.target.value); setArtifact(''); } }, h('option', { value: '' }, '选择产物类型'), options(artifactKinds))),
        artifactKind && h('label', { className: 'workpai-project-task-wide' },
          { file: '项目文件相对路径', link: '网页地址', git: '完整提交哈希' }[artifactKind],
          h('input', { required: true, type: artifactKind === 'link' ? 'url' : 'text', maxLength: artifactKind === 'link' ? 2048 : 512,
            value: artifact, onChange: event => setArtifact(event.target.value) })),
        h('label', { className: 'workpai-project-task-wide' }, '备注', h('textarea', { 'aria-label': '备注', rows: 2, maxLength: 8000, ...change('notes') })),
        h('label', { className: 'workpai-project-task-wide' }, '目标', h('textarea', { rows: 2, maxLength: 8000, ...change('goal') })),
        h('label', { className: 'workpai-project-task-wide' }, '验收条件（每行一条）', h('textarea', { rows: 3, ...change('acceptance') })),
        (['paused', 'blocked'].includes(draft.status) || item?.blocker) && h('label', { className: 'workpai-project-task-wide' }, '暂停或受阻原因',
          h('input', { 'aria-label': '暂停或受阻原因', maxLength: 8000, ...change('blocker') })),
        item && h('label', { className: 'workpai-project-task-checkbox' },
          h('input', { type: 'checkbox', checked: draft.archived,
            onChange: event => setDraft(current => ({ ...current, archived: event.target.checked })) }), '归档事项'));
    }

    function GroupEditor({ groups, groupId, busy, submit, confirmDelete }) {
      const [selected, setSelected] = useState(() => groups.find(group => group.id === groupId));
      const [name, setName] = useState(selected?.name ?? '');
      const id = selected?.id ?? '';
      const group = groups.find(group => group.id === id);
      return h('form', { id: 'workpai-project-task-editor', className: 'workpai-project-task-editor', onSubmit: event => {
        event.preventDefault();
        if (name.trim() && (!id || group) && !busy) submit(selected, name.trim());
      } },
        h('label', { className: 'workpai-project-task-wide' }, '分组',
          h('select', { value: id, onChange: event => {
            const next = groups.find(group => group.id === event.target.value);
            setSelected(next); setName(next?.name ?? '');
          } }, h('option', { value: '' }, '新建分组'), groups.map(group => h('option', { key: group.id, value: group.id }, group.name)))),
        h('label', { className: 'workpai-project-task-wide' }, '分组名称',
          h('input', { value: name, onChange: event => setName(event.target.value), required: true, maxLength: 240 })),
        group && h('div', { className: 'workpai-project-task-wide' },
          h(Button, { variant: 'outline', disabled: busy, onClick: () => confirmDelete(group) }, '删除分组')));
    }

    function ProjectTaskBoard({ sessionId, workspaceId, title, openSource }) {
      const store = getStore(workspaceId);
      const [data, setData] = useState(null);
      const [query, setQuery] = useState('');
      const [filter, setFilter] = useState('');
      const [sort, setSort] = useState('updated');
      const [grouped, setGrouped] = useState(true);
      const [archived, setArchived] = useState(false);
      const [page, setPage] = useState(0);
      const [version, reload] = useState(0);
      const [panel, showPanel] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [panelError, setPanelError] = useState('');
      const [notice, setNotice] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        let timer;
        async function load() {
          try {
            const result = await command(sessionId, 'list', {
              query: query.trim() || undefined, status: filter || undefined, sort, archived, offset: page * pageSize, limit: pageSize,
            }, controller.signal);
            if (controller.signal.aborted) return;
            if (page && result.total <= page * pageSize) {
              setPage(Math.max(0, Math.ceil(result.total / pageSize) - 1));
              return;
            }
            setData(result);
            setError('');
            publishStatus(store, result);
          } catch (reason) {
            if (!controller.signal.aborted) setError(reason.message);
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(load, 4500);
          }
        }
        timer = setTimeout(load, query ? 180 : 0);
        return () => { controller.abort(); clearTimeout(timer); };
      }, [sessionId, store, query, filter, sort, archived, page, version]);

      function open(panel) { setPanelError(''); showPanel(panel); }
      function selectFilter(value) { setPage(0); setFilter(value); }
      async function change(action, fields) {
        setBusy(true); setPanelError(''); setNotice('');
        try {
          await command(sessionId, action, fields);
          reload(value => value + 1);
          showPanel(null);
        } catch (reason) {
          if (panel) setPanelError(reason.message);
          else setNotice(reason.message);
        } finally { setBusy(false); }
      }
      async function detail(taskId) {
        setPanelError('');
        setBusy(true);
        try { open({ mode: 'detail', item: (await command(sessionId, 'get', { taskId })).task }); }
        catch (reason) { setNotice(reason.message); }
        finally { setBusy(false); }
      }
      function saveTask(fields, evidence) {
        const item = panel?.item;
        const hasFields = Object.keys(fields).length > 0;
        if (!hasFields && !evidence.length) { showPanel(null); return; }
        void change(item ? hasFields ? 'updateTask' : 'addEvidence' : 'createTask', { requestId: crypto.randomUUID(), evidence,
          ...(hasFields && { fields }), ...(item && { taskId: item.id, expectedRevision: item.revision, planId: item.planId }) });
      }
      async function openEvidence(source) {
        setPanelError('');
        try {
          await openSource(source);
          showPanel(null);
        } catch (reason) { setPanelError(reason.message); }
      }
      function copy(value) {
        void navigator.clipboard.writeText(value).catch(reason => setPanelError(reason.message));
      }

      const rows = data?.tasks ?? [];
      const groups = data?.groups ?? [];
      const groupsById = new Map(groups.map(group => [group.id, group.name]));
      const sections = new Map();
      for (const row of rows) {
        const key = grouped ? row.groupId : null;
        if (!sections.has(key)) sections.set(key, []);
        sections.get(key).push(row);
      }
      const tableGroups = [...sections].sort(([left], [right]) => left === right ? 0 : left === null ? 1 : right === null ? -1
        : (groupsById.get(left) ?? '').localeCompare(groupsById.get(right) ?? '', 'zh-CN'));
      const emptyMessage = !data ? (!error && '正在加载项目任务…') : !rows.length
        && (query.trim() || filter ? '没有符合条件的事项。' : archived ? '没有已归档事项。' : '这个项目还没有任务。');
      const overlay = panel?.item;
      const heading = { detail: overlay?.title, create: '新建事项', edit: '编辑事项', group: '管理分组', deleteGroup: '删除分组？' };
      const deletingGroup = panel?.mode === 'deleteGroup';
      function closePanel() {
        if (deletingGroup) open({ mode: 'group', groupId: panel.group.id });
        else showPanel(null);
      }
      return h('section', { className: 'workpai-project-board', 'aria-label': '项目任务看板', 'data-conversation-composer-overlay': '' },
        h('header', { className: 'workpai-project-board-header' },
          h('div', null, h('h2', null, '项目任务'), title && h('span', { className: 'workpai-project-board-project' }, title)),
          h('div', { className: 'workpai-project-board-actions' },
            h(Button, { variant: 'primary', disabled: busy, onClick: () => open({ mode: 'create' }) },
              h(IconPlusOutlineRegular, { size: 16, 'aria-hidden': true }), '新建事项'))),
        h('div', { className: 'workpai-project-board-summary', 'aria-label': '项目进度' },
          summaryStatuses.map(key => h('button', { key, type: 'button', 'data-status': key, 'aria-pressed': filter === key,
            onClick: () => selectFilter(filter === key ? '' : key) },
          h('span', null, statuses[key]), h('strong', null, data?.counts[key] ?? 0)))),
        h('div', { className: 'workpai-task-timeline-toolbar' },
          h('label', { className: 'workpai-task-search' }, h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }),
            h('input', { type: 'search', 'aria-label': '搜索项目任务', placeholder: '搜索事项、进展、执行者或关联产物',
              value: query, maxLength: 240, onChange: event => { setPage(0); setQuery(event.target.value); } })),
          h('select', { className: 'workpai-conversation-task-filter', 'aria-label': '任务状态', value: filter,
            onChange: event => selectFilter(event.target.value) }, h('option', { value: '' }, '全部状态'), options(statuses)),
          h('select', { className: 'workpai-conversation-task-filter', 'aria-label': '任务排序', value: sort,
            onChange: event => { setPage(0); setSort(event.target.value); } },
          h('option', { value: 'updated' }, '最近更新'), h('option', { value: 'due' }, '计划完成日'),
          h('option', { value: 'completed' }, '实际完成日')),
          h('select', { className: 'workpai-conversation-task-filter', 'aria-label': '任务视图', value: archived ? 'archived' : grouped ? 'grouped' : 'flat',
            onChange: event => { setPage(0); setArchived(event.target.value === 'archived'); setGrouped(event.target.value === 'grouped'); } },
          h('option', { value: 'grouped' }, '按分组'), h('option', { value: 'flat' }, '平铺'), h('option', { value: 'archived' }, '已归档')),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => open({ mode: 'group' }) },
            h(IconFolderOpenOutlineRegular, { size: 16, 'aria-hidden': true }), '管理分组')),
        error && h('p', { role: 'alert' }, error),
        notice && h('p', { role: 'status', className: 'workpai-project-board-notice' }, notice),
        h('div', { className: 'workpai-project-board-scroll', tabIndex: 0, role: 'region', 'aria-label': '任务列表' },
          h('table', { 'aria-label': '项目任务表' },
            h('colgroup', null, columns.map(label => h('col', { key: label }))),
            h('thead', null, h('tr', null, columns
              .map(label => h('th', { key: label, scope: 'col' }, label)))),
            emptyMessage && h('tbody', null, h('tr', null,
              h('td', { className: 'workpai-project-board-empty', colSpan: columns.length }, h('span', { role: 'status' }, emptyMessage)))),
            tableGroups.map(([groupId, items]) => h('tbody', { key: groupId ?? 'ungrouped' },
              items.map((task, index) => h('tr', { key: task.id },
                grouped ? index === 0 && h('th', { className: 'workpai-project-group-cell', scope: 'rowgroup', rowSpan: items.length }, groupsById.get(groupId) ?? '未分组')
                  : h('td', null, groupsById.get(task.groupId) ?? ''),
                h('th', { scope: 'row' }, h('button', { type: 'button', className: 'workpai-project-task-link', onClick: () => void detail(task.id) }, task.title)),
                h('td', null, h(TaskStatus, { status: task.status })),
                h('td', { 'data-priority': task.priority }, priorities[task.priority] ?? ''),
                h(TaskPreviewCell, { value: task.progress }),
                h(TaskPreviewCell, { value: task.nextStep }),
                textCell(task.assignee),
                h('td', { className: 'workpai-project-task-date' }, task.dueOn ?? ''),
                h('td', { className: 'workpai-project-task-date' }, task.completedOn ?? ''),
                h('td', null, task.artifacts.length > 0 && h('button', { type: 'button', className: 'workpai-project-task-link',
                  onClick: () => void detail(task.id), 'aria-label': '查看「' + task.title + '」的关联产物' },
                  h('span', { className: 'workpai-project-task-preview' }, artifactLabel(task.artifacts[0])),
                  task.artifacts.length > 1 && h('small', null, '共 ' + task.artifacts.length + ' 项'))),
                h(TaskPreviewCell, { value: task.notes }))))))),
        data?.total > pageSize && h('footer', { className: 'workpai-project-board-actions' },
          h(Button, { size: 'sm', disabled: !page, onClick: () => setPage(value => value - 1) }, '上一页'),
          h('span', null, (page + 1) + ' / ' + Math.ceil(data.total / pageSize)),
          h(Button, { size: 'sm', disabled: (page + 1) * pageSize >= data.total, onClick: () => setPage(value => value + 1) }, '下一页')),
        panel && h(Modal, {
          key: panel.mode, open: true, title: heading[panel.mode], closeLabel: '关闭', onClose: () => { if (!busy) closePanel(); },
          tone: deletingGroup ? 'warning' : undefined,
          description: deletingGroup ? '删除「' + panel.group.name + '」后，该组的事项会归到「未分组」，任务内容会保留。' : undefined,
          className: 'workpai-glass-dialog workpai-project-task-modal' + (['group', 'deleteGroup'].includes(panel.mode) ? ' is-compact' : ''),
          contentClassName: 'workpai-project-task-modal-content',
          footer: h(Fragment, null,
            h(Button, { variant: 'outline', disabled: busy, onClick: closePanel, 'data-modal-autofocus': deletingGroup ? '' : undefined },
              panel.mode === 'detail' ? '关闭' : '取消'),
            deletingGroup ? h(Button, { variant: 'primary', disabled: busy, onClick: () => void change('deleteGroup', {
              requestId: crypto.randomUUID(), groupId: panel.group.id, expectedRevision: panel.group.revision,
            }) }, busy ? '正在删除…' : '确认删除')
              : panel.mode === 'detail' ? h(Button, { type: 'button', variant: 'primary', onClick: () => open({ mode: 'edit', item: overlay }) }, '编辑事项')
              : h(Button, { variant: 'primary', type: 'submit', form: 'workpai-project-task-editor', disabled: busy }, busy ? '正在保存…' : '保存')),
        }, panelError && h('p', { role: 'alert' }, panelError),
        deletingGroup ? null : panel.mode === 'group' ? h(GroupEditor, { groups, groupId: panel.groupId, busy,
          confirmDelete: group => open({ mode: 'deleteGroup', group }), submit: (group, name) => void change(group ? 'renameGroup' : 'createGroup', {
          requestId: crypto.randomUUID(), name, ...(group && { groupId: group.id, expectedRevision: group.revision }),
        }) }) : panel.mode !== 'detail' ? h(TaskEditor, { item: overlay, groups, submit: saveTask }) : h('div', { className: 'workpai-project-task-detail' },
          h('div', { className: 'workpai-project-task-detail-status' }, h(TaskStatus, { status: overlay.status }),
            [groupsById.get(overlay.groupId), overlay.priority && priorities[overlay.priority] + '优先级',
              overlay.dueOn && '计划 ' + overlay.dueOn].filter(Boolean).join(' · ')),
          h('dl', { className: 'workpai-project-task-metadata' },
            h('dt', null, '任务编号'), h('dd', null, h('code', null, overlay.id),
              h(Button, { size: 'sm', onClick: () => copy(overlay.id) }, '复制编号')),
            h('dt', null, '更新时间'), h('dd', null, h('time', { dateTime: overlay.updatedAt }, formatDateTime.format(new Date(overlay.updatedAt)))),
            overlay.completedOn && h(Fragment, null,
              h('dt', null, '实际完成'), h('dd', null, h('time', { dateTime: overlay.completedOn }, overlay.completedOn)))),
          ...[['执行者', overlay.assignee], ['目标', overlay.goal], ['当前进展', overlay.progress], ['下一步', overlay.nextStep],
            ['暂停或受阻原因', overlay.blocker], ['备注', overlay.notes], ['原计划安排', schedules[overlay.schedule]]].filter(([, value]) => value)
            .map(([label, value]) => h('section', { key: label }, h('h3', null, label), h('p', null, value))),
          overlay.acceptance.length > 0 && h('section', null, h('h3', null, '验收条件'),
            h('ul', null, overlay.acceptance.map((condition, index) => h('li', { key: index }, condition)))),
          overlay.plans.filter(plan => plan.evidence.length).map(plan => h('section', { key: plan.id },
            h('h3', null, plan.id === overlay.planId ? '交付与证据' : '历史方案证据'),
            h('ul', null, plan.evidence.map((item, index) => h('li', { key: index },
              item.kind === 'link' ? h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, artifactLabel(item))
                : ['git', 'file'].includes(item.kind) ? h(Fragment, null, item.label && h('p', null, item.label),
                  h('code', null, artifactValue(item)), h(Button, { size: 'sm', onClick: () => copy(artifactValue(item)) }, '复制'))
                  : h(Fragment, null, (item.progress || item.label) && h('p', null, item.progress || item.label),
                  item.kind === 'artifact' && h('code', null, item.ref),
                  item.verified && h('p', null, item.verified),
                  h(Button, { size: 'sm', onClick: () => void openEvidence(item.source) }, '查看出处'))))))),
          overlay.history.length > 0 && h('section', null, h('h3', null, '变更记录'),
            h('ul', null, overlay.history.toReversed().map(change => h('li', { key: change.revision },
              h('time', { dateTime: change.at }, new Date(change.at).toLocaleString('zh-CN')), ' · ',
              change.note || (change.fields.status ? statuses[change.fields.status] : '更新任务'))))))));
    }

    return { ProjectManagementToggle, ProjectTaskBoard };
  },
});
