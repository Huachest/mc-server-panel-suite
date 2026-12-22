'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

class ConfigError extends Error {
  constructor(message, code = 'CONFIG') {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
  }
}

const LIMITS = {
  nameMax: 40,
  memoryMin: 256,
  memoryMax: 262144,
  backupKeepMin: 1,
  backupKeepMax: 50,
  stopTimeoutMin: 10,
  stopTimeoutMax: 3600,
};

function defaultSchedule() {
  return {
    backupEnabled: false,
    backupTime: '04:00',
    restartEnabled: false,
    restartTime: '04:30',
    lastBackupDate: '',
    lastRestartDate: '',
  };
}

function defaultRemoteBackup() {
  return {
    url: '',
    token: '',
    autoUpload: false,
    label: '',
  };
}

function defaultInstance(patch = {}) {
  const now = new Date().toISOString();
  return {
    id: patch.id || crypto.randomUUID(),
    name: patch.name || '我的服务端',
    dir: patch.dir || '',
    javaExe: '',
    memoryMb: 4096,
    extraJvmArgs: '',
    launchMode: 'auto',
    jarName: '',
    autoBackupOnStop: true,
    backupKeep: 5,
    stopTimeoutSec: 120,
    remoteBackup: defaultRemoteBackup(),
    schedule: defaultSchedule(),
    createdAt: now,
    updatedAt: now,
  };
}

function isFilesystemRoot(dir) {
  const resolved = path.resolve(dir);
  return path.dirname(resolved) === resolved;
}

function normalizeDir(input) {
  if (typeof input !== 'string' || !input.trim()) throw new ConfigError('服务端文件夹不能为空。');
  const resolved = path.resolve(input.trim());
  if (isFilesystemRoot(resolved)) throw new ConfigError('不能直接使用磁盘根目录作为服务端文件夹，请选择单独的子文件夹。');
  return resolved;
}

function validateTime(value, label) {
  const text = String(value || '').trim();
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) throw new ConfigError(`${label}格式应为 HH:MM（例如 04:30）。`);
  return text;
}

