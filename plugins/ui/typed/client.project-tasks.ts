import type { UiServices } from './contracts.js';
import type { createSnapshotStore } from '@deepseek-ai/dsh-client-store';

interface Scope { sessionId: string; workspaceId: string }
interface Source { conversationId: string; messageId: string }
interface BoardProps extends Scope { title: string; openSource(source: Source): Promise<void> }
interface Settings { enabled: boolean; revision: number }
type Store = ReturnType<typeof createSnapshotStore<Partial<Settings>>>;
type Status = 'pending' | 'in_progress' | 'in_review' | 'paused' | 'blocked' | 'completed' | 'cancelled' | 'superseded';
interface Group { id: string; name: string; revision: number }
interface Evidence {
  kind: string; path?: string; url?: string; hash?: string; label?: string; ref?: string;
  source?: Source; progress?: string; verified?: string;
}
interface Task {
  id: string; title: string; status: Status; revision: number; groupId: string | null;
  priority?: 'high' | 'medium' | 'low'; schedule?: 'now' | 'next' | 'later' | 'deferred';
  nextStep?: string; dueOn?: string; completedOn?: string; updatedAt: string; goal?: string;
  progress?: string; assignee?: string; blocker?: string; notes?: string; acceptance: string[];
  archived: boolean; artifacts: Evidence[]; planId?: string; plans: { id: string; evidence: Evidence[] }[];
  history: { revision: number; at: string; note?: string; fields: { status?: Status } }[];
}
interface Board extends Settings { tasks: Task[]; groups: Group[]; counts: Partial<Record<Status, number>>; total: number }
type Mutation = 'createTask' | 'updateTask' | 'addEvidence' | 'createGroup' | 'renameGroup' | 'deleteGroup';
type Results = { status: Settings; configure: Settings; list: Board; get: { task: Task } } & Record<Mutation, unknown>;
type Panel = { mode: 'detail' | 'edit'; item: Task } | { mode: 'create'; item?: never }
  | { mode: 'group'; groupId?: string; item?: never } | { mode: 'deleteGroup'; group: Group; item?: never };
type Submit = (fields: object, evidence: object[]) => void;

