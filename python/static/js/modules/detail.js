/**
 * detail.js — 右侧详情面板模块
 * 包含：曲目详情展示、文件详情展示、歌词复制、面板显隐控制。
 * 依赖：api.js、state.js（TOKEN）、utils.js、ui.js（showToast）
 */

/* ═══════════════════════════════════════════════════════════
   PANEL VISIBILITY
═══════════════════════════════════════════════════════════ */

/** 隐藏详情面板 */
function hideDetailPanel() {
  document.getElementById('detail-panel').classList.add('hidden');
}

/** 切换（收起）详情面板 */
function toggleDetailPanel() {
  document.getElementById('detail-panel').classList.add('hidden');
}

/* ═══════════════════════════════════════════════════════════
   DETAIL ROW HELPER
═══════════════════════════════════════════════════════════ */

/**
 * 渲染一行 key-value 详情（值为空时不输出）
 * @param {string} label
 * @param {*} val
 * @returns {string}
 */
function dr(label, val) {
  if (!val && val !== 0) return '';
  return `<div class="detail-row">
    <span class="detail-key">${label}</span>
    <span class="detail-val">${esc(String(val))}</span>
  </div>`;
}

/* ═══════════════════════════════════════════════════════════
   COVER RENDER HELPER
═══════════════════════════════════════════════════════════ */

/**
 * 渲染封面（有图则用 img，否则用占位符 SVG）
 * @param {{ has_cover: boolean, id: number }} track
 * @param {HTMLElement} coverEl
 */
let _coverBustIds = new Set();

function bustCoverCache(trackId) {
  _coverBustIds.add(trackId);
}

function coverUrl(trackId) {
  const bust = _coverBustIds.has(trackId) ? `&_t=${Date.now()}` : '';
  return `/api/cover/${trackId}?token=${TOKEN}${bust}`;
}

function renderCover(track, coverEl) {
  const placeholder = `<i class="bi bi-disc" style="font-size: 48px;"></i>`;

  if (track.has_cover) {
    const url = coverUrl(track.id);
    const coverFilename = `${(track.artist || 'unknown').replace(/[\\/:*?"<>|]/g, '_')}-${(track.album || 'unknown').replace(/[\\/:*?"<>|]/g, '_')}`;
    const img = document.createElement('img');
    img.src = url;
    img.style.cssText = 'width:100%;height:100%;object-fit:cover;cursor:zoom-in;';
    img.onload = function () {
      _coverBustIds.delete(track.id);
    };
    img.onerror = function () {
      coverEl.innerHTML = placeholder;
    };
    img.onclick = function () {
      openCoverImageViewer(url, coverFilename);
    };
    coverEl.innerHTML = '';
    coverEl.appendChild(img);
  } else {
    coverEl.innerHTML = placeholder;
  }
}

/**
 * 打开封面图片查看器
 * @param {string} coverUrl - 封面图片 URL
 * @param {string} filename - 下载时的文件名
 */
function openCoverImageViewer(coverUrl, filename = 'album-cover') {
  if (typeof showImageViewer === 'function') {
    showImageViewer(coverUrl, { filename: filename });
  } else {
    window.open(coverUrl, '_blank');
  }
}

/* ═══════════════════════════════════════════════════════════
   DETAIL BODY BUILDER
═══════════════════════════════════════════════════════════ */

/**
 * 将 track 对象渲染为详情面板 body HTML
 * @param {object} t — 曲目数据
 * @param {string} lyricsPrefix — 歌词元素 id 前缀（区分 artist/files 页）
 * @returns {string}
 */
