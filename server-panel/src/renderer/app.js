/* ==========================================================================
   MC 服务器控制面板 · 渲染进程
   ========================================================================== */
(() => {
  'use strict';

  const api = window.panel;
  const $ = (id) => document.getElementById(id);

  if (!api) {
    document.body.innerHTML = '<div style="padding:40px;font-family:sans-serif">未检测到桌面运行环境，请通过程序或 Electron 启动。</div>';
    return;
  }

  // ---------------------------------------------------------------------
  // 常量与状态
  // ---------------------------------------------------------------------
  const STATUS_META = {
    stopped: { label: '已停止', short: '已停止', pill: 'pill-stopped' },
    starting: { label: '启动中', short: '启动中', pill: 'pill-starting' },
    running: { label: '运行中', short: '运行中', pill: 'pill-running' },
    stopping: { label: '正在停止', short: '停止中', pill: 'pill-stopping' },
  };
  const SOURCE_META = {
    server: { label: '服务端', cls: 'src-server' },
    panel: { label: '面板', cls: 'src-panel' },
  };
  const TOAST_META = {
    success: '#i-check',
    error: '#i-alert',
    warning: '#i-alert',
    info: '#i-info',
  };
  const MEM_CHIPS = [2048, 4096, 6144, 8192, 12288];
  const PROP_LABELS = {
    motd: '服务器标语 (MOTD)',
    'server-port': '服务器端口',
    'max-players': '最大玩家数',
    'view-distance': '视距',
    'simulation-distance': '模拟距离',
    difficulty: '游戏难度',
    gamemode: '默认游戏模式',
    pvp: '允许 PVP',
    'online-mode': '正版验证',
    'white-list': '启用白名单',
    'enforce-whitelist': '强制白名单',
    'level-name': '世界文件夹',
    'allow-nether': '允许下界',
    'spawn-protection': '出生点保护半径',
    'enable-command-block': '启用命令方块',
    'level-seed': '世界种子',
    'player-idle-timeout': '挂机踢出（分钟）',
    hardcore: '极限模式',
    'allow-flight': '允许飞行',
    'max-world-size': '最大世界边界',
    'network-compression-threshold': '网络压缩阈值',
    'spawn-monsters': '生成怪物',
    'spawn-animals': '生成动物',
    'spawn-npcs': '生成村民',
    'generate-structures': '生成结构',
    'allow-cheats': '允许作弊',
    'function-permission-level': '函数权限等级',
    'op-permission-level': 'OP 权限等级',
    'server-ip': '绑定 IP',
    'enable-status': '启用状态查询',
    'hide-online-players': '隐藏在线玩家',
    'force-gamemode': '强制游戏模式',
    'broadcast-console-to-ops': '广播控制台消息给 OP',
    'require-resource-pack': '强制资源包',
    'resource-pack': '资源包地址',
    'pause-when-empty-seconds': '无人在线时暂停（秒）',
  };
  const SCHEDULE_DEFAULT = { backupEnabled: false, backupTime: '04:00', restartEnabled: false, restartTime: '04:30', lastBackupDate: '', lastRestartDate: '' };

  const state = {
    activeId: null,
    instances: [],
    app: null,
    tab: 'console',
    logs: {},
    logsLoaded: new Set(),
    logFilter: 'all',
    autoScroll: true,
    cmdHistory: {},
    cmdIndex: -1,
    files: { rel: '', items: [], loadedFor: null },
    players: null,
    ping: null,
    pingBusy: false,
    backups: [],
    backupWorking: false,
    uploadingFile: null,
    uploadProgress: null,
    remoteSaving: false,
    remoteTesting: false,
    remoteError: '',
    remoteMessage: '',
    remoteMessageType: 'info',
    props: null,
    settingsDirty: false,
    pendingAction: null,
    modal: null,
    timersStarted: false,
  };

  // ---------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
  }
  function pad2(n) {
    return String(n).padStart(2, '0');
  }
  function fmtTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--:--:--';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  function fmtDateTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.getMonth() + 1}月${d.getDate()}日 ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function fmtFullDateTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  function fmtBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    const value = n / 1024 ** i;
    return `${value >= 100 || i === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
  }
  function fmtDuration(ms) {
    const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return `${h} 小时 ${m} 分`;
    if (m > 0) return `${m} 分 ${s} 秒`;
    return `${s} 秒`;
  }
  function icon(name, cls = '') {
    return `<svg class="icon ${cls}"><use href="${name}"></use></svg>`;
  }
  function cleanError(error) {
    return String((error && error.message) || error || '操作失败').replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
  }
  async function call(promise) {
    const res = await promise;
    if (!res || res.ok !== true) {
      const info = (res && res.error) || {};
      const error = new Error(info.message || '操作失败');
      if (info.code) error.code = info.code;
      throw error;
    }
    return res.data;
  }
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  function propEntriesFromText(text) {
    const map = new Map();
    const order = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
      const idx = trimmed.indexOf('=');
      if (idx <= 0) continue;
      const key = trimmed.slice(0, idx).trim();
      if (!map.has(key)) order.push(key);
      map.set(key, trimmed.slice(idx + 1).trim());
    }
    return order.map((key) => ({ key, value: map.get(key) }));
  }

  // ---------------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------------
  function showToast(type, message, duration) {
    const kind = ['success', 'error', 'warning', 'info'].includes(type) ? type : 'info';
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.innerHTML = `${icon(TOAST_META[kind])}<div>${esc(message)}</div>`;
    const container = $('toastContainer');
    el.addEventListener('click', () => dismissToast(el));
    container.appendChild(el);
    while (container.children.length > 4) container.firstElementChild.remove();
    setTimeout(() => dismissToast(el), duration || (kind === 'error' ? 6500 : 3800));
  }
  function dismissToast(el) {
    if (!el || !el.parentNode) return;
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 220);
  }

  // ---------------------------------------------------------------------
  // 弹窗
  // ---------------------------------------------------------------------
  function setModalIcon(kind) {
    $('modalIcon').className = `modal-icon ${kind || 'warn'}`;
    const map = { warn: '#i-alert', danger: '#i-alert', info: '#i-info', success: '#i-check' };
    $('modalIconUse').setAttribute('href', map[kind] || '#i-alert');
  }
  function openModal(options) {
    const opts = options || {};
    state.modal = { ...opts, loading: false };
    setModalIcon(opts.icon);
    $('modalTitle').textContent = opts.title || '确认操作';
    $('modalSub').textContent = opts.sub || '';
    $('modalBody').innerHTML = opts.html || '';
    $('modalError').classList.add('hidden');
    $('modalError').textContent = '';
    $('modalSpinner').classList.add('hidden');
    $('modalConfirmText').textContent = opts.confirmText || '确认';
    const confirmBtn = $('modalConfirm');
    confirmBtn.className = `btn ${opts.confirmClass || (opts.danger ? 'btn-danger-soft' : 'btn-primary')}`;
    confirmBtn.disabled = false;
    confirmBtn.style.display = opts.hideConfirm ? 'none' : '';
    const cancelBtn = $('modalCancel');
    cancelBtn.textContent = opts.cancelText || '取消';
    cancelBtn.classList.toggle('hidden', opts.hideCancel === true);
    cancelBtn.disabled = false;
    $('modalClose').disabled = false;
    $('modalDialog').classList.toggle('wide', Boolean(opts.wide));
    const overlay = $('modalOverlay');
    overlay.classList.remove('hidden');
    overlay.setAttribute('aria-hidden', 'false');
    $('modalBody').onkeydown = (event) => {
      if (event.key === 'Enter' && event.target && event.target.tagName === 'INPUT') {
        event.preventDefault();
        handleModalConfirm();
      }
    };
    if (opts.onOpen) {
      try {
        opts.onOpen($('modalBody'));
      } catch (_) {
        // 忽略
      }
    }
    setTimeout(() => {
      const input = $('modalBody').querySelector('input:not([type=checkbox]), textarea');
      if (input) input.focus();
      else if (!opts.hideConfirm) confirmBtn.focus();
    }, 40);
  }
  function forceHideModal() {
    const overlay = $('modalOverlay');
    overlay.classList.add('hidden');
    overlay.setAttribute('aria-hidden', 'true');
    state.modal = null;
  }
  function closeModal() {
    if (state.modal && state.modal.loading) return;
    forceHideModal();
  }
  function setModalLoading(loading) {
    const m = state.modal;
    if (!m) return;
    m.loading = loading;
    $('modalSpinner').classList.toggle('hidden', !loading);
    $('modalConfirm').disabled = loading;
    $('modalCancel').disabled = loading;
    $('modalClose').disabled = loading;
  }
  function showModalError(message) {
    const el = $('modalError');
    el.textContent = message;
    el.classList.remove('hidden');
  }
  async function handleModalConfirm() {
    const m = state.modal;
    if (!m || m.loading) return;
    setModalLoading(true);
    $('modalError').classList.add('hidden');
    try {
      const result = m.onConfirm ? await m.onConfirm($('modalBody')) : true;
      if (result === false) {
        setModalLoading(false);
        return;
      }
      forceHideModal();
    } catch (error) {
      setModalLoading(false);
      showModalError(cleanError(error));
    }
  }
  function confirmModal({ title, sub = '', html = '', confirmText = '确认', confirmClass = '', icon = 'warn', onConfirm }) {
    openModal({ title, sub, html, confirmText, confirmClass, icon, onConfirm });
  }
  function promptModal({ title, sub = '', label = '', placeholder = '', value = '', confirmText = '确定', icon = 'info', onConfirm }) {
    openModal({
      title,
      sub,
      icon,
      confirmText,
      html: `<div class="field"><label for="modalInput">${esc(label)}</label><input id="modalInput" class="input" type="text" value="${esc(value)}" placeholder="${esc(placeholder)}" spellcheck="false" autocomplete="off" /></div>`,
      onConfirm: async (body) => onConfirm(body.querySelector('#modalInput').value.trim()),
    });
  }

  // ---------------------------------------------------------------------
  // 状态与实例
  // ---------------------------------------------------------------------
  function activeInst() {
    return state.instances.find((i) => i.id === state.activeId) || null;
  }
  function statusOf(inst) {
    return (inst && inst.status) || { status: 'stopped' };
  }
  function resetForInstance() {
    state.files = { rel: '', items: [], loadedFor: null };
    state.players = null;
    state.ping = null;
    state.backups = [];
    state.uploadingFile = null;
    state.uploadProgress = null;
    state.remoteSaving = false;
    state.remoteTesting = false;
    state.remoteError = '';
    state.remoteMessage = '';
    state.props = null;
    state.settingsDirty = false;
    state.cmdIndex = -1;
  }
  async function refreshState() {
    const st = await call(api.getState());
    applyState(st);
    return st;
  }
  function applyState(st) {
    if (!st) return;
    const prevActive = state.activeId;
    const prevActiveExists = state.instances.some((i) => i.id === prevActive);
    state.app = st.app;
    state.instances = st.instances || [];
    state.activeId = st.activeId || null;
    if (state.activeId && !state.instances.some((i) => i.id === state.activeId)) {
      state.activeId = state.instances[0] ? state.instances[0].id : null;
    }
    $('appVersion').textContent = state.app ? `v${state.app.version}` : '';
    renderSidebar();
    renderChrome();
    updateConsoleStats();
    renderCommandInput();
    const activeChanged = (prevActive && prevActiveExists && prevActive !== state.activeId) || (!prevActive && state.activeId);
    if (activeChanged) {
      resetForInstance();
      if (state.activeId) {
        renderAllForActive().catch(() => {});
      } else {
        renderChrome();
      }
    }
  }
  async function selectInstance(id) {
    if (!id || id === state.activeId) return;
    try {
      const st = await call(api.setActive(id));
      const prev = state.activeId;
      state.instances = st.instances;
      state.activeId = st.activeId;
      if (prev !== state.activeId) {
        resetForInstance();
        renderSidebar();
        renderChrome();
        updateConsoleStats();
        renderCommandInput();
        await loadTabData(state.tab, true);
      }
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }
  function syncTabsUI() {
    document.querySelectorAll('#mainTabs .tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.tab === state.tab));
    document.querySelectorAll('.tab-panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${state.tab}`));
  }
  function switchTab(tab) {
    if (!['console', 'files', 'players', 'backups', 'settings', 'schedule'].includes(tab)) return;
    state.tab = tab;
    syncTabsUI();
    loadTabData(tab).catch((error) => showToast('error', cleanError(error)));
  }

  async function loadTabData(tab, force = false) {
    const inst = activeInst();
    if (!inst) return;
    if (tab === 'console') {
      await ensureLogs(inst.id);
      renderConsoleLogs();
      updateConsoleStats();
      renderCommandInput();
      triggerPing();
    } else if (tab === 'files') {
      if (force || state.files.loadedFor !== inst.id) await loadFiles(state.files.rel || '');
      else renderFiles();
    } else if (tab === 'players') {
      await loadPlayers();
    } else if (tab === 'backups') {
      await loadBackups();
    } else if (tab === 'settings') {
      await loadSettings();
    } else if (tab === 'schedule') {
      loadSchedule();
    }
  }

  async function renderAllForActive() {
    const inst = activeInst();
    syncTabsUI();
    renderChrome();
    if (!inst) return;
    await ensureLogs(inst.id);
    await loadTabData(state.tab, true);
  }

  // ---------------------------------------------------------------------
  // 侧栏 / 顶部
  // ---------------------------------------------------------------------
  function renderSidebar() {
    const list = $('instanceList');
    if (!state.instances.length) {
      list.innerHTML = '<div class="file-empty" style="padding:18px 8px">还没有实例<br />点击上方「新建」开始</div>';
      return;
    }
    list.innerHTML = state.instances
      .map((inst) => {
        const st = statusOf(inst);
        const meta = STATUS_META[st.status] || STATUS_META.stopped;
        const busy = ['running', 'starting', 'stopping'].includes(st.status);
        return `<div class="instance-item ${inst.id === state.activeId ? 'active' : ''}" data-inst-id="${esc(inst.id)}" role="button" tabindex="0">
          <div class="instance-item-top">
            <span class="status-dot ${esc(st.status)}"></span>
            <span class="inst-item-name" title="${esc(inst.name)}">${esc(inst.name)}</span>
            <span class="inst-item-status">${esc(meta.short)}</span>
            <span class="inst-item-actions">
              <button type="button" class="inst-action" data-inst-action="rename" title="修改名称" aria-label="修改名称">${icon('#i-edit')}</button>
              <button type="button" class="inst-action danger" data-inst-action="delete" title="${busy ? '服务端运行中，请先停止' : '删除实例'}" aria-label="删除实例">${icon('#i-trash')}</button>
            </span>
          </div>
          <div class="inst-item-path" title="${esc(inst.dir)}">${esc(inst.dir)}</div>
        </div>`;
      })
      .join('');
  }

  function renderChrome() {
    const inst = activeInst();
    $('emptyState').classList.toggle('hidden', Boolean(inst));
    $('instView').classList.toggle('hidden', !inst);
    if (!inst) return;
    const st = statusOf(inst);
    const meta = STATUS_META[st.status] || STATUS_META.stopped;
    $('instName').textContent = inst.name;
    $('instPath').textContent = inst.dir;
    const pill = $('instStatusPill');
    pill.textContent = meta.label;
    pill.className = `pill ${meta.pill}`;
    const env = $('instEnvPill');
    const launchLabel = st.launch && st.launch.label;
    if (launchLabel) {
      env.textContent = launchLabel;
      env.classList.remove('hidden');
    } else {
      env.classList.add('hidden');
    }

    const pending = state.pendingAction;
    const status = st.status || 'stopped';
    const startBtn = $('btnStart');
    const startLabel = startBtn.querySelector('span:last-child');
    startBtn.disabled = status !== 'stopped' || Boolean(pending);
    const starting = status === 'starting' || pending === 'start';
    $('startSpinner').classList.toggle('hidden', !starting);
    startBtn.querySelector('svg').classList.toggle('hidden', starting);
    startLabel.textContent = starting ? '启动中…' : '启动服务端';

    $('btnRestart').disabled = status !== 'running' || Boolean(pending);
    $('btnStop').disabled = !(status === 'running' || status === 'starting') || Boolean(pending);
    $('btnStop').querySelector('span:last-child').textContent = status === 'stopping' || pending === 'stop' || pending === 'restart' ? '正在停止…' : '停止';
    $('btnForceStop').disabled = !(status === 'running' || status === 'starting' || status === 'stopping') || Boolean(pending);
  }

  function updateConsoleStats() {
    const inst = activeInst();
    if (!inst) return;
    const st = statusOf(inst);
    const status = st.status || 'stopped';
    const meta = STATUS_META[status] || STATUS_META.stopped;
    const statusEl = $('statStatus');
    statusEl.textContent = meta.label;
    statusEl.className = `stat-value ${status === 'running' ? 'tone-ok' : status === 'starting' || status === 'stopping' ? 'tone-warn' : 'tone-muted'}`;
    $('statStatusSub').textContent =
      status === 'running' ? '服务端运行正常' : status === 'starting' ? '正在加载世界与模组…' : status === 'stopping' ? '正在保存并退出…' : '等待启动';

    if (st.startedAt) {
      $('statUptime').textContent = fmtDuration(Date.now() - Date.parse(st.startedAt));
      $('statStartedAt').textContent = `启动于 ${fmtFullDateTime(st.startedAt).slice(5)}`;
    } else {
      $('statUptime').textContent = '—';
      $('statStartedAt').textContent = '—';
    }
    $('statPid').textContent = st.pid || '—';
    $('statJava').textContent = st.java ? `Java ${st.java.version}${st.java.auto ? ' · 自动' : ''}` : `Java ${inst.javaExe ? '手动指定' : '自动检测'}`;
    $('statLaunch').textContent = st.launch ? st.launch.label : '待启动时检测';
    $('statMemory').textContent = `内存 ${inst.memoryMb} MB`;

    const ping = state.ping;
    if (ping && ping.ok) {
      $('statOnline').textContent = `${ping.online} / ${ping.max}`;
      $('statMotd').textContent = `端口 ${ping.port} · ${ping.motd || ping.version || ''}`;
    } else {
      $('statOnline').textContent = '—';
      $('statMotd').textContent = ping && ping.port ? `端口 ${ping.port} · 离线` : '端口 —';
    }
  }

  // ---------------------------------------------------------------------
  // 服务端操作
  // ---------------------------------------------------------------------
  async function doAction(action) {
    const inst = activeInst();
    if (!inst || state.pendingAction) return;
    state.pendingAction = action;
    renderChrome();
    updateConsoleStats();
    renderCommandInput();
    try {
      if (action === 'start') {
        try {
          await call(api.startInstance(inst.id));
        } catch (error) {
          if (error.code === 'EULA') {
            openModal({
              title: '需要同意 Minecraft EULA',
              sub: inst.name,
              icon: 'info',
              html: '<p>服务端文件夹中还没有同意 <code>eula=true</code>。是否自动写入 <code>eula.txt</code> 并启动？</p><p class="muted small">写入内容表示你已阅读并同意 Minecraft 最终用户许可协议（https://aka.ms/MinecraftEULA）。</p>',
              confirmText: '同意并启动',
              onConfirm: async () => {
                await call(api.acceptEula(inst.id));
                showToast('info', '已写入 eula=true，正在启动…');
                doAction('start');
              },
            });
            return;
          }
          throw error;
        }
        showToast('info', '正在启动服务端，请稍候…');
      } else if (action === 'stop') {
        const res = await call(api.stopInstance(inst.id));
        if (res && res.timedOut) showToast('warning', `等待 ${inst.stopTimeoutSec} 秒后服务端仍未退出，可稍后重试停止或使用「强制结束」。`);
        else if (res && res.ok) showToast('success', '服务端已停止。');
      } else if (action === 'force') {
        await call(api.forceStopInstance(inst.id));
        showToast('info', '已强制结束服务端进程。');
      } else if (action === 'restart') {
        await call(api.restartInstance(inst.id));
        showToast('success', '服务端已重启。');
      }
    } catch (error) {
      showToast('error', cleanError(error));
    } finally {
      state.pendingAction = null;
      await refreshState().catch(() => {});
      renderChrome();
      updateConsoleStats();
      renderCommandInput();
    }
  }

  function handleStartClick() {
    doAction('start');
  }
  function handleStopClick() {
    doAction('stop');
  }
  function handleRestartClick() {
    const inst = activeInst();
    if (!inst) return;
    confirmModal({
      title: '重启服务端？',
      sub: inst.name,
      icon: 'info',
      html: '<p>将先发送 <code>stop</code> 保存世界并等待服务端退出，然后自动重新启动。等待超时会取消本次重启。</p>',
      confirmText: '重启',
      onConfirm: async () => {
        doAction('restart');
      },
    });
  }
  function handleForceClick() {
    const inst = activeInst();
    if (!inst) return;
    confirmModal({
      title: '强制结束服务端？',
      sub: inst.name,
      icon: 'danger',
      danger: true,
      html: '<div class="warn-box">强制结束会立即终止 Java 进程，<strong>可能丢失尚未保存的世界数据</strong>。请优先使用「停止」，等待世界保存并退出。</div>',
      confirmText: '强制结束',
      onConfirm: async () => {
        doAction('force');
      },
    });
  }

  // ---------------------------------------------------------------------
  // 控制台
  // ---------------------------------------------------------------------
  function logMatcher(filter) {
    if (filter === 'server') return (e) => e.source === 'server';
    if (filter === 'panel') return (e) => e.source === 'panel';
    if (filter === 'problem') return (e) => e.level === 'warn' || e.level === 'error';
    return () => true;
  }
  function createLogRow(entry) {
    const row = document.createElement('div');
    const level = ['info', 'warn', 'error', 'success'].includes(entry.level) ? entry.level : 'info';
    row.className = `log-row level-${level}`;
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = fmtTime(entry.ts);
    const src = document.createElement('span');
    const meta = SOURCE_META[entry.source] || SOURCE_META.panel;
    src.className = `log-src ${meta.cls}`;
    src.textContent = meta.label;
    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = entry.message;
    row.append(time, src, msg);
    return row;
  }
  async function ensureLogs(id) {
    if (!id || state.logsLoaded.has(id)) return;
    try {
      const list = await call(api.getLogs(id));
      state.logs[id] = Array.isArray(list) ? list.slice(-4000) : [];
    } catch (_) {
      state.logs[id] = state.logs[id] || [];
    }
    state.logsLoaded.add(id);
  }
  function scrollLogsToBottom() {
    const body = $('logBody');
    body.scrollTop = body.scrollHeight;
  }
  function renderConsoleLogs() {
    const id = state.activeId;
    const body = $('logBody');
    body.querySelectorAll('.log-row').forEach((el) => el.remove());
    const empty = $('logEmpty');
    if (!id) return;
    const logs = state.logs[id] || [];
    const matched = logs.filter(logMatcher(state.logFilter)).slice(-1200);
    if (!matched.length) {
      empty.classList.remove('hidden');
      empty.querySelector('p').textContent = logs.length ? '当前筛选条件下暂无日志，切换筛选查看。' : '暂无日志，点击「启动服务端」后这里会实时显示输出';
    } else {
      empty.classList.add('hidden');
      const frag = document.createDocumentFragment();
      for (const entry of matched) frag.appendChild(createLogRow(entry));
      body.appendChild(frag);
    }
    if (state.autoScroll) scrollLogsToBottom();
  }
  function appendLogDOM(entry) {
    const body = $('logBody');
    const empty = $('logEmpty');
    if (!body) return;
    $('logEmpty').classList.add('hidden');
    body.appendChild(createLogRow(entry));
    const rows = body.querySelectorAll('.log-row');
    if (rows.length > 1600) {
      for (let i = 0; i < rows.length - 1200; i++) rows[i].remove();
    }
    if (state.autoScroll) scrollLogsToBottom();
  }
  function handleLogEvent(payload) {
    if (!payload || !payload.entry) return;
    const { instId, entry } = payload;
    if (!state.logs[instId]) state.logs[instId] = [];
    state.logs[instId].push(entry);
    if (state.logs[instId].length > 4000) state.logs[instId].splice(0, state.logs[instId].length - 4000);
    if (instId !== state.activeId || state.tab !== 'console') return;
    if (logMatcher(state.logFilter)(entry)) appendLogDOM(entry);
  }
  function renderCommandInput() {
    const inst = activeInst();
    const input = $('inputCommand');
    const btn = $('btnSendCommand');
    if (!inst) return;
    const status = statusOf(inst).status || 'stopped';
    const can = (status === 'running' || status === 'starting') && !state.pendingAction;
    input.disabled = !can;
    btn.disabled = !can || !input.value.trim();
    input.placeholder = can
      ? '服务端运行时可在此输入命令（如 say 大家好 / list / weather clear / op 玩家名 / stop）'
      : status === 'stopped'
        ? '启动服务端后可在此输入控制台命令'
        : '正在启动或停止中，稍候可输入命令…';
    if (!can) input.value = '';
  }
  async function handleCommandSubmit(event) {
    if (event) event.preventDefault();
    const inst = activeInst();
    if (!inst) return;
    const input = $('inputCommand');
    const text = input.value.trim();
    if (!text) return;
    if (!(statusOf(inst).status === 'running' || statusOf(inst).status === 'starting')) {
      showToast('warning', '服务端未运行，无法发送命令。');
      return;
    }
    const hist = state.cmdHistory[inst.id] || (state.cmdHistory[inst.id] = []);
    if (hist[hist.length - 1] !== text) hist.push(text);
    if (hist.length > 60) hist.shift();
    state.cmdIndex = -1;
    input.value = '';
    renderCommandInput();
    try {
      await call(api.sendCommand(inst.id, text));
    } catch (error) {
      showToast('error', cleanError(error));
      if (!input.value) input.value = text;
    }
    if (!input.disabled) input.focus();
  }

  // ---------------------------------------------------------------------
  // 文件
  // ---------------------------------------------------------------------
  function parentRel(rel) {
    const parts = String(rel || '').split('/').filter(Boolean);
    parts.pop();
    return parts.join('/');
  }
  async function loadFiles(rel) {
    const inst = activeInst();
    if (!inst) return;
    try {
      const data = await call(api.listFiles(inst.id, rel || ''));
      if (!activeInst() || activeInst().id !== inst.id) return;
      state.files.rel = data.rel || '';
      state.files.items = data.items || [];
      state.files.loadedFor = inst.id;
      renderFiles();
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }
  function renderFiles() {
    const inst = activeInst();
    if (!inst) return;
    const rel = state.files.rel;
    const crumbs = rel ? rel.split('/') : [];
    let crumbHtml = `<button type="button" class="crumb ${crumbs.length ? '' : 'current'}" data-rel="">${esc(inst.name || '根目录')}</button>`;
    let acc = '';
    crumbs.forEach((seg, idx) => {
      acc = acc ? `${acc}/${seg}` : seg;
      const last = idx === crumbs.length - 1;
      crumbHtml += `<span class="crumb-sep">/</span><button type="button" class="crumb ${last ? 'current' : ''}" data-rel="${esc(acc)}">${esc(seg)}</button>`;
    });
    $('fileBreadcrumb').innerHTML = crumbHtml;
    $('btnFileUp').disabled = !rel;
    const list = $('fileList');
    const items = state.files.items;
    if (!items.length) {
      list.innerHTML = '<div class="file-empty">这个文件夹是空的<br /><span class="small">可点击「上传文件」或把文件拖到这里</span></div>';
    } else {
      list.innerHTML = items
        .map((item) => {
          const size = item.isDir ? '—' : fmtBytes(item.size);
          const nameCell = item.isDir
            ? `<button type="button" class="file-cell-name clickable" data-act="open" title="${esc(item.name)}">${icon('#i-folder')}<span>${esc(item.name)}</span></button>`
            : `<div class="file-cell-name" title="${esc(item.name)}">${icon('#i-file')}<span>${esc(item.name)}</span></div>`;
          return `<div class="file-row ${item.isDir ? 'is-dir' : ''}" data-rel="${esc(item.rel)}" data-dir="${item.isDir ? '1' : '0'}">
            ${nameCell}
            <span class="file-size">${esc(size)}</span>
            <span class="file-time">${esc(fmtDateTime(item.mtime))}</span>
            <div class="file-actions">
              <button type="button" class="btn btn-danger-link btn-xs" data-act="delete" title="移入回收站">${icon('#i-trash')}</button>
            </div>
          </div>`;
        })
        .join('');
    }
    $('fileFoot').textContent = `${items.length} 项 · ${items.filter((i) => i.isDir).length} 个文件夹 / ${items.filter((i) => !i.isDir).length} 个文件`;
  }
  function findFileItem(rel) {
    return state.files.items.find((i) => i.rel === rel) || null;
  }
  async function openFileEditor(item) {
    const inst = activeInst();
    if (!inst) return;
    try {
      const data = await call(api.readFile(inst.id, item.rel));
      openModal({
        title: item.name,
        sub: item.rel,
        icon: 'info',
        wide: true,
        confirmText: '保存修改',
        html: '<textarea id="editorArea" class="code-editor" spellcheck="false"></textarea>',
        onOpen: (body) => {
          body.querySelector('#editorArea').value = data.content;
        },
        onConfirm: async (body) => {
          const content = body.querySelector('#editorArea').value;
          await call(api.writeFile(inst.id, item.rel, content));
          showToast('success', `已保存：${item.rel}`);
          await loadFiles(state.files.rel);
          if (item.rel === 'server.properties' && state.tab === 'settings') loadProperties();
        },
      });
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }
  async function handleFileAction(action, rel) {
    const inst = activeInst();
    if (!inst) return;
    const item = findFileItem(rel);
    if (!item) return;
    if (action === 'open') {
      if (item.isDir) await loadFiles(item.rel);
    } else if (action === 'delete') {
      confirmModal({
        title: '删除文件？',
        sub: item.rel,
        icon: 'danger',
        danger: true,
        html: `<div class="warn-box">${item.isDir ? '文件夹' : '文件'}「<strong>${esc(item.name)}</strong>」${item.isDir ? '及其中的全部内容' : ''}将被移入系统回收站。</div>`,
        confirmText: '移入回收站',
        onConfirm: async () => {
          await call(api.deleteEntry(inst.id, item.rel));
          showToast('success', '已移入回收站。');
          await loadFiles(state.files.rel);
        },
      });
    }
  }
  async function uploadFilesToCurrent(fileList) {
    const inst = activeInst();
    if (!inst || !fileList || !fileList.length) return;
    const arr = Array.from(fileList);
    try {
      showToast('info', `正在上传 ${arr.length} 个文件…`);
      const entries = [];
      for (const file of arr) {
        // eslint-disable-next-line no-await-in-loop
        const buf = await file.arrayBuffer();
        entries.push({ name: file.name, data: new Uint8Array(buf) });
      }
      await call(api.uploadFiles(inst.id, state.files.rel, entries));
      showToast('success', `已上传 ${entries.length} 个文件。`);
      await loadFiles(state.files.rel);
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }

  // ---------------------------------------------------------------------
  // 玩家
  // ---------------------------------------------------------------------
  async function loadPlayers() {
    const inst = activeInst();
    if (!inst) return;
    try {
      state.players = await call(api.getPlayers(inst.id));
    } catch (error) {
      showToast('error', cleanError(error));
      state.players = { ops: [], whitelist: [], banned: [] };
    }
    renderPlayers();
    triggerPing();
  }
  function renderPlayersOnline() {
    const tag = $('onlineCount');
    const box = $('onlinePlayers');
    if (!box) return;
    const ping = state.ping;
    const inst = activeInst();
    const running = inst && ['running', 'starting'].includes(statusOf(inst).status);
    if (ping && ping.ok) {
      tag.textContent = `${ping.online} / ${ping.max} 在线`;
      tag.className = 'tag tag-emerald';
      const sample = ping.players || [];
      box.innerHTML = sample.length
        ? sample.map((p) => `<span class="player-chip">${esc(p)}</span>`).join('')
        : `<span class="muted">${ping.online > 0 ? `当前有 ${ping.online} 人在线（服务端未返回名单）` : '当前没有玩家在线'}</span>`;
    } else {
      tag.textContent = running ? '等待响应' : '离线';
      tag.className = 'tag tag-muted';
      box.innerHTML = `<span class="muted">${running ? '服务端正在启动或尚未响应列表查询' : '服务端未运行'}</span>`;
    }
  }
  function renderPlayerList(containerId, list, type) {
    const box = $(containerId);
    if (!list || !list.length) {
      box.innerHTML = `<div class="player-empty">还没有${{ ops: 'OP 管理员', whitelist: '白名单玩家', banned: '封禁玩家' }[type]}。</div>`;
      return;
    }
    box.innerHTML = list
      .map((p) => {
        const badge = type === 'ops' ? `<span class="tag tag-amber">等级 ${Number(p.level) || 4}</span>` : type === 'banned' ? `<span class="tag tag-red" title="${esc(p.reason || '')}">已封禁</span>` : '';
        const title = type === 'banned' && p.reason ? `${p.name} · ${p.uuid} · 原因：${p.reason}` : `${p.name} · ${p.uuid}`;
        return `<div class="player-row">
          <span class="player-name" title="${esc(title)}">${esc(p.name || '未知玩家')}</span>
          ${badge}
          <span class="player-uuid" title="${esc(p.uuid)}">${esc(p.uuid)}</span>
          <button type="button" class="btn-remove" data-remove-type="${type}" data-key="${esc(p.uuid || p.name)}" title="移除">${icon('#i-trash')}</button>
        </div>`;
      })
      .join('');
  }
  function renderPlayers() {
    const data = state.players || { ops: [], whitelist: [], banned: [] };
    renderPlayerList('opList', data.ops, 'ops');
    renderPlayerList('whitelistList', data.whitelist, 'whitelist');
    renderPlayerList('banList', data.banned, 'banned');
    renderPlayersOnline();
  }
  async function addPlayerFromForm(type) {
    const inst = activeInst();
    if (!inst) return;
    let input;
    if (type === 'ops') {
      const name = $('opName').value.trim();
      const uuid = $('opUuid').value.trim();
      if (!name) return showToast('warning', '请填写玩家名。');
      input = { name, uuid, level: Number($('opLevel').value) };
    } else if (type === 'whitelist') {
      const name = $('whiteName').value.trim();
      const uuid = $('whiteUuid').value.trim();
      if (!name) return showToast('warning', '请填写玩家名。');
      input = { name, uuid };
    } else {
      const name = $('banName').value.trim();
      if (!name) return showToast('warning', '请填写玩家名。');
      input = { name, uuid: '', reason: $('banReason').value.trim() || 'Banned by an operator.' };
    }
    try {
      state.players = await call(api.addPlayer(inst.id, type, input));
      renderPlayers();
      if (type === 'ops') {
        $('opName').value = '';
        $('opUuid').value = '';
      } else if (type === 'whitelist') {
        $('whiteName').value = '';
        $('whiteUuid').value = '';
      } else {
        $('banName').value = '';
        $('banReason').value = '';
      }
      showToast('success', `已添加「${input.name}」。${type === 'whitelist' ? '注意需在服务端属性中开启 white-list=true。' : ''}`);
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }
  async function removePlayerFromList(type, key) {
    const inst = activeInst();
    if (!inst) return;
    try {
      state.players = await call(api.removePlayer(inst.id, type, key));
      renderPlayers();
      showToast('success', '已移除。');
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }

  // ---------------------------------------------------------------------
  // 备份
  // ---------------------------------------------------------------------
  function remoteFormValues() {
    return {
      url: $('remoteUrl').value.trim(),
      token: $('remoteToken').value.trim(),
      label: $('remoteLabel').value.trim(),
      autoUpload: $('remoteAuto').checked,
    };
  }
  function fillRemoteForm(inst) {
    const rc = (inst && inst.remoteBackup) || {};
    $('remoteUrl').value = rc.url || '';
    $('remoteToken').value = rc.token || '';
    $('remoteLabel').value = rc.label || '';
    $('remoteAuto').checked = Boolean(rc.autoUpload);
    $('remoteLabel').placeholder = inst ? `留空使用「${inst.name}」` : '留空使用当前实例名称';
  }
  function renderRemotePanel() {
    const inst = activeInst();
    if (!inst) return;
    const rc = inst.remoteBackup || {};
    const configured = Boolean(rc.url && rc.token);
    const tag = $('remoteSavedTag');
    tag.textContent = configured ? (rc.autoUpload ? '已配置 · 自动上传' : '已配置') : '未配置';
    tag.className = `tag ${configured ? 'tag-emerald' : 'tag-muted'}`;
    const testBtn = $('btnTestRemote');
    testBtn.disabled = state.remoteTesting || state.remoteSaving;
    testBtn.innerHTML = state.remoteTesting
      ? '<span class="spinner"></span><span>测试中…</span>'
      : `${icon('#i-bolt')}<span>测试连接</span>`;
    const saveBtn = $('btnSaveRemote');
    saveBtn.disabled = state.remoteSaving || state.remoteTesting;
    saveBtn.innerHTML = state.remoteSaving
      ? '<span class="spinner"></span><span>保存中…</span>'
      : `${icon('#i-save')}<span>保存上传设置</span>`;
    const box = $('remoteMsg');
    if (state.remoteError) {
      box.textContent = state.remoteError;
      box.className = 'remote-msg error';
    } else if (state.remoteMessage) {
      box.textContent = state.remoteMessage;
      box.className = `remote-msg ${state.remoteMessageType || 'info'}`;
    } else {
      box.className = 'remote-msg hidden';
    }
  }
  async function handleSaveRemoteConfig(event) {
    if (event) event.preventDefault();
    const inst = activeInst();
    if (!inst || state.remoteSaving || state.remoteTesting) return;
    const values = remoteFormValues();
    state.remoteError = '';
    state.remoteMessage = '';
    if (!values.url || !values.token) {
      state.remoteError = '请填写接收端地址与密钥后再保存。';
      renderRemotePanel();
      return;
    }
    state.remoteSaving = true;
    renderRemotePanel();
    try {
      await call(api.updateInstance(inst.id, { remoteBackup: values }));
      const st = await call(api.getState());
      applyState(st);
      const refreshed = activeInst();
      if (refreshed) fillRemoteForm(refreshed);
      state.remoteMessage = values.autoUpload
        ? '上传设置已保存：每次手动 / 关服 / 定时备份完成后会自动上传。'
        : '上传设置已保存：可在备份记录中点击某条的「上传」。';
      state.remoteMessageType = 'success';
      showToast('success', '远程上传设置已保存。');
    } catch (error) {
      state.remoteError = cleanError(error);
      showToast('error', state.remoteError);
    } finally {
      state.remoteSaving = false;
      renderRemotePanel();
    }
  }
  async function handleTestRemote() {
    const inst = activeInst();
    if (!inst || state.remoteTesting || state.remoteSaving) return;
    const values = remoteFormValues();
    state.remoteError = '';
    state.remoteMessage = '';
    if (!values.url || !values.token) {
      state.remoteError = '请先填写接收端地址和密钥，再测试连接。';
      renderRemotePanel();
      return;
    }
    state.remoteTesting = true;
    renderRemotePanel();
    try {
      const res = await call(api.testRemoteBackup(inst.id, values));
      state.remoteMessage = `连接成功：${res.hostname ? `接收端「${res.hostname}」` : '接收端'}${res.version ? ` v${res.version}` : ''} 可访问，密钥正确。`;
      state.remoteMessageType = 'success';
      showToast('success', '接收端连接测试成功。');
    } catch (error) {
      state.remoteError = cleanError(error);
      showToast('error', state.remoteError);
    } finally {
      state.remoteTesting = false;
      renderRemotePanel();
    }
  }
  function updateUploadProgressUI(file) {
    const p = state.uploadProgress;
    if (!p) return;
    const sel = CSS.escape(file);
    const label = document.querySelector(`[data-upload-label="${sel}"]`);
    if (label) label.textContent = p.phase === 'hash' ? '准备中…' : `上传 ${p.percent}%`;
    const track = document.querySelector(`[data-upload-track="${sel}"]`);
    const fill = document.querySelector(`[data-upload-fill="${sel}"]`);
    if (track) track.classList.remove('hidden');
    if (fill) {
      fill.classList.toggle('hash', p.phase === 'hash');
      fill.style.width = p.phase === 'hash' ? '30%' : `${p.percent}%`;
    }
  }
  async function loadBackups() {
    const inst = activeInst();
    if (!inst) return;
    $('backupAutoStop').checked = Boolean(inst.autoBackupOnStop);
    $('backupKeepInput').value = inst.backupKeep || 5;
    fillRemoteForm(inst);
    renderRemotePanel();
    try {
      state.backups = await call(api.listBackups(inst.id));
    } catch (error) {
      state.backups = [];
      showToast('error', cleanError(error));
    }
    renderBackups();
  }
  function renderBackups() {
    const list = state.backups || [];
    const total = list.reduce((sum, b) => sum + (Number(b.size) || 0), 0);
    $('backupSummary').textContent = `共 ${list.length} 份 · 占用 ${fmtBytes(total)} · 保留最近 ${activeInst() ? activeInst().backupKeep : '—'} 份`;
    const box = $('backupList');
    if (!list.length) {
      box.innerHTML = '<div class="backup-empty">还没有本地备份。可点击上方「立即备份」，或开启关服自动备份。</div>';
      return;
    }
    const tagCls = { manual: 'tag-emerald', shutdown: 'tag-blue', scheduled: 'tag-amber', crash: 'tag-red', forced: 'tag-red', 'pre-restore': 'tag-blue' };
    box.innerHTML = list
      .map((b) => {
        const reasonLabel = b.reasonLabel || b.reason || '手动';
        const uploading = state.uploadingFile === b.file;
        const p = uploading ? state.uploadProgress : null;
        const uploadLabel = p && p.phase === 'upload' ? `上传 ${p.percent}%` : uploading ? '准备中…' : '上传';
        const fillWidth = p && p.phase === 'upload' ? p.percent : 0;
        return `<div class="backup-row">
          <div class="backup-file-icon">${icon('#i-archive')}</div>
          <div class="backup-info">
            <div class="backup-name" title="${esc(b.file)}">${esc(b.file)}</div>
            <div class="backup-meta">
              <span class="tag ${tagCls[b.reason] || 'tag-muted'}">${esc(reasonLabel)}</span>
              <span>${esc(fmtFullDateTime(b.createdAt))}</span>
              <span>${esc(fmtBytes(b.size))}</span>
            </div>
            <div class="backup-upload-track ${uploading ? '' : 'hidden'}" data-upload-track="${esc(b.file)}">
              <div class="backup-upload-fill ${p && p.phase === 'hash' ? 'hash' : ''}" data-upload-fill="${esc(b.file)}" style="width:${fillWidth}%"></div>
            </div>
          </div>
          <div class="backup-actions-cell">
            <button type="button" class="btn btn-ghost btn-xs" data-backup-act="upload" data-file="${esc(b.file)}" title="上传到远端备份接收端" ${state.uploadingFile ? 'disabled' : ''}>${uploading ? '<span class="spinner"></span>' : icon('#i-upload')}<span data-upload-label="${esc(b.file)}">${uploadLabel}</span></button>
            <button type="button" class="btn btn-ghost btn-xs" data-backup-act="restore" data-file="${esc(b.file)}" title="恢复此备份（需先停止服务端）">${icon('#i-restart')}<span>恢复</span></button>
            <button type="button" class="btn btn-danger-link btn-xs" data-backup-act="delete" data-file="${esc(b.file)}" title="删除备份">${icon('#i-trash')}</button>
          </div>
        </div>`;
      })
      .join('');
  }
  async function handleCreateBackup() {
    const inst = activeInst();
    if (!inst || state.backupWorking) return;
    state.backupWorking = true;
    const btn = $('btnCreateBackup');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span><span>正在备份…</span>';
    const running = ['running', 'starting'].includes(statusOf(inst).status);
    if (running) showToast('info', '服务端运行中：将先执行 save-all 再打包，可能包含少量尚未落盘的数据。');
    try {
      const res = await call(api.createBackup(inst.id));
      showToast('success', `备份完成：${res.file}（${fmtBytes(res.size)}，耗时 ${(res.durationMs / 1000).toFixed(1)} 秒）`);
    } catch (error) {
      showToast('error', cleanError(error));
    } finally {
      state.backupWorking = false;
      btn.disabled = false;
      btn.innerHTML = `${icon('#i-archive')}<span>立即备份</span>`;
      await loadBackups();
    }
  }
  function handleBackupAction(action, fileName) {
    const inst = activeInst();
    if (!inst) return;
    if (action === 'upload') {
      if (state.uploadingFile) return;
      state.uploadingFile = fileName;
      state.uploadProgress = { phase: 'hash', percent: 0, sent: 0, total: 0 };
      state.remoteError = '';
      state.remoteMessage = '';
      renderBackups();
      renderRemotePanel();
      (async () => {
        try {
          const res = await call(api.uploadBackupRemote(inst.id, fileName));
          state.remoteError = '';
          state.remoteMessage = res.duplicate
            ? `上传完成：接收端已有相同备份「${res.file}」（${fmtBytes(res.size)}）。`
            : `上传成功：「${res.file}」已保存到接收端「${res.instance}」文件夹（${fmtBytes(res.size)}，耗时 ${(res.durationMs / 1000).toFixed(1)} 秒）。`;
          state.remoteMessageType = 'success';
          showToast('success', res.duplicate ? `接收端已有相同备份：${res.file}` : `备份已上传到接收端：${res.file}`);
        } catch (error) {
          const message = cleanError(error);
          state.remoteMessage = '';
          state.remoteError = message;
          showToast('error', message);
        } finally {
          state.uploadingFile = null;
          state.uploadProgress = null;
          if (state.tab === 'backups') renderBackups();
          renderRemotePanel();
        }
      })();
      return;
    }
    if (action === 'restore') {
      confirmModal({
        title: '恢复这个备份？',
        sub: fileName,
        icon: 'danger',
        danger: true,
        html: '<div class="warn-box">当前服务端文件夹中的所有内容将被清空，并替换为这个备份的内容。<br />恢复前会自动生成一份「恢复前保护」备份，可用于回退。<br /><strong>请先停止服务端。</strong></div>',
        confirmText: '恢复备份',
        onConfirm: async () => {
          await call(api.restoreBackup(inst.id, fileName));
          state.props = null;
          state.players = null;
          state.files.loadedFor = null;
          state.ping = null;
          showToast('success', `已恢复备份：${fileName}`);
          await loadBackups();
        },
      });
    } else if (action === 'delete') {
      confirmModal({
        title: '删除备份？',
        sub: fileName,
        icon: 'danger',
        danger: true,
        html: `<div class="warn-box">备份文件「<strong>${esc(fileName)}</strong>」将永久删除，无法恢复。</div>`,
        confirmText: '删除备份',
        onConfirm: async () => {
          await call(api.deleteBackup(inst.id, fileName));
          showToast('success', '备份已删除。');
          await loadBackups();
        },
      });
    }
  }

  // ---------------------------------------------------------------------
  // 设置：实例 + server.properties
  // ---------------------------------------------------------------------
  function fillSettingsForm(inst) {
    $('setName').value = inst.name || '';
    $('setDir').value = inst.dir || '';
    $('setJava').value = inst.javaExe || '';
    $('setMemory').value = String(inst.memoryMb || 4096);
    $('setLaunchMode').value = inst.launchMode || 'auto';
    $('setJarName').value = inst.jarName || '';
    $('setExtraArgs').value = inst.extraJvmArgs || '';
    $('setStopTimeout').value = String(inst.stopTimeoutSec || 120);
    updateMemChips();
    $('settingsError').classList.add('hidden');
    $('settingsError').textContent = '';
  }
  function updateMemChips() {
    const val = Number($('setMemory').value);
    document.querySelectorAll('#memChips .chip').forEach((chip) => {
      chip.classList.toggle('active', Number(chip.dataset.mb) === val);
    });
  }
  async function refreshJavaHint() {
    const hint = $('javaHint');
    hint.textContent = '正在检测 Java…';
    try {
      const res = await call(api.detectJava($('setJava').value.trim(), state.activeId));
      if (res.selected) {
        hint.textContent = `当前使用：${res.selected.path}（Java ${res.selected.version}${res.selected.auto ? ' · 自动检测' : ''}）`;
      } else {
        hint.textContent = $('setJava').value.trim()
          ? '找不到指定的 Java 路径，请重新选择 java.exe。'
          : '未检测到 Java，请点击「浏览…」手动选择 java.exe（推荐 Java 17 或 21）。';
      }
    } catch (error) {
      hint.textContent = `检测失败：${cleanError(error)}`;
    }
  }
  async function loadSettings() {
    const inst = activeInst();
    if (!inst) return;
    fillSettingsForm(inst);
    state.settingsDirty = false;
    refreshJavaHint();
    await loadProperties();
  }
  function collectSettingsPatch() {
    const name = $('setName').value.trim();
    const dir = $('setDir').value.trim();
    const memoryMb = Number($('setMemory').value);
    const stopTimeoutSec = Number($('setStopTimeout').value);
    const jarName = $('setJarName').value.trim();
    const javaExe = $('setJava').value.trim();
    if (!name) throw new Error('实例名称不能为空。');
    if (!dir) throw new Error('服务端文件夹不能为空。');
    if (!Number.isInteger(memoryMb) || memoryMb < 256 || memoryMb > 262144) throw new Error('内存需为 256–262144 之间的整数（MB）。');
    if (!Number.isInteger(stopTimeoutSec) || stopTimeoutSec < 10 || stopTimeoutSec > 3600) throw new Error('停止等待时间需为 10–3600 秒。');
    if (jarName && (!/\.jar$/i.test(jarName) || /[\\/]/.test(jarName))) throw new Error('指定 jar 文件名只能是根目录下的 .jar 文件名。');
    return {
      name,
      dir,
      javaExe,
      memoryMb,
      launchMode: $('setLaunchMode').value,
      jarName,
      extraJvmArgs: $('setExtraArgs').value.trim(),
      stopTimeoutSec,
    };
  }
  async function handleSaveSettings(event) {
    if (event) event.preventDefault();
    const inst = activeInst();
    if (!inst) return;
    const errorBox = $('settingsError');
    errorBox.classList.add('hidden');
    let patch;
    try {
      patch = collectSettingsPatch();
    } catch (error) {
      errorBox.textContent = cleanError(error);
      errorBox.classList.remove('hidden');
      return;
    }
    const btn = $('btnSaveSettings');
    btn.disabled = true;
    try {
      const updated = await call(api.updateInstance(inst.id, patch));
      state.settingsDirty = false;
      fillSettingsForm(updated);
      showToast('success', '实例设置已保存。');
      await refreshState();
      refreshJavaHint();
    } catch (error) {
      errorBox.textContent = cleanError(error);
      errorBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  }
  async function loadProperties() {
    const inst = activeInst();
    if (!inst) return;
    if (state.props && !state.props.missing) syncPropEntriesFromDOM();
    try {
      const res = await call(api.getProperties(inst.id));
      state.props = {
        missing: Boolean(res.missing),
        entries: propEntriesFromText(res.text || ''),
      };
      renderProperties();
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }
  function renderProperties() {
    const props = state.props;
    if (!props) return;
    $('propsMissing').classList.toggle('hidden', !props.missing);
    $('propsList').classList.toggle('hidden', props.missing);
    $('newPropKey').disabled = props.missing;
    $('newPropValue').disabled = props.missing;
    $('btnAddProp').disabled = props.missing;
    $('btnSaveProps').disabled = props.missing;
    if (props.missing) {
      $('propCount').textContent = '';
      return;
    }
    const box = $('propsList');
    box.innerHTML = props.entries
      .map((e) => {
        const isBool = /^(true|false)$/i.test(String(e.value).trim());
        const checked = isBool && String(e.value).trim().toLowerCase() === 'true';
        if (isBool) {
          return `<div class="prop-row prop-row-bool">
            <label title="${esc(e.key)}">${esc(PROP_LABELS[e.key] || e.key)}</label>
            <label class="switch-label prop-switch">
              <input type="checkbox" data-prop-key="${esc(e.key)}" data-prop-bool="1" ${checked ? 'checked' : ''} />
              <span class="switch"></span>
              <span class="prop-bool-text">${checked ? '开启 (true)' : '关闭 (false)'}</span>
            </label>
          </div>`;
        }
        return `<div class="prop-row">
          <label title="${esc(e.key)}">${esc(PROP_LABELS[e.key] || e.key)}</label>
          <input class="input mono" type="text" data-prop-key="${esc(e.key)}" value="${esc(e.value)}" spellcheck="false" />
        </div>`;
      })
      .join('');
    $('propCount').textContent = `共 ${props.entries.length} 项属性`;
  }
  function syncPropEntriesFromDOM() {
    if (!state.props || state.props.missing) return;
    document.querySelectorAll('#propsList [data-prop-key]').forEach((input) => {
      const entry = state.props.entries.find((e) => e.key === input.dataset.propKey);
      if (!entry) return;
      if (input.type === 'checkbox') entry.value = input.checked ? 'true' : 'false';
      else entry.value = input.value;
    });
  }
  function addPropertyRow() {
    if (!state.props || state.props.missing) return;
    syncPropEntriesFromDOM();
    const key = $('newPropKey').value.trim();
    const value = $('newPropValue').value.trim();
    if (!key) return showToast('warning', '请填写属性名。');
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) return showToast('warning', '属性名只能包含字母、数字、点、下划线和短横线。');
    const exist = state.props.entries.find((e) => e.key === key);
    if (exist) {
      exist.value = value;
      showToast('info', `已更新属性 ${key} 的值（记得点「保存属性」）。`);
    } else {
      state.props.entries.push({ key, value });
      showToast('info', `已添加属性 ${key}（记得点「保存属性」）。`);
    }
    $('newPropKey').value = '';
    $('newPropValue').value = '';
    renderProperties();
  }
  async function saveProperties() {
    const inst = activeInst();
    if (!inst || !state.props || state.props.missing) return;
    const updates = {};
    document.querySelectorAll('#propsList [data-prop-key]').forEach((input) => {
      updates[input.dataset.propKey] = input.type === 'checkbox' ? (input.checked ? 'true' : 'false') : input.value;
    });
    try {
      const res = await call(api.saveProperties(inst.id, updates));
      state.props = { missing: false, entries: propEntriesFromText(res.text || '') };
      renderProperties();
      showToast('success', 'server.properties 已保存。重启服务端后全部生效。');
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }

  // ---------------------------------------------------------------------
  // 计划任务
  // ---------------------------------------------------------------------
  function loadSchedule() {
    const inst = activeInst();
    if (!inst) return;
    const sch = { ...SCHEDULE_DEFAULT, ...(inst.schedule || {}) };
    $('schBackupEnabled').checked = Boolean(sch.backupEnabled);
    $('schBackupTime').value = sch.backupTime || '04:00';
    $('schRestartEnabled').checked = Boolean(sch.restartEnabled);
    $('schRestartTime').value = sch.restartTime || '04:30';
    $('schBackupLast').textContent = sch.lastBackupDate ? `上次执行：${sch.lastBackupDate}` : '尚未执行';
    $('schRestartLast').textContent = sch.lastRestartDate ? `上次执行：${sch.lastRestartDate}` : '尚未执行';
  }
  async function saveSchedule() {
    const inst = activeInst();
    if (!inst) return;
    const backupTime = $('schBackupTime').value || '04:00';
    const restartTime = $('schRestartTime').value || '04:30';
    try {
      await call(api.updateInstance(inst.id, {
        schedule: {
          backupEnabled: $('schBackupEnabled').checked,
          backupTime,
          restartEnabled: $('schRestartEnabled').checked,
          restartTime,
        },
      }));
      showToast('success', '计划任务已保存。');
      await refreshState();
      loadSchedule();
    } catch (error) {
      showToast('error', cleanError(error));
    }
  }

  // ---------------------------------------------------------------------
  // 新建 / 删除实例
  // ---------------------------------------------------------------------
  function openAddInstanceModal() {
    openModal({
      title: '新建服务端实例',
      sub: '选择包含 Minecraft 服务端的文件夹（server.jar 或 Forge 的 libraries 等）',
      icon: 'info',
      confirmText: '创建实例',
      html: `<div class="field"><label for="modalInstName">实例名称</label><input id="modalInstName" class="input" type="text" maxlength="40" placeholder="例如：生存服 1.20.1" spellcheck="false" /></div>
        <div class="field"><label for="modalInstDir">服务端文件夹</label>
          <div class="path-row"><input id="modalInstDir" class="input mono" type="text" placeholder="例如：F:\\桌面\\MC-SyncHost\\server-files01" spellcheck="false" /><button type="button" id="modalInstBrowse" class="btn btn-ghost btn-sm">浏览…</button></div>
          <p class="field-hint">如果使用以前的服务端，直接选它原来的文件夹即可，不会移动或修改其中文件。</p>
        </div>`,
      onOpen: (body) => {
        body.querySelector('#modalInstBrowse').addEventListener('click', async () => {
          try {
            const dir = await call(api.pickFolder(body.querySelector('#modalInstDir').value.trim(), '选择服务端文件夹'));
            if (dir) body.querySelector('#modalInstDir').value = dir;
          } catch (error) {
            showToast('error', cleanError(error));
          }
        });
      },
      onConfirm: async (body) => {
        const name = body.querySelector('#modalInstName').value.trim();
        const dir = body.querySelector('#modalInstDir').value.trim();
        if (!name) throw new Error('请填写实例名称。');
        if (!dir) throw new Error('请选择服务端文件夹。');
        const inst = await call(api.addInstance({ name, dir }));
        showToast('success', `已创建实例：${inst.name}`);
        const st = await call(api.setActive(inst.id));
        state.activeId = st.activeId;
        state.instances = st.instances;
        resetForInstance();
        state.tab = 'console';
        syncTabsUI();
        renderSidebar();
        renderChrome();
        await renderAllForActive();
      },
    });
  }
  function openRenameInstance(inst) {
    if (!inst) return;
    promptModal({
      title: '修改实例名称',
      sub: inst.dir,
      label: '实例名称',
      placeholder: '例如：生存服 1.21.11',
      value: inst.name,
      confirmText: '保存名称',
      icon: 'info',
      onConfirm: async (name) => {
        if (!name) throw new Error('实例名称不能为空。');
        if (name === inst.name) return;
        const updated = await call(api.updateInstance(inst.id, { name }));
        showToast('success', `实例已改名为：${updated.name}`);
        await refreshState();
        if (updated.id === state.activeId && state.tab === 'settings') {
          fillSettingsForm(updated);
          state.settingsDirty = false;
        }
      },
    });
  }
  function handleDeleteInstance(inst) {
    if (!inst) return;
    if (['running', 'starting', 'stopping'].includes(statusOf(inst).status)) {
      showToast('warning', '请先停止服务端再删除实例。');
      return;
    }
    const isActive = inst.id === state.activeId;
    confirmModal({
      title: '删除实例？',
      sub: inst.name,
      icon: 'danger',
      confirmClass: 'btn-danger-soft',
      html: `<div class="warn-box">仅从面板列表删除该实例及其日志关联；<strong>不会删除服务端文件夹</strong>（${esc(inst.dir)}）和已有的本地备份文件。</div>`,
      confirmText: '删除实例',
      onConfirm: async () => {
        await call(api.removeInstance(inst.id));
        showToast('success', `已删除实例：${inst.name}`);
        if (isActive) {
          state.activeId = null;
          resetForInstance();
        }
        await refreshState();
      },
    });
  }
  function handleRemoveInstance() {
    handleDeleteInstance(activeInst());
  }

  // ---------------------------------------------------------------------
  // 轮询（运行时长 / 在线列表）
  // ---------------------------------------------------------------------
  function triggerPing() {
    const inst = activeInst();
    if (!inst || state.pingBusy) return;
    state.pingBusy = true;
    call(api.pingInstance(inst.id))
      .then((res) => {
        if (!activeInst() || activeInst().id !== inst.id) return;
        state.ping = res;
        updateConsoleStats();
        if (state.tab === 'players') renderPlayersOnline();
      })
      .catch(() => {})
      .finally(() => {
        state.pingBusy = false;
      });
  }
  function startTimers() {
    if (state.timersStarted) return;
    state.timersStarted = true;
    setInterval(() => {
      if (!activeInst()) return;
      updateConsoleStats();
    }, 1000);
    setInterval(() => {
      if (!activeInst()) return;
      triggerPing();
    }, 5000);
  }

  // ---------------------------------------------------------------------
  // 事件绑定
  // ---------------------------------------------------------------------
  function bindEvents() {
    $('btnAddInstance').addEventListener('click', openAddInstanceModal);
    $('btnEmptyAdd').addEventListener('click', openAddInstanceModal);
    $('btnOpenDataDir').addEventListener('click', async () => {
      try {
        await call(api.openDataDir());
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });
    $('instanceList').addEventListener('click', (event) => {
      const item = event.target.closest('.instance-item');
      if (!item) return;
      const action = event.target.closest('[data-inst-action]');
      if (action) {
        event.stopPropagation();
        const inst = state.instances.find((i) => i.id === item.dataset.instId);
        if (!inst) return;
        if (action.dataset.instAction === 'rename') openRenameInstance(inst);
        else if (action.dataset.instAction === 'delete') handleDeleteInstance(inst);
        return;
      }
      selectInstance(item.dataset.instId);
    });
    $('instanceList').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.target.closest('[data-inst-action]')) return;
      const item = event.target.closest('.instance-item');
      if (!item) return;
      event.preventDefault();
      selectInstance(item.dataset.instId);
    });

    // 顶部操作
    $('btnStart').addEventListener('click', handleStartClick);
    $('btnStop').addEventListener('click', handleStopClick);
    $('btnRestart').addEventListener('click', handleRestartClick);
    $('btnForceStop').addEventListener('click', handleForceClick);
    $('btnOpenServerDir').addEventListener('click', async () => {
      const inst = activeInst();
      if (!inst) return;
      try {
        await call(api.openServerDir(inst.id));
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });

    // 页签
    $('mainTabs').addEventListener('click', (event) => {
      const tab = event.target.closest('.tab');
      if (tab) switchTab(tab.dataset.tab);
    });

    // 控制台
    $('autoScrollToggle').addEventListener('change', (e) => {
      state.autoScroll = e.target.checked;
      if (state.autoScroll) scrollLogsToBottom();
    });
    $('logFilter').addEventListener('change', (e) => {
      state.logFilter = e.target.value;
      renderConsoleLogs();
    });
    $('btnClearLogs').addEventListener('click', async () => {
      const inst = activeInst();
      if (!inst) return;
      state.logs[inst.id] = [];
      try {
        await call(api.clearLogs(inst.id));
      } catch (_) {
        // 忽略
      }
      renderConsoleLogs();
    });
    $('logBody').addEventListener('scroll', () => {
      const body = $('logBody');
      const distance = body.scrollHeight - body.scrollTop - body.clientHeight;
      if (state.autoScroll && distance > 160) {
        state.autoScroll = false;
        $('autoScrollToggle').checked = false;
      }
    });
    $('commandForm').addEventListener('submit', handleCommandSubmit);
    $('inputCommand').addEventListener('input', () => {
      const inst = activeInst();
      const can = inst && ['running', 'starting'].includes(statusOf(inst).status) && !state.pendingAction;
      $('btnSendCommand').disabled = !can || !$('inputCommand').value.trim();
    });
    $('inputCommand').addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
      const inst = activeInst();
      if (!inst) return;
      const hist = state.cmdHistory[inst.id] || [];
      if (!hist.length) return;
      event.preventDefault();
      const input = $('inputCommand');
      if (event.key === 'ArrowUp') {
        if (state.cmdIndex === -1) state.cmdIndex = hist.length;
        state.cmdIndex = Math.max(0, state.cmdIndex - 1);
        input.value = hist[state.cmdIndex] || '';
      } else {
        if (state.cmdIndex === -1) return;
        state.cmdIndex += 1;
        if (state.cmdIndex >= hist.length) {
          state.cmdIndex = -1;
          input.value = '';
        } else input.value = hist[state.cmdIndex] || '';
      }
      $('btnSendCommand').disabled = !input.value.trim();
    });

    // 文件
    $('fileBreadcrumb').addEventListener('click', (event) => {
      const crumb = event.target.closest('.crumb');
      if (!crumb || crumb.classList.contains('current')) return;
      loadFiles(crumb.dataset.rel || '');
    });
    $('btnFileUp').addEventListener('click', () => loadFiles(parentRel(state.files.rel)));
    $('btnFileRefresh').addEventListener('click', () => loadFiles(state.files.rel));
    $('btnOpenFolder').addEventListener('click', async () => {
      const inst = activeInst();
      if (!inst) return;
      try {
        await call(api.openFolder(inst.id, state.files.rel));
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });
    $('fileList').addEventListener('click', (event) => {
      const target = event.target.closest('[data-act]');
      if (!target) return;
      const row = target.closest('.file-row');
      if (!row) return;
      handleFileAction(target.dataset.act, row.dataset.rel);
    });
    $('btnUploadFile').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', async (event) => {
      const files = event.target.files;
      await uploadFilesToCurrent(files);
      event.target.value = '';
    });
    const dropZone = $('tab-files');
    dropZone.addEventListener('dragover', (event) => {
      event.preventDefault();
      $('fileList').classList.add('drag-over');
    });
    dropZone.addEventListener('dragleave', (event) => {
      if (event.target === dropZone) $('fileList').classList.remove('drag-over');
    });
    dropZone.addEventListener('drop', async (event) => {
      event.preventDefault();
      $('fileList').classList.remove('drag-over');
      if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
        await uploadFilesToCurrent(event.dataTransfer.files);
      }
    });
    $('btnNewFolder').addEventListener('click', () => {
      promptModal({
        title: '新建文件夹',
        sub: state.files.rel || '根目录',
        label: '文件夹名称',
        placeholder: '例如：mods',
        confirmText: '创建',
        onConfirm: async (value) => {
          if (!value) throw new Error('名称不能为空。');
          await call(api.createFolder(state.activeId, state.files.rel, value));
          showToast('success', `已创建文件夹：${value}`);
          await loadFiles(state.files.rel);
        },
      });
    });
    $('btnNewFile').addEventListener('click', () => {
      promptModal({
        title: '新建文件',
        sub: state.files.rel || '根目录',
        label: '文件名',
        placeholder: '例如：notes.txt',
        confirmText: '创建',
        onConfirm: async (value) => {
          if (!value) throw new Error('名称不能为空。');
          await call(api.createFile(state.activeId, state.files.rel, value, ''));
          showToast('success', `已创建文件：${value}`);
          await loadFiles(state.files.rel);
        },
      });
    });

    // 玩家
    $('btnAddOp').addEventListener('click', () => addPlayerFromForm('ops'));
    $('btnAddWhitelist').addEventListener('click', () => addPlayerFromForm('whitelist'));
    $('btnAddBan').addEventListener('click', () => addPlayerFromForm('banned'));
    for (const id of ['opName', 'whiteName', 'banName']) {
      $(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          addPlayerFromForm(id === 'opName' ? 'ops' : id === 'whiteName' ? 'whitelist' : 'banned');
        }
      });
    }
    for (const [listId] of [['opList'], ['whitelistList'], ['banList']]) {
      $(listId).addEventListener('click', (event) => {
        const btn = event.target.closest('[data-remove-type]');
        if (btn) removePlayerFromList(btn.dataset.removeType, btn.dataset.key);
      });
    }

    // 备份
    $('btnCreateBackup').addEventListener('click', handleCreateBackup);
    $('btnRefreshBackups').addEventListener('click', loadBackups);
    $('btnOpenBackupsDir').addEventListener('click', async () => {
      const inst = activeInst();
      if (!inst) return;
      try {
        await call(api.openBackupsDir(inst.id));
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });
    $('backupList').addEventListener('click', (event) => {
      const btn = event.target.closest('[data-backup-act]');
      if (btn) handleBackupAction(btn.dataset.backupAct, btn.dataset.file);
    });
    // 远程备份上传
    $('btnSaveRemote').addEventListener('click', handleSaveRemoteConfig);
    $('btnTestRemote').addEventListener('click', handleTestRemote);
    for (const id of ['remoteUrl', 'remoteToken', 'remoteLabel']) {
      $(id).addEventListener('input', () => {
        if (!state.remoteError && !state.remoteMessage) return;
        state.remoteError = '';
        state.remoteMessage = '';
        renderRemotePanel();
      });
    }
    $('remoteAuto').addEventListener('change', () => {
      if (!state.remoteError && !state.remoteMessage) return;
      state.remoteError = '';
      state.remoteMessage = '';
      renderRemotePanel();
    });
    $('btnSaveBackupConfig').addEventListener('click', async () => {
      const inst = activeInst();
      if (!inst) return;
      const keep = Number($('backupKeepInput').value);
      if (!Number.isInteger(keep) || keep < 1 || keep > 50) return showToast('warning', '保留份数需为 1–50 之间的整数。');
      try {
        await call(api.updateInstance(inst.id, { autoBackupOnStop: $('backupAutoStop').checked, backupKeep: keep }));
        showToast('success', '备份设置已保存。');
        await refreshState();
        await loadBackups();
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });

    // 设置
    $('settingsForm').addEventListener('submit', handleSaveSettings);
    $('btnResetSettings').addEventListener('click', () => {
      const inst = activeInst();
      if (inst) {
        fillSettingsForm(inst);
        refreshJavaHint();
      }
    });
    $('btnSetBrowse').addEventListener('click', async () => {
      try {
        const dir = await call(api.pickFolder($('setDir').value.trim(), '选择服务端文件夹'));
        if (dir) $('setDir').value = dir;
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });
    $('btnBrowseJava').addEventListener('click', async () => {
      try {
        const exe = await call(api.pickJavaFile($('setJava').value.trim()));
        if (exe) {
          $('setJava').value = exe;
          refreshJavaHint();
        }
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });
    $('btnDetectJava').addEventListener('click', async () => {
      try {
        const res = await call(api.detectJava('', state.activeId));
        if (res.selected) {
          $('setJava').value = res.selected.path;
          await refreshJavaHint();
          showToast('success', `已自动检测到 Java ${res.selected.version}：${res.selected.path}`);
        } else {
          showToast('warning', '未检测到 Java，请手动选择 java.exe。');
          refreshJavaHint();
        }
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });
    $('memChips').addEventListener('click', (event) => {
      const chip = event.target.closest('button[data-mb]');
      if (!chip) return;
      $('setMemory').value = chip.dataset.mb;
      updateMemChips();
    });
    $('setMemory').addEventListener('input', updateMemChips);
    $('btnRemoveInstance').addEventListener('click', handleRemoveInstance);

    // server.properties
    $('btnReloadProps').addEventListener('click', loadProperties);
    $('btnCreateProps').addEventListener('click', async () => {
      const inst = activeInst();
      if (!inst) return;
      try {
        const res = await call(api.createDefaultProperties(inst.id));
        state.props = { missing: false, entries: propEntriesFromText(res.text || '') };
        renderProperties();
        showToast('success', '已创建默认 server.properties。');
      } catch (error) {
        showToast('error', cleanError(error));
      }
    });
    $('btnRawProps').addEventListener('click', async () => {
      const inst = activeInst();
      if (!inst) return;
      if (!state.props || state.props.missing) return showToast('warning', '还没有 server.properties，请先创建默认配置或启动一次服务端。');
      await openFileEditor({ rel: 'server.properties', name: 'server.properties', editable: true });
    });
    $('propsList').addEventListener('change', (event) => {
      const input = event.target.closest('input[type="checkbox"][data-prop-key]');
      if (!input) return;
      const text = input.closest('.prop-switch')?.querySelector('.prop-bool-text');
      if (text) text.textContent = input.checked ? '开启 (true)' : '关闭 (false)';
      const entry = state.props && state.props.entries.find((e) => e.key === input.dataset.propKey);
      if (entry) entry.value = input.checked ? 'true' : 'false';
    });
    $('btnAddProp').addEventListener('click', addPropertyRow);
    $('newPropValue').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        addPropertyRow();
      }
    });
    $('btnSaveProps').addEventListener('click', saveProperties);

    // 计划任务
    $('btnSaveSchedule').addEventListener('click', saveSchedule);

    // 弹窗
    $('modalConfirm').addEventListener('click', handleModalConfirm);
    $('modalCancel').addEventListener('click', closeModal);
    $('modalClose').addEventListener('click', closeModal);
    $('modalOverlay').addEventListener('mousedown', (event) => {
      if (event.target === $('modalOverlay')) closeModal();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && state.modal && !state.modal.loading) closeModal();
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && state.modal && !state.modal.loading) {
        event.preventDefault();
        handleModalConfirm();
      }
    });
  }

  // ---------------------------------------------------------------------
  // 事件订阅与启动
  // ---------------------------------------------------------------------
  api.onState((st) => applyState(st));
  api.onLog(handleLogEvent);
  api.onStatus((status) => {
    if (!status || !status.instId) return;
    const inst = state.instances.find((i) => i.id === status.instId);
    if (inst) inst.status = status;
    renderSidebar();
    if (status.instId !== state.activeId) return;
    renderChrome();
    updateConsoleStats();
    renderCommandInput();
    if (state.tab === 'players') renderPlayersOnline();
    if (status.status === 'running') triggerPing();
  });
  api.onUploadProgress((payload) => {
    if (!payload || payload.instId !== state.activeId) return;
    const file = payload.file;
    if (payload.phase === 'hash' || payload.phase === 'upload') {
      if (state.uploadingFile !== file) {
        state.uploadingFile = file;
        if (state.tab === 'backups') renderBackups();
      }
      const percent = payload.phase === 'upload' ? Math.max(0, Math.min(100, Number(payload.percent) || 0)) : 0;
      state.uploadProgress = { phase: payload.phase, percent, sent: payload.sent || 0, total: payload.total || 0 };
      if (state.tab === 'backups') updateUploadProgressUI(file);
    } else if (payload.phase === 'done' || payload.phase === 'error') {
      if (state.uploadingFile === file) {
        state.uploadingFile = null;
        state.uploadProgress = null;
        if (state.tab === 'backups') renderBackups();
      }
      renderRemotePanel();
    }
  });
  api.onNotify((payload) => {
    if (!payload || !payload.message) return;
    showToast(payload.type || 'info', payload.message);
  });

  bindEvents();
  (async () => {
    try {
      const st = await call(api.getState());
      state.app = st.app;
      state.instances = st.instances || [];
      state.activeId = st.activeId || null;
      $('appVersion').textContent = state.app ? `v${state.app.version}` : '';
      startTimers();
      if (state.activeId) {
        await ensureLogs(state.activeId);
        syncTabsUI();
        renderSidebar();
        renderChrome();
        await loadTabData(state.tab, true);
      } else {
        renderSidebar();
        renderChrome();
      }
    } catch (error) {
      showToast('error', `初始化失败：${cleanError(error)}`);
    }
  })();
})();
