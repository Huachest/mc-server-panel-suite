'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const { ConfigStore, ConfigError, validateInstancePatch, normalizeLoaded } = require('../src/main/config');
const { parseProperties, updateProperties, defaultPropertiesText } = require('../src/main/properties');
const players = require('../src/main/players');
const { resolveLaunch, findJar, findForgeArgs } = require('../src/main/launch');
const backupMod = require('../src/main/backup');
const filesMod = require('../src/main/files');
const { splitArgs, stripAnsi } = require('../src/main/server-manager');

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

test('config: 新增/校验/重复目录/更新/删除实例', async () => {
  const dataDir = tmpDir('cfg');
  const dirA = tmpDir('srv-a');
  const dirB = tmpDir('srv-b');
  const store = new ConfigStore({ dataDir, file: path.join(dataDir, 'config.json') });
  await store.load();
  assert.equal(store.get().instances.length, 0);

  const a = await store.addInstance({ name: ' 生存服 ', dir: dirA });
  assert.equal(a.name, '生存服');
  assert.equal(a.dir, path.resolve(dirA));
  assert.equal(a.memoryMb, 4096);
  assert.equal(a.launchMode, 'auto');
  assert.equal(store.get().activeId, a.id);

  await assert.rejects(() => store.addInstance({ name: '重复', dir: dirA }), /已经被其他实例使用/);
  assert.throws(() => validateInstancePatch({ memoryMb: 128 }, { partial: true }), ConfigError);
  assert.throws(() => validateInstancePatch({ name: '' }, { partial: true }), ConfigError);
  assert.throws(() => validateInstancePatch({ jarName: 'dir/server.jar' }, { partial: true }), ConfigError);
  assert.throws(() => validateInstancePatch({ schedule: { backupTime: '25:00' } }, { partial: true }), ConfigError);

  const updated = await store.updateInstance(a.id, {
    name: '生存服 2',
    memoryMb: 8192,
    launchMode: 'forge',
    backupKeep: 8,
    autoBackupOnStop: false,
    schedule: { backupEnabled: true, backupTime: '04:30', restartEnabled: true, restartTime: '05:00' },
  });
  assert.equal(updated.name, '生存服 2');
  assert.equal(updated.memoryMb, 8192);
  assert.equal(updated.schedule.backupEnabled, true);
  assert.equal(updated.schedule.lastBackupDate, '');

  const b = await store.addInstance({ name: '创造服', dir: dirB });
  await store.setActive(b.id);
  const store2 = new ConfigStore({ dataDir, file: path.join(dataDir, 'config.json') });
  await store2.load();
  assert.equal(store2.get().instances.length, 2);
  assert.equal(store2.get().activeId, b.id);
  await store2.removeInstance(b.id);
  assert.equal(store2.get().instances.length, 1);
  assert.equal(store2.get().activeId, a.id);
});

