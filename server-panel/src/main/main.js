'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');

const { ConfigStore, defaultRemoteBackup } = require('./config');
const { listJava, resolveJava, preferredJavaMajor } = require('./java');
const { resolveLaunch } = require('./launch');
const filesMod = require('./files');
const playersMod = require('./players');
const propsMod = require('./properties');
const backupMod = require('./backup');
const remoteUpload = require('./remote-upload');
const { PanelManager } = require('./server-manager');

const APP_VERSION = require('../../package.json').version;

const dataDir = process.env.MCSERVERPANEL_DATA_DIR
  ? path.resolve(process.env.MCSERVERPANEL_DATA_DIR)
  : path.join(app.getPath('appData'), 'mc-server-panel');

app.setName('MC-Server-Panel');
app.setPath('userData', dataDir);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

if (process.env.MCSERVERPANEL_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', String(process.env.MCSERVERPANEL_DEBUG_PORT));
}

let mainWindow = null;
let configStore = null;
let manager = null;
let schedulerTimer = null;
let allowClose = false;
let shuttingDown = false;
const backupBusy = new Map();
const uploadBusy = new Map();
const schedulerBusy = new Set();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function notify(type, message, instId = null) {
  send('panel:notify', { type, message, instId });
}

function getInstance(id) {
  const inst = configStore.find(id);
  if (!inst) {
    const err = new Error('实例不存在（可能已被删除）。');
    err.code = 'NO_INSTANCE';
    throw err;
  }
  return inst;
}

async function buildState() {
  const cfg = configStore.get();
  return {
    activeId: cfg.activeId,
    instances: cfg.instances.map((inst) => ({
      ...inst,
      status: manager.getStatus(inst.id),
    })),
    app: {
      version: APP_VERSION,
      dataDir,
      platform: process.platform,
      hostname: os.hostname(),
    },
  };
}

