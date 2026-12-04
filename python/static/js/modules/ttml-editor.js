/**
 * ttml-editor.js — TTML 逐字歌词工作台
 *
 * 与「行时间轴 LRC 编辑器」完全独立的一套界面：
 *   预览：AMLL 风格的逐字高亮播放器
 *   编辑：行 / 字两级结构，f/g/h 打轴，时间轴拖行，翻译与罗马音
 *   搜索：从 AMLL TTML DB 拉取现成逐字歌词
 *
 * 对外入口：
 *   openTtmlEditor(track, { tab: 'search'|'import' })
 *   openLyricsUnified(track)     // 自动识别格式后决定用哪个编辑器
 *   refreshLyricsEntry(trackId, prefix)  // 详情面板的格式徽标
 */

const TtmlEditor = (function () {
  'use strict';

  const state = {
    open: false,
    track: null,
    model: null,
    mode: 'edit',
    origin: { format: 'empty', label: '空白', source: '' },
    audio: null,
    playing: false,
    time: 0,
    duration: 0,
    rate: 1,
    selectedLineId: null,
    selectedSylId: null,
    dirty: false,
    saving: false,
    loading: false,
    autoScroll: true,
    history: [],
    hIndex: -1,
    timeline: null,
    raf: 0,
    _lastActiveLine: null,
    _lastActiveSyl: null,
    // 用户手动定位/滚动后，在这之前暂停"播放跟随滚动"，避免两种滚动互相打架
    _followPauseUntil: 0,
    _displayLineId: null,
    _dragSyl: null,
    _dragHistory: false,
    importOpen: false
  };

  let els = {};

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  /* ═══════════════════════════════════════════════════════════
     模型构建：TTML / LRC / 增强 LRC / 纯文本
  ═══════════════════════════════════════════════════════════ */

  function emptyModel(track) {
    return TtmlCore.createModel({
      title: track ? (track.title || '') : '',
      artists: track && track.artist ? [track.artist] : [],
      albums: track && track.album ? [track.album] : [],
      mainAgent: 'v1',
      agents: [{ id: 'v1', type: 'person' }]
    });
  }

  /* ═══════════════════════════════════════════════════════════
     打开 / 关闭
  ═══════════════════════════════════════════════════════════ */

  async function open(track, opts) {
    const o = opts || {};
    if (!track || !track.id) { showToast('缺少曲目信息', 'error'); return; }
    state.open = true;
    state.track = track;
    state.mode = o.mode || 'edit';
    state.loading = true;
    state.error = '';
    state.dirty = false;
    state.selectedLineId = null;
    state.selectedSylId = null;
    state.history = [];
    state.hIndex = -1;
    state.importOpen = false;

    ensureEls();
    openModal('ttml-editor-modal');
    els.root.scrollLeft = 0;
    renderShell();
    renderLoading();

    try {
      const data = await GET(`/tracks/${track.id}/lyrics-state`);
      const st = data.state || {};
      state.origin = { format: st.format || 'empty', label: st.label || '空白', source: st.source || 'none' };
      if (st.format === 'ttml' && st.ttml) {
        state.model = TtmlCore.parse(st.ttml);
      } else {
        // 行级歌词（LRC/纯文本）不属于本编辑器；这里只接受 TTML，
        // 用户可以在空状态里搜索 TTML 或导入 TTML 文本。
        state.model = emptyModel(track);
      }
      if (!state.model.meta.title) state.model.meta.title = track.title || '';
      if (!state.model.meta.artists.length && track.artist) state.model.meta.artists = [track.artist];
      if (!state.model.meta.albums.length && track.album) state.model.meta.albums = [track.album];

      state.duration = track.duration || 0;
      resetHistory();
      if (state.model.lines.length) pushHistory();
      state.loading = false;
      renderShell();
      renderAll();
      initTimeline();
      bindAudio();
      startLoop();
      if (o.tab === 'search') TtmlSearch.open();
      if (o.tab === 'import') toggleImport(true);
      selectFirstLine();
    } catch (e) {
      state.loading = false;
      state.error = e.serverMessage || e.message || '加载失败';
      renderShell();
      renderLoading();
    }
  }


  /** 按 z-index 取最上层弹窗（DOM 顺序不可靠） */
  function topmostModal() {
    const list = Array.from(document.querySelectorAll('.modal-overlay.open'));
    let top = null;
    let maxZ = -1;
    for (const m of list) {
      const z = parseInt(getComputedStyle(m).zIndex || '0', 10);
      if (z >= maxZ) { maxZ = z; top = m; }
    }
    return top;
  }

  function close(force) {
    if (!state.open) return;
    if (state.dirty && !force) {
      showConfirm('放弃未保存的修改？', '当前 TTML 修改尚未保存。', () => close(true));
      return;
    }
    state.open = false;
    stopLoop();
    if (state.audio) { state.audio.pause(); }
    if (state.timeline) { state.timeline.destroy(); state.timeline = null; }
    TtmlSearch.close();
    closeModal('ttml-editor-modal');
    if (state.track) refreshLyricsEntry(state.track.id);
  }

  /* ═══════════════════════════════════════════════════════════
     元素缓存 / 外壳
  ═══════════════════════════════════════════════════════════ */

  function ensureEls() {
    els = {
      modal: $('ttml-editor-modal'),
      root: $('ttml-editor-root'),
      title: $('ttml-editor-title'),
      sub: $('ttml-editor-sub'),
      chip: $('ttml-format-chip'),
      modeEdit: $('ttml-mode-edit'),
      modePreview: $('ttml-mode-preview'),
      list: $('ttml-line-list'),
      inspector: $('ttml-inspector'),
      preview: $('ttml-preview-stage'),
      timelineWrap: $('ttml-timeline-wrap'),
      canvas: $('ttml-timeline-canvas'),
      play: $('ttml-play'),
      time: $('ttml-time-current'),
      total: $('ttml-time-total'),
      progress: $('ttml-progress-fill'),
      progressBar: $('ttml-progress-bar'),
      speed: $('ttml-speed'),
      stampStart: $('ttml-stamp-start'),
      stampJoin: $('ttml-stamp-join'),
      stampEnd: $('ttml-stamp-end'),
      undo: $('ttml-undo'),
      redo: $('ttml-redo'),
      save: $('ttml-save'),
      dirty: $('ttml-dirty-dot'),
      importPanel: $('ttml-import-panel'),
      importText: $('ttml-import-text'),
      importFile: $('ttml-import-file'),
      importHint: $('ttml-import-hint'),
      stats: $('ttml-stats'),
      autoScroll: $('ttml-autoscroll')
    };
    if (state._bound) return;
    state._bound = true;

    TtmlSearch.init({
      query: function () {
        const meta = state.model && state.model.meta ? state.model.meta : {};
        return {
          title: (meta.title || (state.track && state.track.title) || ''),
          artist: (meta.artists && meta.artists[0]) || (state.track && state.track.artist) || ''
        };
      },
      onApply: applyRemote
    });

    $('ttml-editor-close').addEventListener('click', () => close());
    els.modeEdit.addEventListener('click', () => setMode('edit'));
    els.modePreview.addEventListener('click', () => setMode('preview'));
    els.play.addEventListener('click', togglePlay);
    els.stampStart.addEventListener('click', () => stamp('start'));
    els.stampJoin.addEventListener('click', () => stamp('join'));
    els.stampEnd.addEventListener('click', () => stamp('end'));
    els.undo.addEventListener('click', undo);
    els.redo.addEventListener('click', redo);
    els.save.addEventListener('click', save);
    els.speed.addEventListener('change', () => { state.rate = parseFloat(els.speed.value) || 1; if (state.audio) state.audio.playbackRate = state.rate; });
    els.progressBar.addEventListener('click', (e) => {
      const rect = els.progressBar.getBoundingClientRect();
      seek(((e.clientX - rect.left) / rect.width) * (state.duration || 0));
    });
    if (els.autoScroll) {
      els.autoScroll.addEventListener('change', () => { state.autoScroll = els.autoScroll.checked; });
    }
    $('ttml-search-btn').addEventListener('click', () => TtmlSearch.open());
    $('ttml-import-btn').addEventListener('click', () => toggleImport());
    $('ttml-export-btn').addEventListener('click', exportTtml);
    $('ttml-copy-btn').addEventListener('click', copyTtml);
    $('ttml-import-apply').addEventListener('click', applyImport);
    $('ttml-import-cancel').addEventListener('click', () => toggleImport(false));
    $('ttml-import-file').addEventListener('change', onImportFile);
    $('ttml-import-text').addEventListener('input', updateImportHint);
    $('ttml-import-tab-text').addEventListener('click', () => switchImportTab('text'));
    $('ttml-import-tab-file').addEventListener('click', () => switchImportTab('file'));

    document.addEventListener('keydown', onKeyDown, true);

    // 用户自己滚动列表时同样暂停跟随（只监听用户手势，避免被程序化滚动误触发）
    if (els.list) {
      const onUserScroll = () => pauseFollow(2500);
      els.list.addEventListener('wheel', onUserScroll, { passive: true });
      els.list.addEventListener('touchstart', onUserScroll, { passive: true });
    }
  }

  function setMode(mode) {
    state.mode = mode;
    els.root.classList.toggle('mode-edit', mode === 'edit');
    els.root.classList.toggle('mode-preview', mode === 'preview');
    els.modeEdit.classList.toggle('active', mode === 'edit');
    els.modePreview.classList.toggle('active', mode === 'preview');
    if (mode === 'preview') {
      state.autoScroll = true;
    }
    updatePreviewTransform(true);
  }

  function renderShell() {
    const t = state.track || {};
    if (els.title) els.title.textContent = t.title || t.filename || '未命名';
    if (els.sub) els.sub.textContent = [t.artist, t.album].filter(Boolean).join(' · ');
    if (els.chip) {
      const origin = state.origin.format;
      const chipMap = {
        ttml: ['TTML', 'ok'],
        'lrc-enhanced': ['增强 LRC', 'warn'],
        lrc: ['LRC', 'warn'],
        plain: ['纯文本', 'muted'],
        empty: ['空白', 'muted']
      };
      const item = chipMap[origin] || ['—', 'muted'];
      els.chip.textContent = item[0];
      els.chip.className = 'ttml-chip ' + item[1];
      els.chip.title = state.origin.source === 'ttml-sidecar' ? '来自同名 .ttml 文件' : '来自音频内嵌歌词';
    }
    updateStats();
    els.root.classList.toggle('mode-edit', state.mode === 'edit');
    els.root.classList.toggle('mode-preview', state.mode === 'preview');
    els.modeEdit.classList.toggle('active', state.mode === 'edit');
    els.modePreview.classList.toggle('active', state.mode === 'preview');
    updateDirty();
  }

  function updateStats() {
    if (!els.stats || !state.model) return;
    const s = TtmlCore.stats(state.model);
    els.stats.textContent = `${s.lines} 行 · ${s.chars} 字${s.bgLines ? ' · ' + s.bgLines + ' 背景行' : ''}${s.translations ? ' · ' + s.translations + ' 翻译' : ''}`;
  }

  function renderLoading() {
    if (!els.list) return;
    if (state.loading) {
      els.list.innerHTML = '<div class="ttml-loading"><div class="ttml-spinner"></div><span>读取歌词…</span></div>';
      if (els.preview) els.preview.innerHTML = '';
      return;
    }
    if (state.error) {
      els.list.innerHTML = `<div class="ttml-error">${esc(state.error)}</div>`;
    }
  }

  function renderAll() {
    renderList();
    renderPreview();
    renderInspector();
    updateTransport();
    updateStats();
    if (state.timeline) state.timeline.render();
  }

  /* ═══════════════════════════════════════════════════════════
     历史
  ═══════════════════════════════════════════════════════════ */

  function snapshot() {
    return JSON.stringify({
      meta: state.model.meta,
      lines: state.model.lines
    });
  }

  function resetHistory() {
    state.history = [];
    state.hIndex = -1;
    updateHistoryButtons();
  }

  function pushHistory() {
    if (state.loading || !state.model) return;
    const snap = snapshot();
    if (state.history[state.hIndex] === snap) return;
    state.history = state.history.slice(0, state.hIndex + 1);
    state.history.push(snap);
    if (state.history.length > 120) state.history.shift();
    state.hIndex = state.history.length - 1;
    updateHistoryButtons();
  }

  function restore(snap) {
    const data = JSON.parse(snap);
    state.model.meta = data.meta;
    state.model.lines = data.lines;
    if (!state.model.lines.find((l) => l.id === state.selectedLineId)) {
      state.selectedLineId = state.model.lines.length ? state.model.lines[0].id : null;
    }
    if (!state.model.lines.find((l) => l.syllables.some((s) => s.id === state.selectedSylId))) {
      state.selectedSylId = null;
    }
    state.dirty = true;
    updateDirty();
    renderAll();
  }

  function undo() {
    if (state.hIndex <= 0) return;
    state.hIndex -= 1;
    restore(state.history[state.hIndex]);
    updateHistoryButtons();
  }

  function redo() {
    if (state.hIndex >= state.history.length - 1) return;
    state.hIndex += 1;
    restore(state.history[state.hIndex]);
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    if (els.undo) els.undo.disabled = state.hIndex <= 0;
    if (els.redo) els.redo.disabled = state.hIndex >= state.history.length - 1;
  }

  function updateDirty() {
    if (els.dirty) els.dirty.classList.toggle('on', state.dirty);
    if (els.save) els.save.classList.toggle('is-dirty', state.dirty);
  }

  function markDirty() {
    state.dirty = true;
    updateDirty();
  }

  /* ═══════════════════════════════════════════════════════════
     列表渲染
  ═══════════════════════════════════════════════════════════ */

  function renderList() {
    if (!els.list || !state.model) return;
    const lines = state.model.lines;
    if (!lines.length) {
      els.list.innerHTML = `<div class="ttml-empty">
        <div class="ttml-empty-title">还没有 TTML 歌词</div>
        <div class="ttml-empty-actions">
          <button class="toolbar-btn primary" onclick="TtmlSearch.open()"><i class="bi bi-search"></i> 搜索 TTML</button>
          <button class="toolbar-btn" onclick="TtmlEditor.openImport()">导入</button>
          <button class="toolbar-btn" onclick="TtmlEditor.addFirstLine()">新建空行</button>
        </div>
      </div>`;
      return;
    }
    const html = [];
    let lastParent = null;
    for (const line of lines) {
      if (line.bg && line.parent !== lastParent) continue;
      if (!line.bg) lastParent = line.id;
      html.push(lineHtml(line));
    }
    els.list.innerHTML = html.join('');
    bindListEvents();
    scrollSelectionIntoView();
  }

  function lineHtml(line) {
    const sel = line.id === state.selectedLineId;
    const syls = line.syllables.map((s) => {
      const active = s.id === state.selectedSylId;
      return `<span class="ttml-syl${active ? ' active' : ''}" data-sid="${s.id}" title="${TtmlCore.formatClock(s.start)} → ${TtmlCore.formatClock(s.end)}">${esc(s.text) || '<i class="ttml-syl-empty"></i>'}</span>`;
    }).join('');
    const bgs = state.model.lines.filter((b) => b.bg && b.parent === line.id);
    const bgChip = bgs.length ? `<span class="ttml-badge bg" title="背景人声">BG</span>` : '';
    const duetChip = line.duet ? '<span class="ttml-badge duet" title="对唱">对唱</span>' : '';
    const tr = line.translation ? `<div class="ttml-line-tr">${esc(line.translation)}</div>` : '';
    const rom = line.romanization ? `<div class="ttml-line-rom">${esc(line.romanization)}</div>` : '';
    const bgLines = bgs.map((b) => `<div class="ttml-line-bgtext">${esc(TtmlCore.lineText(b))}</div>`).join('');
    return `<div class="ttml-line${sel ? ' selected' : ''}${line.bg ? ' is-bg' : ''}" data-lid="${line.id}">
      <div class="ttml-line-gutter">
        <button class="ttml-line-time" data-act="seek" title="跳到这里">${TtmlCore.formatClock(line.start)}</button>
        <span class="ttml-line-dur">${(Math.max(0, line.end - line.start)).toFixed(2)}s</span>
      </div>
      <div class="ttml-line-body">
        <div class="ttml-line-text">${syls}<button class="ttml-add-syl" data-act="add-syl" title="在末尾加字">+</button></div>
        ${tr}${rom}${bgLines}
      </div>
      <div class="ttml-line-side">
        ${duetChip}${bgChip}
      </div>
    </div>`;
  }

  function bindListEvents() {
    els.list.querySelectorAll('.ttml-line').forEach((row) => {
      const lid = row.dataset.lid;
      row.addEventListener('click', (e) => {
        const sylEl = e.target.closest('.ttml-syl');
        if (sylEl) {
          selectSyllable(lid, sylEl.dataset.sid);
          e.stopPropagation();
          return;
        }
        if (e.target.closest('.ttml-add-syl')) {
          addSyllable(lid);
          e.stopPropagation();
          return;
        }
        if (e.target.closest('.ttml-line-time')) {
          const line = findLine(lid);
          if (line) seek(line.start);
          selectLine(lid);
          e.stopPropagation();
          return;
        }
        selectLine(lid);
      });
      row.addEventListener('dblclick', (e) => {
        const sylEl = e.target.closest('.ttml-syl');
        if (sylEl) {
          selectSyllable(lid, sylEl.dataset.sid);
          startInlineEdit(sylEl, lid, sylEl.dataset.sid);
        }
      });
    });
  }

  function startInlineEdit(el, lid, sid) {
    const syl = findSyllable(lid, sid);
    if (!syl) return;
    const input = document.createElement('input');
    input.className = 'ttml-syl-input';
    input.value = syl.text;
    el.replaceWith(input);
    input.focus();
    input.select();
    const commit = () => {
      const val = input.value;
      pushHistory();
      syl.text = val;
      TtmlCore.reflow(state.model);
      markDirty();
      renderList();
      renderPreview();
      renderInspector();
      state.timeline && state.timeline.render();
    };
    input.addEventListener('blur', commit, { once: true });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = syl.text; input.blur(); }
      e.stopPropagation();
    });
  }

  /**
   * 暂停"播放跟随滚动"一小段时间。
   * 播放时列表由播放进度驱动；用户点歌词块/滚轮看别处时，若立刻被拉回去就会
   * "看不到自己点的那句、也不知道播到哪"。这里给一个短窗口，让手动定位生效。
   */
  function pauseFollow(ms) {
    state._followPauseUntil = Date.now() + (ms || 2500);
  }

  /** 把"正在播放"的行同步到列表高亮（此前只有预览区高亮，列表里看不出播到哪句） */
  function markPlayingLine(activeId) {
    if (!els.list) return;
    const prev = els.list.querySelector('.ttml-line.playing');
    if (prev && prev.dataset.lid !== activeId) prev.classList.remove('playing');
    if (!activeId) return;
    const row = els.list.querySelector(`.ttml-line[data-lid="${activeId}"]`);
    if (row) row.classList.add('playing');
  }

  function scrollSelectionIntoView() {
    if (!state.selectedLineId) return;
    const row = els.list.querySelector(`.ttml-line[data-lid="${state.selectedLineId}"]`);
    if (!row) return;
    const rect = row.getBoundingClientRect();
    const listRect = els.list.getBoundingClientRect();
    if (rect.top < listRect.top + 8 || rect.bottom > listRect.bottom - 8) {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  /* ═══════════════════════════════════════════════════════════
     选择
  ═══════════════════════════════════════════════════════════ */

  function findLine(id) {
    return (state.model.lines || []).find((l) => l.id === id) || null;
  }
  function findSyllable(lid, sid) {
    const line = findLine(lid);
    if (!line) return null;
    return line.syllables.find((s) => s.id === sid) || null;
  }
  function selectedLine() { return findLine(state.selectedLineId); }
  function selectedSyllable() {
    const l = selectedLine();
    if (!l) return null;
    return l.syllables.find((s) => s.id === state.selectedSylId) || null;
  }

  function selectFirstLine() {
    const first = (state.model.lines || []).filter((l) => !l.bg)[0];
    if (first) selectLine(first.id);
  }

  function selectLine(id, opts) {
    state.selectedLineId = id;
    if (!opts || !opts.keepSyl) state.selectedSylId = null;
    updateSelection();
    // 点击时间轴上的歌词块、用快捷键切换、或从搜索/预览跳转时，把下面列表里对应的行
    // 滚进可视区域——否则选中了却看不见，用户只能自己去找。
    // 播放中还要先暂停"跟随播放滚动"，不然刚滚过去就被播放位置拉回来。
    // opts.noScroll 留给"不希望在滚动过程中触发滚动"的场景（如拖拽中的批量重排）。
    if (!opts || !opts.noScroll) {
      pauseFollow(2500);
      scrollSelectionIntoView();
    }
  }

  function selectSyllable(lid, sid) {
    state.selectedLineId = lid;
    state.selectedSylId = sid;
    updateSelection();
  }

  function updateSelection() {
    if (els.list) {
      els.list.querySelectorAll('.ttml-line').forEach((row) => {
        row.classList.toggle('selected', row.dataset.lid === state.selectedLineId);
      });
      els.list.querySelectorAll('.ttml-syl').forEach((el) => {
        el.classList.toggle('active', el.dataset.sid === state.selectedSylId);
      });
    }
    renderInspector();
    if (state.timeline) state.timeline.render();
  }

  /* ═══════════════════════════════════════════════════════════
     编辑器：增删改
  ═══════════════════════════════════════════════════════════ */

  function addFirstLine() {
    pushHistory();
    const t = state.time || 0;
    const line = TtmlCore.createLine({ start: t, end: t + 4, syllables: [] });
    line.syllables.push(TtmlCore.createSyllable('', t, t + 4));
    state.model.lines.push(line);
    markDirty();
    renderAll();
    selectLine(line.id);
  }

  function addLineAfter(lid) {
    pushHistory();
    const idx = state.model.lines.findIndex((l) => l.id === lid);
    const ref = idx >= 0 ? state.model.lines[idx] : null;
    const t = state.time || (ref ? ref.end : 0);
    const line = TtmlCore.createLine({ start: t, end: t + 4, key: '', agent: (ref && ref.agent) || state.model.meta.mainAgent });
    line.syllables.push(TtmlCore.createSyllable('', t, t + 4));
    state.model.lines.splice(idx + 1, 0, line);
    markDirty();
    renderAll();
    selectLine(line.id);
  }

  function deleteLine(lid) {
    pushHistory();
    state.model.lines = state.model.lines.filter((l) => l.id !== lid && l.parent !== lid);
    if (state.selectedLineId === lid) state.selectedLineId = null;
    markDirty();
    renderAll();
  }

  function addSyllable(lid) {
    const line = findLine(lid);
    if (!line) return;
    pushHistory();
    const last = line.syllables[line.syllables.length - 1];
    const start = state.time || (last ? last.end : line.start);
    const syl = TtmlCore.createSyllable('', start, start + 0.3);
    line.syllables.push(syl);
    TtmlCore.reflow(state.model);
    markDirty();
    renderAll();
    selectSyllable(lid, syl.id);
    inlineEditSelected();
  }

  function splitSyllable() {
    const syl = selectedSyllable();
    const line = selectedLine();
    if (!syl || !line) return;
    const idx = line.syllables.indexOf(syl);
    pushHistory();
    const text = syl.text;
    const mid = Math.max(1, Math.floor(text.length / 2));
    const dur = Math.max(0.05, syl.end - syl.start);
    const cut = syl.start + dur * (mid / Math.max(1, text.length));
    const right = TtmlCore.createSyllable(text.slice(mid), cut, syl.end);
    syl.text = text.slice(0, mid);
    syl.end = cut;
    line.syllables.splice(idx + 1, 0, right);
    TtmlCore.reflow(state.model);
    markDirty();
    renderAll();
    selectSyllable(line.id, right.id);
  }

  function mergeSyllable() {
    const syl = selectedSyllable();
    const line = selectedLine();
    if (!syl || !line) return;
    const idx = line.syllables.indexOf(syl);
    const next = line.syllables[idx + 1];
    if (!next) return;
    pushHistory();
    syl.text += next.text;
    syl.end = next.end;
    line.syllables.splice(idx + 1, 1);
    TtmlCore.reflow(state.model);
    markDirty();
    renderAll();
    selectSyllable(line.id, syl.id);
  }

  function deleteSyllable() {
    const syl = selectedSyllable();
    const line = selectedLine();
    if (!syl || !line) return;
    pushHistory();
    const idx = line.syllables.indexOf(syl);
    line.syllables.splice(idx, 1);
    if (!line.syllables.length) line.syllables.push(TtmlCore.createSyllable('', line.start, line.end));
    TtmlCore.reflow(state.model);
    markDirty();
    state.selectedSylId = line.syllables[Math.min(idx, line.syllables.length - 1)].id;
    renderAll();
  }

  function toggleDuet() {
    const line = selectedLine();
    if (!line) return;
    pushHistory();
    line.duet = !line.duet;
    if (line.duet) {
      if (!state.model.meta.agents.find((a) => a.id === 'v2')) {
        state.model.meta.agents.push({ id: 'v2', type: 'other' });
      }
      line.agent = 'v2';
    } else {
      line.agent = state.model.meta.mainAgent;
    }
    markDirty();
    renderAll();
  }

  function deleteSelectedLine() {
    if (state.selectedLineId) deleteLine(state.selectedLineId);
  }

  function addBgLine() {
    const line = selectedLine();
    if (!line) return;
    pushHistory();
    const bg = TtmlCore.createLine({
      start: line.start, end: line.end, agent: line.agent, duet: line.duet,
      bg: true, parent: line.id
    });
    bg.syllables.push(TtmlCore.createSyllable('（背景和声）', line.start, line.end));
    const idx = state.model.lines.indexOf(line);
    state.model.lines.splice(idx + 1, 0, bg);
    markDirty();
    renderAll();
    selectLine(bg.id);
  }

  /* ═══════════════════════════════════════════════════════════
     属性面板
  ═══════════════════════════════════════════════════════════ */

  function renderInspector() {
    if (!els.inspector || !state.model) return;
    const line = selectedLine();
    if (!line) {
      els.inspector.innerHTML = '<div class="ttml-inspector-empty">选择一行开始编辑</div>';
      return;
    }
    const syl = selectedSyllable();
    const s = syl || { start: line.start, end: line.end, text: '', roman: '' };
    els.inspector.innerHTML = `
      <div class="ttml-insp-row">
        <div class="ttml-insp-group">
          <label>行</label>
          <div class="ttml-insp-line-time">
            <input type="text" class="ttml-input mono" id="ttml-line-start" value="${TtmlCore.formatClock(line.start)}" data-field="line-start" title="行开始">
            <span class="ttml-dash">→</span>
            <input type="text" class="ttml-input mono" id="ttml-line-end" value="${TtmlCore.formatClock(line.end)}" data-field="line-end" title="行结束">
          </div>
        </div>
        <div class="ttml-insp-group grow">
          <label>翻译</label>
          <input type="text" class="ttml-input" id="ttml-line-tr" value="${esc(line.translation)}" placeholder="翻译" data-field="line-translation">
        </div>
        <div class="ttml-insp-group grow">
          <label>罗马音</label>
          <input type="text" class="ttml-input" id="ttml-line-roman" value="${esc(line.romanization)}" placeholder="罗马音" data-field="line-roman">
        </div>
        <div class="ttml-insp-actions">
          <button class="ttml-icon-btn" data-act="duet" title="对唱"><i class="bi bi-people"></i></button>
          <button class="ttml-icon-btn" data-act="bg" title="背景人声"><i class="bi bi-soundwave"></i></button>
          <button class="ttml-icon-btn" data-act="add-line" title="在下方插入行"><i class="bi bi-plus-lg"></i></button>
          <button class="ttml-icon-btn danger" data-act="del-line" title="删除行"><i class="bi bi-trash"></i></button>
        </div>
      </div>
      ${syl ? `<div class="ttml-insp-row sub">
        <div class="ttml-insp-group">
          <label>字</label>
          <input type="text" class="ttml-input" id="ttml-syl-text" value="${esc(syl.text)}" placeholder="字" data-field="syl-text">
        </div>
        <div class="ttml-insp-group">
          <label>起 → 止</label>
          <div class="ttml-insp-line-time">
            <input type="text" class="ttml-input mono" id="ttml-syl-start" value="${TtmlCore.formatClock(syl.start)}" data-field="syl-start">
            <span class="ttml-dash">→</span>
            <input type="text" class="ttml-input mono" id="ttml-syl-end" value="${TtmlCore.formatClock(syl.end)}" data-field="syl-end">
          </div>
        </div>
        <div class="ttml-insp-group grow">
          <label>罗马音</label>
          <input type="text" class="ttml-input" id="ttml-syl-roman" value="${esc(syl.roman || '')}" placeholder="罗马音" data-field="syl-roman">
        </div>
        <div class="ttml-insp-actions">
          <button class="ttml-icon-btn" data-act="split-syl" title="按光标拆分（合并到相邻字）"><i class="bi bi-scissors"></i></button>
          <button class="ttml-icon-btn" data-act="merge-syl" title="与下一个字合并"><i class="bi bi-arrow-bar-right"></i></button>
          <button class="ttml-icon-btn danger" data-act="del-syl" title="删除这个字"><i class="bi bi-x-lg"></i></button>
        </div>
      </div>` : ''}
    `;
    bindInspector();
  }

  function bindInspector() {
    const line = selectedLine();
    if (!line) return;
    const syl = selectedSyllable();

    const onTimeCommit = (el, apply) => {
      el.addEventListener('change', () => {
        const v = TtmlCore.parseTime(el.value);
        if (v === null) { el.classList.add('invalid'); return; }
        el.classList.remove('invalid');
        pushHistory();
        apply(v);
        TtmlCore.reflow(state.model);
        markDirty();
        renderAll();
      });
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.blur(); e.stopPropagation(); });
    };

    const lineStart = $('ttml-line-start');
    const lineEnd = $('ttml-line-end');
    if (lineStart) onTimeCommit(lineStart, (v) => shiftLine(line, v - line.start, { noHistory: true }));
    if (lineEnd) onTimeCommit(lineEnd, (v) => { line.end = Math.max(line.start, v); });

    const tr = $('ttml-line-tr');
    if (tr) {
      tr.addEventListener('change', () => {
        pushHistory();
        line.translation = tr.value.trim();
        markDirty();
        renderList(); renderPreview(); state.timeline && state.timeline.render();
      });
      tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') tr.blur(); e.stopPropagation(); });
    }
    const roman = $('ttml-line-roman');
    if (roman) {
      roman.addEventListener('change', () => {
        pushHistory();
        line.romanization = roman.value.trim();
        markDirty();
        renderList(); renderPreview();
      });
      roman.addEventListener('keydown', (e) => { if (e.key === 'Enter') roman.blur(); e.stopPropagation(); });
    }

    if (syl) {
      const st = $('ttml-syl-text');
      if (st) {
        st.addEventListener('input', () => {
          syl.text = st.value;
          updateLineDom(line);
          renderPreview();
          state.timeline && state.timeline.render();
        });
        st.addEventListener('change', () => { pushHistory(); markDirty(); });
        st.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') { st.blur(); }
          e.stopPropagation();
        });
      }
      const ss = $('ttml-syl-start');
      const se = $('ttml-syl-end');
      if (ss) onTimeCommit(ss, (v) => { syl.start = v; if (syl.end < v) syl.end = v; });
      if (se) onTimeCommit(se, (v) => { syl.end = Math.max(syl.start, v); });
      const sr = $('ttml-syl-roman');
      if (sr) {
        sr.addEventListener('change', () => { pushHistory(); syl.roman = sr.value.trim(); markDirty(); renderPreview(); });
        sr.addEventListener('keydown', (e) => { if (e.key === 'Enter') sr.blur(); e.stopPropagation(); });
      }
    }

    els.inspector.querySelectorAll('[data-act]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const act = btn.dataset.act;
        if (act === 'duet') toggleDuet();
        else if (act === 'bg') addBgLine();
        else if (act === 'add-line') addLineAfter(line.id);
        else if (act === 'del-line') deleteSelectedLine();
        else if (act === 'split-syl') splitSyllable();
        else if (act === 'merge-syl') mergeSyllable();
        else if (act === 'del-syl') deleteSyllable();
      });
    });
  }

  function shiftLine(line, delta, opts) {
    if (!delta) return;
    const apply = () => {
      line.start = Math.max(0, line.start + delta);
      line.end = Math.max(line.start, line.end + delta);
      for (const s of line.syllables) {
        s.start = Math.max(0, s.start + delta);
        s.end = Math.max(s.start, s.end + delta);
      }
    };
    apply();
    for (const b of state.model.lines.filter((x) => x.bg && x.parent === line.id)) {
      shiftLine(b, delta, { noHistory: true, silent: true });
    }
    if (!opts || !opts.noHistory) {
      pushHistory();
      markDirty();
    }
  }

  function inlineEditSelected() {
    const row = els.list.querySelector(`.ttml-syl[data-sid="${state.selectedSylId}"]`);
    if (row) startInlineEdit(row, state.selectedLineId, state.selectedSylId);
  }

  /* ═══════════════════════════════════════════════════════════
     预览（AMLL 风格）
  ═══════════════════════════════════════════════════════════ */

  function renderPreview() {
    if (!els.preview) return;
    const model = state.model;
    if (!model) { els.preview.innerHTML = ''; return; }
    const main = model.lines.filter((l) => !l.bg && (TtmlCore.lineText(l) || l.translation));
    if (!main.length) {
      els.preview.innerHTML = '<div class="ttml-preview-empty">暂无歌词</div>';
      return;
    }
    const html = main.map((line) => {
      const syls = line.syllables.map((s) => {
        return `<span class="ttml-psyl" data-sid="${s.id}" data-start="${s.start}" data-end="${s.end}">${esc(s.text)}</span>`;
      }).join('');
      const bg = model.lines.filter((b) => b.bg && b.parent === line.id);
      const bgText = bg.map((b) => `<div class="ttml-pline-bg">${esc(TtmlCore.lineText(b))}</div>`).join('');
      return `<div class="ttml-pline${line.duet ? ' duet' : ''}" data-lid="${line.id}">
        <div class="ttml-pline-main">${syls}</div>
        ${line.translation ? `<div class="ttml-pline-tr">${esc(line.translation)}</div>` : ''}
        ${line.romanization ? `<div class="ttml-pline-rom">${esc(line.romanization)}</div>` : ''}
        ${bgText}
      </div>`;
    }).join('');
    els.preview.innerHTML = `<div class="ttml-preview-inner"><div class="ttml-preview-track">${html}</div></div>`;

    els.preview.querySelectorAll('.ttml-pline').forEach((el) => {
      el.addEventListener('click', () => {
        const line = findLine(el.dataset.lid);
        if (!line) return;
        seek(line.start);
        selectLine(line.id);
      });
    });
    state._lastActiveLine = null;
    state._lastActiveSyl = null;
    updatePreviewTransform(true);
    updatePreviewHighlight();
  }

  function updatePreviewTransform(force) {
    if (!els.preview) return;
    const track = els.preview.querySelector('.ttml-preview-track');
    if (!track) return;
    const lines = els.preview.querySelectorAll('.ttml-pline');
    if (!lines.length) return;
    let target = null;
    if (state._displayLineId) {
      target = els.preview.querySelector(`.ttml-pline[data-lid="${state._displayLineId}"]`);
    }
    if (!target) target = els.preview.querySelector('.ttml-pline.active') || lines[0];
    // track 绝对定位在容器顶部：直接把目标行中心对到容器中线
    const center = target.offsetTop + target.offsetHeight / 2;
    const shift = Math.round(els.preview.clientHeight / 2 - center);
    const next = `translateY(${shift}px)`;
    if (force || track.style.transform !== next) track.style.transform = next;
  }

  function updatePreviewHighlight() {
    if (!els.preview) return;
    const t = state.time;
    const plines = Array.from(els.preview.querySelectorAll('.ttml-pline'));
    if (!plines.length || !state.model) return;
    const main = state.model.lines.filter((l) => !l.bg && (TtmlCore.lineText(l) || l.translation));

    let activeIdx = -1;
    let lastIdx = -1;
    for (let i = 0; i < main.length; i++) {
      const l = main[i];
      if (t < l.start - 0.05) break;
      lastIdx = i;
      if (t <= Math.max(l.end, l.start) + 0.15) { activeIdx = i; break; }
    }

    const activeLine = activeIdx >= 0 ? main[activeIdx] : null;
    const displayIdx = activeIdx >= 0 ? activeIdx : (lastIdx >= 0 ? lastIdx : (main.length ? 0 : -1));
    const displayId = displayIdx >= 0 ? main[displayIdx].id : null;
    const activeId = activeLine ? activeLine.id : null;
    const changed = activeId !== state._lastActiveLine || displayId !== state._displayLineId;

    state._lastActiveLine = activeId;
    state._displayLineId = displayId;

    if (changed) {
      plines.forEach((el, i) => {
        el.classList.toggle('active', i === activeIdx);
        // 落在行间时保留上一行（past）：整屏不会一起变暗
        el.classList.toggle('past', activeIdx < 0 && i === displayIdx);
        el.classList.toggle('near', activeIdx >= 0 && Math.abs(i - activeIdx) === 1);
        el.classList.toggle('far', activeIdx >= 0 && Math.abs(i - activeIdx) > 1);
      });
      updatePreviewTransform();
      markPlayingLine(activeId);
      if (state.autoScroll && state.mode === 'edit' && activeLine
          && Date.now() >= (state._followPauseUntil || 0)) {
        const row = els.list.querySelector(`.ttml-line[data-lid="${activeLine.id}"]`);
        if (row) row.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
    }

    if (!activeLine) return;
    const el = plines[activeIdx];
    if (!el) return;
    const sylEls = el.querySelectorAll('.ttml-psyl');
    let activeSyl = null;
    sylEls.forEach((sp) => {
      const start = parseFloat(sp.dataset.start);
      const end = parseFloat(sp.dataset.end);
      const sung = t >= end - 0.001;
      const cur = t >= start && t < end;
      sp.classList.toggle('sung', sung);
      sp.classList.toggle('cur', cur);
      if (cur) activeSyl = sp.dataset.sid;
    });
    state._lastActiveSyl = activeSyl;
  }

  /* ═══════════════════════════════════════════════════════════
     音频 / 播放
  ═══════════════════════════════════════════════════════════ */

  function bindAudio() {
    if (!state.audio) {
      const audio = new Audio();
      audio.preload = 'metadata';
      audio.addEventListener('timeupdate', () => {
        state.time = audio.currentTime;
        updateTransport();
        updatePreviewHighlight();
        if (state.timeline) { state.timeline.render(); state.timeline.scrollToTime(state.time); }
      });
      audio.addEventListener('loadedmetadata', () => {
        state.duration = audio.duration || state.duration;
        updateTransport();
        if (state.timeline) state.timeline.render();
      });
      audio.addEventListener('play', () => { state.playing = true; updatePlayButton(); });
      audio.addEventListener('pause', () => {
        state.playing = false;
        state._followPauseUntil = 0; // 暂停后不再需要抑制跟随，下次播放立即跟上
        updatePlayButton();
      });
      audio.addEventListener('ended', () => {
        state.playing = false;
        state._followPauseUntil = 0;
        updatePlayButton();
      });
      state.audio = audio;
    }
    const src = `/api/tracks/${state.track.id}/audio?token=${encodeURIComponent(TOKEN)}`;
    if (state.audio.src.indexOf(src) < 0) {
      state.audio.src = src;
      state.audio.load();
    }
    state.audio.playbackRate = state.rate;
    updatePlayButton();
  }

  function togglePlay() {
    if (!state.audio) return;
    if (state.audio.paused) {
      state.audio.play().catch(() => showToast('音频加载失败', 'error'));
    } else {
      state.audio.pause();
    }
  }

  function seek(t) {
    if (!state.audio) return;
    const dur = state.duration || state.audio.duration || 0;
    state.time = Math.max(0, Math.min(t, dur || t));
    try { state.audio.currentTime = state.time; } catch (e) { /* ignore */ }
    updateTransport();
    updatePreviewHighlight();
    if (state.timeline) { state.timeline.render(); state.timeline.scrollToTime(state.time); }
  }

  function startLoop() {
    stopLoop();
    const loop = () => {
      if (!state.open) return;
      state.raf = requestAnimationFrame(loop);
      if (state.audio && !state.audio.paused) {
        state.time = state.audio.currentTime;
        updateTransport();
        updatePreviewHighlight();
      }
    };
    state.raf = requestAnimationFrame(loop);
  }

  function stopLoop() {
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
  }

  function updatePlayButton() {
    if (!els.play) return;
    const icon = els.play.querySelector('i');
    if (icon) icon.className = state.playing ? 'bi bi-pause-fill' : 'bi bi-play-fill';
    els.play.classList.toggle('playing', state.playing);
  }

  function updateTransport() {
    if (els.time) els.time.textContent = TtmlCore.formatClock(state.time);
    if (els.total) els.total.textContent = TtmlCore.formatClock(state.duration || 0);
    if (els.progress) {
      const pct = state.duration ? (state.time / state.duration) * 100 : 0;
      els.progress.style.width = Math.max(0, Math.min(100, pct)) + '%';
    }
  }

  /* ═══════════════════════════════════════════════════════════
     打轴
  ═══════════════════════════════════════════════════════════ */

  function ensureSelection() {
    if (state.selectedLineId) return;
    const first = state.model.lines.filter((l) => !l.bg)[0];
    if (first) {
      selectLine(first.id);
      if (first.syllables[0]) selectSyllable(first.id, first.syllables[0].id);
    }
  }

  function stamp(mode) {
    if (!state.model) return;
    ensureSelection();
    const line = selectedLine();
    if (!line) return;
    let syl = selectedSyllable();
    if (!syl) {
      syl = line.syllables[0];
      if (!syl) return;
      state.selectedSylId = syl.id;
    }
    const t = state.time;
    pushHistory();
    if (mode === 'start') {
      syl.start = t;
      if (syl.end < syl.start) syl.end = syl.start;
    } else if (mode === 'end') {
      syl.end = Math.max(t, syl.start);
    } else if (mode === 'join') {
      syl.end = Math.max(t, syl.start);
      const next = nextSyllable(line, syl);
      if (next) next.start = syl.end;
    }
    TtmlCore.reflow(state.model);
    markDirty();
    renderList(); renderPreview(); renderInspector(); state.timeline && state.timeline.render();
    if (mode !== 'start') advance();
  }

  function nextSyllable(line, syl) {
    const i = line.syllables.indexOf(syl);
    if (i >= 0 && i < line.syllables.length - 1) return line.syllables[i + 1];
    const mainLines = state.model.lines.filter((l) => !l.bg);
    const li = mainLines.indexOf(line);
    const nextLine = mainLines[li + 1];
    return nextLine && nextLine.syllables.length ? nextLine.syllables[0] : null;
  }

  function prevSyllable(line, syl) {
    const i = line.syllables.indexOf(syl);
    if (i > 0) return line.syllables[i - 1];
    const mainLines = state.model.lines.filter((l) => !l.bg);
    const li = mainLines.indexOf(line);
    const prevLine = mainLines[li - 1];
    return prevLine && prevLine.syllables.length ? prevLine.syllables[prevLine.syllables.length - 1] : null;
  }

  function advance() {
    const line = selectedLine();
    const syl = selectedSyllable();
    if (!line || !syl) return;
    const next = nextSyllable(line, syl);
    if (!next) return;
    const nextLine = state.model.lines.find((l) => l.syllables.indexOf(next) >= 0);
    selectSyllable(nextLine.id, next.id);
    scrollSelectionIntoView();
  }

  function goPrevSyllable() {
    const line = selectedLine(), syl = selectedSyllable();
    if (!line || !syl) return;
    const prev = prevSyllable(line, syl);
    if (!prev) return;
    const pl = state.model.lines.find((l) => l.syllables.indexOf(prev) >= 0);
    selectSyllable(pl.id, prev.id);
    scrollSelectionIntoView();
  }

  function goNextLine() {
    const main = state.model.lines.filter((l) => !l.bg);
    const idx = main.findIndex((l) => l.id === state.selectedLineId);
    const next = main[idx + 1];
    if (next) { selectLine(next.id); scrollSelectionIntoView(); }
  }

  function goPrevLine() {
    const main = state.model.lines.filter((l) => !l.bg);
    const idx = main.findIndex((l) => l.id === state.selectedLineId);
    const prev = main[idx - 1];
    if (prev) { selectLine(prev.id); scrollSelectionIntoView(); }
  }

  /* ═══════════════════════════════════════════════════════════
     时间轴
  ═══════════════════════════════════════════════════════════ */

  function initTimeline() {
    if (!els.canvas) return;
    if (state.timeline) state.timeline.destroy();
    state.timeline = TtmlTimeline.create(els.canvas, {
      getModel: () => state.model,
      getDuration: () => state.duration,
      getTime: () => state.time,
      getActiveLineId: () => {
        const t = state.time;
        const main = state.model.lines.filter((l) => !l.bg);
        let id = null;
        for (const l of main) { if (t >= l.start - 0.02) id = l.id; else break; }
        return id;
      },
      getSelectedLineId: () => state.selectedLineId,
      onSeek: (t) => seek(t),
      onSelectLine: (id) => selectLine(id),
      onMoveLine: (line, start, end) => {
        const delta = start - line.start;
        line.start = start;
        line.end = end;
        for (const s of line.syllables) {
          s.start = Math.max(0, s.start + delta);
          s.end = Math.max(s.start, s.end + delta);
        }
        for (const b of state.model.lines.filter((x) => x.bg && x.parent === line.id)) {
          b.start = Math.max(0, b.start + delta);
          b.end = Math.max(b.start, b.end + delta);
          for (const s of b.syllables) {
            s.start = Math.max(0, s.start + delta);
            s.end = Math.max(s.start, s.end + delta);
          }
        }
        markDirty();
        updateLineDom(line);
        renderInspector();
        state.timeline.render();
      },
      onMoveEnd: () => {
        pushHistory();  // 记录拖动后的状态；基线已在载入时建立
        renderList();
        renderPreview();
      }
    });
    state.timeline.render();
  }

  function updateLineDom(line) {
    const row = els.list.querySelector(`.ttml-line[data-lid="${line.id}"]`);
    if (!row) return;
    row.querySelector('.ttml-line-time').textContent = TtmlCore.formatClock(line.start);
    row.querySelector('.ttml-line-dur').textContent = Math.max(0, line.end - line.start).toFixed(2) + 's';
  }

  /* ═══════════════════════════════════════════════════════════
     导入 / 导出 / 保存
  ═══════════════════════════════════════════════════════════ */

  function toggleImport(force) {
    const open = force === undefined ? !state.importOpen : force;
    state.importOpen = open;
    if (!els.importPanel) return;
    els.importPanel.classList.toggle('open', open);
    if (!open) $('ttml-editor-root').classList.remove('drawer-open');
    if (open) {
      $('ttml-editor-root').classList.add('drawer-open');
      switchImportTab('text');
      setTimeout(() => els.importText && els.importText.focus(), 80);
    }
  }

  function switchImportTab(tab) {
    $('ttml-import-tab-text').classList.toggle('active', tab === 'text');
    $('ttml-import-tab-file').classList.toggle('active', tab === 'file');
    $('ttml-import-body-text').style.display = tab === 'text' ? '' : 'none';
    $('ttml-import-body-file').style.display = tab === 'file' ? '' : 'none';
  }

  function onImportFile(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      els.importText.value = String(reader.result || '');
      updateImportHint();
    };
    reader.readAsText(file, 'utf-8');
    e.target.value = '';
  }

  function updateImportHint() {
    if (!els.importHint) return;
    const fmt = TtmlCore.detectFormat(els.importText.value);
    els.importHint.textContent = els.importText.value.trim()
      ? `识别为 ${fmt.label} · ${fmt.lines} 行`
      : '仅支持 TTML';
  }

  function applyImport() {
    const text = (els.importText.value || '').trim();
    if (!text) return;
    const fmt = TtmlCore.detectFormat(text);
    if (fmt.format !== 'ttml') {
      showToast('只支持 TTML；行级歌词请用歌词编辑器', 'error');
      return;
    }
    pushHistory();
    try {
      state.model = TtmlCore.parse(text);
      state.origin = { format: 'ttml', label: 'TTML 逐字', source: 'import' };
      markDirty();
      renderShell();
      renderAll();
      initTimeline();
      toggleImport(false);
      selectFirstLine();
    } catch (e) {
      showToast('解析失败：' + e.message, 'error');
    }
  }

  function applyRemote(ttml, meta) {
    if (state.dirty) {
      showConfirm('替换当前编辑内容？', '未保存的修改会被丢弃。', () => applyRemoteConfirmed(ttml, meta));
      return;
    }
    applyRemoteConfirmed(ttml, meta);
  }

  function applyRemoteConfirmed(ttml, meta) {
    // 应用远端歌词是一次「载入」，撤销栈从这份内容重新起步，
    // 否则撤销会把整篇清空。
    state.history = [];
    state.hIndex = -1;
    try {
      state.model = TtmlCore.parse(ttml);
      state.origin = { format: 'ttml', label: 'TTML 逐字', source: 'amll-db' };
      if (meta && meta.title && !state.model.meta.title) state.model.meta.title = meta.title;
      markDirty();
      pushHistory();
      renderShell();
      renderAll();
      initTimeline();
      selectFirstLine();
      showToast('已载入 TTML 歌词，保存后生效', 'success');
    } catch (e) {
      showToast('TTML 解析失败：' + e.message, 'error');
    }
  }

  async function save() {
    if (!state.model || state.saving) return;
    state.saving = true;
    els.save.disabled = true;
    try {
      const xml = TtmlCore.serialize(state.model);
      await PUT(`/tracks/${state.track.id}/ttml`, { ttml: xml });
      state.dirty = false;
      state.origin = { format: 'ttml', label: 'TTML 逐字', source: 'ttml-sidecar' };
      updateDirty();
      renderShell();
      showToast('已保存', 'success');
    } catch (e) {
      showToast('保存失败：' + (e.serverMessage || e.message), 'error');
    } finally {
      state.saving = false;
      els.save.disabled = false;
    }
  }

  function exportTtml() {
    if (!state.model) return;
    const xml = TtmlCore.serialize(state.model);
    const blob = new Blob([xml], { type: 'application/ttml+xml' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = (state.model.meta.title || state.track.title || 'lyrics') + '.ttml';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function copyTtml() {
    if (!state.model) return;
    const xml = TtmlCore.serialize(state.model);
    try {
      await copyText(xml);
      showToast('已复制 TTML', 'success');
    } catch (e) {
      showToast('复制失败：' + (e.message || '浏览器不允许访问剪贴板'), 'error');
    }
  }

  /* ═══════════════════════════════════════════════════════════
     键盘
  ═══════════════════════════════════════════════════════════ */

  function isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  function onKeyDown(e) {
    if (!state.open) return;
    if (e.key === 'Escape') {
      // 若上层还有别的弹窗（如确认框），交给全局 ESC 处理
      const topModal = topmostModal();
      if (topModal && topModal.id !== 'ttml-editor-modal') return;
      if (TtmlSearch.isOpen()) { TtmlSearch.close(); e.stopPropagation(); return; }
      if (state.importOpen) { toggleImport(false); e.stopPropagation(); return; }
      if (isTypingTarget(e.target)) return;
      close();
      e.stopPropagation();
      return;
    }
    if (isTypingTarget(e.target)) return;

    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); save(); return; }
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); TtmlSearch.open(); return; }

    switch (e.key) {
      case ' ':
        e.preventDefault(); togglePlay(); break;
      case 'f': e.preventDefault(); stamp('start'); break;
      case 'g': e.preventDefault(); stamp('join'); break;
      case 'h': e.preventDefault(); stamp('end'); break;
      case 'a': e.preventDefault(); goPrevSyllable(); break;
      case 'd': e.preventDefault(); goNextSyllable(); break;
      case 'w': e.preventDefault(); goPrevLine(); break;
      case 's': e.preventDefault(); goNextLine(); break;
      case 'ArrowLeft': e.preventDefault(); seek(state.time - (e.shiftKey ? 1 : 5)); break;
      case 'ArrowRight': e.preventDefault(); seek(state.time + (e.shiftKey ? 1 : 5)); break;
      case 'Enter':
        e.preventDefault();
        if (state.selectedSylId) splitSyllableAtSelection();
        else if (state.selectedLineId) addLineAfter(state.selectedLineId);
        break;
      case 'Delete':
        if (state.selectedSylId) { e.preventDefault(); deleteSyllable(); }
        break;
      default: break;
    }
  }

  function goNextSyllable() { advance(); }

  /** Enter：把当前行拆成两行（从选中字开始） */
  function splitSyllableAtSelection() {
    const line = selectedLine();
    const syl = selectedSyllable();
    if (!line || !syl) return;
    const idx = line.syllables.indexOf(syl);
    if (idx <= 0) { addLineAfter(line.id); return; }
    pushHistory();
    const moved = line.syllables.splice(idx);
    const newLine = TtmlCore.createLine({
      start: moved[0].start,
      end: line.end,
      agent: line.agent,
      duet: line.duet,
      syllables: moved
    });
    line.end = Math.max(line.start, migratedEnd(line));
    const pos = state.model.lines.indexOf(line);
    state.model.lines.splice(pos + 1, 0, newLine);
    TtmlCore.reflow(state.model);
    markDirty();
    renderAll();
    selectLine(newLine.id);
  }

  function migratedEnd(line) {
    const last = line.syllables[line.syllables.length - 1];
    return last ? last.end : line.start;
  }

  /* ═══════════════════════════════════════════════════════════
     对外
  ═══════════════════════════════════════════════════════════ */

  return {
    open: open,
    close: close,
    isOpen: () => state.open,
    applyRemote: applyRemote,
    addFirstLine: addFirstLine,
    openImport: () => toggleImport(true),
    save: save,
    _state: () => state
  };
})();

