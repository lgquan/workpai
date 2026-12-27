import type { ClientRequire, UiText } from './contracts.js';
import type { UiContext, UiRuntime } from './runtime.js';
import type { ChangesRange, ChangesStore, ChangesSummary } from './session-panel-store.js';
import { rangeDescription } from './session-panel.js';

const kind = 'workpai-changes';
const prefix = `dsh-resource://${kind}/session/`;
const address = (sessionId: string) => prefix + encodeURIComponent(sessionId);

type Reason = 'binary' | 'too-large' | 'conflict' | 'restricted' | 'staged' | 'mode' | 'submodule';
type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked' | 'conflict' | 'staged' | 'mode' | 'submodule';
interface FileRow {
  id: string;
  path: string;
  oldPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  reason?: Reason;
}
interface FileList { revision: string; files: FileRow[]; partial: boolean }
interface FileDiff { revision: string; fileId: string; patch: string; reason?: Reason }
interface Review {
  summary?: ChangesSummary;
  loading?: boolean;
  files?: FileRow[];
  selected?: FileRow;
  diff?: FileDiff;
  missing?: boolean;
  error?: 'summary' | 'files' | 'diff' | 'expired' | 'changing';
}
interface Selection { path?: string }

/** Keep the selected path across scans, but never let a file ID outlive its revision. */
export function createChangesReview(sessionId: string, store: ChangesStore, request = fetch, choice: Selection = {}) {
  const source = store.observe(sessionId);
  let snapshot: Review & { range: ChangesRange } = { range: source.getSnapshot().range };
  let retryAfterScan = false;
  let suspended: 'files' | 'diff' | undefined;
  // One immediate retry per complete review, not per revision. A continuously
  // edited file may already be out of date by the time its patch arrives.
  let canRescan = true;
  let controller: AbortController | undefined;
  let unsubscribe: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function publish(next: Review) {
    snapshot = { ...next, range: source.getSnapshot().range };
    for (const listener of listeners) listener();
  }

  async function load(summary: Extract<ChangesSummary, { available: true }>, file?: FileRow) {
    const { revision, range } = summary;
    const params = new URLSearchParams({ sessionId, revision, range });
    if (file) params.set('fileId', file.id);
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const endpoint = file ? 'diff' : 'files';
    try {
      const response = await request(`/api/workspace/changes/${endpoint}?${params}`, { signal, cache: 'no-store' });
      if (signal.aborted) return;
      if (response.status === 409) {
        if (!canRescan) {
          publish({ summary, error: 'changing' });
          return;
        }
        canRescan = false;
        publish({ summary, error: 'expired' });
        store.refresh(sessionId);
        return;
      }
      if (!response.ok) throw new Error('Review unavailable');
      const body = await response.json() as FileList | FileDiff;
      if (signal.aborted) return;
      if (body.revision !== revision) throw new Error('Mismatched revision');
      if (file) {
        if (!('fileId' in body) || body.fileId !== file.id || typeof body.patch !== 'string') throw new Error('Mismatched file');
        canRescan = true;
        publish({ ...snapshot, diff: body });
      } else {
        if (!('files' in body) || !Array.isArray(body.files)) throw new Error('Invalid file list');
        const selected = body.files.find(row => row.path === choice.path);
        const missing = !!choice.path && !selected;
        choice.path = selected?.path;
        if (!selected || selected.reason) canRescan = true;
        publish({ ...snapshot, files: body.files, selected, missing });
        if (selected && !selected.reason) void load(summary, selected);
      }
    } catch {
      if (!signal.aborted) publish({ ...snapshot, error: endpoint });
    }
  }

  function sync() {
    const { summary, range, error, loading, paused } = source.getSnapshot();
    if (range !== snapshot.range) {
      controller?.abort();
      suspended = undefined;
      retryAfterScan = false;
      canRescan = true;
      if (!summary?.available) return publish({ loading });
    }
    if (paused) {
      controller?.abort();
      if (snapshot.summary?.available && !snapshot.error) {
        if (!snapshot.files) suspended = 'files';
        else if (snapshot.selected && !snapshot.selected.reason && !snapshot.diff) suspended = 'diff';
      }
      return;
    }
    if ((retryAfterScan || suspended) && loading) return;
    const resume = suspended;
    suspended = undefined;
    retryAfterScan = false;
    if (error || !summary?.available) {
      controller?.abort();
      publish({ summary, error: error ? 'summary' : undefined, loading });
      return;
    }
    const previous = snapshot.summary;
    if (previous?.available && previous.range === range && previous.revision === summary.revision && snapshot.error !== 'summary') {
      if (loading !== snapshot.loading) publish({ ...snapshot, loading });
      if (resume) void load(summary, resume === 'diff' ? snapshot.selected : undefined);
      return;
    }
    controller?.abort();
    if (!summary.fileCount) {
      canRescan = true;
      publish({ summary, loading, files: [], missing: !!choice.path });
      choice.path = undefined;
      return;
    }
    publish({ summary, loading });
    void load(summary);
  }

  return {
    getSnapshot: () => snapshot,
    setRange: source.setRange,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        unsubscribe = source.subscribe(sync);
        sync();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          unsubscribe?.();
          controller?.abort();
          suspended = undefined;
          snapshot = { range: source.getSnapshot().range };
        }
      };
    },
    select(path?: string) {
      const { summary, files } = snapshot;
      if (!summary?.available || !files) return;
      const selected = files.find(file => file.path === path);
      controller?.abort();
      choice.path = selected?.path;
      publish({ summary, loading: snapshot.loading, files, selected });
      if (selected && !selected.reason) void load(summary, selected);
    },
    refresh() {
      canRescan = true;
      if (snapshot.error) {
        controller?.abort();
        retryAfterScan = true;
        publish({ loading: true });
      }
      store.refresh(sessionId);
    },
  };
}

