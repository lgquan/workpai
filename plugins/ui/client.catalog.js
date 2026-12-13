window.__ModuleLoader__.load({
  id: 'ui', chunk: 'client.catalog.js',
  factory: require => {
    const { createElement: h, useEffect, useState } = require('react');
    const { IconCheckOutlineRegular, IconEllipsisOutlineRegular, IconNewChatOutlineRegular, IconPlusOutlineRegular,
      IconSearchOutlineRegular, IconTrashOutlineRegular, Menu, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
    const tabs = [{ id: 'market', label: '市场' }, { id: 'installed', label: '已安装' }];
    const allCategory = { id: 'all', label: '全部' };
    const customCategory = { id: 'custom', label: '自定义' };

    function useCatalogView() {
      const [tab, setTab] = useState('market');
      const [category, setCategory] = useState(allCategory.id);
      const [search, setSearch] = useState('');
      function selectTab(id) {
        if (id === tab) return;
        setTab(id); setCategory(allCategory.id);
      }
      function reset(id) { setTab(id); setCategory(allCategory.id); setSearch(''); }
      return { tab, category, search, selectTab, setCategory, setSearch, reset };
    }

    function Catalog({ id, label, description, view, market, installed, categories, categoryOf, searchFields,
      renderCard, ready, error, onRetry, headerAction }) {
      const { tab, category, search, selectTab, setCategory, setSearch } = view;
      const categoryList = [allCategory, ...categories, ...(tab === 'installed' ? [customCategory] : [])];
      const activeCategory = categoryList.some(item => item.id === category) ? category : allCategory.id;
      const term = search.trim().toLowerCase();
      const visible = (tab === 'market' ? market : installed).filter(item =>
        (activeCategory === allCategory.id || activeCategory === categoryOf(item)) &&
        searchFields(item).some(value => value?.toLowerCase().includes(term)));
      const panel = id + '-panel';
      const headingId = id + '-heading';
      const tabId = value => id + '-tab-' + value;
      const searchLabel = '搜索' + label;
      function navigateTabs(event) {
        const other = tab === 'market' ? 'installed' : 'market';
        const next = { ArrowLeft: other, ArrowRight: other, Home: 'market', End: 'installed' }[event.key];
        if (!next) return;
        event.preventDefault();
        selectTab(next);
        event.currentTarget.querySelector('#' + tabId(next))?.focus();
      }
      return h('div', { className: 'workpai-connectors', role: 'region', 'aria-labelledby': headingId },
        h('header', { className: 'workpai-connectors-header' },
          h('div', null,
            h('h1', { id: headingId }, label),
            h('p', null, description)),
          h('div', { className: 'workpai-connector-actions' },
            h('label', { className: 'workpai-connector-search' }, h(IconSearchOutlineRegular, { size: 16, 'aria-hidden': true }),
              h('input', { type: 'search', 'aria-label': searchLabel, placeholder: searchLabel, value: search,
                onChange: event => setSearch(event.target.value) })),
            headerAction)),
        h('div', { className: 'workpai-connector-nav', role: 'tablist', 'aria-label': label + '页面', onKeyDown: navigateTabs },
          tabs.map(({ id, label }) => h('button', { key: id, type: 'button', role: 'tab', id: tabId(id),
            'aria-controls': panel, 'aria-selected': tab === id, tabIndex: tab === id ? 0 : -1,
            onClick: () => selectTab(id) }, label,
          ready && h('span', { className: 'workpai-connector-count' }, id === 'market' ? market.length : installed.length)))),
        error,
        !ready && !error && h('p', { role: 'status' }, '正在加载' + label + '…'),
        !ready && error && onRetry && h('button', { type: 'button', onClick: onRetry }, '重试'),
        ready && h('section', { id: panel, role: 'tabpanel', 'aria-labelledby': tabId(tab) },
          h('div', { className: 'workpai-connector-categories', role: 'group', 'aria-label': label + '分类' },
            categoryList.map(({ id, label }) => h('button', {
              key: id, type: 'button', 'aria-pressed': activeCategory === id, onClick: () => setCategory(id),
            }, label))),
          visible.length ? h('div', { className: 'workpai-connector-grid' }, visible.map(renderCard))
            : h('p', { className: 'workpai-connector-empty' }, term ? '没有匹配的' + label + '。'
              : activeCategory !== allCategory.id ? '此分类暂无' + label + '。'
                : tab === 'installed' ? '暂无已安装的' + label + '。' : '市场暂无' + label + '。')));
    }

    function CatalogMenu({ name, canTry, disabled, onSelect }) {
      const [open, setOpen] = useState(false);
      useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
      return h(Menu, {
        open, portal: true, align: 'end', autoFocus: true, listClassName: 'workpai-glass-menu',
        onClose: () => setOpen(false), onSelect: action => { setOpen(false); onSelect(action); },
        items: [
          { id: 'try', label: '试用', icon: h(IconNewChatOutlineRegular, { size: 16 }), disabled: !canTry },
          { id: 'delete', label: '删除', icon: h(IconTrashOutlineRegular, { size: 16 }), danger: true },
        ],
        anchor: h('button', { type: 'button', className: 'workpai-connector-more', title: '更多操作',
          'aria-label': name + ' 更多操作', 'aria-haspopup': 'menu', 'aria-expanded': open,
          disabled, onClick: () => setOpen(value => !value) }, h(IconEllipsisOutlineRegular, { size: 18, 'aria-hidden': true })),
      });
    }

    function CatalogSwitch({ item, disabled, onToggle }) {
      return h(Switch, { label: '启用 ' + item.name, title: item.enabled ? '停用' : '启用',
        checked: item.enabled, disabled, className: 'workpai-connector-switch', onChange: onToggle });
    }

    function CatalogCard({ item, view, mark, description, status, available, pending, pendingLabel = status, disabled, marketStatus, marketAction,
      onOpen, onMarketAction, onToggle, onMenu }) {
      return h('article', { className: 'workpai-connector-card', 'data-view': view },
        h('button', { type: 'button', className: 'workpai-connector-main', onClick: onOpen },
          mark,
          h('span', { className: 'workpai-connector-copy' },
            h('span', { className: 'workpai-connector-title' }, h('strong', { title: item.name }, item.name),
              view === 'installed' && status && h('span', { className: 'workpai-connector-status', 'data-available': available }, status)),
            description && h('small', { title: description }, description))),
        h('span', { className: 'workpai-connector-card-action' },
          view === 'installed' ? [
            h(CatalogMenu, { key: 'menu', name: item.name, canTry: available, disabled: disabled || pending, onSelect: onMenu }),
            h(CatalogSwitch, { key: 'switch', item, disabled: disabled || pending, onToggle }),
          ] : pending ? h('span', { className: 'workpai-connector-connected', role: 'status', 'aria-label': pendingLabel }, '…')
            : marketStatus ? h('span', { className: 'workpai-connector-connected', title: marketStatus, role: 'img', 'aria-label': marketStatus },
              h(IconCheckOutlineRegular, { size: 19 }))
              : h('button', { type: 'button', className: 'workpai-connector-plus', disabled, title: marketAction,
                'aria-label': marketAction + ' ' + item.name, onClick: onMarketAction }, h(IconPlusOutlineRegular, { size: 17 }))));
    }

    return { Catalog, CatalogCard, CatalogSwitch, useCatalogView };
  },
});
