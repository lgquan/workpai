import { createSidebarBrowserHistory, registerBrowserHistory } from '../../typed/sidebar-browser-history.js';
import type {
  BrowserHistoryBridge, BrowserHistoryEntry, BrowserHistoryInvoke,
} from '../../typed/sidebar-browser-history.js';
import type { IpcMain } from 'electron';

declare const invoke: BrowserHistoryInvoke;
declare const bridge: BrowserHistoryBridge;
declare const ipcMain: IpcMain;

const history = createSidebarBrowserHistory('browser/history.json', 'browser-history.json');
history.record('https://example.com/', 'Example');
registerBrowserHistory(ipcMain, event => !event.senderFrame?.parent, history);
const read: Promise<BrowserHistoryEntry[]> = bridge.browserHistory();
const removed: Promise<BrowserHistoryEntry[]> = bridge.removeBrowserHistory('https://example.com/');
invoke('official:browser-history');
invoke('official:browser-history-remove', 'https://example.com/');

// @ts-expect-error History reads take no arguments.
bridge.browserHistory('https://example.com/');
// @ts-expect-error The renderer removes by URL, not by an index.
bridge.removeBrowserHistory(0);
// @ts-expect-error Only the two browser history channels are available.
invoke('official:browser-history-delete', 'https://example.com/');
// @ts-expect-error The IPC removal channel requires a URL.
invoke('official:browser-history-remove');
// @ts-expect-error The IPC read channel must not receive payloads.
invoke('official:browser-history', {});
// @ts-expect-error The window test must return a boolean.
registerBrowserHistory(ipcMain, event => event.sender, history);
// @ts-expect-error A visit always records a title, including an empty one.
history.record('https://example.com/');
// @ts-expect-error Disk timestamps must be validated before reaching the renderer.
const malformed: BrowserHistoryEntry = { url: 'https://example.com/', title: '', visitedAt: '2026-12-24' };
