import type { ComponentType, ReactNode } from 'react';

type Stop = () => void;
export interface Store<T> { subscribe(listener: () => void): Stop; getSnapshot(): T }
interface Locale extends Store<{ active: string }> {
  resolveText(labels: { zh: string; en: string }): string;
}
interface Workspace { workspaceId: string; sessionIds: string[] }
export interface Layout {
  beginNavigation(): AbortSignal;
  panelInfo: Store<{ activePanelId: string | null }>;
  selectPanel(id: string): void;
  toggleSidebar(): void;
  panels?: { setSidebar?(width: number): void };
}
export type PinGroup = 'favoriteSessionPins' | 'favoriteProjectPins' | 'favoriteSessions' | 'favoriteProjects' | 'ids';
export type Column = 'favorites' | 'projects' | 'chats' | 'archive';
export type Preferences = Record<PinGroup, Set<string>> & {
  activeColumn: Column; archiveVisible: boolean; standaloneIds: Set<string>;
};
type FileMatch = { path: string; type: string };
export interface SearchResult { query: string; files: FileMatch[]; error?: boolean }
type Search = (id: string, query: {
  query: string; excludedPaths: string[]; includeHidden: boolean; respectGitignore: boolean;
}, signal: AbortSignal) => Promise<{ ok: false } | { ok: true; value: { matches: FileMatch[] } }>;
export interface SearchProps {
  sessionId: string;
  searchFiles: Search;
  useTabInfo(): { tab: { actions: {
    openTab(name: 'browser', options: { params: { url: string }; replaceTab: true }): void;
    openResource(url: string, options: { replaceTab: true }): void;
    close(): void;
  } } };
}
export interface Branch { sessionId: string; running?: boolean; error?: string; head: string; dirty?: boolean; isolatedSource?: boolean }
export interface Avatar { id: string; url: string; createdAt: string }
export interface ProfileState {
  profile: { avatars: Avatar[]; nickname: string; avatarId?: string } | null;
  loadError: string;
}
export type UpdateProfile = (path?: string, method?: string, body?: FormData) => Promise<unknown>;
export type Home = { openGlobal(): void; globalLabel?: string };
export type Origin = { sessionId?: string; originConversationId: string; originInForeground: boolean };
type HistoryRow = { title: string; url: string; visitedAt?: number };
interface BrandDesktop {
  browserHistory(): Promise<HistoryRow[]>;
  removeBrowserHistory(url: string): Promise<HistoryRow[]>;
  onMarinaVoice?(callback: (foreground: boolean) => Promise<void>): Stop;
  openVoice(id: string, source?: Origin): Promise<string | undefined>;
  openWorkspaceFolder(id: string): Promise<void>;
}
interface Menu {
  id: string;
  order: number;
  target: string;
  observe?(): unknown[];
  resolve(target: { sessionId: string; workspaceId: string }, signal: AbortSignal): unknown[] | Promise<unknown[]>;
}
export interface BrandContext {
  locale: Locale;
  remote: { workspaceFiles: { search: Search } };
  layout: Layout;
  sidebarRight: { mounted: Store<string | null> };
  sessions: { list: Store<{ byId: Record<string, { blank?: boolean }> }> };
  workspaces: {
    list: Store<{ phase: string; items: Workspace[]; archivedSessionIds: string[] }>;
    create(input: { kind: 'standalone'; reusableIds: string[] }): Promise<Workspace>;
  };
  uiWorkspace: {
    openSession(id: string): void;
    openWorkspace(id: string, beforeOpen?: () => void): Promise<void>;
    startSession(id: string, options: unknown): void;
  };
  slots: {
    inject(name: string, install: () => Stop | Generator<Stop>): Stop;
    register<P extends object>(options: {
      name: string; id?: string; priority?: number; order?: number; key?: string; label?: () => string; locale?: string;
      inject?: () => object;
    }, component: ComponentType<P>): Stop;
  };
  contextMenus: { register(menu: Menu): Stop; notify(message: string, success: boolean): void };
}
export interface Heatmap { UsageHeatmap: ComponentType<{ language: string }> }
// DSH forwards DOM attributes through its icons. React.createElement passes tooltip children
// positionally, whereas the upstream JSX declaration requires them in the props object.
type Primitives = typeof import('@deepseek-ai/dsh-client-ui-primitives');
export type BrandPrimitives = {
  [K in keyof Primitives]: K extends `Icon${string}`
    ? ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
    : K extends 'Tooltip' ? ComponentType<Omit<import('react').ComponentProps<Primitives['Tooltip']>, 'children'> & { children?: ReactNode }>
    : K extends 'Button' ? ComponentType<import('react').ComponentProps<Primitives['Button']> & { 'data-modal-autofocus'?: string }>
    : Primitives[K]
};
export interface BrandRequire {
  (name: 'react'): typeof import('react');
  (name: '@deepseek-ai/dsh-client-store'): typeof import('@deepseek-ai/dsh-client-store');
  (name: '@deepseek-ai/dsh-client-ui-primitives'): BrandPrimitives;
  async(name: './client.heatmap.js'): Promise<Heatmap>;
}
type BrandPlugin = { inject: string[]; apply(ctx: BrandContext): Stop | undefined };
type DialogProps = {
  project: { id: string; note: string }; close(): void; save(id: string, note: string): Promise<unknown>;
  text(zh: string, en: string): string;
};
declare global {
  interface Window {
    __ModuleLoader__: {
      load(module: { id: 'brand'; factory(require: BrandRequire): BrandPlugin }): void;
      load(module: { id: 'brand'; chunk: 'client.heatmap.js'; factory(require: BrandRequire): Heatmap }): void;
    };
    officialDesktop?: BrandDesktop;
    workPaiGlass?: { followGlass(element: HTMLElement): void; GlassLayer: ComponentType<object> };
    workPaiWorkspaceTreeReady?: boolean;
    workPaiWorkspacePins?: Store<Preferences> & {
      registerChat(id: string): void; syncChats(ids: string[]): void; chatWorkspace(session: string): Workspace | undefined;
    };
    workPaiWorkspaceNote?: ComponentType<{ workspaceId: string }>;
    workPaiProjectNoteDialog?: ComponentType<DialogProps>;
    workPaiStandaloneIds?: string[];
    workPaiCreateChatBranch?(id: string, message: string): Promise<string> | undefined;
    workPaiChatBranchMenu?(args: { sessionId: string }, signal: AbortSignal): unknown;
    workPaiMarinaOrigin?(sessionId: string): Origin | undefined;
    workPaiGlobalRouterId?: string;
    workPaiGlobalRouterName?: string;
    isWorkPaiGlobalRouter?(sessionId: string): boolean;
  }
}
