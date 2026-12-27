import type { ReactNode } from 'react';

export type Access = 'read-only' | 'workspace-write' | 'full-access';
export type UiText = (zh: string, en: string, ...values: unknown[]) => string;
export type UiServices = { uiText: UiText; useUiLocale(): string };
export interface PanelProject {
  sessionId: string;
  viewId: string;
  workspaceId?: string;
  archived?: boolean;
  standalone?: boolean;
}
export interface ReminderSource {
  getSnapshot(): boolean;
  set(enabled: boolean): void;
}

export type UpdatePhase = 'idle' | 'current' | 'checking' | 'available' | 'preparing' | 'restarting'
  | 'metered' | 'rolledBack' | 'ready' | 'verifying' | 'downloading' | 'busy' | 'checkError'
  | 'spaceError' | 'downloadError' | 'installError';

export interface DesktopSettings {
  phase: UpdatePhase;
  version: string;
  latest: string;
  packaged: boolean;
  login: boolean;
  quiet: boolean;
  tray: boolean;
  quick: boolean;
  canDownload: boolean;
  received: number;
  size: number;
  mirror?: string;
  notes?: string;
}
export type UpdateAction = 'read' | 'set' | 'install' | 'cancel' | 'full' | 'check' | 'download';
export interface SettingsChannel {
  (action: 'surface'): Promise<string | undefined>;
  (action: 'idle'): Promise<boolean>;
  (action: 'open', name: string): Promise<string | undefined>;
  (action: UpdateAction, name?: string | null, value?: boolean): Promise<DesktopSettings>;
}

export interface DesktopContext {
  /**
   * DSH injects additional services into the UI module at runtime.  The
   * stable services are modelled below, while extension slots remain a
   * dynamic boundary owned by the host.  Keeping that boundary explicit
   * avoids pretending that the upstream injection registry is closed.
   */
  [name: string]: any;
  locale: any;
  sidebarRight: any;
  uiWorkspace: any;
}

interface Modules {
  react: typeof import('react');
  'react-dom': { createPortal(children: ReactNode, container: Element): ReactNode };
  '@deepseek-ai/dsh-client-store': typeof import('@deepseek-ai/dsh-client-store');
  '@deepseek-ai/dsh-client-ui-primitives': typeof import('@deepseek-ai/dsh-client-ui-primitives');
}
export interface ClientRequire {
  <Name extends keyof Modules>(name: Name): Modules[Name];
  async<Id extends keyof ChunkExports>(name: `./${Id}`): Promise<(services: UiServices) => ChunkExports[Id]>;
  async(name: './client.about.js'): Promise<{ Startup: React.ComponentType<{ ctx: DesktopContext }>;
    About: React.ComponentType<{ ctx: DesktopContext }>; registerUpdatePrompt(ctx: DesktopContext): () => void }>;
  async(name: './client.wechat.js'): Promise<(services: UiServices & { unattendedReminders: ReminderSource }) => { WechatSettings: React.ComponentType }>;
  async(name: './client.knowledge-editor.js'): Promise<typeof import('./knowledge-editor.js')>;
}
interface ChunkExports {
  'client.session-controls.js': { PermissionControl: React.ComponentType<import('./client.session-controls.js').PermissionProps> };
  'client.catalog.js': { Catalog: React.ElementType; CatalogCard: React.ElementType; CatalogSwitch: React.ElementType; useCatalogView(): object };
  'client.composer-menu.js': { installComposerMenu(ctx: import('./client.composer-menu.js').ComposerContext, icon: React.ElementType): () => void };
  'client.connectors.js': { ConnectorPanel: React.ElementType; registerConnectorReferences(triggers: object): () => void };
  'client.diagnostics.js': { DiagnosticsSettings: React.ComponentType };
  'client.project-tasks.js': { ProjectManagementToggle: React.ElementType; ProjectTaskBoard: React.ElementType };
  'client.memory.js': Record<'MemoryPage' | 'GlobalMemoryPage' | 'MemoryStatusMonitor' | 'MemoryTabStatus' | 'MemoryToggle'
    | 'MemorySettings' | 'MemorySettingsBoundary', React.ElementType>;
}
export type UiChunk = 'client.about.js' | 'client.catalog.js' | 'client.composer-menu.js' | 'client.connectors.js'
  | 'client.diagnostics.js' | 'client.memory.js' | 'client.project-tasks.js' | 'client.session-controls.js'
  | 'client.wechat.js';

export interface ModuleLoader {
  load(module: { id: 'ui'; chunk?: UiChunk; factory: (require: ClientRequire) => object }): void;
}

declare global {
  interface Window {
    __ModuleLoader__: ModuleLoader;
    workPaiUnattendedEnabled?: boolean;
    officialDesktop?: any;
    [name: string]: any;
  }
}