test('properties: 无损更新保留注释/顺序并追加新键', () => {
  const text = '# header\nmotd=Hello\nserver-port=25565\nmax-players=20\n';
  const map = parseProperties(text);
  assert.equal(map.motd, 'Hello');
  assert.equal(map['server-port'], '25565');
  const next = updateProperties(text, { motd: 'New MOTD', 'view-distance': '8' });
  assert.match(next, /# header\nmotd=New MOTD\nserver-port=25565\nmax-players=20\nview-distance=8\n$/);
  assert.equal(updateProperties('motd=a\n', { motd: 'x\ny' }), 'motd=x y\n');
  assert.match(defaultPropertiesText(), /^#Minecraft server properties/);
});

test('players: 离线 UUID、添加/去重/移除（ops / whitelist / banned）', async () => {
  const dir = tmpDir('srv-players');
  fs.writeFileSync(path.join(dir, 'ops.json'), '[]');
  const uuid = players.offlineUuid('Steve');
  assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(players.offlineUuid('Steve'), uuid);

  let data = await players.addPlayer(dir, 'ops', { name: 'Steve', level: 3 });
  assert.equal(data.ops.length, 1);
  assert.equal(data.ops[0].level, 3);
  assert.equal(data.ops[0].uuid, uuid);
  await assert.rejects(() => players.addPlayer(dir, 'ops', { name: 'steve' }), /已在该列表中/);

  data = await players.addPlayer(dir, 'whitelist', { name: 'Alex', uuid: '12345678-1234-1234-1234-123456789abc' });
  assert.equal(data.whitelist[0].name, 'Alex');
  data = await players.addPlayer(dir, 'banned', { name: 'Griefer', reason: '测试封禁' });
  assert.equal(data.banned[0].expires, 'forever');
  assert.equal(data.banned[0].reason, '测试封禁');
  await assert.rejects(() => players.addPlayer(dir, 'ops', { name: 'X', uuid: 'bad-uuid' }), /UUID 格式/);

  data = await players.removePlayer(dir, 'whitelist', 'Alex');
  assert.equal(data.whitelist.length, 0);
  const reloaded = await players.getPlayers(dir);
  assert.equal(reloaded.ops.length, 1);
  assert.equal(reloaded.banned.length, 1);
});

test('launch: 自动识别 server.jar 与 Forge/NeoForge win_args.txt', () => {
  const dir = tmpDir('srv-launch');
  fs.writeFileSync(path.join(dir, 'server.jar'), 'jar');
  let spec = resolveLaunch({ serverDir: dir });
  assert.equal(spec.mode, 'jar');
  assert.deepEqual(spec.args, ['-jar', 'server.jar', 'nogui']);

  // 只有 Forge 的 libraries
  const forgeDir = tmpDir('srv-forge');
  const forgeBase = path.join(forgeDir, 'libraries', 'net', 'minecraftforge', 'forge', '1.20.1-47.4.29');
  fs.mkdirSync(forgeBase, { recursive: true });
  fs.writeFileSync(path.join(forgeBase, 'win_args.txt'), '-p lib\n--fml.forgeVersion 47.4.29\n--fml.mcVersion 1.20.1\n');
  assert.ok(findForgeArgs(forgeDir));
  assert.equal(findJar(forgeDir), null);
  spec = resolveLaunch({ serverDir: forgeDir });
  assert.equal(spec.mode, 'forge');
  assert.equal(spec.argsFile, 'libraries/net/minecraftforge/forge/1.20.1-47.4.29/win_args.txt');
  assert.deepEqual(spec.args, ['@libraries/net/minecraftforge/forge/1.20.1-47.4.29/win_args.txt', 'nogui']);
  assert.match(spec.label, /Forge 1\.20\.1-47\.4\.29/);

  // 自定义指定 jar
  fs.writeFileSync(path.join(dir, 'paper-1.20.1.jar'), 'paper');
  spec = resolveLaunch({ serverDir: dir, launchMode: 'jar', jarName: 'paper-1.20.1.jar' });
  assert.equal(spec.jarName, 'paper-1.20.1.jar');

  const empty = tmpDir('srv-empty');
  assert.throws(() => resolveLaunch({ serverDir: empty }), /未在服务端文件夹找到可启动的服务端/);
  assert.throws(() => resolveLaunch({ serverDir: path.join(empty, 'nope') }), /服务端文件夹不存在/);
});

test('backup: 整包 zip（跳过 logs）、列表、保留策略、恢复与恢复前保护备份', async () => {
  const root = tmpDir('srv-backup');
  const dataDir = tmpDir('backup-data');
  fs.mkdirSync(path.join(root, 'world'), { recursive: true });
  fs.mkdirSync(path.join(root, 'mods'), { recursive: true });
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'world', 'level.dat'), 'LEVEL-1');
  fs.writeFileSync(path.join(root, 'mods', 'a.jar'), 'MOD-A');
  fs.writeFileSync(path.join(root, 'server.jar'), 'JAR');
  fs.writeFileSync(path.join(root, 'logs', 'latest.log'), 'LOG-SHOULD-SKIP');

  const created = await backupMod.createBackup({ serverDir: root, dataDir, instanceId: 'i1', reason: 'manual', keep: 5, name: '测试服' });
  assert.equal(created.file.includes('-manual.zip'), true);
  assert.ok(created.size > 0);
  assert.equal(fs.existsSync(created.path), true);
  const list = await backupMod.listBackups({ dataDir, instanceId: 'i1' });
  assert.equal(list.length, 1);
  assert.equal(list[0].reasonLabel, '手动');

  const zipEntries = [];
  const extractTestDir = tmpDir('restore-preview');
  await require('extract-zip')(created.path, { dir: extractTestDir });
  for (const e of fs.readdirSync(extractTestDir, { recursive: true })) zipEntries.push(String(e).replace(/\\/g, '/'));
  assert.ok(zipEntries.includes('world/level.dat'));
  assert.ok(zipEntries.includes('mods/a.jar'));
  assert.ok(zipEntries.includes('server.jar'));
  assert.ok(zipEntries.includes('panel-backup-info.json'));
  assert.equal(zipEntries.some((e) => e.startsWith('logs/')), false, 'logs 应被排除');

  // 修改文件后恢复
  fs.writeFileSync(path.join(root, 'world', 'level.dat'), 'LEVEL-2');
  fs.rmSync(path.join(root, 'mods'), { recursive: true, force: true });
  fs.writeFileSync(path.join(root, 'extra.txt'), 'EXTRA');
  const restored = await backupMod.restoreBackup({ serverDir: root, dataDir, instanceId: 'i1', fileName: created.file, keep: 5, name: '测试服' });
  assert.equal(restored.restored, created.file);
  assert.ok(restored.safetyBackup && restored.safetyBackup.reason === 'pre-restore');
  assert.equal(fs.readFileSync(path.join(root, 'world', 'level.dat'), 'utf8'), 'LEVEL-1');
  assert.equal(fs.readFileSync(path.join(root, 'mods', 'a.jar'), 'utf8'), 'MOD-A');
  assert.equal(fs.existsSync(path.join(root, 'extra.txt')), false);
  assert.equal(fs.existsSync(path.join(root, 'panel-backup-info.json')), false);

  // 保留策略
  const dir2 = tmpDir('retention');
  fs.writeFileSync(path.join(dir2, 'a.txt'), 'A');
  for (let i = 0; i < 3; i++) {
    // eslint-disable-next-line no-await-in-loop
    await backupMod.createBackup({ serverDir: dir2, dataDir, instanceId: 'i2', reason: 'scheduled', keep: 2 });
  }
  const list2 = await backupMod.listBackups({ dataDir, instanceId: 'i2' });
  assert.equal(list2.length, 2);

  // 删除
  await backupMod.deleteBackup({ dataDir, instanceId: 'i2', fileName: list2[0].file });
  assert.equal((await backupMod.listBackups({ dataDir, instanceId: 'i2' })).length, 1);
});

