'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, clipboard } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const { ReceiverConfigStore } = require('./config');
const { BackupReceiver, listReceived, sanitizeSegment, sanitizeFileName } = require('./receiver-server');

const APP_VERSION = require('../../package.json').version;

const dataDir = process.env.MCBACKUPRECEIVER_DATA_DIR
  ? path.resolve(process.env.MCBACKUPRECEIVER_DATA_DIR)
  : path.join(app.getPath('appData'), 'mc-backup-receiver');

app.setName('MC-Backup-Receiver');
app.setPath('userData', dataDir);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

if (process.env.MCBACKUPRECEIVER_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', String(process.env.MCBACKUPRECEIVER_DEBUG_PORT));
}

let mainWindow = null;
let configStore = null;
let receiver = null;
let allowQuit = false;
let quitting = false;
let pushTimer = null;
const logs = [];

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function lanUrls(port) {
  const urls = [];
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const item of list || []) {
        if (item && item.family === 'IPv4' && !item.internal) urls.push(`http://${item.address}:${port}`);
      }
    }
  } catch (_) {
    // 忽略网卡读取失败
  }
  return [...new Set(urls)];
}

function pushLog(entry) {
  logs.push(entry);
  if (logs.length > 200) logs.splice(0, logs.length - 200);
  send('receiver:log', entry);
}

async function buildState() {
  const cfg = configStore.get();
  const status = receiver.getStatus();
  let backups = [];
  try {
    backups = await listReceived(cfg.saveDir);
  } catch (_) {
    backups = [];
  }
  const port = status.port || cfg.port;
  return {
    config: cfg,
    server: {
      running: status.running,
      port,
      error: status.error,
      urls: lanUrls(port),
      local: `http://127.0.0.1:${port}`,
    },
    backups,
    stats: {
      count: backups.length,
      totalBytes: backups.reduce((sum, b) => sum + (Number(b.size) || 0), 0),
    },
    app: {
      version: APP_VERSION,
      dataDir,
      hostname: os.hostname(),
      platform: process.platform,
    },
  };
}

async function pushState() {
  if (!configStore || !receiver) return null;
  const state = await buildState();
  send('receiver:state', state);
  return state;
}

function schedulePush() {
  if (!configStore || !receiver) return;
  if (pushTimer) return;
  pushTimer = setTimeout(() => {
    pushTimer = null;
    pushState().catch(() => {});
  }, 80);
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (error) {
      return {
        ok: false,
        error: { message: error && error.message ? error.message : String(error), code: (error && error.code) || null },
      };
    }
  });
}

function registerIpc() {
  handle('receiver:getState', () => buildState());

  handle('receiver:saveConfig', async (patch) => {
    const current = configStore.get();
    const validated = configStore.validatePatch(patch || {});
    const needRestart =
      (Object.prototype.hasOwnProperty.call(validated, 'port') && validated.port !== current.port) ||
      (Object.prototype.hasOwnProperty.call(validated, 'token') && validated.token !== current.token) ||
      (Object.prototype.hasOwnProperty.call(validated, 'saveDir') && validated.saveDir !== current.saveDir);
    const wasRunning = receiver.isRunning();
    await configStore.update(patch || {});
    const next = configStore.get();
    pushLog({ level: 'info', message: `设置已保存：端口 ${next.port}，保存目录 ${next.saveDir}${needRestart ? '（重新启动接收服务）' : ''}`, at: new Date().toISOString() });
    if (needRestart || (wasRunning && !receiver.isRunning())) {
      await receiver.stop();
      await receiver.start();
    }
    return pushState();
  });

  handle('receiver:start', async () => {
    await receiver.start();
    return pushState();
  });

  handle('receiver:stop', async () => {
    await receiver.stop();
    return pushState();
  });

  handle('receiver:pickFolder', async (defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择备份保存目录',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      buttonLabel: '选择此文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  handle('receiver:openSaveDir', async () => {
    const dir = configStore.get().saveDir;
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    const err = await shell.openPath(dir);
    if (err) throw new Error(`无法打开文件夹：${err}`);
    return true;
  });

  handle('receiver:openInstanceDir', async (instance) => {
    const safe = sanitizeSegment(instance);
    const dir = path.join(configStore.get().saveDir, safe);
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    const err = await shell.openPath(dir);
    if (err) throw new Error(`无法打开文件夹：${err}`);
    return true;
  });

  handle('receiver:deleteBackup', async (instance, file) => {
    const saveDir = path.resolve(configStore.get().saveDir);
    const safeInstance = sanitizeSegment(instance);
    const safeFile = sanitizeFileName(file);
    if (!safeFile) throw new Error('无效的备份文件名。');
    const full = path.join(saveDir, safeInstance, safeFile);
    if (path.dirname(full) !== path.join(saveDir, safeInstance)) throw new Error('路径不合法。');
    if (!fs.existsSync(full)) throw new Error('备份文件不存在（可能已被删除）。');
    try {
      await shell.trashItem(full);
    } catch (_) {
      await fsp.rm(full, { force: true });
    }
    await fsp.rm(`${full}.meta.json`, { force: true }).catch(() => {});
    pushLog({ level: 'warn', message: `已删除备份：${safeInstance}/${safeFile}（移入回收站）`, at: new Date().toISOString() });
    await pushState();
    return true;
  });

  handle('receiver:copy', async (text) => {
    clipboard.writeText(String(text == null ? '' : text));
    return true;
  });
}

function createWindow() {
  const isWin = process.platform === 'win32';
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 780,
    minWidth: 960,
    minHeight: 660,
    backgroundColor: '#f4f7fa',
    title: 'MC 备份接收端',
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: isWin ? 'hidden' : 'default',
    titleBarOverlay: isWin ? { color: '#ffffff', symbolColor: '#334155', height: 52 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) event.preventDefault();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  if (!gotLock) return;
  await fsp.mkdir(dataDir, { recursive: true });
  const documentsDir = app.getPath('documents');
  configStore = new ReceiverConfigStore({ dataDir, documentsDir, file: path.join(dataDir, 'config.json') });
  await configStore.load();
  receiver = new BackupReceiver({
    getConfig: () => configStore.get(),
    version: APP_VERSION,
    onLog: (entry) => pushLog(entry),
    onReceived: () => schedulePush(),
    onChange: () => schedulePush(),
  });
  registerIpc();
  createWindow();
  await receiver.start();
  schedulePush();
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('before-quit', (event) => {
  if (allowQuit || !receiver) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  receiver
    .stop()
    .catch(() => {})
    .finally(() => {
      allowQuit = true;
      app.quit();
    });
});
