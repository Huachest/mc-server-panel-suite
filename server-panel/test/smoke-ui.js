'use strict';

/**
 * 独立面板界面冒烟（开发模式 Electron + 测试用 Mock 服务端）：
 * 新建实例 → 启动 → 控制台命令 → 文件管理（上传/编辑/新建）→ 玩家 → 设置 & server.properties
 * → 立即备份 → 计划任务（下一分钟自动备份）→ 停止（关服自动备份）→ 恢复备份 → 关闭退出
 */
const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const smokeExe = process.env.SMOKE_EXE ? path.resolve(process.env.SMOKE_EXE) : null;
const launchExe = smokeExe || path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const launchArgs = smokeExe ? [] : ['.'];
const smokeRoot = path.join(ROOT, 'test', '.smoke');
const dataDir = path.join(smokeRoot, 'data');
const serverDir = path.join(smokeRoot, 'server');
const shots = path.join(ROOT, 'test', '.smoke', 'shots');
const port = 9343;

function log(...args) {
  console.log(...args);
}

async function waitFor(fn, { timeout = 20000, interval = 200, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, interval));
  }
}

function hhmm(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getHours())}:${p(date.getMinutes())}`;
}

(async () => {
  fs.rmSync(smokeRoot, { recursive: true, force: true });
  fs.mkdirSync(shots, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(serverDir, 'mods'), { recursive: true });
  fs.mkdirSync(path.join(serverDir, 'world'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'test', 'fixtures', 'mock-server.jar'), path.join(serverDir, 'server.jar'));
  fs.writeFileSync(path.join(serverDir, 'eula.txt'), 'eula=true\n');
  fs.writeFileSync(path.join(serverDir, 'server.properties'), '#Minecraft server properties\nmotd=A Minecraft Server\nserver-port=25599\nmax-players=20\nonline-mode=false\nwhite-list=false\nlevel-name=world\n');
  fs.writeFileSync(path.join(serverDir, 'mods', 'demo-mod.jar'), 'fake-mod-content');
  fs.writeFileSync(path.join(serverDir, 'world', 'level.dat'), 'LEVEL-SMOKE');
  fs.writeFileSync(path.join(serverDir, 'notes.txt'), 'hello panel');

  // 模拟备份接收端（与 MC-Backup-Receiver 协议一致）：测试连接 + 上传 + 落盘
  const remoteToken = 'smoke-remote-token';
  const remotePort = 18766;
  const remoteDir = path.join(smokeRoot, 'remote-received');
  const remoteReceived = [];
  const remoteServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if ((req.headers['x-backup-token'] || '') !== remoteToken) {
      return send(401, { ok: false, code: 'UNAUTHORIZED', error: '密钥不正确或未提供密钥。' });
    }
    if (req.method === 'GET' && u.pathname === '/api/ping') {
      return send(200, { ok: true, service: 'mc-backup-receiver', version: '1.0.0', hostname: 'SMOKE-RECEIVER', port: remotePort });
    }
    if (req.method === 'PUT' && u.pathname === '/api/upload') {
      const instance = u.searchParams.get('instance') || 'default';
      const file = u.searchParams.get('file') || '';
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const sha = crypto.createHash('sha256').update(body).digest('hex');
        if (!file || /[\\/]/.test(file) || /[\\/]/.test(instance) || instance.includes('..')) {
          return send(400, { ok: false, error: '名称非法。' });
        }
        const dir = path.join(remoteDir, instance);
        fs.mkdirSync(dir, { recursive: true });
        const full = path.join(dir, file);
        const duplicate = fs.existsSync(full) && crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex') === sha;
        if (!duplicate) fs.writeFileSync(full, body);
        remoteReceived.push({ instance, file, size: body.length, sha, duplicate, at: Date.now() });
        return send(200, { ok: true, file, instance, size: body.length, sha256: sha, duplicate, receivedAt: new Date().toISOString() });
      });
      return undefined;
    }
    return send(404, { ok: false, error: '未知接口。' });
  });
  await new Promise((resolve) => remoteServer.listen(remotePort, '127.0.0.1', resolve));

  const env = { ...process.env, MCSERVERPANEL_DEBUG_PORT: String(port), MCSERVERPANEL_DATA_DIR: dataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = spawn(launchExe, launchArgs, { cwd: smokeExe ? path.dirname(smokeExe) : ROOT, env, stdio: 'ignore', windowsHide: false });
  let exited = false;
  let exitCode = null;
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
    log('electron exited, code =', code);
  });

  let browser;
  try {
    const t0 = Date.now();
    let up = false;
    while (Date.now() - t0 < 60000) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) {
          up = true;
          break;
        }
      } catch (_) {
        // 等待
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 400));
    }
    if (!up) throw new Error('Electron CDP 未就绪');
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    let page = null;
    for (let i = 0; i < 80 && !page; i++) {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          // eslint-disable-next-line no-await-in-loop
          if ((await p.title()).includes('MC')) page = p;
        }
      }
      if (!page) await new Promise((r) => setTimeout(r, 300));
    }
    if (!page) throw new Error('未找到主页面');
    const pageErrors = [];
    page.on('pageerror', (e) => {
      pageErrors.push(e.message);
      log('[pageerror]', e.message);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') log('[console.error]', msg.text());
    });

    // 1) 空状态 → 新建实例
    await page.waitForSelector('#emptyState:not(.hidden)', { timeout: 30000 });
    log('empty state ok');
    await page.click('#btnEmptyAdd');
    await page.waitForSelector('#modalOverlay:not(.hidden)');
    await page.fill('#modalInstName', '测试生存服');
    await page.fill('#modalInstDir', serverDir);
    await page.click('#modalConfirm');
    await page.waitForSelector('#instView:not(.hidden)', { timeout: 30000 });
    await page.waitForFunction(() => document.getElementById('instName').textContent === '测试生存服', null, { timeout: 10000 });
    await page.waitForTimeout(500);
    log('instance created:', await page.locator('#instName').textContent(), '| path:', await page.locator('#instPath').textContent());
    await page.screenshot({ path: path.join(shots, '01-control-idle.png') });

    // 2) 启动服务端
    await page.click('#btnStart');
    await page.waitForFunction(() => document.getElementById('instStatusPill').textContent === '运行中', null, { timeout: 60000 });
    await page.waitForFunction(() => /Done \(/.test(document.getElementById('logBody').textContent), null, { timeout: 30000 });
    log('server running, launch:', (await page.locator('#statLaunch').textContent()).trim(), '| java:', (await page.locator('#statJava').textContent()).trim());
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(shots, '02-console-running.png') });

    // 3) 控制台命令
    if (await page.locator('#inputCommand').isDisabled()) throw new Error('运行中命令输入框应可用');
    await page.fill('#inputCommand', 'list');
    await page.press('#inputCommand', 'Enter');
    await page.waitForFunction(() => /Console command received: list|0 of a max of 20 players online/.test(document.getElementById('logBody').textContent), null, { timeout: 10000 });
    if ((await page.inputValue('#inputCommand')).trim() !== '') throw new Error('发送后输入框未清空');
    log('console command list ok');

    // 4) 文件：列表、上传（已去除改名 / 下载 / 编辑按钮）
    await page.click('.tab[data-tab="files"]');
    await page.waitForSelector('.file-row', { timeout: 10000 });
    const fileRows = await page.locator('.file-row').count();
    if (fileRows < 4) throw new Error('文件列表行数不足：' + fileRows);
    const removedActs = await page.locator('#fileList [data-act="edit"], #fileList [data-act="download"], #fileList [data-act="rename"]').count();
    if (removedActs !== 0) throw new Error('文件列表仍存在改名/下载/编辑按钮：' + removedActs);
    log('file actions cleaned (rename/download/edit removed)');

    const uploadFile = path.join(smokeRoot, 'upload-test.jar');
    fs.writeFileSync(uploadFile, 'UPLOAD-DATA-123');
    await page.setInputFiles('#fileInput', uploadFile);
    await page.waitForFunction(() => /upload-test\.jar/.test(document.body.textContent), null, { timeout: 10000 });
    if (!fs.existsSync(path.join(serverDir, 'upload-test.jar'))) throw new Error('上传文件失败');
    log('file upload ok');
    await page.screenshot({ path: path.join(shots, '03-files.png') });

    // 5) 设置：检查 Java/属性并修改 server.properties + 实例名称
    await page.click('.tab[data-tab="settings"]');
    await page.waitForSelector('#propsList .prop-row', { timeout: 15000 });
    await page.waitForFunction(() => /Java \d/.test(document.getElementById('javaHint').textContent), null, { timeout: 15000 });
    log('java hint:', (await page.locator('#javaHint').textContent()).trim());
    // boolean 属性应为开关形式；切换 online-mode 后保存应写回 true
    const boolSwitch = page.locator('.prop-switch').filter({ has: page.locator('input[data-prop-key="online-mode"]') });
    if ((await boolSwitch.count()) !== 1) throw new Error('online-mode 未渲染为开关');
    if (await page.locator('#propsList input[type="checkbox"][data-prop-key="online-mode"]').isChecked()) {
      throw new Error('online-mode 初始应关闭（false）');
    }
    await boolSwitch.click();
    if (!(await page.locator('#propsList input[type="checkbox"][data-prop-key="online-mode"]').isChecked())) throw new Error('点击开关后 online-mode 未变为 true');
    await page.fill('#propsList input[data-prop-key="motd"]', 'Hello Panel Smoke');
    await page.fill('#propsList input[data-prop-key="max-players"]', '30');
    await page.fill('#newPropKey', 'view-distance');
    await page.fill('#newPropValue', '8');
    await page.click('#btnAddProp');
    await page.click('#btnSaveProps');
    await page.waitForFunction(() => document.getElementById('toastContainer').textContent.includes('server.properties 已保存'), null, { timeout: 10000 });
    const propsText = fs.readFileSync(path.join(serverDir, 'server.properties'), 'utf8');
    if (!propsText.includes('motd=Hello Panel Smoke') || !propsText.includes('max-players=30') || !propsText.includes('view-distance=8') || !propsText.includes('online-mode=true')) throw new Error('server.properties 保存内容不符');
    if (!propsText.includes('#Minecraft server properties')) throw new Error('server.properties 注释丢失');
    log('server.properties save ok');

    // 运行中修改名称应允许（其他运行参数未变）
    await page.fill('#setName', '测试生存服 2');
    await page.click('#btnSaveSettings');
    await page.waitForFunction(() => document.getElementById('instName').textContent === '测试生存服 2', null, { timeout: 10000 });
    log('rename while running ok');

    // 5.5) 侧栏实例列表：运行中禁止删除；修改名称（侧栏按钮 + 弹窗）
    if ((await page.locator('.instance-item.active [data-inst-action="rename"], .instance-item.active [data-inst-action="delete"]').count()) !== 2) throw new Error('侧栏实例缺少改名/删除按钮');
    await page.locator('.instance-item.active [data-inst-action="delete"]').click();
    await page.waitForFunction(() => document.getElementById('toastContainer').textContent.includes('请先停止服务端再删除实例'), null, { timeout: 5000 });
    if (await page.locator('#modalOverlay:not(.hidden)').count()) throw new Error('运行中点击删除不应弹出确认框');
    log('sidebar delete blocked while running ok');

    await page.locator('.instance-item.active [data-inst-action="rename"]').click();
    await page.waitForSelector('#modalOverlay:not(.hidden)');
    await page.fill('#modalInput', '测试生存服 侧栏改名');
    await page.click('#modalConfirm');
    await page.waitForFunction(() => document.getElementById('instName').textContent === '测试生存服 侧栏改名' && document.querySelector('.instance-item.active .inst-item-name')?.textContent === '测试生存服 侧栏改名', null, { timeout: 10000 });
    if ((await page.inputValue('#setName')) !== '测试生存服 侧栏改名') throw new Error('侧栏改名后设置页名称未同步');
    log('sidebar rename ok');
    await page.screenshot({ path: path.join(shots, '04-settings.png') });

    // 6) 玩家
    await page.click('.tab[data-tab="players"]');
    await page.waitForSelector('#opList .player-row, #opList .player-empty', { timeout: 10000 });
    await page.fill('#opName', 'Steve');
    await page.selectOption('#opLevel', '3');
    await page.click('#btnAddOp');
    await page.fill('#whiteName', 'Alex');
    await page.click('#btnAddWhitelist');
    await page.fill('#banName', 'Griefer');
    await page.fill('#banReason', '测试封禁');
    await page.click('#btnAddBan');
    await page.waitForFunction(() => document.querySelectorAll('#opList .player-row').length === 1 && document.querySelectorAll('#whitelistList .player-row').length === 1 && document.querySelectorAll('#banList .player-row').length === 1, null, { timeout: 10000 });
    const ops = JSON.parse(fs.readFileSync(path.join(serverDir, 'ops.json'), 'utf8'));
    const wl = JSON.parse(fs.readFileSync(path.join(serverDir, 'whitelist.json'), 'utf8'));
    const ban = JSON.parse(fs.readFileSync(path.join(serverDir, 'banned-players.json'), 'utf8'));
    if (ops[0].name !== 'Steve' || ops[0].level !== 3 || wl[0].name !== 'Alex' || ban[0].name !== 'Griefer') throw new Error('玩家文件写入不符');
    log('players ok:', ops[0].uuid, wl[0].uuid);
    await page.screenshot({ path: path.join(shots, '05-players.png') });

    // 7) 备份：立即备份（运行中会先 save-all）
    await page.click('.tab[data-tab="backups"]');
    await page.waitForSelector('#backupList .backup-row, #backupList .backup-empty', { timeout: 10000 });
    await page.click('#btnCreateBackup');
    await page.waitForFunction(() => document.querySelectorAll('#backupList .backup-row').length >= 1, null, { timeout: 20000 });
    await page.waitForFunction(() => !document.getElementById('btnCreateBackup').disabled, null, { timeout: 20000 });
    const backupNames1 = await page.locator('#backupList .backup-name').allTextContents();
    log('manual backup created:', backupNames1.join(', '));
    if (!backupNames1.some((n) => n.includes('-manual.zip'))) throw new Error('缺少手动备份');
    await page.screenshot({ path: path.join(shots, '06-backups.png') });

    // 8) 计划任务：设为下一分钟自动备份并等待触发
    await page.click('.tab[data-tab="schedule"]');
    await page.waitForTimeout(300);
    const targetTime = hhmm(new Date(Date.now() + 60000));
    await page.evaluate(() => {
      const cb = document.getElementById('schBackupEnabled');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await page.fill('#schBackupTime', targetTime);
    log('schedule backup set at', targetTime);
    await page.click('#btnSaveSchedule');
    await page.waitForFunction(() => document.getElementById('toastContainer').textContent.includes('计划任务已保存'), null, { timeout: 10000 });
    await page.screenshot({ path: path.join(shots, '07-schedule.png') });
    const schedDeadline = Date.now() + 95000;
    let scheduledFired = false;
    while (Date.now() < schedDeadline) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 2500));
      // 读取备份目录中是否存在 scheduled 备份
      const backupDir = path.join(dataDir, 'backups');
      let found = false;
      if (fs.existsSync(backupDir)) {
        for (const inst of fs.readdirSync(backupDir)) {
          const d = path.join(backupDir, inst);
          if (fs.existsSync(d) && fs.readdirSync(d).some((f) => f.includes('-scheduled'))) found = true;
        }
      }
      if (found) {
        scheduledFired = true;
        break;
      }
    }
    if (!scheduledFired) throw new Error('定时备份未在预期内触发（时间 ' + targetTime + '）');
    log('scheduled backup fired ok');

    // 9) 停止服务端 → 自动备份（关服）
    await page.click('.tab[data-tab="console"]');
    await page.waitForTimeout(300);
    await page.click('#btnStop');
    await page.waitForFunction(() => document.getElementById('instStatusPill').textContent === '已停止', null, { timeout: 40000 });
    // 等待自动备份出现在备份目录并出现在列表
    await page.click('.tab[data-tab="backups"]');
    const stopDeadline = Date.now() + 30000;
    let shutdownBackup = null;
    while (Date.now() < stopDeadline) {
      // eslint-disable-next-line no-await-in-loop
      const names = await page.evaluate(async () => {
        const st = await window.panel.getState();
        const active = st.data.instances.find((i) => i.id === st.data.activeId);
        const res = await window.panel.listBackups(active.id);
        return res.ok ? res.data.map((b) => b.file) : [];
      });
      if (names.some((n) => n.includes('-shutdown.zip'))) {
        shutdownBackup = names.find((n) => n.includes('-shutdown.zip'));
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!shutdownBackup) throw new Error('关服自动备份未生成');
    log('shutdown auto backup ok:', shutdownBackup);
    await page.click('#btnRefreshBackups');
    await page.waitForFunction((name) => document.getElementById('backupList').textContent.includes(name), shutdownBackup, { timeout: 10000 });
    await page.screenshot({ path: path.join(shots, '08-backups-after-stop.png') });

    // 9.5) 远程备份上传：错误密钥提示 → 正确密钥测试连接 → 保存 → 手动上传 → 自动上传
    await page.fill('#remoteUrl', `http://127.0.0.1:${remotePort}`);
    await page.fill('#remoteToken', 'wrong-secret');
    await page.click('#btnTestRemote');
    await page.waitForFunction(() => /密钥不正确/.test(document.getElementById('remoteMsg').textContent), null, { timeout: 12000 });
    log('remote wrong token handled:', (await page.locator('#remoteMsg').textContent()).trim().slice(0, 70));
    await page.fill('#remoteToken', remoteToken);
    await page.click('#btnTestRemote');
    await page.waitForFunction(() => /连接成功/.test(document.getElementById('remoteMsg').textContent), null, { timeout: 12000 });
    log('remote test ok:', (await page.locator('#remoteMsg').textContent()).trim());
    await page.check('#remoteAuto');
    await page.fill('#remoteLabel', '生存服01');
    await page.click('#btnSaveRemote');
    await page.waitForFunction(() => document.getElementById('toastContainer').textContent.includes('远程上传设置已保存'), null, { timeout: 10000 });
    await page.waitForFunction(() => document.getElementById('remoteSavedTag').textContent.includes('已配置'), null, { timeout: 10000 });

    const uploadRow = page.locator(`.backup-row:has(.backup-name:text-is("${shutdownBackup}"))`);
    await uploadRow.locator('[data-backup-act="upload"]').click();
    await page.waitForFunction(
      (name) => {
        const t = document.getElementById('remoteMsg').textContent;
        return t.includes('上传成功') && t.includes(name);
      },
      shutdownBackup,
      { timeout: 30000 }
    );
    const uploadedPath = path.join(remoteDir, '生存服01', shutdownBackup);
    if (!fs.existsSync(uploadedPath)) throw new Error('接收端未收到手动上传的备份');
    const backupRoot = path.join(dataDir, 'backups');
    const instBackupDir = path.join(backupRoot, fs.readdirSync(backupRoot)[0]);
    const localSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(instBackupDir, shutdownBackup))).digest('hex');
    const remoteSha = crypto.createHash('sha256').update(fs.readFileSync(uploadedPath)).digest('hex');
    if (localSha !== remoteSha) throw new Error('接收端保存的备份内容与本地不一致');
    log('manual remote upload ok:', shutdownBackup, '->', path.basename(uploadedPath));
    await page.screenshot({ path: path.join(shots, '09-remote-upload.png') });

    // 开启自动上传后：立即备份完成会自动上传到接收端
    await page.click('#btnCreateBackup');
    await page.waitForFunction(() => !document.getElementById('btnCreateBackup').disabled, null, { timeout: 30000 });
    await waitFor(() => remoteReceived.some((r) => r.file.endsWith('-manual.zip') && r.instance === '生存服01' && r.file !== shutdownBackup), { timeout: 30000, label: '手动备份自动上传到接收端' });
    const autoUploaded = remoteReceived.find((r) => r.file.endsWith('-manual.zip') && r.instance === '生存服01' && r.file !== shutdownBackup);
    log('auto remote upload ok:', autoUploaded.file, autoUploaded.size, 'bytes');
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(shots, '10-remote-auto.png') });

    // 10) 恢复备份（修改文件后恢复）
    fs.writeFileSync(path.join(serverDir, 'world', 'level.dat'), 'CHANGED-AFTER-BACKUP');
    fs.writeFileSync(path.join(serverDir, 'extra-after.txt'), 'EXTRA');
    const restoreRow = page.locator(`.backup-row:has(.backup-name:text-is("${shutdownBackup}"))`);
    await restoreRow.locator('[data-backup-act="restore"]').click();
    await page.waitForSelector('#modalOverlay:not(.hidden)');
    await page.click('#modalConfirm');
    await page.waitForFunction(() => document.getElementById('modalOverlay').classList.contains('hidden'), null, { timeout: 30000 });
    await page.waitForFunction(() => document.getElementById('toastContainer').textContent.includes('已恢复备份'), null, { timeout: 20000 });
    if (fs.readFileSync(path.join(serverDir, 'world', 'level.dat'), 'utf8') === 'CHANGED-AFTER-BACKUP') throw new Error('恢复备份后 world/level.dat 未还原');
    if (fs.existsSync(path.join(serverDir, 'extra-after.txt'))) throw new Error('恢复备份后多余文件仍存在');
    log('restore backup ok; files restored');

    // 11) 从侧栏删除实例：仅移除列表配置，不删除服务端文件夹
    await page.locator('.instance-item.active [data-inst-action="delete"]').click();
    await page.waitForSelector('#modalOverlay:not(.hidden)');
    const deleteModalText = await page.locator('#modalBody').textContent();
    if (!deleteModalText.includes('不会删除服务端文件夹')) throw new Error('删除确认未提示不会删除服务端文件夹');
    await page.screenshot({ path: path.join(shots, '11-sidebar-delete-confirm.png') });
    await page.click('#modalConfirm');
    await page.waitForFunction(() => !document.getElementById('emptyState').classList.contains('hidden'), null, { timeout: 10000 });
    const leftInstances = await page.evaluate(async () => (await window.panel.getState()).data.instances.length);
    if (leftInstances !== 0) throw new Error('侧栏删除后实例列表未清空：' + leftInstances);
    if (!fs.existsSync(path.join(serverDir, 'server.jar'))) throw new Error('删除实例不应删除服务端文件夹');
    log('sidebar delete instance ok; server folder kept');

    // 12) 关闭窗口自动退出
    await page.evaluate(() => window.close());
    const closeAt = Date.now();
    while (!exited && Date.now() - closeAt < 20000) await new Promise((r) => setTimeout(r, 300));
    if (!exited) throw new Error('关闭窗口后程序未退出');
    if (exitCode !== 0) throw new Error('退出码非 0：' + exitCode);
    if (pageErrors.length) throw new Error('页面脚本错误：' + pageErrors.join(' | '));
    log('SMOKE UI OK');
  } finally {
    await browser?.close().catch(() => {});
    remoteServer.closeAllConnections?.();
    await new Promise((resolve) => remoteServer.close(() => resolve()));
    if (!exited) {
      try {
        execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } catch (_) {
        // 忽略
      }
    }
  }
})().catch((error) => {
  console.error('SMOKE UI FAILED:', error.message);
  process.exit(1);
});