test('files: 路径越界保护、文本读写、新建/重命名/上传', async () => {
  const root = tmpDir('srv-files');
  fs.writeFileSync(path.join(root, 'server.properties'), 'motd=Hello\n');
  assert.equal(filesMod.resolveInside(root, 'mods/a.jar'), path.join(path.resolve(root), 'mods', 'a.jar'));
  assert.throws(() => filesMod.resolveInside(root, '../outside.txt'), /越界/);
  assert.throws(() => filesMod.resolveInside(root, 'C:\\Windows\\win.ini'), /绝对路径/);
  assert.throws(() => filesMod.validateName('a/b'), /非法字符/);

  await filesMod.createFolder(root, '', 'config');
  await filesMod.createFile(root, 'config', 'demo.json', '{"a":1}');
  const listed = await filesMod.listDir(root, '');
  assert.equal(listed.items.find((i) => i.name === 'config').isDir, true);
  assert.equal(listed.items.find((i) => i.name === 'server.properties').editable, true);

  const read = await filesMod.readFile(root, 'config/demo.json');
  assert.equal(read.content, '{"a":1}');
  await filesMod.writeFile(root, 'config/demo.json', '{"a":2}');
  assert.equal((await fsp.readFile(path.join(root, 'config', 'demo.json'), 'utf8')), '{"a":2}');
  await filesMod.renameEntry(root, 'config/demo.json', 'renamed.json');
  assert.equal(fs.existsSync(path.join(root, 'config', 'renamed.json')), true);

  const saved = await filesMod.saveUpload(root, 'config', 'up.bin', Buffer.from([1, 2, 0, 3]));
  assert.equal(saved.size, 4);
  await assert.rejects(() => filesMod.readFile(root, 'config/up.bin'), /二进制文件/);
  const listed2 = await filesMod.listDir(root, 'config');
  assert.equal(listed2.items.find((i) => i.name === 'up.bin').editable, false);
});

test('server-manager: 参数拆分与 ANSI 清理', () => {
  assert.deepEqual(splitArgs('-XX:+UseG1GC  -XX:MaxGCPauseMillis=200 "a b" \'c d\''), ['-XX:+UseG1GC', '-XX:MaxGCPauseMillis=200', 'a b', 'c d']);
  assert.equal(stripAnsi('\u001b[32m[22:00:00] Done (0.4s)! For help\u001b[0m\r'), '[22:00:00] Done (0.4s)! For help');
});