function validateInstancePatch(patch, { partial = true, base = null } = {}) {
  const src = patch && typeof patch === 'object' ? patch : {};
  const out = {};
  const has = (key) => Object.prototype.hasOwnProperty.call(src, key);

  if (!partial || has('name')) {
    const name = String(src.name == null ? '' : src.name).trim();
    if (!name) throw new ConfigError('实例名称不能为空。');
    if (name.length > LIMITS.nameMax) throw new ConfigError(`实例名称最多 ${LIMITS.nameMax} 个字符。`);
    if (/[\u0000-\u001f\u007f]/.test(name)) throw new ConfigError('实例名称含有非法字符。');
    out.name = name;
  }
  if (!partial || has('dir')) {
    out.dir = normalizeDir(src.dir != null ? src.dir : base && base.dir);
  }
  if (has('javaExe')) {
    const raw = String(src.javaExe == null ? '' : src.javaExe).trim();
    if (raw) {
      if (/[\r\n\u0000]/.test(raw)) throw new ConfigError('Java 路径含有非法字符。');
      out.javaExe = path.resolve(raw);
    } else {
      out.javaExe = '';
    }
  }
  if (has('memoryMb')) {
    const n = Number(src.memoryMb);
    if (!Number.isInteger(n) || n < LIMITS.memoryMin || n > LIMITS.memoryMax) {
      throw new ConfigError(`内存需为 ${LIMITS.memoryMin}–${LIMITS.memoryMax} 之间的整数（MB）。`);
    }
    out.memoryMb = n;
  }
  if (has('extraJvmArgs')) {
    const raw = String(src.extraJvmArgs == null ? '' : src.extraJvmArgs).replace(/[\r\n]+/g, ' ').trim();
    if (raw.length > 800) throw new ConfigError('附加 JVM 参数过长（最多 800 字符）。');
    out.extraJvmArgs = raw;
  }
  if (has('launchMode')) {
    const mode = String(src.launchMode || 'auto');
    if (!['auto', 'jar', 'forge'].includes(mode)) throw new ConfigError('启动方式无效。');
    out.launchMode = mode;
  }
  if (has('jarName')) {
    const raw = String(src.jarName == null ? '' : src.jarName).trim();
    if (raw) {
      if (/[\\/]/.test(raw) || raw === '.' || raw === '..' || /[\u0000-\u001f]/.test(raw)) {
        throw new ConfigError('jar 文件名只能是服务端根目录下的文件名（不能包含路径）。');
      }
      if (!/\.jar$/i.test(raw)) throw new ConfigError('jar 文件名需以 .jar 结尾。');
      out.jarName = raw;
    } else {
      out.jarName = '';
    }
  }
  if (has('autoBackupOnStop')) out.autoBackupOnStop = Boolean(src.autoBackupOnStop);
  if (has('backupKeep')) {
    const n = Number(src.backupKeep);
    if (!Number.isInteger(n) || n < LIMITS.backupKeepMin || n > LIMITS.backupKeepMax) {
      throw new ConfigError(`备份保留份数需为 ${LIMITS.backupKeepMin}–${LIMITS.backupKeepMax} 之间的整数。`);
    }
    out.backupKeep = n;
  }
  if (has('stopTimeoutSec')) {
    const n = Number(src.stopTimeoutSec);
    if (!Number.isInteger(n) || n < LIMITS.stopTimeoutMin || n > LIMITS.stopTimeoutMax) {
      throw new ConfigError(`停止等待时间需为 ${LIMITS.stopTimeoutMin}–${LIMITS.stopTimeoutMax} 秒。`);
    }
    out.stopTimeoutSec = n;
  }
  if (has('remoteBackup')) {
    const r = src.remoteBackup && typeof src.remoteBackup === 'object' ? src.remoteBackup : {};
    const cur = { ...defaultRemoteBackup(), ...((base && base.remoteBackup) || {}) };
    const next = { ...cur };
    if (Object.prototype.hasOwnProperty.call(r, 'url')) {
      const raw = String(r.url == null ? '' : r.url).trim();
      if (!raw) {
        next.url = '';
      } else {
        if (raw.length > 300) throw new ConfigError('接收端地址过长（最多 300 字符）。');
        if (/[\u0000-\u001f\u007f\s]/.test(raw)) throw new ConfigError('接收端地址不能包含空格或控制字符。');
        let parsed;
        try {
          parsed = new URL(raw);
        } catch (_) {
          throw new ConfigError('接收端地址格式不正确，应类似 http://192.168.1.50:8765');
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new ConfigError('接收端地址需以 http:// 或 https:// 开头。');
        }
        if (!parsed.hostname) throw new ConfigError('接收端地址缺少主机名或 IP 地址。');
        if (parsed.username || parsed.password) throw new ConfigError('接收端地址请不要包含账号或密码。');
        next.url = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
      }
    }
    if (Object.prototype.hasOwnProperty.call(r, 'token')) {
      const raw = String(r.token == null ? '' : r.token).trim();
      if (raw.length > 200) throw new ConfigError('接收端密钥过长（最多 200 字符）。');
      if (/[\u0000-\u001f\u007f\s]/.test(raw)) throw new ConfigError('接收端密钥不能包含空格或控制字符。');
      next.token = raw;
    }
    if (Object.prototype.hasOwnProperty.call(r, 'autoUpload')) next.autoUpload = Boolean(r.autoUpload);
    if (Object.prototype.hasOwnProperty.call(r, 'label')) {
      const raw = String(r.label == null ? '' : r.label).trim();
      if (raw.length > 40) throw new ConfigError('远端实例标签最多 40 个字符。');
      if (raw && (/[<>:"/\\|?*\u0000-\u001f]/.test(raw) || /^\.+$/.test(raw))) {
        throw new ConfigError('远端实例标签不能包含 \\ / : * ? " < > | 等字符，也不能全是点。');
      }
      next.label = raw;
    }
    out.remoteBackup = next;
  }
  if (has('schedule')) {
    const s = src.schedule && typeof src.schedule === 'object' ? src.schedule : {};
    const cur = (base && base.schedule) || defaultSchedule();
    const next = { ...cur };
    if (Object.prototype.hasOwnProperty.call(s, 'backupEnabled')) next.backupEnabled = Boolean(s.backupEnabled);
    if (Object.prototype.hasOwnProperty.call(s, 'restartEnabled')) next.restartEnabled = Boolean(s.restartEnabled);
    if (Object.prototype.hasOwnProperty.call(s, 'backupTime')) next.backupTime = validateTime(s.backupTime, '自动备份时间');
    if (Object.prototype.hasOwnProperty.call(s, 'restartTime')) next.restartTime = validateTime(s.restartTime, '自动重启时间');
    if (typeof s.lastBackupDate === 'string') next.lastBackupDate = s.lastBackupDate.slice(0, 10);
    if (typeof s.lastRestartDate === 'string') next.lastRestartDate = s.lastRestartDate.slice(0, 10);
    out.schedule = next;
  }
  return out;
}

function normalizeLoaded(raw, dataDir) {
  const out = { version: 1, activeId: null, instances: [] };
  if (!raw || typeof raw !== 'object') return out;
  const seen = new Set();
  for (const item of Array.isArray(raw.instances) ? raw.instances : []) {
    if (!item || typeof item !== 'object') continue;
    try {
      const base = defaultInstance({ id: typeof item.id === 'string' && item.id ? item.id : undefined });
      const patch = validateInstancePatch(
        {
          ...item,
          id: undefined,
          name: item.name || base.name,
          dir: item.dir,
          schedule: { ...defaultSchedule(), ...(item.schedule && typeof item.schedule === 'object' ? item.schedule : {}) },
        },
        { partial: false, base }
      );
      if (!patch.dir) continue;
      const inst = {
        ...base,
        ...patch,
        schedule: { ...defaultSchedule(), ...(patch.schedule || {}) },
        createdAt: typeof item.createdAt === 'string' ? item.createdAt : base.createdAt,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : base.updatedAt,
      };
      if (seen.has(inst.id)) inst.id = crypto.randomUUID();
      seen.add(inst.id);
      out.instances.push(inst);
    } catch (_) {
      // 跳过损坏的实例配置项
    }
  }
  out.activeId = typeof raw.activeId === 'string' && out.instances.some((i) => i.id === raw.activeId)
    ? raw.activeId
    : out.instances[0]?.id || null;
  return out;
}

async function writeFileAtomic(file, content) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, file);
}

