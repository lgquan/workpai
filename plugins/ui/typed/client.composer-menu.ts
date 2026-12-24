import type { UiServices } from './contracts.js';

type Icon = React.ComponentType<{ size?: number }>;
type Category = { id: string; label: string; source: string; section?: string; Icon: Icon; search?: boolean; empty?: string };
interface Item {
  name: string;
  label?: string;
  icon?: Icon;
  section?: string;
  description?: string;
  disabled?: boolean;
  status?: string;
  detail?: string;
}
interface MenuState {
  groups: { source: string; status: string; items?: Item[] }[];
  hit?: { composerAnchor?: HTMLElement };
}
interface Controller {
  menu: { subscribe(listener: () => void): () => void; getSnapshot(): MenuState };
  dismiss(): void;
  refreshOpenMenu(): void;
  pick(source: string, index: number): void;
}
interface MenuProps {
  controller: Controller;
  focusComposer(): void;
  commands(key: 'section.add' | 'section.commands'): string;
  KnowledgeIcon: Icon;
}
interface PanelProps extends Pick<MenuProps, 'controller' | 'focusComposer'> {
  anchor: HTMLElement;
  state: MenuState;
  categories: Category[];
}
type Overlay = 'conversation.input.overlay';
type Dispose = () => void;
export interface ComposerContext {
  locale: { bind(key: 'command'): MenuProps['commands'] };
  slots: {
    inject(name: Overlay, register: () => Dispose): Dispose;
    register(entry: { name: Overlay; id: string; order: number; inject(sessionId: string): MenuProps },
      component: React.ComponentType<MenuProps>): Dispose;
  };
  sessions: { scope(id: string): object | undefined };
  inputTriggers: { sessionOf(scope: object): Controller };
  conversation: { input: { for(scope: object): { focus(): void } } };
}

