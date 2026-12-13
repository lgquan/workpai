window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.diagnostics.js',
  factory: require => {
    const { createElement: h, useEffect, useMemo, useState } = require('react');
    const { Button } = require('@deepseek-ai/dsh-client-ui-primitives');

    const categories = [
      ['app', '应用与运行时'], ['feature', '功能与任务'], ['model', '模型与网络'], ['error', '错误与崩溃'],
    ];
    const ranges = [['24h', '最近 24 小时'], ['7d', '最近 7 天'], ['30d', '最近 30 天'], ['all', '全部可用日志'], ['custom', '自定义范围']];
    const isoTime = value => {
      if (!value) return '';
      const parsed = new Date(value);
      return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : '';
    };

    async function diagnosticsRequest(action, body, signal) {
      const response = await fetch(`/api/workpai-diagnostics/${action}`, {
        method: 'POST', cache: 'no-store', signal,
        headers: { 'content-type': 'application/json', 'x-workpai-diagnostics': '1' },
        body: JSON.stringify(body ?? {}),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error || '诊断日志操作失败，请重试。');
      }
      return response;
    }

    function DiagnosticsSettings() {
      const [range, setRange] = useState('24h');
      const [from, setFrom] = useState('');
      const [to, setTo] = useState('');
      const [selectedCategories, setSelectedCategories] = useState(categories.map(([id]) => id));
      const [sessions, setSessions] = useState([]);
      const [selectedSessions, setSelectedSessions] = useState([]);
      const [includeConversation, setIncludeConversation] = useState(false);
      const [includeTools, setIncludeTools] = useState(false);
      const [summary, setSummary] = useState(null);
      const [preview, setPreview] = useState(null);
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
        }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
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
        }).catch(failure => { if (!controller.signal.aborted) setError(failure.message); });
        return () => controller.abort();
      }, [selection, selectedCategories.length, range, from, to]);

      function setCategory(category, checked) {
        setSelectedCategories(current => checked
          ? [...new Set([...current, category])]
          : current.filter(value => value !== category));
        setPreview(null);
        setError('');
      }

      function setSession(id, checked) {
        setSelectedSessions(current => checked
          ? [...new Set([...current, id])]
          : current.filter(value => value !== id));
        setPreview(null);
      }

      async function previewConversation() {
        setError(''); setPreview(null);
        if (!selectedSessions.length) { setError('请选择要附加的会话。'); return; }
        if (selectedSessions.length > 8) { setError('一次最多选择 8 个会话。'); return; }
        setPending(true);
        try {
          const response = await diagnosticsRequest('preview', selection);
          setPreview(await response.json());
        } catch (failure) { setError(failure.message); }
        finally { setPending(false); }
      }

      async function exportDiagnostics() {
        setError(''); setNotice('');
        if (!selectedCategories.length) { setError('请至少选择一种日志类别。'); return; }
        if (range === 'custom' && (!selection.from || !selection.to)) { setError('请选择自定义范围的起止时间。'); return; }
        if (includeConversation && !preview) { setError('请先预览选中的会话内容。'); return; }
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
          setNotice('诊断包已生成并开始下载。');
        } catch (failure) { setError(failure.message); }
        finally { setPending(false); }
      }

      const actualRange = summary?.actualFrom && summary?.actualTo
        ? `${new Date(summary.actualFrom).toLocaleString('zh-CN')} 至 ${new Date(summary.actualTo).toLocaleString('zh-CN')}`
        : '所选范围内暂无日志';
      const categoryOptions = categories.map(([id, label]) => h('label', { key: id },
        h('input', { type: 'checkbox', checked: selectedCategories.includes(id), onChange: event => setCategory(id, event.target.checked) }), label));
      const sessionOptions = sessions.map(session => h('label', { key: session.id },
        h('input', { type: 'checkbox', checked: selectedSessions.includes(session.id),
          onChange: event => setSession(session.id, event.target.checked) }), `${session.workspaceTitle} · ${session.title}`));
      const previewContent = preview && h('div', { className: 'workpai-diagnostics-preview', role: 'region', 'aria-label': '会话内容预览' },
        h('p', null, `显示 ${preview.rows.length} 条预览${preview.truncated ? '，更多内容会包含在导出包中' : ''}`),
        ...preview.rows.map((row, index) => h('article', { key: `${row.sessionId}:${row.id}:${index}` },
          h('small', null, `${row.role} · ${new Date(row.timestamp).toLocaleString('zh-CN')}`),
          row.tool && h('strong', null, row.tool), row.target && h('code', null, row.target),
          row.arguments && h('p', null, row.arguments), row.text && h('p', null, row.text))));
      const conversationOptions = includeConversation && h('div', { className: 'workpai-diagnostics-session-list' },
        h('p', null, '选择会话后预览将加入诊断包的内容。会话正文可能包含私密信息。'),
        ...sessionOptions,
        h('label', null, h('input', { type: 'checkbox', checked: includeTools,
          onChange: event => { setIncludeTools(event.target.checked); setPreview(null); } }), '同时包含工具调用名称、参数和结果摘要'),
        h(Button, { size: 'sm', disabled: pending || selectedSessions.length === 0, onClick: previewConversation },
          pending ? '正在预览…' : '预览会话内容'), previewContent);
      return h('section', { className: 'workpai-diagnostics-settings' },
        h('div', { className: 'workpai-diagnostics-intro' },
          h('h2', null, '导出诊断日志'),
          h('p', null, '诊断日志默认包含应用、功能、模型网络和错误事件。会话内容与工具详情单独选择。'),
          h('p', null, '日志保存在本机。生成诊断包后，你可以自行发送给支持人员或交给 AI 分析。')),
        h('fieldset', null, h('legend', null, '时间范围'),
          h('select', { value: range, onChange: event => { setRange(event.target.value); setPreview(null); } },
            ranges.map(([id, label]) => h('option', { key: id, value: id }, label))),
          range === 'custom' && h('div', { className: 'workpai-diagnostics-dates' },
            h('label', null, '开始时间', h('input', { type: 'datetime-local', value: from, onChange: event => { setFrom(event.target.value); setPreview(null); } })),
            h('label', null, '结束时间', h('input', { type: 'datetime-local', value: to, onChange: event => { setTo(event.target.value); setPreview(null); } })))),
        h('fieldset', null, h('legend', null, '日志类别'),
          h('div', { className: 'workpai-diagnostics-categories' }, ...categoryOptions),
          summary && h('p', { role: 'status' }, `${actualRange} · ${summary.eventCount} 条 · ${(summary.bytes / 1024).toFixed(1)} KiB`)),
        h('fieldset', null, h('legend', null, '附加会话内容'),
          h('label', null, h('input', { type: 'checkbox', checked: includeConversation,
            onChange: event => { setIncludeConversation(event.target.checked); setPreview(null); } }), '包含选定会话的用户与 Worker 消息'),
          conversationOptions),
        error && h('p', { role: 'alert' }, error), notice && h('p', { role: 'status' }, notice),
        h(Button, { variant: 'primary', disabled: pending || !selectedCategories.length, onClick: exportDiagnostics },
          pending ? '正在生成…' : '导出诊断包'));
    }

    return { DiagnosticsSettings };
  },
});
