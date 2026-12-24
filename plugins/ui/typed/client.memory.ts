import { createMarkdownLabels, reviewMarkdown } from './markdown.js';
import type { UiServices } from './contracts.js';
import type { createSnapshotStore } from '@deepseek-ai/dsh-client-store';

type Stamp = number | string;
interface Price { currency?: string; amount: number }
interface Usage {
  totalTokens?: number; inputTokens?: number; outputTokens?: number; uncachedInputTokens?: number;
  cacheReadTokens?: number; cacheWriteTokens?: number; cacheHitPercent?: number; requests: number;
  reportedPrices?: Price[]; reportedPriceStatus?: string; models?: string[]; complete: boolean;
}
interface Overview { scope: string; day?: string; period?: string }
interface Review extends Overview {
  title: string; project?: string; body: string; startedOn: string; endedOn: string; historical: boolean;
  sources: { sourceAt: Stamp; kind: string }[]; usage?: Usage;
}
interface Reviews { reviews: Review[]; projects: { id: string; title: string }[]; next?: string }
interface ReviewSource { title: string; summary?: string; text?: string }
interface Profile {
  id: string; revision: number; state: string; text: string; scope: 'general' | 'communication' | 'workflow';
  source?: { quote: string }; sourceDeleted?: boolean;
}
type Editing = Partial<Omit<Profile, 'scope'>> & { scope?: string; clearing?: boolean; deleting?: boolean };
interface Transcript { seq: number; role: string; time: Stamp }
interface GlobalCard {
  id: string; endedAt: Stamp; title: string; summary: string; tags: string[]; kind: string;
  turnCount: number; usage?: Usage; sourceDeleted?: boolean; sources: Transcript[];
}
type GlobalPage = { summaries: GlobalCard[]; next?: string };
type GlobalDialog = { kind: 'clear'; id?: never } | { kind: 'delete'; id: string }
  | { kind: 'source'; id: string; sources: Transcript[] };
interface GlobalStatus {
  organizing?: boolean; revision?: number; reviewRevision?: number; reviewFailures?: number;
  failed?: boolean; failure: string; retryAt?: Stamp; enabled: boolean;
}
interface GlobalRequests {
  status: GlobalStatus; settings: { enabled: boolean }; list: GlobalPage; search: GlobalPage;
  reviews: Reviews; 'review-source': { source?: ReviewSource }; 'review-retry': unknown; 'review-delete-archive': unknown;
  profile: { entries: Profile[] }; 'profile-clear': unknown; 'profile-edit': unknown;
  original: { original?: { text: string } }; delete: unknown; clear: unknown; retry: unknown;
}
interface Model { provider: string; model: string; providerLabel?: string; label?: string; selectable?: boolean }
interface Settings { defaultEnabled: boolean; organizerModel: Model | null; models?: Model[] }
interface Context {
  remote: { models: { catalog(): Promise<{ ok: boolean; value: { groups: { id: string; name: string; models: {id: string; name: string}[] }[] } }> } };
}
interface Scope { sessionId: string; workspaceId: string }
interface Source { conversationId: string; messageId: string }
interface Message extends Source { role: string; excerpt: string; occurredAt: Stamp; text: string }
interface Draft { id?: string; expectedRevision?: number; title: string; body: string; sourceRefs: Source[] }
interface Decision extends Draft { id: string; revision: number; recordedAt: Stamp }
interface Segment {
  id: string; title: string; summary: string; sourceRefs: Source[]; startedAt: string; finishedAt: string; turnCount: number;
  tags: string[]; usage?: Usage; items: { title: string; kind: 'decision' | 'constraint' | 'delivery' | 'open' | 'fact'; text: string; sourceRefs: Source[] }[];
}
interface Preferences {
  enabled?: boolean; pending?: boolean; error?: string; organizing?: string; lastOrganizedAt?: Stamp;
  lastBatch?: { status: string; updatedAt: Stamp; errorCategory: string; attemptCount: number; turnIds: string[] };
}
type PreferenceStore = ReturnType<typeof createSnapshotStore<Preferences>>;
interface Page extends Preferences { title?: string; decisions?: Decision[]; segments?: Segment[]; messages?: Message[]; incomplete?: boolean }
interface Location { sessionId?: string; anchor?: { seq: number; turn: number }; context?: object }
interface Requests {
  status: Preferences; preferences: Preferences; list: Page; search: Page; retry: Preferences;
  original: { original?: Message }; locate: Location; history: { versions: Decision[] };
  save: { record?: Decision }; delete: { record?: Decision };
}
type PageState = { query: string; searchScope: string; selected?: string };
interface PageProps extends Scope { standalone?: boolean; openSource(source: Source, location: Location): Promise<void> }

