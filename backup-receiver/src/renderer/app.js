(() => {
  'use strict';

  const api = window.receiver;
  const $ = (id) => document.getElementById(id);
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ESC_MAP[ch]);
  const icon = (id) => `<svg class="icon"><use href="${id}"></use></svg>`;

  const state = {
    config: null,
    server: null,
    backups: [],
    stats: { count: 0, totalBytes: 0 },
    app: null,
    dirty: false,
    busy: false,
  };

  function pad2(n) {
    return String(n).padStart(2, '0');
  }
  function fmtBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(2)} MB`;
    return `${(n / 1024 ** 3).toFixed(2)} GB`;
  }
  function fmtDateTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso || '—');
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function toast(type, message) {
    const wrap = $('toastWrap');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = `toast ${type || 'info'}`;
    const ic = type === 'success' ? '#i-check' : type === 'error' || type === 'warning' ? '#i-alert' : '#i-upload';
    el.innerHTML = `${icon(ic)}<span>${esc(message)}</span>`;
    wrap.appendChild(el);
    setTimeout(() => {
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 200);
    }, 3200);
  }

  async function call(promise) {
    const res = await promise;
    if (!res || res.ok !== true) {
      const err = new Error((res && res.error && res.error.message) || '操作失败。');
      err.code = res && res.error && res.error.code;
      throw err;
    }
    return res.data;
  }

  function showSettingsMsg(text, isError = false) {
    const el = $('settingsMsg');
    if (!text) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = text;
    el.classList.remove('hidden');
    el.classList.toggle('error', Boolean(isError));
  }

  function fillForm() {
    if (!state.config) return;
    $('inputPort').value = String(state.config.port || '');
    $('inputToken').value = state.config.token || '';
    $('inputSaveDir').value = state.config.saveDir || '';
    state.dirty = false;
  }

  function addrRow(url, tag = '') {
    return `<div class="addr-row"><code>${esc(url)}</code><span style="display:flex;align-items:center;gap:5px">${
      tag ? `<span class="tag">${esc(tag)}</span>` : ''
    }<button class="btn btn-ghost btn-sm" type="button" data-copy="${esc(url)}">${icon('#i-copy')}<span>复制</span></button></span></div>`;
  }

  function renderStatus() {
    const srv = state.server || { running: false, port: 0, urls: [], local: '', error: null };
    const app = state.app || {};
    const stats = state.stats || { count: 0, totalBytes: 0 };
    const running = Boolean(srv.running);

    const pill = $('statusPill');
    pill.className = `pill ${running ? 'running' : 'stopped'}`;
    $('statusPillText').textContent = running ? '运行中' : '已停止';

    const tag = $('srvTag');
    tag.textContent = running ? '运行中' : '已停止';
    tag.className = `tag ${running ? 'tag-emerald' : ''}`;

    const errBox = $('srvError');
    if (srv.error) {
      errBox.textContent = srv.error;
      errBox.classList.remove('hidden');
    } else {
      errBox.classList.add('hidden');
    }

    const lan = Array.isArray(srv.urls) ? srv.urls : [];
    if (lan.length) {
      $('addrList').innerHTML = lan.map((u) => addrRow(u)).join('');
    } else {
      $('addrList').innerHTML =
        addrRow(srv.local || `http://127.0.0.1:${srv.port}`, '本机') +
        '<div class="addr-empty">未检测到局域网地址：请确认本机已连接网络，否则其他电脑无法访问。</div>';
    }

    $('statPort').textContent = srv.port ? String(srv.port) : '—';
    $('statCount').textContent = `${stats.count} 份`;
    $('statSize').textContent = fmtBytes(stats.totalBytes);
    $('statHost').textContent = app.hostname || '—';
    $('statHost').title = app.hostname || '';

    const toggle = $('btnToggle');
    toggle.className = `btn ${running ? 'btn-ghost' : 'btn-soft'}`;
    toggle.disabled = state.busy;
    toggle.innerHTML = running ? `${icon('#i-server')}<span>停止接收</span>` : `${icon('#i-upload')}<span>启动接收</span>`;

    const save = $('btnSave');
    save.disabled = state.busy;
    save.textContent = state.busy ? '处理中…' : '保存并应用';
  }

  function renderBackups() {
    const list = state.backups || [];
    const stats = state.stats || { count: list.length, totalBytes: list.reduce((s, b) => s + (Number(b.size) || 0), 0) };
    $('backupSummary').textContent = list.length
      ? `共 ${stats.count} 份 · 占用 ${fmtBytes(stats.totalBytes)} · 新收到的排在最上面`
      : '还没有收到备份';
    const box = $('backupList');
    if (!list.length) {
      box.innerHTML =
        '<div class="backup-empty">还没有收到备份。<br />在另一台电脑的控制面板「备份」页，点击某条备份的「上传」或开启自动上传；<br />接收端地址填右侧「连接信息」里的地址，密钥填上方显示的密钥。</div>';
      return;
    }
    box.innerHTML = list
      .map(
        (b) => `<div class="backup-row">
          <div class="backup-icon">${icon('#i-archive')}</div>
          <div class="backup-info">
            <div class="backup-top">
              <span class="tag tag-blue">${esc(b.instance)}</span>
              <span class="backup-name" title="${esc(b.file)}">${esc(b.file)}</span>
            </div>
            <div class="backup-meta">
              <span>${esc(fmtDateTime(b.receivedAt))}</span>
              <span>${esc(fmtBytes(b.size))}</span>
              ${b.source ? `<span>来自 ${esc(b.source)}</span>` : ''}
              ${b.sha256 ? `<span class="mono" title="SHA-256 ${esc(b.sha256)}">SHA-256 ${esc(String(b.sha256).slice(0, 12))}…</span>` : ''}
            </div>
          </div>
          <div class="backup-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-act="open" data-instance="${esc(b.instance)}" title="打开所在文件夹">${icon('#i-folder')}<span>打开</span></button>
            <button type="button" class="btn btn-ghost btn-sm" data-act="delete" data-instance="${esc(b.instance)}" data-file="${esc(b.file)}" title="删除（移入回收站）">${icon('#i-trash')}</button>
          </div>
        </div>`
      )
      .join('');
  }

  function applyState(st) {
    if (!st) return;
    state.config = st.config;
    state.server = st.server;
    state.backups = st.backups || [];
    state.stats = st.stats || { count: 0, totalBytes: 0 };
    state.app = st.app;
    if (!state.dirty) fillForm();
    renderStatus();
    renderBackups();
    $('appVersion').textContent = st.app && st.app.version ? `v${st.app.version}` : '';
  }

  async function refresh() {
    const st = await call(api.getState());
    applyState(st);
  }

  async function handleSave() {
    if (state.busy) return;
    const port = Number($('inputPort').value);
    const token = $('inputToken').value.trim();
    const saveDir = $('inputSaveDir').value.trim();
    showSettingsMsg('');
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      showSettingsMsg('端口需为 1024–65535 之间的整数。', true);
      return;
    }
    if (token.length < 4 || token.length > 128) {
      showSettingsMsg('密钥长度需为 4–128 位（建议点「随机」生成）。', true);
      return;
    }
    if (/\s/.test(token)) {
      showSettingsMsg('密钥不能包含空格。', true);
      return;
    }
    if (!saveDir) {
      showSettingsMsg('保存目录不能为空。', true);
      return;
    }
    state.busy = true;
    renderStatus();
    try {
      state.dirty = false;
      const st = await call(api.saveConfig({ port, token, saveDir }));
      applyState(st);
      if (st.server && st.server.running) {
        showSettingsMsg('已保存，接收服务运行中。');
        toast('success', '设置已保存并生效。');
      } else if (st.server && st.server.error) {
        showSettingsMsg(st.server.error, true);
        toast('error', st.server.error);
      } else {
        showSettingsMsg('已保存；接收服务当前已停止，点「启动接收」开始监听。');
      }
    } catch (error) {
      state.dirty = true;
      showSettingsMsg(error.message, true);
      toast('error', error.message);
    } finally {
      state.busy = false;
      renderStatus();
    }
  }

  async function handleToggle() {
    if (state.busy) return;
    state.busy = true;
    renderStatus();
    const wasRunning = Boolean(state.server && state.server.running);
    try {
      const st = await call(wasRunning ? api.stopServer() : api.startServer());
      applyState(st);
      if (st.server && st.server.running) toast('success', `接收服务已启动（端口 ${st.server.port}）。`);
      else if (st.server && st.server.error) toast('error', st.server.error);
      else toast('info', '接收服务已停止。');
    } catch (error) {
      toast('error', error.message);
    } finally {
      state.busy = false;
      renderStatus();
    }
  }

  function randomToken() {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function bindEvents() {
    for (const id of ['inputPort', 'inputToken', 'inputSaveDir']) {
      $(id).addEventListener('input', () => {
        state.dirty = true;
        showSettingsMsg('');
      });
    }
    $('btnBrowse').addEventListener('click', async () => {
      try {
        const picked = await call(api.pickFolder($('inputSaveDir').value.trim()));
        if (picked) {
          $('inputSaveDir').value = picked;
          state.dirty = true;
          showSettingsMsg('');
        }
      } catch (error) {
        toast('error', error.message);
      }
    });
    for (const id of ['btnOpenSaveDir', 'btnOpenDir2']) {
      $(id).addEventListener('click', async () => {
        try {
          await call(api.openSaveDir());
        } catch (error) {
          toast('error', error.message);
        }
      });
    }
    $('btnGenToken').addEventListener('click', () => {
      $('inputToken').value = randomToken();
      state.dirty = true;
      showSettingsMsg('已生成新密钥：点「保存并应用」后生效，记得同步更新控制面板里的密钥。');
    });
    $('btnCopyToken').addEventListener('click', async () => {
      try {
        await call(api.copy($('inputToken').value.trim()));
        toast('success', '密钥已复制。');
      } catch (error) {
        toast('error', error.message);
      }
    });
    $('addrList').addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-copy]');
      if (!btn) return;
      try {
        await call(api.copy(btn.dataset.copy));
        toast('success', `已复制地址：${btn.dataset.copy}`);
      } catch (error) {
        toast('error', error.message);
      }
    });
    $('btnSave').addEventListener('click', handleSave);
    $('btnToggle').addEventListener('click', handleToggle);
    $('btnRefresh').addEventListener('click', () => refresh().catch((error) => toast('error', error.message)));
    $('backupList').addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === 'open') {
        try {
          await call(api.openInstanceDir(btn.dataset.instance));
        } catch (error) {
          toast('error', error.message);
        }
      } else if (act === 'delete') {
        const instance = btn.dataset.instance;
        const file = btn.dataset.file;
        if (!window.confirm(`删除备份「${instance}/${file}」？\n文件会移入系统回收站。`)) return;
        try {
          await call(api.deleteBackup(instance, file));
          toast('success', '已删除（移入回收站）。');
          await refresh();
        } catch (error) {
          toast('error', error.message);
        }
      }
    });
    $('inputPort').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') handleSave();
    });
  }

  api.onState((st) => applyState(st));
  bindEvents();
  (async () => {
    try {
      await refresh();
    } catch (error) {
      toast('error', `初始化失败：${error.message}`);
    }
  })();
  setInterval(() => {
    if (!state.busy) refresh().catch(() => {});
  }, 3000);
})();