window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.project-tasks.js',
  factory: require => ({ uiText, useUiLocale }: UiServices) => {
    const { createElement: h, Fragment, useEffect, useRef, useState, useSyncExternalStore } = require('react');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    const { Button, IconFolderOpenOutlineRegular, IconPlusOutlineRegular, IconSearchOutlineRegular, Modal, Switch, Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives');

    const statuses = {
      get pending() { return uiText('待开始', 'Not started'); },
      get in_progress() { return uiText('进行中', 'In progress'); },
      get in_review() { return uiText('待验收', 'In review'); },
      get paused() { return uiText('已暂停', 'Paused'); },
      get blocked() { return uiText('受阻', 'Blocked'); },
      get completed() { return uiText('已完成', 'Completed'); },
      get cancelled() { return uiText('已取消', 'Cancelled'); },
      get superseded() { return uiText('已被替代', 'Superseded'); }
    };
    const priorities = {
      get high() { return uiText('高', 'High'); },
      get medium() { return uiText('中', 'Medium'); },
      get low() { return uiText('低', 'Low'); },
    };
    const schedules = {
      get now() { return uiText('现在', 'Now'); },
      get next() { return uiText('下一批', 'Next batch'); },
      get later() { return uiText('以后', 'Later'); },
      get deferred() { return uiText('暂不做', 'Deferred'); },
    };
    const summaryStatuses: Status[] = ['pending', 'in_progress', 'in_review', 'paused', 'blocked', 'completed'];
    const artifactKinds = {
      get file() { return uiText('项目文件', 'Project file'); },
      get link() { return uiText('网页链接', 'Web link'); },
      get git() { return uiText('Git 提交', 'Git commit'); },
    };
    const artifactFields = { file: 'path', link: 'url', git: 'hash' };
    const formatDateTime = { zh: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }), en: new Intl.DateTimeFormat('en-US', { dateStyle: 'medium', timeStyle: 'short' }) };
    const pageSize = 50;
    const stores = new Map<string, Store>();

    function getStore(workspaceId: string) {
      if (!stores.has(workspaceId)) stores.set(workspaceId, createSnapshotStore({}));
      return stores.get(workspaceId)!;
    }
    function publishStatus(store: Store, { enabled, revision }: Settings) {
      const before = store.getSnapshot();
      if ((before.revision ?? -1) <= revision && (before.enabled !== enabled || before.revision !== revision)) {
        store.set({ enabled, revision });
      }
    }
    async function command<A extends keyof Results>(sessionId: string, action: A, fields?: object, signal?: AbortSignal): Promise<Results[A]> {
      const response = await fetch('/api/workpai-project-tasks/command', {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'content-type': 'application/json', 'x-workpai-project-tasks': '1' },
        body: JSON.stringify({ sessionId, action, ...fields }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result) throw new Error(result?.error || uiText('暂时无法访问项目任务。', 'Project tasks are temporarily unavailable.'));
      return result;
    }

    function ProjectManagementToggle({ sessionId, workspaceId }: Scope) {
      const projectRecordLabel = uiText('项目记录', 'Project tracking');
      useUiLocale();
      const store = getStore(workspaceId);
      const status = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [confirm, setConfirm] = useState<boolean | null>(null);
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
        } catch (reason) { setError((reason instanceof Error ? reason.message : String(reason))); }
        finally { setSaving(false); }
      }
      const action = confirm ? uiText('开启', 'Enable') : uiText('关闭', 'Disable');
      return h('div', { className: 'workpai-memory-toggle' },
        h('div', { className: 'workpai-memory-toggle-group' },
          h('span', { 'aria-hidden': true }, projectRecordLabel),
          h(Switch, { label: projectRecordLabel, checked: status.enabled ?? false, disabled: status.enabled === undefined || saving,
            onChange: () => { setError(''); setConfirm(!status.enabled); } })),
        confirm === null && error && h('span', { role: 'alert' }, error),
        confirm !== null && h(Modal, {
          open: true, className: 'workpai-glass-dialog', title: uiText('{0}{1}？', '{0} project tracking?', action, projectRecordLabel), closeLabel: uiText('取消', 'Cancel'), onClose: () => { if (!saving) setConfirm(null); },
          description: confirm ? uiText('从下一轮对话起，Worker 会随项目进展持续更新共用任务看板。点击会话顶部的「任务」，即可查看事项状态和下一步。',
            'Starting next turn, the Worker will update the shared board as the project progresses. Open Tasks at the top of the chat to see status and next steps.')
            : uiText('关闭后，Worker 将停止更新任务。你仍可在会话顶部的「任务」中查看进度和手动编辑。', 'The Worker will stop updating tasks. You can still view progress and edit tasks under Tasks at the top of the chat.'),
          footer: h(Fragment, null,
            h(Button, { variant: 'outline', disabled: saving, ...{ 'data-modal-autofocus': '' }, onClick: () => setConfirm(null) }, uiText('取消', 'Cancel')),
            h(Button, { variant: 'primary', disabled: saving, onClick: save }, saving ? uiText('正在保存…', 'Saving…') : uiText('确认{0}', '{0}', action))),
        }, error && h('p', { role: 'alert' }, error)));
    }

    function options(values: Record<string, string>) {
      return Object.entries(values).map(([value, label]) => h('option', { key: value, value }, label));
    }

    function artifactValue(item: Evidence) {
      return item.path ?? item.url ?? item.hash ?? item.ref;
    }

    function artifactLabel(item: Evidence) {
      return item.label ?? (item.kind === 'git' ? item.hash?.slice(0, 8) : artifactValue(item));
    }

    function TaskStatus({ status }: { status: Status }) {
      return h('span', { className: 'workpai-project-task-status', 'data-status': status }, statuses[status]);
    }

    function textCell(value?: string) {
      return h('td', null, value && h('span', { className: 'workpai-project-task-preview' }, value));
    }

    function TaskPreviewCell({ value }: { value?: string }) {
      const previewRef = useRef<HTMLSpanElement>(null);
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
      return h(Tooltip, { label: value, disabled: !clipped, portal: true, side: 'bottom', delayMs: 180, maxWidth: 480, openOnClick: true,
        children: h('td', { tabIndex: clipped ? 0 : undefined, 'aria-describedby': undefined }, h('span', { ref: previewRef, className: 'workpai-project-task-preview' }, value)) });
    }

    function TaskEditor({ item, groups, submit }: { item?: Task; groups: Group[]; submit: Submit }) {
      const [draft, setDraft] = useState(() => ({
        title: item?.title ?? '', status: item?.status ?? 'pending', nextStep: item?.nextStep ?? '',
        groupId: item?.groupId ?? '', schedule: item?.schedule ?? '', dueOn: item?.dueOn ?? '', goal: item?.goal ?? '',
        priority: item?.priority ?? '', progress: item?.progress ?? '', assignee: item?.assignee ?? '',
        blocker: item?.blocker ?? '', notes: item?.notes ?? '', acceptance: item?.acceptance?.join('\n') ?? '', archived: item?.archived ?? false,
      }));
      const [artifactKind, setArtifactKind] = useState<keyof typeof artifactFields | ''>('');
      const [artifact, setArtifact] = useState('');
      function change(name: Exclude<keyof typeof draft, 'archived'>) {
        return { value: draft[name], onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setDraft(current => ({ ...current, [name]: event.target.value })) };
      }
      function save(event: React.FormEvent) {
        event.preventDefault();
        if (!draft.title.trim()) return;
        const fields: Record<string, unknown> = { title: draft.title.trim(), status: draft.status, archived: draft.archived };
        for (const key of ['nextStep', 'groupId', 'priority', 'progress', 'assignee', 'dueOn', 'goal', 'blocker', 'notes'] as const) {
          fields[key] = draft[key].trim() || null;
        }
        if (item?.schedule) fields.schedule = draft.schedule || null;
        fields.acceptance = draft.acceptance.split('\n').map(line => line.trim()).filter(Boolean);
        if (item) {
          for (const key of Object.keys(fields)) {
            if (JSON.stringify(fields[key]) === JSON.stringify(item[key as keyof Task])) delete fields[key];
          }
        }
        submit(fields, artifactKind && artifact.trim() ? [{ kind: artifactKind, [artifactFields[artifactKind]]: artifact.trim() }] : []);
      }
      return h('form', { id: 'workpai-project-task-editor', className: 'workpai-project-task-editor', onSubmit: save },
        h('label', { className: 'workpai-project-task-wide' }, uiText('事项', 'Task'), h('input', { required: true, maxLength: 240, ...change('title') })),
        h('label', null, uiText('分组', 'Group'), h('select', { 'aria-label': uiText('分组', 'Group'), ...change('groupId') }, h('option', { value: '' }, uiText('未分组', 'Ungrouped')),
          groups.map(group => h('option', { key: group.id, value: group.id }, group.name)))),
        h('label', null, uiText('状态', 'Status'), h('select', { 'aria-label': uiText('状态', 'Status'), ...change('status') }, options(statuses))),
        h('label', null, uiText('优先级', 'Priority'), h('select', { 'aria-label': uiText('优先级', 'Priority'), ...change('priority') }, h('option', { value: '' }, uiText('未设置', 'Not set')), options(priorities))),
        h('label', null, uiText('执行者', 'Assignee'), h('input', { 'aria-label': uiText('执行者', 'Assignee'), maxLength: 240, ...change('assignee') })),
        h('label', null, uiText('计划完成日', 'Due date'), h('input', { type: 'date', ...change('dueOn') })),
        item?.schedule && h('label', null, uiText('原计划安排', 'Original schedule'), h('select', { 'aria-label': uiText('原计划安排', 'Original schedule'), ...change('schedule') }, h('option', { value: '' }, uiText('未安排', 'Unscheduled')), options(schedules))),
        h('label', { className: 'workpai-project-task-wide' }, uiText('当前进展', 'Progress'), h('textarea', { 'aria-label': uiText('当前进展', 'Progress'), rows: 2, maxLength: 8000, ...change('progress') })),
        h('label', { className: 'workpai-project-task-wide' }, uiText('下一步', 'Next step'), h('input', { maxLength: 8000, ...change('nextStep') })),
        h('label', { className: 'workpai-project-task-wide' }, uiText('添加关联产物', 'Add artifact'), h('select', { 'aria-label': uiText('添加关联产物', 'Add artifact'), value: artifactKind,
          onChange: (event: React.ChangeEvent<HTMLSelectElement>) => {
            const value = event.target.value;
            if (value === 'file' || value === 'link' || value === 'git' || value === '') setArtifactKind(value);
            setArtifact('');
          } }, h('option', { value: '' }, uiText('选择产物类型', 'Choose artifact type')), options(artifactKinds))),
        artifactKind && h('label', { className: 'workpai-project-task-wide' },
          { file: uiText('项目文件相对路径', 'Path relative to the project'), link: uiText('网页地址', 'URL'), git: uiText('完整提交哈希', 'Full commit hash') }[artifactKind],
          h('input', { required: true, type: artifactKind === 'link' ? 'url' : 'text', maxLength: artifactKind === 'link' ? 2048 : 512,
            value: artifact, onChange: event => setArtifact(event.target.value) })),
        h('label', { className: 'workpai-project-task-wide' }, uiText('备注', 'Notes'), h('textarea', { 'aria-label': uiText('备注', 'Notes'), rows: 2, maxLength: 8000, ...change('notes') })),
        h('label', { className: 'workpai-project-task-wide' }, uiText('目标', 'Goal'), h('textarea', { rows: 2, maxLength: 8000, ...change('goal') })),
        h('label', { className: 'workpai-project-task-wide' }, uiText('验收条件（每行一条）', 'Acceptance criteria (one per line)'), h('textarea', { rows: 3, ...change('acceptance') })),
        (['paused', 'blocked'].includes(draft.status) || item?.blocker) && h('label', { className: 'workpai-project-task-wide' }, uiText('暂停或受阻原因', 'Reason for pause or blocker'),
          h('input', { 'aria-label': uiText('暂停或受阻原因', 'Reason for pause or blocker'), maxLength: 8000, ...change('blocker') })),
        item && h('label', { className: 'workpai-project-task-checkbox' },
          h('input', { type: 'checkbox', checked: draft.archived,
            onChange: event => setDraft(current => ({ ...current, archived: event.target.checked })) }), uiText('归档事项', 'Archive task')));
    }

    function GroupEditor({ groups, groupId, busy, submit, confirmDelete }: {
      groups: Group[]; groupId?: string; busy: boolean; submit(group: Group | undefined, name: string): void; confirmDelete(group: Group): void;
    }) {
      const [selected, setSelected] = useState(() => groups.find(group => group.id === groupId));
      const [name, setName] = useState(selected?.name ?? '');
      const id = selected?.id ?? '';
      const group = groups.find(group => group.id === id);
      return h('form', { id: 'workpai-project-task-editor', className: 'workpai-project-task-editor', onSubmit: event => {
        event.preventDefault();
        if (name.trim() && (!id || group) && !busy) submit(selected, name.trim());
      } },
        h('label', { className: 'workpai-project-task-wide' }, uiText('分组', 'Group'),
          h('select', { value: id, onChange: (event: React.ChangeEvent<HTMLSelectElement>) => {
            const next = groups.find(group => group.id === event.target.value);
            setSelected(next); setName(next?.name ?? '');
          } }, h('option', { value: '' }, uiText('新建分组', 'New group')), groups.map(group => h('option', { key: group.id, value: group.id }, group.name)))),
        h('label', { className: 'workpai-project-task-wide' }, uiText('分组名称', 'Group name'),
          h('input', { value: name, onChange: event => setName(event.target.value), required: true, maxLength: 240 })),
        group && h('div', { className: 'workpai-project-task-wide' },
          h(Button, { variant: 'outline', disabled: busy, onClick: () => confirmDelete(group) }, uiText('删除分组', 'Delete group'))));
    }

    function ProjectTaskBoard({ sessionId, workspaceId, title, openSource }: BoardProps) {
      const columns = [
        uiText('分组', 'Group'),
        uiText('事项', 'Task'),
        uiText('状态', 'Status'),
        uiText('优先级', 'Priority'),
        uiText('当前进展', 'Progress'),
        uiText('下一步', 'Next step'),
        uiText('执行者', 'Assignee'),
        uiText('计划完成', 'Due date'),
        uiText('实际完成', 'Completed on'),
        uiText('关联产物', 'Artifacts'),
        uiText('备注', 'Notes'),
      ];
      useUiLocale();
      const store = getStore(workspaceId);
      const [data, setData] = useState<Board | null>(null);
      const [query, setQuery] = useState('');
      const [filter, setFilter] = useState('');
      const [sort, setSort] = useState('updated');
      const [grouped, setGrouped] = useState(true);
      const [archived, setArchived] = useState(false);
      const [page, setPage] = useState(0);
      const [version, reload] = useState(0);
      const [panel, showPanel] = useState<Panel | null>(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [panelError, setPanelError] = useState('');
      const [notice, setNotice] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout>;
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
            if (!controller.signal.aborted) setError((reason instanceof Error ? reason.message : String(reason)));
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(load, 4500);
          }
        }
        timer = setTimeout(load, query ? 180 : 0);
        return () => { controller.abort(); clearTimeout(timer); };
      }, [sessionId, store, query, filter, sort, archived, page, version]);

      function open(panel: Panel) { setPanelError(''); showPanel(panel); }
      function selectFilter(value: string) { setPage(0); setFilter(value); }
      async function change(action: Mutation, fields: object) {
        setBusy(true); setPanelError(''); setNotice('');
        try {
          await command(sessionId, action, fields);
          reload(value => value + 1);
          showPanel(null);
        } catch (reason) {
          if (panel) setPanelError((reason instanceof Error ? reason.message : String(reason)));
          else setNotice((reason instanceof Error ? reason.message : String(reason)));
        } finally { setBusy(false); }
      }
      async function detail(taskId: string) {
        setPanelError('');
        setBusy(true);
        try { open({ mode: 'detail', item: (await command(sessionId, 'get', { taskId })).task }); }
        catch (reason) { setNotice((reason instanceof Error ? reason.message : String(reason))); }
        finally { setBusy(false); }
      }
      function saveTask(fields: object, evidence: object[]) {
        const item = panel?.item;
        const hasFields = Object.keys(fields).length > 0;
        if (!hasFields && !evidence.length) { showPanel(null); return; }
        void change(item ? hasFields ? 'updateTask' : 'addEvidence' : 'createTask', { requestId: crypto.randomUUID(), evidence,
          ...(hasFields && { fields }), ...(item && { taskId: item.id, expectedRevision: item.revision, planId: item.planId }) });
      }
      async function openEvidence(source?: Source) {
        setPanelError('');
        try {
          if (!source) return;
          await openSource(source);
          showPanel(null);
        } catch (reason) { setPanelError((reason instanceof Error ? reason.message : String(reason))); }
      }
      function copy(value?: string) {
        if (value !== undefined) void navigator.clipboard.writeText(value).catch(reason => setPanelError((reason instanceof Error ? reason.message : String(reason))));
      }

      const rows = data?.tasks ?? [];
      const groups = data?.groups ?? [];
      const groupsById = new Map<string | null, string>(groups.map(group => [group.id, group.name]));
      const sections = new Map<string | null, Task[]>();
      for (const row of rows) {
        const key = grouped ? row.groupId : null;
        if (!sections.has(key)) sections.set(key, []);
        sections.get(key)!.push(row);
      }
      const tableGroups = [...sections].sort(([left], [right]) => left === right ? 0 : left === null ? 1 : right === null ? -1
        : (groupsById.get(left) ?? '').localeCompare(groupsById.get(right) ?? '', uiText('zh-CN', 'en-US')));
      const emptyMessage = !data ? (!error && uiText('正在加载项目任务…', 'Loading project tasks…')) : !rows.length
        && (query.trim() || filter ? uiText('没有符合条件的事项。', 'No matching tasks.') : archived ? uiText('没有已归档事项。', 'No archived tasks.') : uiText('这个项目还没有任务。', 'No tasks in this project yet.'));
      const overlay = panel?.item;
      const heading = { detail: overlay?.title, create: uiText('新建事项', 'New task'), edit: uiText('编辑事项', 'Edit task'), group: uiText('管理分组', 'Manage groups'), deleteGroup: uiText('删除分组？', 'Delete group?') };
      const deletingGroup = panel?.mode === 'deleteGroup';
      function closePanel() {
        if (deletingGroup) open({ mode: 'group', groupId: panel.group.id });
        else showPanel(null);
      }
      return h('section', { className: 'workpai-project-board', 'aria-label': uiText('项目任务看板', 'Project task board'), 'data-conversation-composer-overlay': '' },
        h('header', { className: 'workpai-project-board-header' },
          h('div', null, h('h2', null, uiText('项目任务', 'Project tasks')), title && h('span', { className: 'workpai-project-board-project' }, title)),
          h('div', { className: 'workpai-project-board-actions' },
            h(Button, { variant: 'primary', disabled: busy, onClick: () => open({ mode: 'create' }) },
              h(IconPlusOutlineRegular, { size: 16 }), uiText('新建事项', 'New task')))),
        h('div', { className: 'workpai-project-board-summary', 'aria-label': uiText('项目进度', 'Project progress') },
          summaryStatuses.map(key => h('button', { key, type: 'button', 'data-status': key, 'aria-pressed': filter === key,
            onClick: () => selectFilter(filter === key ? '' : key) },
          h('span', null, statuses[key]), h('strong', null, data?.counts[key] ?? 0)))),
        h('div', { className: 'workpai-task-timeline-toolbar' },
          h('label', { className: 'workpai-task-search' }, h(IconSearchOutlineRegular, { size: 16 }),
            h('input', { type: 'search', 'aria-label': uiText('搜索项目任务', 'Search project tasks'), placeholder: uiText('搜索事项、进展、执行者或关联产物', 'Search tasks, progress, assignees or artifacts'),
              value: query, maxLength: 240, onChange: event => { setPage(0); setQuery(event.target.value); } })),
          h('select', { className: 'workpai-conversation-task-filter', 'aria-label': uiText('任务状态', 'Task status'), value: filter,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) => selectFilter(event.target.value) }, h('option', { value: '' }, uiText('全部状态', 'All statuses')), options(statuses)),
          h('select', { className: 'workpai-conversation-task-filter', 'aria-label': uiText('任务排序', 'Sort tasks'), value: sort,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) => { setPage(0); setSort(event.target.value); } },
          h('option', { value: 'updated' }, uiText('最近更新', 'Recently updated')), h('option', { value: 'due' }, uiText('计划完成日', 'Due date')),
          h('option', { value: 'completed' }, uiText('实际完成日', 'Completion date'))),
          h('select', { className: 'workpai-conversation-task-filter', 'aria-label': uiText('任务视图', 'Task view'), value: archived ? 'archived' : grouped ? 'grouped' : 'flat',
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) => { setPage(0); setArchived(event.target.value === 'archived'); setGrouped(event.target.value === 'grouped'); } },
          h('option', { value: 'grouped' }, uiText('按分组', 'By group')), h('option', { value: 'flat' }, uiText('平铺', 'Flat list')), h('option', { value: 'archived' }, uiText('已归档', 'Archived'))),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => open({ mode: 'group' }) },
            h(IconFolderOpenOutlineRegular, { size: 16 }), uiText('管理分组', 'Manage groups'))),
        error && h('p', { role: 'alert' }, error),
        notice && h('p', { role: 'status', className: 'workpai-project-board-notice' }, notice),
        h('div', { className: 'workpai-project-board-scroll', tabIndex: 0, role: 'region', 'aria-label': uiText('任务列表', 'Task list') },
          h('table', { 'aria-label': uiText('项目任务表', 'Project task table') },
            h('colgroup', null, columns.map(label => h('col', { key: label }))),
            h('thead', null, h('tr', null, columns
              .map(label => h('th', { key: label, scope: 'col' }, label)))),
            emptyMessage && h('tbody', null, h('tr', null,
              h('td', { className: 'workpai-project-board-empty', colSpan: columns.length }, h('span', { role: 'status' }, emptyMessage)))),
            tableGroups.map(([groupId, items]) => h('tbody', { key: groupId ?? 'ungrouped' },
              items.map((task, index) => h('tr', { key: task.id },
                grouped ? index === 0 && h('th', { className: 'workpai-project-group-cell', scope: 'rowgroup', rowSpan: items.length }, groupsById.get(groupId) ?? uiText('未分组', 'Ungrouped'))
                  : h('td', null, groupsById.get(task.groupId) ?? ''),
                h('th', { scope: 'row' }, h('button', { type: 'button', className: 'workpai-project-task-link', onClick: () => void detail(task.id) }, task.title)),
                h('td', null, h(TaskStatus, { status: task.status })),
                h('td', { 'data-priority': task.priority }, task.priority ? priorities[task.priority] : ''),
                h(TaskPreviewCell, { value: task.progress }),
                h(TaskPreviewCell, { value: task.nextStep }),
                textCell(task.assignee),
                h('td', { className: 'workpai-project-task-date' }, task.dueOn ?? ''),
                h('td', { className: 'workpai-project-task-date' }, task.completedOn ?? ''),
                h('td', null, task.artifacts.length > 0 && h('button', { type: 'button', className: 'workpai-project-task-link',
                  onClick: () => void detail(task.id), 'aria-label': uiText('查看「{0}」的关联产物', 'View artifacts for “{0}”', task.title) },
                  h('span', { className: 'workpai-project-task-preview' }, artifactLabel(task.artifacts[0])),
                  task.artifacts.length > 1 && h('small', null, uiText('共 {0} 项', '{0} artifacts', task.artifacts.length)))),
                h(TaskPreviewCell, { value: task.notes }))))))),
        data && data.total > pageSize && h('footer', { className: 'workpai-project-board-actions' },
          h(Button, { size: 'sm', disabled: !page, onClick: () => setPage(value => value - 1) }, uiText('上一页', 'Previous')),
          h('span', null, (page + 1) + ' / ' + Math.ceil(data.total / pageSize)),
          h(Button, { size: 'sm', disabled: (page + 1) * pageSize >= data.total, onClick: () => setPage(value => value + 1) }, uiText('下一页', 'Next'))),
        panel && h(Modal, {
          key: panel.mode, open: true, title: heading[panel.mode] ?? '', closeLabel: uiText('关闭', 'Close'), onClose: () => { if (!busy) closePanel(); },
          tone: deletingGroup ? 'warning' : undefined,
          description: deletingGroup ? uiText('删除「{0}」后，该组的事项会归到「未分组」，任务内容会保留。', 'Deleting “{0}” moves its tasks to Ungrouped and keeps their contents.', panel.group.name) : undefined,
          className: 'workpai-glass-dialog workpai-project-task-modal' + (['group', 'deleteGroup'].includes(panel.mode) ? ' is-compact' : ''),
          contentClassName: 'workpai-project-task-modal-content',
          footer: h(Fragment, null,
            h(Button, { variant: 'outline', disabled: busy, onClick: closePanel, ...{ 'data-modal-autofocus': deletingGroup ? '' : undefined } },
              panel.mode === 'detail' ? uiText('关闭', 'Close') : uiText('取消', 'Cancel')),
            deletingGroup ? h(Button, { variant: 'primary', disabled: busy, onClick: () => void change('deleteGroup', {
              requestId: crypto.randomUUID(), groupId: panel.group.id, expectedRevision: panel.group.revision,
            }) }, busy ? uiText('正在删除…', 'Deleting…') : uiText('确认删除', 'Delete'))
              : panel.mode === 'detail' ? h(Button, { type: 'button', variant: 'primary', onClick: () => open({ mode: 'edit', item: panel.item }) }, uiText('编辑事项', 'Edit task'))
              : h(Button, { variant: 'primary', type: 'submit', form: 'workpai-project-task-editor', disabled: busy }, busy ? uiText('正在保存…', 'Saving…') : uiText('保存', 'Save'))),
        }, panelError && h('p', { role: 'alert' }, panelError),
        deletingGroup ? null : panel.mode === 'group' ? h(GroupEditor, { groups, groupId: panel.groupId, busy,
          confirmDelete: group => open({ mode: 'deleteGroup', group }), submit: (group, name) => void change(group ? 'renameGroup' : 'createGroup', {
          requestId: crypto.randomUUID(), name, ...(group && { groupId: group.id, expectedRevision: group.revision }),
        }) }) : panel.mode !== 'detail' ? h(TaskEditor, { item: overlay, groups, submit: saveTask }) : overlay && h('div', { className: 'workpai-project-task-detail' },
          h('div', { className: 'workpai-project-task-detail-status' }, h(TaskStatus, { status: overlay.status }),
            [groupsById.get(overlay.groupId), overlay.priority && uiText('{0}优先级', '{0} priority', priorities[overlay.priority]),
              overlay.dueOn && uiText('计划 ', 'Due ') + overlay.dueOn].filter(Boolean).join(' · ')),
          h('dl', { className: 'workpai-project-task-metadata' },
            h('dt', null, uiText('任务编号', 'Task ID')), h('dd', null, h('code', null, overlay.id),
              h(Button, { size: 'sm', onClick: () => copy(overlay.id) }, uiText('复制编号', 'Copy ID'))),
            h('dt', null, uiText('更新时间', 'Updated')), h('dd', null, h('time', { dateTime: overlay.updatedAt }, formatDateTime[uiText('zh', 'en') === 'zh' ? 'zh' : 'en'].format(new Date(overlay.updatedAt)))),
            overlay.completedOn && h(Fragment, null,
              h('dt', null, uiText('实际完成', 'Completed on')), h('dd', null, h('time', { dateTime: overlay.completedOn }, overlay.completedOn)))),
          ...[[uiText('执行者', 'Assignee'), overlay.assignee], [uiText('目标', 'Goal'), overlay.goal], [uiText('当前进展', 'Progress'), overlay.progress], [uiText('下一步', 'Next step'), overlay.nextStep],
            [uiText('暂停或受阻原因', 'Reason for pause or blocker'), overlay.blocker], [uiText('备注', 'Notes'), overlay.notes], [uiText('原计划安排', 'Original schedule'), overlay.schedule && schedules[overlay.schedule]]].filter(([, value]) => value)
            .map(([label, value]) => h('section', { key: label }, h('h3', null, label), h('p', null, value))),
          overlay.acceptance.length > 0 && h('section', null, h('h3', null, uiText('验收条件', 'Acceptance criteria')),
            h('ul', null, overlay.acceptance.map((condition, index) => h('li', { key: index }, condition)))),
          overlay.plans.filter(plan => plan.evidence.length).map(plan => h('section', { key: plan.id },
            h('h3', null, plan.id === overlay.planId ? uiText('交付与证据', 'Deliverables and evidence') : uiText('历史方案证据', 'Previous plan evidence')),
            h('ul', null, plan.evidence.map((item, index) => h('li', { key: index },
              item.kind === 'link' ? h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, artifactLabel(item))
                : ['git', 'file'].includes(item.kind) ? h(Fragment, null, item.label && h('p', null, item.label),
                  h('code', null, artifactValue(item)), h(Button, { size: 'sm', onClick: () => copy(artifactValue(item)) }, uiText('复制', 'Copy')))
                  : h(Fragment, null, (item.progress || item.label) && h('p', null, item.progress || item.label),
                  item.kind === 'artifact' && h('code', null, item.ref),
                  item.verified && h('p', null, item.verified),
                  h(Button, { size: 'sm', onClick: () => void openEvidence(item.source) }, uiText('查看出处', 'View source')))))))),
          overlay.history.length > 0 && h('section', null, h('h3', null, uiText('变更记录', 'Change history')),
            h('ul', null, overlay.history.slice().reverse().map(change => h('li', { key: change.revision },
              h('time', { dateTime: change.at }, new Date(change.at).toLocaleString(uiText('zh-CN', 'en-US'))), ' · ',
              change.note || (change.fields.status ? statuses[change.fields.status] : uiText('更新任务', 'Update task')))))))));
    }

    return { ProjectManagementToggle, ProjectTaskBoard };
  },
});
