'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, ...args) {
  return ipcRenderer.invoke(channel, ...args);
}

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('receiver', {
  platform: process.platform,
  getState: () => invoke('receiver:getState'),
  saveConfig: (patch) => invoke('receiver:saveConfig', patch),
  startServer: () => invoke('receiver:start'),
  stopServer: () => invoke('receiver:stop'),
  pickFolder: (defaultPath) => invoke('receiver:pickFolder', defaultPath),
  openSaveDir: () => invoke('receiver:openSaveDir'),
  openInstanceDir: (instance) => invoke('receiver:openInstanceDir', instance),
  deleteBackup: (instance, file) => invoke('receiver:deleteBackup', instance, file),
  copy: (text) => invoke('receiver:copy', text),
  onState: (cb) => subscribe('receiver:state', cb),
  onLog: (cb) => subscribe('receiver:log', cb),
});