test('java: 版本解析与按服务端版本选择 Java（1.20.1→17，1.21→21）', () => {
  const { parseJavaVersion, preferredJavaMajor, javaMajor } = require('../src/main/java');
  assert.equal(parseJavaVersion('openjdk version "17.0.10" 2024-01-16\nOpenJDK Runtime Environment'), '17.0.10');
  assert.equal(parseJavaVersion('java version "1.8.0_392"\nJava(TM) SE Runtime'), '8');
  assert.equal(parseJavaVersion('openjdk version "21.0.13" 2026-01-01'), '21.0.13');
  assert.equal(parseJavaVersion('garbage'), '');
  assert.equal(javaMajor('26.0.1'), 26);
  assert.equal(preferredJavaMajor({ mcVersion: '1.20.1' }), 17);
  assert.equal(preferredJavaMajor({ mcVersion: '1.20.4' }), 17);
  assert.equal(preferredJavaMajor({ mcVersion: '1.20.5' }), 21);
  assert.equal(preferredJavaMajor({ mcVersion: '1.21.1' }), 21);
  assert.equal(preferredJavaMajor({}), 21);
});

test('config: remoteBackup 默认值、校验与旧配置兼容', () => {
  const inst = validateInstancePatch(
    { remoteBackup: { url: ' http://192.168.1.50:8765/ ', token: ' abc123 ', autoUpload: true, label: ' 生存服01 ' } },
    { partial: true, base: { remoteBackup: { url: '', token: '', autoUpload: false, label: '' } } }
  );
  assert.deepEqual(inst.remoteBackup, {
    url: 'http://192.168.1.50:8765',
    token: 'abc123',
    autoUpload: true,
    label: '生存服01',
  });
  const empty = validateInstancePatch(
    { remoteBackup: { url: '', token: '', autoUpload: false, label: '' } },
    { partial: true, base: { remoteBackup: inst.remoteBackup } }
  );
  assert.deepEqual(empty.remoteBackup, { url: '', token: '', autoUpload: false, label: '' });
  assert.throws(() => validateInstancePatch({ remoteBackup: { url: 'ftp://x' } }, { partial: true, base: {} }), /http/);
  assert.throws(() => validateInstancePatch({ remoteBackup: { url: 'not a url' } }, { partial: true, base: {} }), /空格|格式不正确/);
  assert.throws(() => validateInstancePatch({ remoteBackup: { url: 'http://a b:8765' } }, { partial: true, base: {} }), /空格|格式/);
  assert.throws(() => validateInstancePatch({ remoteBackup: { token: 'a b' } }, { partial: true, base: {} }), /空格/);
  assert.throws(() => validateInstancePatch({ remoteBackup: { label: 'a/b' } }, { partial: true, base: {} }), /标签/);
  assert.throws(() => validateInstancePatch({ remoteBackup: { label: '..' } }, { partial: true, base: {} }), /标签/);
  assert.throws(() => validateInstancePatch({ remoteBackup: { label: 'x'.repeat(41) } }, { partial: true, base: {} }), /40/);

  // 旧配置没有 remoteBackup 字段时加载应补默认值
  const loaded = normalizeLoaded(
    { instances: [{ id: 'legacy', name: '旧实例', dir: path.join(TMP_ROOT, 'legacy-srv') }] },
    TMP_ROOT
  );
  assert.deepEqual(loaded.instances[0].remoteBackup, { url: '', token: '', autoUpload: false, label: '' });
  // 部分字段缺失时保留默认
  const loaded2 = normalizeLoaded(
    { instances: [{ id: 'legacy2', name: '旧实例2', dir: path.join(TMP_ROOT, 'legacy-srv2'), remoteBackup: { url: 'http://10.0.0.2:8765/' } }] },
    TMP_ROOT
  );
  assert.equal(loaded2.instances[0].remoteBackup.url, 'http://10.0.0.2:8765');
  assert.equal(loaded2.instances[0].remoteBackup.token, '');
  assert.equal(loaded2.instances[0].remoteBackup.autoUpload, false);
});

