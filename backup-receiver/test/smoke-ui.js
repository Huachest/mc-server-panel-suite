'use strict';

/**
 * 备份接收端界面冒烟：
 * 启动（开发版 Electron 或打包 exe）→ 状态运行中 → 真实协议上传 → 界面显示 →
 * 修改端口/密钥并应用 → 新端口再次上传 → 删除（回收站）→ 停止/启动 → 关闭退出。
 */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
let chromium;
try {
  ({ chromium } = require('playwright-core'));
} catch (_) {
  ({ chromium } = require(path.resolve(ROOT, '..', 'MC-Server-Panel', 'node_modules', 'playwright-core')));
}
const smokeExe = process.env.SMOKE_EXE ? path.resolve(process.env.SMOKE_EXE) : null;
function findElectron() {
  const candidates = [
    path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'),
    path.resolve(ROOT, '..', 'MC-Server-Panel', 'node_modules', 'electron', 'dist', 'electron.exe'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return candidates[0];
}
const launchExe = smokeExe || findElectron();
const smokeRoot = path.join(ROOT, 'test', '.smoke');
const dataDir = path.join(smokeRoot, 'data');
const saveDir = path.join(smokeRoot, 'received');
const shots = path.join(smokeRoot, 'shots');
const debugPort = 9351;
const port1 = 18765;
const token1 = 'smoke-token-123';
const port2 = 18766;
const token2 = 'smoke-token-456';

function log(...args) {
  console.log(...args);
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function request(method, urlStr, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(urlStr);
    const req = http.request(target, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(buf.toString('utf8'));
        } catch (_) {
          json = null;
        }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function main() {
  fs.rmSync(smokeRoot, { recursive: true, force: true });
  fs.mkdirSync(shots, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ port: port1, token: token1, saveDir }, null, 2)
  );

  const env = {
    ...process.env,
    MCBACKUPRECEIVER_DEBUG_PORT: String(debugPort),
    MCBACKUPRECEIVER_DATA_DIR: dataDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = spawn(launchExe, smokeExe ? [] : ['.'], {
    cwd: smokeExe ? path.dirname(smokeExe) : ROOT,
    env,
    stdio: 'ignore',
    windowsHide: false,
  });
  let exited = false;
  let exitCode = null;
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
    log('receiver exited, code =', code);
  });

  let browser;
  try {
    let up = false;
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) {
          up = true;
          break;
        }
      } catch (_) {
        // 等待
      }
      // eslint-disable-next-line no-await-in-loop
      await sleep(400);
    }
    if (!up) throw new Error('接收端 CDP 未就绪');
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
    let page = null;
    for (let i = 0; i < 80 && !page; i++) {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          // eslint-disable-next-line no-await-in-loop
          if ((await p.title()).includes('备份接收端')) page = p;
        }
      }
      if (!page) await sleep(300);
    }
    if (!page) throw new Error('未找到接收端窗口');
    const pageErrors = [];
    page.on('pageerror', (e) => {
      pageErrors.push(e.message);
      log('[pageerror]', e.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') log('[console.error]', msg.text());
    });

    // 1) 初始状态：运行中 + 配置回填 + 地址列表
    await page.waitForFunction(() => document.getElementById('statusPillText').textContent === '运行中', null, { timeout: 30000 });
    if ((await page.inputValue('#inputPort')) !== String(port1)) throw new Error('端口未回填');
    if ((await page.inputValue('#inputToken')) !== token1) throw new Error('密钥未回填');
    if ((await page.inputValue('#inputSaveDir')) !== saveDir) throw new Error('保存目录未回填');
    const addrs = await page.locator('#addrList .addr-row code').allTextContents();
    if (!addrs.some((u) => u.includes(`:${port1}`))) throw new Error('连接地址未显示端口：' + addrs.join(','));
    const hostname = await page.locator('#statHost').textContent();
    log('receiver running on', port1, '| addresses:', addrs.join(' , '), '| host:', hostname);
    await page.waitForFunction(() => /还没有收到备份/.test(document.getElementById('backupList').textContent), null, { timeout: 8000 });
    await page.screenshot({ path: path.join(shots, '01-idle.png') });

    // 2) 真实协议：测试连接 + 错误密钥 + 上传
    const base1 = `http://127.0.0.1:${port1}`;
    const ping = await request('GET', `${base1}/api/ping`, { headers: { 'x-backup-token': token1 } });
    if (ping.status !== 200 || ping.json.hostname !== hostname) throw new Error('ping 返回与界面主机名不一致');
    const badPing = await request('GET', `${base1}/api/ping`, { headers: { 'x-backup-token': 'wrong' } });
    if (badPing.status !== 401) throw new Error('错误密钥应返回 401');

    const payload1 = crypto.randomBytes(180 * 1024);
    const sha1 = crypto.createHash('sha256').update(payload1).digest('hex');
    const file1 = 'backup-20261219-140000-shutdown.zip';
    let r = await request(
      'PUT',
      `${base1}/api/upload?instance=${encodeURIComponent('生存服01')}&file=${encodeURIComponent(file1)}`,
      { headers: { 'x-backup-token': token1, 'x-backup-sha256': sha1, 'Content-Length': payload1.length }, body: payload1 }
    );
    if (r.status !== 200 || !r.json.ok) throw new Error('上传失败：' + JSON.stringify(r.json));
    await page.waitForFunction((name) => document.getElementById('backupList').textContent.includes(name), file1, { timeout: 15000 });
    await page.waitForFunction(() => /共 1 份/.test(document.getElementById('backupSummary').textContent), null, { timeout: 8000 });
    loggingAfterFirstUpload(await page.locator('#backupList').textContent());
    await page.screenshot({ path: path.join(shots, '02-received.png') });

    // 3) 界面修改端口与密钥并应用
    logging('saving new settings via UI...');
    await page.fill('#inputPort', String(port2));
    await page.fill('#inputToken', token2);
    await page.click('#btnSave');
    await page.waitForFunction(() => document.getElementById('toastWrap').textContent.includes('设置已保存并生效'), null, { timeout: 15000 });
    await page.waitForFunction(() => document.getElementById('statusPillText').textContent === '运行中', null, { timeout: 15000 });
    await page.waitForFunction((p) => document.getElementById('statPort').textContent === String(p), port2, { timeout: 8000 });
    // 旧端口关闭
    let oldClosed = false;
    try {
      await request('GET', `${base1}/api/ping`, { headers: { 'x-backup-token': token1 } });
    } catch (_) {
      oldClosed = true;
    }
    if (!oldClosed) throw new Error('修改端口后旧端口仍在监听');
    // 新端口 + 新密钥上传
    const base2 = `http://127.0.0.1:${port2}`;
    const pong = await request('GET', `${base2}/api/ping`, { headers: { 'x-backup-token': token2 } });
    if (pong.status !== 200) throw new Error('新端口 ping 失败');
    const payload2 = crypto.randomBytes(96 * 1024);
    const sha2 = crypto.createHash('sha256').update(payload2).digest('hex');
    const file2 = 'backup-20261219-140100-scheduled.zip';
    r = await request(
      'PUT',
      `${base2}/api/upload?instance=${encodeURIComponent('生存服02')}&file=${encodeURIComponent(file2)}`,
      { headers: { 'x-backup-token': token2, 'x-backup-sha256': sha2, 'Content-Length': payload2.length }, body: payload2 }
    );
    if (r.status !== 200 || !r.json.ok) throw new Error('新端口上传失败：' + JSON.stringify(r.json));
    await page.waitForFunction((name) => document.getElementById('backupList').textContent.includes(name), file2, { timeout: 15000 });
    await page.waitForFunction(() => /共 2 份/.test(document.getElementById('backupSummary').textContent), null, { timeout: 8000 });
    const savedFile2 = path.join(saveDir, '生存服02', file2);
    if (!fs.existsSync(savedFile2)) throw new Error('新上传文件未落盘');
    if (crypto.createHash('sha256').update(fs.readFileSync(savedFile2)).digest('hex') !== sha2) throw new Error('落盘内容 SHA-256 不一致');
    log('second upload ok on new port:', file2);
    await page.screenshot({ path: path.join(shots, '03-after-save.png') });

    // 4) 停止 / 启动接收
    await page.click('#btnToggle');
    await page.waitForFunction(() => document.getElementById('statusPillText').textContent === '已停止', null, { timeout: 15000 });
    let stopped = false;
    try {
      await request('GET', `${base2}/api/ping`, { headers: { 'x-backup-token': token2 } });
    } catch (_) {
      stopped = true;
    }
    if (!stopped) throw new Error('停止后端口仍在监听');
    await page.click('#btnToggle');
    await page.waitForFunction(() => document.getElementById('statusPillText').textContent === '运行中', null, { timeout: 15000 });
    const started = await request('GET', `${base2}/api/ping`, { headers: { 'x-backup-token': token2 } });
    if (started.status !== 200) throw new Error('重新启动后 ping 失败');
    log('stop/start toggle ok');

    // 5) 删除一条备份（确认框 → 回收站）
    page.once('dialog', (d) => d.accept());
    const rowsBefore = await page.locator('#backupList .backup-row').count();
    await page.locator('#backupList .backup-row').first().locator('[data-act="delete"]').click();
    await page.waitForFunction((n) => document.querySelectorAll('#backupList .backup-row').length === n - 1, rowsBefore, { timeout: 15000 });
    if (fs.existsSync(savedFile2)) throw new Error('删除后文件仍然存在');
    log('delete backup ok; remaining row count =', rowsBefore - 1);
    await page.screenshot({ path: path.join(shots, '04-after-delete.png') });

    // 6) 关闭窗口自动退出
    await page.evaluate(() => window.close());
    const closeAt = Date.now();
    while (!exited && Date.now() - closeAt < 20000) await sleep(300);
    if (!exited) throw new Error('关闭窗口后接收端未退出');
    if (exitCode !== 0) throw new Error('退出码非 0：' + exitCode);
    if (pageErrors.length) throw new Error('页面脚本错误：' + pageErrors.join(' | '));
    log('RECEIVER UI SMOKE OK');
  } finally {
    await browser?.close().catch(() => {});
    if (!exited) {
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch (_) {
        // 忽略
      }
    }
  }
}

function logging(...args) {
  console.log(...args);
}
function loggingAfterFirstUpload(text) {
  if (!/生存服01/.test(text) || !/shutdown\.zip/.test(text)) throw new Error('界面未显示实例标签或文件名：' + text.slice(0, 200));
  log('first upload shown in UI');
}

main().catch((error) => {
  console.error('RECEIVER UI SMOKE FAILED:', error.message);
  process.exit(1);
});
