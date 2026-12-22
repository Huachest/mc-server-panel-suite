'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');

const FILES = {
  ops: 'ops.json',
  whitelist: 'whitelist.json',
  banned: 'banned-players.json',
};

function offlineUuid(name) {
  const hash = crypto.createHash('md5').update(`OfflinePlayer:${name}`, 'utf8').digest();
  hash[6] = (hash[6] & 0x0f) | 0x30;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validUuid(uuid) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(uuid || '').trim());
}

async function readList(serverDir, type) {
  const file = path.join(serverDir, FILES[type]);
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter((x) => x && typeof x === 'object').map((x) => ({
      uuid: String(x.uuid || ''),
      name: String(x.name || ''),
      level: type === 'ops' ? Number.isInteger(x.level) ? x.level : 4 : undefined,
      bypassesPlayerLimit: type === 'ops' ? Boolean(x.bypassesPlayerLimit) : undefined,
      created: x.created || undefined,
      source: x.source || undefined,
      expires: x.expires || undefined,
      reason: x.reason || undefined,
    }));
  } catch (_) {
    return [];
  }
}

async function writeList(serverDir, type, list) {
  await fsp.mkdir(serverDir, { recursive: true });
  await fsp.writeFile(path.join(serverDir, FILES[type]), `${JSON.stringify(list, null, 2)}\n`, 'utf8');
}

function buildEntry(type, input) {
  const name = String(input.name || '').trim();
  if (!name || name.length > 32 || /[\r\n\u0000-\u001f]/.test(name)) throw new Error('请输入有效的玩家名（1–32 个字符）。');
  let uuid = String(input.uuid || '').trim();
  if (uuid) {
    if (!validUuid(uuid)) throw new Error('UUID 格式不正确（应为 8-4-4-4-12 格式）。');
  } else {
    uuid = offlineUuid(name);
  }
  if (type === 'ops') {
    const level = Number.isInteger(Number(input.level)) ? Number(input.level) : 4;
    if (level < 1 || level > 4) throw new Error('OP 等级需为 1–4。');
    return { uuid, name, level, bypassesPlayerLimit: false };
  }
  if (type === 'whitelist') return { uuid, name };
  return {
    uuid,
    name,
    created: new Date().toISOString(),
    source: String(input.source || '面板').slice(0, 32),
    expires: 'forever',
    reason: String(input.reason || 'Banned by an operator.').slice(0, 120),
  };
}

async function getPlayers(serverDir) {
  const [ops, whitelist, banned] = await Promise.all([
    readList(serverDir, 'ops'),
    readList(serverDir, 'whitelist'),
    readList(serverDir, 'banned'),
  ]);
  return { ops, whitelist, banned };
}

async function addPlayer(serverDir, type, input) {
  if (!FILES[type]) throw new Error('不支持的玩家列表类型。');
  const list = await readList(serverDir, type);
  const entry = buildEntry(type, input || {});
  const exists = list.some(
    (x) => x.uuid.toLowerCase() === entry.uuid.toLowerCase() || (x.name && x.name.toLowerCase() === entry.name.toLowerCase())
  );
  if (exists) throw new Error(`「${entry.name}」已在该列表中。`);
  list.push(entry);
  await writeList(serverDir, type, list);
  return getPlayers(serverDir);
}

async function removePlayer(serverDir, type, uuidOrName) {
  if (!FILES[type]) throw new Error('不支持的玩家列表类型。');
  const key = String(uuidOrName || '').trim().toLowerCase();
  const list = await readList(serverDir, type);
  const next = list.filter((x) => x.uuid.toLowerCase() !== key && x.name.toLowerCase() !== key);
  if (next.length === list.length) throw new Error('未找到该玩家。');
  await writeList(serverDir, type, next);
  return getPlayers(serverDir);
}

module.exports = { offlineUuid, validUuid, getPlayers, addPlayer, removePlayer, FILES };
