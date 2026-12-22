'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const {
  ReceiverConfigStore,
  ReceiverConfigError,
  normalizeLoaded,
  validatePort,
  validateToken,
  validateSaveDir,
} = require('../src/main/config');
const {
  BackupReceiver,
  listReceived,
  sanitizeSegment,
  sanitizeFileName,
  MAX_UPLOAD_BYTES,
} = require('../src/main/receiver-server');

const TMP_ROOT = path.join(__dirname, '.tmp', `unit-${process.pid}`);
let seq = 0;
function tmpDir(name) {
  const dir = path.join(TMP_ROOT, `${name}-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
test.after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch (_) {
    // 忽略
  }
});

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
        resolve({ status: res.statusCode, headers: res.headers, buf, json });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('config: 默认值、校验、保存与损坏容错', async () => {
  const dataDir = tmpDir('rx-cfg');
  const documentsDir = tmpDir('rx-docs');
  const def = normalizeLoaded(null, { dataDir, documentsDir });
  assert.equal(def.port, 8765);
  assert.match(def.token, /^[a-f0-9]{16}$/);
  assert.equal(def.saveDir, path.join(documentsDir, 'MC-Backup-Receiver'));

  // 非法字段回退默认
  const bad = normalizeLoaded({ port: 80, token: 'a b', saveDir: 'C:\\' }, { dataDir, documentsDir });
  assert.equal(bad.port, 8765);
  assert.match(bad.token, /^[a-f0-9]{16}$/);
  assert.equal(bad.saveDir, path.join(documentsDir, 'MC-Backup-Receiver'));

  assert.throws(() => validatePort(80), ReceiverConfigError);
  assert.throws(() => validatePort(70000), ReceiverConfigError);
  assert.throws(() => validateToken('abc'), /长度/);
  assert.throws(() => validateToken('ab cd'), /空格|字符/);
  assert.throws(() => validateSaveDir('C:\\'), /根目录/);
  assert.equal(validateToken('  MySecret_2026  '), 'MySecret_2026');

  const store = new ReceiverConfigStore({ dataDir, documentsDir, file: path.join(dataDir, 'config.json') });
  await store.load();
  const first = store.get();
  assert.equal(first.port, 8765);
  assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), true);
  assert.equal(fs.existsSync(first.saveDir), true);

  const newSave = path.join(tmpDir('rx-new-save'), 'nested', 'backups');
  const updated = await store.update({ port: 18876, token: 'new-token-123', saveDir: newSave });
  assert.equal(updated.port, 18876);
  assert.equal(updated.token, 'new-token-123');
  assert.equal(updated.saveDir, newSave);
  assert.equal(fs.existsSync(newSave), true);
  assert.throws(() => store.validatePatch({ port: 1 }), ReceiverConfigError);
  assert.throws(() => store.validatePatch({ saveDir: '' }), /不能为空/);

  // 重新加载已保存值
  const store2 = new ReceiverConfigStore({ dataDir, documentsDir, file: path.join(dataDir, 'config.json') });
  await store2.load();
  assert.equal(store2.get().port, 18876);
  assert.equal(store2.get().token, 'new-token-123');

  // 文件内容是损坏 JSON 时仍可加载默认并重写
  const brokenDir = tmpDir('rx-broken');
  fs.writeFileSync(path.join(brokenDir, 'config.json'), '{not json', 'utf8');
  const store3 = new ReceiverConfigStore({ dataDir: brokenDir, documentsDir, file: path.join(brokenDir, 'config.json') });
  await store3.load();
  assert.equal(store3.get().port, 8765);
  assert.equal(store3.get().saveDir, path.join(documentsDir, 'MC-Backup-Receiver'));
});

test('receiver-server: 标签/文件名清理与上传路径不可越界', () => {
  assert.equal(sanitizeSegment(' 生存服/01:测试* '), '生存服_01_测试_');
  assert.equal(sanitizeSegment('../../evil'), '_.._evil');
  assert.equal(sanitizeSegment(''), 'default');
  assert.equal(sanitizeSegment('CON'), '_CON');
  assert.equal(sanitizeSegment('a'.repeat(80)).length, 40);
  assert.equal(sanitizeFileName('backup-20261219-120000-manual.zip'), 'backup-20261219-120000-manual.zip');
  assert.equal(sanitizeFileName('../evil.zip'), '');
  assert.equal(sanitizeFileName('a/b.zip'), '');
  assert.equal(sanitizeFileName('run.BAT'), '');
  assert.equal(sanitizeFileName('backup..zip'), '');
  assert.equal(sanitizeFileName('x'.repeat(140) + '.zip'), '');
});

test('receiver-server: 鉴权、测试连接、上传/去重/冲突/校验、列表、下载与停止', async () => {
  const saveDir = tmpDir('rx-save');
  const token = 'secret-token-01';
  const cfg = { port: 0, token, saveDir };
  const receivedEvents = [];
  const logs = [];
  const receiver = new BackupReceiver({
    getConfig: () => cfg,
    version: '1.0.0',
    onLog: (e) => logs.push(e),
    onReceived: (meta) => receivedEvents.push(meta),
  });

  const stopped = await receiver.start();
  assert.equal(stopped.running, true);
  assert.ok(receiver.port > 0);
  const base = `http://127.0.0.1:${receiver.port}`;

  try {
    // ping：未带密钥 / 错误密钥 / 正确密钥
    let r = await request('GET', `${base}/api/ping`);
    assert.equal(r.status, 401);
    assert.equal(r.json.code, 'UNAUTHORIZED');
    r = await request('GET', `${base}/api/ping`, { headers: { 'x-backup-token': 'wrong' } });
    assert.equal(r.status, 401);
    r = await request('GET', `${base}/api/ping`, { headers: { 'x-backup-token': token } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.service, 'mc-backup-receiver');
    assert.equal(r.json.version, '1.0.0');
    assert.equal(r.json.port, receiver.port);
    assert.equal(r.json.hostname, os.hostname());

    // 上传：错误密钥
    const payload = crypto.randomBytes(300 * 1024);
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const fileName = 'backup-20261219-130000-manual.zip';
    const uploadUrl = (name = fileName, instance = '生存服/01') =>
      `${base}/api/upload?instance=${encodeURIComponent(instance)}&file=${encodeURIComponent(name)}`;
    const headers = { 'x-backup-token': token, 'x-backup-sha256': sha, 'Content-Length': payload.length };
    r = await request('PUT', uploadUrl(), { headers: { ...headers, 'x-backup-token': 'bad' }, body: payload });
    assert.equal(r.status, 401);
    assert.match(r.json.error, /密钥不正确/);
    assert.equal(fs.existsSync(path.join(saveDir, '生存服_01')), false, '错误密钥不应写入任何文件');

    // 上传成功
    r = await request('PUT', uploadUrl(), { headers, body: payload });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.file, fileName);
    assert.equal(r.json.instance, '生存服_01');
    assert.equal(r.json.size, payload.length);
    assert.equal(r.json.sha256, sha);
    assert.equal(r.json.duplicate, false);
    const savedPath = path.join(saveDir, '生存服_01', fileName);
    assert.equal(fs.existsSync(savedPath), true);
    assert.deepEqual(fs.readFileSync(savedPath), payload);
    const meta = JSON.parse(fs.readFileSync(`${savedPath}.meta.json`, 'utf8'));
    assert.equal(meta.sha256, sha);
    assert.equal(meta.size, payload.length);
    assert.equal(meta.file, fileName);
    assert.equal(meta.instance, '生存服_01');
    assert.equal(receivedEvents.length, 1);
    assert.equal(receivedEvents[0].sha256, sha);
    assert.equal(fs.readdirSync(path.join(saveDir, '生存服_01')).some((n) => n.endsWith('.part')), false, '临时文件应已清理');

    // 相同内容重复上传 → duplicate=true，不产生新文件
    r = await request('PUT', uploadUrl(), { headers, body: payload });
    assert.equal(r.status, 200);
    assert.equal(r.json.duplicate, true);
    assert.equal(receivedEvents.length, 1, '重复上传不应再次触发已接收事件');

    // 同名不同内容 → 409，旧文件不被覆盖
    const other = crypto.randomBytes(1024);
    const otherSha = crypto.createHash('sha256').update(other).digest('hex');
    r = await request('PUT', uploadUrl(), {
      headers: { 'x-backup-token': token, 'x-backup-sha256': otherSha, 'Content-Length': other.length },
      body: other,
    });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, 'CONFLICT');
    assert.deepEqual(fs.readFileSync(savedPath), payload);

    // SHA-256 不一致 → 422，不落盘
    const badName = 'backup-20261219-130001-manual.zip';
    r = await request('PUT', uploadUrl(badName), {
      headers: { 'x-backup-token': token, 'x-backup-sha256': sha, 'Content-Length': other.length },
      body: other,
    });
    assert.equal(r.status, 422);
    assert.equal(r.json.code, 'SHA_MISMATCH');
    assert.equal(fs.existsSync(path.join(saveDir, '生存服_01', badName)), false);

    // 缺少 SHA 头也可以接收（接收端自行计算）
    r = await request('PUT', uploadUrl('backup-20261219-130002-manual.zip'), {
      headers: { 'x-backup-token': token, 'Content-Length': other.length },
      body: other,
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.sha256, otherSha);

    // 非法文件名 / 路径穿越标签
    r = await request('PUT', `${base}/api/upload?instance=x&file=${encodeURIComponent('../evil.zip')}`, {
      headers: { 'x-backup-token': token, 'Content-Length': other.length },
      body: other,
    });
    assert.equal(r.status, 400);
    r = await request('PUT', uploadUrl('backup-20261219-130003-manual.zip', '../../evil'), {
      headers: { 'x-backup-token': token, 'x-backup-sha256': otherSha, 'Content-Length': other.length },
      body: other,
    });
    assert.equal(r.status, 200);
    for (const entry of fs.readdirSync(saveDir)) {
      assert.equal(path.resolve(saveDir, entry).startsWith(path.resolve(saveDir) + path.sep), true, '实例目录必须位于保存目录内');
    }
    assert.equal(fs.existsSync(path.join(saveDir, '_.._evil', 'backup-20261219-130003-manual.zip')), true);

    // 列表接口与 listReceived 一致
    r = await request('GET', `${base}/api/backups`, { headers: { 'x-backup-token': token } });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    const listed = await listReceived(saveDir);
    assert.equal(r.json.count, listed.length);
    assert.equal(listed.length, 3);
    assert.equal(listed.some((b) => b.file === fileName && b.sha256 === sha && b.instance === '生存服_01'), true);

    // 下载接口
    r = await request('GET', `${base}/api/download?instance=${encodeURIComponent('生存服_01')}&file=${encodeURIComponent(fileName)}`, {
      headers: { 'x-backup-token': token },
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/zip');
    assert.deepEqual(r.buf, payload);
    r = await request('GET', `${base}/api/download?instance=${encodeURIComponent('生存服_01')}&file=backup-20990101-000000-manual.zip`, {
      headers: { 'x-backup-token': token },
    });
    assert.equal(r.status, 404);

    // 未知接口
    r = await request('GET', `${base}/api/unknown`, { headers: { 'x-backup-token': token } });
    assert.equal(r.status, 404);

    // 端口被占用时 start 返回错误而非崩溃
    const second = new BackupReceiver({ getConfig: () => ({ port: receiver.port, token, saveDir }), version: '1.0.0' });
    const secondStatus = await second.start();
    assert.equal(secondStatus.running, false);
    assert.match(secondStatus.error, /占用/);
    await second.stop();

    // 停止服务
    await receiver.stop();
    assert.equal(receiver.isRunning(), false);
    await assert.rejects(() => request('GET', `${base}/api/ping`, { headers: { 'x-backup-token': token } }));
    assert.ok(MAX_UPLOAD_BYTES >= 1024 * 1024 * 1024);
    assert.ok(logs.some((l) => /已接收备份/.test(l.message)));
  } finally {
    await receiver.stop();
  }
});
