'use strict';

/**
 * 备份接收端 HTTP 服务（纯 Node，无 Electron 依赖，便于单测）：
 *   GET  /api/ping                          → {ok, service, version, hostname, port, time}
 *   PUT  /api/upload?instance=<标签>&file=<文件名>
 *        头：x-backup-token（必填）、x-backup-sha256（可选，提供则校验）、Content-Length（必填）
 *        把请求体流式写入 <saveDir>/<标签>/<文件名>.tmp → 校验大小与 SHA-256 → 原子重命名；
 *        已存在同名文件：内容相同返回 duplicate=true，不同返回 409，不覆盖。
 *   GET  /api/backups                       → 已接收备份清单
 *   GET  /api/download?instance=&file=      → 下载已接收的备份 zip
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const os = require('os');
const crypto = require('crypto');

const SERVICE = 'mc-backup-receiver';
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024; // 单文件上限 8 GB

function writeJson(res, status, obj, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a == null ? '' : a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b == null ? '' : b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** 实例标签 → 安全的文件夹名（保留中文；去掉路径分隔符 / 非法字符 / 首尾点空格；避开 Windows 保留名）。 */
function sanitizeSegment(input) {
  let s = String(input == null ? '' : input).trim();
  s = s
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/g, '');
  s = s.slice(0, 40);
  if (!s) s = 'default';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`;
  return s;
}

/** 备份文件名：仅允许字母数字开头、字母数字 . _ - 空格，且以 .zip 结尾（不能带路径或 ..）。 */
function sanitizeFileName(input) {
  const raw = String(input == null ? '' : input).trim();
  if (!raw || raw.length > 130) return '';
  if (/[\\/]/.test(raw) || raw.includes('..')) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}\.zip$/i.test(raw)) return '';
  return raw;
}

function normalizeRemoteAddress(address) {
  const raw = String(address || '');
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function metaPathFor(filePath) {
  return `${filePath}.meta.json`;
}

async function readMeta(filePath) {
  try {
    const raw = JSON.parse(await fsp.readFile(metaPathFor(filePath), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (_) {
    return null;
  }
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 扫描保存目录，返回所有已接收的备份（附带 .meta.json 信息，无 meta 时按文件时间兜底）。 */
async function listReceived(saveDir) {
  const items = [];
  let dirs = [];
  try {
    dirs = await fsp.readdir(path.resolve(saveDir), { withFileTypes: true });
  } catch (_) {
    return items;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    const instDir = path.join(saveDir, dir.name);
    let names = [];
    try {
      names = await fsp.readdir(instDir);
    } catch (_) {
      continue;
    }
    for (const name of names) {
      if (name.startsWith('.') || !/\.zip$/i.test(name)) continue;
      const full = path.join(instDir, name);
      let st;
      try {
        // eslint-disable-next-line no-await-in-loop
        st = await fsp.stat(full);
      } catch (_) {
        continue;
      }
      if (!st.isFile()) continue;
      // eslint-disable-next-line no-await-in-loop
      const meta = await readMeta(full);
      const receivedAt = meta && typeof meta.receivedAt === 'string' ? meta.receivedAt : st.mtime.toISOString();
      items.push({
        instance: dir.name,
        file: name,
        size: st.size,
        sha256: meta && typeof meta.sha256 === 'string' ? meta.sha256 : '',
        receivedAt,
        source: meta && typeof meta.source === 'string' ? meta.source : '',
      });
    }
  }
  items.sort((a, b) => String(b.receivedAt).localeCompare(String(a.receivedAt)) || String(a.file).localeCompare(String(b.file)));
  return items;
}

/** 把上传请求体流式写入临时文件并同时计算 SHA-256。 */
function streamRequestToFile(req, tmpPath, maxBytes) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let received = 0;
    let done = false;
    const out = fs.createWriteStream(tmpPath, { flags: 'wx' });
    const abort = (error) => {
      if (done) return;
      done = true;
      try {
        req.unpipe(out);
      } catch (_) {
        // 忽略
      }
      out.destroy();
      reject(error);
    };
    out.on('error', (error) => abort(Object.assign(new Error(`写入临时文件失败：${error.message}`), { code: 'WRITE_FAILED' })));
    req.on('error', () => abort(Object.assign(new Error('读取上传数据失败'), { code: 'ABORTED' })));
    req.on('aborted', () => abort(Object.assign(new Error('上传连接已中断'), { code: 'ABORTED' })));
    req.on('data', (chunk) => {
      if (done) return;
      received += chunk.length;
      if (received > maxBytes) {
        abort(
          Object.assign(new Error(`备份文件超过接收端单文件上限（${Math.round(maxBytes / 1073741824)} GB）。`), {
            code: 'TOO_LARGE',
          })
        );
        req.resume();
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => {
          if (!done) req.resume();
        });
      }
    });
    req.on('end', () => {
      if (done) return;
      out.end(() => {
        if (done) return;
        done = true;
        resolve({ size: received, sha256: hash.digest('hex') });
      });
    });
  });
}

function describeListenError(error, port) {
  const code = (error && error.code) || '';
  if (code === 'EADDRINUSE') return `端口 ${port} 已被其他程序占用，请换一个端口后重试。`;
  if (code === 'EACCES') return `没有权限监听端口 ${port}（请换一个大于 1024 的端口）。`;
  if (code === 'EADDRNOTAVAIL') return `无法监听端口 ${port}：网络地址不可用。`;
  return `启动接收服务失败：${(error && error.message) || code || '未知错误'}`;
}

class BackupReceiver {
  /**
   * @param {{getConfig:Function, version?:string, onLog?:Function, onReceived?:Function, onChange?:Function}} opts
   */
  constructor({ getConfig, version = '1.0.0', onLog, onReceived, onChange }) {
    this.getConfig = getConfig;
    this.version = version;
    this.onLog = onLog || (() => {});
    this.onReceived = onReceived || (() => {});
    this.onChange = onChange || (() => {});
    this.server = null;
    this.port = null;
    this.error = null;
    this._starting = null;
  }

  _log(level, message) {
    try {
      this.onLog({ level, message, at: new Date().toISOString() });
    } catch (_) {
      // 忽略日志回调异常
    }
  }

  isRunning() {
    return Boolean(this.server && this.server.listening);
  }

  getStatus() {
    return { running: this.isRunning(), port: this.port, error: this.error };
  }

  async start() {
    if (this._starting) return this._starting;
    this._starting = this._doStart().finally(() => {
      this._starting = null;
    });
    return this._starting;
  }

  async _doStart() {
    await this.stop();
    const cfg = this.getConfig();
    const requestedPort = Number(cfg.port);
    this.port = Number.isInteger(requestedPort) && requestedPort >= 0 && requestedPort <= 65535 ? requestedPort : 8765;
    this.error = null;
    let server = null;
    try {
      await fsp.mkdir(cfg.saveDir, { recursive: true });
      server = http.createServer((req, res) => {
        this._handle(req, res).catch((error) => {
          this._log('error', `处理请求异常：${error.message}`);
          if (!res.headersSent) writeJson(res, 500, { ok: false, code: 'INTERNAL', error: `接收端内部错误：${error.message}` });
          else res.destroy();
        });
      });
      server.requestTimeout = 0; // 大备份上传可能持续数分钟
      server.headersTimeout = 60000;
      server.keepAliveTimeout = 5000;
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.port, '0.0.0.0');
      });
      server.on('error', (error) => {
        this.error = describeListenError(error, this.port);
        this._log('error', this.error);
      });
      this.server = server;
      this.port = server.address().port;
      this._log('info', `接收服务已启动：监听 0.0.0.0:${this.port}，保存目录 ${path.resolve(cfg.saveDir)}`);
      try {
        this.onChange();
      } catch (_) {
        // 忽略
      }
      return this.getStatus();
    } catch (error) {
      try {
        if (server) server.close();
      } catch (_) {
        // 忽略
      }
      this.server = null;
      this.error = describeListenError(error, this.port);
      this._log('error', this.error);
      try {
        this.onChange();
      } catch (_) {
        // 忽略
      }
      return this.getStatus();
    }
  }

  async stop() {
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise((resolve) => {
      try {
        server.closeAllConnections?.();
      } catch (_) {
        // 忽略
      }
      server.close(() => resolve());
    });
    this._log('info', '接收服务已停止。');
    try {
      this.onChange();
    } catch (_) {
      // 忽略
    }
  }

  async _handle(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch (_) {
      return writeJson(res, 400, { ok: false, code: 'BAD_URL', error: '请求地址无效。' });
    }
    const isUpload = (req.method === 'PUT' || req.method === 'POST') && url.pathname === '/api/upload';
    const cfg = this.getConfig();
    const token = String(req.headers['x-backup-token'] || '');
    if (!token || !safeEqual(token, cfg.token)) {
      // 上传请求：继续把请求体读掉（丢弃），让客户端能正常收到 401 JSON，而不是连接被重置
      if (isUpload) {
        req.on('error', () => {});
        req.resume();
      }
      return writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: '密钥不正确或未提供密钥。' });
    }
    try {
      if (req.method === 'GET' && url.pathname === '/api/ping') {
        return writeJson(res, 200, {
          ok: true,
          service: SERVICE,
          version: this.version,
          hostname: os.hostname(),
          port: this.port,
          time: new Date().toISOString(),
        });
      }
      if (isUpload) return await this._handleUpload(req, res, url, cfg);
      if (req.method === 'GET' && url.pathname === '/api/backups') {
        const backups = await listReceived(cfg.saveDir);
        return writeJson(res, 200, { ok: true, count: backups.length, backups });
      }
      if (req.method === 'GET' && url.pathname === '/api/download') {
        return await this._handleDownload(req, res, url, cfg);
      }
      return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '未知接口。' });
    } catch (error) {
      this._log('error', `处理请求失败（${req.method} ${url.pathname}）：${error.message}`);
      if (!res.headersSent) return writeJson(res, 500, { ok: false, code: 'INTERNAL', error: `接收端内部错误：${error.message}` });
      res.destroy();
      return undefined;
    }
  }

  async _handleUpload(req, res, url, cfg) {
    req.on('error', () => {});
    const rejectEarly = (status, payload) => {
      req.resume();
      return writeJson(res, status, payload);
    };
    const instance = sanitizeSegment(url.searchParams.get('instance') || 'default');
    const file = sanitizeFileName(url.searchParams.get('file') || '');
    if (!file) {
      return rejectEarly(400, { ok: false, code: 'BAD_NAME', error: '备份文件名不合法（需为 .zip 且不能包含路径或 ..）。' });
    }
    const lenRaw = String(req.headers['content-length'] || '').trim();
    if (!/^\d+$/.test(lenRaw) || Number(lenRaw) <= 0) {
      return rejectEarly(411, { ok: false, code: 'LENGTH_REQUIRED', error: '缺少有效的 Content-Length。' });
    }
    const declared = Number(lenRaw);
    if (declared > MAX_UPLOAD_BYTES) {
      return rejectEarly(413, {
        ok: false,
        code: 'TOO_LARGE',
        error: `备份文件超过接收端单文件上限（${Math.round(MAX_UPLOAD_BYTES / 1073741824)} GB）。`,
      });
    }
    const headerSha = String(req.headers['x-backup-sha256'] || '').trim().toLowerCase();
    if (headerSha && !/^[a-f0-9]{64}$/.test(headerSha)) {
      return rejectEarly(400, { ok: false, code: 'BAD_SHA', error: 'x-backup-sha256 格式不正确（应为 64 位十六进制）。' });
    }

    const dir = path.join(path.resolve(cfg.saveDir), instance);
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, file);
    const tmp = path.join(dir, `.upload-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.part`);
    let streamed;
    try {
      streamed = await streamRequestToFile(req, tmp, MAX_UPLOAD_BYTES);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (error.code === 'ABORTED') return undefined; // 客户端中断：不写响应
      if (error.code === 'TOO_LARGE') {
        return writeJson(res, 413, { ok: false, code: 'TOO_LARGE', error: error.message });
      }
      this._log('error', `接收上传失败（${file}）：${error.message}`);
      if (!res.headersSent) return writeJson(res, 500, { ok: false, code: 'WRITE_FAILED', error: error.message });
      return undefined;
    }
    if (streamed.size !== declared) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return writeJson(res, 400, {
        ok: false,
        code: 'SIZE_MISMATCH',
        error: `收到的数据长度（${streamed.size}）与 Content-Length（${declared}）不一致。`,
      });
    }
    if (headerSha && streamed.sha256 !== headerSha) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      this._log('warn', `接收上传校验失败（${file}）：SHA-256 与发送端不一致`);
      return writeJson(res, 422, {
        ok: false,
        code: 'SHA_MISMATCH',
        error: 'SHA-256 校验失败：收到的数据与发送端不一致，传输可能中断或损坏，请重试。',
      });
    }

    let existing = null;
    try {
      existing = await fsp.stat(target);
    } catch (_) {
      existing = null;
    }
    if (existing && existing.isFile()) {
      const meta = await readMeta(target);
      let existingSha = meta && typeof meta.sha256 === 'string' ? meta.sha256 : '';
      if (!existingSha || (meta && typeof meta.size === 'number' && meta.size !== existing.size)) {
        existingSha = await hashFile(target).catch(() => '');
      }
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (existing.size === streamed.size && existingSha === streamed.sha256) {
        return writeJson(res, 200, {
          ok: true,
          file,
          instance,
          size: streamed.size,
          sha256: streamed.sha256,
          duplicate: true,
          receivedAt: (meta && meta.receivedAt) || existing.mtime.toISOString(),
        });
      }
      return writeJson(res, 409, {
        ok: false,
        code: 'CONFLICT',
        error: `接收端已存在同名但内容不同的备份「${instance}/${file}」，请先删除旧文件或重命名后再上传。`,
      });
    }

    const receivedAt = new Date().toISOString();
    try {
      await fsp.rename(tmp, target);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      return writeJson(res, 500, { ok: false, code: 'SAVE_FAILED', error: `保存备份失败：${error.message}` });
    }
    const source = normalizeRemoteAddress(req.socket && req.socket.remoteAddress);
    const meta = { schema: 1, file, instance, size: streamed.size, sha256: streamed.sha256, receivedAt, source };
    await fsp.writeFile(metaPathFor(target), `${JSON.stringify(meta, null, 2)}\n`, 'utf8').catch(() => {});
    this._log(
      'success',
      `已接收备份：${instance}/${file}（${(streamed.size / 1048576).toFixed(2)} MB，SHA-256 ${streamed.sha256.slice(0, 12)}…，来自 ${source || '未知地址'}）`
    );
    try {
      this.onReceived(meta);
    } catch (_) {
      // 忽略
    }
    try {
      this.onChange();
    } catch (_) {
      // 忽略
    }
    return writeJson(res, 200, {
      ok: true,
      file,
      instance,
      size: streamed.size,
      sha256: streamed.sha256,
      duplicate: false,
      receivedAt,
    });
  }

  async _handleDownload(req, res, url, cfg) {
    const instance = sanitizeSegment(url.searchParams.get('instance') || 'default');
    const file = sanitizeFileName(url.searchParams.get('file') || '');
    if (!file) return writeJson(res, 400, { ok: false, code: 'BAD_NAME', error: '备份文件名不合法。' });
    const full = path.join(path.resolve(cfg.saveDir), instance, file);
    let st;
    try {
      st = await fsp.stat(full);
    } catch (_) {
      return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '备份文件不存在。' });
    }
    if (!st.isFile()) return writeJson(res, 404, { ok: false, code: 'NOT_FOUND', error: '备份文件不存在。' });
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': st.size,
      'Content-Disposition': `attachment; filename="${file}"`,
    });
    fs.createReadStream(full)
      .on('error', () => {
        try {
          res.destroy();
        } catch (_) {
          // 忽略
        }
      })
      .pipe(res);
    return undefined;
  }
}

module.exports = {
  BackupReceiver,
  listReceived,
  sanitizeSegment,
  sanitizeFileName,
  safeEqual,
  readMeta,
  SERVICE,
  MAX_UPLOAD_BYTES,
};
