import type { Context } from 'react';
import type { ClientRequire, PanelProject, UiText } from './contracts.js';
import type { UiContext, UiRuntime } from './runtime.js';
import type { ChangesStore, ChangesSummary } from './session-panel-store.js';

interface PanelProps {
  sessionId: string;
  presentation: 'docked' | 'overlay';
  dismissOverlay(): void;
}

export function rangeDescription(t: UiText, summary: Extract<ChangesSummary, { available: true }>) {
  if (summary.range === 'uncommitted') return t('未提交更改', 'Uncommitted changes');
  if (summary.upstream) return t('全部更改，含尚未推送到 {0} 的提交', 'All changes, including commits not yet pushed to {0}', summary.upstream);
  return t('没有可用的远程对比基准，仅显示未提交更改。', 'No remote baseline available. Showing only uncommitted changes.');
}

export function registerChangesSection(ctx: UiContext, runtime: UiRuntime, require: ClientRequire,
  projectContext: Context<PanelProject | null>, store: ChangesStore, open: (id: string) => void) {
  const { createElement: h, useContext, useSyncExternalStore, useMemo } = require('react');
  const { IconBranchOutlineRegular, IconRefreshOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives');
  const { useUiLocale, uiText: t } = runtime;
  const refreshLabel = () => t('刷新更改', 'Refresh changes');
  function ChangesRow({ sessionId, presentation, dismissOverlay }: PanelProps) {
    const locale = useUiLocale();
    const fmt = useMemo(() => new Intl.NumberFormat(locale), [locale]);
    const source = useMemo(() => store.observe(sessionId), [sessionId]);
    const { loading, error, summary } = useSyncExternalStore(source.subscribe, source.getSnapshot);
    const refresh = () => store.refresh(sessionId);
    if (error) return h('div', { 'data-session-panel-row': '', 'data-workpai-changes-error': '' },
      h('button', { type: 'button', 'data-row-part': 'body', onClick: refresh, disabled: loading },
        h(IconRefreshOutlineRegular, { size: 16 }), t('更改暂不可用，点击重试', 'Changes unavailable. Retry')));
    if (!summary?.available) return null;
    const { repository, branch, detached, fileCount, partial, scoped, additions, deletions, staged } = summary;
    const label = repository + ' · ' + (detached ? 'HEAD @ ' : '') + branch;
    const added = '+' + fmt.format(additions);
    const removed = '−' + fmt.format(deletions);
    const counted = additions > 0 || deletions > 0;
    const count = t('{0} 个文件', fileCount === 1 ? '{0} file' : '{0} files', fmt.format(fileCount));
    const status = partial ? t('部分统计', 'Partial') : !counted && staged
      ? t('已暂存', 'Staged') : fileCount ? count : summary.upstream ? t('无更改', 'No changes') : t('无未提交更改', 'Clean');
    const details = [label, summary.directory, rangeDescription(t, summary), count, added + ' ' + removed,
      partial && t('部分统计', 'Partial totals'), scoped && t('仅当前项目目录', 'Current project directory only'),
      !counted && staged && t('暂存区有变化，净增删为零', 'Staged changes with no net line changes'),
    ].filter(Boolean).join(' · ');
    return h('div', { 'data-workpai-changes': '', 'data-session-panel-row': '' },
      h('button', { type: 'button', 'data-row-part': 'body', title: details, 'aria-label': details,
        onClick: () => { if (presentation === 'overlay') dismissOverlay(); open(sessionId); } },
        h('span', { 'data-row-part': 'icon', 'aria-hidden': true }, h(IconBranchOutlineRegular, { size: 16 })),
        h('span', { 'data-row-part': 'content', dir: 'auto' }, label),
        counted && !partial ? h('span', { className: 'workpai-change-counts', dir: 'ltr' },
          h('span', null, added), h('span', null, removed)) : h('span', { className: 'workpai-change-note' }, status)),
      h('span', { 'data-row-part': 'menu' }, h('button', { type: 'button', onClick: refresh, disabled: loading,
        'aria-label': refreshLabel(), title: refreshLabel() }, h(IconRefreshOutlineRegular, { size: 15 }))));
  }

  function Section(props: PanelProps) {
    const project = useContext(projectContext);
    if (!project?.workspaceId || project.archived || project.standalone || project.viewId !== props.sessionId) return null;
    return h(ChangesRow, { ...props, key: project.sessionId, sessionId: project.sessionId });
  }
  const name = 'conversation.session.panel.section';
  ctx.effect(() => ctx.slots.inject(name, () => ctx.slots.register({
    name, id: 'workpai-changes', order: 50, label: () => t('更改', 'Changes'),
  }, Section)), 'workpai: workspace changes section');
}
