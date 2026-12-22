'use strict';

const fs = require('fs');
const path = require('path');

function findJar(serverDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(serverDir, { withFileTypes: true });
  } catch (_) {
    return null;
  }
  const jars = entries
    .filter((e) => e.isFile() && /\.jar$/i.test(e.name) && !/installer|sources|javadoc/i.test(e.name))
    .map((e) => {
      const full = path.join(serverDir, e.name);
      let mtime = 0;
      try {
        mtime = fs.statSync(full).mtimeMs;
      } catch (_) {
        // 忽略
      }
      return { name: e.name, mtime };
    });
  if (!jars.length) return null;
  const preferred = [
    /^server\.jar$/i,
    /^paper.*\.jar$/i,
    /^fabric-server.*\.jar$/i,
    /^spigot.*\.jar$/i,
    /^purpur.*\.jar$/i,
    /^mohist.*\.jar$/i,
    /^arclight.*\.jar$/i,
    /^catserver.*\.jar$/i,
  ];
  for (const re of preferred) {
    const hit = jars.filter((j) => re.test(j.name)).sort((a, b) => b.mtime - a.mtime)[0];
    if (hit) return hit.name;
  }
  return jars.sort((a, b) => b.mtime - a.mtime)[0].name;
}

function findForgeArgs(serverDir) {
  const groups = [
    { loader: 'Forge', base: path.join('libraries', 'net', 'minecraftforge', 'forge') },
    { loader: 'NeoForge', base: path.join('libraries', 'net', 'neoforged', 'neoforge') },
  ];
  const found = [];
  for (const { loader, base } of groups) {
    const absBase = path.join(serverDir, base);
    let versions = [];
    try {
      versions = fs.readdirSync(absBase, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch (_) {
      continue;
    }
    for (const entry of versions) {
      const argsAbs = path.join(absBase, entry.name, 'win_args.txt');
      try {
        const stat = fs.statSync(argsAbs);
        if (stat.isFile()) {
          const relPath = [...base.split(path.sep), entry.name, 'win_args.txt'].join('/');
          found.push({ loader, version: entry.name, relPath, absPath: argsAbs, mtime: stat.mtimeMs });
        }
      } catch (_) {
        // 不完整的版本目录
      }
    }
  }
  if (!found.length) return null;
  found.sort((a, b) => b.mtime - a.mtime);
  return found[0];
}

function readForgeMeta(argsAbs) {
  try {
    const text = fs.readFileSync(argsAbs, 'utf8');
    const mc = /--fml\.mcVersion\s+(\S+)/.exec(text);
    const forge = /--fml\.forgeVersion\s+(\S+)/.exec(text);
    return { mcVersion: mc ? mc[1] : null, forgeVersion: forge ? forge[1] : null };
  } catch (_) {
    return { mcVersion: null, forgeVersion: null };
  }
}

/**
 * 解析启动方式：返回 { mode:'jar'|'forge', label, args, jarName?, argsFile?, mcVersion?, javaHint? }
 *  auto：优先服务端根目录下的 jar（server.jar / paper 等），否则 Forge/NeoForge 的 win_args.txt。
 */
function resolveLaunch({ serverDir, launchMode = 'auto', jarName = '' }) {
  if (!fs.existsSync(serverDir) || !fs.statSync(serverDir).isDirectory()) {
    const err = new Error(`服务端文件夹不存在：${serverDir}`);
    err.code = 'NO_SERVER_DIR';
    throw err;
  }
  let mode = launchMode === 'jar' || launchMode === 'forge' ? launchMode : 'auto';

  if (mode === 'auto') {
    const jar = findJar(serverDir);
    if (jar) mode = 'jar';
    else if (findForgeArgs(serverDir)) mode = 'forge';
    else {
      const err = new Error(
        '未在服务端文件夹找到可启动的服务端：需要根目录下有 server.jar（或 paper/fabric 等服务端 jar），或 Forge/NeoForge 的 libraries/.../win_args.txt。'
      );
      err.code = 'NO_LAUNCH';
      throw err;
    }
  }

  if (mode === 'jar') {
    const target = jarName || findJar(serverDir);
    if (!target) {
      const err = new Error('未找到服务端 jar 文件，请在「设置」里指定 jar 文件名或放入 server.jar。');
      err.code = 'NO_LAUNCH';
      throw err;
    }
    const abs = path.join(serverDir, target);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      const err = new Error(`找不到服务端 jar：${target}`);
      err.code = 'NO_LAUNCH';
      throw err;
    }
    // 尝试从文件名（如 paper-1.21.1-123.jar）推断 MC 版本，用于选择 Java 21 / 17
    const vm = /(\d+\.\d+(?:\.\d+)?)/.exec(target);
    return { mode: 'jar', jarName: target, label: target, mcVersion: vm ? vm[1] : null, args: ['-jar', target, 'nogui'] };
  }

  const forge = findForgeArgs(serverDir);
  if (!forge) {
    const err = new Error('未找到 Forge / NeoForge 的 win_args.txt，请检查服务端是否安装完整（需包含 libraries 文件夹）。');
    err.code = 'NO_LAUNCH';
    throw err;
  }
  const meta = readForgeMeta(forge.absPath);
  const versionLabel =
    meta.mcVersion && !String(forge.version).startsWith(`${meta.mcVersion}-`) ? `${meta.mcVersion}-${forge.version}` : forge.version;
  const label = `${forge.loader} ${versionLabel}`;
  return {
    mode: 'forge',
    label,
    argsFile: forge.relPath,
    mcVersion: meta.mcVersion,
    args: [`@${forge.relPath}`, 'nogui'],
  };
}

module.exports = { resolveLaunch, findJar, findForgeArgs, readForgeMeta };
