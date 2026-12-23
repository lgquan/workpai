const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame) {
  const voiceMode = new URLSearchParams(window.location.hash.slice(1)).get('screenVoiceNative') === '1';
  const desktop = {
    boot: () => ipcRenderer.invoke('official:boot'),
    pickWorkspace: () => ipcRenderer.invoke('official:pick-workspace'),
    openStream: (id, endpoint, payload, hasUplink) => ipcRenderer.invoke('official:stream-open', id, endpoint, payload, hasUplink),
    nextStream: id => ipcRenderer.send('official:stream-next', id),
    sendStream: (id, value) => ipcRenderer.send('official:stream-send', id, value),
    endStream: id => ipcRenderer.send('official:stream-end', id),
    closeStream: id => ipcRenderer.send('official:stream-close', id),
    onStream: listener => {
      const receive = (_event, message) => listener(message);
      ipcRenderer.on('official:stream-event', receive);
      return () => ipcRenderer.removeListener('official:stream-event', receive);
    },
  };
  if (voiceMode) {
    contextBridge.exposeInMainWorld('screenVoiceNative', {
      logoUrl: '/workpai-small.svg',
      setCompact: compact => ipcRenderer.send('screen-voice:set-compact', compact),
      setOperating: (active, returnFocus, paused) => ipcRenderer.send('screen-voice:operating', active, returnFocus === true, paused === true),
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
    desktop.publishDocumentPreview = (html, interactive) => ipcRenderer.invoke('official:document-preview-publish', html, interactive);
    desktop.releaseDocumentPreview = url => ipcRenderer.send('official:document-preview-release', url);
    desktop.setTitlebarTheme = dark => ipcRenderer.send('official:titlebar-theme', dark);
    contextBridge.exposeInMainWorld('dshDesktop', {
      protocolVersion: 1,
      browser: {
        acquire: workspace => ipcRenderer.invoke('official:browser-acquire', workspace),
        release: lease => ipcRenderer.invoke('official:browser-release', lease),
        onOpenRequested(lease, listener) {
          const receive = (_event, request) => { if (request.lease === lease) listener(request.url); };
          ipcRenderer.on('official:browser-open-requested', receive);
          return () => ipcRenderer.removeListener('official:browser-open-requested', receive);
        },
      },
    });
    desktop.openWorkspaceFolder = workspaceId => ipcRenderer.invoke('official:open-workspace-folder', workspaceId);
    desktop.openKnowledgeFolder = (library, kind, id) => ipcRenderer.invoke('official:open-knowledge-folder', library, kind, id);
    desktop.skillFile = (id, action) => ipcRenderer.invoke('official:skill-file', id, action);
    desktop.settings = (action, arg, value) => ipcRenderer.invoke('official:desktop-settings', action, arg, value);
    desktop.onHostRestarted = listener => {
      const receive = () => listener();
      ipcRenderer.on('official:host-restarted', receive);
      return () => ipcRenderer.removeListener('official:host-restarted', receive);
    };
    ipcRenderer.on('official:update-available', () => {
      window.dispatchEvent(new Event('workpai-update-changed'));
    });
    desktop.openVoice = (sessionId, source) => ipcRenderer.invoke('official:voice-open', sessionId, source);
    desktop.onMarinaVoice = listener => {
      const receive = (_event, foreground) => listener(foreground);
      ipcRenderer.on('official:marina-voice', receive);
      return () => ipcRenderer.removeListener('official:marina-voice', receive);
    };
    desktop.browserHistory = () => ipcRenderer.invoke('official:browser-history');
    desktop.removeBrowserHistory = url => ipcRenderer.invoke('official:browser-history-remove', url);
    desktop.onBrowserControl = listener => {
      const receive = (_event, request) => listener(request);
      ipcRenderer.on('official:browser-control', receive);
      return () => ipcRenderer.removeListener('official:browser-control', receive);
    };
    desktop.browserControlResult = (id, result) => ipcRenderer.send('official:browser-control-result', id, result);
    desktop.onVoiceSession = listener => {
      let pendingSnapshot = true;
      const receive = (_event, sessionId) => {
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
  }
  contextBridge.exposeInMainWorld('officialDesktop', desktop);
}
