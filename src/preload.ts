import { contextBridge, ipcRenderer } from 'electron';
import type { Desktop } from './protocol';

const desktop: Desktop = {
  open: () => ipcRenderer.invoke('open'),
  takeFiles: () => ipcRenderer.invoke('takeFiles'),
  onFilesAvailable: listener => { ipcRenderer.on('files-available', () => listener()); },
  save: (source, as) => ipcRenderer.invoke('save', source, as),
  directory: () => ipcRenderer.invoke('directory'),
  hdl: (sources, options, lint) => ipcRenderer.invoke('hdl', sources, options, lint),
};
contextBridge.exposeInMainWorld('desktop', desktop);
