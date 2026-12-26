import type { ReactNode } from 'react';
import type { UiServices } from './contracts.js';

export interface CatalogProps<T> {
  id: string;
  label: string;
  description: string;
  view: { reset(id: string): void; tab: string; category: string; search: string; selectTab(id: string): void; setCategory(id: string): void; setSearch(text: string): void };
  market: T[];
  installed: T[];
  system?: T[];
  categories: { id: string; label: string }[];
  categoryOf(item: T): string | undefined;
  searchFields(item: T): (string | undefined)[];
  renderCard(item: T): ReactNode;
  ready: boolean;
  error?: ReactNode;
  onRetry?(): void;
  headerAction?: ReactNode;
  footer?: ReactNode;
}
interface SwitchProps {
  item: { name: string; enabled: boolean };
  disabled?: boolean;
  onToggle(enabled: boolean): void;
}
export interface CardProps extends SwitchProps {
  view: string;
  mark: ReactNode;
  subtitle?: ReactNode;
  description?: string;
  status?: string;
  available: boolean;
  toggleDisabled?: boolean;
  removeLabel?: string;
  pending?: boolean;
  pendingLabel?: string;
  marketStatus?: string;
  marketWarning?: boolean;
  marketAction: string;
  onOpen(): void;
  onMarketAction(): void;
  onMenu(action: string): void;
}

