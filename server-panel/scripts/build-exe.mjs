/**
 * 一键打包：npm run dist
 * 产物：dist/MC-Server-Panel-<version>-portable.exe（单文件便携版）
 * 打包完成后自动整理到 dist/MC-Server-Panel/ 下。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(ROOT, 'node_modules', 'electron-builder', 'cli.js');
if (!fs.existsSync(cli)) {
  console.error('未安装 electron-builder，请先运行 npm install');
  process.exit(1);
}
const env = {
  ...process.env,
  ELECTRON_MIRROR: process.env.ELECTRON_MIRROR || 'https://npmmirror.com/mirrors/electron/',
  ELECTRON_BUILDER_BINARIES_MIRROR:
    process.env.ELECTRON_BUILDER_BINARIES_MIRROR || 'https://npmmirror.com/mirrors/electron-builder-binaries/',
  CSC_IDENTITY_AUTO_DISCOVERY: process.env.CSC_IDENTITY_AUTO_DISCOVERY || 'false',
};
const result = spawnSync(process.execPath, [cli, '--win', 'portable', '--x64'], { cwd: ROOT, env, stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status === null ? 1 : result.status);

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const exeName = `MC-Server-Panel-${pkg.version}-portable.exe`;
const builtExe = path.join(ROOT, 'dist', exeName);
const deliverDir = path.join(ROOT, 'dist', 'MC-Server-Panel');
const deliverExe = path.join(deliverDir, exeName);
if (fs.existsSync(builtExe)) {
  fs.mkdirSync(deliverDir, { recursive: true });
  if (fs.existsSync(deliverExe)) fs.unlinkSync(deliverExe);
  fs.renameSync(builtExe, deliverExe);
  console.log(`\n打包完成：${deliverExe}`);
}
process.exit(0);
