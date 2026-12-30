import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('dbStudio', {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('call', method, args),
  onCommand: (f: (name: string) => void) => { ipcRenderer.on('command', (_e, name: string) => f(name)); },
});
