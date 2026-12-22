'use strict';
/** 快速预览：复用 smoke 数据目录截图各页面（不修改数据），验证样式。 */
const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const dataDir = path.join(ROOT, 'test', '.smoke', 'data');
const shots = path.join(ROOT, 'test', '.smoke', 'shots');
const port = 9344;
(async () => {
  const env = { ...process.env, MCSERVERPANEL_DEBUG_PORT: String(port), MCSERVERPANEL_DATA_DIR: dataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const child = spawn(path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe'), ['.'], { cwd: ROOT, env, stdio: 'ignore' });
  let exited = false;
  child.on('exit', () => { exited = true; });
  let browser;
  try {
    let up = false;
    for (let i = 0; i < 80 && !up; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) up = true; else await new Promise((r2) => setTimeout(r2, 300));
      } catch (_) { await new Promise((r2) => setTimeout(r2, 300)); }
    }
    if (!up) throw new Error('CDP 未就绪');
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    let page = null;
    for (let i = 0; i < 60 && !page; i++) {
      for (const ctx of browser.contexts()) for (const p of ctx.pages()) if ((await p.title()).includes('MC')) page = p;
      if (!page) await new Promise((r) => setTimeout(r, 300));
    }
    await page.waitForSelector('#instView:not(.hidden)', { timeout: 30000 });
    await page.waitForTimeout(700);
    for (const tab of ['console', 'files', 'players', 'backups', 'settings', 'schedule']) {
      await page.click(`.tab[data-tab="${tab}"]`);
      await page.waitForTimeout(700);
      await page.screenshot({ path: path.join(shots, `preview-${tab}.png`) });
    }
    // 触发一个 toast 看位置（拦截校验提示，不产生副作用）
    await page.click('.tab[data-tab="console"]');
    await page.waitForTimeout(300);
    await page.click('.tab[data-tab="backups"]');
    await page.waitForTimeout(400);
    await page.fill('#backupKeepInput', '999');
    await page.click('#btnSaveBackupConfig');
    await page.waitForFunction(() => document.getElementById('toastContainer').textContent.includes('保留份数'), null, { timeout: 5000 });
    await page.screenshot({ path: path.join(shots, 'preview-toast.png') });
    console.log('toast text:', (await page.locator('#toastContainer').textContent()).trim().slice(0, 120));
    await page.evaluate(() => window.close());
    for (let i = 0; i < 60 && !exited; i++) await new Promise((r) => setTimeout(r, 300));
    console.log('preview done, exited:', exited);
  } finally {
    await browser?.close().catch(() => {});
    if (!exited) { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {} }
  }
})().catch((e) => { console.error('preview failed:', e.message); process.exit(1); });
