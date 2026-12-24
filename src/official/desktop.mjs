import { desktopSettings } from './desktop-settings.mjs';
import { sources } from './updates.mjs';
import { isMetered, restartWithUpdate } from './application-update.mjs';
import { bindSidebarBrowser } from './sidebar-browser.mjs';
import { createBrowserControl } from '../../plugins/browser-control/desktop.mjs';
import { captureOpenWindow, createWindowFrameCapture } from '../../plugins/playwright-check/window-capture.mjs';
import { createDesktopIdleWatch } from './desktop-idle.mjs';
import { trackVoiceFocus } from './windows-target.mjs';
import { createDesktopFeedback } from './marina-desktop-feedback.mjs';
import { bindDesktop } from './generated/desktop.js';

export const startOfficialDesktop = bindDesktop({
  desktopSettings,
  sources,
  isMetered, restartWithUpdate,
  bindSidebarBrowser,
  createBrowserControl,
  captureOpenWindow, createWindowFrameCapture,
  createDesktopIdleWatch,
  trackVoiceFocus,
  createDesktopFeedback,
});
