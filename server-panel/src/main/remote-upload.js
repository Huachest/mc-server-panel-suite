'use strict';

/**
 * 远程备份上传：把本地备份 zip 上传到另一台电脑运行的「备份接收端」（MC-Backup-Receiver）。
 * 协议（均为 JSON）：
 *   GET  /api/ping                                    → {ok, service, version, hostname, ...}
 *   PUT  /api/upload?instance=<标签>&file=<文件名>     → 请求体为 zip；头 x-backup-token / x-backup-sha256
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

const REMOTE_TIMEOUT_MS = 12000;
const UPLOAD_IDLE_TIMEOUT_MS = 120000;

/** 远端实例标签（接收端上的子文件夹名）：去掉路径分隔符 / 非法字符 / 首尾点空格，保留中文。 */
function sanitizeLabel(input) {
  let s = String(input == null ? '' : input).trim();
  s = s
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/g, '');
  if (!s) s = 'default';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`;
  return s.slice(0, 40) || 'default';
}

function describeNetworkError(error, url) {
  let host = '';
  try {
    const u = new URL(url);
    host = u.host;
  } catch (_) {
    host = url || '接收端';
  }
  const code = (error && error.code) || '';
  if (code === 'ECONNREFUSED') {
    return `无法连接接收端（${host}）：连接被拒绝。请确认另一台电脑已打开「备份接收端」程序、地址和端口正确，并且防火墙允许访问。`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `找不到接收端主机（${host}）：请检查地址是否填写正确，两台电脑是否在同一网络。`;
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timeout|超时/i.test((error && error.message) || '')) {
    return `连接接收端（${host}）超时：请检查网络、IP 地址和防火墙设置。`;
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return `与接收端（${host}）的连接被中断：请重试并确认接收端程序仍在运行。`;
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return `无法到达接收端（${host}）：请检查两台电脑的网络连接。`;
  }
  return `连接接收端失败：${(error && error.message) || code || '未知错误'}`;
}

function networkError(error, url) {
  const wrapped = new Error(describeNetworkError(error, url));
  wrapped.code = (error && error.code) || 'NETWORK';
  return wrapped;
}

function requestJson(urlStr, { method = 'GET', token = '', timeoutMs = REMOTE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(urlStr);
    } catch (_) {
      reject(new Error('接收端地址格式不正确，应类似 http://192.168.1.50:8765'));
      return;
    }
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(
      target,
      { method, headers: { Accept: 'application/json', ...(token ? { 'x-backup-token': token } : {}) } },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total <= 1024 * 1024) chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            json = null;
          }
          resolve({ status: res.statusCode || 0, json, text });
        });
        res.on('error', (error) => reject(networkError(error, urlStr)));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (error) => reject(networkError(error, urlStr)));
    req.end();
  });
}

function explainFailure(res, actionLabel) {
  const json = res && res.json;
  if (json && typeof json === 'object' && typeof json.error === 'string' && json.error) return json.error;
  const status = (res && res.status) || 0;
  if (status === 401 || status === 403) return '密钥不正确（接收端拒绝了访问），请核对接收端程序显示的密钥。';
  if (status === 404) return '接收端不支持该接口（HTTP 404）：请确认填写的是「备份接收端」程序显示的地址，并确认接收端版本与控制面板匹配。';
  if (status === 409) return '接收端已存在同名但内容不同的备份文件。';
  if (status === 413) return '备份文件超过接收端允许的大小上限。';
  if (!status) return `${actionLabel}失败：没有收到接收端的响应。`;
  return `${actionLabel}失败（HTTP ${status}）。`;
}

/** 测试接收端是否可访问、密钥是否正确。 */
async function testConnection({ url, token, timeoutMs = 8000 }) {
  if (!url) throw new Error('请先填写接收端地址（例如 http://192.168.1.50:8765）。');
  if (!token) throw new Error('请先填写接收端密钥。');
  const res = await requestJson(`${String(url).replace(/\/+$/, '')}/api/ping`, { token, timeoutMs });
  if (res.status !== 200 || !res.json || res.json.ok !== true) {
    const error = new Error(explainFailure(res, '测试连接'));
    error.code = res.status === 401 || res.status === 403 ? 'REMOTE_AUTH' : 'REMOTE_BAD_RESPONSE';
    throw error;
  }
  return {
    ok: true,
    service: String(res.json.service || ''),
    version: String(res.json.version || ''),
    hostname: String(res.json.hostname || ''),
    port: res.json.port == null ? null : Number(res.json.port),
  };
}

function sha256File(filePath, size, onProgress) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let done = 0;
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => {
      hash.update(chunk);
      done += chunk.length;
      if (onProgress) onProgress({ phase: 'hash', sent: done, total: size });
    });
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * 上传一个备份 zip 到接收端。
 * @param {{url:string, token:string, filePath:string, fileName:string, label?:string, onProgress?:Function, idleTimeoutMs?:number}} opts
 */
async function uploadBackup({ url, token, filePath, fileName, label, onProgress, idleTimeoutMs = UPLOAD_IDLE_TIMEOUT_MS }) {
  if (!url) throw new Error('尚未配置接收端地址：请在「备份 → 远程备份上传」中填写并保存。');
  if (!token) throw new Error('尚未填写接收端密钥：请在「备份 → 远程备份上传」中填写并保存。');
  const base = String(url).replace(/\/+$/, '');
  let st;
  try {
    st = await fsp.stat(filePath);
  } catch (_) {
    throw new Error('备份文件不存在（可能已被删除）。');
  }
  if (!st.isFile()) throw new Error('备份路径不是文件。');
  if (!st.size) throw new Error('备份文件为空，无法上传。');
  const name = String(fileName || path.basename(filePath)).trim();
  if (/[\\/]/.test(name) || name.includes('..') || !/^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}\.zip$/i.test(name)) {
    throw new Error('备份文件名不合法（只支持不含路径、字母数字开头的 .zip 文件）。');
  }
  const progress = (payload) => {
    if (!onProgress) return;
    try {
      onProgress(payload);
    } catch (_) {
      // 忽略进度回调异常
    }
  };
  progress({ phase: 'hash', sent: 0, total: st.size });
  const sha256 = await sha256File(filePath, st.size, progress);
  if (progress) progress({ phase: 'upload', sent: 0, total: st.size });

  let target;
  try {
    target = new URL(`${base}/api/upload`);
  } catch (_) {
    throw new Error('接收端地址格式不正确，应类似 http://192.168.1.50:8765');
  }
  const safeLabel = sanitizeLabel(label);
  target.searchParams.set('instance', safeLabel);
  target.searchParams.set('file', name);
  const transport = target.protocol === 'https:' ? https : http;
  const started = Date.now();

  const response = await new Promise((resolve, reject) => {
    let settled = false;
    let rs = null;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const req = transport.request(
      target,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/zip',
          'Content-Length': st.size,
          'x-backup-token': token,
          'x-backup-sha256': sha256,
          'x-backup-instance': encodeURIComponent(safeLabel),
          'x-backup-file': encodeURIComponent(name),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const status = res.statusCode || 0;
          if (status !== 200) {
            // 接收端已提前拒绝（如密钥错误）：停止继续发送剩余数据
            try {
              if (rs) rs.destroy();
              req.destroy();
            } catch (_) {
              // 忽略
            }
          }
          resolve({ status, text: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', (error) => fail(networkError(error, base)));
      }
    );
    req.setTimeout(idleTimeoutMs, () => {
      req.destroy(Object.assign(new Error('上传超时'), { code: 'ETIMEDOUT' }));
    });
    req.on('error', (error) => fail(networkError(error, base)));
    rs = fs.createReadStream(filePath);
    let sent = 0;
    rs.on('data', (chunk) => {
      sent += chunk.length;
      progress({ phase: 'upload', sent, total: st.size });
    });
    rs.on('error', (error) => {
      if (settled) return;
      req.destroy();
      fail(new Error(`读取备份文件失败：${error.message}`));
    });
    rs.pipe(req);
  });

  let json = null;
  try {
    json = JSON.parse(response.text);
  } catch (_) {
    json = null;
  }
  if (response.status !== 200 || !json || json.ok !== true) {
    const error = new Error(explainFailure({ status: response.status, json }, '上传备份'));
    error.code = response.status === 401 || response.status === 403 ? 'REMOTE_AUTH' : 'REMOTE_UPLOAD';
    throw error;
  }
  progress({ phase: 'done', sent: st.size, total: st.size });
  return {
    ok: true,
    file: String(json.file || name),
    instance: String(json.instance || safeLabel),
    size: Number(json.size || st.size),
    sha256: String(json.sha256 || sha256),
    duplicate: Boolean(json.duplicate),
    receivedAt: json.receivedAt || null,
    durationMs: Date.now() - started,
  };
}

module.exports = {
  sanitizeLabel,
  testConnection,
  uploadBackup,
  sha256File,
  explainFailure,
};
