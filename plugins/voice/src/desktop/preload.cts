const { contextBridge, ipcRenderer }: typeof import('electron') = require('electron');

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('screenVoiceNative', {
    setCompact(compact: boolean) {
      if (typeof compact === 'boolean') ipcRenderer.send('screen-voice:set-compact', compact);
    },
    close() {
      ipcRenderer.send('screen-voice:close');
    },
  } satisfies NonNullable<Window['screenVoiceNative']>);

  ipcRenderer.on('screen-voice:layout', (_event, compact: boolean) => {
    window.dispatchEvent(new CustomEvent('screen-voice-layout', { detail: { compact } }));
  });
}