function statusText(t: UiText, status: FileStatus) {
  switch (status) {
    case 'added': return t('新增', 'Added');
    case 'deleted': return t('删除', 'Deleted');
    case 'renamed': return t('重命名', 'Renamed');
    case 'untracked': return t('未跟踪', 'Untracked');
    case 'conflict': return t('冲突', 'Conflict');
    case 'staged': return t('暂存区', 'Index');
    case 'mode': return t('模式', 'Mode');
    case 'submodule': return t('子模块', 'Submodule');
    default: return t('修改', 'Modified');
  }
}

function unavailable(t: UiText, reason?: Reason) {
  switch (reason) {
    case 'binary': return t('二进制文件，无法预览文本差异。', 'Text comparison is unavailable for binary files.');
    case 'too-large': return t('文件过大，无法预览。', 'This file is too large to preview.');
    case 'conflict': return t('请先解决此文件的合并冲突。', 'Resolve the merge conflict to preview this file.');
    case 'restricted': return t('此文件无法安全预览。', 'This file cannot be previewed safely.');
    case 'staged': return t('暂存区有变化，工作目录与比较基准内容相同。', 'Index changes only. The working copy matches the baseline.');
    case 'mode': return t('仅文件模式有变化。', 'Only the file mode changed.');
    case 'submodule': return t('子模块引用已更改。', 'The submodule reference changed.');
    default: return t('没有文本差异。', 'No text changes.');
  }
}

// The DSH DiffBlock recomputes an edit script from two strings. Keep the Git
// hunks and original line numbers, including a literal +++ or --- inside a hunk.
function patchLines(patch: string, limit: number) {
  const lines: { old?: number; next?: number; marker: string; text: string }[] = [];
  let old = 0, next = 0, offset = 0;
  let inHunk = false;
  while (offset < patch.length && lines.length < limit) {
    const end = patch.indexOf('\n', offset);
    const line = patch.slice(offset, end === -1 ? patch.length : end).replace(/\r$/u, '');
    offset = end === -1 ? patch.length : end + 1;
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (header) {
      old = Number(header[1]);
      next = Number(header[2]);
      inHunk = true;
      lines.push({ marker: '@', text: line });
    } else if (inHunk && /^[+ -]/u.test(line)) {
      const marker = line[0];
      lines.push({ old: marker === '+' ? undefined : old++, next: marker === '-' ? undefined : next++, marker, text: line.slice(1) });
    } else if (inHunk && line.startsWith('\\')) {
      lines.push({ marker: '@', text: line });
    }
  }
  return { lines, more: offset < patch.length };
}

interface TabActions {
  bindCommands(operations: { refresh: () => void }): () => void;
}
interface TabProps {
  sessionId: string;
  useTabInfo(): { tab: { contentId: string; visible: boolean; actions: TabActions; signal: AbortSignal } };
}

