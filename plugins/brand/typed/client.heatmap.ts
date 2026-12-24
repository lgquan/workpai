import type { KeyboardEvent } from 'react';

interface DailyUsage {
  days: { day: string; requests: number; known: number; successes: number; tokens: number }[];
  since: string;
  partial: boolean;
  today: string;
}
interface Totals { count: string; tokens: string; singleRequest: boolean }
interface Cell { day: string; label: string; column: number; level: number; detail?: Totals }

window.__ModuleLoader__.load({
  id: 'brand', chunk: 'client.heatmap.js',
  factory: require => {
    const { createElement: h, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } = require('react');

    function dayKey(day: Date) {
      return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-');
    }

    function usageFormatter(locale: string) {
      const number = new Intl.NumberFormat(locale);
      const zh = locale === 'zh-CN';
      const unit = zh ? 1e4 : 1e3;
      const compact = new Intl.NumberFormat(locale, {
        notation: 'compact', minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false,
      });
      return (value: number) => {
        if (value < unit) return number.format(value);
        // Round before choosing the next unit so 999,999 reads as 1.00M.
        const rounded = Math.round(value / (unit / 10)) / 10;
        if (rounded < unit) return rounded.toFixed(1) + (zh ? ' 万' : 'K');
        const text = compact.format(Math.max(value, unit * unit));
        return zh ? text.replace(/(万亿|亿)$/, ' $1') : text;
      };
    }

    function calendar({ days, since, partial, today }: DailyUsage, locale: string) {
      const format = usageFormatter(locale);
      const date = new Date(`${today}T12:00:00`);
      date.setDate(date.getDate() - (date.getDay() + 6) % 7 - 52 * 7);
      const byDay = new Map(days.map(row => [row.day, row]));
      const samples = days.filter(row => row.known === row.requests && row.tokens > 0).map(row => row.tokens).sort((a, b) => a - b);
      const limits = [0.25, 0.5, 0.75].map(fraction => samples[Math.ceil(fraction * samples.length) - 1]);
      const dateLabel = new Intl.DateTimeFormat(locale, { dateStyle: 'full' });
      const month = new Intl.DateTimeFormat(locale, { month: 'short' });
      const weekday = new Intl.DateTimeFormat(locale, { weekday: 'short' });
      const range = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' });
      const start = range.format(date);
      const cells: Cell[] = [];
      const labels = [];
      const weekdays = [];
      let tokens = 0;
      let requests = 0;
      let known = 0;
      while (dayKey(date) <= today) {
        const day = dayKey(date);
        const index = cells.length;
        const row = byDay.get(day);
        const column = Math.floor(index / 7) + 1;
        if (date.getDate() === 1 && column <= 52) {
          labels.push(h('span', { key: day, style: { gridColumn: column + 1, gridRow: 1 } }, month.format(date)));
        }
        if (index < 7 && index % 2 === 0) {
          weekdays.push(h('span', { className: 'wp-heat-weekday', key: index, style: { gridRow: `${index + 2} / span 1` } }, weekday.format(date)));
        }
        let level = 0;
        if (row) {
          tokens += row.tokens;
          requests += row.requests;
          known += row.known;
          if (row.tokens > 0) level = 1 + limits.filter(limit => row.tokens > limit).length;
          else if (row.successes) level = 1;
        }
        let detail;
        if (row || (day >= since && !partial)) {
          const count = row?.requests ?? 0;
          detail = { tokens: count && !row?.known ? '—' : format(row?.tokens ?? 0), count: format(count), singleRequest: count === 1 };
        }
        cells.push({ day, label: dateLabel.format(date), detail, level, column });
        date.setDate(date.getDate() + 1);
      }
      const end = range.format(new Date(`${today}T12:00:00`));
      return {
        cells, labels, weekdays, start, end,
        tokens: known || !requests ? format(tokens) : '—',
        count: format(requests), singleRequest: requests === 1,
      };
    }

    function useDailyUsage() {
      const [usage, setUsage] = useState<DailyUsage | null>();
      useEffect(() => {
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let pending = false;
        async function refresh() {
          if (pending || controller.signal.aborted) return;
          clearTimeout(timer);
          if (document.hidden) return;
          pending = true;
          try {
            const response = await fetch('/api/workpai-usage/daily', { cache: 'no-store', signal: controller.signal });
            if (!response.ok) throw new Error('Usage unavailable');
            const data = await response.json();
            setUsage({ ...data, today: dayKey(new Date()) });
          } catch {
            if (!controller.signal.aborted) setUsage(null);
          } finally {
            pending = false;
            if (!controller.signal.aborted) timer = setTimeout(refresh, 15000);
          }
        }
        void refresh();
        document.addEventListener('visibilitychange', refresh);
        window.addEventListener('focus', refresh);
        return () => {
          clearTimeout(timer);
          controller.abort();
          document.removeEventListener('visibilitychange', refresh);
          window.removeEventListener('focus', refresh);
        };
      }, []);
      return usage;
    }

    const glassOptions = {
      swell: false, pull: false, blur: 9, tint: 0.81, backdrop: '.workpai-home',
      slack: { x: 170, y: 90, fixedWidth: true },
      optics: {
        shadow: 0.45, light: 0.58, dispersion: 0, reflection: 0.28, mirror: 0, caustic: 0,
        borderAlpha: 0.15, borderColor: '#fff', outlineColor: '#11251e', outlineAlpha: 0.09,
        dark: { tint: 0.74, outlineColor: '#fff' },
      },
    };

    function UsageNumbers({ usage, zh }: { usage: Totals; zh: boolean }) {
      const requests = zh ? '次请求' : usage.singleRequest ? 'request' : 'requests';
      return h('div', { className: 'wp-heat-numbers' },
        h('span', null, h('strong', null, usage.tokens), zh ? ' Token' : ' tokens'),
        h('span', null, h('strong', null, usage.count), ' ', requests));
    }

    function UsageTip({ cell, target, zh }: { cell: Cell; target: HTMLElement; zh: boolean }) {
      const surface = useRef<HTMLDivElement>(null);
      const glass = window.workPaiGlass;
      useLayoutEffect(() => {
        const element = surface.current;
        if (!element) return;
        const rect = target.getBoundingClientRect();
        const left = rect.left + (rect.width - element.offsetWidth) / 2;
        const x = Math.max(12, Math.min(window.innerWidth - element.offsetWidth - 12, left));
        const above = rect.top - element.offsetHeight - 12;
        const y = above >= 8 ? above : rect.bottom + 12;
        element.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        glass?.followGlass(element);
      }, [target, glass]);
      return h('div', { ref: surface, className: 'wp-heat-tip', role: 'tooltip' },
        h('div', { className: 'wp-heat-surface', 'data-glass-host': '' },
          glass && h(glass.GlassLayer, glassOptions),
          h('strong', null, cell.label),
          cell.detail ? h(UsageNumbers, { usage: cell.detail, zh }) : h('div', null, zh ? '暂无记录' : 'No record')));
    }

    // Pointer movement updates only the shared tooltip, not all 53 weeks of buttons.
    const UsageGrid = memo(function UsageGrid({ chart, zh, setTarget }: { chart: ReturnType<typeof calendar>; zh: boolean; setTarget(target: HTMLElement | null): void }) {
      const [focusDay, setFocusDay] = useState('');
      const today = chart.cells.at(-1)!.day;
      const tabDay = focusDay >= chart.cells[0].day && focusDay <= today ? focusDay : today;
      const none = zh ? '暂无记录' : 'No record';
      const tokenLabel = zh ? 'Token' : 'Tokens';
      const requestLabel = zh ? '请求' : 'Requests';
      function navigate(event: KeyboardEvent<HTMLDivElement>) {
        if (!(event.target instanceof HTMLElement)) return;
        if (event.key === 'Escape') { setTarget(null); return; }
        const moves: Record<string, number> = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
        const move = moves[event.key];
        if (!move) return;
        event.preventDefault();
        const index = Number(event.target.dataset.index) + move;
        event.currentTarget.querySelector<HTMLElement>(`[data-index="${index}"]`)?.focus();
      }
      function show(event: { currentTarget: HTMLElement }) { setTarget(event.currentTarget); }
      return h('div', {
        className: 'wp-heat-grid', onKeyDown: navigate, onMouseLeave: () => setTarget(null),
        onBlur: event => { if (!event.currentTarget.contains(event.relatedTarget)) setTarget(null); },
      }, h('div', { className: 'wp-heat-axis' }, chart.weekdays), chart.labels,
      chart.cells.map(({ day, label, column, level, detail }, index) => h('button', {
        type: 'button', key: day, 'data-index': index, 'data-level': level,
        'aria-label': detail ? `${label}, ${tokenLabel} ${detail.tokens}, ${requestLabel} ${detail.count}` : `${label}, ${none}`,
        tabIndex: day === tabDay ? 0 : -1, style: { gridColumn: column + 1, gridRow: index % 7 + 2 },
        onMouseEnter: show, onClick: show, onFocus: event => { setFocusDay(day); show(event); },
      })));
    });

    function UsageHeatmap({ language }: { language: string }) {
      const zh = language.startsWith('zh');
      const locale = zh ? 'zh-CN' : 'en-US';
      const data = useDailyUsage();
      const chart = useMemo(() => data && calendar(data, locale), [data, locale]);
      const scroll = useRef<HTMLDivElement>(null);
      const [target, setTarget] = useState<HTMLElement | null>(null);
      const today = data?.today;
      useLayoutEffect(() => {
        const viewport = scroll.current;
        if (!viewport) return;
        function hide() { setTarget(null); }
        const align = () => {
          viewport.scrollLeft = viewport.scrollWidth;
          hide();
        };
        align();
        const observer = new ResizeObserver(align);
        observer.observe(viewport);
        const home = viewport.closest('.workpai-home');
        home?.addEventListener('scroll', hide);
        window.addEventListener('resize', hide);
        return () => {
          observer.disconnect();
          home?.removeEventListener('scroll', hide);
          window.removeEventListener('resize', hide);
        };
      }, [today]);
      if (!chart) return h('div', { className: 'wp-heat-status', role: 'status' },
        data === null && (zh ? '暂时无法读取用量' : 'Usage unavailable'));

      const cell = target && chart.cells[Number(target.dataset.index)];
      return h('section', { className: 'wp-heat', 'aria-label': zh ? '用量热力图' : 'Usage heatmap' },
        h('header', null, h(UsageNumbers, { usage: chart, zh }), h('span', null, chart.start, ' – ', chart.end)),
        h('div', { className: 'wp-heat-scroll', ref: scroll, onScroll: () => setTarget(null) },
          h(UsageGrid, { chart, zh, setTarget })),
        h('footer', null, zh ? '少' : 'Less', [0, 1, 2, 3, 4].map(level => h('i', { key: level, 'data-level': level })), zh ? '多' : 'More'),
        cell && h(UsageTip, { cell, target, zh }));
    }
    return { UsageHeatmap };
  },
});
