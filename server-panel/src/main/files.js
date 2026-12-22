'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const MAX_EDIT_BYTES = 4 * 1024 * 1024;
const TEXT_EXT = new Set([
  '.txt', '.json', '.json5', '.yml', '.yaml', '.properties', '.toml', '.cfg', '.conf', '.config', '.ini',
  '.log', '.md', '.sh', '.bat', '.cmd', '.ps1', '.xml', '.csv', '.js', '.mjs', '.cjs', '.ts', '.env', '.snbt',
  '.mcfunction', '.mcmeta', '.html', '.css', '.sql', '.gitignore', '.editorconfig',
]);

class FileError extends Error {
  constructor(message, code = 'FILE') {
    super(message);
    this.name = 'FileError';
    this.code = code;
  }
}

function resolveInside(root, rel = '') {
  const base = path.resolve(root);
  const text = String(rel == null ? '' : rel).replace(/\\/g, '/').trim();
  if (text.includes('\u0000')) throw new FileError('路径非法。');
  if (path.isAbsolute(text) || /^[a-zA-Z]:/.test(text)) throw new FileError('不支持绝对路径。');
  const resolved = path.resolve(base, text || '.');
  if (resolved !== base && !resolved.startsWith(base + path.sep)) throw new FileError('路径越界：只能访问当前实例的服务端文件夹。');
  return resolved;
}

function toRel(root, abs) {
  const base = path.resolve(root);
  const rel = path.relative(base, path.resolve(abs));
  if (!rel) return '';
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new FileError('路径越界。');
  return rel.split(path.sep).join('/');
}

function validateName(name) {
  const text = String(name == null ? '' : name).trim();
  if (!text) throw new FileError('名称不能为空。');
  if (text === '.' || text === '..' || /[\\/:*?"<>|\u0000-\u001f]/.test(text)) throw new FileError('名称包含非法字符（不能包含 \\ / : * ? " < > |）。');
  if (text.length > 200) throw new FileError('名称过长。');
  return text;
}

function isTextName(name) {
  const ext = path.extname(name).toLowerCase();
  return TEXT_EXT.has(ext);
}

async function listDir(root, rel = '') {
  const dir = resolveInside(root, rel);
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') throw new FileError('文件夹不存在。');
    throw new FileError(`读取文件夹失败：${error.message}`);
  }
  const items = [];
  for (const entry of entries) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const st = await fsp.stat(path.join(dir, entry.name));
      const isDir = entry.isDirectory() || st.isDirectory();
      const relPath = toRel(root, path.join(dir, entry.name));
      items.push({
        name: entry.name,
        rel: relPath,
        isDir,
        size: isDir ? 0 : st.size,
        mtime: st.mtime.toISOString(),
        editable: !isDir && isTextName(entry.name),
      });
    } catch (_) {
      // 忽略无法访问的条目（如损坏的符号链接）
    }
  }
  items.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' });
  });
  return { rel: toRel(root, dir), items };
}

async function readFile(root, rel) {
  const abs = resolveInside(root, rel);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) throw new FileError('文件不存在。');
  if (st.isDirectory()) throw new FileError('这是一个文件夹，无法作为文本打开。');
  if (st.size > MAX_EDIT_BYTES) throw new FileError(`文件过大（${(st.size / 1048576).toFixed(1)} MB），无法在线编辑，请下载后查看。`);
  const buf = await fsp.readFile(abs);
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  if (sample.includes(0)) throw new FileError('这是二进制文件，无法在线编辑。');
  return { rel: toRel(root, abs), size: st.size, mtime: st.mtime.toISOString(), content: buf.toString('utf8') };
}

async function writeFile(root, rel, content) {
  const text = String(content == null ? '' : content);
  if (Buffer.byteLength(text, 'utf8') > MAX_EDIT_BYTES * 2) throw new FileError('内容过大。');
  const abs = resolveInside(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, text, 'utf8');
  const st = await fsp.stat(abs);
  return { rel: toRel(root, abs), size: st.size, mtime: st.mtime.toISOString() };
}

async function createFolder(root, relDir, name) {
  const safe = validateName(name);
  const parent = resolveInside(root, relDir);
  const target = resolveInside(root, toRel(root, path.join(parent, safe)));
  if (fs.existsSync(target)) throw new FileError('同名文件或文件夹已存在。');
  await fsp.mkdir(target, { recursive: false });
  return { rel: toRel(root, target) };
}

async function createFile(root, relDir, name, content = '') {
  const safe = validateName(name);
  const parent = resolveInside(root, relDir);
  const target = resolveInside(root, toRel(root, path.join(parent, safe)));
  if (fs.existsSync(target)) throw new FileError('同名文件或文件夹已存在。');
  await fsp.mkdir(path.dirname(target), { recursive: true });
  await fsp.writeFile(target, String(content || ''), 'utf8');
  return { rel: toRel(root, target) };
}

async function renameEntry(root, rel, newName) {
  const safe = validateName(newName);
  const abs = resolveInside(root, rel);
  const target = path.join(path.dirname(abs), safe);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new FileError('路径越界。');
  if (fs.existsSync(target)) throw new FileError('同名文件或文件夹已存在。');
  await fsp.rename(abs, target);
  return { rel: toRel(root, target) };
}

async function saveUpload(root, relDir, fileName, data) {
  const safe = validateName(fileName);
  const parent = resolveInside(root, relDir);
  const target = path.join(parent, safe);
  if (!target.startsWith(path.resolve(root) + path.sep)) throw new FileError('路径越界。');
  const buf = Buffer.from(data);
  await fsp.mkdir(parent, { recursive: true });
  await fsp.writeFile(target, buf);
  return { rel: toRel(root, target), size: buf.length };
}

async function pathInfo(root, rel) {
  const abs = resolveInside(root, rel);
  const st = await fsp.stat(abs).catch(() => null);
  if (!st) throw new FileError('文件不存在。');
  return { abs, isDir: st.isDirectory(), size: st.size };
}

module.exports = {
  FileError,
  MAX_EDIT_BYTES,
  resolveInside,
  toRel,
  validateName,
  isTextName,
  listDir,
  readFile,
  writeFile,
  createFolder,
  createFile,
  renameEntry,
  saveUpload,
  pathInfo,
};