window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.composer-menu.js',
  factory: require => ({ uiText, useUiLocale }: UiServices) => {
    const { createElement: h, useId, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } = require('react');
    const { createPortal } = require('react-dom');
    const { IconChevronRightOutlineRegular, IconCodeOutlineRegular, IconCordisPluginOutlineRegular,
      IconLinkOutlineRegular, IconPaperclipOutlineRegular, IconSearchOutlineRegular, MenuSurface } =
      require('@deepseek-ai/dsh-client-ui-primitives');

    const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
    const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

    function highlightMatches(text: string, terms: string[], excerpt = false) {
      if (!text || !terms.length) return text;
      const normalized = normalize(text);
      const matches = new Uint8Array(normalized.length);
      for (const term of terms) {
        for (let index = normalized.indexOf(term); index !== -1; index = normalized.indexOf(term, index + 1)) {
          matches.fill(1, index, index + term.length);
        }
      }
      if (!matches.includes(1)) return text;

      // Compatibility characters may expand or contract during normalization.
      // Map matches to the original graphemes without changing the displayed text.
      const parts: React.ReactNode[] = [];
      let offset = 0;
      let start = 0;
      let marked = false;
      const append = (end: number) => {
        if (end === start) return;
        let part = text.slice(start, end);
        // Leave room for a match that would otherwise sit past the ellipsis.
        if (excerpt && start === 0 && !marked && part.length > 20) {
          part = '…' + Array.from(part).slice(-14).join('');
        }
        parts.push(marked ? h('mark', { key: start, className: 'workpai-composer-menu-match' }, part) : part);
      };
      for (const { segment, index } of graphemes.segment(text)) {
        const end = offset + normalize(segment).length;
        const isMatch = matches.subarray(offset, end).includes(1);
        if (isMatch !== marked) {
          append(index);
          start = index;
          marked = isMatch;
        }
        offset = end;
      }
      append(text.length);
      return parts;
    }

    function placeMenu(root: HTMLElement, main: HTMLElement, child: HTMLElement | null, anchor: HTMLElement) {
      const inset = 8;
      const gap = 6;
      const bounds = anchor.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const { width: mainWidth, height: mainHeight } = root.getBoundingClientRect();
      const mainTop = bounds.top - gap - mainHeight;
      const top = mainTop >= inset ? mainTop : Math.min(bounds.bottom + gap, height - inset - mainHeight);
      root.style.left = `${Math.max(inset, Math.min(bounds.left, width - inset - mainWidth))}px`;
      root.style.top = `${Math.max(inset, top)}px`;
      const selected = main.querySelector('[aria-expanded="true"]');
      if (!child || !selected) return;

      const mainRect = root.getBoundingClientRect();
      const row = selected.getBoundingClientRect();
      const childWidth = child.getBoundingClientRect().width;
      const rightFits = mainRect.right + gap + childWidth <= width - inset;
      const leftFits = mainRect.left - gap - childWidth >= inset;
      const direction = rightFits ? 'right' : leftFits ? 'left' : 'stacked';
      root.dataset.direction = direction;
      child.style.maxHeight = '';
      const childHeight = child.getBoundingClientRect().height;
      if (direction !== 'stacked') {
        const contentInset = child.clientTop + parseFloat(getComputedStyle(child).paddingTop);
        const childTop = Math.max(inset, Math.min(row.top - contentInset, height - inset - childHeight));
        child.style.top = `${childTop - mainRect.top}px`;
        child.style.left = `${direction === 'left' ? -childWidth - gap : mainRect.width + gap}px`;
        return;
      }

      const above = Math.max(0, mainRect.top - inset - gap);
      const below = Math.max(0, height - inset - mainRect.bottom - gap);
      const opensBelow = childHeight <= Math.min(above, below)
        ? mainRect.bottom - row.bottom <= row.top - mainRect.top
        : below >= above;
      const available = opensBelow ? below : above;
      if (childHeight > available) child.style.maxHeight = `${available}px`;
      child.style.left = `${Math.min(mainRect.left, width - inset - childWidth) - mainRect.left}px`;
      child.style.top = `${opensBelow ? mainRect.height + gap : -child.getBoundingClientRect().height - gap}px`;
    }

    function ComposerCards({ anchor, state, controller, focusComposer, categories }: PanelProps) {
      const [categoryId, selectCategory] = useState<string | null>(null);
      const [query, setQuery] = useState('');
      const root = useRef<HTMLDivElement>(null);
      const main = useRef<HTMLDivElement>(null);
      const child = useRef<HTMLDivElement>(null);
      const search = useRef<HTMLInputElement>(null);
      const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
      const focusOnOpen = useRef(false);
      const submenuId = useId();
      const category = categories.find(item => item.id === categoryId);
      const group = state.groups.find(item => item.source === category?.source);
      const terms = normalize(query).trim().split(/\s+/u).filter(Boolean);
      const options = (group?.items ?? []).map((item, index) => ({ item, index })).filter(({ item }) => {
        if (category?.section !== undefined && item.section !== category.section) return false;
        const text = normalize([item.label, item.name, item.description].filter(Boolean).join(' '));
        return terms.every(term => text.includes(term));
      });

      useLayoutEffect(() => {
        const update = () => {
          if (root.current && main.current && anchor.isConnected) placeMenu(root.current, main.current, child.current, anchor);
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(anchor);
        if (main.current) observer.observe(main.current);
        if (child.current) observer.observe(child.current);
        window.addEventListener('resize', update);
        window.addEventListener('scroll', update, true);
        return () => {
          observer.disconnect();
          window.removeEventListener('resize', update);
          window.removeEventListener('scroll', update, true);
        };
      }, [anchor, categoryId]);

      useLayoutEffect(() => { main.current?.querySelector('button')?.focus(); }, []);
      useLayoutEffect(() => {
        if (focusOnOpen.current) (search.current ?? child.current)?.focus({ preventScroll: true });
        focusOnOpen.current = false;
      }, [categoryId]);
      useLayoutEffect(() => () => clearTimeout(hoverTimer.current), []);

      useEffect(() => {
        const dismissOutside = (event: PointerEvent) => {
          if (!(event.target instanceof Node)) return;
          if (!root.current?.contains(event.target) && !anchor.contains(event.target)) controller.dismiss();
        };
        const dismissOnEscape = (event: KeyboardEvent) => {
          if (event.key !== 'Escape' || event.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          controller.dismiss();
          focusComposer();
        };
        document.addEventListener('pointerdown', dismissOutside, true);
        document.addEventListener('keydown', dismissOnEscape, true);
        return () => {
          document.removeEventListener('pointerdown', dismissOutside, true);
          document.removeEventListener('keydown', dismissOnEscape, true);
          if (!anchor.isConnected && controller.menu.getSnapshot().hit?.composerAnchor === anchor) controller.dismiss();
        };
      }, [anchor, controller, focusComposer]);

      function openCategory(id: string, focus = true) {
        clearTimeout(hoverTimer.current);
        if (categoryId === id) {
          if (focus) (search.current ?? child.current)?.focus({ preventScroll: true });
          return;
        }
        focusOnOpen.current = focus;
        setQuery('');
        selectCategory(id);
      }

      function hoverCategory(event: React.PointerEvent, id: string) {
        if (event.pointerType !== 'mouse') return;
        clearTimeout(hoverTimer.current);
        if (categoryId !== id) hoverTimer.current = setTimeout(() => openCategory(id, false), 50);
      }

      function onKeyDown(event: React.KeyboardEvent) {
        if (!main.current || !(event.target instanceof HTMLElement)) return;
        if (event.nativeEvent.isComposing) return;
        clearTimeout(hoverTimer.current);
        const inMain = main.current.contains(event.target);
        const backwards = event.key === 'ArrowUp';
        const forwards = event.key === 'ArrowDown';
        if (inMain && event.key === 'ArrowRight') {
          event.preventDefault();
          if (event.target.dataset.category) openCategory(event.target.dataset.category);
        } else if (!inMain && event.target !== search.current && event.key === 'ArrowLeft') {
          event.preventDefault();
          main.current.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus();
        } else if (backwards || forwards) {
          const panel = inMain ? main.current : child.current;
          if (!panel) return;
          const buttons = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled)'));
          if (!buttons.length) return;
          event.preventDefault();
          const current = buttons.indexOf(event.target);
          const next = current < 0 ? (backwards ? buttons.length - 1 : 0)
            : (current + (backwards ? -1 : 1) + buttons.length) % buttons.length;
          buttons[next].focus();
        }
      }

      const missing = query.trim() ? uiText('没有匹配结果', 'No matches') : category?.empty ?? uiText('暂无可用选项', 'No options available');
      return createPortal(h('div', { ref: root, className: 'workpai-composer-menu', onKeyDown },
        h(MenuSurface, { className: 'workpai-composer-menu-categories' },
          h('div', { ref: main, role: 'group', 'aria-label': uiText('添加分类', 'Add menu categories'),
            onPointerLeave: () => clearTimeout(hoverTimer.current),
          }, categories.map(({ id, label, Icon }) =>
            h('button', { key: id, type: 'button', className: 'workpai-composer-menu-row', 'data-category': id,
              'aria-expanded': categoryId === id, 'aria-controls': categoryId === id ? submenuId : undefined,
              onPointerEnter: event => hoverCategory(event, id),
              onClick: () => openCategory(id),
            }, h(Icon, { size: 16 }), h('span', null, label),
            h(IconChevronRightOutlineRegular, { size: 14 }))))),
        category && h(MenuSurface, { className: 'workpai-composer-menu-child', id: submenuId, ref: child,
          ...{ 'data-category': category.id, 'data-searchable': category.search || undefined },
          role: 'group', 'aria-label': category.label, tabIndex: -1 },
          category.search && h('label', { className: 'workpai-composer-menu-search' },
            h(IconSearchOutlineRegular, { size: 16 }),
            h('input', { ref: search, type: 'search', value: query, 'aria-label': uiText('搜索{0}', 'Search {0}', category.label),
              placeholder: uiText('搜索{0}', 'Search {0}', category.label), onChange: event => setQuery(event.target.value) })),
          h('div', { className: 'workpai-composer-menu-list' },
            group?.status === 'pending' ? h('p', { role: 'status' }, uiText('正在加载…', 'Loading…'))
              : group?.status === 'failed' ? h('div', { className: 'workpai-composer-menu-error' },
                h('p', { role: 'status' }, uiText('加载失败', 'Could not load')),
                h('button', { type: 'button', onClick: () => {
                  (search.current ?? child.current)?.focus({ preventScroll: true });
                  controller.refreshOpenMenu();
                } }, uiText('重试', 'Retry')))
              : options.length ? options.map(({ item, index }) => {
                const Icon = typeof item.icon === 'function' ? item.icon : category.Icon;
                const label = item.label ?? item.name;
                const description = category.source === 'command' && item.name === 'plan'
                  ? '' : item.description;
                const name = normalize(item.name);
                const showAlias = normalize(label) !== name
                  && (category.source === 'command' || terms.some(term => name.includes(term)));
                return h('button', { key: index, type: 'button', className: 'workpai-composer-menu-row',
                  disabled: item.disabled, title: description || undefined,
                  onClick: () => { focusComposer(); controller.pick(category.source, index); },
                }, h(Icon, { size: 16 }),
                h('span', { className: 'workpai-composer-menu-option' },
                  h('span', { className: showAlias && category.source === 'command' ? 'workpai-composer-menu-command-title' : undefined },
                    highlightMatches(label, terms),
                    showAlias && h('small', { className: 'workpai-composer-menu-command-alias' }, highlightMatches(item.name, terms))),
                  description && h('small', null, highlightMatches(description, terms, true))),
                item.status && h('span', { className: 'workpai-connector-status', 'data-available': !item.disabled }, item.status),
                item.detail && h('small', { className: 'workpai-composer-menu-detail' }, item.detail));
              }) : h('p', { role: 'status' }, missing)))), document.body);
    }

    function ComposerMenu({ controller, focusComposer, commands, KnowledgeIcon }: MenuProps) {
      useUiLocale();
      const add = commands('section.add');
      const instructions = commands('section.commands');
      const categories = [
        { id: 'add', label: add, source: 'command', section: add, Icon: IconPaperclipOutlineRegular },
        { id: 'commands', label: instructions, source: 'command', section: instructions, Icon: IconCodeOutlineRegular },
        { id: 'skills', label: uiText('技能', 'Skills'), source: 'skill', Icon: IconCordisPluginOutlineRegular, search: true },
        { id: 'connectors', label: uiText('连接器', 'Connectors'), source: 'workpai-connector', Icon: IconLinkOutlineRegular, search: true,
          empty: uiText('还没有已安装的连接器', 'No connectors installed yet') },
        { id: 'knowledge', label: uiText('知识库', 'Knowledge base'), source: 'workpai-knowledge', Icon: KnowledgeIcon, search: true,
          empty: uiText('当前项目暂无已授权的知识库', 'No knowledge bases are available to this project') },
      ];
      const state = useSyncExternalStore(controller.menu.subscribe, controller.menu.getSnapshot);
      const anchor = state.hit?.composerAnchor;
      return anchor && h(ComposerCards, { anchor, state, controller, focusComposer, categories });
    }

    function installComposerMenu(ctx: ComposerContext, KnowledgeIcon: Icon) {
      const commands = ctx.locale.bind('command');
      return ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
        name: 'conversation.input.overlay', id: 'workpai-composer-menu', order: 1,
        inject(sessionId) {
          const scope = ctx.sessions.scope(sessionId);
          if (!scope) throw new Error(uiText('找不到输入框所属会话。', 'Could not find the chat for this input.'));
          return {
            commands, KnowledgeIcon,
            controller: ctx.inputTriggers.sessionOf(scope),
            focusComposer: () => ctx.conversation.input.for(scope).focus(),
          };
        },
      }, ComposerMenu));
    }

    return { installComposerMenu };
  },
});