const failureText = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.memory.js',
  factory: require => ({ uiText, useUiLocale }: UiServices) => {
    const react = require('react');
    const { Component, createElement: createElementBase, Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } = react;
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store') as any;
    const h = (type: React.ElementType, props?: Record<string, unknown> | null, ...children: React.ReactNode[]) => createElementBase(type, props ?? null, ...children);
    const { Button, IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconDatabaseOutlineRegular,
      IconSearchOutlineRegular, IconTrashOutlineRegular, IconWarningOutlineRegular, MarkdownText, Modal, Switch, Toast } = require('@deepseek-ai/dsh-client-ui-primitives');
    const markdownLabels = createMarkdownLabels(uiText);
    const preferences = new Map<string, PreferenceStore>();
    const pageState = new Map<string, PageState>();
    const date = (value: Stamp) => new Date(value).toLocaleString(uiText('zh-CN', 'en-US'), { dateStyle: 'medium', timeStyle: 'short' });
    const dayFormat = { zh: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' }), en: new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }) };
    const timeFormat = { zh: new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }), en: new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit' }) };
    function timelineDate(value: Stamp) {
      const parsed = new Date(value);
      return { day: dayFormat[uiText('zh', 'en') === 'zh' ? 'zh' : 'en'].format(parsed), time: timeFormat[uiText('zh', 'en') === 'zh' ? 'zh' : 'en'].format(parsed) };
    }

    // Some summaries quote their message IDs inline. Only abbreviate verified citations.
    function displaySummary(text: string, sources: Source[]) {
      return text.replace(/[（(]([^（）()]+)[）)]/gu, (group: string, content: string) => {
        if (!/^(?:user|assistant):/u.test(content.trim())) return group;
        const ids = content.trim().split(/[、，,\s]+/u);
        const numbers = ids.map(id => sources.findIndex(source => source.messageId === id) + 1);
        return numbers.includes(0) ? group : '[' + numbers.join(', ') + ']';
      });
    }

    function timeRange(item: Segment, end = timelineDate(item.finishedAt)) {
      const start = timelineDate(item.startedAt);
      const finish = start.day === end.day ? end.time : end.day + ' ' + end.time;
      return start.day + ' ' + start.time + ' – ' + finish + ' · ' + item.turnCount + uiText(' 轮', item.turnCount === 1 ? ' turn' : ' turns');
    }

    const itemLabels = {
      get decision() { return uiText('待确认决定', 'Decision to confirm'); },
      get constraint() { return uiText('待确认约束', 'Constraint to confirm'); },
      get delivery() { return uiText('交付', 'Deliverable'); },
      get open() { return uiText('待跟进', 'Follow-up'); },
      get fact() { return uiText('记录', 'Note'); },
    };
    const enabledDescription = () => uiText('后台分批整理本会话已结束的对话，包含开启前的历史轮次。整理结果供同一工作区查阅。',
      'Summarize completed turns in the background, including earlier conversations in this chat. Summaries are available across this workspace.');
    const disabledDescription = () => uiText('关闭后，后台暂停整理当前会话。仍可查阅和搜索已有的记忆。', 'This pauses summaries for this chat. You can still browse and search existing memories.');
    const failureMessages: Record<string, string> = {
      get configuration() { return uiText('模型配置或账户认证失败，请检查当前会话的模型设置。', 'Check the model settings and account credentials for this chat.'); },
      get network() { return uiText('连接模型服务时遇到网络问题。', 'Network error while connecting to the model service.'); },
      get rate_limit() { return uiText('模型服务正在限流。', 'The model service is rate limiting requests.'); },
      get provider() { return uiText('模型服务暂时不可用。', 'The model service is temporarily unavailable.'); },
      get sdk() { return uiText('整理 Agent 执行失败。', 'The memory agent failed.'); },
      get model_output() { return uiText('模型输出未通过结构或引用校验。', 'The model output failed validation for structure or references.'); },
      get storage() { return uiText('保存摘要时遇到问题。', 'Could not save the summary.'); },
      get source_changed() { return uiText('整理期间会话来源发生变化。', 'The chat source changed during summarization.'); },
      get input_changed() { return uiText('整理期间历史对话发生变化。', 'The chat history changed during summarization.'); },
      get history() { return uiText('读取会话历史时遇到问题。', 'Could not read the chat history.'); },
      get internal() { return uiText('整理过程遇到问题。', 'Could not organize memories.'); },
      get interrupted() { return uiText('整理任务被中断。', 'Memory processing was interrupted.'); },
    };
    const globalFailureMessages: Record<string, string> = {
      get 'invalid-output'() { return uiText('模型返回的内容无法保存为摘要。', 'The model response could not be saved as a summary.'); },
      get 'model-unavailable'() { return uiText('请检查 Marina 当前选择的模型。', 'Check the model selected for Marina.'); },
      get 'organizer-failed'() { return uiText('后台整理请求失败，可在诊断日志中查看记录。', 'Background processing failed. See the diagnostic logs for details.'); },
      get interrupted() { return uiText('整理任务被中断。', 'Memory processing was interrupted.'); },
    };

    function compactTokens(value?: number) {
      if (value === undefined || !Number.isSafeInteger(value) || value < 0) return '—';
      if (value < 1000) return String(value);
      const scaled = value < 1_000_000 ? value / 1000 : value / 1_000_000;
      const unit = value < 1_000_000 ? 'K' : 'M';
      const formatted = scaled >= 100 ? String(Math.round(scaled)) : String(Math.round(scaled * 10) / 10);
      return `${formatted}${unit} tok`;
    }

    function exactTokens(value?: number) {
      return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('en-US') : uiText('未返回', 'Not reported');
    }

    function formatReportedPrice(price: Price) {
      if (price.currency) {
        try { return new Intl.NumberFormat(uiText('zh-CN', 'en-US'), { style: 'currency', currency: price.currency, maximumFractionDigits: 8 }).format(price.amount); }
        catch { /* Keep the provider amount visible when the runtime lacks currency metadata. */ }
      }
      return `${price.amount.toLocaleString('en-US', { maximumFractionDigits: 8 })}${price.currency ? ` ${price.currency}` : ''}`;
    }

    function MemoryUsageRow({ usage }: { usage?: Usage }) {
      const detailsId = useId();
      if (!usage) return null;
      const cacheHit = Number.isFinite(usage.cacheHitPercent) ? `${usage.cacheHitPercent}%` : undefined;
      const prices = usage.reportedPrices ?? [];
      const reportedPrice = prices.map(formatReportedPrice).join(' · ');
      const fee = usage.reportedPriceStatus === 'unavailable' ? uiText('费用未返回', 'Cost not reported') : reportedPrice || uiText('费用未返回', 'Cost not reported');
      const detailRows = [
        [uiText('输入总量', 'Total input'), exactTokens(usage.inputTokens)],
        [uiText('缓存命中', 'Cache hit rate'), cacheHit ?? uiText('数据不可用', 'Unavailable')],
        ...(usage.uncachedInputTokens !== undefined ? [[uiText('未缓存输入', 'Uncached input'), exactTokens(usage.uncachedInputTokens)]] : []),
        ...(usage.cacheReadTokens !== undefined ? [[uiText('缓存读取', 'Cache reads'), exactTokens(usage.cacheReadTokens)]] : []),
        ...(usage.cacheWriteTokens !== undefined ? [[uiText('缓存写入', 'Cache writes'), exactTokens(usage.cacheWriteTokens)]] : []),
        [uiText('输出', 'Output'), exactTokens(usage.outputTokens)],
        [uiText('模型请求', 'Model requests'), String(usage.requests)],
        [uiText('提供方费用', 'Provider cost'), fee],
        ...(usage.models?.length ? [[uiText('模型', 'Model'), usage.models.join(' · ')]] : []),
      ];
      return h('div', { className: 'workpai-memory-usage' },
        h('div', { className: 'workpai-memory-usage-line' },
          h('button', { type: 'button', className: 'workpai-memory-usage-pill', popoverTarget: detailsId,
            'aria-controls': detailsId, 'aria-haspopup': 'dialog' },
          h(IconDatabaseOutlineRegular, { size: 14 }),
          h('span', null, uiText('{0} · 缓存命中 {1}', '{0} · Cache hit rate {1}', compactTokens(usage.totalTokens), cacheHit ?? '—'))),
          h('span', { className: 'workpai-memory-usage-fee', 'data-available': Boolean(reportedPrice) }, fee)),
        h('div', { id: detailsId, popover: 'auto', className: 'workpai-memory-usage-details', role: 'dialog', 'aria-label': uiText('记忆整理用量详情', 'Memory usage details') },
          h('div', { className: 'workpai-memory-usage-title' },
            h(IconDatabaseOutlineRegular, { size: 14 }), uiText('Token 用量', 'Token usage'),
            h('span', null, exactTokens(usage.totalTokens))),
          h('dl', null, ...detailRows.flatMap(([label, value]) => [h('dt', { key: `${label}:label` }, label), h('dd', { key: `${label}:value` }, value)])),
          !usage.complete && h('p', null, uiText('部分请求未返回完整 Token 用量。', 'Some requests returned incomplete token counts.')),
          usage.reportedPriceStatus === 'unavailable' && h('p', null, uiText('模型服务没有返回价格，本页不按费率估算。', 'The provider did not report a price. Costs are not estimated here.'))));
    }

    async function request<A extends keyof Requests>(sessionId: string, action: A, fields?: object, signal?: AbortSignal): Promise<Requests[A]> {
      const response = await fetch(`/api/workpai-memory/${action}`, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'content-type': 'application/json', 'x-workpai-memory': '1' },
        body: JSON.stringify({ sessionId, ...fields }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || uiText('暂时无法访问工作区记忆，请重试。', 'Could not access workspace memories. Try again.'));
      return result;
    }

    async function requestSettings(operation: 'read' | 'update', settings?: Settings): Promise<Settings> {
      const response = await fetch('/api/workpai-memory/settings', {
        method: 'POST', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-workpai-memory': '1' },
        body: JSON.stringify({ operation, ...settings }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || uiText('暂时无法读取记忆设置，请重试。', 'Could not load memory settings. Try again.'));
      return result;
    }

    async function globalRequest<A extends keyof GlobalRequests>(action: A, input: object = {}, signal?: AbortSignal): Promise<GlobalRequests[A]> {
      const response = await fetch(`/api/workpai-global-memory/${action}`, {
        method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-workpai-memory': '1' },
        body: JSON.stringify(input),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || uiText('暂时无法访问 Marina 记忆，请重试。', 'Could not access Marina’s memories. Try again.'));
      return result;
    }

    function GlobalMemorySettings() {
      const [enabled, setEnabled] = useState<boolean | null>(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        void globalRequest('settings', {}, controller.signal).then(result => setEnabled(result.enabled))
          .catch(reason => { if (!controller.signal.aborted) setError(failureText(reason)); });
        return () => controller.abort();
      }, []);
      async function change() {
        setBusy(true);
        setError('');
        try { setEnabled((await globalRequest('settings', { enabled: !enabled })).enabled); }
        catch (reason) { setError(failureText(reason)); }
        finally { setBusy(false); }
      }
      return h('section', { className: 'workpai-memory-settings-presets' },
        h('h3', null, 'Marina'),
        h('div', { className: 'workpai-memory-settings-switch' },
          h('div', null, h('strong', null, uiText('自动整理与 Marina 的聊天', 'Automatically summarize chats with Marina')),
            h('p', null, uiText('在后台分批生成聊天摘要。关闭后仍可查阅和主动保存记忆。', 'Create summaries in the background. You can still browse and save memories manually when this is off.'))),
          h(Switch, { label: uiText('自动整理与 Marina 的聊天', 'Automatically summarize chats with Marina'), checked: Boolean(enabled), disabled: busy || enabled === null, onChange: change })),
        error && h('p', { role: 'alert' }, error));
    }

    function GlobalReviewPage({ project, revision, failures = 0 }: { project: boolean; revision?: number; failures?: number }) {
      const [period, setPeriod] = useState('day');
      const [scope, setScope] = useState('');
      const [historical, setHistorical] = useState(false);
      const [page, setPage] = useState<Reviews | null>(null);
      const [error, setError] = useState('');
      const [source, setSource] = useState<Overview & { index: number } | null>(null);
      const [loading, setLoading] = useState(false);
      const [details, setDetails] = useState<ReviewSource | false | null>(null);
      const [deleting, setDeleting] = useState<Overview | null>(null);
      const [refresh, setRefresh] = useState(0);
      async function retry() {
        try { await globalRequest('review-retry'); }
        catch (reason) { setError(failureText(reason)); }
      }
      useEffect(() => {
        const controller = new AbortController();
        void globalRequest('reviews', { project, historical, period, scope: scope || undefined }, controller.signal)
          .then(result => { if (!controller.signal.aborted) { setPage(result); setError(''); } })
          .catch(reason => { if (!controller.signal.aborted) setError(failureText(reason)); });
        return () => controller.abort();
      }, [project, historical, period, scope, revision, refresh]);
      useEffect(() => {
        if (!source) return;
        const controller = new AbortController();
        setDetails(null);
        void globalRequest('review-source', source, controller.signal)
          .then(data => { if (!controller.signal.aborted) setDetails(data.source ?? false); })
          .catch(() => { if (!controller.signal.aborted) setDetails(false); });
        return () => controller.abort();
      }, [source, revision]);
      async function more() {
        if (!page) return;
        setLoading(true);
        try {
          const result = await globalRequest('reviews', { project, historical, period, scope: scope || undefined, before: page.next });
          setPage(current => current === page ? { ...result, reviews: [...page.reviews, ...result.reviews], projects: page.projects } : current);
        } catch (reason) { setError(failureText(reason)); }
        finally { setLoading(false); }
      }
      async function removeHistory() {
        if (!deleting) return;
        try {
          await globalRequest('review-delete-archive', deleting);
          if (!deleting.day) setScope('');
          setDeleting(null);
          setRefresh(value => value + 1);
        } catch (reason) { setError(failureText(reason)); }
      }
      return h(Fragment, null,
        h('div', { className: 'workpai-task-timeline-toolbar' },
          h('select', { 'aria-label': uiText('回顾周期', 'Review period'), className: 'workpai-conversation-task-filter', value: period,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) => setPeriod(event.target.value) },
          h('option', { value: 'day' }, uiText('日记', 'Journal')), h('option', { value: 'week' }, uiText('周小结', 'Weekly summary')), h('option', { value: 'month' }, uiText('月小结', 'Monthly summary'))),
          project && h(Button, { variant: 'outline', 'aria-pressed': historical, onClick: () => {
            setScope(''); setPage(null); setHistorical(!historical);
          } }, uiText('历史项目', 'Past projects')),
          project && h('select', { 'aria-label': uiText('回顾项目', 'Project to review'), className: 'workpai-conversation-task-filter', value: scope,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) => setScope(event.target.value) },
          h('option', { value: '' }, uiText('全部项目', 'All projects')),
          ...(page?.projects ?? []).map(({ id, title }) => h('option', { key: id, value: id }, title))),
          historical && scope && h(Button, { variant: 'outline', onClick: () => setDeleting({ scope }) }, uiText('删除此项目的回顾', 'Delete reviews for this project'))),
        error && h('p', { role: 'alert' }, error),
        failures > 0 && h('div', { className: 'workpai-memory-failure' },
          h(IconWarningOutlineRegular, { size: 18 }),
          h('div', null, uiText('{0} 份回顾生成失败', 'Failed reviews: {0}', failures)),
          h(Button, { variant: 'outline', onClick: retry }, uiText('重试', 'Retry'))),
        page && !page.reviews.length && h('p', { role: 'status' }, uiText('这个范围还没有回顾。', 'No reviews for this period.')),
        h('ol', { className: 'workpai-memory-timeline' }, ...(page?.reviews ?? []).map(review => h('li', {
          key: JSON.stringify([review.scope, review.period, review.day]), className: 'workpai-memory-timeline-entry',
        },
        h('time', { className: 'workpai-memory-timeline-time', dateTime: review.day }, review.day),
        h('span', { className: 'workpai-memory-timeline-marker', 'aria-hidden': true }),
        h('article', { className: 'workpai-memory-timeline-card' },
          h('h3', null, review.title),
          (review.project || review.startedOn !== review.endedOn) && h('p', { className: 'workpai-memory-period' },
            [review.project, review.startedOn !== review.endedOn && uiText('{0} 至 {1}', '{0} to {1}', review.startedOn, review.endedOn)].filter(Boolean).join(' · ')),
          h('div', { className: 'workpai-review-body' }, h(MarkdownText, reviewMarkdown(review.body, markdownLabels))),
          review.historical ? h('footer', null, h('small', null, uiText('项目已移除 · 原出处已无法打开', 'Project removed · Source unavailable')),
            h(Button, { variant: 'outline', onClick: () => setDeleting({ scope: review.scope, day: review.day, period: review.period }) }, uiText('删除回顾', 'Delete review')))
            : h('details', null, h('summary', null, uiText('查看来源（{0}）', 'View sources ({0})', review.sources.length)),
            h('ol', null, review.sources.map((item, index) => h('li', { key: index },
              h(Button, { variant: 'outline', onClick: () => setSource({ scope: review.scope, period: review.period, day: review.day, index }) },
                `${date(item.sourceAt)} · ${item.kind === 'decision' ? uiText('决定', 'Decision') : uiText('摘要', 'Summary')}`))))),
          h(MemoryUsageRow, { usage: review.usage }))))),
        page?.next && h(Button, { variant: 'outline', onClick: more, disabled: loading }, uiText('更早的回顾', 'Earlier reviews')),
        h(Modal, { open: Boolean(source), className: 'workpai-glass-dialog workpai-memory-original-modal',
          contentClassName: 'workpai-memory-original-content', title: uiText('回顾来源', 'Review sources'), closeLabel: uiText('关闭', 'Close'), onClose: () => setSource(null) },
          details ? h(Fragment, null, h('h3', null, details.title), h('p', { className: 'workpai-memory-text' }, details.summary ?? details.text))
            : h('p', null, details === false ? uiText('这条来源已不可用。', 'This source is unavailable.') : uiText('正在读取来源…', 'Loading source…'))),
        h(Modal, { open: Boolean(deleting), className: 'workpai-glass-dialog', title: uiText('删除历史回顾？', 'Delete past reviews?'), closeLabel: uiText('关闭', 'Close'), onClose: () => setDeleting(null),
          description: uiText('删除后无法恢复。引用这份历史日记的周、月小结也会移除。', 'This permanently removes the selected journal entries and any weekly or monthly summaries that reference them.'),
          footer: h('div', { className: 'workpai-global-memory-actions' },
            h(Button, { variant: 'outline', onClick: () => setDeleting(null) }, uiText('取消', 'Cancel')),
            h(Button, { variant: 'primary', onClick: () => void removeHistory() }, uiText('确认删除', 'Delete'))) }));
    }

    const profileScopes = {
      get general() { return uiText('通用', 'General'); },
      get communication() { return uiText('沟通方式', 'Communication'); },
      get workflow() { return uiText('协作习惯', 'Collaboration'); },
    };
    function GlobalProfilePage({ revision }: { revision?: number }) {
      const [entries, setEntries] = useState<Profile[] | null>(null);
      const [editing, setEditing] = useState<Editing | null>(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [version, setVersion] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        void globalRequest('profile', {}, controller.signal).then(result => {
          if (!controller.signal.aborted) setEntries(result.entries);
        }).catch(reason => { if (!controller.signal.aborted) setError(failureText(reason)); });
        return () => controller.abort();
      }, [revision, version]);
      async function change(operation: string, item: Editing | null) {
        if (!item) return;
        setBusy(true);
        setError('');
        try {
          const key = item.id ? { id: item.id, revision: item.revision } : {};
          const fields = ['add', 'save'].includes(operation) ? { text: item.text, scope: item.scope } : {};
          if (operation === 'clear') await globalRequest('profile-clear');
          else await globalRequest('profile-edit', { operation, ...key, ...fields });
          setEditing(null);
          setVersion(current => current + 1);
        } catch (reason) { setError(failureText(reason)); }
        finally { setBusy(false); }
      }
      const clearing = editing?.clearing;
      const deleting = clearing || editing?.deleting;
      const operation = clearing ? 'clear' : editing?.deleting ? 'delete' : editing?.id ? 'save' : 'add';
      return h(Fragment, null,
        h('div', { className: 'workpai-task-timeline-toolbar' },
          h(Button, { variant: 'outline', onClick: () => setEditing({ text: '', scope: 'general' }), disabled: busy }, uiText('添加偏好', 'Add preference')),
          h(Button, { variant: 'outline', className: 'workpai-profile-clear', disabled: busy || !entries?.length,
            onClick: () => setEditing({ clearing: true }) }, h(IconTrashOutlineRegular, { size: 16 }), uiText('清空用户画像', 'Clear user profile'))),
        error && h('p', { role: 'alert' }, error),
        entries && !entries.length && h('p', { role: 'status' }, uiText('还没有用户画像。', 'No user profile yet.')),
        ...(entries ?? []).map(entry => h('article', { className: 'workpai-memory-timeline-card', key: entry.id },
          h('h3', null, entry.text),
          h('p', { className: 'workpai-memory-period' }, profileScopes[entry.scope],
            h('span', { className: 'workpai-profile-state', 'data-state': entry.state }, entry.state === 'confirmed' ? uiText('已确认', 'Confirmed') : uiText('待确认', 'Pending confirmation'))),
          entry.source && h('details', null, h('summary', null, entry.sourceDeleted ? uiText('已保存的原话摘录', 'Saved excerpts') : uiText('用户原话', 'Original messages')),
            h('blockquote', { className: 'workpai-memory-text' }, entry.source.quote)),
          h('footer', null, entry.state === 'candidate' && h(Button, { variant: 'primary', disabled: busy,
            onClick: () => void change('confirm', entry) }, uiText('确认偏好', 'Confirm preference')),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => setEditing(entry) }, uiText('编辑', 'Edit')),
          h(Button, { variant: 'outline', disabled: busy, className: 'workpai-memory-delete', onClick: () => setEditing({ ...entry, deleting: true }) }, uiText('删除', 'Delete'))))),
        h(Modal, { open: Boolean(editing), className: 'workpai-glass-dialog', tone: deleting ? 'warning' : undefined,
          title: clearing ? uiText('清空用户画像？', 'Clear user profile?') : editing?.deleting ? uiText('删除这条偏好？', 'Delete this preference?') : editing?.id ? uiText('编辑偏好', 'Edit preference') : uiText('添加偏好', 'Add preference'),
          description: clearing ? uiText('将永久删除全部已确认和待确认的偏好及其原话摘录。Marina 记忆线、日记和聊天记录会保留。',
            'This permanently deletes all confirmed and pending preferences and their excerpts. Marina’s timeline, journal and chat history are kept.') : undefined,
          closeLabel: uiText('关闭', 'Close'), onClose: () => { if (!busy) setEditing(null); },
          footer: h('div', { className: 'workpai-global-memory-actions' },
            h(Button, { variant: 'outline', disabled: busy, onClick: () => setEditing(null) }, uiText('取消', 'Cancel')),
            h(Button, { variant: 'primary', disabled: busy || (!deleting && !editing?.text?.trim()),
              onClick: () => void change(operation, editing) }, clearing ? uiText('确认清空', 'Clear all') : deleting ? uiText('确认删除', 'Delete') : uiText('保存偏好', 'Save preference'))) },
        editing && !deleting && h('div', { className: 'workpai-global-profile-fields' },
          h('label', null, uiText('适用范围', 'Scope'), h('select', { value: editing.scope,
            onChange: (event: React.ChangeEvent<HTMLSelectElement>) => setEditing({ ...editing, scope: event.target.value }) },
          ...Object.entries(profileScopes).map(([id, label]) => h('option', { key: id, value: id }, label)))),
          h('label', null, uiText('偏好内容', 'Preference'), h('textarea', { value: editing.text, maxLength: 500, rows: 4,
            onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setEditing({ ...editing, text: event.target.value }) }))),
        editing && error && h('p', { role: 'alert' }, error)));
    }

    function GlobalSummary({ text }: { text: string }) {
      const paragraph = useRef<HTMLParagraphElement>(null);
      const id = useId();
      const [expanded, setExpanded] = useState(false);
      const [long, setLong] = useState(false);
      useLayoutEffect(() => {
        const node = paragraph.current;
        if (!node) return;
        const measure = () => {
          const style = getComputedStyle(node);
          const limit = parseFloat(style.lineHeight) * Number(style.getPropertyValue('--summary-lines'));
          setLong(node.scrollHeight > Math.ceil(limit));
        };
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(node);
        return () => observer.disconnect();
      }, [text]);
      return h(Fragment, null,
        h('p', { id, ref: paragraph, className: 'workpai-memory-text workpai-global-summary',
          'data-expanded': expanded ? '' : undefined }, text),
        long && h('button', { type: 'button', className: 'workpai-summary-toggle', 'aria-controls': id,
          'aria-expanded': expanded, onClick: () => setExpanded(value => !value) },
        expanded ? uiText('收起全文', 'Show less') : uiText('展开全文', 'Show more'), h(IconChevronDownOutlineRegular, { size: 13 })));
    }

    function GlobalTranscript({ id, sources }: { id: string; sources: Transcript[] }) {
      const [messages, setMessages] = useState<(string | undefined)[]>([]);
      useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        async function read() {
          // Append in source order even when individual reads finish out of order.
          const batchSize = 4;
          for (let start = 0; start < sources.length; start += batchSize) {
            const batch = sources.slice(start, start + batchSize);
            const results = await Promise.all(batch.map(async ({ seq }) => {
              try {
                const result = await globalRequest('original', { id, seq }, signal);
                return result.original?.text;
              } catch { return undefined; }
            }));
            if (signal.aborted) return;
            setMessages(previous => previous.concat(results));
          }
        }
        void read();
        return () => controller.abort();
      }, [id, sources]);
      return h('ol', { className: 'workpai-global-transcript', 'aria-label': uiText('对话消息', 'Chat messages'), tabIndex: 0,
        'data-long': sources.length >= 8 ? '' : undefined },
        messages.map((text, index) => {
          const ref = sources[index];
          const { day, time } = timelineDate(ref.time);
          const firstOfDay = !index || timelineDate(sources[index - 1].time).day !== day;
          return h('li', { key: ref.seq, 'data-role': ref.role },
            firstOfDay && h('span', { className: 'workpai-transcript-day' }, day),
            h('header', null, ref.role === 'user' ? uiText('我', 'Me') : 'Marina',
              h('time', { dateTime: new Date(ref.time).toISOString() }, time)),
            text ? h('p', { className: 'workpai-memory-original-text' }, text) : h('small', null, uiText('这条原话已不可用。', 'This message is unavailable.')));
        }),
        messages.length < sources.length && h('li', { role: 'status' }, uiText('正在读取原话…', 'Loading original messages…')));
    }

    function GlobalMemoryPage() {
      useUiLocale();
      const [tab, setTab] = useState('timeline');
      const [query, setQuery] = useState('');
      const [search, setSearch] = useState('');
      const [composing, setComposing] = useState(false);
      const [page, setPage] = useState<GlobalPage | null>(null);
      const [status, setStatus] = useState<GlobalStatus | null>(null);
      const [error, setError] = useState('');
      const [dialog, setDialog] = useState<GlobalDialog | null>(null);
      const [busy, setBusy] = useState(false);
      const [version, setVersion] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        async function refresh() {
          try {
            const current = await globalRequest('status', {}, controller.signal);
            if (!controller.signal.aborted) setStatus(current);
          } catch (reason) {
            if (!controller.signal.aborted) setError(failureText(reason));
          } finally {
            if (!controller.signal.aborted) timer = setTimeout(refresh, 2500);
          }
        }
        void refresh();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [version]);
      useEffect(() => {
        const value = query.trim();
        if (composing || value === search) return;
        if (!value) { setSearch(''); return; }
        const timer = setTimeout(() => setSearch(value), 250);
        return () => clearTimeout(timer);
      }, [query, composing, search]);
      const organizing = status?.organizing;
      const revision = status?.revision;
      useEffect(() => {
        const controller = new AbortController();
        const action = search ? 'search' : 'list';
        void globalRequest(action, search ? { query: search } : {}, controller.signal)
          .then(result => { if (!controller.signal.aborted) setPage(result); })
          .catch(reason => { if (!controller.signal.aborted) setError(failureText(reason)); });
        return () => controller.abort();
      }, [search, revision, version]);
      const original = dialog?.kind === 'source' ? dialog : null;
      async function change(action: 'retry' | 'delete' | 'clear', fields?: object) {
        setBusy(true);
        setError('');
        try {
          await globalRequest(action, fields);
          setDialog(null);
          setVersion(current => current + 1);
        } catch (reason) { setError(failureText(reason)); }
        finally { setBusy(false); }
      }
      async function nextPage() {
        if (!page) return;
        setBusy(true);
        setError('');
        try {
          const result = await globalRequest('list', { before: page.next });
          setPage(current => current === page ? { ...result, summaries: [...current.summaries, ...result.summaries] } : current);
        } catch (reason) { setError(failureText(reason)); }
        finally { setBusy(false); }
      }
      function searchMemory(value: string) {
        setError('');
        setQuery(value);
        setSearch(value.trim());
      }
      const deleting = dialog?.kind === 'clear' || dialog?.kind === 'delete';
      const sourceCard = original && page?.summaries.find(item => item.id === original.id);
      return h('section', { className: 'workpai-memory-page workpai-global-memory', 'aria-label': uiText('Marina 记忆', 'Marina’s memory') },
        h('header', { className: 'workpai-memory-header' },
          h('nav', { className: 'workpai-global-review-nav', 'aria-label': uiText('Marina 记忆视图', 'Marina memory views') },
            ...[['timeline', uiText('Marina 记忆线', 'Timeline')], ['personal', uiText('Marina 日记', 'Journal')], ['project', uiText('项目动态', 'Project updates')], ['profile', uiText('用户画像', 'User profile')]].map(([id, label]) =>
              h('button' as keyof HTMLElementTagNameMap, { key: id, type: 'button', 'aria-pressed': tab === id, onClick: () => setTab(id) }, label))),
          tab === 'timeline' && h('form', { className: 'workpai-task-timeline-toolbar',
            onSubmit: event => { event.preventDefault(); if (!composing) searchMemory(query); } },
            h('label', { className: 'workpai-task-search' }, h(IconSearchOutlineRegular, { size: 16 }),
              h('input', { type: 'search', 'aria-label': uiText('搜索 Marina 记忆', 'Search Marina’s memories'), placeholder: uiText('搜索摘要和标签', 'Search summaries and tags'), value: query, maxLength: 400,
                onCompositionStart: () => setComposing(true), onCompositionEnd: () => setComposing(false),
                onChange: event => { setError(''); setQuery(event.target.value); } })),
            h('button', { type: 'button', className: 'workpai-memory-clear', 'aria-label': uiText('清除 Marina 记忆', 'Clear Marina’s memories'),
              title: uiText('清除 Marina 记忆', 'Clear Marina’s memories'), onClick: () => setDialog({ kind: 'clear' }), disabled: busy },
              h(IconTrashOutlineRegular, { size: 16 })))),
        tab === 'profile' ? h(GlobalProfilePage, { revision: status?.reviewRevision })
          : tab !== 'timeline' ? h(GlobalReviewPage, { key: tab, project: tab === 'project', revision: status?.reviewRevision,
          failures: status?.reviewFailures }) : h(Fragment, null,
        error && h('p', { role: 'alert' }, error),
        status?.failed && h('div', { className: 'workpai-memory-failure', role: 'alert' },
          h(IconWarningOutlineRegular, { size: 18 }),
          h('div', null, h('strong', null, uiText('Marina 记忆整理失败', 'Could not organize Marina’s memories')),
            h('p', null, globalFailureMessages[status.failure] ?? uiText('可在诊断日志中查看记录。', 'See the diagnostic logs for details.'))),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => void change('retry') }, uiText('重试', 'Retry'))),
        !status?.failed && (organizing || status?.retryAt || status?.enabled === false) && h('p', { role: 'status' },
          organizing ? uiText('正在整理 Marina 记忆…', 'Organizing Marina’s memories…') : status?.retryAt ? uiText('等待重试…', 'Waiting to retry…') : uiText('自动整理已关闭', 'Auto-summarization is off')),

        page && !page.summaries.length && h('p', { role: 'status' }, search ? uiText('没有匹配的记忆。', 'No matching memories.') : uiText('还没有 Marina 记忆。', 'Marina has no memories yet.')),
        h('ol', { className: 'workpai-memory-timeline' }, ...(page?.summaries ?? []).map(item => h('li', {
          key: item.id, className: 'workpai-memory-timeline-entry',
        },
        h('time', { className: 'workpai-memory-timeline-time', dateTime: new Date(item.endedAt).toISOString() },
          h('span', null, dayFormat[uiText('zh', 'en') === 'zh' ? 'zh' : 'en'].format(new Date(item.endedAt))), h('span', null, timeFormat[uiText('zh', 'en') === 'zh' ? 'zh' : 'en'].format(new Date(item.endedAt)))),
        h('span', { className: 'workpai-memory-timeline-marker', 'aria-hidden': true }),
        h('article', { className: 'workpai-memory-timeline-card' },
          h('h3', null, item.title),
          h(GlobalSummary, { text: item.summary }),
          item.tags.length > 0 && h('ul', { className: 'workpai-memory-tags', 'aria-label': uiText('摘要标签', 'Summary tags') },
            item.tags.map((tag, index) => h('li', { key: index }, h('button', { type: 'button',
              'aria-label': uiText('按标签搜索 ', 'Search by tag: ') + tag, onClick: () => searchMemory(tag) }, tag)))),
          h('footer', null, h('small', null, item.kind === 'explicit' ? uiText('主动记住', 'Saved manually') : item.turnCount + uiText(' 轮对话', item.turnCount === 1 ? ' turn' : ' turns')),
            h(MemoryUsageRow, { usage: item.usage }),
            item.sourceDeleted || !item.sources.length ? h('small', null, uiText('原话已删除', 'Original messages deleted')) : h(Button, { variant: 'outline',
              onClick: () => setDialog({ kind: 'source', id: item.id, sources: item.sources }) }, uiText('查看原话', 'View messages')),
            h(Button, { variant: 'outline', className: 'workpai-memory-delete', onClick: () => setDialog({ kind: 'delete', id: item.id }) }, uiText('删除', 'Delete'))))))),
        page?.next && h(Button, { variant: 'outline', disabled: busy, onClick: nextPage }, uiText('加载更早的记忆', 'Load earlier memories')),
        h(Modal, { open: Boolean(dialog), className: original ? 'workpai-glass-dialog workpai-memory-original-modal' : 'workpai-glass-dialog',
          contentClassName: original ? 'workpai-transcript-content' : undefined, onClose: () => { if (!busy) setDialog(null); },
          title: original ? uiText('对话原文', 'Original conversation') : dialog?.kind === 'clear' ? uiText('清除 Marina 记忆？', 'Clear Marina’s memories?') : uiText('删除这条记忆？', 'Delete this memory?'),
          closeLabel: uiText('关闭', 'Close'), tone: deleting ? 'warning' : undefined,
          description: sourceCard ? sourceCard.title + ' · ' + (sourceCard.kind === 'explicit' ? uiText('主动记住', 'Saved manually') : sourceCard.turnCount + uiText(' 轮对话', sourceCard.turnCount === 1 ? ' turn' : ' turns'))
            : dialog?.kind === 'clear' ? uiText('将清除记忆线中的全部记录、Marina 日记和周月小结。用户画像、聊天记录和项目动态会保留。',
              'This clears Marina’s timeline, journal and weekly and monthly summaries. Your profile, chat history and project updates are kept.')
            : deleting ? uiText('此操作会永久删除选中的记忆。聊天历史会保留。', 'This permanently deletes the selected memory. Chat history is kept.') : undefined,
          footer: deleting ? h('div', { className: 'workpai-global-memory-actions' },
            h(Button, { variant: 'outline', disabled: busy, onClick: () => setDialog(null) }, uiText('取消', 'Cancel')),
            h(Button, { variant: 'primary', disabled: busy, onClick: () => void change(dialog.kind, dialog.id ? { id: dialog.id } : {}) }, uiText('确认删除', 'Delete'))) : undefined,
        }, original && (sourceCard && !sourceCard.sourceDeleted
          ? h(GlobalTranscript, { key: original.id, id: original.id, sources: original.sources })
          : h('p', { role: 'status' }, uiText('原话已不可用。', 'Original messages unavailable.'))))));
    }

    function modelValue(model?: Model | null) { return model ? JSON.stringify([model.provider, model.model]) : ''; }

    class MemorySettingsBoundary extends Component<React.PropsWithChildren, {error: Error | null}> {
      constructor(props: React.PropsWithChildren) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error: Error) { return { error }; }

      componentDidCatch(error: Error) {
        console.error('WorkPai memory settings failed to render', error);
      }

      render() {
        if (this.state.error) {
          return h('section', { className: 'workpai-memory-settings', role: 'alert' },
            h('h2', null, uiText('记忆设置暂时无法显示', 'Memory settings are temporarily unavailable')),
            h('p', null, this.state.error.message || String(this.state.error)));
        }
        return this.props.children;
      }
    }

    function MemorySettings({ ctx }: { ctx: Context }) {
      useUiLocale();
      const [saved, setSaved] = useState<Settings | null>(null);
      const [draft, setDraft] = useState<Settings | null>(null);
      const [models, setModels] = useState<Model[]>([]);
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        const catalogRequest = Promise.resolve()
          .then(() => ctx.remote.models.catalog())
          .catch(() => null);
        void Promise.all([requestSettings('read'), catalogRequest]).then(([result, catalogResult]) => {
          if (controller.signal.aborted) return;
          const { models: available, ...settings } = result;
          setSaved(settings);
          setDraft(settings);
          const selectable = new Set((available ?? []).map(model => modelValue(model)));
          const groups = catalogResult?.ok ? catalogResult.value.groups : [];
          setModels(groups.length ? groups.flatMap(group => group.models.map(model => ({
            provider: group.id, providerLabel: group.name, model: model.id, label: model.name,
            selectable: selectable.has(modelValue({ provider: group.id, model: model.id })),
          }))) : available ?? []);
        }).catch(reason => {
          if (!controller.signal.aborted) setError(failureText(reason));
        }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
      }, []);
      const dirty = Boolean(saved && draft && JSON.stringify(saved) !== JSON.stringify(draft));
      const groups: { provider: string; entries: Model[] }[] = [];
      for (const model of models) {
        let group = groups.find(item => item.provider === model.provider);
        if (!group) {
          group = { provider: model.provider, entries: [] };
          groups.push(group);
        }
        group.entries.push(model);
      }
      async function save(event: React.FormEvent) {
        event.preventDefault();
        if (!draft || !dirty || saving) return;
        setSaving(true);
        setError('');
        setNotice('');
        try {
          const result = await requestSettings('update', draft);
          setSaved(result);
          setDraft(result);
          setNotice(uiText('记忆设置已保存。', 'Memory settings saved.'));
        } catch (reason) { setError(failureText(reason)); }
        finally { setSaving(false); }
      }
      return h('section', { className: 'workpai-memory-settings' },
        h('header', { className: 'workpai-memory-settings-intro' },
          h('h2', null, uiText('记忆', 'Memory'))),
        loading && h('p', { role: 'status' }, uiText('正在加载记忆设置…', 'Loading memory settings…')),
        error && h('p', { className: 'workpai-memory-settings-error', role: 'alert' }, error),
        h('form', { onSubmit: save },
          draft && h('div', { className: 'workpai-memory-settings-field' },
            h('label', { htmlFor: 'workpai-memory-model' }, uiText('记忆整理模型', 'Memory model')),
            h('select', { id: 'workpai-memory-model', value: modelValue(draft.organizerModel), disabled: loading || saving,
              onChange: (event: React.ChangeEvent<HTMLSelectElement>) => {
                const value = event.target.value;
                setDraft(current => current && ({ ...current, organizerModel: value ? (() => {
                  const [provider, model] = JSON.parse(value);
                  return { provider, model };
                })() : null }));
              } },
            h('option', { value: '' }, uiText('跟随当前会话模型', 'Use the current chat model')),
            ...groups.map(group => h('optgroup', { key: group.provider, label: group.entries[0].providerLabel || group.provider },
              ...group.entries.map(entry => h('option', { key: modelValue(entry), value: modelValue(entry), disabled: entry.selectable === false },
                `${entry.label || entry.model}${entry.selectable === false ? uiText('（当前不可用）', ' (unavailable)') : ''}`)))),
            draft.organizerModel && !models.some(model => model.provider === draft.organizerModel?.provider && model.model === draft.organizerModel?.model)
              && h('optgroup', { label: uiText('当前设置不可用', 'Current setting unavailable') }, h('option', { value: modelValue(draft.organizerModel) },
                `${draft.organizerModel.provider} · ${draft.organizerModel.model}`))),
            h('p', null, uiText('用于临时会话、项目会话和 Marina 的记忆摘要、日记、周月小结及用户画像。选择「跟随当前会话模型」时，使用对应会话的模型。',
              'Used for temporary, project, and Marina chat summaries, journals, weekly and monthly reviews, and your profile. Choose “Use the current chat model” to follow each chat’s model.'))),
          h(GlobalMemorySettings),
          draft && h('div', { className: 'workpai-memory-settings-presets' },
            h('h3', null, uiText('新建会话预设', 'Defaults for new chats')),
            h('div', { className: 'workpai-memory-settings-switch' },
              h('div', null, h('strong', null, uiText('自动整理记忆', 'Summarize automatically')), h('p', null, uiText('此默认值用于之后新建的临时会话和项目会话。', 'Applies to new temporary and project chats.'))),
              h(Switch, { label: uiText('新会话默认自动整理记忆', 'Automatically summarize new chats'), checked: draft.defaultEnabled, disabled: saving,
                onChange: () => setDraft(current => current && ({ ...current, defaultEnabled: !current.defaultEnabled })) }))),
          draft && h('footer', null,
            h('span', { role: 'status', 'data-error': Boolean(error) }, saving ? uiText('正在保存…', 'Saving…') : error || notice),
            h(Button, { type: 'button', variant: 'outline', disabled: !dirty || saving, onClick: () => { setDraft(saved); setError(''); setNotice(''); } }, uiText('放弃更改', 'Discard changes')),
            h(Button, { type: 'submit', variant: 'primary', disabled: !dirty || saving || loading }, saving ? uiText('保存中…', 'Saving…') : uiText('保存', 'Save')))));
    }

    function preferenceStore(workspaceId: string, sessionId: string) {
      const key = JSON.stringify([workspaceId, sessionId]);
      if (!preferences.has(key)) preferences.set(key, createSnapshotStore({}));
      return preferences.get(key)!;
    }

    function MemoryStatusMonitor({ sessionId, workspaceId }: Scope) {
      const store = preferenceStore(workspaceId, sessionId);
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
      useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        async function refresh() {
          const before = store.getSnapshot();
          try {
            if (before.pending) return;
            const result = await request(sessionId, 'status', undefined, controller.signal);
            if (result && !controller.signal.aborted && store.getSnapshot() === before
              && (before.enabled !== result.enabled
                || before.organizing !== result.organizing || before.lastOrganizedAt !== result.lastOrganizedAt
                || before.lastBatch?.status !== result.lastBatch?.status
                || before.lastBatch?.updatedAt !== result.lastBatch?.updatedAt)) store.set(result);
          } catch { /* Leave the last observed status in place if a refresh fails. */ }
          finally {
            if (!controller.signal.aborted && store.getSnapshot().enabled !== false) timer = setTimeout(refresh, 4000);
          }
        }
        void refresh();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [sessionId, store, state.enabled]);
      return null;
    }

    function MemoryTabStatus({ sessionId, workspaceId }: Scope) {
      useUiLocale();
      const store = preferenceStore(workspaceId, sessionId);
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
      return state.lastBatch?.status === 'failed' && h('span', {
        className: 'workpai-memory-tab-warning', role: 'img', 'aria-label': uiText('记忆整理失败', 'Memory processing failed'), title: uiText('记忆整理失败', 'Memory processing failed'),
      }, h(IconWarningOutlineRegular, { size: 16 }));
    }

    function MemoryToggle({ sessionId, workspaceId }: Scope) {
      useUiLocale();
      const store = preferenceStore(workspaceId, sessionId);
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [confirmation, setConfirmation] = useState<boolean | null>(null);
      const [notice, setNotice] = useState<string | null>(null);
      useEffect(() => {
        const controller = new AbortController();
        if (store.getSnapshot().enabled === undefined) {
          void request(sessionId, 'status', undefined, controller.signal).then(result => {
            if (!controller.signal.aborted && !store.getSnapshot().pending) store.set(result);
          }).catch(error => {
            if (!controller.signal.aborted && store.getSnapshot().enabled === undefined) store.set({ error: failureText(error) });
          });
        }
        return () => controller.abort();
      }, [store, sessionId]);
      async function confirmToggle() {
        const before = store.getSnapshot();
        if (confirmation === null || before.pending) return;
        store.set({ ...before, pending: true, error: undefined });
        try {
          const result = await request(sessionId, 'preferences', { enabled: confirmation });
          store.set(result);
          setConfirmation(null);
          setNotice(result.enabled ? uiText('已开启当前会话的自动整理。', 'Automatic summaries are on for this chat.') : uiText('已关闭当前会话的自动整理。', 'Automatic summaries are off for this chat.'));
        } catch (error) { store.set({ ...before, error: failureText(error) }); }
      }
      const closeConfirmation = () => { if (!store.getSnapshot().pending) setConfirmation(null); };
      const action = confirmation ? uiText('开启', 'Enable') : uiText('关闭', 'Disable');
      return h('div', { className: 'workpai-memory-toggle' },
        h('div', { className: 'workpai-memory-toggle-group' },
          h('span', { 'aria-hidden': true }, uiText('记忆', 'Memory')),
          h(Switch, { label: uiText('自动整理当前会话记忆', 'Automatically summarize this chat'), checked: state.enabled ?? false,
            disabled: state.enabled === undefined || state.pending, onChange: () => {
              const current = store.getSnapshot();
              if (current.enabled === undefined || current.pending) return;
              setNotice(null);
              store.set({ ...current, error: undefined });
              setConfirmation(!current.enabled);
            } })),
        confirmation !== null && h(Modal, {
          open: true, className: 'workpai-glass-dialog', title: uiText('{0}当前会话记忆自动整理？', '{0} automatic summaries for this chat?', action), closeLabel: uiText('取消', 'Cancel'), onClose: closeConfirmation,
          description: confirmation ? enabledDescription() : disabledDescription(),
          footer: h(Fragment, null,
            h(Button, { variant: 'outline', disabled: state.pending, ...{ 'data-modal-autofocus': '' }, onClick: closeConfirmation }, uiText('取消', 'Cancel')),
            h(Button, { variant: 'primary', disabled: state.pending, onClick: confirmToggle }, state.pending ? uiText('正在保存…', 'Saving…') : uiText('确认{0}', '{0}', action))),
        }, state.error && h('p', { role: 'alert' }, state.error)),
        notice && h(Toast, { key: notice, text: notice, tone: 'success', holdMs: 5500, onDone: () => setNotice(null) }),
        confirmation === null && state.error && h('span', { role: 'alert' }, state.error));
    }

    function MemoryPage({ sessionId, workspaceId, standalone, openSource }: PageProps) {
      useUiLocale();
      const cached = pageState.get(sessionId);
      const [query, setQuery] = useState(cached?.query ?? '');
      const [selectedScope, setSearchScope] = useState(cached?.searchScope ?? 'workspace');
      const searchScope = standalone ? 'session' : selectedScope;
      const [selected, setSelected] = useState(cached?.selected);
      const [data, setData] = useState<Page | null>(null);
      const [results, setResults] = useState<Page | null>(null);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [revision, reload] = useState(0);
      const [draft, setDraft] = useState<Draft | null>(null);
      const [versions, setVersions] = useState<Decision[] | null>(null);
      const [original, setOriginal] = useState<{source: Source; value?: Message} | null>(null);
      const [confirmDelete, setConfirmDelete] = useState(false);
      const [pending, setPending] = useState(false);
      const selection = useRef<AbortController>(null);
      const layoutElement = useRef<HTMLDivElement>(null);
      const resultsElement = useRef<HTMLDivElement>(null);
      const selectedTimelineCard = useRef<HTMLElement>(null);
      const [detailOffset, setDetailOffset] = useState(0);
      const store = preferenceStore(workspaceId, sessionId);
      const status = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const shown = query.trim() ? results : data;
      const record = (shown?.decisions ?? []).find(item => item.id === selected);
      const segment = (shown?.segments ?? []).find(item => item.id === selected);
      const messages = shown?.messages ?? [];
      const records = shown?.decisions ?? [];
      const segments = shown?.segments ?? [];
      const timelineSegments = [...segments].sort((left, right) =>
        right.finishedAt.localeCompare(left.finishedAt) || right.id.localeCompare(left.id));

      useLayoutEffect(() => {
        const layout = layoutElement.current;
        const resultsElementValue = resultsElement.current;
        const card = selectedTimelineCard.current;
        if (!layout || !resultsElementValue || !segment || !card) {
          setDetailOffset(0);
          return undefined;
        }
        const measure = () => {
          const layoutBounds = layout.getBoundingClientRect();
          const next = layoutBounds.width >= 620
            ? Math.max(0, Math.round(card.getBoundingClientRect().top - layoutBounds.top)) : 0;
          setDetailOffset(previous => previous === next ? previous : next);
        };
        measure();
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined;
        observer?.observe(layout);
        observer?.observe(resultsElementValue);
        observer?.observe(card);
        window.addEventListener('resize', measure);
        return () => {
          observer?.disconnect();
          window.removeEventListener('resize', measure);
        };
      }, [selected, segment, query, timelineSegments.length]);

      useEffect(() => { pageState.set(sessionId, { query, searchScope, selected }); }, [sessionId, query, searchScope, selected]);
      useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        async function load() {
          try {
            const result = await request(sessionId, 'list', undefined, controller.signal);
            if (controller.signal.aborted) return;
            setData(result);
            if (store.getSnapshot().enabled === undefined) store.set({ enabled: result.enabled });
          } catch (failure) {
            if (!controller.signal.aborted) setError(failureText(failure));
          } finally {
            if (store.getSnapshot().enabled && !controller.signal.aborted) timer = setTimeout(load, 4000);
          }
        }
        void load();
        return () => { controller.abort(); clearTimeout(timer); };
      }, [sessionId, store, revision, status.enabled]);
      useEffect(() => {
        const value = query.trim();
        setResults(null);
        if (!value) { setLoading(false); return; }
        setLoading(true);
        const controller = new AbortController();
        const timer = setTimeout(() => {
          void request(sessionId, 'search', { query: value, scope: searchScope }, controller.signal).then(result => {
            if (!controller.signal.aborted) setResults(result);
          }).catch(failure => { if (!controller.signal.aborted) setError(failureText(failure)); })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        }, 250);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [query, searchScope, sessionId, revision, data?.lastOrganizedAt]);
      useEffect(() => () => selection.current?.abort(), [sessionId]);

      function select(id?: string) {
        selection.current?.abort();
        setSelected(id); setDraft(null); setOriginal(null); setVersions(null); setConfirmDelete(false); setError('');
      }
      async function read<A extends 'original' | 'history' | 'locate'>(action: A, fields: object, accept: (reply: Requests[A]) => void | Promise<void>) {
        selection.current?.abort();
        const controller = new AbortController();
        selection.current = controller;
        setError('');
        try {
          const result = await request(sessionId, action, fields, controller.signal);
          if (!controller.signal.aborted) await accept(result);
        } catch (failure) { if (!controller.signal.aborted) setError(failureText(failure)); }
      }
      function viewOriginal(source?: Source) {
        if (!source) return;
        void read('original', { source }, result => setOriginal({ source, value: result.original }));
      }
      async function locateOriginal(source: Source) {
        await read('locate', { source }, location => openSource(source, location));
      }
      async function write(action: 'save' | 'delete', fields: object, id?: string) {
        setPending(true); setError('');
        try {
          const result = await request(sessionId, action, fields);
          select(result.record?.id ?? id);
          reload(value => value + 1);
          if (result.record) setQuery('');
        } catch (failure) { setError(failureText(failure)); }
        finally { setPending(false); }
      }

      async function retryOrganization() {
        setPending(true); setError('');
        try {
          const result = await request(sessionId, 'retry', {});
          setData(previous => previous ? { ...previous, ...result, lastBatch: result.lastBatch } : result);
          store.set(result);
        } catch (failure) { setError(failureText(failure)); }
        finally { setPending(false); }
      }

      function evidence(sourceRefs: Source[]) {
        if (!sourceRefs.length) return null;
        return h('div', { className: 'workpai-memory-sources' },
          h('span', null, uiText('查看原话', 'View messages')),
          sourceRefs.map((source, index) => h('button', {
            key: JSON.stringify(source), type: 'button', 'aria-label': uiText('查看原话 ', 'View original message ') + (index + 1),
            onClick: () => viewOriginal(source),
          }, index + 1)));
      }

      function summaryDetail(item: Segment) {
        return h('div', null, h('h3', null, item.title),
          h('p', { className: 'workpai-memory-period' }, timeRange(item)),
          item.tags.length > 0 && h('ul', { className: 'workpai-memory-tags', 'aria-label': uiText('摘要标签', 'Summary tags') },
            item.tags.map(tag => h('li', { key: tag }, h(Button, { type: 'button', size: 'sm',
              'aria-label': uiText('按标签搜索 {0}', 'Search by tag: {0}', tag), onClick: () => searchTag(tag) }, tag)))),
          h(MemoryUsageRow, { usage: item.usage }),
          h('p', { className: 'workpai-memory-text' }, displaySummary(item.summary, item.sourceRefs)), evidence(item.sourceRefs),
          item.items.length > 0 && h('ul', { className: 'workpai-memory-items' }, item.items.map((detail, index) => h('li', {
            key: `${index}:${detail.title}`,
          }, h('strong', null, detail.title), h('small', null, itemLabels[detail.kind]),
          h('p', { className: 'workpai-memory-text' }, displaySummary(detail.text, detail.sourceRefs)), evidence(detail.sourceRefs),
          ['decision', 'constraint'].includes(detail.kind) && detail.sourceRefs.some(source => source.conversationId === sessionId)
          && h(Button, { size: 'sm', onClick: () => {
            setDraft({ title: detail.title, body: detail.text, sourceRefs: [] });
            viewOriginal(detail.sourceRefs.find(source => source.conversationId === sessionId));
          } }, uiText('保存为决定', 'Save as decision'))))));
      }

      function searchTag(tag: string) {
        setSelected(undefined);
        setOriginal(null);
        setError('');
        setQuery(tag);
      }

      const organizing = status.organizing ? status : data;
      const organizingStatus = !status.enabled ? uiText('当前会话自动整理已关闭', 'Automatic summaries are off for this chat')
        : organizing?.organizing === 'failed' ? uiText('自动整理已暂停', 'Automatic summaries paused')
        : organizing?.organizing === 'running' ? uiText('正在整理对话', 'Summarizing chat')
          : organizing?.organizing === 'retry' ? uiText('整理遇到问题，将自动重试', 'Could not summarize. Retrying automatically.')
            : organizing?.organizing === 'queued' ? uiText('等待整理', 'Waiting to summarize')
              : organizing?.lastOrganizedAt ? uiText('最近整理于 {0}', 'Last summarized {0}', date(organizing.lastOrganizedAt)) : uiText('等待可整理的对话', 'Waiting for completed turns');
      const failedBatch = organizing?.lastBatch?.status === 'failed' ? organizing.lastBatch : undefined;
      const failedMessage = failedBatch && (failureMessages[failedBatch.errorCategory] ?? uiText('整理过程遇到问题。', 'Could not organize memories.'));

      return h('section', { className: 'workpai-memory-page workpai-session-memory', 'aria-label': uiText('当前会话记忆', 'Memory for this chat') },
        h('header', { className: 'workpai-memory-header' },
          h('div', null, h('h2', null, !standalone && data?.title ? uiText('{0} · 会话记忆', '{0} · Chat memory', data.title) : uiText('会话记忆', 'Chat memory')),
            h('p', { role: 'status' }, standalone ? organizingStatus : uiText('记忆在工作区共享 · {0}', 'Shared across this workspace · {0}', organizingStatus))),
          h('div', { className: 'workpai-task-timeline-toolbar' },
            h('label', { className: 'workpai-task-search' }, h(IconSearchOutlineRegular, { size: 16 }),
              h('input', { type: 'search', 'aria-label': uiText('搜索记忆与对话', 'Search memories and chats'), placeholder: uiText('搜索记忆与对话', 'Search memories and chats'),
                maxLength: 400, value: query, onChange: event => { setError(''); setQuery(event.target.value); } })),
            !standalone && h('select', { className: 'workpai-conversation-task-filter', 'aria-label': uiText('记忆搜索范围', 'Search scope'), value: searchScope,
              onChange: (event: React.ChangeEvent<HTMLSelectElement>) => { select(undefined); setSearchScope(event.target.value); } },
              h('option', { value: 'workspace' }, uiText('整个项目', 'Entire project')), h('option', { value: 'session' }, uiText('当前会话', 'Current chat'))),
          )),
        failedBatch && h('div', { className: 'workpai-memory-failure', role: 'alert' },
          h(IconWarningOutlineRegular, { size: 18 }),
          h('div', null, h('strong', null, uiText('本批记忆整理失败，已暂停自动重试', 'This batch failed. Automatic retries paused.')),
            h('p', null, uiText('{0} 已尝试 {1} 次 · {2} 轮', '{0} Attempts: {1} · Turns: {2}', failedMessage, failedBatch.attemptCount, failedBatch.turnIds.length))),
          h(Button, { size: 'sm', disabled: pending || !status.enabled, onClick: retryOrganization }, pending ? uiText('正在重新尝试…', 'Retrying…') : uiText('手动重试', 'Retry manually'))),
        error && h('div', { role: 'alert' }, error, h(Button, { size: 'sm', onClick: () => { setError(''); reload(value => value + 1); } }, uiText('刷新', 'Refresh'))),
        (loading || (!data && !error)) && h('p', { role: 'status' }, loading ? uiText('正在查找…', 'Searching…') : uiText('正在加载记忆…', 'Loading memories…')),
        shown?.incomplete && h('p', { role: 'status' }, uiText('仍有消息待纳入搜索。', 'Some messages are still being indexed.')),
        shown && !records.length && !messages.length && !segments.length && h('p', null, query.trim() ? uiText('没有找到匹配的记录。', 'No matching results.')
          : standalone ? uiText('当前会话还没有整理出记忆。可以搜索聊天原文。', 'No summaries yet. You can search this chat.')
          : uiText('当前会话还没有整理出记忆。可以搜索项目记忆与对话。',
            'This chat has no summaries yet. You can search project memories and chats.')),
        h('div', { ref: layoutElement, className: 'workpai-memory-layout', 'data-show-detail': record || segment || draft ? '' : undefined },
          h('div', { ref: resultsElement, className: 'workpai-memory-results' },
            ...records.map(item => h('button', { key: item.id, type: 'button', 'aria-pressed': selected === item.id,
              onClick: () => select(item.id) }, h('strong', null, item.title), h('span', null, item.body.slice(0, 160)),
            h('small', null, uiText('决定与约束 · 生效 · {0}', 'Decisions and constraints · Active · {0}', date(item.recordedAt))))),
            timelineSegments.length > 0 && h('ol', { className: 'workpai-memory-timeline', 'aria-label': query.trim() ? uiText('摘要搜索结果', 'Matching summaries') : uiText('当前会话记忆时间线', 'Chat memory timeline') },
              ...timelineSegments.map(item => {
                const stamp = timelineDate(item.finishedAt);
                return h('li', { key: item.id, className: 'workpai-memory-timeline-entry' },
                  h('time', { className: 'workpai-memory-timeline-time', dateTime: item.finishedAt },
                    h('span', null, stamp.day), h('span', null, stamp.time)),
                  h('span', { className: 'workpai-memory-timeline-marker', 'aria-hidden': true }),
                  h('article', { ref: selected === item.id ? selectedTimelineCard : undefined,
                    className: 'workpai-memory-timeline-card', 'data-selected': selected === item.id ? '' : undefined },
                    h('button', { type: 'button', className: 'workpai-memory-timeline-open', 'aria-pressed': selected === item.id,
                      onClick: () => select(item.id) },
                    h('strong', null, item.title), h('span', null, displaySummary(item.summary, item.sourceRefs).slice(0, 240)),
                    h('small', null, uiText('分段摘要 · ', 'Summary · ') + timeRange(item, stamp))),
                    item.tags.length > 0 && h('ul', { className: 'workpai-memory-tags', 'aria-label': uiText('摘要标签', 'Summary tags') },
                      item.tags.map(tag => h('li', { key: tag }, h('button', { type: 'button', 'aria-label': uiText('按标签搜索 {0}', 'Search by tag: {0}', tag),
                        onClick: () => searchTag(tag) }, tag)))),
                    h(MemoryUsageRow, { usage: item.usage })));
              })),
            ...messages.map(item => h('div', { className: 'workpai-memory-result', key: JSON.stringify([item.conversationId, item.messageId]) },
              h('button', { type: 'button', onClick: () => { select(undefined); viewOriginal({ conversationId: item.conversationId, messageId: item.messageId }); } },
                h('strong', null, uiText('对话原文 · {0}', 'Original conversation · {0}', item.role === 'user' ? uiText('用户原话', 'Original messages') : uiText('Worker 回复', 'Worker reply'))), h('span', null, item.excerpt.slice(0, 260)), h('small', null, date(item.occurredAt))),
              item.role === 'user' && item.conversationId === sessionId && h(Button, { size: 'sm', onClick: () => {
                const source = { conversationId: item.conversationId, messageId: item.messageId };
                if (draft) setDraft({ ...draft, sourceRefs: [source] });
                else { select(undefined); setDraft({ title: '', body: item.excerpt, sourceRefs: [source] }); }
              } }, draft ? uiText('用作确认出处', 'Use as confirmation source') : uiText('记住这条', 'Remember this'))))),
          (record || segment || draft) && h('div', {
            className: 'workpai-memory-detail', 'data-selected': segment ? '' : undefined,
            style: segment && detailOffset ? { marginBlockStart: `${detailOffset}px` } : undefined,
          },
            h('button', { type: 'button', className: 'workpai-memory-close-detail', 'aria-label': uiText('关闭详情', 'Close details'),
              onClick: () => select(undefined) }, h(IconCloseOutlineRegular, { size: 16 })),
            draft ? h('form' as keyof HTMLElementTagNameMap, { onSubmit: event => { event.preventDefault(); void write('save', { decision: draft }); } },
              h('label', null, uiText('标题', 'Title'), h('input', { required: true, maxLength: 180, value: draft.title, onChange: event => setDraft({ ...draft, title: event.target.value }) })),
              h('label', null, uiText('内容', 'Content'), h('textarea', { required: true, maxLength: 12000, rows: 6, value: draft.body, onChange: (event: React.ChangeEvent<HTMLTextAreaElement>) => setDraft({ ...draft, body: event.target.value }) })),
              draft.sourceRefs.length ? evidence(draft.sourceRefs) : h('p', null, uiText('请搜索已确认的对话，选择「用作确认出处」。', 'Find the confirmed message and choose “Use as confirmation source”.')),
              h(Button, { type: 'submit', disabled: pending || !draft.sourceRefs.length }, uiText('保存', 'Save')))
              : record && h('div', null, h('h3', null, record.title), h('p', { className: 'workpai-memory-text' }, record.body),
                evidence(record.sourceRefs),
                h('div', { className: 'workpai-memory-actions' },
                  record.sourceRefs.some(source => source.conversationId === sessionId) && h(Button, { size: 'sm', onClick: () => setDraft({ id: record.id, expectedRevision: record.revision,
                    title: record.title, body: record.body, sourceRefs: [] }) }, uiText('更正', 'Correct')),
                  h(Button, { size: 'sm', onClick: () => void read('history', { id: record.id }, result => setVersions(result.versions)) }, uiText('历史版本', 'Version history')),
                  record.sourceRefs.some(source => source.conversationId === sessionId) && h(Button, { size: 'sm', onClick: () => setConfirmDelete(value => !value) }, uiText('删除', 'Delete'))),
                confirmDelete && h('div', null, h('p', null, uiText('确认删除这条记忆及其历史版本？', 'Delete this memory and all its versions?')),
                  h(Button, { size: 'sm', disabled: pending, onClick: () => void write('delete', { id: record.id, revision: record.revision }) }, uiText('确认删除', 'Delete'))),
                versions && h('ol', { className: 'workpai-memory-versions' }, ...versions.map(item => h('li', { key: item.revision },
                  h('strong', null, uiText('第 {0} 版 · {1}', 'Version {0} · {1}', item.revision, date(item.recordedAt))), h('p', { className: 'workpai-memory-text' }, item.body), evidence(item.sourceRefs))))),
            segment && summaryDetail(segment))),
        original && h(Modal, {
          open: true, title: original.value?.role === 'user' ? uiText('用户原话', 'Original messages') : original.value ? uiText('Worker 回复', 'Worker reply') : uiText('对话原文', 'Original conversation'),
          closeLabel: uiText('关闭', 'Close'), onClose: () => setOriginal(null), className: 'workpai-memory-original-modal workpai-glass-dialog',
          contentClassName: 'workpai-memory-original-content',
          description: original.value?.occurredAt ? date(original.value.occurredAt) : undefined,
          footer: original.value && h(Fragment, null,
            draft && original.value.role === 'user' && original.source.conversationId === sessionId && h(Button, { variant: 'primary', onClick: () => {
              setDraft({ ...draft, sourceRefs: [original.source] });
              setOriginal(null);
            } }, uiText('用作确认出处', 'Use as confirmation source')),
            h(Button, { variant: 'outline', onClick: () => {
              setOriginal(null);
              void locateOriginal(original.source);
            } }, uiText('打开来源会话', 'Open source chat'))),
        }, original.value ? h('p', { className: 'workpai-memory-original-text' }, original.value.text)
          : h('p', { role: 'status' }, uiText('原文不可用。', 'Original text unavailable.'))));
    }

    return { MemoryPage, GlobalMemoryPage, MemoryStatusMonitor, MemoryTabStatus, MemoryToggle, MemorySettings, MemorySettingsBoundary };
  },
});
