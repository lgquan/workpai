const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workpai', {
  load: () => ipcRenderer.invoke('workpai:load'),
  saveSettings: (settings) => ipcRenderer.invoke('workpai:settings', settings),
  pickWorkspace: () => ipcRenderer.invoke('workpai:workspace'),
  send: (request) => ipcRenderer.invoke('workpai:send', request),
  openLink: (href) => ipcRenderer.invoke('workpai:open-link', href),
  onReply: (listener) => {
    const receive = (_event, chunk) => listener(chunk);
    ipcRenderer.on('workpai:reply', receive);
    return () => ipcRenderer.removeListener('workpai:reply', receive);
  },
});
