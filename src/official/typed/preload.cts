import type { BrowserHistoryBridge, BrowserHistoryInvoke } from './sidebar-browser-history.js';
import type { IpcRendererEvent } from 'electron';
import type { RendererBridge } from './client.js';

type StreamListener = Parameters<RendererBridge['onStream']>[0];
type VoiceOrigin = Parameters<RendererBridge['openVoice']>[1];
const { contextBridge, ipcRenderer }: typeof import('electron') = require('electron');

if (process.isMainFrame) {
  const voiceMode = new URLSearchParams(window.location.hash.slice(1)).get('screenVoiceNative') === '1';
  const desktop = {
    boot: () => ipcRenderer.invoke('official:boot'),
    pickWorkspace: () => ipcRenderer.invoke('official:pick-workspace'),
    openStream: (id: string, endpoint: string, payload: unknown, hasUplink: boolean) => ipcRenderer.invoke('official:stream-open', id, endpoint, payload, hasUplink),
    nextStream: (id: string) => ipcRenderer.send('official:stream-next', id),
    sendStream: (id: string, value: unknown) => ipcRenderer.send('official:stream-send', id, value),
    endStream: (id: string) => ipcRenderer.send('official:stream-end', id),
    closeStream: (id: string) => ipcRenderer.send('official:stream-close', id),
    onStream: (listener: StreamListener) => {
      const receive = (_event: IpcRendererEvent, message: Parameters<StreamListener>[0]) => listener(message);
      ipcRenderer.on('official:stream-event', receive);
      return () => ipcRenderer.removeListener('official:stream-event', receive);
    },
  };
  if (voiceMode) {
    contextBridge.exposeInMainWorld('screenVoiceNative', {
      logoUrl: '/workpai-small.svg',
      setCompact: (compact: boolean) => ipcRenderer.send('screen-voice:set-compact', compact),
      setOperating: (active: boolean, returnFocus?: boolean, paused?: boolean) => ipcRenderer.send('screen-voice:operating', active, returnFocus === true, paused === true),
      close: () => ipcRenderer.send('screen-voice:close'),
    });
    ipcRenderer.on('screen-voice:layout', (_event, compact) => {
      window.dispatchEvent(new CustomEvent('screen-voice-layout', { detail: { compact } }));
    });
    ipcRenderer.on('screen-voice:stop', () => window.dispatchEvent(new Event('screen-voice-stop')));
    ipcRenderer.on('screen-voice:command', () => window.dispatchEvent(new Event('screen-voice-command')));
    ipcRenderer.on('screen-voice:resume', () => window.dispatchEvent(new Event('screen-voice-resume')));
    ipcRenderer.on('screen-voice:shortcuts', (_event, detail) => {
      window.dispatchEvent(new CustomEvent('screen-voice-shortcuts', { detail }));
    });
  } else {
    const preview = {
      publishDocumentPreview: (html: string, interactive?: boolean) => ipcRenderer.invoke('official:document-preview-publish', html, interactive),
      releaseDocumentPreview: (url: string) => ipcRenderer.send('official:document-preview-release', url),
      setTitlebarTheme: (dark: boolean) => ipcRenderer.send('official:titlebar-theme', dark),
    };
    contextBridge.exposeInMainWorld('dshDesktop', {
      protocolVersion: 1,
      browser: {
        acquire: (workspace: string) => ipcRenderer.invoke('official:browser-acquire', workspace),
        release: (lease: string) => ipcRenderer.invoke('official:browser-release', lease),
        onOpenRequested(lease: string, listener: (url: string) => void) {
          const receive = (_event: IpcRendererEvent, request: {lease: string; url: string}) => {
            if (request.lease === lease) listener(request.url);
          };
          ipcRenderer.on('official:browser-open-requested', receive);
          return () => ipcRenderer.removeListener('official:browser-open-requested', receive);
        },
      },
    });
    const commands = {
      ...(process.platform === 'win32' && {
        conversationView(id: string | null, removed: readonly string[] = []) {
          // A whole workspace can disappear in one list update.
          for (let start = 0; start === 0 || start < removed.length; start += 512) {
            ipcRenderer.send('official:conversation-view', id, removed.slice(start, start + 512));
          }
        },
      }),
      openWorkspaceFolder: (workspaceId: string) => ipcRenderer.invoke('official:open-workspace-folder', workspaceId),
      openKnowledgeFolder: (library: string, kind: string, id: string | null) => ipcRenderer.invoke('official:open-knowledge-folder', library, kind, id),
      skillFile: (id: string, action: 'open' | 'reveal', revision?: string) =>
        ipcRenderer.invoke('official:skill-file', id, action, revision),
      settings: (action: string, arg?: unknown, value?: unknown) => ipcRenderer.invoke('official:desktop-settings', action, arg, value),
      openVoice: (sessionId: string, source?: VoiceOrigin) => ipcRenderer.invoke('official:voice-open', sessionId, source),
      browserControlResult: (id: string, result: unknown) => ipcRenderer.send('official:browser-control-result', id, result),
    };
    const onHostRestarted = (listener: () => void) => {
      const receive = () => listener();
      ipcRenderer.on('official:host-restarted', receive);
      return () => ipcRenderer.removeListener('official:host-restarted', receive);
    };
    // The user can click a notification before the workspace list is ready.
    let openConversation: ((id: string) => void) | undefined;
    let pendingConversation: string | undefined;
    ipcRenderer.on('official:open-conversation', (_event, id: unknown) => {
      if (typeof id !== 'string' || !id) return;
      if (openConversation) openConversation(id);
      else pendingConversation = id;
    });
    const onOpenConversation = (listener: (id: string) => void) => {
      openConversation = listener;
      if (pendingConversation) {
        const id = pendingConversation;
        pendingConversation = undefined;
        listener(id);
      }
      return () => { if (openConversation === listener) openConversation = undefined; };
    };
    ipcRenderer.on('official:update-available', () => {
      window.dispatchEvent(new Event('workpai-update-changed'));
    });
    const onMarinaVoice = (listener: (foreground: boolean) => void) => {
      const receive = (_event: IpcRendererEvent, foreground: boolean) => listener(foreground);
      ipcRenderer.on('official:marina-voice', receive);
      return () => ipcRenderer.removeListener('official:marina-voice', receive);
    };
    const historyIpc: { invoke: BrowserHistoryInvoke } = ipcRenderer;
    const historyBridge: BrowserHistoryBridge = {
      browserHistory: () => historyIpc.invoke('official:browser-history'),
      removeBrowserHistory: url => historyIpc.invoke('official:browser-history-remove', url),
    };
    const onBrowserControl = (listener: (request: unknown) => void) => {
      const receive = (_event: IpcRendererEvent, request: unknown) => listener(request);
      ipcRenderer.on('official:browser-control', receive);
      return () => ipcRenderer.removeListener('official:browser-control', receive);
    };
    const onVoiceSession = (listener: (sessionId: string | null) => void) => {
      let pendingSnapshot = true;
      const receive = (_event: IpcRendererEvent, sessionId: string | null) => {
        pendingSnapshot = false;
        listener(sessionId);
      };
      ipcRenderer.on('official:voice-state', receive);
      void ipcRenderer.invoke('official:voice-session').then(sessionId => {
        if (pendingSnapshot) listener(sessionId);
      }).catch(() => {});
      return () => {
        pendingSnapshot = false;
        ipcRenderer.removeListener('official:voice-state', receive);
      };
    };
    Object.assign(desktop, preview, commands, historyBridge, {
      onHostRestarted, onOpenConversation, onMarinaVoice, onBrowserControl, onVoiceSession,
    }) satisfies RendererBridge;
  }
  contextBridge.exposeInMainWorld('officialDesktop', desktop);
}
