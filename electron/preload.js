/**
 * 安全桥接：渲染进程 <-> 主进程
 * contextIsolation 下通过 contextBridge 暴露有限 API
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  getAutoLaunch: () => ipcRenderer.invoke('get-auto-launch'),
  setAutoLaunch: (enabled) => ipcRenderer.invoke('set-auto-launch', enabled),
  getDataDir: () => ipcRenderer.invoke('get-data-dir'),
  openDataDir: () => ipcRenderer.invoke('open-data-dir'),
  openInboxDir: () => ipcRenderer.invoke('open-inbox-dir'),
  resetData: () => ipcRenderer.invoke('reset-data'),
});
