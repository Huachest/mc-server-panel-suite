'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const archiver = require('archiver');
const extractZip = require('extract-zip');

const SKIP_TOP = new Set(['logs', 'crash-reports', '.mcsync-bundled.json', '.stfolder', '.stversions']);
const REASON_LABELS = {
  manual: '手动',
  shutdown: '关服自动',
  scheduled: '定时',
  crash: '异常退出',
  forced: '强制结束',
  'pre-restore': '恢复前保护',
};

function backupDir(dataDir, instanceId) {
  return path.join(dataDir, 'backups', instanceId);
}

function timestampName(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function sanitizeReason(reason) {
  return String(reason || 'manual').toLowerCase().replace(/[^a-z-]/g, '') || 'manual';
}

async function uniqueBackupPath(dir, reason) {
  const safe = sanitizeReason(reason);
  for (let i = 0; i < 50; i++) {
    const name = `backup-${timestampName()}-${safe}${i ? `-${i}` : ''}.zip`;
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) return full;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return path.join(dir, `backup-${Date.now()}-${safe}.zip`);
}

/**
 * 生成整包备份 zip（服务端根目录除 logs / crash-reports 外的全部文件）。
 * @returns {Promise<{file:string, path:string, size:number, createdAt:string, reason:string}>}
 */
async function createBackup({ serverDir, dataDir, instanceId, reason = 'manual', keep = 5, name = '', note = '' }) {
  const root = path.resolve(serverDir);
  let stat;
  try {
    stat = await fsp.stat(root);
  } catch (_) {
    throw new Error(`服务端文件夹不存在：${root}`);
  }
  if (!stat.isDirectory()) throw new Error(`服务端路径不是文件夹：${root}`);
  const entries = await fsp.readdir(root);
  if (!entries.length) throw new Error('服务端文件夹为空，无需备份。');

  const dir = backupDir(dataDir, instanceId);
  await fsp.mkdir(dir, { recursive: true });
  const target = await uniqueBackupPath(dir, reason);
  const fileName = path.basename(target);
  const started = Date.now();
  const info = {
    schema: 1,
    createdAt: new Date().toISOString(),
    reason: sanitizeReason(reason),
    instanceName: name,
    note,
    sourceDir: root,
  };

  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(target);
    const archive = archiver('zip', { zlib: { level: 5 } });
    let done = false;
    const fail = (err) => {
      if (done) return;
      done = true;
      try {
        archive.abort();
      } catch (_) {
        // 忽略
      }
      output.destroy();
      fsp.rm(target, { force: true }).catch(() => {});
      reject(err);
    };
    output.on('close', () => {
      if (done) return;
      done = true;
      resolve();
    });
    output.on('error', fail);
    archive.on('error', fail);
    archive.on('warning', (err) => {
      if (err && err.code !== 'ENOENT') fail(err);
    });
    archive.pipe(output);
    archive.glob('**/*', {
      cwd: root,
      dot: true,
      follow: false,
      ignore: [...SKIP_TOP].map((n) => `${n}/**`),
    });
    archive.append(`${JSON.stringify({ ...info, fileName }, null, 2)}\n`, { name: 'panel-backup-info.json' });
    archive.finalize().catch(fail);
  });

  const zstat = await fsp.stat(target);
  const result = {
    file: fileName,
    path: target,
    size: zstat.size,
    createdAt: info.createdAt,
    reason: info.reason,
    durationMs: Date.now() - started,
  };
  await pruneBackups({ dataDir, instanceId, keep });
  return result;
}

async function listBackups({ dataDir, instanceId }) {
  const dir = backupDir(dataDir, instanceId);
  let names = [];
  try {
    names = await fsp.readdir(dir);
  } catch (_) {
    return [];
  }
  const items = [];
  for (const name of names) {
    if (!/^backup-.*\.zip$/i.test(name)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const st = await fsp.stat(path.join(dir, name));
      if (!st.isFile()) continue;
      const m = /^backup-(\d{8})-(\d{6})(?:-\d+)?-(.+)\.zip$/i.exec(name);
      const reason = m ? sanitizeReason(m[3]) : 'manual';
      let createdAt = st.mtime.toISOString();
      if (m) {
        const iso = `${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4, 6)}`;
        const parsed = new Date(iso);
        if (!Number.isNaN(parsed.getTime())) createdAt = parsed.toISOString();
      }
      items.push({
        file: name,
        size: st.size,
        mtime: st.mtime.toISOString(),
        createdAt,
        reason,
        reasonLabel: REASON_LABELS[reason] || reason,
      });
    } catch (_) {
      // 忽略
    }
  }
  items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return items;
}

async function pruneBackups({ dataDir, instanceId, keep = 5 }) {
  const items = await listBackups({ dataDir, instanceId });
  const remove = items.slice(Math.max(1, Number(keep) || 5));
  for (const item of remove) {
    // eslint-disable-next-line no-await-in-loop
    await fsp.rm(path.join(backupDir(dataDir, instanceId), item.file), { force: true }).catch(() => {});
  }
  return remove.length;
}

async function deleteBackup({ dataDir, instanceId, fileName }) {
  const safe = path.basename(String(fileName || ''));
  if (!/^backup-.*\.zip$/i.test(safe)) throw new Error('无效的备份文件名。');
  const target = path.join(backupDir(dataDir, instanceId), safe);
  if (!fs.existsSync(target)) throw new Error('备份文件不存在（可能已被删除）。');
  await fsp.rm(target, { force: true });
  return true;
}

/**
 * 恢复备份：要求服务端已停止；先做一次 pre-restore 保护备份，再清空服务端目录并解压备份。
 * @returns {Promise<{restored:string, safetyBackup:object}>}
 */
async function restoreBackup({ serverDir, dataDir, instanceId, fileName, keep = 5, name = '' }) {
  const safe = path.basename(String(fileName || ''));
  if (!/^backup-.*\.zip$/i.test(safe)) throw new Error('无效的备份文件名。');
  const source = path.join(backupDir(dataDir, instanceId), safe);
  if (!fs.existsSync(source)) throw new Error('备份文件不存在（可能已被删除）。');
  const root = path.resolve(serverDir);
  await fsp.mkdir(root, { recursive: true });

  // 1) 保护当前状态
  let safetyBackup = null;
  try {
    const entries = await fsp.readdir(root);
    if (entries.length) {
      safetyBackup = await createBackup({
        serverDir: root,
        dataDir,
        instanceId,
        reason: 'pre-restore',
        keep: Math.max(Number(keep) || 5, 1) + 1,
        name,
        note: `恢复备份 ${safe} 前的自动保护备份`,
      });
    }
  } catch (error) {
    throw new Error(`恢复前备份当前服务端失败，已中止恢复：${error.message}`);
  }

  // 2) 清空目录并解压
  const entries = await fsp.readdir(root);
  for (const entry of entries) {
    // eslint-disable-next-line no-await-in-loop
    await fsp.rm(path.join(root, entry), { recursive: true, force: true });
  }
  await extractZip(source, { dir: root });
  await fsp.rm(path.join(root, 'panel-backup-info.json'), { force: true }).catch(() => {});
  return { restored: safe, safetyBackup };
}

module.exports = {
  backupDir,
  createBackup,
  listBackups,
  pruneBackups,
  deleteBackup,
  restoreBackup,
  REASON_LABELS,
};