async function pushState() {
  const state = await buildState();
  send('panel:state', state);
  return state;
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

async function startInstanceInternal(inst) {
  if (!fs.existsSync(inst.dir)) {
    const err = new Error(`服务端文件夹不存在：${inst.dir}`);
    err.code = 'NO_SERVER_DIR';
    throw err;
  }
  const launchInfo = resolveLaunch({ serverDir: inst.dir, launchMode: inst.launchMode, jarName: inst.jarName });
  const javaInfo = resolveJava({ javaExe: inst.javaExe, appDataDir: app.getPath('appData'), preferredMajor: preferredJavaMajor(launchInfo) });
  let eulaOk = false;
  try {
    eulaOk = /^\s*eula\s*=\s*true\s*$/im.test(await fsp.readFile(path.join(inst.dir, 'eula.txt'), 'utf8'));
  } catch (_) {
    eulaOk = false;
  }
  if (!eulaOk) {
    const err = new Error('尚未同意 Minecraft EULA：需要服务端文件夹中的 eula.txt 包含 eula=true。');
    err.code = 'EULA';
    throw err;
  }
  return manager.start(inst.id, { instance: inst, javaInfo, launchInfo });
}

async function startInstanceById(id) {
  const inst = getInstance(id);
  try {
    return await startInstanceInternal(inst);
  } catch (error) {
    if (error.code !== 'EULA' && error.code !== 'NO_INSTANCE') {
      manager.log(id, 'panel', 'error', `启动失败：${error.message}`);
    }
    throw error;
  }
}

async function createBackupCore(inst, reason, note = '') {
  if (backupBusy.get(inst.id)) {
    const err = new Error('该实例正在备份中，请稍候再试。');
    err.code = 'BACKUP_BUSY';
    throw err;
  }
  backupBusy.set(inst.id, true);
  const running = manager.isRunning(inst.id);
  try {
    if (running) {
      manager.writeRaw(inst.id, 'save-off');
      manager.writeRaw(inst.id, 'save-all');
      await sleep(1200);
    }
    const res = await backupMod.createBackup({
      serverDir: inst.dir,
      dataDir,
      instanceId: inst.id,
      reason,
      keep: inst.backupKeep,
      name: inst.name,
      note,
    });
    return res;
  } finally {
    if (running && manager.isRunning(inst.id)) manager.writeRaw(inst.id, 'save-on');
    backupBusy.delete(inst.id);
  }
}

function remoteConfigOf(inst, override) {
  const saved = { ...defaultRemoteBackup(), ...((inst && inst.remoteBackup) || {}) };
  const src = override && typeof override === 'object' ? { ...saved, ...override } : saved;
  return {
    url: String(src.url == null ? '' : src.url).trim().replace(/\/+$/, ''),
    token: String(src.token == null ? '' : src.token).trim(),
    autoUpload: Boolean(src.autoUpload),
    label: String(src.label == null ? '' : src.label).trim(),
  };
}

/**
 * 上传指定备份到远端接收端。
 * 手动触发（auto=false）只写控制台日志并抛出错误，由界面弹提示；自动触发时额外发系统通知。
 */
async function uploadBackupToRemote(inst, backup, { auto = false } = {}) {
  const rc = remoteConfigOf(inst);
  if (!rc.url) throw new Error('尚未配置接收端地址：请在「备份 → 远程备份上传」中填写并保存。');
  if (!rc.token) throw new Error('尚未填写接收端密钥：请在「备份 → 远程备份上传」中填写并保存。');
  if (uploadBusy.has(inst.id)) throw new Error('该实例正在上传备份，请等待当前上传完成。');
  const fileName = path.basename(String(backup.file || ''));
  const filePath = path.join(backupMod.backupDir(dataDir, inst.id), fileName);
  const label = rc.label || inst.name;
  uploadBusy.set(inst.id, fileName);
  let lastPercent = -1;
  let lastEmitAt = 0;
  const emit = (phase, sent, total, extra = {}) => {
    const percent = phase === 'hash' ? null : total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
    send('panel:uploadProgress', { instId: inst.id, file: fileName, phase, sent, total, percent, ...extra });
  };
  emit('hash', 0, Number(backup.size) || 0);
  manager.log(
    inst.id,
    'panel',
    'info',
    `开始上传备份到远端接收端（${rc.url}）：${fileName}（${((Number(backup.size) || 0) / 1048576).toFixed(2)} MB）${auto ? '（自动）' : ''}…`
  );
  try {
    const res = await remoteUpload.uploadBackup({
      url: rc.url,
      token: rc.token,
      filePath,
      fileName,
      label,
      onProgress: (p) => {
        if (p.phase === 'upload') {
          const percent = p.total > 0 ? Math.min(100, Math.round((p.sent / p.total) * 100)) : 0;
          const now = Date.now();
          if (percent === lastPercent && now - lastEmitAt < 200 && p.sent < p.total) return;
          lastPercent = percent;
          lastEmitAt = now;
          emit('upload', p.sent, p.total);
        } else if (p.phase === 'hash') {
          emit('hash', p.sent, p.total);
        }
      },
    });
    manager.log(
      inst.id,
      'panel',
      'success',
      res.duplicate
        ? `远端接收端已有相同备份（${res.file}，${(res.size / 1048576).toFixed(2)} MB），无需重复上传。`
        : `备份已上传到远端接收端：${res.file}（${(res.size / 1048576).toFixed(2)} MB，耗时 ${(res.durationMs / 1000).toFixed(1)} 秒，存放于「${res.instance}」）`
    );
    if (auto) notify('success', res.duplicate ? `远端已有相同备份：${res.file}` : `备份已自动上传到接收端：${res.file}`, inst.id);
    emit('done', res.size, res.size, { duplicate: res.duplicate });
    return res;
  } catch (error) {
    manager.log(inst.id, 'panel', 'error', `上传备份到远端失败（${fileName}）：${error.message}`);
    if (auto) notify('error', `自动上传备份失败：${error.message}`, inst.id);
    emit('error', 0, Number(backup.size) || 0, { error: error.message });
    throw error;
  } finally {
    uploadBusy.delete(inst.id);
  }
}

/** 备份完成后按实例配置自动上传（未开启 / 未配置则跳过）。 */
function maybeAutoUpload(inst, backup) {
  const rc = remoteConfigOf(inst);
  if (!rc.autoUpload || !rc.url || !rc.token) return Promise.resolve(null);
  return uploadBackupToRemote(inst, backup, { auto: true }).catch(() => null);
}

async function handleManagerExit(info) {
  const inst = configStore.find(info.instId);
  if (!inst) return;
  if (!info.hadStarted) return;
  if (info.prevStatus === 'starting' && !info.expectedReason) return; // 启动失败不自动备份
  if (!inst.autoBackupOnStop) return;
  let reason = 'crash';
  if (info.expectedReason === 'stop' || info.expectedReason === 'restart' || info.expectedReason === 'quit') reason = 'shutdown';
  else if (info.expectedReason === 'forced') reason = 'forced';
  try {
    const res = await createBackupCore(inst, reason, `服务端退出（退出码 ${info.code == null ? '未知' : info.code}）后自动备份`);
    manager.log(
      info.instId,
      'panel',
      'success',
      `自动备份完成：${res.file}（${(res.size / 1048576).toFixed(2)} MB，耗时 ${(res.durationMs / 1000).toFixed(1)} 秒）`
    );
    notify('success', `自动备份完成：${res.file}`, info.instId);
    await maybeAutoUpload(inst, res);
  } catch (error) {
    manager.log(info.instId, 'panel', 'error', `自动备份失败：${error.message}`);
    notify('error', `自动备份失败：${error.message}`, info.instId);
  }
}

async function tickScheduler() {
  if (!manager || shuttingDown) return;
  const now = new Date();
  const hm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const date = stamp(now);
  const cfg = configStore.get();
  for (const inst of cfg.instances) {
    if (schedulerBusy.has(inst.id)) continue;
    const sch = inst.schedule || {};
    if (sch.backupEnabled && sch.backupTime === hm && sch.lastBackupDate !== date) {
      schedulerBusy.add(inst.id);
      configStore.updateInstance(inst.id, { schedule: { lastBackupDate: date } }).catch(() => {});
      manager.log(inst.id, 'panel', 'info', '定时任务：开始自动备份…');
      createBackupCore(inst, 'scheduled', '每日定时备份')
        .then((res) => {
          manager.log(inst.id, 'panel', 'success', `定时备份完成：${res.file}（${(res.size / 1048576).toFixed(2)} MB，耗时 ${(res.durationMs / 1000).toFixed(1)} 秒）`);
          notify('success', `定时备份完成：${res.file}`, inst.id);
          return maybeAutoUpload(inst, res);
        })
        .catch((error) => {
          manager.log(inst.id, 'panel', 'error', `定时备份失败：${error.message}`);
          notify('error', `定时备份失败：${error.message}`, inst.id);
        })
        .finally(() => schedulerBusy.delete(inst.id));
    }
    if (sch.restartEnabled && sch.restartTime === hm && sch.lastRestartDate !== date) {
      if (schedulerBusy.has(inst.id)) continue;
      configStore.updateInstance(inst.id, { schedule: { lastRestartDate: date } }).catch(() => {});
      if (!manager.isRunning(inst.id)) {
        manager.log(inst.id, 'panel', 'info', '定时任务：服务端未运行，跳过本次定时重启。');
        continue;
      }
      schedulerBusy.add(inst.id);
      manager.log(inst.id, 'panel', 'info', '定时任务：开始重启服务端（保存并停止 → 重新启动）…');
      (async () => {
        try {
          const res = await manager.stop(inst.id, inst.stopTimeoutSec);
          if (!res.ok) throw new Error('等待停止超时，已取消自动重启。');
          await sleep(1200);
          await startInstanceInternal(inst);
          notify('success', `定时重启完成：${inst.name}`, inst.id);
        } catch (error) {
          manager.log(inst.id, 'panel', 'error', `定时重启失败：${error.message}`);
          notify('error', `定时重启失败：${error.message}`, inst.id);
        } finally {
          schedulerBusy.delete(inst.id);
        }
      })();
    }
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
function handle(channel, fn) {
  ipcMain.handle(channel, async (_event, ...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (error) {
      return {
        ok: false,
        error: {
          message: error && error.message ? error.message : String(error),
          code: error && error.code ? error.code : null,
        },
      };
    }
  });
}

function registerIpc() {
  handle('panel:getState', () => buildState());
  handle('panel:setActive', async (id) => {
    await configStore.setActive(id);
    return buildState();
  });
  handle('panel:addInstance', async (patch) => {
    if (!patch || typeof patch !== 'object') throw new Error('无效的实例信息。');
    const inst = await configStore.addInstance({ name: patch.name, dir: patch.dir, javaExe: patch.javaExe, memoryMb: patch.memoryMb });
    manager.log(inst.id, 'panel', 'info', `已创建实例「${inst.name}」，服务端文件夹：${inst.dir}`);
    await pushState();
    return inst;
  });
  handle('panel:updateInstance', async (id, patch) => {
    const current = getInstance(id);
    if (manager.isActive(id)) {
      const risky = ['dir', 'javaExe', 'memoryMb', 'extraJvmArgs', 'launchMode', 'jarName'];
      const changed = risky.filter((key) => {
        if (!patch || !Object.prototype.hasOwnProperty.call(patch, key)) return false;
        if (key === 'dir') return path.resolve(String(patch[key] || '')) !== path.resolve(current.dir);
        if (key === 'memoryMb') return Number(patch[key]) !== Number(current.memoryMb);
        return String(patch[key] == null ? '' : patch[key]).trim() !== String(current[key] == null ? '' : current[key]).trim();
      });
      if (changed.length) {
        throw new Error('服务端运行中，只能修改名称、备份与定时任务设置；停止服务端后才能修改路径 / Java / 内存 / 启动方式。');
      }
    }
    const inst = await configStore.updateInstance(id, patch || {});
    await pushState();
    return inst;
  });
  handle('panel:removeInstance', async (id) => {
    if (manager.isActive(id)) throw new Error('服务端运行中，请先停止后再删除实例。');
    getInstance(id);
    await configStore.removeInstance(id);
    manager.disposeInstance(id);
    // 仅从面板移除实例配置，不删除服务端文件夹与已有本地备份文件
    await pushState();
    return true;
  });
  handle('panel:pickFolder', async (defaultPath, title) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: title || '选择服务端文件夹',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      buttonLabel: '选择此文件夹',
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  handle('panel:pickJavaFile', async (defaultPath) => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 java.exe',
      defaultPath: defaultPath && fs.existsSync(defaultPath) ? defaultPath : undefined,
      properties: ['openFile'],
      filters: [{ name: 'Java 可执行文件', extensions: ['exe'] }],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });
  handle('panel:detectJava', async (customPath, instanceId) => {
    const appDataDir = app.getPath('appData');
    const candidates = listJava({ appDataDir });
    let preferredMajor = null;
    if (instanceId) {
      try {
        const inst = getInstance(instanceId);
        const launch = resolveLaunch({ serverDir: inst.dir, launchMode: inst.launchMode, jarName: inst.jarName });
        preferredMajor = preferredJavaMajor(launch);
      } catch (_) {
        preferredMajor = null;
      }
    }
    let selected = null;
    try {
      selected = resolveJava({ javaExe: customPath ? String(customPath).trim() : '', appDataDir, preferredMajor });
    } catch (error) {
      selected = null;
    }
    return { candidates, selected, preferredMajor, path: selected ? selected.path : '' };
  });

  handle('panel:startInstance', async (id) => startInstanceById(id));
  handle('panel:acceptEula', async (id) => {
    const inst = getInstance(id);
    await fsp.writeFile(
      path.join(inst.dir, 'eula.txt'),
      '#By changing the setting below to TRUE you are indicating your agreement to our EULA (https://aka.ms/MinecraftEULA).\neula=true\n',
      'utf8'
    );
    return true;
  });
  handle('panel:stopInstance', async (id) => {
    const inst = getInstance(id);
    return manager.stop(id, inst.stopTimeoutSec);
  });
  handle('panel:forceStopInstance', async (id) => {
    getInstance(id);
    return manager.forceKill(id);
  });
  handle('panel:restartInstance', async (id) => {
    const inst = getInstance(id);
    if (!manager.isActive(id)) return startInstanceById(id);
    const res = await manager.stop(id, inst.stopTimeoutSec);
    if (!res.ok) {
      const err = new Error('服务端未能及时停止，已取消重启。');
      err.code = 'STOP_TIMEOUT';
      throw err;
    }
    await sleep(900);
    return startInstanceById(id);
  });
  handle('panel:sendCommand', async (id, command) => {
    const inst = getInstance(id);
    return manager.sendCommand(id, command, { stopTimeoutSec: inst.stopTimeoutSec });
  });
  handle('panel:getLogs', async (id) => {
    getInstance(id);
    const st = manager._state(id);
    if (!st.buffer.length) manager.loadHistory(id);
    return manager.getLogs(id);
  });
  handle('panel:clearLogs', async (id) => {
    getInstance(id);
    manager.clearLogs(id);
    return true;
  });
  handle('panel:pingInstance', async (id) => manager.ping(getInstance(id)));
  handle('panel:openServerDir', async (id) => {
    const inst = getInstance(id);
    await fsp.mkdir(inst.dir, { recursive: true }).catch(() => {});
    const err = await shell.openPath(inst.dir);
    if (err) throw new Error(`无法打开文件夹：${err}`);
    return true;
  });
  handle('panel:openBackupsDir', async (id) => {
    getInstance(id);
    const dir = backupMod.backupDir(dataDir, id);
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
    const err = await shell.openPath(dir);
    if (err) throw new Error(`无法打开文件夹：${err}`);
    return true;
  });
  handle('panel:openDataDir', async () => {
    await fsp.mkdir(dataDir, { recursive: true }).catch(() => {});
    const err = await shell.openPath(dataDir);
    if (err) throw new Error(`无法打开文件夹：${err}`);
    return true;
  });

  // ---- 文件管理 ----
  handle('files:list', async (id, rel) => filesMod.listDir(getInstance(id).dir, rel || ''));
  handle('files:read', async (id, rel) => filesMod.readFile(getInstance(id).dir, rel));
  handle('files:write', async (id, rel, content) => filesMod.writeFile(getInstance(id).dir, rel, content));
  handle('files:createFolder', async (id, relDir, name) => filesMod.createFolder(getInstance(id).dir, relDir || '', name));
  handle('files:createFile', async (id, relDir, name, content) => filesMod.createFile(getInstance(id).dir, relDir || '', name, content || ''));
  handle('files:rename', async (id, rel, newName) => filesMod.renameEntry(getInstance(id).dir, rel, newName));
  handle('files:delete', async (id, rel) => {
    if (!String(rel || '').trim()) throw new Error('不能删除服务端根目录本身。');
    const info = await filesMod.pathInfo(getInstance(id).dir, rel);
    try {
      await shell.trashItem(info.abs);
    } catch (error) {
      await fsp.rm(info.abs, { recursive: info.isDir, force: true });
    }
    return true;
  });
  handle('files:upload', async (id, relDir, entries) => {
    const inst = getInstance(id);
    if (!Array.isArray(entries) || !entries.length) throw new Error('没有选择要上传的文件。');
    const results = [];
    let total = 0;
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string') continue;
      const data = entry.data;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      total += buf.length;
      if (total > 1024 * 1024 * 1024) throw new Error('单次上传总大小不能超过 1 GB。');
      // eslint-disable-next-line no-await-in-loop
      const saved = await filesMod.saveUpload(inst.dir, relDir || '', entry.name, buf);
      results.push(saved);
    }
    return results;
  });
  handle('files:download', async (id, rel) => {
    const inst = getInstance(id);
    const info = await filesMod.pathInfo(inst.dir, rel);
    if (info.isDir) throw new Error('不能直接下载文件夹，请选择文件。');
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '保存文件',
      defaultPath: path.join(app.getPath('downloads'), path.basename(info.abs)),
    });
    if (res.canceled || !res.filePath) return null;
    await fsp.copyFile(info.abs, res.filePath);
    return res.filePath;
  });
  handle('files:openFolder', async (id, rel) => {
    const inst = getInstance(id);
    const abs = filesMod.resolveInside(inst.dir, rel || '');
    await fsp.mkdir(abs, { recursive: true }).catch(() => {});
    const err = await shell.openPath(abs);
    if (err) throw new Error(`无法打开文件夹：${err}`);
    return true;
  });

  // ---- server.properties ----
  handle('properties:get', async (id) => {
    const inst = getInstance(id);
    const file = path.join(inst.dir, 'server.properties');
    try {
      const text = await fsp.readFile(file, 'utf8');
      return { text, missing: false, map: propsMod.parseProperties(text) };
    } catch (_) {
      return { text: '', missing: true, map: {} };
    }
  });
  handle('properties:save', async (id, updates) => {
    const inst = getInstance(id);
    const file = path.join(inst.dir, 'server.properties');
    let text = '';
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch (_) {
      text = propsMod.defaultPropertiesText();
    }
    const next = propsMod.updateProperties(text, updates || {});
    await fsp.writeFile(file, next, 'utf8');
    return { text: next, map: propsMod.parseProperties(next) };
  });
  handle('properties:createDefault', async (id) => {
    const inst = getInstance(id);
    const file = path.join(inst.dir, 'server.properties');
    const text = propsMod.defaultPropertiesText();
    await fsp.writeFile(file, text, 'utf8');
    return { text, map: propsMod.parseProperties(text), missing: false };
  });

  // ---- 玩家 ----
  handle('players:get', async (id) => playersMod.getPlayers(getInstance(id).dir));
  handle('players:add', async (id, type, input) => playersMod.addPlayer(getInstance(id).dir, type, input));
  handle('players:remove', async (id, type, key) => playersMod.removePlayer(getInstance(id).dir, type, key));

  // ---- 备份 ----
  handle('backups:list', async (id) => {
    getInstance(id);
    return backupMod.listBackups({ dataDir, instanceId: id });
  });
  handle('backups:create', async (id) => {
    const inst = getInstance(id);
    manager.log(id, 'panel', 'info', '开始手动备份服务端整包…');
    const res = await createBackupCore(inst, 'manual');
    manager.log(id, 'panel', 'success', `手动备份完成：${res.file}（${(res.size / 1048576).toFixed(2)} MB，耗时 ${(res.durationMs / 1000).toFixed(1)} 秒）`);
    // 开启「自动上传」时，手动备份完成后也在后台自动上传（不阻塞备份完成提示）
    void maybeAutoUpload(inst, res);
    return res;
  });
  handle('backups:testRemote', async (id, override) => {
    const inst = getInstance(id);
    const rc = remoteConfigOf(inst, override);
    return remoteUpload.testConnection({ url: rc.url, token: rc.token });
  });
  handle('backups:uploadRemote', async (id, fileName) => {
    const inst = getInstance(id);
    const safe = path.basename(String(fileName || ''));
    if (!/^backup-.*\.zip$/i.test(safe)) throw new Error('无效的备份文件名。');
    const list = await backupMod.listBackups({ dataDir, instanceId: id });
    const found = list.find((b) => b.file === safe);
    if (!found) throw new Error('备份文件不存在（可能已被删除）。');
    return uploadBackupToRemote(inst, found, { auto: false });
  });
  handle('backups:restore', async (id, fileName) => {
    const inst = getInstance(id);
    if (manager.isActive(id)) throw new Error('请先停止服务端，再恢复备份。');
    manager.log(id, 'panel', 'warn', `正在恢复备份：${fileName}（会先自动备份当前服务端）…`);
    const res = await backupMod.restoreBackup({
      serverDir: inst.dir,
      dataDir,
      instanceId: id,
      fileName,
      keep: inst.backupKeep,
      name: inst.name,
    });
    manager.log(id, 'panel', 'success', `已恢复备份：${fileName}${res.safetyBackup ? `（恢复前备份：${res.safetyBackup.file}）` : ''}`);
    return res;
  });
  handle('backups:delete', async (id, fileName) => {
    getInstance(id);
    return backupMod.deleteBackup({ dataDir, instanceId: id, fileName });
  });
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------
function createWindow() {
  const isWin = process.platform === 'win32';
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: '#f4f7fa',
    title: 'MC 服务器控制面板',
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
  mainWindow.on('close', (event) => {
    if (allowClose) return;
    if (!manager || !manager.anyRunning()) return;
    event.preventDefault();
    if (shuttingDown) return;
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['取消', '停止服务端并退出'],
      defaultId: 0,
      cancelId: 0,
      title: '服务端仍在运行',
      message: '还有服务端正在运行。',
      detail: '关闭面板前将先停止所有运行中的服务端（等待保存，最多 20 秒）。',
    });
    if (choice === 1) {
      shuttingDown = true;
      notify('info', '正在停止所有服务端，请稍候…');
      manager
        .stopAll(20)
        .then(() => manager.close())
        .catch(() => {})
        .finally(() => {
          allowClose = true;
          app.quit();
        });
    }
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
  configStore = new ConfigStore({ dataDir, file: path.join(dataDir, 'config.json') });
  await configStore.load();
  manager = new PanelManager({ dataDir });
  manager.on('log', (payload) => send('panel:log', payload));
  manager.on('status', (payload) => send('panel:status', payload));
  manager.on('exit', (info) => {
    handleManagerExit(info).catch((error) => {
      if (manager) manager.log(info.instId, 'panel', 'error', `自动备份流程异常：${error.message}`);
    });
  });
  registerIpc();
  createWindow();
  schedulerTimer = setInterval(() => {
    tickScheduler().catch(() => {});
  }, 15000);
  setTimeout(() => tickScheduler().catch(() => {}), 3000);
});

app.on('window-all-closed', () => {
  if (schedulerTimer) clearInterval(schedulerTimer);
  app.quit();
});

app.on('before-quit', (event) => {
  if (!allowClose && manager && manager.anyRunning() && !shuttingDown) {
    event.preventDefault();
    shuttingDown = true;
    notify('info', '正在停止所有服务端，请稍候…');
    manager
      .stopAll(20)
      .then(() => manager.close())
      .catch(() => {})
      .finally(() => {
        allowClose = true;
        app.quit();
      });
  }
});