function buildDetailBody(t, lyricsPrefix = '') {
  const dur = t.duration ? fmtDur(t.duration) : '—';
  const sr = t.sample_rate
    ? (t.sample_rate >= 1000 ? Math.round(t.sample_rate / 1000) + ' kHz' : t.sample_rate + ' Hz')
    : '—';
  const br = t.bitrate ? Math.round(t.bitrate / 1000) + ' kbps' : '—';
  const size = t.size ? fmtSize(t.size) : '—';
  const fmt = (t.ext || '').replace('.', '').toUpperCase();
  const lyricsId = lyricsPrefix ? `lyrics-${lyricsPrefix}-${t.id}` : `lyrics-${t.id}`;

  return `
    <div class="detail-title-row">
      <div class="detail-title">${esc(t.title || t.filename)}</div>
      <button class="detail-edit-btn" onclick="openMetadataEdit(window._currentTrack)" title="编辑元数据">
        <i class="bi bi-pencil"></i>
      </button>
    </div>
    <div class="detail-artist">${esc(t.artist || '未知艺术家')}${t.album ? ' — ' + esc(t.album) : ''}</div>
    <div class="detail-section">
      <div class="detail-section-label">元数据</div>
      ${dr('专辑艺术家', t.album_artist)}
      ${dr('年份', t.year)}
      ${dr('音轨号', t.track_num)}
      ${dr('碟号', t.disc_num)}
    </div>
    <div class="detail-section">
      <div class="detail-section-label">音频信息</div>
      ${dr('格式', fmt)}
      ${dr('时长', dur)}
      ${dr('采样率', sr)}
      ${dr('比特率', br)}
      ${dr('大小', size)}
    </div>
    <div class="detail-section">
      <div class="detail-section-label">文件</div>
      <div style="font-family:var(--font-mono);font-size:10px;color:var(--text3);word-break:break-all;">
        ${esc(t.path)}
      </div>
    </div>
    <div class="detail-section">
      <div class="detail-section-label">歌词<span class="lyrics-fmt-chip empty" id="lyrics-fmt-${lyricsPrefix}${t.id}" data-track="${t.id}">—</span></div>
      <div class="lyrics-action-row">
        <button class="toolbar-btn" onclick="openLyricsUnified(window._currentTrack)" title="按当前歌词格式进入对应编辑器">
          <i class="bi bi-pencil"></i>编辑
        </button>
        <button class="toolbar-btn lyrics-lrc-btn" data-track="${t.id}" onclick="openLyricsSearch(window._currentTrack)" title="搜索行级歌词（LRC）">
          <i class="bi bi-search"></i>歌词搜索
        </button>
        <button class="toolbar-btn lyrics-ttml-btn" id="lyrics-ttml-${lyricsPrefix}${t.id}" data-track="${t.id}" onclick="openTtmlEditor(window._currentTrack, {tab:'search'})" title="搜索 / 编辑 TTML 逐字歌词">
          <i class="bi bi-music-note-beamed"></i>TTML
        </button>
      </div>
      <div class="detail-lyrics-wrap" data-lyrics-wrap="${t.id}">
        <div class="detail-lyrics" id="${lyricsId}" data-track="${t.id}">${t.lyrics ? esc(t.lyrics) : ''}</div>
        <button class="lyrics-copy-btn" data-track="${t.id}" onclick="copyLyricsById('${lyricsPrefix}', ${t.id})" title="复制歌词"${t.lyrics ? '' : ' style="display:none"'}>
          <i class="bi bi-clipboard"></i>
        </button>
      </div>
      <div class="detail-lyrics-src" id="lyrics-src-${lyricsPrefix}${t.id}" data-track="${t.id}"></div>
    </div>
  `;
}

/* ═══════════════════════════════════════════════════════════
   PUBLIC API
═══════════════════════════════════════════════════════════ */

/**
 * 通过曲目 id 展示详情面板（艺术家视图使用）
 * @param {number} id
 */
async function showTrackDetail(id) {
  try {
    const t = await GET(`/tracks/${id}`);
    window._currentTrack = t;
    const panel = document.getElementById('detail-panel');
    panel.classList.remove('hidden');
    renderCover(t, document.getElementById('detail-cover'));
    document.getElementById('detail-body').innerHTML = buildDetailBody(t, '');
    if (typeof refreshLyricsEntry === 'function') refreshLyricsEntry(t.id, '');
  } catch (e) {
    showToast('加载详情失败: ' + e.message, 'error');
  }
}

/**
 * 通过文件路径展示详情面板（文件浏览器使用）
 * @param {string} path
 */
async function showFileMeta(path) {
  try {
    const t = await GET(`/tracks/by-path?path=${encodeURIComponent(path)}`);
    window._currentTrack = t;
    const panel = document.getElementById('detail-panel');
    panel.classList.remove('hidden');
    renderCover(t, document.getElementById('detail-cover'));
    document.getElementById('detail-body').innerHTML = buildDetailBody(t, 'files');
    if (typeof refreshLyricsEntry === 'function') refreshLyricsEntry(t.id, 'files');
  } catch (e) {
    showToast('加载详情失败: ' + e.message, 'error');
  }
}

/**
 * 在重复文件弹窗中展示详情（不关闭弹窗）
 * @param {number} trackId
 */
function showDuplicateTrackDetail(trackId) {
  showTrackDetail(trackId);
}

