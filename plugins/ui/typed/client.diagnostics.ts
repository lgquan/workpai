import type { UiServices } from './contracts.js';

interface Session { id: string; title: string; workspaceTitle: string }
interface Summary { actualFrom?: string; actualTo?: string; eventCount: number; bytes: number }
interface Preview {
  rows: { id: string; sessionId: string; role: string; timestamp: string; tool?: string; target?: string; arguments?: string; text?: string }[];
  truncated: boolean;
}

window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.diagnostics.js',
  factory: require => ({ uiText, useUiLocale }: UiServices) => {
    const { createElement: h, useEffect, useMemo, useState } = require('react');
    const { Button } = require('@deepseek-ai/dsh-client-ui-primitives');

    const isoTime = (value: string) => {
      if (!value) return '';
      const parsed = new Date(value);
      return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : '';
    };

    async function diagnosticsRequest(action: 'sessions' | 'summary' | 'preview' | 'export', body: object, signal?: AbortSignal) {
      const response = await fetch(`/api/workpai-diagnostics/${action}`, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'content-type': 'application/json', 'x-workpai-diagnostics': '1' },
        body: JSON.stringify(body ?? {}),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error || uiText('诊断日志操作失败，请重试。', 'Could not process diagnostic logs. Try again.'));
      }
      return response;
    }

    function DiagnosticsSettings() {
      const categories = [
        ['app', uiText('应用与运行时', 'App and runtime')],
        ['feature', uiText('功能与任务', 'Features and tasks')],
        ['model', uiText('模型与网络', 'Models and network')],
        ['error', uiText('错误与崩溃', 'Errors and crashes')],
      ];
      const ranges = [
        ['24h', uiText('最近 24 小时', 'Last 24 hours')],
        ['7d', uiText('最近 7 天', 'Last 7 days')],
        ['30d', uiText('最近 30 天', 'Last 30 days')],
        ['all', uiText('全部可用日志', 'All available logs')],
        ['custom', uiText('自定义范围', 'Custom range')],
      ];
      useUiLocale();
      const [range, setRange] = useState('24h');
      const [from, setFrom] = useState('');
      const [to, setTo] = useState('');
      const [selectedCategories, setSelectedCategories] = useState(categories.map(([id]) => id));
      const [sessions, setSessions] = useState<Session[]>([]);
      const [selectedSessions, setSelectedSessions] = useState<string[]>([]);
      const [includeConversation, setIncludeConversation] = useState(false);
      const [includeTools, setIncludeTools] = useState(false);
      const [summary, setSummary] = useState<Summary | null>(null);
      const [preview, setPreview] = useState<Preview | null>(null);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const [pending, setPending] = useState(false);
      const selection = useMemo(() => ({
        range, categories: selectedCategories,
        ...(range === 'custom' && { from: isoTime(from), to: isoTime(to) }),
        sessionIds: includeConversation ? selectedSessions : [], includeConversation,
        includeTools: includeConversation && includeTools,
      }), [range, from, to, selectedCategories, selectedSessions, includeConversation, includeTools]);

      useEffect(() => {
        const controller = new AbortController();
        void diagnosticsRequest('sessions', {}, controller.signal).then(async response => {
          const value = await response.json();
          if (!controller.signal.aborted) setSessions(value.sessions ?? []);
        }).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); });
        return () => controller.abort();
      }, []);

      useEffect(() => {
        const controller = new AbortController();
        if (!selectedCategories.length || (range === 'custom' && (!selection.from || !selection.to))) {
          setSummary(null); return () => controller.abort();
        }
        void diagnosticsRequest('summary', selection, controller.signal).then(async response => {
          const value = await response.json();
          if (!controller.signal.aborted) setSummary(value);
        }).catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : String(failure)); });
        return () => controller.abort();
      }, [selection, selectedCategories.length, range, from, to]);

      function setCategory(category: string, checked: boolean) {
        setSelectedCategories(current => checked
          ? [...new Set([...current, category])]
          : current.filter(value => value !== category));
        setPreview(null);
        setError('');
      }

      function setSession(id: string, checked: boolean) {
        setSelectedSessions(current => checked
          ? [...new Set([...current, id])]
          : current.filter(value => value !== id));
        setPreview(null);
      }

      async function previewConversation() {
        setError(''); setPreview(null);
        if (!selectedSessions.length) { setError(uiText('请选择要附加的会话。', 'Select chats to include.')); return; }
        if (selectedSessions.length > 8) { setError(uiText('一次最多选择 8 个会话。', 'Select up to 8 chats.')); return; }
        setPending(true);
        try {
          const response = await diagnosticsRequest('preview', selection);
          setPreview(await response.json());
        } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
        finally { setPending(false); }
      }

      async function exportDiagnostics() {
        setError(''); setNotice('');
        if (!selectedCategories.length) { setError(uiText('请至少选择一种日志类别。', 'Select at least one log category.')); return; }
        if (range === 'custom' && (!selection.from || !selection.to)) { setError(uiText('请选择自定义范围的起止时间。', 'Choose a start and end time.')); return; }
        if (includeConversation && !preview) { setError(uiText('请先预览选中的会话内容。', 'Preview the selected chats first.')); return; }
        setPending(true);
        try {
          const response = await diagnosticsRequest('export', selection);
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = url;
          anchor.download = response.headers.get('content-disposition')?.match(/filename="([^"]+)"/u)?.[1]
            ?? 'workpai-diagnostics.zip';
          anchor.click();
          setTimeout(() => URL.revokeObjectURL(url), 30_000);
          setNotice(uiText('诊断包已生成并开始下载。', 'Diagnostic bundle created. Download started.'));
        } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
        finally { setPending(false); }
      }

      const actualRange = summary?.actualFrom && summary?.actualTo
        ? uiText('{0} 至 {1}', '{0} to {1}', new Date(summary.actualFrom).toLocaleString(uiText('zh-CN', 'en-US')), new Date(summary.actualTo).toLocaleString(uiText('zh-CN', 'en-US')))
        : uiText('所选范围内暂无日志', 'No logs in this range');
      const categoryOptions = categories.map(([id, label]) => h('label', { key: id },
        h('input', { type: 'checkbox', checked: selectedCategories.includes(id), onChange: event => setCategory(id, event.target.checked) }), label));
      const sessionOptions = sessions.map(session => h('label', { key: session.id },
        h('input', { type: 'checkbox', checked: selectedSessions.includes(session.id),
          onChange: event => setSession(session.id, event.target.checked) }), `${session.workspaceTitle} · ${session.title}`));
      const previewContent = preview && h('div', { className: 'workpai-diagnostics-preview', role: 'region', 'aria-label': uiText('会话内容预览', 'Chat preview') },
        h('p', null, uiText('显示 {0} 条预览{1}', 'Previewing {0} entries{1}', preview.rows.length, preview.truncated ? uiText('，更多内容会包含在导出包中', '. The export includes more entries.') : '')),
        ...preview.rows.map((row, index) => h('article', { key: `${row.sessionId}:${row.id}:${index}` },
          h('small', null, `${row.role} · ${new Date(row.timestamp).toLocaleString(uiText('zh-CN', 'en-US'))}`),
          row.tool && h('strong', null, row.tool), row.target && h('code', null, row.target),
          row.arguments && h('p', null, row.arguments), row.text && h('p', null, row.text))));
      const conversationOptions = includeConversation && h('div', { className: 'workpai-diagnostics-session-list' },
        h('p', null, uiText('选择会话后预览将加入诊断包的内容。会话正文可能包含私密信息。', 'Choose chats to preview their content before export. Messages may contain private information.')),
        ...sessionOptions,
        h('label', null, h('input', { type: 'checkbox', checked: includeTools,
          onChange: event => { setIncludeTools(event.target.checked); setPreview(null); } }), uiText('同时包含工具调用名称、参数和结果摘要', 'Include tool names, parameters and result summaries')),
        h(Button, { size: 'sm', disabled: pending || selectedSessions.length === 0, onClick: previewConversation },
          pending ? uiText('正在预览…', 'Preparing preview…') : uiText('预览会话内容', 'Preview chats')), previewContent);
      return h('section', { className: 'workpai-diagnostics-settings' },
        h('div', { className: 'workpai-diagnostics-intro' },
          h('h2', null, uiText('导出诊断日志', 'Export diagnostic logs')),
          h('p', null, uiText('诊断日志默认包含应用、功能、模型网络和错误事件。会话内容与工具详情单独选择。',
            'The default export includes app, feature, model, network and error events. You can also include chats and tool details.')),
          h('p', null, uiText('日志保存在本机。生成诊断包后，你可以自行发送给支持人员或交给 AI 分析。', 'Logs are stored locally. You can share the exported bundle with support or ask AI to analyze it.'))),
        h('fieldset', null, h('legend', null, uiText('时间范围', 'Time range')),
          h('select', { value: range, onChange: (event: React.ChangeEvent<HTMLSelectElement>) => { setRange(event.currentTarget.value); setPreview(null); } },
            ranges.map(([id, label]) => h('option', { key: id, value: id }, label))),
          range === 'custom' && h('div', { className: 'workpai-diagnostics-dates' },
            h('label', null, uiText('开始时间', 'Start time'), h('input', { type: 'datetime-local', value: from, onChange: event => { setFrom(event.currentTarget.value); setPreview(null); } })),
            h('label', null, uiText('结束时间', 'End time'), h('input', { type: 'datetime-local', value: to, onChange: event => { setTo(event.currentTarget.value); setPreview(null); } })))),
        h('fieldset', null, h('legend', null, uiText('日志类别', 'Log categories')),
          h('div', { className: 'workpai-diagnostics-categories' }, ...categoryOptions),
          summary && h('p', { role: 'status' }, uiText('{0} · {1} 条 · {2} KiB', '{0} · {1} entries · {2} KiB', actualRange, summary.eventCount, (summary.bytes / 1024).toFixed(1)))),
        h('fieldset', null, h('legend', null, uiText('附加会话内容', 'Attach chats')),
          h('label', null, h('input', { type: 'checkbox', checked: includeConversation,
            onChange: event => { setIncludeConversation(event.target.checked); setPreview(null); } }), uiText('包含选定会话的用户与 Worker 消息', 'Include user and Worker messages from selected chats')),
          conversationOptions),
        error && h('p', { role: 'alert' }, error), notice && h('p', { role: 'status' }, notice),
        h(Button, { variant: 'primary', disabled: pending || !selectedCategories.length, onClick: exportDiagnostics },
          pending ? uiText('正在生成…', 'Generating…') : uiText('导出诊断包', 'Export bundle')));
    }

    return { DiagnosticsSettings };
  },
});