class ConfigStore {
  constructor({ dataDir, file }) {
    this.dataDir = dataDir;
    this.file = file || path.join(dataDir, 'config.json');
    this.data = { version: 1, activeId: null, instances: [] };
  }

  async load() {
    await fsp.mkdir(this.dataDir, { recursive: true });
    let raw = null;
    let existed = true;
    try {
      raw = JSON.parse(await fsp.readFile(this.file, 'utf8'));
    } catch (error) {
      existed = error.code !== 'ENOENT';
    }
    this.data = normalizeLoaded(raw, this.dataDir);
    if (!existed || !raw) await this.save();
    return this.get();
  }

  get() {
    return {
      version: 1,
      activeId: this.data.activeId,
      instances: this.data.instances.map((i) => ({ ...i, schedule: { ...i.schedule } })),
    };
  }

  find(id) {
    return this.data.instances.find((i) => i.id === id) || null;
  }

  async save() {
    await writeFileAtomic(this.file, `${JSON.stringify(this.data, null, 2)}\n`);
  }

  async addInstance(patch) {
    const errors = [];
    const dirPatch = validateInstancePatch({ name: patch.name || '新服务端', dir: patch.dir }, { partial: false });
    if (this.data.instances.some((i) => path.resolve(i.dir).toLowerCase() === path.resolve(dirPatch.dir).toLowerCase())) {
      throw new ConfigError('该文件夹已经被其他实例使用，请为每个实例选择独立的服务端文件夹。');
    }
    const inst = defaultInstance({
      name: dirPatch.name,
      dir: dirPatch.dir,
    });
    if (patch.javaExe) inst.javaExe = validateInstancePatch({ javaExe: patch.javaExe }).javaExe;
    if (patch.memoryMb) inst.memoryMb = validateInstancePatch({ memoryMb: patch.memoryMb }).memoryMb;
    await fsp.mkdir(inst.dir, { recursive: true });
    this.data.instances.push(inst);
    if (!this.data.activeId) this.data.activeId = inst.id;
    await this.save();
    return { ...inst, schedule: { ...inst.schedule } };
  }

  async updateInstance(id, patch) {
    const current = this.find(id);
    if (!current) throw new ConfigError('实例不存在（可能已被删除）。');
    const validated = validateInstancePatch(patch, { partial: true, base: current });
    if (validated.dir && path.resolve(validated.dir).toLowerCase() !== path.resolve(current.dir).toLowerCase()) {
      const dup = this.data.instances.find(
        (i) => i.id !== id && path.resolve(i.dir).toLowerCase() === path.resolve(validated.dir).toLowerCase()
      );
      if (dup) throw new ConfigError('该文件夹已经被其他实例使用，请为每个实例选择独立的服务端文件夹。');
      await fsp.mkdir(validated.dir, { recursive: true });
    }
    Object.assign(current, validated, { updatedAt: new Date().toISOString() });
    if (current.schedule) current.schedule = { ...defaultSchedule(), ...current.schedule };
    await this.save();
    return { ...current, schedule: { ...current.schedule } };
  }

  async removeInstance(id) {
    const idx = this.data.instances.findIndex((i) => i.id === id);
    if (idx < 0) throw new ConfigError('实例不存在。');
    this.data.instances.splice(idx, 1);
    if (this.data.activeId === id) this.data.activeId = this.data.instances[0]?.id || null;
    await this.save();
  }

  async setActive(id) {
    if (id && !this.find(id)) throw new ConfigError('实例不存在。');
    this.data.activeId = id || null;
    await this.save();
  }

  errorsCollection() {
    return [];
  }
}

module.exports = {
  ConfigStore,
  ConfigError,
  LIMITS,
  defaultInstance,
  defaultSchedule,
  defaultRemoteBackup,
  validateInstancePatch,
  normalizeLoaded,
  normalizeDir,
  writeFileAtomic,
};
