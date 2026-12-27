import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { SessionPanelActivities, SessionPanelActivityItem as Item } from '@deepseek-ai/dsh-client-ui-session-panel/client';
import type { ClientRequire, UiText } from './contracts.js';
import type { UiContext, UiRuntime } from './runtime.js';

const kinds = {
  subagent: ['子智能体', 'Subagent'],
  local_agent: ['后台代理', 'Background agent'],
  local_bash: ['后台命令', 'Background command'],
  local_workflow: ['后台工作流', 'Background workflow'],
  mcp_task: ['MCP 任务', 'MCP task'],
  local_service: ['本地服务', 'Local service'],
} as const;
const states = {
  running: ['running', '运行中', 'Running'],
  ready: ['waiting', '已就绪', 'Ready'],
  completed: ['done', '已完成', 'Completed'],
  failed: ['failed', '失败', 'Failed'],
  stopped: ['canceled', '已停止', 'Stopped'],
  interrupted: ['canceled', '已中断', 'Interrupted'],
} as const;
const phases = {
  'waiting-model': ['等待模型输出', 'Waiting for model output'],
  reasoning: ['正在推理', 'Reasoning'],
  'receiving-text': ['正在接收回复', 'Receiving reply'],
  'preparing-tool': ['正在生成工具调用', 'Preparing tool call'],
  'running-tool': ['正在调用工具', 'Using tool'],
  'retrying-model': ['正在重试模型', 'Retrying model request'],
  'waiting-next': ['等待下一步', 'Waiting for next step'],
} as const;
const readyIcon = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="none" stroke="#279568" stroke-width="1.5">' +
  '<circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="2" fill="#279568"/></svg>');

interface Activity {
  id: string;
  kind: keyof typeof kinds;
  state: keyof typeof states;
  time: number | null;
  label?: string;
  phase?: keyof typeof phases;
  parentLabel?: string;
  tool?: string;
  toolCount?: number;
  summary?: string;
  address?: string;
}

function panelItem(row: Activity, t: UiText): Item {
  const [status, zh, en] = states[row.state];
  const kind = kinds[row.kind];
  const type = t(kind[0], kind[1]);
  const title = row.label || type;
  const phase = row.state === 'running' && row.phase && phases[row.phase];
  const state = phase ? t(phase[0], phase[1]) : t(zh, en);
  const statusText = row.kind !== 'subagent' && type !== title ? type + ' · ' + state : state;
  const description: string[] = [];
  if (row.parentLabel) description.push(t('父级 {0}', 'Parent: {0}', row.parentLabel));
  if (row.toolCount !== undefined) description.push(t('工具调用 {0} 次', 'Tool calls: {0}', row.toolCount));
  if (row.tool) description.push(t('最近工具 {0}', 'Last tool: {0}', row.tool));
  if (row.address) description.push(t('本机地址 {0}', 'Local address: {0}', row.address));
  if (row.summary) description.push(row.summary);
  const ready = row.state === 'ready';
  return {
    id: row.id, status, time: ready ? null : row.time,
    text: ready ? title + ' · ' + statusText : title,
    ...(ready && { icon: readyIcon }), action: { kind: 'expand' },
    details: { title, statusText, description },
  };
}

type Group = 'agents' | 'background';
type Lists = Record<Group, readonly Item[]>;
const empty: Lists = { agents: [], background: [] };

// Keep a single projection subscription for both sections and any open drawers.
// retainInfo follows binding replacement without retaining or opening a Session.
function activitySource(ctx: UiContext, sessionId: string, t: UiText, onEmpty: () => void) {
  const listeners = new Set<() => void>();
  const generation = ctx.connection.generation as ObservableSnapshot<unknown>;
  let face: ObservableSnapshot<Activity[] | undefined> | undefined;
  let detach: (() => void) | undefined;
  let stops: (() => void)[] = [];
  let lists = empty;
  function refresh() {
    const next = { agents: [] as Item[], background: [] as Item[] };
    for (const row of face?.getSnapshot() ?? []) {
      next[row.kind === 'subagent' ? 'agents' : 'background'].push(panelItem(row, t));
    }
    lists = next;
    for (const listener of listeners) listener();
  }
  function connect() {
    const next = generation.getSnapshot() === undefined ? undefined
      : ctx.sessions.binding(sessionId)?.session.projections.faceOf('workPaiPanelActivities');
    if (next === face) return;
    detach?.();
    face = next;
    detach = face?.subscribe(refresh);
    refresh();
  }
  function subscribe(listener: () => void) {
    if (!listeners.size) {
      stops = [generation.subscribe(connect), ctx.sessions.retainInfo(sessionId).subscribe(connect), ctx.locale.subscribe(refresh)];
      connect();
    }
    listeners.add(listener);
    return () => {
      if (!listeners.delete(listener) || listeners.size) return;
      detach?.();
      detach = face = undefined;
      for (const stop of stops) stop();
      lists = empty;
      onEmpty();
    };
  }
  return (group: Group) => ({ subscribe, getSnapshot: () => lists[group] });
}

export function registerPanelActivities(ctx: UiContext, runtime: UiRuntime, require: ClientRequire) {
  const { createElement: h, useSyncExternalStore } = require('react');
  const { IconUsersOutlineRegular, IconTerminalOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives');
  const t = runtime.uiText;
  ctx.inject(['sessionPanelActivities'], scope => {
    const hub: SessionPanelActivities = scope.sessionPanelActivities;
    const sources = new Map<string, ReturnType<typeof activitySource>>();
    for (const section of [
      { id: 'workpai-subagents', group: 'agents', order: 200, title: () => t('子智能体', 'Subagents'), icon: IconUsersOutlineRegular },
      { id: 'workpai-background', group: 'background', order: 300, title: () => t('后台任务', 'Background tasks'), icon: IconTerminalOutlineRegular },
    ] as const) {
      const { id, group, order, title } = section;
      scope.effect(() => hub.register({
        id, order, title,
        observe(sessionId) {
          let source = sources.get(sessionId);
          if (!source) {
            source = activitySource(ctx, sessionId, t, () => sources.delete(sessionId));
            sources.set(sessionId, source);
          }
          return source(group);
        },
      }), 'workpai: ' + id);
      function Content({ sessionId, itemId }: { sessionId: string; itemId: string }) {
        const source = sources.get(sessionId)?.(group);
        const read = () => source?.getSnapshot() ?? empty[group];
        const items = useSyncExternalStore(source?.subscribe ?? (() => () => {}), read, read);
        const item = items.find(row => row.id === itemId);
        const details = item?.details;
        if (!details) return null;
        return h('div', { style: { padding: '0 12px 6px 30px', color: 'var(--dsw-alias-label-secondary)',
          fontSize: 12, lineHeight: 1.6, overflowWrap: 'anywhere', userSelect: 'text' } },
          (item.status !== 'waiting' || !details.description?.length) && h('div', null, details.statusText),
          details.description?.map((line, i) => h('div', { key: i }, line)));
      }
      const icon = 'conversation.session.panel.activity.icon';
      const content = 'conversation.session.panel.activity.item.content';
      scope.effect(() => ctx.slots.inject(icon, () => ctx.slots.register({ name: icon, key: id },
        () => h(section.icon, { size: 16 }))), 'workpai: ' + id + ' icon');
      scope.effect(() => ctx.slots.inject(content, () => ctx.slots.register({ name: content, key: id },
        Content)), 'workpai: ' + id + ' content');
    }
  });
}