/**
 * 用 `/tracks/<id>/lyrics-state` 的结果刷新详情面板的歌词预览。
 *
 * 背景：TTML 逐字歌词保存在歌曲同目录的 `.ttml` 边车里，与音频内嵌标签**完全独立**。
 * 旧实现只渲染 `track.lyrics`（内嵌标签），于是出现两个反直觉现象：
 *   1. 保存 TTML 后侧栏仍是逐行 LRC（其实内嵌歌词根本没变）；
 *   2. 内嵌歌词为空、只有 TTML 时，歌词框整个不显示。
 * 现在统一展示"当前生效的那一份"（TTML 优先，与服务端 lyrics-state 口径一致），
 * 并标注来源，避免用户误判。
 *
 * @param {number} trackId
 * @param {object} st    lyrics-state 返回的 state
 * @param {string} embeddedText 音频内嵌歌词
 */
function applyLyricsPreview(trackId, st, embeddedText) {
  const box = document.querySelector(`.detail-lyrics[data-track="${trackId}"]`);
  if (!box) return;
  const srcEl = document.querySelector(`.detail-lyrics-src[data-track="${trackId}"]`);
  const copyBtn = document.querySelector(`.lyrics-copy-btn[data-track="${trackId}"]`);
  const state = st || {};
  const format = state.format || 'empty';

  // 1) TTML 优先：边车（同目录 .ttml）或内嵌标签里的 TTML 都按逐行渲染
  const ttmlText = state.ttml || (format === 'ttml' ? (embeddedText || '') : '');
  if (format === 'ttml' && ttmlText && typeof TtmlCore !== 'undefined' && TtmlCore.parse) {
    let model = null;
    try {
      model = TtmlCore.parse(ttmlText);
    } catch (e) {
      model = null; // 解析失败时退回内嵌歌词，至少不空白
    }
    if (model && model.lines && model.lines.length) {
      const main = model.lines.filter((l) => !l.bg); // 垫音行不展示，避免误读
      box.innerHTML = main.map((l) => {
        const orig = TtmlCore.lineText(l) || '';
        const trans = l.translation
          ? `<div class="dl-trans">${esc(l.translation)}</div>`
          : '';
        return `<div class="dl-line"><div class="dl-orig">${esc(orig)}</div>${trans}</div>`;
      }).join('');
      if (copyBtn) copyBtn.style.display = '';
      if (srcEl) {
        const where = state.ttml ? '同目录 .ttml' : '音频内嵌标签';
        srcEl.textContent = `来源：TTML 逐字（${where}）· ${main.length} 行`;
      }
      return;
    }
  }

  // 2) 退回音频内嵌歌词
  const text = embeddedText || '';
  if (text) {
    box.textContent = text; // .detail-lyrics 带 white-space: pre-line
    if (copyBtn) copyBtn.style.display = '';
    if (srcEl) {
      const label = { 'lrc-enhanced': '增强 LRC 逐字', lrc: 'LRC', plain: '纯文本' }[format] || '内嵌歌词';
      srcEl.textContent = `来源：音频内嵌标签（${label}）`;
    }
    return;
  }

  // 3) 什么都没有
  box.innerHTML = '<span class="detail-lyrics-empty">暂无歌词</span>';
  if (copyBtn) copyBtn.style.display = 'none';
  if (srcEl) srcEl.textContent = '';
}

/* ═══════════════════════════════════════════════════════════
   LYRICS COPY
═══════════════════════════════════════════════════════════ */

/**
 * 复制指定曲目的歌词到剪贴板
 * @param {string} prefix  — 'files' 或 ''
 * @param {number} trackId
 */
async function copyLyricsById(prefix, trackId) {
  // 兼容旧调用签名：copyLyricsById(trackId)
  if (!trackId) {
    trackId = prefix;
    prefix = '';
  }
  const id = prefix ? `lyrics-${prefix}-${trackId}` : `lyrics-${trackId}`;
  const el = document.getElementById(id);
  if (!el) {
    showToast('歌词元素未找到', 'error');
    return;
  }
  // innerText 会保留块级元素产生的换行（TTML 预览是逐行 div）；
  // 纯文本节点场景下两者一致。
  const lyrics = (el.innerText || el.textContent || '').trim();
  try {
    await navigator.clipboard.writeText(lyrics);
    showToast('歌词已复制到剪贴板', 'success');
  } catch {
    // 降级方案
    const textarea = document.createElement('textarea');
    textarea.value = lyrics;
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
    showToast('歌词已复制到剪贴板', 'success');
  }
}
