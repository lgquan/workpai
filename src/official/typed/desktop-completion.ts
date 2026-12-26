import type { BrowserWindow, NativeImage, Notification as NativeNotification } from 'electron';
import type { WorkerCompletion } from './worker-completion.js';

export function createCompletionBadge(
  window: BrowserWindow, icon: (count: number) => NativeImage, language: () => string, failed: () => void,
) {
  const unread = new Set<string>();
  let active: string | null = null;
  function paint() {
    if (window.isDestroyed()) return;
    try {
      const count = unread.size;
      const label = language().startsWith('zh') ? `${count} 个会话已完成，待查看`
        : count === 1 ? '1 completed conversation to review' : `${count} completed conversations to review`;
      window.setOverlayIcon(count ? icon(count) : null, count ? label : '');
    } catch {
      failed();
    }
  }
  function refresh(reapply = false, removed: readonly string[] = []) {
    const before = unread.size;
    if (!before || window.isDestroyed()) return;
    for (const id of removed) unread.delete(id);
    if (active && window.isVisible() && !window.isMinimized() && window.isFocused()) unread.delete(active);
    if (reapply || unread.size !== before) paint();
  }
  window.on('focus', () => refresh());
  // Hiding to the tray removes the Windows taskbar button and its overlay.
  window.on('show', () => refresh(true));
  window.on('restore', () => refresh(true));
  return {
    view(id: string | null, removed?: readonly string[]) {
      active = id;
      refresh(false, removed);
    },
    add(id: string) {
      if (unread.has(id)) return;
      unread.add(id);
      paint();
    },
  };
}

interface CompletionOptions {
  Notification: typeof NativeNotification;
  badge?: ReturnType<typeof createCompletionBadge>;
  language(): string;
  voiceFocused(): boolean;
  mainWindow(): Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'isMinimized' | 'isFocused'> | undefined;
  open(conversationId: string): void;
  failed(): void;
}

export function createDesktopCompletionNotifier(options: CompletionOptions) {
  // Windows can keep a toast in Notification Center after the banner times out.
  // Bound the references because a final close event isn't guaranteed.
  const recent = new Set<NativeNotification>();
  return ({ conversationId, title, preview }: WorkerCompletion) => {
    const { Notification, badge, language, mainWindow, voiceFocused, open, failed } = options;
    const window = mainWindow();
    if (!window || window.isDestroyed() || voiceFocused()) return;
    if (window.isVisible() && !window.isMinimized() && window.isFocused()) return;
    badge?.add(conversationId);
    let notice: NativeNotification | undefined;
    try {
      if (!Notification.isSupported()) return;
      const zh = language().startsWith('zh');
      notice = new Notification({
        title: title || (zh ? 'WorkPai · 任务已完成' : 'WorkPai · Task completed'),
        body: preview || (zh ? '点击查看会话' : 'Click to open the conversation'),
        silent: false,
      });
      recent.add(notice);
      const oldest = recent.values().next().value;
      if (recent.size > 64 && oldest) recent.delete(oldest);
      const release = () => { if (notice) recent.delete(notice); };
      notice.once('close', details => {
        if (details.reason !== 'timedOut') release();
      });
      notice.once('failed', () => { release(); failed(); });
      notice.once('click', () => {
        release();
        if (mainWindow()?.isDestroyed() !== false) return;
        // Restoring the window may focus it before the destination is mounted.
        badge?.view(null);
        open(conversationId);
      });
      notice.show();
    } catch {
      if (notice) recent.delete(notice);
      failed();
    }
  };
}
