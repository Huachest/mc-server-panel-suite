'use strict';

const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const net = require('net');
const { StringDecoder } = require('string_decoder');
const { parseProperties, getServerPort } = require('./properties');

const MAX_BUFFER = 4000;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '').replace(/\r/g, '');
}

function splitArgs(text) {
  const args = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const value = m[1] != null ? m[1] : m[2] != null ? m[2] : m[3];
    if (value) args.push(value);
  }
  return args;
}

function todayStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

function readVarint(buf, offset) {
  let value = 0;
  let size = 0;
  for (;;) {
    if (offset + size >= buf.length) return null;
    const byte = buf[offset + size];
    value |= (byte & 0x7f) << (7 * size);
    size += 1;
    if ((byte & 0x80) === 0) return { value, size };
    if (size > 5) return null;
  }
}

function writeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    bytes.push(b);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function mcString(text) {
  const buf = Buffer.from(String(text), 'utf8');
  return Buffer.concat([writeVarint(buf.length), buf]);
}

function flattenMotd(desc) {
  if (!desc) return '';
  if (typeof desc === 'string') return desc;
  let out = typeof desc.text === 'string' ? desc.text : '';
  if (Array.isArray(desc.extra)) for (const part of desc.extra) out += flattenMotd(part);
  return out;
}

/** Minecraft Server List Ping（SLP），返回在线玩家/版本/MOTD；失败返回 null。 */
function pingServer(port, { host = '127.0.0.1', timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port: Number(port) || 25565 });
    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.on('error', () => done(null));
    let buffer = Buffer.alloc(0);
    socket.on('connect', () => {
      try {
        const portBuf = Buffer.alloc(2);
        portBuf.writeUInt16BE(Number(port) || 25565, 0);
        const handshake = Buffer.concat([
          writeVarint(0x00),
          writeVarint(763),
          mcString(host),
          portBuf,
          writeVarint(1),
        ]);
        const packet = Buffer.concat([writeVarint(handshake.length), handshake, Buffer.from([0x01, 0x00])]);
        socket.write(packet);
      } catch (_) {
        done(null);
      }
    });
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 1024 * 1024) return done(null);
      const lenInfo = readVarint(buffer, 0);
      if (!lenInfo) return undefined;
      const total = lenInfo.size + lenInfo.value;
      if (buffer.length < total) return undefined;
      try {
        let offset = lenInfo.size;
        const idInfo = readVarint(buffer, offset);
        if (!idInfo) return done(null);
        offset += idInfo.size;
        const strInfo = readVarint(buffer, offset);
        if (!strInfo) return done(null);
        offset += strInfo.size;
        const json = JSON.parse(buffer.subarray(offset, offset + strInfo.value).toString('utf8'));
        done({
          online: Number(json.players && json.players.online) || 0,
          max: Number(json.players && json.players.max) || 0,
          version: (json.version && json.version.name) || '',
          motd: flattenMotd(json.description),
          players: (json.players && Array.isArray(json.players.sample) ? json.players.sample : [])
            .map((p) => p && p.name)
            .filter(Boolean),
        });
      } catch (_) {
        done(null);
      }
      return undefined;
    });
  });
}

class PanelManager extends EventEmitter {
  constructor({ dataDir }) {
    super();
    this.dataDir = dataDir;
    this.logDir = path.join(dataDir, 'logs');
    this.states = new Map();
    this.logStreams = new Map();
  }

  _state(instId) {
    let st = this.states.get(instId);
    if (!st) {
      st = {
        proc: null,
        pid: null,
        status: 'stopped',
        startedAt: null,
        readyAt: null,
        stopping: false,
        expectedReason: null,
        hadStarted: false,
        exitInfo: null,
        launchInfo: null,
        javaInfo: null,
        buffer: [],
        waiters: [],
        readers: [],
        bufferLines: { stdout: '', stderr: '' },
        decoders: null,
      };
      this.states.set(instId, st);
    }
    return st;
  }

  _logFile(instId) {
    return path.join(this.logDir, `${instId}-${todayStamp()}.log`);
  }

