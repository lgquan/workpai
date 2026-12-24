import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type {
  ArchiveContext, ArchiveProps, ArchiveRow, Confirmation, CreationTimes, DialogProps, Failure, FilterProps,
  Group, ListProps, Pending, SearchResult,
} from './client-contract.js';

window.__ModuleLoader__.load({
  id: 'session-archive',
  factory: require => {
    const { createElement: h, Fragment, useCallback, useEffect, useState, useSyncExternalStore } = require('react');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    let uiLocale: ArchiveContext['locale'];
    const subscribeLanguage = (notify: () => void) => uiLocale.subscribe(notify);
    const currentLanguage = () => uiLocale.getSnapshot().active;
    const useUiLocale = () => useSyncExternalStore(subscribeLanguage, currentLanguage);
    function uiText(zh: string, en: string, ...values: (number | string)[]) {
      const text = uiLocale.resolveText({ zh, en });
      return values.length ? text.replace(/\{(\d+)\}/gu, (_, index) => String(values[Number(index)])) : text;
    }
    const {
      Button, IconChevronDownOutlineRegular, IconTrashOutlineRegular, Menu, Modal,
    } = require('@deepseek-ai/dsh-client-ui-primitives');
    const titleOrder = { zh: new Intl.Collator('zh-CN', { numeric: true }), en: new Intl.Collator('en-US', { numeric: true }) };
    const archiveApi = '/api/session-archive';
    const sorts = [
      { id: 'archived', get label() { return uiText('最近归档', 'Recently archived'); } },
      { id: 'updated', get label() { return uiText('更新时间', 'Updated'); } },
      { id: 'created', get label() { return uiText('创建时间', 'Date created'); } },
      { id: 'title', get label() { return uiText('按标题', 'Title'); } },
    ];
    const ranges = [
      { id: 'all', get label() { return uiText('全部时间', 'All time'); } },
      { id: '7', get label() { return uiText('近 7 天', 'Last 7 days'); } },
      { id: '30', get label() { return uiText('近 30 天', 'Last 30 days'); } },
      { id: '90', get label() { return uiText('近 90 天', 'Last 90 days'); } },
      { id: '365', get label() { return uiText('近一年', 'Past year'); } },
      { id: 'before30', get label() { return uiText('30 天以前', 'Over 30 days ago'); } },
      { id: 'before90', get label() { return uiText('90 天以前', 'Over 90 days ago'); } },
      { id: 'before365', get label() { return uiText('一年前', 'Over a year ago'); } },
      { id: 'custom', get label() { return uiText('自定义范围', 'Custom range'); } },
    ];

    function ArchiveMenu({ label, title, value, items, onChange, disabled }: FilterProps) {
      const [open, setOpen] = useState(false);
      return h(Menu, {
        open, items, selectedId: value, onClose: () => setOpen(false), portal: true, compact: true,
        className: 'workpai-session-archive-menu',
        onSelect: id => { setOpen(false); onChange(id); },
        anchor: h(Button, {
          className: 'workpai-session-archive-filter', variant: 'outline', size: 'sm', disabled, title: title || label,
          'aria-haspopup': 'menu', 'aria-expanded': open,
          onClick: () => setOpen(previous => !previous),
        }, h('span', null, label), h(IconChevronDownOutlineRegular, { size: 12 })),
      });
    }

    function useStore<T>(store: ObservableSnapshot<T>) {
      const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
      const getSnapshot = useCallback(() => store.getSnapshot(), [store]);
      return useSyncExternalStore(subscribe, getSnapshot);
    }

    function record(value: unknown): value is Record<string, unknown> {
      return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    function useArchiveSearch(query: string, revision: string) {
      const [result, setResult] = useState<SearchResult | null>(null);
      useEffect(() => {
        if (!query) return;
        const controller = new AbortController();
        const { signal } = controller;
        const timer = setTimeout(async () => {
          try {
            const response = await fetch(`${archiveApi}/search?${new URLSearchParams({ q: query })}`, { signal });
            if (!response.ok) throw new Error();
            const data: unknown = await response.json();
            if (!record(data) || !Array.isArray(data.ids)
              || !data.ids.every((id: unknown) => typeof id === 'string')) throw new Error();
            const ids: string[] = data.ids;
            const partial = data.partial === true;
            if (!signal.aborted) setResult({ query, revision, ids: new Set(ids), partial });
          } catch {
            if (!signal.aborted) setResult({ query, revision, error: true });
          }
        }, 250);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [query, revision]);
      return query && result?.query === query && result.revision === revision
        ? result : null;
    }

    function useCreationTimes(enabled: boolean, archiveIds: string) {
      const [metadata, setMetadata] = useState<CreationTimes | null>(null);
      useEffect(() => {
        if (!enabled || metadata?.archiveIds === archiveIds) return;
        const controller = new AbortController();
        const { signal } = controller;
        fetch(`${archiveApi}/metadata`, { signal }).then(async response => {
          if (!response.ok) throw new Error();
          const data: unknown = await response.json();
          if (!record(data) || !record(data.createdAt)) throw new Error();
          const createdAt: Record<string, number> = Object.create(null);
          for (const [id, value] of Object.entries<unknown>(data.createdAt)) {
            if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error();
            createdAt[id] = value;
          }
          if (!signal.aborted) setMetadata({ archiveIds, createdAt });
        }).catch(() => {
          if (!signal.aborted) setMetadata({ archiveIds, error: true });
        });
        return () => controller.abort();
      }, [archiveIds, enabled, metadata]);
      return metadata?.archiveIds === archiveIds ? metadata : null;
    }

    function dateBounds(range: string, startDate: string, endDate: string): [number, number] {
      if (range === 'all') return [-Infinity, Infinity];
      if (range === 'custom') {
        const start = startDate ? new Date(`${startDate}T00:00:00`) : null;
        const end = endDate ? new Date(`${endDate}T00:00:00`) : null;
        end?.setDate(end.getDate() + 1);
        return [start?.getTime() ?? -Infinity, end?.getTime() ?? Infinity];
      }
      const now = new Date();
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - Number(range.replace('before', '')) + 1);
      if (range.startsWith('before')) return [-Infinity, start.getTime()];
      const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      return [start.getTime(), end.getTime()];
    }

    async function deleteArchivedSession(uiWorkspace: ArchiveContext['uiWorkspace'], id: string) {
      try {
        uiWorkspace.closeArchivePreview(id);
        const response = await fetch(`${archiveApi}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (response.status === 204) return '';
        const failure: unknown = await response.json().catch(() => null);
        return record(failure) && typeof failure.error === 'string' && failure.error ? failure.error : uiText('删除失败，请重试。', 'Could not delete. Try again.');
      } catch {
        return uiText('无法连接本地会话服务，请重试。', 'Could not connect to the local chat service. Try again.');
      }
    }

    function DeleteDialog({ confirmation, progress, error, closeConfirmation, deleteSessions }: DialogProps) {
      const deleting = progress > 0;
      const autofocus = { 'data-modal-autofocus': '' };
      const confirmationDescription = confirmation?.batch ? uiText('将永久删除选中的 {0} 条会话记录。', 'This permanently deletes the selected chats ({0}).', confirmation.targets.length)
        : confirmation && uiText('将永久删除「{0}」的会话记录。', 'This permanently deletes “{0}”.', confirmation.targets[0].title);
      return h(Modal, {
          open: confirmation !== null,
          tone: 'warning',
          title: confirmation?.batch ? uiText('批量永久删除会话？', 'Permanently delete selected chats?') : uiText('永久删除会话？', 'Permanently delete chat?'),
          description: confirmationDescription ? uiText('{0}相关子会话和执行记录会一并删除。此操作无法撤销。工作区文件和共享附件会保留。',
            '{0} This also deletes related subchats and execution records. This cannot be undone. Workspace files and shared attachments are kept.', confirmationDescription) : '',
          closeLabel: uiText('关闭', 'Close'),
          onClose: closeConfirmation,
          footer: h('div', { className: 'workpai-session-archive-confirm-actions' },
            h(Button, { variant: 'outline', ...autofocus, disabled: deleting, onClick: closeConfirmation }, uiText('取消', 'Cancel')),
            h(Button, {
              variant: 'primary', className: confirmation?.batch ? 'workpai-session-archive-danger' : undefined,
              disabled: deleting, onClick: deleteSessions,
            }, uiText('永久删除', 'Delete permanently'))),
        }, deleting && confirmation && h('p', { role: 'status' }, uiText('正在删除 {0} / {1}…', 'Deleting {0} of {1}…', progress, confirmation.targets.length)),
        error && h('p', { className: 'workpai-session-archive-error', role: 'alert' }, error));
    }

    function installArchiveMenu(ctx: ArchiveContext) {
      const pending = createSnapshotStore<Pending | null>(null);
      const key = 'workpai.archive.delete';
      const stopIcon = ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
        name: 'contextMenu.icon', key,
      }, IconTrashOutlineRegular));
      const stopMenu = ctx.contextMenus.register({
        id: key, target: 'session', order: 650,
        observe: () => [ctx.workspaces.list, ctx.locale],
        resolve({ sessionId, displayTitle }) {
          if (!ctx.workspaces.list.getSnapshot().archivedSessionIds.includes(sessionId)) return [];
          return [{
            id: 'delete', label: uiText('永久删除', 'Delete permanently'),
            icon: { key }, danger: true, afterContent: true,
            run: () => pending.set({ id: sessionId, title: displayTitle || sessionId }),
          }];
        },
      });
      const stopDialog = ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: key,
      }, function ArchiveMenuDialog() {
        const target = useStore(pending);
        useUiLocale();
        if (!target) return null;
        return h(DeleteDialog, {
          confirmation: { targets: [target] }, progress: target.deleting ? 1 : 0, error: target.error,
          closeConfirmation() { if (!pending.getSnapshot()?.deleting) pending.set(null); },
          async deleteSessions() {
            if (pending.getSnapshot() !== target || target.deleting) return;
            pending.set({ ...target, deleting: true });
            const error = await deleteArchivedSession(ctx.uiWorkspace, target.id);
            pending.set(error ? { ...target, error } : null);
          },
        });
      }));
      return () => { stopDialog(); stopMenu(); stopIcon(); };
    }

    function ArchiveList({ groups, archiveIds, sort, query, ready, renderRows, workspaces, uiWorkspace }: ArchiveProps) {
      useUiLocale();
      const [project, setProject] = useState('all');
      const [range, setRange] = useState('all');
      const [startDate, setStartDate] = useState('');
      const [endDate, setEndDate] = useState('');
      const [expansion, setExpansion] = useState<Record<string, boolean>>({});
      const [checked, setChecked] = useState<Set<string> | null>(null);
      const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
      const [progress, setProgress] = useState(0);
      const [notice, setNotice] = useState('');
      const [failures, setFailures] = useState<Failure[]>([]);
      const deleting = progress > 0;
      const revision = query || sort === 'created' ? JSON.stringify(archiveIds) : '';
      const bodySearch = useArchiveSearch(query, revision);
      const searching = Boolean(query && !bodySearch);
      const metadata = useCreationTimes(sort === 'created', revision);
      const projects = [{ id: 'all', label: uiText('所有项目', 'All projects') },
        ...groups.map(group => ({ id: group.key, label: group.title }))];
      const activeProject = projects.find(item => item.id === project);
      const projectMissing = ready && !activeProject;
      const [start, end] = dateBounds(range, startDate, endDate);
      const invalidRange = !(start < end);
      const filtered = Boolean(query || project !== 'all' || range !== 'all');
      const pending = !ready || searching || invalidRange;
      const needle = query.toLocaleLowerCase();
      const compareTitles = titleOrder[uiText('zh', 'en') === 'zh' ? 'zh' : 'en'].compare;
      const created = metadata?.createdAt;
      const visible: Group[] = [];
      for (const group of groups) {
        if (project !== 'all' && project !== group.key) continue;
        const projectMatches = group.workspaceId !== undefined && group.title.toLocaleLowerCase().includes(needle);
        const nodes = group.nodes.filter(node => {
          if (range !== 'all' && (!node.updatedAt || node.updatedAt < start || node.updatedAt >= end)) return false;
          return !query || projectMatches || node.title.toLocaleLowerCase().includes(needle)
            || node.id.toLowerCase().includes(needle) || bodySearch?.ids?.has(node.id);
        });
        if (!nodes.length || invalidRange) continue;
        if (sort === 'updated') nodes.sort((a, b) => b.updatedAt - a.updatedAt);
        if (sort === 'created' && created) nodes.sort((a, b) => (created[b.id] ?? 0) - (created[a.id] ?? 0));
        if (sort === 'title') nodes.sort((a, b) => compareTitles(a.title, b.title));
        visible.push({ ...group, nodes });
      }
      // Selection includes collapsed rows, and only rows matching the current filters.
      const rows = visible.flatMap(group => group.nodes);
      const selected = checked ? rows.filter(row => checked.has(row.id)) : [];
      const allSelected = rows.length > 0 && selected.length === rows.length;
      useEffect(() => {
        setExpansion({});
        setChecked(null);
      }, [query, project, range, startDate, endDate]);
      useEffect(() => {
        if (projectMissing && !confirmation) setProject('all');
      }, [projectMissing, confirmation]);

      function selectRow(node: ArchiveRow) {
        return h('label', { className: 'workpai-session-archive-row', key: node.id, 'data-row-key': 'session:' + node.id, title: node.title },
          h('input', {
            type: 'checkbox', checked: checked?.has(node.id), disabled: pending || deleting,
            onChange(event) {
              const next = new Set(checked);
              if (event.target.checked) next.add(node.id);
              else next.delete(node.id);
              setChecked(next);
            },
          }), h('span', null, node.title));
      }

      async function deleteSessions() {
        if (!confirmation || deleting) return;
        const failed: Failure[] = [];
        const targets = confirmation.targets;
        for (const [index, { id, title }] of targets.entries()) {
          setProgress(index + 1);
          const archived = workspaces.list.getSnapshot().archivedSessionIds.includes(id);
          const reason = archived ? await deleteArchivedSession(uiWorkspace, id) : uiText('会话已从归档移出。', 'Chat restored from archive.');
          if (reason) failed.push({ id, title, reason });
        }
        const count = targets.length - failed.length;
        const summary = [];
        if (count) summary.push(uiText('已永久删除 {0} 条会话', 'Permanently deleted chats: {0}', count));
        if (failed.length) summary.push(uiText('{0} 条未能删除', 'Failed to delete: {0}', failed.length));
        setFailures(failed);
        setNotice(summary.join(uiText('，', ', ')) + uiText('。', '.'));
        setChecked(failed.length ? new Set(failed.map(row => row.id)) : null);
        setConfirmation(null);
        setProgress(0);
      }

      const selection = checked && h('div', { className: 'workpai-session-archive-selection' },
        h('label', { title: uiText('全选当前结果（含收起的分组）', 'Select all matches, including collapsed groups') },
          h('input', {
            type: 'checkbox', checked: allSelected, disabled: pending || !rows.length || deleting,
            ref: input => { if (input) input.indeterminate = selected.length > 0 && !allSelected; },
            onChange: event => setChecked(event.target.checked ? new Set(rows.map(row => row.id)) : new Set()),
          }), uiText('全选', 'Select all')),
        h(Button, { size: 'sm', variant: 'primary', className: 'workpai-session-archive-danger',
          disabled: pending || !selected.length || deleting,
          onClick: () => setConfirmation({ targets: selected, batch: true }),
        }, uiText('永久删除（{0}）', 'Delete ({0})', selected.length)),
        h(Button, { size: 'sm', variant: 'outline', disabled: deleting, onClick: () => setChecked(null) }, uiText('取消', 'Cancel')));
      const filters = !checked && h('div', { className: 'workpai-session-archive-filters' },
        h(ArchiveMenu, { label: (activeProject ?? projects[0]).label, items: projects, value: project, onChange: setProject }),
        h(ArchiveMenu, { label: range === 'all' ? uiText('时间范围', 'Time range') : ranges.find(item => item.id === range)?.label ?? range,
          title: uiText('按最后更新时间筛选', 'Filter by last update'), items: ranges, value: range, onChange: setRange }),
        h(Button, { size: 'sm', variant: 'outline', disabled: pending || !rows.length,
          onClick() { setChecked(new Set()); setNotice(''); setFailures([]); },
        }, uiText('多选', 'Select')));
      const dates = !checked && range === 'custom' && h('div', { className: 'workpai-session-archive-dates' },
        h('label', null, uiText('开始日期', 'From'), h('input', { type: 'date', value: startDate, onChange: event => setStartDate(event.target.value) })),
        h('label', null, uiText('结束日期', 'To'), h('input', { type: 'date', value: endDate, 'aria-invalid': invalidRange, onChange: event => setEndDate(event.target.value) })));
      const status = (text: string) => text && h('p', { className: 'workpai-session-archive-notice', role: 'status' }, text);
      return h(Fragment, null,
        h('div', { className: 'workpai-session-archive-tools' }, selection || filters, dates),
        invalidRange && h('p', { className: 'workpai-session-archive-error', role: 'alert' }, uiText('结束日期不能早于开始日期。', 'End date must be on or after start date.')),
        searching && status(uiText('正在搜索会话正文…', 'Searching messages…')),
        bodySearch?.error && status(uiText('正文搜索暂不可用。', 'Message search unavailable.')),
        bodySearch?.partial && status(uiText('部分会话正文未能检索。', 'Some messages could not be searched.')),
        sort === 'created' && metadata?.error && status(uiText('创建时间暂不可用，当前按最近归档排序。', 'Creation dates unavailable. Showing recently archived first.')),
        status(notice),
        failures.length > 0 && h('ul', { className: 'workpai-session-archive-failures' },
          failures.map(({ id, title, reason }) => h('li', { key: id }, uiText('「{0}」{1}', '“{0}” {1}', title, reason)))),
        renderRows({ groups: visible, selectRow: checked ? selectRow : undefined,
          emptyLabel: pending ? '' : filtered ? uiText('没有符合条件的会话', 'No matching chats') : undefined,
          expanded: (key, stored) => filtered ? expansion[key] ?? true : stored,
          toggle(key, value, persist) {
            if (filtered) setExpansion(previous => ({ ...previous, [key]: value }));
            else persist(key, value);
          },
        }),
        h(DeleteDialog, { confirmation, progress, closeConfirmation() { if (!deleting) setConfirmation(null); }, deleteSessions }));
    }

    return {
      inject: ['locale', 'slots', 'workspaces', 'uiWorkspace', 'contextMenus'],
      apply(ctx) {
        uiLocale = ctx.locale;
        const stopMenu = installArchiveMenu(ctx);
        const archive = {
          sorts,
          List: (props: ListProps) => h(ArchiveList, { ...props, workspaces: ctx.workspaces, uiWorkspace: ctx.uiWorkspace }),
        };
        window.workPaiArchive = archive;

        return () => {
          if (window.workPaiArchive === archive) delete window.workPaiArchive;
          stopMenu();
        };
      },
    };
  },
});
