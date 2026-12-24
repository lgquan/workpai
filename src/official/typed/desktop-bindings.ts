import type {
  BrowserWindow, DesktopCapturer, GlobalShortcut, Screen, WebContents, session,
} from 'electron';
import type { bindDesktopSettings } from './desktop-settings.js';
import type { startHostProcess } from './process-bridge.js';
import type { createSidebarBrowserHistory } from './sidebar-browser-history.js';

type Confirm = (details: unknown) => Promise<boolean>;
type Guest = (lease: string) => WebContents | undefined;
type FrameCapture = (source: unknown, region: unknown, signal: AbortSignal) => Promise<unknown>;
export interface VoiceCall {
  browser: BrowserWindow;
  sessionId: string;
  originConversationId?: string;
  originInForeground: boolean;
  url: string;
  compact: boolean;
  operating: boolean;
  paused?: boolean;
  loading?: Promise<void>;
  focus?: { restore(): string; remember(): boolean };
}
export interface Feedback {
  request(text: unknown): void;
  receive(text: unknown): void;
  dispose(): void;
}
export interface DesktopBindings {
  desktopSettings: ReturnType<typeof bindDesktopSettings>;
  sources: Record<string, { web: string }>;
  isMetered(root: string): Promise<boolean>;
  restartWithUpdate(options: { root: string; archive: string; update: unknown; idle(): Promise<boolean>; quit(): void }): Promise<string>;
  bindSidebarBrowser(owner: WebContents, history: ReturnType<typeof createSidebarBrowserHistory>): {
    acquire(workspace: unknown): {lease: string; partition: string};
    release(lease: unknown): Promise<void>;
    guest: Guest;
  };
  createBrowserControl(owner: WebContents, guest: Guest): {
    rendererResult(id: unknown, result: unknown): void;
    handle(control: unknown, signal: AbortSignal, confirm: Confirm): Promise<unknown>;
  };
  createWindowFrameCapture(browserWindow: typeof BrowserWindow, sessionModule: typeof session): FrameCapture;
  captureOpenWindow(getSources: DesktopCapturer['getSources'], capture: FrameCapture, input: unknown, signal: AbortSignal, confirm: Confirm): Promise<unknown>;
  createDesktopIdleWatch: Parameters<typeof startHostProcess>[0];
  trackVoiceFocus(browser: BrowserWindow, options: { mainWindow: BrowserWindow }): VoiceCall['focus'];
  createDesktopFeedback(options: {
    screen: Screen; BrowserWindow: typeof BrowserWindow; globalShortcut: GlobalShortcut;
    control(action: string): void;
    notify(name: string, data: unknown): void;
  }): Feedback;
}
