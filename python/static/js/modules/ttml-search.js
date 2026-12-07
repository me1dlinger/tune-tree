/**
 * ttml-search.js — TTML 歌词库（lain-ttml-api）搜索面板
 *
 * 与「LRC 歌词搜索」完全独立的两套：这里只搜 AMLL TTML 逐字歌词。
 * 未配置服务地址时，面板内直接给出配置入口（也可去「设置」里改）。
 *
 *   TtmlSearch.init({ query(), onApply(ttmlText, meta) })
 *   TtmlSearch.open() / close() / refresh()
 */

const TtmlSearch = (function () {
  'use strict';

  let api = null;
  let state = {
    open: false,
    loading: false,
    searching: false,
    results: [],
    activeKey: null,
    preview: null,
    previewError: '',
    lastPick: null,
    error: '',
    total: 0,
    config: { configured: false, base: '', source: 'none', service: null }
  };
  let els = {};
  // 搜索序号：关闭面板或重新搜索时自增，用于丢弃已在途的旧请求响应，
  // 避免"关掉面板再打开，上一次的搜索结果又冒出来"。
  let searchSeq = 0;

  const SOURCE_ICON = {
    ncm: 'bi-cloud',
    qq: 'bi-music-note-list',
    am: 'bi-apple',
    spotify: 'bi-spotify'
  };

  function init(options) {
    api = options;
    els.root = document.getElementById('ttml-search-panel');
    els.form = document.getElementById('ttml-search-form');
    els.input = document.getElementById('ttml-search-input');
    els.results = document.getElementById('ttml-search-results');
    els.status = document.getElementById('ttml-search-status');
    els.preview = document.getElementById('ttml-search-preview');

    els.form.addEventListener('submit', function (e) {
      e.preventDefault();
      doSearch();
    });
    document.getElementById('ttml-search-close').addEventListener('click', close);
  }

  async function loadConfig() {
    try {
      state.config = await GET('/ttml/config');
    } catch (e) {
      state.config = { configured: false, base: '', source: 'none', service: null, error: e.message };
    }
    return state.config;
  }

  async function open(prefill) {
    if (!els.root) return;
    state.open = true;
    els.root.classList.add('open');
    document.getElementById('ttml-editor-root').classList.add('drawer-open');

    const info = api && api.query ? api.query() : { title: '', artist: '' };
    els.input.value = prefill || [info.title, info.artist].filter(Boolean).join(' ');

    // 每次打开都当作一次全新搜索：清掉上一次的候选/预览/错误，
    // 否则会看到与当前歌曲无关的旧结果（用户反馈的"反直觉"来源之一）。
    searchSeq += 1; // 作废所有在途请求
    state.results = [];
    state.total = 0;
    state.preview = null;
    state.previewError = '';
    state.lastPick = null;
    state.error = '';
    state.activeKey = null;
    state.searching = false;

    setTimeout(function () {
      if (state.config.configured && els.input.value.trim()) {
        els.input.focus({ preventScroll: true });
        els.input.select();
      }
    }, 60);

    await loadConfig();
    render();
    // 有关键词就自动搜索（不再依赖"上次是否已有结果"→ 那会导致打开后不搜索、显示旧结果）
    if (state.config.configured && els.input.value.trim()) doSearch();
  }

  function close() {
    state.open = false;
    if (els.root) els.root.classList.remove('open');
    document.getElementById('ttml-editor-root').classList.remove('drawer-open');
    // 关闭即丢弃本次结果与在途请求，下次打开从干净状态开始（会重新自动搜索）
    searchSeq += 1;
    state.results = [];
    state.total = 0;
    state.preview = null;
    state.previewError = '';
    state.lastPick = null;
    state.error = '';
    state.activeKey = null;
    state.searching = false;
  }

  function isOpen() { return state.open; }

  function keyOf(r) {
    return (r.title || '') + '|' + (r.artists || []).join(',') + '|' + (r.origin || '');
  }

  async function doSearch() {
    if (!state.config.configured) {
      await loadConfig();
      if (!state.config.configured) { render(); return; }
    }
    const keyword = (els.input.value || '').trim();
    if (!keyword || state.searching) return;
    const seq = ++searchSeq;
    state.searching = true;
    state.error = '';
    state.preview = null;
    state.previewError = '';
    state.lastPick = null;
    state.results = [];
    render();

    const parts = keyword.split(/\s+/);
    const title = parts[0] || '';
    const artist = parts.slice(1).join(' ') || '';

    try {
      const params = new URLSearchParams();
      params.set('title', title);
      if (artist) params.set('artist', artist);
      const data = await GET('/ttml/search?' + params.toString());
      if (seq !== searchSeq) return; // 面板已关闭或已发起新搜索：丢弃过期响应
      state.results = data.results || [];
      state.total = data.total || state.results.length;
    } catch (e) {
      if (seq !== searchSeq) return;
      if (e.payload && e.payload.error === 'ttml_not_configured') {
        await loadConfig();
        state.error = '未配置 TTML 歌词服务';
      } else if (e.payload && e.payload.error === 'ttml_api_error') {
        state.error = e.serverMessage || '服务不可用';
      } else {
        state.error = '搜索失败：' + (e.serverMessage || e.message || '未知错误');
      }
    } finally {
      if (seq === searchSeq) {
        state.searching = false;
        render();
      }
    }
  }

  async function saveSetup() {
    const input = document.getElementById('ttml-setup-base');
    if (!input) return;
    const base = (input.value || '').trim();
    const status = document.getElementById('ttml-setup-status');
    if (!base) {
      if (status) status.textContent = '请填写服务地址，例如 http://127.0.0.1:8383';
      return;
    }
    if (status) status.textContent = '连接中…';
    try {
      const data = await PUT('/ttml/config', { base: base });
      state.config = data;
      if (data.configured && data.service && data.service.ok) {
        showToast('已连接 TTML 服务', 'success');
        render();
        doSearch();
      } else {
        if (status) status.textContent = '服务不可达：' + ((data.service && (data.service.error || data.service.status)) || '请检查地址');
      }
    } catch (e) {
      if (status) status.textContent = (e.serverMessage || e.message || '保存失败');
    }
  }

  async function pickSource(result, source) {
    if (state.loading) return;
    state.loading = true;
    state.previewError = '';
    state.lastPick = { result: result, source: source };
    state.activeKey = keyOf(result);
    render();
    try {
      const data = await GET(`/ttml/fetch?source=${encodeURIComponent(source.source)}&id=${encodeURIComponent(source.id)}`);
      state.preview = {
        ttml: data.ttml,
        format: data.format,
        summary: data.summary,
        source: source.source,
        id: source.id,
        result: result
      };
    } catch (e) {
      if (e.payload && e.payload.error === 'ttml_not_configured') {
        await loadConfig();
        state.error = '未配置 TTML 歌词服务';
      } else {
        // 取词失败只影响右侧预览，不要把搜索状态栏打成"服务不可用"
        state.previewError = e.serverMessage || e.message || '拉取失败，该音源可能已失效';
      }
      state.preview = null;
    } finally {
      state.loading = false;
      render();
    }
  }

  function apply() {
    if (!state.preview) return;
    api.onApply(state.preview.ttml, {
      title: state.preview.result.title,
      artists: state.preview.result.artists,
      album: state.preview.result.album,
      source: state.preview.source,
      id: state.preview.id
    });
    close();
  }

  function setupHtml() {
    return `<div class="ttml-setup">
      <div class="ttml-setup-icon"><i class="bi bi-hdd-network"></i></div>
      <div class="ttml-setup-title">需要先配置 TTML 歌词服务</div>
      <div class="ttml-setup-desc">填写 lain-ttml-api 的地址，即可搜索 AMLL 逐字歌词。</div>
      <div class="ttml-setup-row">
        <input id="ttml-setup-base" class="ttml-input" placeholder="http://127.0.0.1:8383" value="${esc(state.config.base || '')}">
        <button class="toolbar-btn primary" id="ttml-setup-save">保存并连接</button>
      </div>
      <div class="ttml-setup-status" id="ttml-setup-status"></div>
      <div class="ttml-setup-foot">也可以稍后在「设置 → TTML 歌词服务」里修改</div>
    </div>`;
  }

  function render() {
    if (!els.root) return;
    const configured = state.config.configured;

    if (els.status) {
      let text = '';
      if (!configured) text = '未配置';
      else if (state.searching) text = '搜索中…';
      else if (state.error) text = '服务不可用';
      else if (state.config.service && state.config.service.ok) {
        text = `${state.results.length} 条结果 · ${(state.config.service.entries || 0).toLocaleString()} 条索引`;
      }
      els.status.textContent = text;
      els.status.classList.toggle('is-error', !!state.error && configured);
    }

    if (els.results) {
      if (!configured) {
        els.results.innerHTML = setupHtml();
        const btn = document.getElementById('ttml-setup-save');
        if (btn) btn.addEventListener('click', saveSetup);
        const input = document.getElementById('ttml-setup-base');
        if (input) input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter') { e.preventDefault(); saveSetup(); }
        });
      } else if (state.searching) {
        els.results.innerHTML = '<div class="ttml-search-empty"><div class="ttml-spinner"></div></div>';
      } else if (state.error && !state.results.length) {
        els.results.innerHTML = `<div class="ttml-search-empty">
          <div>${esc(state.error)}</div>
          <button class="toolbar-btn" onclick="TtmlSearch.retry()">重试</button>
        </div>`;
      } else if (!state.results.length) {
        els.results.innerHTML = '<div class="ttml-search-empty">没有找到逐字歌词</div>';
      } else {
        els.results.innerHTML = state.results.map(function (r, i) {
          const key = keyOf(r);
          const active = state.activeKey === key;
          const sources = (r.sources || []).map(function (s) {
            const avail = s.available;
            return `<button class="ttml-src-chip ${avail === true ? 'ok' : avail === false ? 'bad' : ''} ${state.preview && state.preview.id === s.id ? 'active' : ''}"
                      data-src="${esc(s.source)}" data-id="${esc(s.id)}" data-idx="${i}"
                      ${avail === false ? 'disabled' : ''}
                      title="${esc(s.label || s.source)}${avail === false ? '（不可用）' : ''}">
                      <i class="bi ${SOURCE_ICON[s.source] || 'bi-cloud'}"></i>${esc(s.label || s.source)}
                    </button>`;
          }).join('');
          return `<div class="ttml-result ${active ? 'active' : ''}" data-idx="${i}">
            <div class="ttml-result-main">
              <div class="ttml-result-title">${esc(r.title || '未知标题')}</div>
              <div class="ttml-result-meta">${esc((r.artists || []).join(' / ') || '未知艺术家')}${r.album ? ' · ' + esc(r.album) : ''}</div>
            </div>
            <div class="ttml-result-sources">${sources}</div>
          </div>`;
        }).join('');

        els.results.querySelectorAll('.ttml-src-chip').forEach(function (btn) {
          btn.addEventListener('click', function () {
            const idx = parseInt(btn.dataset.idx, 10);
            const result = state.results[idx];
            const source = (result.sources || []).find(function (s) { return String(s.id) === btn.dataset.id; });
            if (result && source) pickSource(result, source);
          });
        });
      }
    }

    if (els.preview) {
      const p = state.preview;
      if (state.loading) {
        els.preview.innerHTML =
          '<div class="ttml-search-empty">' +
          '<div class="ttml-spinner"></div>' +
          '<div class="ttml-search-hint">正在拉取逐字歌词…首次下载可能需要十几秒</div>' +
          '</div>';
      } else if (state.previewError) {
        els.preview.innerHTML =
          '<div class="ttml-search-error">' +
          '<div class="ttml-search-error-text">' + esc(state.previewError) + '</div>' +
          '<div class="ttml-search-error-actions">' +
          '<button class="toolbar-btn primary" id="ttml-search-pick-retry">重试</button>' +
          '<button class="toolbar-btn" id="ttml-search-pick-other">换音源</button>' +
          '</div></div>';
        const retryBtn = document.getElementById('ttml-search-pick-retry');
        if (retryBtn) retryBtn.addEventListener('click', function () {
          if (state.lastPick) pickSource(state.lastPick.result, state.lastPick.source);
        });
        const otherBtn = document.getElementById('ttml-search-pick-other');
        if (otherBtn) otherBtn.addEventListener('click', function () {
          state.previewError = '';
          state.preview = null;
          state.activeKey = null;
          render();
        });
      } else if (!p) {
        els.preview.innerHTML = '';
      } else {
        const s = p.summary || {};
        const metaBits = [
          esc((p.result.artists || []).join(' / ')),
          (s.lines || 0) + ' 行',
          (s.chars || 0) + ' 字',
          s.translations ? s.translations + ' 行翻译' : ''
        ].filter(Boolean).join(' · ');
        // 预览正文：把拉取到的 TTML 解析出来按行展示（原文 + 罗马音 + 译文），
        // 之前这里只渲染了标题条，选完音源下面一大片空白，必须"应用"进编辑器才能看到内容。
        let bodyHtml = '';
        try {
          const model = (typeof TtmlCore !== 'undefined' && TtmlCore.parse)
            ? TtmlCore.parse(p.ttml || '')
            : null;
          const lines = ((model && model.lines) || []).filter(
            (l) => !l.bg && (TtmlCore.lineText(l) || l.translation)
          );
          const LIMIT = 400;
          bodyHtml = lines.slice(0, LIMIT).map((l) => {
            const orig = TtmlCore.lineText(l) || '';
            const roman = l.romanization ? '<div class="ttml-sp-roman">' + esc(l.romanization) + '</div>' : '';
            const trans = l.translation ? '<div class="ttml-sp-trans">' + esc(l.translation) + '</div>' : '';
            return '<div class="ttml-sp-line">' +
              '<div class="ttml-sp-orig">' + esc(orig) + '</div>' + roman + trans +
              '</div>';
          }).join('');
          if (lines.length > LIMIT) {
            bodyHtml += '<div class="ttml-sp-more">仅预览前 ' + LIMIT + ' 行（共 ' +
              lines.length + ' 行），应用后可在编辑器里查看全部</div>';
          }
          if (!bodyHtml) bodyHtml = '<div class="ttml-search-empty">该 TTML 没有可预览的行</div>';
        } catch (e) {
          bodyHtml = '<div class="ttml-search-empty">预览解析失败：' +
            esc(e.message || '格式异常') + '</div>';
        }

        els.preview.innerHTML =
          '<div class="ttml-search-preview-head">' +
          '<div><div class="ttml-search-preview-title">' + esc(p.result.title || '') + '</div>' +
          '<div class="ttml-search-preview-meta">' + metaBits + '</div></div>' +
          '<button class="toolbar-btn primary" id="ttml-search-apply">应用</button></div>' +
          '<div class="ttml-search-preview-body" id="ttml-search-preview-body">' + bodyHtml + '</div>';
        document.getElementById('ttml-search-apply').addEventListener('click', apply);
      }
    }
  }

  function retry() {
    state.error = '';
    render();
    doSearch();
  }

  function refresh() {
    loadConfig().then(render);
  }

  function esc(s) {
    return String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  return {
    init: init,
    open: open,
    close: close,
    isOpen: isOpen,
    refresh: refresh,
    retry: retry
  };
})();