window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.catalog.js',
  factory: require => ({ uiText }: UiServices) => {
    const { createElement: h, useEffect, useState } = require('react');
    const { IconCheckOutlineRegular, IconEllipsisOutlineRegular, IconNewChatOutlineRegular, IconPlusOutlineRegular,
      IconSearchOutlineRegular, IconTrashOutlineRegular, IconWarningOutlineRegular, Menu, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
    const allCategory = { id: 'all', get label() { return uiText('全部', 'All'); } };
    const customCategory = { id: 'custom', get label() { return uiText('自定义', 'Custom'); } };

    function useCatalogView() {
      const [tab, setTab] = useState('market');
      const [category, setCategory] = useState(allCategory.id);
      const [search, setSearch] = useState('');
      function selectTab(id: string) {
        if (id === tab) return;
        setTab(id); setCategory(allCategory.id);
      }
      function reset(id: string) { setTab(id); setCategory(allCategory.id); setSearch(''); }
      return { tab, category, search, selectTab, setCategory, setSearch, reset };
    }

    function Catalog<T>({ id, label, description, view, market, installed, system, categories, categoryOf, searchFields,
      renderCard, ready, error, onRetry, headerAction, footer }: CatalogProps<T>) {
      const { tab, category, search, selectTab, setCategory, setSearch } = view;
      const tabs = [
        { id: 'market', label: uiText('市场', 'Marketplace'), count: market.length },
        { id: 'installed', label: uiText('已安装', 'Installed'), count: installed.length },
        ...(system ? [{ id: 'system', label: uiText('系统', 'System'), count: system.length }] : []),
      ];
      const builtIn = tab === 'system';
      const categoryList = [allCategory, ...categories, ...(tab === 'installed' ? [customCategory] : [])];
      const activeCategory = categoryList.some(item => item.id === category) ? category : allCategory.id;
      const term = search.trim().toLowerCase();
      const visible = builtIn ? system : (tab === 'market' ? market : installed).filter(item =>
        (activeCategory === allCategory.id || activeCategory === categoryOf(item)) &&
        searchFields(item).some(value => value?.toLowerCase().includes(term)));
      const panel = id + '-panel';
      const headingId = id + '-heading';
      const tabId = (value: string) => id + '-tab-' + value;
      const searchLabel = uiText('搜索', 'Search ') + label;
      function navigateTabs(event: React.KeyboardEvent<HTMLElement>) {
        const index = tabs.findIndex(item => item.id === tab);
        const next = {
          ArrowLeft: tabs.at(index - 1).id, ArrowRight: tabs[(index + 1) % tabs.length].id,
          Home: tabs[0].id, End: tabs.at(-1).id,
        }[event.key];
        if (!next) return;
        event.preventDefault();
        selectTab(next);
        event.currentTarget.querySelector<HTMLElement>('#' + tabId(next))?.focus();
      }
      return h('div', { className: 'workpai-connectors', role: 'region', 'aria-labelledby': headingId },
        h('header', { className: 'workpai-connectors-header' },
          h('div', null,
            h('h1', { id: headingId }, label),
            h('p', null, description)),
          !builtIn && h('div', { className: 'workpai-connector-actions' },
            h('label', { className: 'workpai-connector-search' }, h(IconSearchOutlineRegular, { size: 16 }),
              h('input', { type: 'search', 'aria-label': searchLabel, placeholder: searchLabel, value: search,
                onChange: event => setSearch(event.target.value) })),
            headerAction)),
        h('div', { className: 'workpai-connector-nav', role: 'tablist', 'aria-label': label + uiText('页面', ' view'), onKeyDown: navigateTabs },
          tabs.map(({ id, label, count }) => h('button', { key: id, type: 'button', role: 'tab', id: tabId(id),
            'aria-controls': panel, 'aria-selected': tab === id, tabIndex: tab === id ? 0 : -1,
            onClick: () => selectTab(id) }, label,
          ready && h('span', { className: 'workpai-connector-count' }, count)))),
        error,
        !ready && !error && h('p', { role: 'status' }, uiText('正在加载', 'Loading ') + label + '…'),
        !ready && error && onRetry && h('button', { type: 'button', onClick: onRetry }, uiText('重试', 'Retry')),
        ready && h('section', { id: panel, role: 'tabpanel', 'aria-labelledby': tabId(tab) },
          !builtIn && h('div', { className: 'workpai-connector-categories', role: 'group', 'aria-label': label + uiText('分类', ' categories') },
            categoryList.map(({ id, label }) => h('button', {
              key: id, type: 'button', 'aria-pressed': activeCategory === id, onClick: () => setCategory(id),
            }, label))),
          visible.length ? h('div', { className: 'workpai-connector-grid' }, visible.map(renderCard))
            : h('p', { className: 'workpai-connector-empty' }, builtIn ? uiText('暂无系统技能。', 'No system skills available.')
              : term ? uiText('没有匹配的{0}。', 'No matches found.', label)
              : activeCategory !== allCategory.id ? uiText('此分类暂无{0}。', 'This category is empty.', label)
                : tab === 'installed' ? uiText('暂无已安装的{0}。', 'Nothing installed yet.', label)
                  : uiText('市场暂无{0}。', 'Nothing available in the marketplace yet.', label)), footer));
    }

    function CatalogMenu({ name, canTry, disabled, removeLabel, onSelect }: {
      name: string; canTry: boolean; disabled?: boolean; removeLabel?: string; onSelect(id: string): void;
    }) {
      const [open, setOpen] = useState(false);
      useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
      return h(Menu, {
        open, portal: true, align: 'end', autoFocus: true, listClassName: 'workpai-glass-menu',
        onClose: () => setOpen(false), onSelect: action => { setOpen(false); onSelect(action); },
        items: [
          { id: 'try', label: uiText('试用', 'Try'), icon: h(IconNewChatOutlineRegular, { size: 16 }), disabled: !canTry },
          { id: 'delete', label: removeLabel ?? uiText('删除', 'Delete'), icon: h(IconTrashOutlineRegular, { size: 16 }), danger: true },
        ],
        anchor: h('button', { type: 'button', className: 'workpai-connector-more', title: uiText('更多操作', 'More actions'),
          'aria-label': name + uiText(' 更多操作', ' actions'), 'aria-haspopup': 'menu', 'aria-expanded': open,
          disabled, onClick: () => setOpen(value => !value) }, h(IconEllipsisOutlineRegular, { size: 18 })),
      });
    }

    function CatalogSwitch({ item, disabled, onToggle }: SwitchProps) {
      return h(Switch, { label: uiText('启用 ', 'Enable ') + item.name, title: item.enabled ? uiText('停用', 'Disable') : uiText('启用', 'Enable'),
        checked: item.enabled, disabled, className: 'workpai-connector-switch', onChange: onToggle });
    }

    function CatalogCard({ item, view, mark, subtitle, description, status, available, pending, pendingLabel = status, disabled, marketStatus, marketWarning, marketAction,
      onOpen, onMarketAction, onToggle, onMenu, toggleDisabled, removeLabel }: CardProps) {
      return h('article', { className: 'workpai-connector-card', 'data-view': view },
        h('button', { type: 'button', className: 'workpai-connector-main', onClick: onOpen },
          mark,
          h('span', { className: 'workpai-connector-copy' },
            h('span', { className: 'workpai-connector-title' }, h('strong', { title: item.name }, item.name),
              view !== 'market' && status && h('span', { className: 'workpai-connector-status', 'data-available': available }, status)),
            subtitle && h('span', { className: 'workpai-connector-subtitle' }, subtitle),
            description && h('small', { title: description }, description))),
        view !== 'system' && h('span', { className: 'workpai-connector-card-action' },
          view === 'installed' ? [
            h(CatalogMenu, { key: 'menu', name: item.name, canTry: available, disabled: disabled || pending, removeLabel, onSelect: onMenu }),
            h(CatalogSwitch, { key: 'switch', item, disabled: disabled || pending || toggleDisabled, onToggle }),
          ] : pending ? h('span', { className: 'workpai-connector-connected', role: 'status', 'aria-label': pendingLabel }, '…')
            : marketStatus ? h('span', { className: 'workpai-connector-connected', 'data-warning': marketWarning || undefined,
              title: marketStatus, role: 'img', 'aria-label': marketStatus },
              h(marketWarning ? IconWarningOutlineRegular : IconCheckOutlineRegular, { size: 19 }))
              : h('button', { type: 'button', className: 'workpai-connector-plus', disabled, title: marketAction,
                'aria-label': marketAction + ' ' + item.name, onClick: onMarketAction }, h(IconPlusOutlineRegular, { size: 17 }))));
    }

    return { Catalog, CatalogCard, CatalogSwitch, useCatalogView };
  },
});
