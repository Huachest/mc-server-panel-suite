'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const CONFIG_FILE = 'config.json';

class ReceiverConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReceiverConfigError';
    this.code = 'CONFIG';
  }
}

function isFilesystemRoot(dir) {
  const resolved = path.resolve(dir);
  return path.dirname(resolved) === resolved;
}

function defaultConfig({ dataDir, documentsDir }) {
  return {
    port: 8765,
    token: crypto.randomBytes(8).toString('hex'),
    saveDir: path.join(documentsDir || dataDir, 'MC-Backup-Receiver'),
  };
}

function validatePort(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) {
    throw new ReceiverConfigError('端口需为 1024–65535 之间的整数。');
  }
  return n;
}

function validateToken(value) {
  const raw = String(value == null ? '' : value).trim();
  if (raw.length < 4 || raw.length > 128) throw new ReceiverConfigError('密钥长度需为 4–128 位。');
  if (!/^[\x21-\x7e]+$/.test(raw)) throw new ReceiverConfigError('密钥只能使用不含空格的英文、数字和常见符号（建议直接点「随机生成」）。');
  return raw;
}

function validateSaveDir(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) throw new ReceiverConfigError('保存目录不能为空。');
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw new ReceiverConfigError('保存目录含有非法字符。');
  if (raw.length > 260) throw new ReceiverConfigError('保存目录过长。');
  const resolved = path.resolve(raw);
  if (isFilesystemRoot(resolved)) throw new ReceiverConfigError('保存目录不能直接使用磁盘根目录，请选择单独的子文件夹。');
  return resolved;
}

function normalizeLoaded(raw, opts) {
  const defaults = defaultConfig(opts);
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...defaults };
  try {
    out.port = validatePort(src.port ?? defaults.port);
  } catch (_) {
    out.port = defaults.port;
  }
  try {
    out.token = validateToken(src.token ?? defaults.token);
  } catch (_) {
    out.token = defaults.token;
  }
  try {
    out.saveDir = validateSaveDir(src.saveDir ?? defaults.saveDir);
  } catch (_) {
    out.saveDir = defaults.saveDir;
  }
  return out;
}

async function writeFileAtomic(file, content) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(tmp, content, 'utf8');
  await fsp.rename(tmp, file);
}

class ReceiverConfigStore {
  constructor({ dataDir, documentsDir, file }) {
    this.dataDir = dataDir;
    this.documentsDir = documentsDir;
    this.file = file || path.join(dataDir, CONFIG_FILE);
    this.config = null;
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
    this.config = normalizeLoaded(raw, { dataDir: this.dataDir, documentsDir: this.documentsDir });
    if (!existed || !raw) await this.save();
    await fsp.mkdir(this.config.saveDir, { recursive: true }).catch(() => {});
    return this.get();
  }

  get() {
    return { ...this.config };
  }

  validatePatch(patch) {
    if (!patch || typeof patch !== 'object') throw new ReceiverConfigError('无效的配置。');
    const out = {};
    const has = (key) => Object.prototype.hasOwnProperty.call(patch, key);
    if (has('port')) out.port = validatePort(patch.port);
    if (has('token')) out.token = validateToken(patch.token);
    if (has('saveDir')) out.saveDir = validateSaveDir(patch.saveDir);
    return out;
  }

  async save() {
    await writeFileAtomic(this.file, `${JSON.stringify(this.config, null, 2)}\n`);
  }

  /** 校验并保存配置补丁；返回最新配置。 */
  async update(patch) {
    const validated = this.validatePatch(patch);
    const next = { ...this.config, ...validated };
    if (validated.saveDir) {
      try {
        await fsp.mkdir(validated.saveDir, { recursive: true });
      } catch (error) {
        throw new ReceiverConfigError(`无法创建保存目录：${error.message}`);
      }
    }
    this.config = next;
    await this.save();
    return this.get();
  }
}

module.exports = {
  ReceiverConfigStore,
  ReceiverConfigError,
  validatePort,
  validateToken,
  validateSaveDir,
  normalizeLoaded,
  defaultConfig,
};