/* ═══════════════════════════════════════════════════════════
   入口封装
═══════════════════════════════════════════════════════════ */

function openTtmlEditor(track, opts) {
  return TtmlEditor.open(track, opts || {});
}

/**
 * 统一入口：读取歌词形态 → 自动选择编辑器
 * - TTML 边车 / 内嵌 TTML → TTML 工作台
 * - LRC / 增强 LRC / 纯文本 → 原行时间轴编辑器
 */
async function openLyricsUnified(track) {
  try {
    const data = await GET(`/tracks/${track.id}/lyrics-state`);
    const st = data.state || {};
    if (st.format === 'ttml') {
      openTtmlEditor(track);
    } else {
      openLyricsEditorModal(track, data.lyrics_text || '');
    }
  } catch (e) {
    openLyricsEditorModal(track, track.lyrics || '');
  }
}

/** 详情面板的歌词格式徽标 + 按钮 */
async function refreshLyricsEntry(trackId, prefix) {
  const chip = document.querySelector(`.lyrics-fmt-chip[data-track="${trackId}"]`)
    || document.getElementById(`lyrics-fmt-${prefix || ''}${trackId}`);
  const ttmlBtn = document.querySelector(`.lyrics-ttml-btn[data-track="${trackId}"]`)
    || document.getElementById(`lyrics-ttml-${prefix || ''}${trackId}`);
  const lrcBtn = document.querySelector(`.lyrics-lrc-btn[data-track="${trackId}"]`);
  const previewBox = document.querySelector(`.detail-lyrics[data-track="${trackId}"]`);
  if (!chip && !ttmlBtn && !previewBox) return;
  try {
    const data = await GET(`/tracks/${trackId}/lyrics-state`);
    const st = data.state || {};
    const map = {
      ttml: ['TTML 逐字', 'ttml'],
      'lrc-enhanced': ['增强 LRC', 'lrc'],
      lrc: ['LRC', 'lrc'],
      plain: ['纯文本', 'plain'],
      empty: ['无歌词', 'empty']
    };
    const item = map[st.format] || ['—', 'empty'];
    if (chip) {
      chip.textContent = item[0];
      chip.className = 'lyrics-fmt-chip ' + item[1];
    }
    if (ttmlBtn) {
      ttmlBtn.classList.toggle('has-ttml', st.format === 'ttml');
    }
    // 已经是 TTML 时隐藏行级歌词搜索，避免两套歌词互相覆盖
    if (lrcBtn) lrcBtn.style.display = st.format === 'ttml' ? 'none' : '';
    // 同步刷新详情面板里的歌词预览：TTML 边车优先，否则显示内嵌歌词
    if (typeof applyLyricsPreview === 'function') {
      applyLyricsPreview(trackId, st, data.lyrics_text);
    }
  } catch (e) { /* 静默 */ }
}