export function registerChangesTab(ctx: UiContext, runtime: UiRuntime, require: ClientRequire, store: ChangesStore) {
  const { createElement: h, useEffect, useMemo, useState, useSyncExternalStore } = require('react');
  const { IconRefreshOutlineRegular, IconCloseOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives');
  const { uiText: t, useUiLocale } = runtime;
  // Only keep the selected path while a tab is hidden. DSH owns the signal for
  // the tab's lifetime, including moves between floating and docked panes.
  const choices = new WeakMap<AbortSignal, Selection>();
  const title = () => t('Git 更改', 'Git changes');
  const note = (text: string, error = false) => h('p', { className: 'wp-ct-note', role: error ? 'alert' : 'status' }, text);

  function Patch({ patch }: { patch: string }) {
    const [limit, setLimit] = useState(500);
    const { lines, more } = useMemo(() => patchLines(patch, limit), [patch, limit]);
    if (!lines.length) return note(unavailable(t));
    return h('div', { className: 'wp-ct-patch', tabIndex: 0, 'aria-label': t('代码差异', 'Code changes') },
      lines.map(({ old, next, marker, text }, key) => marker === '@'
        ? h('div', { className: 'wp-ct-hunk', key }, text)
        : h('div', { className: 'wp-ct-line', key, 'data-change': marker },
          h('span', null, old), h('span', null, next), h('span', null, marker), h('code', null, text))),
      more && h('button', { type: 'button', onClick: () => setLimit(n => n + 500) }, t('显示更多行', 'Show more lines')));
  }

  function ReviewBody({ sessionId, actions, signal }: { sessionId: string; actions: TabActions; signal: AbortSignal }) {
    const locale = useUiLocale();
    const fmt = useMemo(() => new Intl.NumberFormat(locale), [locale]);
    const review = useMemo(() => {
      const choice = choices.get(signal) ?? {};
      choices.set(signal, choice);
      return createChangesReview(sessionId, store, fetch, choice);
    }, [sessionId, signal]);
    useEffect(() => actions.bindCommands({ refresh: review.refresh }), [actions, review]);
    const { summary, range, files, selected, diff, loading, missing, error } = useSyncExternalStore(review.subscribe, review.getSnapshot);
    const [limit, setLimit] = useState(200);
    const visibleFiles = Math.max(limit, selected && files ? files.indexOf(selected) + 1 : 0);
    const ready = summary?.available && error !== 'summary' ? summary : undefined;
    const totals = (item: Pick<FileRow, 'additions' | 'deletions'>) => h('span', { className: 'wp-ct-totals' },
      h('span', null, '+' + fmt.format(item.additions)), h('span', null, '−' + fmt.format(item.deletions)));
    const fullName = (file: FileRow) => file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
    const refresh = t('刷新', 'Refresh');
    const close = t('返回文件列表', 'Back to files');
    const branch = ready && `${ready.repository} · ${ready.detached ? 'HEAD @ ' : ''}${ready.branch}`;
    const reason = selected?.reason ?? diff?.reason;
    return h('section', { className: 'wp-ct', 'data-workpai-changes-tab': '', 'aria-label': title() },
      h('style', null, css),
      h('header', null,
        h('span', { className: 'wp-ct-name', title: branch }, branch || title()),
        ready && h('span', null, t('{0} 个文件', ready.fileCount === 1 ? '{0} file' : '{0} files', fmt.format(ready.fileCount))),
        ready && totals(ready),
        h('button', { type: 'button', title: refresh, 'aria-label': refresh, onClick: review.refresh, disabled: !!loading },
          h(IconRefreshOutlineRegular, { size: 15 }))),
      h('div', { className: 'wp-ct-range', role: 'group', 'aria-label': t('更改范围', 'Change range') },
        h('button', { type: 'button', 'aria-pressed': range === 'all',
          title: ready?.range === 'all' ? rangeDescription(t, ready)
            : t('包括已提交但尚未推送的更改', 'Include commits that have not been pushed'),
          onClick: () => review.setRange('all') }, t('全部更改', 'All changes')),
        h('button', { type: 'button', 'aria-pressed': range === 'uncommitted',
          onClick: () => review.setRange('uncommitted') }, t('未提交更改', 'Uncommitted changes'))),
      ready?.range === 'all' && !ready.upstream && note(rangeDescription(t, ready)),
      ready?.scoped && note(t('仅当前项目目录', 'Current project directory only')),
      ready?.partial && note(t('部分统计，部分文件未计入。', 'Partial totals. Some files were omitted.')),
      missing && note(t('所选文件已不在变更列表中。', 'The selected file is no longer listed.')),
      error && note(error === 'changing' ? t('文件持续变化，请稍后刷新。', 'Files are changing. Refresh again shortly.')
        : error === 'expired' && loading ? t('文件有变化，正在刷新。', 'Files changed. Refreshing…')
        : t('无法读取更改，请刷新重试。', 'Could not load changes. Refresh to retry.'), true),
      !error && !files && note(summary?.available === false ? t('当前项目没有可用的 Git 仓库。', 'No Git repository available.')
        : !summary && loading === false ? t('当前会话无法查看工作目录。', 'This session has no available working directory.')
          : t('正在读取更改…', 'Loading changes…')),
      files?.length === 0 && !ready?.partial && note(ready?.staged
        ? t('暂存区有变化，净增删为零。', 'Index changes only. No net line changes.')
        : ready?.upstream ? t('无更改', 'No changes') : t('无未提交更改', 'No uncommitted changes')),
      files && files.length > 0 && h('div', { className: 'wp-ct-body', 'data-selected': !!selected },
        h('div', { className: 'wp-ct-files' },
          files.slice(0, visibleFiles).map(file => {
            const status = statusText(t, file.status);
            const name = fullName(file);
            return h('button', {
              type: 'button', key: file.id, title: `${status} · ${name}`, 'aria-pressed': file.id === selected?.id,
              onClick: () => review.select(file.id === selected?.id ? undefined : file.path),
            }, h('span', { className: 'wp-ct-status' }, status),
            h('span', { className: 'wp-ct-name' }, name),
            file.reason === 'binary' ? t('二进制', 'Binary') : !file.reason && totals(file));
          }),
          files.length > visibleFiles && h('button', { type: 'button', onClick: () => setLimit(visibleFiles + 200) }, t('显示更多文件', 'Show more files'))),
        selected && h('div', { className: 'wp-ct-detail' },
          h('header', null,
            h('span', { className: 'wp-ct-name', title: fullName(selected) }, fullName(selected)),
            h('button', { type: 'button', title: close, 'aria-label': close, onClick: () => review.select() },
              h(IconCloseOutlineRegular, { size: 15 }))),
          reason ? note(unavailable(t, reason))
            : diff ? h(Patch, { key: diff.fileId, patch: diff.patch })
              : !error && note(t('正在读取差异…', 'Loading diff…')))));
  }

  function Tab({ sessionId, useTabInfo }: TabProps) {
    const { tab } = useTabInfo();
    if (!tab.visible || !sessionId || tab.contentId !== address(sessionId)) return null;
    return h(ReviewBody, { sessionId, key: sessionId, actions: tab.actions, signal: tab.signal });
  }

  const id = 'workpai.workspace-changes';
  ctx.effect(() => ctx.sidebarRightTabs.register({
    id, kind, patterns: [`dsh-resource://${kind}/**`], title,
    canOpen: (url: string) => url.startsWith(prefix) && /^[\w.-]+$/u.test(url.slice(prefix.length)),
  }), 'workpai: workspace changes resource');
  const body = 'sidebar.right.pane.tab';
  ctx.effect(() => ctx.slots.inject(body, () => ctx.slots.register({ name: body, key: id }, Tab)), 'workpai: workspace changes tab');
  const label = 'sidebar.right.pane.tab.title';
  ctx.effect(() => ctx.slots.inject(label, () => ctx.slots.register({ name: label, key: id }, function Title() {
    useUiLocale();
    return h('span', { title: title(), 'aria-label': title() }, t('更改', 'Changes'));
  })), 'workpai: workspace changes title');
  return (sessionId: string) => {
    if (sessionId && ctx.sidebarRight.mounted.getSnapshot() === sessionId) ctx.sidebarRight.openResource(address(sessionId), { kind });
  };
}

const css = `
.wp-ct {
  container-type:inline-size; display:flex; flex-direction:column; width:100%; min-width:0; height:100%; min-height:0;
  color:var(--dsw-alias-label-primary); font-size:12px; line-height:20px;
  & header, & button, & .wp-ct-totals { display:flex; align-items:center; gap:8px; }
  & header { min-height:38px; padding:0 6px 0 12px; border-bottom:1px solid var(--dsw-alias-border-l3); white-space:nowrap; }
  & button {
    min-width:28px; min-height:28px; padding:4px 6px; border:none; border-radius:var(--dsw-radius-sm);
    color:inherit; font:inherit; background:transparent; cursor:pointer; justify-content:center;
  }
  & button:hover, & button[aria-pressed=true] { background:var(--dsw-alias-interactive-bg-hover); }
  & button[aria-pressed=true] { font-weight:600; }
  & button:disabled { opacity:.55; cursor:progress; }
  & button:focus-visible, & .wp-ct-patch:focus-visible { outline:2px solid currentColor; outline-offset:-2px; }
  & .wp-ct-range {
    display:flex; align-self:flex-start; margin:6px 10px; padding:2px; gap:2px;
    background:var(--dsw-alias-interactive-bg-hover); border-radius:var(--dsw-radius-md);
  }
  & .wp-ct-range button { padding:3px 9px; color:var(--dsw-alias-label-secondary); }
  & .wp-ct-range button[aria-pressed=true] {
    background:var(--dsw-alias-bg-base); color:inherit; box-shadow:0 1px 3px #0001;
  }
  & .wp-ct-name { flex:1; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  & .wp-ct-status, & .wp-ct-note { color:var(--dsw-alias-label-secondary); }
  & .wp-ct-note { margin:0; padding:8px 12px; }
  & .wp-ct-totals { gap:5px; font-variant-numeric:tabular-nums; }
  & .wp-ct-totals span:first-child { color:var(--dsw-alias-state-success-primary); }
  & .wp-ct-totals span:last-child, & .wp-ct-note[role=alert] { color:var(--dsw-alias-state-error-primary); }
  & .wp-ct-body { flex:1; min-height:0; display:flex; flex-direction:column; }
  & .wp-ct-files { overflow:auto; padding:4px; }
  & .wp-ct-files button { width:100%; text-align:left; }
  & .wp-ct-body[data-selected=true] .wp-ct-files { max-height:35%; border-bottom:1px solid var(--dsw-alias-border-l3); }
  & .wp-ct-detail { display:flex; flex-direction:column; flex:1; min-height:0; min-width:0; }
  & .wp-ct-patch {
    display:grid; grid-template-columns:minmax(max-content,100%); align-content:start;
    overflow:auto; padding:6px 0 12px; white-space:pre; user-select:text; tab-size:4;
    font:var(--dsw-font-markdown-code-block); line-height:22px;
  }
  & .wp-ct-hunk { color:var(--dsw-alias-label-tertiary); padding:4px 12px; }
  & .wp-ct-patch > button { position:sticky; left:0; justify-self:start; margin-left:6px; }
  & .wp-ct-line { display:grid; grid-template-columns:4em 4em 1.5em 1fr; min-height:22px; }
  & .wp-ct-line code { padding-right:12px; font:inherit; }
  & .wp-ct-line span { text-align:right; padding-right:6px; user-select:none; color:var(--wp-marker,var(--dsw-alias-label-tertiary)); }
  & .wp-ct-line[data-change="+"] {
    --wp-marker:var(--dsw-alias-file-diff-added-marker); background:var(--dsw-alias-file-diff-added-bg);
  }
  & .wp-ct-line[data-change="-"] {
    --wp-marker:var(--dsw-alias-file-diff-deleted-marker); background:var(--dsw-alias-file-diff-deleted-bg);
  }
  @container (min-width:680px) {
    & .wp-ct-body[data-selected=true] { flex-direction:row; }
    & .wp-ct-body[data-selected=true] .wp-ct-files { flex:0 0 34%; max-height:none; border-right:1px solid var(--dsw-alias-border-l3); }
  }
  @container (max-width:330px) {
    & > header { gap:4px; }
    & > header > span:nth-child(2) { display:none; }
    & .wp-ct-range button { padding-inline:5px; }
    & .wp-ct-line { grid-template-columns:3em 3em 1.5em 1fr; }
  }
}
`;
