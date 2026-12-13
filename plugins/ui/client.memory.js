window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.memory.js',
  factory: require => {
    const { Component, createElement: h, Fragment, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } = require('react');
    const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store');
    const { Button, IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconDatabaseOutlineRegular,
      IconSearchOutlineRegular, IconTrashOutlineRegular, IconWarningOutlineRegular, MarkdownText, Modal, Switch, Toast } = require('@deepseek-ai/dsh-client-ui-primitives');
    const preferences = new Map();
    const pageState = new Map();
    const date = value => new Date(value).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
    const dayFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' });
    const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
    function timelineDate(value) {
      const parsed = new Date(value);
      return { day: dayFormat.format(parsed), time: timeFormat.format(parsed) };
    }

    // Some summaries quote their message IDs inline. Only abbreviate verified citations.
    function displaySummary(text, sources) {
      return text.replace(/[（(]([^（）()]+)[）)]/gu, (group, content) => {
        if (!/^(?:user|assistant):/u.test(content.trim())) return group;
        const ids = content.trim().split(/[、，,\s]+/u);
        const numbers = ids.map(id => sources.findIndex(source => source.messageId === id) + 1);
        return numbers.includes(0) ? group : '[' + numbers.join(', ') + ']';
      });
    }

    function timeRange(item, end = timelineDate(item.finishedAt)) {
      const start = timelineDate(item.startedAt);
      const finish = start.day === end.day ? end.time : end.day + ' ' + end.time;
      return start.day + ' ' + start.time + ' – ' + finish + ' · ' + item.turnCount + ' 轮';
    }

    const itemLabels = { decision: '待确认决定', constraint: '待确认约束', delivery: '交付', open: '待跟进', fact: '记录' };
    const enabledDescription = '后台分批整理本会话已结束的对话，包含开启前的历史轮次。整理结果供同一工作区查阅。';
    const disabledDescription = '关闭后，后台暂停整理当前会话。仍可查阅和搜索已有的项目记忆。';
    const failureMessages = {
      configuration: '模型配置或账户认证失败，请检查当前会话的模型设置。',
      network: '连接模型服务时遇到网络问题。',
      rate_limit: '模型服务正在限流。',
      provider: '模型服务暂时不可用。',
      sdk: '整理 Agent 执行失败。',
      model_output: '模型输出未通过结构或引用校验。',
      storage: '保存摘要时遇到问题。',
      source_changed: '整理期间会话来源发生变化。',
      input_changed: '整理期间历史对话发生变化。',
      history: '读取会话历史时遇到问题。',
      internal: '整理过程遇到问题。',
      interrupted: '整理任务被中断。',
    };
    const globalFailureMessages = {
      'invalid-output': '模型返回的内容无法保存为摘要。',
      'model-unavailable': '请检查 Marina 当前选择的模型。',
      'organizer-failed': '后台整理请求失败，可在诊断日志中查看记录。',
      interrupted: '整理任务被中断。',
    };

    function compactTokens(value) {
      if (!Number.isSafeInteger(value) || value < 0) return '—';
      if (value < 1000) return String(value);
      const scaled = value < 1_000_000 ? value / 1000 : value / 1_000_000;
      const unit = value < 1_000_000 ? 'K' : 'M';
      const formatted = scaled >= 100 ? String(Math.round(scaled)) : String(Math.round(scaled * 10) / 10);
      return `${formatted}${unit} tok`;
    }

    function exactTokens(value) {
      return Number.isSafeInteger(value) && value >= 0 ? value.toLocaleString('en-US') : '未返回';
    }

    function formatReportedPrice(price) {
      if (price.currency) {
        try { return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: price.currency, maximumFractionDigits: 8 }).format(price.amount); }
        catch { /* Keep the provider amount visible when the runtime lacks currency metadata. */ }
      }
      return `${price.amount.toLocaleString('en-US', { maximumFractionDigits: 8 })}${price.currency ? ` ${price.currency}` : ''}`;
    }

    function MemoryUsageRow({ usage }) {
      const detailsId = useId();
      if (!usage) return null;
      const cacheHit = Number.isFinite(usage.cacheHitPercent) ? `${usage.cacheHitPercent}%` : undefined;
      const prices = usage.reportedPrices ?? [];
      const reportedPrice = prices.map(formatReportedPrice).join(' · ');
      const fee = usage.reportedPriceStatus === 'unavailable' ? '费用未返回' : reportedPrice || '费用未返回';
      const detailRows = [
        ['输入总量', exactTokens(usage.inputTokens)],
        ['缓存命中', cacheHit ?? '数据不可用'],
        ...(usage.uncachedInputTokens !== undefined ? [['未缓存输入', exactTokens(usage.uncachedInputTokens)]] : []),
        ...(usage.cacheReadTokens !== undefined ? [['缓存读取', exactTokens(usage.cacheReadTokens)]] : []),
        ...(usage.cacheWriteTokens !== undefined ? [['缓存写入', exactTokens(usage.cacheWriteTokens)]] : []),
        ['输出', exactTokens(usage.outputTokens)],
        ['模型请求', String(usage.requests)],
        ['提供方费用', fee],
        ...(usage.models?.length ? [['模型', usage.models.join(' · ')]] : []),
      ];
      return h('div', { className: 'workpai-memory-usage' },
        h('div', { className: 'workpai-memory-usage-line' },
          h('button', { type: 'button', className: 'workpai-memory-usage-pill', popoverTarget: detailsId,
            'aria-controls': detailsId, 'aria-haspopup': 'dialog' },
          h(IconDatabaseOutlineRegular, { size: 14, 'aria-hidden': true }),
          h('span', null, `${compactTokens(usage.totalTokens)} · 缓存命中 ${cacheHit ?? '—'}`)),
          h('span', { className: 'workpai-memory-usage-fee', 'data-available': Boolean(reportedPrice) }, fee)),
        h('div', { id: detailsId, popover: 'auto', className: 'workpai-memory-usage-details', role: 'dialog', 'aria-label': '记忆整理用量详情' },
          h('div', { className: 'workpai-memory-usage-title' },
            h(IconDatabaseOutlineRegular, { size: 14, 'aria-hidden': true }), 'Token 用量',
            h('span', null, exactTokens(usage.totalTokens))),
          h('dl', null, ...detailRows.flatMap(([label, value]) => [h('dt', { key: `${label}:label` }, label), h('dd', { key: `${label}:value` }, value)])),
          !usage.complete && h('p', null, '部分请求未返回完整 Token 用量。'),
          usage.reportedPriceStatus === 'unavailable' && h('p', null, '模型服务没有返回价格，本页不按费率估算。')));
    }

    async function request(sessionId, action, fields, signal) {
      const response = await fetch(`/api/workpai-memory/${action}`, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'content-type': 'application/json', 'x-workpai-memory': '1' },
        body: JSON.stringify({ sessionId, ...fields }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || '暂时无法访问工作区记忆，请重试。');
      return result;
    }

    async function requestSettings(operation, settings) {
      const response = await fetch('/api/workpai-memory/settings', {
        method: 'POST', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-workpai-memory': '1' },
        body: JSON.stringify({ operation, ...settings }),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || '暂时无法读取记忆设置，请重试。');
      return result;
    }

    async function globalRequest(action, input = {}, signal) {
      const response = await fetch(`/api/workpai-global-memory/${action}`, {
        method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-workpai-memory': '1' },
        body: JSON.stringify(input),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.error || '暂时无法访问 Marina 记忆，请重试。');
      return result;
    }

    function GlobalMemorySettings() {
      const [enabled, setEnabled] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        void globalRequest('settings', {}, controller.signal).then(result => setEnabled(result.enabled))
          .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
        return () => controller.abort();
      }, []);
      async function change() {
        setBusy(true);
        setError('');
        try { setEnabled((await globalRequest('settings', { enabled: !enabled })).enabled); }
        catch (reason) { setError(reason.message); }
        finally { setBusy(false); }
      }
      return h('section', { className: 'workpai-memory-settings-presets' },
        h('h3', null, 'Marina'),
        h('div', { className: 'workpai-memory-settings-switch' },
          h('div', null, h('strong', null, '自动整理与 Marina 的聊天'),
            h('p', null, '在后台分批生成聊天摘要。关闭后仍可查阅和主动保存记忆。')),
          h(Switch, { label: '自动整理与 Marina 的聊天', checked: Boolean(enabled), disabled: busy || enabled === null, onChange: change })),
        error && h('p', { role: 'alert' }, error));
    }

    function GlobalReviewPage({ project, revision, failures }) {
      const [period, setPeriod] = useState('day');
      const [scope, setScope] = useState('');
      const [historical, setHistorical] = useState(false);
      const [page, setPage] = useState(null);
      const [error, setError] = useState('');
      const [source, setSource] = useState(null);
      const [loading, setLoading] = useState(false);
      const [details, setDetails] = useState(null);
      const [deleting, setDeleting] = useState(null);
      const [refresh, setRefresh] = useState(0);
      async function retry() {
        try { await globalRequest('review-retry'); }
        catch (reason) { setError(reason.message); }
      }
      useEffect(() => {
        const controller = new AbortController();
        void globalRequest('reviews', { project, historical, period, scope: scope || undefined }, controller.signal)
          .then(result => { if (!controller.signal.aborted) { setPage(result); setError(''); } })
          .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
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
        setLoading(true);
        try {
          const result = await globalRequest('reviews', { project, historical, period, scope: scope || undefined, before: page.next });
          setPage(current => current === page ? { ...result, reviews: [...page.reviews, ...result.reviews], projects: page.projects } : current);
        } catch (reason) { setError(reason.message); }
        finally { setLoading(false); }
      }
      async function removeHistory() {
        try {
          await globalRequest('review-delete-archive', deleting);
          if (!deleting.day) setScope('');
          setDeleting(null);
          setRefresh(value => value + 1);
        } catch (reason) { setError(reason.message); }
      }
      return h(Fragment, null,
        h('div', { className: 'workpai-task-timeline-toolbar' },
          h('select', { 'aria-label': '回顾周期', className: 'workpai-conversation-task-filter', value: period,
            onChange: event => setPeriod(event.target.value) },
          h('option', { value: 'day' }, '日记'), h('option', { value: 'week' }, '周小结'), h('option', { value: 'month' }, '月小结')),
          project && h(Button, { variant: 'outline', 'aria-pressed': historical, onClick: () => {
            setScope(''); setPage(null); setHistorical(!historical);
          } }, '历史项目'),
          project && h('select', { 'aria-label': '回顾项目', className: 'workpai-conversation-task-filter', value: scope,
            onChange: event => setScope(event.target.value) },
          h('option', { value: '' }, '全部项目'),
          ...(page?.projects ?? []).map(({ id, title }) => h('option', { key: id, value: id }, title))),
          historical && scope && h(Button, { variant: 'outline', onClick: () => setDeleting({ scope }) }, '删除此项目的回顾')),
        error && h('p', { role: 'alert' }, error),
        failures > 0 && h('div', { className: 'workpai-memory-failure' },
          h(IconWarningOutlineRegular, { size: 18, 'aria-hidden': true }),
          h('div', null, `${failures} 份回顾生成失败`),
          h(Button, { variant: 'outline', onClick: retry }, '重试')),
        page && !page.reviews.length && h('p', { role: 'status' }, '这个范围还没有回顾。'),
        h('ol', { className: 'workpai-memory-timeline' }, ...(page?.reviews ?? []).map(review => h('li', {
          key: JSON.stringify([review.scope, review.period, review.day]), className: 'workpai-memory-timeline-entry',
        },
        h('time', { className: 'workpai-memory-timeline-time', dateTime: review.day }, review.day),
        h('span', { className: 'workpai-memory-timeline-marker', 'aria-hidden': true }),
        h('article', { className: 'workpai-memory-timeline-card' },
          h('h3', null, review.title),
          (review.project || review.startedOn !== review.endedOn) && h('p', { className: 'workpai-memory-period' },
            [review.project, review.startedOn !== review.endedOn && `${review.startedOn} 至 ${review.endedOn}`].filter(Boolean).join(' · ')),
          h('div', { className: 'workpai-review-body' }, h(MarkdownText, { text: review.body, omitHtml: true })),
          review.historical ? h('footer', null, h('small', null, '项目已移除 · 原出处已无法打开'),
            h(Button, { variant: 'outline', onClick: () => setDeleting({ scope: review.scope, day: review.day, period: review.period }) }, '删除回顾'))
            : h('details', null, h('summary', null, `查看来源（${review.sources.length}）`),
            h('ol', null, review.sources.map((item, index) => h('li', { key: index },
              h(Button, { variant: 'outline', onClick: () => setSource({ scope: review.scope, period: review.period, day: review.day, index }) },
                `${date(item.sourceAt)} · ${item.kind === 'decision' ? '决定' : '摘要'}`))))),
          h(MemoryUsageRow, { usage: review.usage }))))),
        page?.next && h(Button, { variant: 'outline', onClick: more, disabled: loading }, '更早的回顾'),
        h(Modal, { open: Boolean(source), className: 'workpai-glass-dialog workpai-memory-original-modal',
          contentClassName: 'workpai-memory-original-content', title: '回顾来源', closeLabel: '关闭', onClose: () => setSource(null) },
          details ? h(Fragment, null, h('h3', null, details.title), h('p', { className: 'workpai-memory-text' }, details.summary ?? details.text))
            : h('p', null, details === false ? '这条来源已不可用。' : '正在读取来源…')),
        h(Modal, { open: Boolean(deleting), className: 'workpai-glass-dialog', title: '删除历史回顾？', closeLabel: '关闭', onClose: () => setDeleting(null),
          description: '删除后无法恢复。引用这份历史日记的周、月小结也会移除。',
          footer: h('div', { className: 'workpai-global-memory-actions' },
            h(Button, { variant: 'outline', onClick: () => setDeleting(null) }, '取消'),
            h(Button, { variant: 'primary', onClick: () => void removeHistory() }, '确认删除')) }));
    }

    const profileScopes = { general: '通用', communication: '沟通方式', workflow: '协作习惯' };
    function GlobalProfilePage({ revision }) {
      const [entries, setEntries] = useState(null);
      const [editing, setEditing] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [version, setVersion] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        void globalRequest('profile', {}, controller.signal).then(result => {
          if (!controller.signal.aborted) setEntries(result.entries);
        }).catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
        return () => controller.abort();
      }, [revision, version]);
      async function change(operation, item) {
        setBusy(true);
        setError('');
        try {
          const key = item.id ? { id: item.id, revision: item.revision } : {};
          const fields = ['add', 'save'].includes(operation) ? { text: item.text, scope: item.scope } : {};
          if (operation === 'clear') await globalRequest('profile-clear');
          else await globalRequest('profile-edit', { operation, ...key, ...fields });
          setEditing(null);
          setVersion(current => current + 1);
        } catch (reason) { setError(reason.message); }
        finally { setBusy(false); }
      }
      const clearing = editing?.clearing;
      const deleting = clearing || editing?.deleting;
      const operation = clearing ? 'clear' : editing?.deleting ? 'delete' : editing?.id ? 'save' : 'add';
      return h(Fragment, null,
        h('div', { className: 'workpai-task-timeline-toolbar' },
          h(Button, { variant: 'outline', onClick: () => setEditing({ text: '', scope: 'general' }), disabled: busy }, '添加偏好'),
          h(Button, { variant: 'outline', className: 'workpai-profile-clear', disabled: busy || !entries?.length,
            onClick: () => setEditing({ clearing: true }) }, h(IconTrashOutlineRegular, { size: 16, 'aria-hidden': true }), '清空用户画像')),
        error && h('p', { role: 'alert' }, error),
        entries && !entries.length && h('p', { role: 'status' }, '还没有用户画像。'),
        ...(entries ?? []).map(entry => h('article', { className: 'workpai-memory-timeline-card', key: entry.id },
          h('h3', null, entry.text),
          h('p', { className: 'workpai-memory-period' }, profileScopes[entry.scope],
            h('span', { className: 'workpai-profile-state', 'data-state': entry.state }, entry.state === 'confirmed' ? '已确认' : '待确认')),
          entry.source && h('details', null, h('summary', null, entry.sourceDeleted ? '已保存的原话摘录' : '用户原话'),
            h('blockquote', { className: 'workpai-memory-text' }, entry.source.quote)),
          h('footer', null, entry.state === 'candidate' && h(Button, { variant: 'primary', disabled: busy,
            onClick: () => void change('confirm', entry) }, '确认偏好'),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => setEditing(entry) }, '编辑'),
          h(Button, { variant: 'outline', disabled: busy, className: 'workpai-memory-delete', onClick: () => setEditing({ ...entry, deleting: true }) }, '删除')))),
        h(Modal, { open: Boolean(editing), className: 'workpai-glass-dialog', tone: deleting ? 'warning' : undefined,
          title: clearing ? '清空用户画像？' : editing?.deleting ? '删除这条偏好？' : editing?.id ? '编辑偏好' : '添加偏好',
          description: clearing ? '将永久删除全部已确认和待确认的偏好及其原话摘录。Marina 记忆线、日记和聊天记录会保留。' : undefined,
          closeLabel: '关闭', onClose: () => { if (!busy) setEditing(null); },
          footer: h('div', { className: 'workpai-global-memory-actions' },
            h(Button, { variant: 'outline', disabled: busy, onClick: () => setEditing(null) }, '取消'),
            h(Button, { variant: 'primary', disabled: busy || (!deleting && !editing?.text.trim()),
              onClick: () => void change(operation, editing) }, clearing ? '确认清空' : deleting ? '确认删除' : '保存偏好')) },
        editing && !deleting && h('div', { className: 'workpai-global-profile-fields' },
          h('label', null, '适用范围', h('select', { value: editing.scope,
            onChange: event => setEditing({ ...editing, scope: event.target.value }) },
          ...Object.entries(profileScopes).map(([id, label]) => h('option', { key: id, value: id }, label)))),
          h('label', null, '偏好内容', h('textarea', { value: editing.text, maxLength: 500, rows: 4,
            onChange: event => setEditing({ ...editing, text: event.target.value }) }))),
        editing && error && h('p', { role: 'alert' }, error)));
    }

    function GlobalSummary({ text }) {
      const paragraph = useRef(null);
      const id = useId();
      const [expanded, setExpanded] = useState(false);
      const [long, setLong] = useState(false);
      useLayoutEffect(() => {
        const node = paragraph.current;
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
        expanded ? '收起全文' : '展开全文', h(IconChevronDownOutlineRegular, { size: 13, 'aria-hidden': true })));
    }

    function GlobalTranscript({ id, sources }) {
      const [messages, setMessages] = useState([]);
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
      return h('ol', { className: 'workpai-global-transcript', 'aria-label': '对话消息', tabIndex: 0,
        'data-long': sources.length >= 8 ? '' : undefined },
        messages.map((text, index) => {
          const ref = sources[index];
          const { day, time } = timelineDate(ref.time);
          const firstOfDay = !index || timelineDate(sources[index - 1].time).day !== day;
          return h('li', { key: ref.seq, 'data-role': ref.role },
            firstOfDay && h('span', { className: 'workpai-transcript-day' }, day),
            h('header', null, ref.role === 'user' ? '我' : 'Marina',
              h('time', { dateTime: new Date(ref.time).toISOString() }, time)),
            text ? h('p', { className: 'workpai-memory-original-text' }, text) : h('small', null, '这条原话已不可用。'));
        }),
        messages.length < sources.length && h('li', { role: 'status' }, '正在读取原话…'));
    }

    function GlobalMemoryPage() {
      const [tab, setTab] = useState('timeline');
      const [query, setQuery] = useState('');
      const [search, setSearch] = useState('');
      const [composing, setComposing] = useState(false);
      const [page, setPage] = useState(null);
      const [status, setStatus] = useState(null);
      const [error, setError] = useState('');
      const [dialog, setDialog] = useState(null);
      const [busy, setBusy] = useState(false);
      const [version, setVersion] = useState(0);
      useEffect(() => {
        const controller = new AbortController();
        let timer;
        async function refresh() {
          try {
            const current = await globalRequest('status', {}, controller.signal);
            if (!controller.signal.aborted) setStatus(current);
          } catch (reason) {
            if (!controller.signal.aborted) setError(reason.message);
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
          .catch(reason => { if (!controller.signal.aborted) setError(reason.message); });
        return () => controller.abort();
      }, [search, revision, version]);
      const original = dialog?.kind === 'source' ? dialog : null;
      async function change(action, fields) {
        setBusy(true);
        setError('');
        try {
          await globalRequest(action, fields);
          setDialog(null);
          setVersion(current => current + 1);
        } catch (reason) { setError(reason.message); }
        finally { setBusy(false); }
      }
      async function nextPage() {
        setBusy(true);
        setError('');
        try {
          const result = await globalRequest('list', { before: page.next });
          setPage(current => current === page ? { ...result, summaries: [...current.summaries, ...result.summaries] } : current);
        } catch (reason) { setError(reason.message); }
        finally { setBusy(false); }
      }
      function searchMemory(value) {
        setError('');
        setQuery(value);
        setSearch(value.trim());
      }
      const deleting = dialog?.kind === 'clear' || dialog?.kind === 'delete';
      const sourceCard = original && page?.summaries.find(item => item.id === original.id);
      return h('section', { className: 'workpai-memory-page workpai-global-memory', 'aria-label': 'Marina 记忆' },
        h('header', { className: 'workpai-memory-header' },
          h('nav', { className: 'workpai-global-review-nav', 'aria-label': 'Marina 记忆视图' },
            ...[['timeline', 'Marina 记忆线'], ['personal', 'Marina 日记'], ['project', '项目动态'], ['profile', '用户画像']].map(([id, label]) =>
              h('button', { key: id, type: 'button', 'aria-pressed': tab === id, onClick: () => setTab(id) }, label))),
          tab === 'timeline' && h('form', { className: 'workpai-task-timeline-toolbar',
            onSubmit: event => { event.preventDefault(); if (!composing) searchMemory(query); } },
            h('label', { className: 'workpai-task-search' }, h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }),
              h('input', { type: 'search', 'aria-label': '搜索 Marina 记忆', placeholder: '搜索摘要和标签', value: query, maxLength: 400,
                onCompositionStart: () => setComposing(true), onCompositionEnd: () => setComposing(false),
                onChange: event => { setError(''); setQuery(event.target.value); } })),
            h('button', { type: 'button', className: 'workpai-memory-clear', 'aria-label': '清除 Marina 记忆',
              title: '清除 Marina 记忆', onClick: () => setDialog({ kind: 'clear' }), disabled: busy },
              h(IconTrashOutlineRegular, { size: 16, 'aria-hidden': true })))),
        tab === 'profile' ? h(GlobalProfilePage, { revision: status?.reviewRevision })
          : tab !== 'timeline' ? h(GlobalReviewPage, { key: tab, project: tab === 'project', revision: status?.reviewRevision,
          failures: status?.reviewFailures }) : h(Fragment, null,
        error && h('p', { role: 'alert' }, error),
        status?.failed && h('div', { className: 'workpai-memory-failure', role: 'alert' },
          h(IconWarningOutlineRegular, { size: 18, 'aria-hidden': true }),
          h('div', null, h('strong', null, 'Marina 记忆整理失败'),
            h('p', null, globalFailureMessages[status.failure] ?? '可在诊断日志中查看记录。')),
          h(Button, { variant: 'outline', disabled: busy, onClick: () => void change('retry') }, '重试')),
        !status?.failed && (organizing || status?.retryAt || status?.enabled === false) && h('p', { role: 'status' },
          organizing ? '正在整理 Marina 记忆…' : status.retryAt ? '等待重试…' : '自动整理已关闭'),
        status?.enabled && status.projectContext && h('p', null, '当前聊天引用了项目资料。引用后的对话保留在聊天历史中。'),
        page && !page.summaries.length && h('p', { role: 'status' }, search ? '没有匹配的记忆。' : '还没有 Marina 记忆。'),
        h('ol', { className: 'workpai-memory-timeline' }, ...(page?.summaries ?? []).map(item => h('li', {
          key: item.id, className: 'workpai-memory-timeline-entry',
        },
        h('time', { className: 'workpai-memory-timeline-time', dateTime: new Date(item.endedAt).toISOString() },
          h('span', null, dayFormat.format(new Date(item.endedAt))), h('span', null, timeFormat.format(new Date(item.endedAt)))),
        h('span', { className: 'workpai-memory-timeline-marker', 'aria-hidden': true }),
        h('article', { className: 'workpai-memory-timeline-card' },
          h('h3', null, item.title),
          h(GlobalSummary, { text: item.summary }),
          item.tags.length > 0 && h('ul', { className: 'workpai-memory-tags', 'aria-label': '摘要标签' },
            item.tags.map((tag, index) => h('li', { key: index }, h('button', { type: 'button',
              'aria-label': '按标签搜索 ' + tag, onClick: () => searchMemory(tag) }, tag)))),
          h('footer', null, h('small', null, item.kind === 'explicit' ? '主动记住' : item.turnCount + ' 轮对话'),
            h(MemoryUsageRow, { usage: item.usage }),
            item.sourceDeleted || !item.sources.length ? h('small', null, '原话已删除') : h(Button, { variant: 'outline',
              onClick: () => setDialog({ kind: 'source', id: item.id, sources: item.sources }) }, '查看原话'),
            h(Button, { variant: 'outline', className: 'workpai-memory-delete', onClick: () => setDialog({ kind: 'delete', id: item.id }) }, '删除')))))),
        page?.next && h(Button, { variant: 'outline', disabled: busy, onClick: nextPage }, '加载更早的记忆'),
        h(Modal, { open: Boolean(dialog), className: original ? 'workpai-glass-dialog workpai-memory-original-modal' : 'workpai-glass-dialog',
          contentClassName: original ? 'workpai-transcript-content' : undefined, onClose: () => { if (!busy) setDialog(null); },
          title: original ? '对话原文' : dialog?.kind === 'clear' ? '清除 Marina 记忆？' : '删除这条记忆？',
          closeLabel: '关闭', tone: deleting ? 'warning' : undefined,
          description: sourceCard ? sourceCard.title + ' · ' + (sourceCard.kind === 'explicit' ? '主动记住' : sourceCard.turnCount + ' 轮对话')
            : dialog?.kind === 'clear' ? '将清除记忆线中的全部记录、Marina 日记和周月小结。用户画像、聊天记录和项目动态会保留。'
            : deleting ? '此操作会永久删除选中的记忆。聊天历史会保留。' : undefined,
          footer: deleting ? h('div', { className: 'workpai-global-memory-actions' },
            h(Button, { variant: 'outline', disabled: busy, onClick: () => setDialog(null) }, '取消'),
            h(Button, { variant: 'primary', disabled: busy, onClick: () => void change(dialog.kind, dialog.id ? { id: dialog.id } : {}) }, '确认删除')) : undefined,
        }, original && (sourceCard && !sourceCard.sourceDeleted
          ? h(GlobalTranscript, { key: original.id, id: original.id, sources: original.sources })
          : h('p', { role: 'status' }, '原话已不可用。')))));
    }

    function modelValue(model) { return model ? JSON.stringify([model.provider, model.model]) : ''; }

    class MemorySettingsBoundary extends Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) { return { error }; }

      componentDidCatch(error) {
        console.error('WorkPai memory settings failed to render', error);
      }

      render() {
        if (this.state.error) {
          return h('section', { className: 'workpai-memory-settings', role: 'alert' },
            h('h2', null, '记忆设置暂时无法显示'),
            h('p', null, this.state.error.message || String(this.state.error)));
        }
        return this.props.children;
      }
    }

    function MemorySettings({ ctx }) {
      const [saved, setSaved] = useState(null);
      const [draft, setDraft] = useState(null);
      const [models, setModels] = useState([]);
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      useEffect(() => {
        const controller = new AbortController();
        const catalogRequest = Promise.resolve()
          .then(() => ctx.remote.session.modelCatalog())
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
          if (!controller.signal.aborted) setError(reason.message);
        }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
      }, []);
      const dirty = Boolean(saved && draft && JSON.stringify(saved) !== JSON.stringify(draft));
      const groups = [];
      for (const model of models) {
        let group = groups.find(item => item.provider === model.provider);
        if (!group) {
          group = { provider: model.provider, entries: [] };
          groups.push(group);
        }
        group.entries.push(model);
      }
      async function save(event) {
        event.preventDefault();
        if (!draft || !dirty || saving) return;
        setSaving(true);
        setError('');
        setNotice('');
        try {
          const result = await requestSettings('update', draft);
          setSaved(result);
          setDraft(result);
          setNotice('记忆设置已保存。');
        } catch (reason) { setError(reason.message); }
        finally { setSaving(false); }
      }
      return h('section', { className: 'workpai-memory-settings' },
        h('header', { className: 'workpai-memory-settings-intro' },
          h('h2', null, '记忆')),
        loading && h('p', { role: 'status' }, '正在加载记忆设置…'),
        error && h('p', { className: 'workpai-memory-settings-error', role: 'alert' }, error),
        h('form', { onSubmit: save },
          draft && h('div', { className: 'workpai-memory-settings-field' },
            h('label', { htmlFor: 'workpai-memory-model' }, '记忆整理模型'),
            h('select', { id: 'workpai-memory-model', value: modelValue(draft.organizerModel), disabled: loading || saving,
              onChange: event => {
                const value = event.target.value;
                setDraft(current => ({ ...current, organizerModel: value ? (() => {
                  const [provider, model] = JSON.parse(value);
                  return { provider, model };
                })() : null }));
              } },
            h('option', { value: '' }, '跟随当前会话模型'),
            ...groups.map(group => h('optgroup', { key: group.provider, label: group.entries[0].providerLabel || group.provider },
              ...group.entries.map(entry => h('option', { key: modelValue(entry), value: modelValue(entry), disabled: entry.selectable === false },
                `${entry.label || entry.model}${entry.selectable === false ? '（当前不可用）' : ''}`)))),
            draft.organizerModel && !models.some(model => model.provider === draft.organizerModel.provider && model.model === draft.organizerModel.model)
              && h('optgroup', { label: '当前设置不可用' }, h('option', { value: modelValue(draft.organizerModel) },
                `${draft.organizerModel.provider} · ${draft.organizerModel.model}`))),
            h('p', null, '用于项目会话和 Marina 的记忆摘要、日记、周月小结及用户画像。选择「跟随当前会话模型」时，使用对应会话的模型。')),
          h(GlobalMemorySettings),
          draft && h('div', { className: 'workpai-memory-settings-presets' },
            h('h3', null, '新建项目会话预设'),
            h('div', { className: 'workpai-memory-settings-switch' },
              h('div', null, h('strong', null, '自动整理记忆'), h('p', null, '此默认值用于之后新建的项目会话。')),
              h(Switch, { label: '新会话默认自动整理记忆', checked: draft.defaultEnabled, disabled: saving,
                onChange: () => setDraft(current => ({ ...current, defaultEnabled: !current.defaultEnabled })) }))),
          draft && h('footer', null,
            h('span', { role: 'status', 'data-error': Boolean(error) }, saving ? '正在保存…' : error || notice),
            h(Button, { type: 'button', variant: 'outline', disabled: !dirty || saving, onClick: () => { setDraft(saved); setError(''); setNotice(''); } }, '放弃更改'),
            h(Button, { type: 'submit', variant: 'primary', disabled: !dirty || saving || loading }, saving ? '保存中…' : '保存'))));
    }

    function preferenceStore(workspaceId, sessionId) {
      const key = JSON.stringify([workspaceId, sessionId]);
      if (!preferences.has(key)) preferences.set(key, createSnapshotStore({}));
      return preferences.get(key);
    }

    function MemoryStatusMonitor({ sessionId, workspaceId }) {
      const store = preferenceStore(workspaceId, sessionId);
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
      useEffect(() => {
        const controller = new AbortController();
        let timer;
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

    function MemoryTabStatus({ sessionId, workspaceId }) {
      const store = preferenceStore(workspaceId, sessionId);
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
      return state.lastBatch?.status === 'failed' && h('span', {
        className: 'workpai-memory-tab-warning', role: 'img', 'aria-label': '记忆整理失败', title: '记忆整理失败',
      }, h(IconWarningOutlineRegular, { size: 16, 'aria-hidden': true }));
    }

    function MemoryToggle({ sessionId, workspaceId }) {
      const store = preferenceStore(workspaceId, sessionId);
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
      const [confirmation, setConfirmation] = useState(null);
      const [notice, setNotice] = useState(null);
      useEffect(() => {
        const controller = new AbortController();
        if (store.getSnapshot().enabled === undefined) {
          void request(sessionId, 'status', undefined, controller.signal).then(result => {
            if (!controller.signal.aborted && !store.getSnapshot().pending) store.set(result);
          }).catch(error => {
            if (!controller.signal.aborted && store.getSnapshot().enabled === undefined) store.set({ error: error.message });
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
          setNotice(result.enabled ? '已开启当前会话的自动整理。' : '已关闭当前会话的自动整理。');
        } catch (error) { store.set({ ...before, error: error.message }); }
      }
      const closeConfirmation = () => { if (!store.getSnapshot().pending) setConfirmation(null); };
      const action = confirmation ? '开启' : '关闭';
      return h('div', { className: 'workpai-memory-toggle' },
        h('div', { className: 'workpai-memory-toggle-group' },
          h('span', { 'aria-hidden': true }, '记忆'),
          h(Switch, { label: '自动整理当前会话记忆', checked: state.enabled ?? false,
            disabled: state.enabled === undefined || state.pending, onChange: () => {
              const current = store.getSnapshot();
              if (current.enabled === undefined || current.pending) return;
              setNotice(null);
              store.set({ ...current, error: undefined });
              setConfirmation(!current.enabled);
            } })),
        confirmation !== null && h(Modal, {
          open: true, className: 'workpai-glass-dialog', title: `${action}当前会话记忆自动整理？`, closeLabel: '取消', onClose: closeConfirmation,
          description: confirmation ? enabledDescription : disabledDescription,
          footer: h(Fragment, null,
            h(Button, { variant: 'outline', disabled: state.pending, 'data-modal-autofocus': '', onClick: closeConfirmation }, '取消'),
            h(Button, { variant: 'primary', disabled: state.pending, onClick: confirmToggle }, state.pending ? '正在保存…' : `确认${action}`)),
        }, state.error && h('p', { role: 'alert' }, state.error)),
        notice && h(Toast, { key: notice, text: notice, tone: 'success', holdMs: 5500, onDone: () => setNotice(null) }),
        confirmation === null && state.error && h('span', { role: 'alert' }, state.error));
    }

    function MemoryPage({ sessionId, workspaceId, openSource }) {
      const cached = pageState.get(sessionId);
      const [query, setQuery] = useState(cached?.query ?? '');
      const [searchScope, setSearchScope] = useState(cached?.searchScope ?? 'workspace');
      const [selected, setSelected] = useState(cached?.selected);
      const [data, setData] = useState(null);
      const [results, setResults] = useState(null);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState('');
      const [revision, reload] = useState(0);
      const [draft, setDraft] = useState(null);
      const [versions, setVersions] = useState(null);
      const [original, setOriginal] = useState(null);
      const [confirmDelete, setConfirmDelete] = useState(false);
      const [pending, setPending] = useState(false);
      const selection = useRef(null);
      const layoutElement = useRef(null);
      const resultsElement = useRef(null);
      const selectedTimelineCard = useRef(null);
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
        let timer;
        async function load() {
          try {
            const result = await request(sessionId, 'list', undefined, controller.signal);
            if (controller.signal.aborted) return;
            setData(result);
            if (store.getSnapshot().enabled === undefined) store.set({ enabled: result.enabled });
          } catch (failure) {
            if (!controller.signal.aborted) setError(failure.message);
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
          }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); })
            .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        }, 250);
        return () => { clearTimeout(timer); controller.abort(); };
      }, [query, searchScope, sessionId, revision, data?.lastOrganizedAt]);
      useEffect(() => () => selection.current?.abort(), [sessionId]);

      function select(id) {
        selection.current?.abort();
        setSelected(id); setDraft(null); setOriginal(null); setVersions(null); setConfirmDelete(false); setError('');
      }
      async function read(action, fields, accept) {
        selection.current?.abort();
        const controller = new AbortController();
        selection.current = controller;
        setError('');
        try {
          const result = await request(sessionId, action, fields, controller.signal);
          if (!controller.signal.aborted) await accept(result);
        } catch (failure) { if (!controller.signal.aborted) setError(failure.message); }
      }
      function viewOriginal(source) {
        void read('original', { source }, result => setOriginal({ source, value: result.original }));
      }
      async function locateOriginal(source) {
        await read('locate', { source }, location => openSource(source, location));
      }
      async function write(action, fields, id) {
        setPending(true); setError('');
        try {
          const result = await request(sessionId, action, fields);
          select(result.record?.id ?? id);
          reload(value => value + 1);
          if (result.record) setQuery('');
        } catch (failure) { setError(failure.message); }
        finally { setPending(false); }
      }

      async function retryOrganization() {
        setPending(true); setError('');
        try {
          const result = await request(sessionId, 'retry', {});
          setData(previous => previous ? { ...previous, ...result, lastBatch: result.lastBatch } : result);
          store.set(result);
        } catch (failure) { setError(failure.message); }
        finally { setPending(false); }
      }

      function evidence(sourceRefs) {
        if (!sourceRefs.length) return null;
        return h('div', { className: 'workpai-memory-sources' },
          h('span', null, '查看原话'),
          sourceRefs.map((source, index) => h('button', {
            key: JSON.stringify(source), type: 'button', 'aria-label': '查看原话 ' + (index + 1),
            onClick: () => viewOriginal(source),
          }, index + 1)));
      }

      function summaryDetail(item) {
        return h('div', null, h('h3', null, item.title),
          h('p', { className: 'workpai-memory-period' }, timeRange(item)),
          item.tags.length > 0 && h('ul', { className: 'workpai-memory-tags', 'aria-label': '摘要标签' },
            item.tags.map(tag => h('li', { key: tag }, h(Button, { type: 'button', size: 'sm',
              'aria-label': `按标签搜索 ${tag}`, onClick: () => searchTag(tag) }, tag)))),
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
          } }, '保存为决定')))));
      }

      function searchTag(tag) {
        setSelected(undefined);
        setOriginal(null);
        setError('');
        setQuery(tag);
      }

      const organizing = status.organizing ? status : data;
      const organizingStatus = !status.enabled ? '当前会话自动整理已关闭'
        : organizing?.organizing === 'failed' ? '自动整理已暂停'
        : organizing?.organizing === 'running' ? '正在整理对话'
          : organizing?.organizing === 'retry' ? '整理遇到问题，将自动重试'
            : organizing?.organizing === 'queued' ? '等待整理'
              : organizing?.lastOrganizedAt ? `最近整理于 ${date(organizing.lastOrganizedAt)}` : '等待可整理的对话';
      const failedBatch = organizing?.lastBatch?.status === 'failed' ? organizing.lastBatch : undefined;
      const failedMessage = failedBatch && (failureMessages[failedBatch.errorCategory] ?? '整理过程遇到问题。');

      return h('section', { className: 'workpai-memory-page workpai-session-memory', 'aria-label': '当前会话记忆' },
        h('header', { className: 'workpai-memory-header' },
          h('div', null, h('h2', null, data?.title ? `${data.title} · 会话记忆` : '会话记忆'),
            h('p', { role: 'status' }, `记忆在工作区共享 · ${organizingStatus}`)),
          h('div', { className: 'workpai-task-timeline-toolbar' },
            h('label', { className: 'workpai-task-search' }, h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }),
              h('input', { type: 'search', 'aria-label': '搜索记忆与对话', placeholder: '搜索记忆与对话',
                maxLength: 400, value: query, onChange: event => { setError(''); setQuery(event.target.value); } })),
            h('select', { className: 'workpai-conversation-task-filter', 'aria-label': '记忆搜索范围', value: searchScope,
              onChange: event => { select(undefined); setSearchScope(event.target.value); } },
              h('option', { value: 'workspace' }, '整个项目'), h('option', { value: 'session' }, '当前会话')),
          )),
        failedBatch && h('div', { className: 'workpai-memory-failure', role: 'alert' },
          h(IconWarningOutlineRegular, { size: 18, 'aria-hidden': true }),
          h('div', null, h('strong', null, '本批记忆整理失败，已暂停自动重试'),
            h('p', null, `${failedMessage} 已尝试 ${failedBatch.attemptCount} 次 · ${failedBatch.turnIds.length} 轮`)),
          h(Button, { size: 'sm', disabled: pending || !status.enabled, onClick: retryOrganization }, pending ? '正在重新尝试…' : '手动重试')),
        error && h('div', { role: 'alert' }, error, h(Button, { size: 'sm', onClick: () => { setError(''); reload(value => value + 1); } }, '刷新')),
        (loading || (!data && !error)) && h('p', { role: 'status' }, loading ? '正在查找…' : '正在加载记忆…'),
        shown?.incomplete && h('p', { role: 'status' }, '仍有消息待纳入搜索。'),
        shown && !records.length && !messages.length && !segments.length && h('p', null, query.trim() ? '没有找到匹配的记录。' : '当前会话还没有整理出记忆。可以搜索项目记忆与对话。'),
        h('div', { ref: layoutElement, className: 'workpai-memory-layout', 'data-show-detail': record || segment || draft ? '' : undefined },
          h('div', { ref: resultsElement, className: 'workpai-memory-results' },
            ...records.map(item => h('button', { key: item.id, type: 'button', 'aria-pressed': selected === item.id,
              onClick: () => select(item.id) }, h('strong', null, item.title), h('span', null, item.body.slice(0, 160)),
            h('small', null, `决定与约束 · 生效 · ${date(item.recordedAt)}`))),
            timelineSegments.length > 0 && h('ol', { className: 'workpai-memory-timeline', 'aria-label': query.trim() ? '摘要搜索结果' : '当前会话记忆时间线' },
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
                    h('small', null, '分段摘要 · ' + timeRange(item, stamp))),
                    item.tags.length > 0 && h('ul', { className: 'workpai-memory-tags', 'aria-label': '摘要标签' },
                      item.tags.map(tag => h('li', { key: tag }, h('button', { type: 'button', 'aria-label': `按标签搜索 ${tag}`,
                        onClick: () => searchTag(tag) }, tag)))),
                    h(MemoryUsageRow, { usage: item.usage })));
              })),
            ...messages.map(item => h('div', { className: 'workpai-memory-result', key: JSON.stringify([item.conversationId, item.messageId]) },
              h('button', { type: 'button', onClick: () => { select(undefined); viewOriginal({ conversationId: item.conversationId, messageId: item.messageId }); } },
                h('strong', null, `对话原文 · ${item.role === 'user' ? '用户原话' : 'Worker 回复'}`), h('span', null, item.excerpt.slice(0, 260)), h('small', null, date(item.occurredAt))),
              item.role === 'user' && item.conversationId === sessionId && h(Button, { size: 'sm', onClick: () => {
                const source = { conversationId: item.conversationId, messageId: item.messageId };
                if (draft) setDraft({ ...draft, sourceRefs: [source] });
                else { select(undefined); setDraft({ title: '', body: item.excerpt, sourceRefs: [source] }); }
              } }, draft ? '用作确认出处' : '记住这条')))),
          (record || segment || draft) && h('div', {
            className: 'workpai-memory-detail', 'data-selected': segment ? '' : undefined,
            style: segment && detailOffset ? { marginBlockStart: `${detailOffset}px` } : undefined,
          },
            h('button', { type: 'button', className: 'workpai-memory-close-detail', 'aria-label': '关闭详情',
              onClick: () => select(undefined) }, h(IconCloseOutlineRegular, { size: 16, 'aria-hidden': true })),
            draft ? h('form', { onSubmit: event => { event.preventDefault(); void write('save', { decision: draft }); } },
              h('label', null, '标题', h('input', { required: true, maxLength: 180, value: draft.title, onChange: event => setDraft({ ...draft, title: event.target.value }) })),
              h('label', null, '内容', h('textarea', { required: true, maxLength: 12000, rows: 6, value: draft.body, onChange: event => setDraft({ ...draft, body: event.target.value }) })),
              draft.sourceRefs.length ? evidence(draft.sourceRefs) : h('p', null, '请搜索已确认的对话，选择「用作确认出处」。'),
              h(Button, { type: 'submit', disabled: pending || !draft.sourceRefs.length }, '保存'))
              : record && h('div', null, h('h3', null, record.title), h('p', { className: 'workpai-memory-text' }, record.body),
                evidence(record.sourceRefs),
                h('div', { className: 'workpai-memory-actions' },
                  record.sourceRefs.some(source => source.conversationId === sessionId) && h(Button, { size: 'sm', onClick: () => setDraft({ id: record.id, expectedRevision: record.revision,
                    title: record.title, body: record.body, sourceRefs: [] }) }, '更正'),
                  h(Button, { size: 'sm', onClick: () => void read('history', { id: record.id }, result => setVersions(result.versions)) }, '历史版本'),
                  record.sourceRefs.some(source => source.conversationId === sessionId) && h(Button, { size: 'sm', onClick: () => setConfirmDelete(value => !value) }, '删除')),
                confirmDelete && h('div', null, h('p', null, '确认删除这条记忆及其历史版本？'),
                  h(Button, { size: 'sm', disabled: pending, onClick: () => void write('delete', { id: record.id, revision: record.revision }) }, '确认删除')),
                versions && h('ol', { className: 'workpai-memory-versions' }, ...versions.map(item => h('li', { key: item.revision },
                  h('strong', null, `第 ${item.revision} 版 · ${date(item.recordedAt)}`), h('p', { className: 'workpai-memory-text' }, item.body), evidence(item.sourceRefs))))),
            segment && summaryDetail(segment))),
        original && h(Modal, {
          open: true, title: original.value?.role === 'user' ? '用户原话' : original.value ? 'Worker 回复' : '对话原文',
          closeLabel: '关闭', onClose: () => setOriginal(null), className: 'workpai-memory-original-modal workpai-glass-dialog',
          contentClassName: 'workpai-memory-original-content',
          description: original.value?.occurredAt ? date(original.value.occurredAt) : undefined,
          footer: original.value && h(Fragment, null,
            draft && original.value.role === 'user' && original.source.conversationId === sessionId && h(Button, { variant: 'primary', onClick: () => {
              setDraft({ ...draft, sourceRefs: [original.source] });
              setOriginal(null);
            } }, '用作确认出处'),
            h(Button, { variant: 'outline', onClick: () => {
              setOriginal(null);
              void locateOriginal(original.source);
            } }, '打开来源会话')),
        }, original.value ? h('p', { className: 'workpai-memory-original-text' }, original.value.text)
          : h('p', { role: 'status' }, '原文不可用。')));
    }

    return { MemoryPage, GlobalMemoryPage, MemoryStatusMonitor, MemoryTabStatus, MemoryToggle, MemorySettings, MemorySettingsBoundary };
  },
});