  _logStream(instId) {
    const file = this._logFile(instId);
    if (this.logStreams.has(file)) return this.logStreams.get(file);
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      const stream = fs.createWriteStream(file, { flags: 'a', encoding: 'utf8' });
      stream.on('error', () => {});
      // 只保留当前日期附近的流，避免长期运行内存增长
      for (const [key, s] of this.logStreams) {
        if (key !== file && path.dirname(key) === this.logDir) {
          try {
            s.end();
          } catch (_) {
            // 忽略
          }
          this.logStreams.delete(key);
        }
      }
      this.logStreams.set(file, stream);
      return stream;
    } catch (_) {
      return null;
    }
  }

  log(instId, source, level, message) {
    const entry = {
      ts: new Date().toISOString(),
      source: source === 'server' ? 'server' : 'panel',
      level: ['info', 'warn', 'error', 'success'].includes(level) ? level : 'info',
      message: String(message == null ? '' : message),
    };
    const st = this._state(instId);
    st.buffer.push(entry);
    if (st.buffer.length > MAX_BUFFER) st.buffer.splice(0, st.buffer.length - MAX_BUFFER);
    const stream = this._logStream(instId);
    if (stream) {
      const stamp = entry.ts.replace('T', ' ').slice(0, 19);
      stream.write(`[${stamp}] [${entry.source}] ${entry.message.replace(/\r?\n/g, ' ')}\n`);
    }
    this.emit('log', { instId, entry });
    return entry;
  }

  getLogs(instId) {
    return this._state(instId).buffer.slice();
  }

  loadHistory(instId, max = 300) {
    try {
      const file = this._logFile(instId);
      if (!fs.existsSync(file)) return [];
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-max);
      const entries = [];
      for (const line of lines) {
        const m = /^\[([^\]]+)\] \[(server|panel)\] (.*)$/.exec(line);
        if (!m) continue;
        const ts = new Date(m[1].replace(' ', 'T')).toISOString();
        entries.push({ ts: Number.isNaN(Date.parse(ts)) ? new Date().toISOString() : ts, source: m[2], level: 'info', message: m[3] });
      }
      const st = this._state(instId);
      if (!st.buffer.length) st.buffer = entries.slice(-max);
      return st.buffer.slice();
    } catch (_) {
      return [];
    }
  }

  clearLogs(instId) {
    this._state(instId).buffer = [];
  }

  isActive(instId) {
    const st = this.states.get(instId);
    return Boolean(st && st.proc && st.status !== 'stopped');
  }

  isRunning(instId) {
    const st = this.states.get(instId);
    return Boolean(st && st.proc && (st.status === 'running' || st.status === 'starting'));
  }

  anyRunning() {
    for (const id of this.states.keys()) {
      if (this.isActive(id)) return true;
    }
    return false;
  }

  getStatus(instId) {
    const st = this.states.get(instId);
    if (!st) {
      return { instId, status: 'stopped', pid: null, startedAt: null, readyAt: null, uptimeMs: 0, launch: null, java: null };
    }
    const active = st.status !== 'stopped';
    return {
      instId,
      status: st.status,
      pid: active ? st.pid : null,
      startedAt: active ? st.startedAt : null,
      readyAt: active ? st.readyAt : null,
      uptimeMs: active && st.startedAt ? Date.now() - Date.parse(st.startedAt) : 0,
      launch: st.launchInfo,
      java: st.javaInfo,
    };
  }

  _emitStatus(instId) {
    this.emit('status', this.getStatus(instId));
  }

  async start(instId, { instance, javaInfo, launchInfo }) {
    const st = this._state(instId);
    if (st.proc && st.status !== 'stopped') {
      const err = new Error(st.status === 'stopping' ? '服务端正在停止中，请稍候。' : '服务端已在运行中。');
      err.code = 'ALREADY_RUNNING';
      throw err;
    }
    if (!fs.existsSync(instance.dir)) throw new Error(`服务端文件夹不存在：${instance.dir}`);

    st.status = 'starting';
    st.pid = null;
    st.startedAt = new Date().toISOString();
    st.readyAt = null;
    st.stopping = false;
    st.expectedReason = null;
    st.hadStarted = false;
    st.exitInfo = null;
    st.launchInfo = launchInfo;
    st.javaInfo = javaInfo;
    st.bufferLines = { stdout: '', stderr: '' };
    st.readers = [];
    this._emitStatus(instId);

    const args = [
      `-Xms${Math.min(Number(instance.memoryMb) || 1024, 1024)}M`,
      `-Xmx${Number(instance.memoryMb) || 2048}M`,
      '-Dfile.encoding=UTF-8',
      '-Dstdout.encoding=UTF-8',
      '-Dstderr.encoding=UTF-8',
      // 面板用管道而非真实控制台启动进程：NeoForge / Arclight 1.21+ 的终端控制台初始化在无控制台时会卡住退出流程，禁用 JLine 可避免
      '-Dterminal.jline=false',
      ...splitArgs(instance.extraJvmArgs || ''),
      ...launchInfo.args,
    ];
    const env = { ...process.env };
    delete env.JAVA_TOOL_OPTIONS;
    delete env._JAVA_OPTIONS;
    delete env.JDK_JAVA_OPTIONS;

    let child;
    try {
      child = spawn(javaInfo.path, args, { cwd: instance.dir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      st.status = 'stopped';
      st.proc = null;
      this.log(instId, 'panel', 'error', `启动 Java 进程失败：${error.message}`);
      this._emitStatus(instId);
      throw new Error(`启动 Java 进程失败：${error.message}`);
    }
    st.proc = child;
    st.pid = child.pid || null;
    st.hadStarted = true;
    child.stdin.on('error', () => {});
    this.log(
      instId,
      'panel',
      'info',
      `已启动服务端进程：PID ${st.pid || '未知'}，内存 ${instance.memoryMb} MB，${launchInfo.label}，Java ${javaInfo.version}${javaInfo.auto ? '（自动检测）' : ''}`
    );
    this.log(instId, 'panel', 'info', `工作目录：${instance.dir}`);

    const attach = (stream, name) => {
      if (!stream) return;
      const decoder = new StringDecoder('utf8');
      const onData = (chunk) => {
        st.bufferLines[name] += decoder.write(chunk);
        let idx;
        while ((idx = st.bufferLines[name].indexOf('\n')) >= 0) {
          const line = st.bufferLines[name].slice(0, idx);
          st.bufferLines[name] = st.bufferLines[name].slice(idx + 1);
          this._handleServerLine(instId, line);
        }
        if (st.bufferLines[name].length > 256 * 1024) {
          this._handleServerLine(instId, st.bufferLines[name]);
          st.bufferLines[name] = '';
        }
      };
      const onEnd = () => {
        st.bufferLines[name] += decoder.end();
        if (st.bufferLines[name]) this._handleServerLine(instId, st.bufferLines[name]);
        st.bufferLines[name] = '';
      };
      stream.on('data', onData);
      stream.on('end', onEnd);
      st.readers.push({ stream, onData, onEnd });
    };
    attach(child.stdout, 'stdout');
    attach(child.stderr, 'stderr');

    child.once('error', (error) => {
      this.log(instId, 'panel', 'error', `Java 进程错误：${error.message}`);
      this._finish(instId, { code: -1, signal: null, error: error.message });
    });
    child.once('exit', (code, signal) => {
      this._finish(instId, { code, signal, error: null });
    });
    this._emitStatus(instId);
    return this.getStatus(instId);
  }

  _handleServerLine(instId, rawLine) {
    const line = stripAnsi(rawLine);
    if (!line.trim()) return;
    const st = this._state(instId);
    let level = 'info';
    if (/\b(ERROR|FATAL|SEVERE)\b/.test(line) || /\bException\b|Caused by:/.test(line)) level = 'error';
    else if (/\bWARN(ING)?\b/.test(line)) level = 'warn';
    if (st.status === 'starting' && /Done \(\d+(?:[.,]\d+)?s\)! For help/.test(line)) {
      st.status = 'running';
      st.readyAt = new Date().toISOString();
      level = 'success';
      this.log(instId, 'panel', 'success', '服务端启动完成，可以进入游戏了。');
      this._emitStatus(instId);
    }
    this.log(instId, 'server', level, line);
  }

  _finish(instId, info) {
    const st = this._state(instId);
    if (st.status === 'stopped' && !st.proc) return;
    const prevStatus = st.status;
    const expectedReason = st.expectedReason;
    const startedAt = st.startedAt;
    for (const { stream, onData, onEnd } of st.readers) {
      try {
        stream.removeListener('data', onData);
        stream.removeListener('end', onEnd);
      } catch (_) {
        // 忽略
      }
    }
    st.readers = [];
    st.proc = null;
    st.pid = null;
    st.status = 'stopped';
    st.stopping = false;
    st.expectedReason = null;
    st.readyAt = null;
    st.exitInfo = { ...info, expectedReason, prevStatus };
    const uptimeMs = startedAt ? Date.now() - Date.parse(startedAt) : 0;

    const desc = info.error ? info.error : info.signal ? `信号 ${info.signal}` : `退出码 ${info.code}`;
    if (expectedReason === 'stop' || expectedReason === 'restart' || expectedReason === 'quit') {
      this.log(instId, 'panel', info.code === 0 ? 'success' : 'warn', `服务端已停止（${desc}）。`);
    } else if (expectedReason === 'forced') {
      this.log(instId, 'panel', 'warn', `服务端已被强制结束（${desc}）。`);
    } else if (prevStatus === 'starting') {
      this.log(instId, 'panel', 'error', `服务端启动失败并退出（${desc}）。请查看上方日志。`);
    } else {
      this.log(instId, 'panel', 'error', `服务端异常退出（${desc}），可能崩溃或控制台输入了 stop。`);
    }
    for (const waiter of st.waiters.splice(0)) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve({ ok: true, exited: true, code: info.code, signal: info.signal, error: info.error });
    }
    this._emitStatus(instId);
    this.emit('exit', {
      instId,
      code: info.code,
      signal: info.signal,
      error: info.error,
      expectedReason,
      prevStatus,
      hadStarted: st.hadStarted,
      uptimeMs,
      javaInfo: st.javaInfo,
    });
  }

  _writeStdin(instId, line) {
    const st = this.states.get(instId);
    if (!st || !st.proc || !st.proc.stdin || !st.proc.stdin.writable) return false;
    try {
      st.proc.stdin.write(`${line}\n`);
      return true;
    } catch (_) {
      return false;
    }
  }

  writeRaw(instId, line) {
    return this._writeStdin(instId, String(line).replace(/[\r\n]+/g, ' '));
  }

  async stop(instId, timeoutSec = 120) {
    const st = this.states.get(instId);
    if (!st || !st.proc || st.status === 'stopped') return { ok: true, already: true };
    if (st.status === 'stopping' && st.expectedReason === 'stop') {
      return this._waitExit(instId, timeoutSec * 1000);
    }
    st.expectedReason = 'stop';
    st.status = 'stopping';
    st.stopping = true;
    this._emitStatus(instId);
    const sent = this._writeStdin(instId, 'stop');
    this.log(instId, 'panel', 'info', sent ? '已发送 stop 指令，等待世界保存并退出…' : '未能写入 stop 指令（进程可能正在退出）…');
    const res = await this._waitExit(instId, Math.max(10, Number(timeoutSec) || 120) * 1000);
    if (!res.ok && res.timedOut) {
      st.status = 'running';
      st.stopping = false;
      this._emitStatus(instId);
      this.log(instId, 'panel', 'warn', `等待 ${timeoutSec} 秒后服务端仍未退出，可稍后重试停止或使用「强制结束」。`);
    }
    return res;
  }

  _waitExit(instId, timeoutMs) {
    const st = this._state(instId);
    if (!st.proc || st.status === 'stopped') return Promise.resolve({ ok: true, already: true });
    return new Promise((resolve) => {
      const waiter = { resolve: null, timer: null };
      waiter.resolve = (value) => {
        if (waiter.timer) clearTimeout(waiter.timer);
        const idx = st.waiters.indexOf(waiter);
        if (idx >= 0) st.waiters.splice(idx, 1);
        resolve(value);
      };
      waiter.timer = setTimeout(() => {
        waiter.resolve({ ok: false, timedOut: true });
      }, Math.max(1000, timeoutMs));
      st.waiters.push(waiter);
    });
  }

  async forceKill(instId) {
    const st = this.states.get(instId);
    if (!st || !st.proc || st.status === 'stopped') return { ok: true, already: true };
    st.expectedReason = 'forced';
    st.status = 'stopping';
    st.stopping = true;
    this._emitStatus(instId);
    this.log(instId, 'panel', 'warn', '正在强制结束服务端进程（可能丢失尚未保存的世界数据）…');
    const pid = st.pid;
    if (process.platform === 'win32' && pid) {
      await new Promise((resolve) => {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => resolve());
        killer.once('exit', () => resolve());
      });
    }
    if (st.proc) {
      try {
        st.proc.kill('SIGKILL');
      } catch (_) {
        // 忽略
      }
    }
    const res = await this._waitExit(instId, 15000);
    if (!res.ok) {
      st.status = 'running';
      st.stopping = false;
      st.expectedReason = null;
      this._emitStatus(instId);
      throw new Error('强制结束失败：服务端进程仍在运行，请稍后重试或在任务管理器中结束 java.exe。');
    }
    return res;
  }

  async restart(instId, timeoutSec = 120) {
    const res = await this.stop(instId, timeoutSec);
    if (!res.ok) {
      const err = new Error('服务端未能在等待时间内停止，已取消自动重启。');
      err.code = 'STOP_TIMEOUT';
      throw err;
    }
    return res;
  }

  async sendCommand(instId, command, { stopTimeoutSec = 120, silent = false } = {}) {
    const text = String(command == null ? '' : command).replace(/[\r\n]+/g, ' ').trim();
    if (!text) throw new Error('命令不能为空。');
    if (text.length > 256) throw new Error('命令过长（最多 256 个字符）。');
    const st = this.states.get(instId);
    if (!st || !st.proc || st.status === 'stopped') throw new Error('服务端未运行，无法发送命令。');
    if (text.toLowerCase() === 'stop') return this.stop(instId, stopTimeoutSec);
    const sent = this._writeStdin(instId, text);
    if (!sent) throw new Error('发送失败：服务端控制台当前不可写入。');
    if (!silent) this.log(instId, 'panel', 'info', `已发送命令：${text}`);
    return { ok: true, sent: true, command: text };
  }

  async ping(instance) {
    const port = getServerPort(instance.dir, fs, path);
    const info = await pingServer(port);
    return info ? { ok: true, port, ...info } : { ok: false, port };
  }

  async stopAll(timeoutSec = 15) {
    const ids = [...this.states.keys()].filter((id) => this.isActive(id));
    await Promise.all(
      ids.map(async (id) => {
        try {
          await this.stop(id, timeoutSec);
        } catch (_) {
          // 忽略
        }
      })
    );
    for (const id of ids) {
      if (this.isActive(id)) {
        try {
          await this.forceKill(id);
        } catch (_) {
          // 忽略
        }
      }
    }
  }

  disposeInstance(instId) {
    const st = this.states.get(instId);
    if (st) {
      if (st.proc) throw new Error('服务端仍在运行，请先停止后再删除实例。');
      this.states.delete(instId);
    }
    for (const [key, stream] of this.logStreams) {
      if (path.basename(key).startsWith(`${instId}-`)) {
        try {
          stream.end();
        } catch (_) {
          // 忽略
        }
        this.logStreams.delete(key);
      }
    }
  }

  async close() {
    for (const stream of this.logStreams.values()) {
      try {
        stream.end();
      } catch (_) {
        // 忽略
      }
    }
    this.logStreams.clear();
  }
}

module.exports = { PanelManager, pingServer, stripAnsi, splitArgs };
