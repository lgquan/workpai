window.__ModuleLoader__.load({
  id: 'ui',
  chunk: 'client.session-controls.js',
  factory: require => ({ uiText, useUiLocale }) => {
    const { createElement: h, useEffect, useState } = require('react');
    const { Button, IconChevronDownOutlineRegular, Menu, PermissionIconFullAccessRegular,
      PermissionIconReadOnlyRegular, PermissionIconWorkspaceWriteRegular } = require('@deepseek-ai/dsh-client-ui-primitives');
    const accessLabels = {
      get 'read-only'() { return uiText('只读', 'Read-only'); },
      get 'workspace-write'() { return uiText('工作区内修改', 'Workspace write'); },
      get 'full-access'() { return uiText('完全访问', 'Full access'); },
    };
    const accessIcons = {
      'read-only': PermissionIconReadOnlyRegular, 'workspace-write': PermissionIconWorkspaceWriteRegular,
      'full-access': PermissionIconFullAccessRegular,
    };

    function SessionControl({ label, display, icon, items, selectedId, disabled, onSelect, align }) {
      const [open, setOpen] = useState(false);
      useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
      return h(Menu, {
        open, onClose: () => setOpen(false), autoFocus: true, portal: true, align, side: 'top',
        className: 'workpai-worker-control-menu',
        items, selectedId,
        onSelect(id) { setOpen(false); onSelect(id); },
        anchor: h(Button, {
          size: 'sm', type: 'button', className: 'workpai-worker-control', disabled, title: display,
          'data-access': selectedId,
          'aria-label': uiText('{0}：{1}', '{0}: {1}', label, display), 'aria-haspopup': 'menu', 'aria-expanded': open,
          onClick: () => setOpen(value => !value),
        }, icon, h('span', null, display),
        h(IconChevronDownOutlineRegular, { size: 12, 'aria-hidden': true })),
      });
    }

    function PermissionControl({ label, access, disabled, onSelect, allowWorkspaceWrite = true, allowFullAccess = true }) {
      useUiLocale();
      const glyph = level => h(accessIcons[level], { 'aria-hidden': true });
      return h(SessionControl, {
        label, display: accessLabels[access], icon: glyph(access),
        disabled, selectedId: access, align: 'start', onSelect,
        items: [
          { id: 'read-only', label: accessLabels['read-only'], icon: glyph('read-only') },
          { id: 'workspace-write', label: accessLabels['workspace-write'], icon: glyph('workspace-write'), disabled: !allowWorkspaceWrite },
          { id: 'full-access', disabled: !allowFullAccess,
            label: h('span', { className: 'workpai-worker-full-access' }, accessLabels['full-access']),
            icon: h(PermissionIconFullAccessRegular, { className: 'workpai-worker-full-access' }) },
        ],
      });
    }

    return { PermissionControl };
  },
});
