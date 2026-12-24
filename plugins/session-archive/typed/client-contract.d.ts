import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store';
import type { ReactNode } from 'react';
import type { IconTrashOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';

export type Target = { id: string; title: string };
export type ArchiveRow = Target & { updatedAt: number };
export type Group = { key: string; title: string; workspaceId?: string; nodes: readonly ArchiveRow[] };
export type Confirmation = { targets: readonly Target[]; batch?: boolean };
export type Pending = Target & { deleting?: boolean; error?: string };
export type Failure = Target & { reason: string };
export type DialogProps = {
  confirmation: Confirmation | null;
  progress: number;
  error?: string;
  closeConfirmation(): void;
  deleteSessions(): Promise<void>;
};
type Option = { id: string; label: string };
export type FilterProps = {
  label: string; title?: string; value: string; items: Option[]; disabled?: boolean;
  onChange(id: string): void;
};

export type SearchResult = {
  query: string; revision: string; ids?: Set<string>; partial?: boolean; error?: boolean;
};
export type CreationTimes = { archiveIds: string; createdAt?: Record<string, number>; error?: boolean };

// The brand workspace tree supplies this projection and retains its native row rendering.
export interface ListProps {
  groups: readonly Group[];
  archiveIds: readonly string[];
  sort: 'archived' | 'updated' | 'created' | 'title';
  query: string;
  ready: boolean;
  renderRows(options: {
    groups: Group[];
    selectRow?: (node: ArchiveRow) => ReactNode;
    emptyLabel?: string;
    expanded(key: string, stored: boolean): boolean;
    toggle(key: string, value: boolean, persist: (key: string, value: boolean) => void): void;
  }): ReactNode;
}

type Dispose = () => void;
type MenuAction = {
  id: string; label: string; icon: { key: string }; danger: boolean; afterContent: boolean;
  run(): void;
};

export interface ArchiveContext {
  locale: ObservableSnapshot<{ active: string }> & { resolveText(text: { zh: string; en: string }): string };
  workspaces: { list: ObservableSnapshot<{ archivedSessionIds: readonly string[] }> };
  uiWorkspace: { closeArchivePreview(id: string): void };
  slots: {
    inject(name: 'contextMenu.icon' | 'shell.overlay', register: () => Dispose): Dispose;
    register(options: { name: 'contextMenu.icon'; key: string }, component: typeof IconTrashOutlineRegular): Dispose;
    register(options: { name: 'shell.overlay'; id: string }, component: () => ReactNode): Dispose;
  };
  contextMenus: {
    register(menu: {
      id: string; target: 'session'; order: number;
      observe(): ObservableSnapshot<unknown>[];
      resolve(input: { sessionId: string; displayTitle?: string }): MenuAction[];
    }): Dispose;
  };
}

export type ArchiveProps = ListProps & Pick<ArchiveContext, 'workspaces' | 'uiWorkspace'>;

interface Require {
  (id: 'react'): typeof import('react');
  (id: '@deepseek-ai/dsh-client-store'): typeof import('@deepseek-ai/dsh-client-store');
  (id: '@deepseek-ai/dsh-client-ui-primitives'): typeof import('@deepseek-ai/dsh-client-ui-primitives');
}

declare global {
  interface Window {
    __ModuleLoader__: {
      load(plugin: {
        id: 'session-archive';
        factory(require: Require): {
          inject: (keyof ArchiveContext)[];
          apply(context: ArchiveContext): Dispose;
        };
      }): void;
    };
    workPaiArchive?: { sorts: Option[]; List(props: ListProps): ReactNode };
  }
}
