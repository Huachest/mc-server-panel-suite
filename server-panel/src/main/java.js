'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

let cachedList = null;
let cachedAt = 0;

function parseJavaVersion(output) {
  const text = String(output || '');
  const m = /version "([^"]+)"/i.exec(text) || /openjdk\s+([^\s]+)/i.exec(text);
  if (!m) return '';
  const raw = m[1];
  const head = raw.split(/[._+-]/)[0];
  // 1.8.0_xxx 传统命名 → 8；其他保留完整版本号（17.0.10 / 21.0.13）
  if (head === '1') return raw.split(/[._+-]/)[1] || raw;
  return raw;
}

function probeJava(exe) {
  try {
    if (!exe || !fs.existsSync(exe)) return null;
    const r = spawnSync(exe, ['-version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' });
    if (r.error) return null;
    const text = `${r.stdout || ''}\n${r.stderr || ''}`;
    const version = parseJavaVersion(text);
    if (!version) return null;
    return { path: path.resolve(exe), version };
  } catch (_) {
    return null;
  }
}

function collectCandidatePaths(appDataDir) {
  const list = [];
  const add = (p) => {
    if (!p) return;
    const full = path.resolve(p);
    if (!list.includes(full) && fs.existsSync(full)) list.push(full);
  };
  if (process.env.JAVA_HOME) add(path.join(process.env.JAVA_HOME, 'bin', 'java.exe'));

  // PATH 中的 java
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    add(path.join(dir.replace(/^"|"$/g, ''), 'java.exe'));
  }

  // 常见安装目录
  const roots = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Java'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Eclipse Adoptium'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'BellSoft'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Zulu'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Amazon Corretto'),
    'C:\\Program Files\\Common Files\\Oracle\\Java\\javapath',
  ];
  for (const root of roots) {
    try {
      for (const name of fs.readdirSync(root)) {
        add(path.join(root, name, 'bin', 'java.exe'));
      }
    } catch (_) {
      // 目录不存在
    }
    add(path.join(root, 'java.exe'));
  }

  // 旧程序自带的运行时（如存在则作为兜底候选）
  if (appDataDir) {
    try {
      const oldRuntime = path.join(appDataDir, 'mc-sync-host', 'runtime');
      for (const name of fs.readdirSync(oldRuntime)) {
        if (name === 'jre' || name === 'jre17' || /^jre/i.test(name)) {
          add(path.join(oldRuntime, name, 'bin', 'java.exe'));
        }
      }
    } catch (_) {
      // 不存在忽略
    }
  }
  return list;
}

/** 列出本机可用 Java（带版本），结果缓存 60 秒。 */
function listJava({ appDataDir, force = false } = {}) {
  if (!force && cachedList && Date.now() - cachedAt < 60000) return cachedList;
  const result = [];
  for (const exe of collectCandidatePaths(appDataDir)) {
    const info = probeJava(exe);
    if (info && !result.some((r) => r.path.toLowerCase() === info.path.toLowerCase())) result.push(info);
  }
  cachedList = result;
  cachedAt = Date.now();
  return result;
}

/**
 * 根据服务端启动信息选择更合适的 Java 主版本：
 *  - MC < 1.20.5（含 Forge 1.20.1）→ Java 17
 *  - MC >= 1.20.5 → Java 21
 *  - 无法判断 → 优先 Java 21，其次 17
 */
function preferredJavaMajor(launchInfo) {
  const ver = launchInfo && launchInfo.mcVersion;
  if (!ver) return 21;
  const parts = String(ver).split('.').map((n) => parseInt(n, 10) || 0);
  const cmp = (a, b) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const x = a[i] || 0;
      const y = b[i] || 0;
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  };
  return cmp(parts, [1, 20, 5]) < 0 ? 17 : 21;
}

function javaMajor(version) {
  return parseInt(String(version || '').split('.')[0], 10) || 0;
}

/**
 * 决定实际使用的 Java：
 *  1. 实例指定的 javaExe（必须存在）
 *  2. 自动检测：优先匹配服务端版本需要的 Java（17 / 21），避免误用不兼容的新版本
 */
function resolveJava({ javaExe = '', appDataDir, preferredMajor = null } = {}) {
  if (javaExe) {
    if (!fs.existsSync(javaExe)) {
      const err = new Error(`找不到指定的 Java：${javaExe}，请在「设置」里重新选择。`);
      err.code = 'JAVA_NOT_FOUND';
      throw err;
    }
    const info = probeJava(javaExe) || { path: path.resolve(javaExe), version: '未知' };
    return { ...info, auto: false };
  }
  const list = listJava({ appDataDir });
  if (!list.length) {
    const err = new Error('未检测到 Java。请先在「设置」里手动选择 java.exe（建议 Java 17 或 Java 21）。');
    err.code = 'JAVA_NOT_FOUND';
    throw err;
  }
  const order = preferredMajor ? [preferredMajor] : [];
  for (const major of [21, 17]) {
    if (!order.includes(major)) order.push(major);
  }
  let picked = null;
  for (const major of order) {
    picked = list.find((j) => javaMajor(j.version) === major);
    if (picked) break;
  }
  if (!picked) picked = list[0];
  return { ...picked, auto: true };
}

module.exports = { listJava, resolveJava, probeJava, parseJavaVersion, preferredJavaMajor, javaMajor };
