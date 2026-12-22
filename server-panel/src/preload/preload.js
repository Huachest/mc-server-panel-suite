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

contextBridge.exposeInMainWorld('panel', {
  platform: process.platform,
  // 状态与事件
  getState: () => invoke('panel:getState'),
  onState: (cb) => subscribe('panel:state', cb),
  onLog: (cb) => subscribe('panel:log', cb),
  onStatus: (cb) => subscribe('panel:status', cb),
  onNotify: (cb) => subscribe('panel:notify', cb),
  setActive: (id) => invoke('panel:setActive', id),
  addInstance: (patch) => invoke('panel:addInstance', patch),
  updateInstance: (id, patch) => invoke('panel:updateInstance', id, patch),
  removeInstance: (id) => invoke('panel:removeInstance', id),
  pickFolder: (defaultPath, title) => invoke('panel:pickFolder', defaultPath, title),
  pickJavaFile: (defaultPath) => invoke('panel:pickJavaFile', defaultPath),
  detectJava: (customPath, instanceId) => invoke('panel:detectJava', customPath, instanceId),

  // 服务端控制
  startInstance: (id) => invoke('panel:startInstance', id),
  acceptEula: (id) => invoke('panel:acceptEula', id),
  stopInstance: (id) => invoke('panel:stopInstance', id),
  forceStopInstance: (id) => invoke('panel:forceStopInstance', id),
  restartInstance: (id) => invoke('panel:restartInstance', id),
  sendCommand: (id, command) => invoke('panel:sendCommand', id, command),
  getLogs: (id) => invoke('panel:getLogs', id),
  clearLogs: (id) => invoke('panel:clearLogs', id),
  pingInstance: (id) => invoke('panel:pingInstance', id),
  openServerDir: (id) => invoke('panel:openServerDir', id),
  openBackupsDir: (id) => invoke('panel:openBackupsDir', id),
  openDataDir: () => invoke('panel:openDataDir'),

  // 文件
  listFiles: (id, rel) => invoke('files:list', id, rel),
  readFile: (id, rel) => invoke('files:read', id, rel),
  writeFile: (id, rel, content) => invoke('files:write', id, rel, content),
  createFolder: (id, relDir, name) => invoke('files:createFolder', id, relDir, name),
  createFile: (id, relDir, name, content) => invoke('files:createFile', id, relDir, name, content),
  renameEntry: (id, rel, newName) => invoke('files:rename', id, rel, newName),
  deleteEntry: (id, rel) => invoke('files:delete', id, rel),
  uploadFiles: (id, relDir, entries) => invoke('files:upload', id, relDir, entries),
  downloadFile: (id, rel) => invoke('files:download', id, rel),
  openFolder: (id, rel) => invoke('files:openFolder', id, rel),

  // server.properties
  getProperties: (id) => invoke('properties:get', id),
  saveProperties: (id, updates) => invoke('properties:save', id, updates),
  createDefaultProperties: (id) => invoke('properties:createDefault', id),

  // 玩家
  getPlayers: (id) => invoke('players:get', id),
  addPlayer: (id, type, input) => invoke('players:add', id, type, input),
  removePlayer: (id, type, key) => invoke('players:remove', id, type, key),

  // 备份
  listBackups: (id) => invoke('backups:list', id),
  createBackup: (id) => invoke('backups:create', id),
  restoreBackup: (id, fileName) => invoke('backups:restore', id, fileName),
  deleteBackup: (id, fileName) => invoke('backups:delete', id, fileName),
  testRemoteBackup: (id, override) => invoke('backups:testRemote', id, override),
  uploadBackupRemote: (id, fileName) => invoke('backups:uploadRemote', id, fileName),
  onUploadProgress: (cb) => subscribe('panel:uploadProgress', cb),
});
