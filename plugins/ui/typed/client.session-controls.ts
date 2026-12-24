import type { ReactNode } from 'react';
import type { Access, UiServices } from './contracts.js';

export interface PermissionProps {
  label: string;
  access: Access;
  disabled?: boolean;
  onSelect(access: Access): void;
  allowWorkspaceWrite?: boolean;
  allowFullAccess?: boolean;
}
interface ControlProps extends Pick<PermissionProps, 'label' | 'disabled' | 'onSelect'> {
  display: string;
  icon: ReactNode;
  items: { id: Access; label: ReactNode; icon: ReactNode; disabled?: boolean }[];
  selectedId: Access;
  align: 'start' | 'end';
}

window.__ModuleLoader__.load({
  id: 'ui',
  chunk: 'client.session-controls.js',
  factory: require => ({ uiText, useUiLocale }: UiServices) => {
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

    function SessionControl({ label, display, icon, items, selectedId, disabled, onSelect, align }: ControlProps) {
      const [open, setOpen] = useState(false);
      useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
      return h(Menu, {
        open, onClose: () => setOpen(false), autoFocus: true, portal: true, align, side: 'top',
        className: 'workpai-worker-control-menu',
        items, selectedId,
        onSelect(id) { setOpen(false); if (id === 'read-only' || id === 'workspace-write' || id === 'full-access') onSelect(id); },
        anchor: h(Button, {
          size: 'sm', type: 'button', className: 'workpai-worker-control', disabled, title: display,
          ...{ 'data-access': selectedId },
          'aria-label': uiText('{0}：{1}', '{0}: {1}', label, display), 'aria-haspopup': 'menu', 'aria-expanded': open,
          onClick: () => setOpen(value => !value),
        }, icon, h('span', null, display),
        h(IconChevronDownOutlineRegular, { size: 12 })),
      });
    }

    function PermissionControl({ label, access, disabled, onSelect, allowWorkspaceWrite = true, allowFullAccess = true }: PermissionProps) {
      useUiLocale();
      const glyph = (level: Access) => h(accessIcons[level]);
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
