'use strict';

/** 解析 server.properties（key=value，忽略 # / ! 注释），保留原始行序以便无损更新。 */
function parseProperties(text) {
  const map = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    map[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
  }
  return map;
}

/** 把修改写回 properties 文本：已有键原位更新，新键追加到末尾，保留注释与其他行。 */
function updateProperties(text, updates) {
  const lines = String(text || '').split(/\r?\n/);
  const pending = { ...(updates || {}) };
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && !trimmed.startsWith('#') && !trimmed.startsWith('!')) {
      const idx = trimmed.indexOf('=');
      if (idx > 0) {
        const key = trimmed.slice(0, idx).trim();
        if (Object.prototype.hasOwnProperty.call(pending, key)) {
          const value = String(pending[key] == null ? '' : pending[key]).replace(/[\r\n]+/g, ' ');
          out.push(`${key}=${value}`);
          delete pending[key];
          continue;
        }
      }
    }
    out.push(line);
  }
  // 去掉结尾空行后追加新键
  while (out.length && out[out.length - 1] === '') out.pop();
  for (const [key, value] of Object.entries(pending)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) continue;
    out.push(`${key}=${String(value == null ? '' : value).replace(/[\r\n]+/g, ' ')}`);
  }
  return `${out.join('\n')}\n`;
}

function defaultPropertiesText() {
  return [
    '#Minecraft server properties',
    'motd=A Minecraft Server',
    'server-port=25565',
    'max-players=20',
    'view-distance=10',
    'simulation-distance=10',
    'difficulty=easy',
    'gamemode=survival',
    'pvp=true',
    'online-mode=true',
    'white-list=false',
    'enforce-whitelist=false',
    'level-name=world',
    'allow-nether=true',
    'spawn-protection=16',
    'enable-command-block=false',
    '',
  ].join('\n');
}

function getServerPort(serverDir, fs, path) {
  try {
    const map = parseProperties(fs.readFileSync(path.join(serverDir, 'server.properties'), 'utf8'));
    const p = Number(map['server-port']);
    return Number.isInteger(p) && p > 0 && p < 65536 ? p : 25565;
  } catch (_) {
    return 25565;
  }
}

module.exports = { parseProperties, updateProperties, defaultPropertiesText, getServerPort };