test('remote-upload: 标签清理、SHA-256 与真实 HTTP 接收端联调（测试连接/上传/校验/错误）', async () => {
  const http = require('http');
  const crypto = require('crypto');
  const remoteUpload = require('../src/main/remote-upload');
  assert.equal(remoteUpload.sanitizeLabel(' 生存服/01:测试* '), '生存服_01_测试_');
  assert.equal(remoteUpload.sanitizeLabel('...'), 'default');
  assert.equal(remoteUpload.sanitizeLabel('CON'), '_CON');
  assert.equal(remoteUpload.sanitizeLabel('a'.repeat(60)).length, 40);

  const token = 'test-token-123';
  const received = new Map();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if ((req.headers['x-backup-token'] || '') !== token) return send(401, { ok: false, code: 'UNAUTHORIZED', error: '密钥不正确或未提供密钥。' });
    if (req.method === 'GET' && u.pathname === '/api/ping') {
      return send(200, { ok: true, service: 'mc-backup-receiver', version: '1.0.0', hostname: 'TEST-PC', port: 8765 });
    }
    if (req.method === 'PUT' && u.pathname === '/api/upload') {
      const instance = u.searchParams.get('instance') || 'default';
      const file = u.searchParams.get('file') || '';
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const sha = crypto.createHash('sha256').update(body).digest('hex');
        if (req.headers['x-backup-sha256'] && req.headers['x-backup-sha256'] !== sha) {
          return send(422, { ok: false, code: 'SHA_MISMATCH', error: 'SHA-256 校验失败。' });
        }
        const key = `${instance}/${file}`;
        const duplicate = received.has(key) && received.get(key).sha === sha;
        received.set(key, { body, sha });
        return send(200, { ok: true, file, instance, size: body.length, sha256: sha, duplicate, receivedAt: new Date().toISOString() });
      });
      return undefined;
    }
    return send(404, { ok: false, code: 'NOT_FOUND', error: '未知接口。' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  const tmp = tmpDir('remote-upload');
  const zipPath = path.join(tmp, 'backup-20261219-120000-manual.zip');
  const payload = crypto.randomBytes(256 * 1024);
  fs.writeFileSync(zipPath, payload);
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');
  try {
    // 测试连接
    await assert.rejects(() => remoteUpload.testConnection({ url: '', token }), /接收端地址/);
    await assert.rejects(() => remoteUpload.testConnection({ url, token: '' }), /密钥/);
    const ping = await remoteUpload.testConnection({ url, token });
    assert.equal(ping.hostname, 'TEST-PC');
    assert.equal(ping.version, '1.0.0');
    await assert.rejects(() => remoteUpload.testConnection({ url, token: 'wrong' }), /密钥不正确/);
    // 连接被拒绝
    const dead = await new Promise((resolve) => {
      const s = http.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    await assert.rejects(() => remoteUpload.testConnection({ url: `http://127.0.0.1:${dead}`, token }), /无法连接接收端|连接被拒绝/);

    // 上传 + 进度
    const phases = [];
    const before = Date.now();
    const res = await remoteUpload.uploadBackup({
      url,
      token,
      filePath: zipPath,
      fileName: path.basename(zipPath),
      label: '生存服/01',
      onProgress: (p) => phases.push(p.phase),
    });
    assert.equal(res.ok, true);
    assert.equal(res.file, path.basename(zipPath));
    assert.equal(res.instance, '生存服_01');
    assert.equal(res.size, payload.length);
    assert.equal(res.sha256, expectedSha);
    assert.equal(res.duplicate, false);
    assert.ok(res.durationMs >= 0 && Date.now() >= before);
    assert.ok(phases.includes('hash') && phases.includes('upload') && phases.includes('done'));
    assert.equal(received.get(`生存服_01/${path.basename(zipPath)}`).sha, expectedSha);

    // 重复上传 → duplicate
    const dup = await remoteUpload.uploadBackup({ url, token, filePath: zipPath, fileName: path.basename(zipPath), label: '生存服_01' });
    assert.equal(dup.duplicate, true);

    // 密钥错误
    await assert.rejects(
      () => remoteUpload.uploadBackup({ url, token: 'bad', filePath: zipPath, fileName: path.basename(zipPath), label: 'x' }),
      /密钥不正确/
    );
    // 文件名非法
    await assert.rejects(
      () => remoteUpload.uploadBackup({ url, token, filePath: zipPath, fileName: '../evil.zip', label: 'x' }),
      /文件名不合法|不存在/
    );
    // 未配置
    await assert.rejects(() => remoteUpload.uploadBackup({ url: '', token, filePath: zipPath, fileName: path.basename(zipPath) }), /接收端地址/);
    await assert.rejects(() => remoteUpload.uploadBackup({ url, token: '', filePath: zipPath, fileName: path.basename(zipPath) }), /密钥/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
