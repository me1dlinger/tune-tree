
/**
 * lyrics-editor.js - 歌词可视化编辑器模块
 * 功能：LRC解析展示、行编辑、音乐播放、打轴、缓存持久化
 * 依赖：api.js, ui.js, lrc-parser.js
 */

let lyricsState = {
    track: null,
    currentLyrics: '',
    initialLyrics: '',
    parsedData: null,
    activeGroupIndex: -1,
    searchResults: [],
    searchCache: {},
    audioElement: null,
    isPlaying: false,
    volume: 0.8,
    cacheKey: null,
    _audioTrackId: null,
    _audioCurrentTime: 0
};

const CACHE_PREFIX = 'tt-lyrics-edit-';

function _getCacheKey() {
    if (!lyricsState.track) return null;
    return `${CACHE_PREFIX}${lyricsState.track.id}`;
}

function _saveToCache() {
    const key = _getCacheKey();
    if (!key || !lyricsState.parsedData) return;
    try {
        localStorage.setItem(key, JSON.stringify({
            groups: lyricsState.parsedData.groups,
            metadata: lyricsState.parsedData.metadata,
            hasTimestamp: lyricsState.parsedData.hasTimestamp,
            audioFileName: null,
            timestamp: Date.now()
        }));
    } catch (e) { }
}

function _loadFromCache() {
    const key = _getCacheKey();
    if (!key) return null;
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return null;
        const data = JSON.parse(raw);
        return data;
    } catch (e) {
        return null;
    }
}

function _clearCache() {
    const key = _getCacheKey();
    if (key) {
        try { localStorage.removeItem(key); } catch (e) { }
    }
}

/**
 * 打开行级歌词编辑器并直接展开「搜索歌词」（现有 LRC 搜索，与 TTML 搜索互不影响）
 * @param {object} track
 */
async function openLyricsSearch(track) {
    let text = track.lyrics || '';
    try {
        const data = await GET(`/tracks/${track.id}/lyrics-state`);
        text = data.lyrics_text || '';
        if (data.state && data.state.format === 'ttml') {
            // 当前是 TTML：不要用行级编辑器改写它，直接引导到 TTML 搜索
            openTtmlEditor(track, { tab: 'search' });
            return;
        }
    } catch (e) { /* 读取失败则用 track.lyrics */ }
    openLyricsEditorModal(track, text);
    setTimeout(() => {
        const panel = document.getElementById('lyrics-editor-search-panel');
        if (panel && panel.style.display === 'none' && typeof showLyricsSearchInEditor === 'function') {
            showLyricsSearchInEditor();
        }
    }, 260);
}

function openLyricsEditorModal(trackOrLyrics, lyrics = null) {
    if (typeof trackOrLyrics === 'object' && trackOrLyrics !== null) {
        lyricsState.track = trackOrLyrics;
        lyricsState.currentLyrics = lyrics !== null ? lyrics : (trackOrLyrics.lyrics || '');
    } else {
        lyricsState.track = null;
        lyricsState.currentLyrics = trackOrLyrics || '';
    }

    lyricsState.initialLyrics = lyricsState.currentLyrics;

    const modal = document.getElementById('lyrics-editor-modal');
    const infoEl = document.getElementById('lyrics-editor-info');
    const searchPanel = document.getElementById('lyrics-editor-search-panel');
    searchPanel.style.display = 'none';

    if (lyricsState.track) {
        const t = lyricsState.track;
        infoEl.innerHTML = `<div class="lyrics-editor-track-info">
            <span class="lyrics-editor-track-title">${esc(t.title || '未知歌曲')}</span>
            <span class="lyrics-editor-track-artist">${esc(t.artist || '未知艺术家')}</span>
            <span class="lyrics-editor-track-album">${esc(t.album || '')}</span>
        </div>`;
    } else {
        infoEl.innerHTML = '';
    }

    const cached = _loadFromCache();
    if (cached && cached.groups) {
        lyricsState.parsedData = cached;
    } else {
        lyricsState.parsedData = LrcParser.parse(lyricsState.currentLyrics);
    }

    lyricsState.activeGroupIndex = -1;

    _renderEditor();
    _initAudioPlayer();
    _bindKeyboardShortcuts();

    openModal('lyrics-editor-modal');

    if (lyricsState.track) {
        const trackId = lyricsState.track.id;
        const audio = lyricsState.audioElement;
        if (audio && lyricsState._audioTrackId === trackId && audio.src) {
            _restoreAudioState();
        } else {
            _loadAudioFromServer(trackId);
        }
    }
}

function closeLyricsEditorModal() {
    _saveAudioState();
    _unbindKeyboardShortcuts();
    if (lyricsState.audioElement) {
        lyricsState.audioElement.pause();
        lyricsState.isPlaying = false;
        _updatePlayButton();
    }
    closeModal('lyrics-editor-modal');
}

function _saveAudioState() {
    const audio = lyricsState.audioElement;
    if (!audio) return;
    lyricsState._audioCurrentTime = audio.currentTime || 0;
}

function _restoreAudioState() {
    const audio = lyricsState.audioElement;
    if (!audio) return;

    if (lyricsState._audioCurrentTime > 0 && audio.duration) {
        audio.currentTime = Math.min(lyricsState._audioCurrentTime, audio.duration);
    }

    _updateTimeDisplay();
    _updateProgress();
    _updatePlayButton();

    const label = document.getElementById('lyrics-audio-filename');
    if (label && lyricsState.track) {
        label.textContent = lyricsState.track.filename || '已加载';
    }
}

function _renderEditor() {
    const container = document.getElementById('lyrics-editor-lines');
    const metaContainer = document.getElementById('lyrics-editor-metadata');
    if (!container || !lyricsState.parsedData) return;

    _renderMetadata(metaContainer);
    _renderLines(container);
}

function _renderMetadata(container) {
    const data = lyricsState.parsedData;

    const metaTags = (data.metadata || []).map(m => `[${m.key}:${m.value}]`).join('\n');

    const hasTimestamped = data.groups.some(g => g.timestamp !== null);
    const untimestampedLines = hasTimestamped ? data.groups
        .filter(g => g.timestamp === null)
        .map(g => g.primary.text)
        .join('\n') : '';

    const rawMeta = data.metadataRaw || (metaTags ? metaTags + (untimestampedLines ? '\n' + untimestampedLines : '') : untimestampedLines);

    container.style.display = 'block';
    let html = '<div class="lyrics-metadata-header"><span class="lyrics-metadata-label">附加信息</span></div>';
    html += '<div class="lyrics-metadata-rows">';
    html += `<textarea class="lyrics-untimestamped-input" id="lyrics-metadata-raw" placeholder="附加信息，将放置在歌词头">${esc(rawMeta)}</textarea>`;
    html += '</div>';
    container.innerHTML = html;
}

function _renderLines(container) {
    const data = lyricsState.parsedData;
    let html = '';

    const hasTimestamped = data.groups.some(g => g.timestamp !== null);

    data.groups.forEach((group, idx) => {
        if (group.timestamp === null && hasTimestamped) return;
        const isActive = idx === lyricsState.activeGroupIndex;
        const hasSecondary = group.secondary !== null;

        html += `<div class="lyrics-group ${isActive ? 'active' : ''}" data-group-idx="${idx}" onclick="setActiveGroup(${idx})">`;

        html += `<div class="lyrics-group-timestamp">`;
        html += `<input type="text" class="lyrics-timestamp-input" value="${esc(group.timestampStr)}" 
            onchange="updateGroupTimestamp(${idx}, this.value)" 
            onclick="setActiveGroup(${idx})">`;
        html += `</div>`;

        html += `<div class="lyrics-group-content">`;

        html += `<div class="lyrics-line-row lyrics-primary-row">`;
        html += `<span class="lyrics-role-badge primary"></span>`;
        html += `<input type="text" class="lyrics-text-input primary-text" value="${esc(group.primary.text)}" 
            onchange="updateGroupPrimaryText(${idx}, this.value)"
            onclick="setActiveGroup(${idx})">`;
        if (hasSecondary) {
            html += `<button class="lyrics-line-action-btn lyrics-delete-inline-btn" onclick="removeLineFromGroup(${idx}, 'primary')" title="删除主行">
                <i class="bi bi-x"></i>
            </button>`;
        }
        html += `</div>`;

        if (hasSecondary) {
            html += `<div class="lyrics-line-row lyrics-secondary-row">`;
            html += `<span class="lyrics-role-badge secondary"></span>`;
            html += `<input type="text" class="lyrics-text-input secondary-text" value="${esc(group.secondary.text)}" 
                onchange="updateGroupSecondaryText(${idx}, this.value)"
                onclick="setActiveGroup(${idx})">`;
            html += `<button class="lyrics-line-action-btn lyrics-delete-inline-btn" onclick="removeLineFromGroup(${idx}, 'secondary')" title="删除附行">
                <i class="bi bi-x"></i>
            </button>`;
            html += `</div>`;
        }

        html += `</div>`;

        html += `<div class="lyrics-group-actions">`;
        if (!hasSecondary) {
            html += `<button class="lyrics-line-action-btn lyrics-add-sub-btn" onclick="addSubLineToGroup(${idx})" title="添加附行（同时间戳）">
                <i class="bi bi-plus"></i>
            </button>`;
        }
        html += `<button class="lyrics-line-action-btn lyrics-add-after-btn" onclick="addGroupAfter(${idx})" title="在下方添加行">
            <i class="bi bi-arrow-down"></i>
        </button>`;
        html += `<button class="lyrics-line-action-btn lyrics-delete-group-btn" onclick="removeGroup(${idx})" title="删除整行">
            <i class="bi bi-x-lg"></i>
        </button>`;
        html += `</div>`;

        html += `</div>`;
    });

    if (data.groups.length === 0) {
        html = '<div class="lyrics-empty-hint">暂无歌词行，点击下方按钮添加</div>';
    }

    container.innerHTML = html;
}

function setActiveGroup(idx) {
    lyricsState.activeGroupIndex = idx;
    const container = document.getElementById('lyrics-editor-lines');
    container.querySelectorAll('.lyrics-group').forEach((el, i) => {
        el.classList.toggle('active', i === idx);
    });
}

function updateGroupTimestamp(idx, value) {
    const data = lyricsState.parsedData;
    if (!data || !data.groups[idx]) return;
    const ts = LrcParser.parseTimeStr(value);
    data.groups[idx].timestamp = ts;
    data.groups[idx].timestampStr = value;
    _saveToCache();
}

function updateGroupPrimaryText(idx, value) {
    const data = lyricsState.parsedData;
    if (!data || !data.groups[idx]) return;
    data.groups[idx].primary.text = value;
    _saveToCache();
}

function updateGroupSecondaryText(idx, value) {
    const data = lyricsState.parsedData;
    if (!data || !data.groups[idx]) return;
    if (data.groups[idx].secondary) {
        data.groups[idx].secondary.text = value;
    }
    _saveToCache();
}

function addSubLineToGroup(idx) {
    const data = lyricsState.parsedData;
    if (!data || !data.groups[idx]) return;
    data.groups[idx].secondary = { text: '', role: 'secondary' };
    _saveToCache();
    _renderLines(document.getElementById('lyrics-editor-lines'));
}

function removeLineFromGroup(idx, role) {
    const data = lyricsState.parsedData;
    if (!data || !data.groups[idx]) return;
    const group = data.groups[idx];

    if (role === 'primary' && group.secondary) {
        group.primary = { text: group.secondary.text, role: 'primary' };
        group.secondary = null;
    } else if (role === 'secondary') {
        group.secondary = null;
    } else if (role === 'primary' && !group.secondary) {
        removeGroup(idx);
        return;
    }

    _saveToCache();
    _renderLines(document.getElementById('lyrics-editor-lines'));
}

function addGroupAfter(idx) {
    const data = lyricsState.parsedData;
    if (!data) return;

    const currentGroup = data.groups[idx];
    let newTimestamp = null;
    let newTimestampStr = '';

    if (currentGroup && currentGroup.timestamp !== null) {
        newTimestamp = LrcParser.addOffset(currentGroup.timestamp, 0.1);
        newTimestampStr = LrcParser.formatTime(newTimestamp);
    }

    const newGroup = {
        timestamp: newTimestamp,
        timestampStr: newTimestampStr,
        primary: { text: '', role: 'primary' },
        secondary: null
    };

    data.groups.splice(idx + 1, 0, newGroup);
    _saveToCache();
    _renderLines(document.getElementById('lyrics-editor-lines'));
    setActiveGroup(idx + 1);
}

function removeGroup(idx) {
    const data = lyricsState.parsedData;
    if (!data || !data.groups[idx]) return;
    data.groups.splice(idx, 1);

    if (lyricsState.activeGroupIndex >= data.groups.length) {
        lyricsState.activeGroupIndex = data.groups.length - 1;
    }

    _saveToCache();
    _renderLines(document.getElementById('lyrics-editor-lines'));
}

function addNewGroupAtEnd() {
    const data = lyricsState.parsedData;
    if (!data) return;

    const lastGroup = data.groups[data.groups.length - 1];
    let newTimestamp = null;
    let newTimestampStr = '';

    if (lastGroup && lastGroup.timestamp !== null) {
        newTimestamp = LrcParser.addOffset(lastGroup.timestamp, 0.1);
        newTimestampStr = LrcParser.formatTime(newTimestamp);
    }

    data.groups.push({
        timestamp: newTimestamp,
        timestampStr: newTimestampStr,
        primary: { text: '', role: 'primary' },
        secondary: null
    });

    _saveToCache();
    _renderLines(document.getElementById('lyrics-editor-lines'));
    setActiveGroup(data.groups.length - 1);

    const container = document.getElementById('lyrics-editor-lines');
    container.scrollTop = container.scrollHeight;
}

function addMetadata() {
    const data = lyricsState.parsedData;
    if (!data) return;
    data.metadata.push({ key: '', value: '' });
    _saveToCache();
    _renderMetadata(document.getElementById('lyrics-editor-metadata'));
}

function removeMetadata(idx) {
    const data = lyricsState.parsedData;
    if (!data || !data.metadata[idx]) return;
    data.metadata.splice(idx, 1);
    _saveToCache();
    _renderMetadata(document.getElementById('lyrics-editor-metadata'));
}

function updateMetadataKey(idx, value) {
    const data = lyricsState.parsedData;
    if (!data || !data.metadata[idx]) return;
    data.metadata[idx].key = value;
    _saveToCache();
}

function updateMetadataValue(idx, value) {
    const data = lyricsState.parsedData;
    if (!data || !data.metadata[idx]) return;
    data.metadata[idx].value = value;
    _saveToCache();
}

function confirmLyricsEdit() {
    const data = lyricsState.parsedData;
    if (!data) {
        if (typeof window.onLyricsConfirmed === 'function') {
            window.onLyricsConfirmed('');
        }
        _unbindKeyboardShortcuts();
        _destroyAudioPlayer();
        _clearCache();
        closeModal('lyrics-editor-modal');
        return;
    }

    const metaRawEl = document.getElementById('lyrics-metadata-raw');
    const rawMeta = metaRawEl ? metaRawEl.value.trim() : '';

    if (rawMeta) {
        data.metadataRaw = rawMeta;
    }

    data.metadata = [];
    let newLyrics = LrcParser.serialize(data);

    if (rawMeta) {
        newLyrics = rawMeta + '\n' + newLyrics;
    }

    if (typeof window.onLyricsConfirmed === 'function') {
        window.onLyricsConfirmed(newLyrics);
    }

    _unbindKeyboardShortcuts();
    _destroyAudioPlayer();
    _clearCache();
    closeModal('lyrics-editor-modal');
}

function resetLyricsEdit() {
    lyricsState.parsedData = LrcParser.parse(lyricsState.initialLyrics);
    lyricsState.activeGroupIndex = -1;
    _saveToCache();
    _renderEditor();
    showToast('歌词已还原', 'info');
}

function stripWordTimestamps() {
    const raw = lyricsState.currentLyrics;
    if (!raw) {
        showToast('歌词内容为空', 'warn');
        return;
    }
    const cleaned = LrcParser.stripWordTimestamps(raw);
    if (cleaned === raw) {
        showToast('未检测到逐字时间戳', 'info');
        return;
    }
    lyricsState.currentLyrics = cleaned;
    lyricsState.parsedData = LrcParser.parse(cleaned);
    lyricsState.activeGroupIndex = -1;
    _saveToCache();
    _renderEditor();
    showToast('逐字时间戳已移除', 'success');
}

function _getCurrentLyricsText() {
    const data = lyricsState.parsedData;
    if (!data) return '';

    const metaRawEl = document.getElementById('lyrics-metadata-raw');
    const rawMeta = metaRawEl ? metaRawEl.value.trim() : '';
    if (rawMeta) {
        data.metadataRaw = rawMeta;
    }
    data.metadata = [];

    let text = LrcParser.serialize(data);
    if (rawMeta) {
        text = rawMeta + '\n' + text;
    }
    return text;
}

function copyLyricsToClipboard() {
    const text = _getCurrentLyricsText();
    if (!text) {
        showToast('歌词内容为空', 'warn');
        return;
    }
    navigator.clipboard.writeText(text).then(() => {
        showToast('歌词已复制到剪贴板', 'success');
    }).catch(() => {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        showToast('歌词已复制到剪贴板', 'success');
    });
}

function exportLrcFile() {
    const text = _getCurrentLyricsText();
    if (!text) {
        showToast('歌词内容为空', 'warn');
        return;
    }
    const track = lyricsState.track;
    const baseName = track ? (track.filename || track.title || 'lyrics').replace(/\.[^.]+$/, '') : 'lyrics';
    const lrcName = baseName + '.lrc';

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay open';
    overlay.style.zIndex = '10001';
    overlay.innerHTML = `
        <div class="modal" style="width:340px;padding:20px;">
            <div class="modal-title" style="margin-bottom:16px;">导出LRC文件</div>
            <div style="font-size:12px;color:var(--text2);margin-bottom:16px;">文件名：${esc(lrcName)}</div>
            <div style="display:flex;gap:8px;justify-content:flex-end;">
                <button class="toolbar-btn" id="lrc-export-browser">浏览器下载</button>
                <button class="toolbar-btn" id="lrc-export-server">保存到歌曲目录</button>
                <button class="toolbar-btn" id="lrc-export-cancel">取消</button>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    overlay.querySelector('#lrc-export-browser').onclick = () => {
        const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = lrcName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        document.body.removeChild(overlay);
        showToast('LRC文件已下载', 'success');
    };

    overlay.querySelector('#lrc-export-server').onclick = async () => {
        if (!track || !track.id) {
            showToast('无法获取歌曲信息', 'error');
            return;
        }
        try {
            const result = await POST(`/tracks/${track.id}/export-lrc`, { lyrics: text });
            if (result.ok) {
                showToast(`已保存到歌曲目录：${result.path}`, 'success');
            } else {
                showToast('保存失败：' + (result.error || '未知错误'), 'error');
            }
        } catch (e) {
            showToast('保存失败：' + e.message, 'error');
        }
        document.body.removeChild(overlay);
    };

    overlay.querySelector('#lrc-export-cancel').onclick = () => {
        document.body.removeChild(overlay);
    };

    overlay.onclick = (e) => {
        if (e.target === overlay) document.body.removeChild(overlay);
    };
}

function showLyricsSearchInEditor() {
    const searchPanel = document.getElementById('lyrics-editor-search-panel');
    if (searchPanel.style.display === 'none') {
        searchPanel.style.display = 'block';
        searchLyricsInEditor();
    } else {
        searchPanel.style.display = 'none';
    }
}

async function searchLyricsInEditor() {
    if (!lyricsState.track) return;

    const title = lyricsState.track.title || '';
    const artist = lyricsState.track.artist || '';
    const album = lyricsState.track.album || '';
    if (!title && !artist && !album) {
        document.getElementById('lyrics-editor-search-results').innerHTML = `
            <div class="scrape-empty-state"><div>无法获取歌曲信息</div></div>`;
        return;
    }

    const resultsEl = document.getElementById('lyrics-editor-search-results');
    resultsEl.innerHTML = `<div class="scrape-loading"><div class="loading-spinner"></div><div>正在搜索...</div></div>`;

    try {
        const cacheKey = `${title}|${artist}|${album}`.toLowerCase();
        let results = lyricsState.searchCache[cacheKey];

        if (!results) {
            const data = await POST('/lyrics/search', { title, artist, album });
            if (data.ok) {
                results = data.results;
                lyricsState.searchCache[cacheKey] = results;
            } else {
                throw new Error(data.error || '搜索失败');
            }
        }

        lyricsState.searchResults = results;
        renderLyricsSearchResultsInEditor(results);
    } catch (e) {
        resultsEl.innerHTML = `<div class="scrape-empty-state"><div>搜索失败: ${e.message}</div></div>`;
    }
}

function renderLyricsSearchResultsInEditor(results) {
    const container = document.getElementById('lyrics-editor-search-results');
    if (!results || results.length === 0) {
        container.innerHTML = `<div class="scrape-empty-state"><div>未找到匹配的歌词</div></div>`;
        return;
    }

    const sourceLabels = { 'netease': '网易云', 'qq': 'QQ音乐' };
    let html = '';
    for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const src = result.source || 'netease';
        html += `<div class="lyrics-result-item" ondblclick="applyLyricsFromSearch(${i})" title="双击应用歌词">
            <div class="lyrics-result-item-header">
                <span class="lyrics-source-capsule ${src}">
                    <span class="capsule-primary"></span>
                    <span class="capsule-secondary"></span>
                    <span class="capsule-text">${sourceLabels[src] || src}</span>
                </span>
            </div>
            <div class="lyrics-result-title">${esc(result.title || '未知歌曲')}</div>
            <div class="lyrics-result-artist">${esc(result.artist || '未知艺术家')}</div>
            <div class="lyrics-result-album">${esc(result.album || '')}</div>
        </div>`;
    }
    container.innerHTML = html;
}

async function applyLyricsFromSearch(listIdx) {
    const result = lyricsState.searchResults[listIdx];
    if (!result) return;

    const resultsEl = document.getElementById('lyrics-editor-search-results');
    resultsEl.innerHTML = `<div class="scrape-loading"><div class="loading-spinner"></div><div>正在获取歌词...</div></div>`;

    try {
        let lyrics = '';
        if (result.source === 'qq') {
            const params = new URLSearchParams({
                source: 'qq',
                song_mid: result._song_mid || result.id,
                song_id: String(result._song_id || ''),
                song_name: result.title || '',
                singers: result.artist || '',
                album_name: result.album || '',
                duration: '0',
            });
            const data = await GET(`/lyrics/${result.id}?${params}`);
            if (data.ok) {
                lyrics = data.lyrics;
            } else {
                throw new Error(data.error || '获取歌词失败');
            }
        } else {
            const data = await GET(`/lyrics/${result.id}?source=netease`);
            if (data.ok) {
                lyrics = data.lyrics;
            } else {
                throw new Error(data.error || '获取歌词失败');
            }
        }

        lyricsState.currentLyrics = lyrics;
        lyricsState.parsedData = LrcParser.parse(lyrics);
        lyricsState.activeGroupIndex = -1;

        document.getElementById('lyrics-editor-search-panel').style.display = 'none';
        _renderEditor();
        _saveToCache();
        showToast('歌词已应用', 'success');
    } catch (e) {
        resultsEl.innerHTML = `<div class="scrape-empty-state"><div>获取歌词失败: ${e.message}</div></div>`;
    }
}

/* ═══════════════════════════════════════════════════════════
   LYRICS IMPORT
   ═══════════════════════════════════════════════════════════ */

let _importFileContent = null;

function showLyricsImportPanel() {
    const importPanel = document.getElementById('lyrics-editor-import-panel');
    const searchPanel = document.getElementById('lyrics-editor-search-panel');
    searchPanel.style.display = 'none';
    if (importPanel.style.display === 'none') {
        importPanel.style.display = 'block';
        _importFileContent = null;
        const textarea = document.getElementById('lyrics-import-textarea');
        if (textarea) textarea.value = '';
        const fileName = document.getElementById('lyrics-import-file-name');
        if (fileName) fileName.textContent = '';
        const applyBtn = document.getElementById('lyrics-import-file-apply-btn');
        if (applyBtn) applyBtn.disabled = true;
        switchImportTab('text');
        _setupImportDropzone();
    } else {
        importPanel.style.display = 'none';
    }
}

function hideLyricsImportPanel() {
    const importPanel = document.getElementById('lyrics-editor-import-panel');
    importPanel.style.display = 'none';
    _importFileContent = null;
}

function switchImportTab(tab) {
    const textTab = document.getElementById('lyrics-import-tab-text');
    const fileTab = document.getElementById('lyrics-import-tab-file');
    const textContent = document.getElementById('lyrics-import-text-content');
    const fileContent = document.getElementById('lyrics-import-file-content');

    if (tab === 'text') {
        textTab.classList.add('active');
        fileTab.classList.remove('active');
        textContent.style.display = '';
        fileContent.style.display = 'none';
    } else {
        textTab.classList.remove('active');
        fileTab.classList.add('active');
        textContent.style.display = 'none';
        fileContent.style.display = '';
    }
}

function applyImportedText() {
    const textarea = document.getElementById('lyrics-import-textarea');
    if (!textarea) return;
    const text = textarea.value.trim();
    if (!text) {
        showToast('请输入歌词文本', 'warn');
        return;
    }
    _applyImportedLyrics(text);
}

function handleImportFileSelect(event) {
    const file = event.target.files[0];
    if (!file) return;
    _readImportFile(file);
}

function _readImportFile(file) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (ext !== 'lrc' && ext !== 'txt') {
        showToast('仅支持 .lrc 和 .txt 格式', 'warn');
        return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
        _importFileContent = e.target.result;
        const fileName = document.getElementById('lyrics-import-file-name');
        if (fileName) fileName.textContent = file.name;
        const applyBtn = document.getElementById('lyrics-import-file-apply-btn');
        if (applyBtn) applyBtn.disabled = false;
    };
    reader.onerror = () => {
        showToast('文件读取失败', 'error');
    };
    reader.readAsText(file, 'utf-8');
}

function applyImportedFile() {
    if (!_importFileContent) {
        showToast('请先选择文件', 'warn');
        return;
    }
    _applyImportedLyrics(_importFileContent);
}

function _applyImportedLyrics(text) {
    lyricsState.currentLyrics = text;
    lyricsState.parsedData = LrcParser.parse(text);
    lyricsState.activeGroupIndex = -1;

    document.getElementById('lyrics-editor-import-panel').style.display = 'none';
    _importFileContent = null;
    _renderEditor();
    _saveToCache();
    showToast('歌词已导入', 'success');
}

function _setupImportDropzone() {
    const dropzone = document.getElementById('lyrics-import-dropzone');
    if (!dropzone || dropzone._dropzoneSetup) return;
    dropzone._dropzoneSetup = true;

    dropzone.addEventListener('dragover', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.add('dragover');
    });

    dropzone.addEventListener('dragleave', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('dragover');
    });

    dropzone.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        dropzone.classList.remove('dragover');
        const file = e.dataTransfer.files[0];
        if (file) _readImportFile(file);
    });
}

/* ═══════════════════════════════════════════════════════════
   AUDIO PLAYER
   ═══════════════════════════════════════════════════════════ */

function _initAudioPlayer() {
    const audio = document.getElementById('lyrics-audio');
    if (!audio) return;

    lyricsState.audioElement = audio;
    audio.volume = lyricsState.volume;

    audio.addEventListener('timeupdate', _onAudioTimeUpdate);
    audio.addEventListener('ended', () => {
        lyricsState.isPlaying = false;
        _updatePlayButton();
    });
    audio.addEventListener('loadedmetadata', () => {
        _updateTimeDisplay();
    });

    const volumeSlider = document.getElementById('lyrics-volume-slider');
    if (volumeSlider) {
        volumeSlider.value = lyricsState.volume;
    }
}

function _destroyAudioPlayer() {
    if (lyricsState.audioElement) {
        lyricsState.audioElement.pause();
        lyricsState.audioElement.removeAttribute('src');
        lyricsState.audioElement.load();
        lyricsState.audioElement.removeEventListener('timeupdate', _onAudioTimeUpdate);
    }
    lyricsState.isPlaying = false;
    lyricsState._audioTrackId = null;
    lyricsState._audioCurrentTime = 0;
}

function _onAudioTimeUpdate() {
    _updateTimeDisplay();
    _updateProgress();
}

function _updateTimeDisplay() {
    const audio = lyricsState.audioElement;
    if (!audio || !audio.duration) return;
    const current = document.getElementById('lyrics-time-current');
    const total = document.getElementById('lyrics-time-total');
    if (current) current.textContent = LrcParser.formatTime(audio.currentTime);
    if (total) total.textContent = LrcParser.formatTime(audio.duration);
}

function _updateProgress() {
    const audio = lyricsState.audioElement;
    if (!audio || !audio.duration) return;
    const bar = document.getElementById('lyrics-progress-fill');
    if (bar) {
        const pct = (audio.currentTime / audio.duration) * 100;
        bar.style.width = pct + '%';
    }
}

function _updatePlayButton() {
    const btn = document.getElementById('lyrics-play-btn');
    if (!btn) return;
    if (lyricsState.isPlaying) {
        btn.innerHTML = `<i class="bi bi-pause-fill"></i>`;
    } else {
        btn.innerHTML = `<i class="bi bi-play-fill"></i>`;
    }
}

function _loadAudioFromServer(trackId) {
    const audio = lyricsState.audioElement;
    if (!audio) return;

    lyricsState._audioTrackId = trackId;
    lyricsState._audioCurrentTime = 0;

    const label = document.getElementById('lyrics-audio-filename');
    if (label) label.textContent = '加载中...';

    audio.src = `/api/tracks/${trackId}/audio?token=${TOKEN}`;
    audio.load();

    audio.addEventListener('canplay', function onCanPlay() {
        audio.removeEventListener('canplay', onCanPlay);
        if (label) label.textContent = lyricsState.track ? (lyricsState.track.filename || '已加载') : '已加载';
        _updateTimeDisplay();
        _updateProgress();
    });

    audio.addEventListener('error', function onError() {
        audio.removeEventListener('error', onError);
        if (label) label.textContent = '加载失败';
    });
}

function togglePlay() {
    const audio = lyricsState.audioElement;
    if (!audio || !audio.src) {
        showToast('请先加载音频文件', 'info');
        return;
    }

    if (lyricsState.isPlaying) {
        audio.pause();
        lyricsState.isPlaying = false;
    } else {
        audio.play().catch(() => {
            showToast('播放失败', 'error');
        });
        lyricsState.isPlaying = true;
    }
    _updatePlayButton();
}

function seekForward() {
    const audio = lyricsState.audioElement;
    if (!audio || !audio.src) return;
    audio.currentTime = Math.min(audio.duration || 0, audio.currentTime + 5);
    _moveCursorToNearestTimestamp();
}

function seekBackward() {
    const audio = lyricsState.audioElement;
    if (!audio || !audio.src) return;
    audio.currentTime = Math.max(0, audio.currentTime - 5);
    _moveCursorToNearestTimestamp();
}

function setVolume(val) {
    lyricsState.volume = parseFloat(val);
    if (lyricsState.audioElement) {
        lyricsState.audioElement.volume = lyricsState.volume;
    }
}

function seekToPosition(e) {
    const audio = lyricsState.audioElement;
    if (!audio || !audio.duration) return;
    const bar = document.getElementById('lyrics-progress-bar');
    if (!bar) return;
    const rect = bar.getBoundingClientRect();
    const pct = (e.clientX - rect.left) / rect.width;
    audio.currentTime = pct * audio.duration;
    _moveCursorToNearestTimestamp();
}

/* ═══════════════════════════════════════════════════════════
   TIMING (嵌入时轴)
   ═══════════════════════════════════════════════════════════ */

function stampTimestamp() {
    const audio = lyricsState.audioElement;
    if (!audio || !audio.src) {
        showToast('请先加载音频文件', 'info');
        return;
    }

    const data = lyricsState.parsedData;
    if (!data || lyricsState.activeGroupIndex < 0 || lyricsState.activeGroupIndex >= data.groups.length) {
        showToast('请先选中一行歌词', 'info');
        return;
    }

    const currentTime = audio.currentTime;
    const group = data.groups[lyricsState.activeGroupIndex];
    group.timestamp = currentTime;
    group.timestampStr = LrcParser.formatTime(currentTime);

    _saveToCache();
    _renderLines(document.getElementById('lyrics-editor-lines'));

    if (lyricsState.activeGroupIndex < data.groups.length - 1) {
        setActiveGroup(lyricsState.activeGroupIndex + 1);
        _scrollToActiveGroup();
    }
}

function _moveCursorToNearestTimestamp() {
    const audio = lyricsState.audioElement;
    const data = lyricsState.parsedData;
    if (!audio || !data) return;

    const currentTime = audio.currentTime;
    let nearestIdx = -1;
    let nearestDiff = Infinity;

    data.groups.forEach((group, idx) => {
        if (group.timestamp !== null) {
            const diff = Math.abs(group.timestamp - currentTime);
            if (diff < nearestDiff) {
                nearestDiff = diff;
                nearestIdx = idx;
            }
        }
    });

    if (nearestIdx >= 0) {
        setActiveGroup(nearestIdx);
        _scrollToActiveGroup();
    }
}

function _scrollToActiveGroup() {
    const container = document.getElementById('lyrics-editor-lines');
    if (!container) return;
    const activeEl = container.querySelector('.lyrics-group.active');
    if (activeEl) {
        const containerRect = container.getBoundingClientRect();
        const elRect = activeEl.getBoundingClientRect();
        const elCenter = elRect.top + elRect.height / 2;
        const containerCenter = containerRect.top + containerRect.height / 2;
        const offset = elCenter - containerCenter;
        container.scrollTop += offset;
    }
}

/* ═══════════════════════════════════════════════════════════
   KEYBOARD SHORTCUTS
   ═══════════════════════════════════════════════════════════ */

let _keyHandler = null;

function _bindKeyboardShortcuts() {
    _keyHandler = _handleLyricsKeydown;
    document.addEventListener('keydown', _keyHandler, true);
}

function _unbindKeyboardShortcuts() {
    if (_keyHandler) {
        document.removeEventListener('keydown', _keyHandler, true);
        _keyHandler = null;
    }
}

function _handleLyricsKeydown(e) {
    const modal = document.getElementById('lyrics-editor-modal');
    if (!modal || !modal.classList.contains('open')) return;

    const tag = e.target.tagName.toLowerCase();
    const inInput = (tag === 'input' || tag === 'textarea');

    if (e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        stampTimestamp();
        return;
    }

    if (e.shiftKey && e.key === 'ArrowRight') {
        e.preventDefault();
        seekForward();
        return;
    }

    if (e.shiftKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        seekBackward();
        return;
    }

    if (e.shiftKey && e.code === 'Space') {
        e.preventDefault();
        e.stopPropagation();
        togglePlay();
        return;
    }

    if (!e.shiftKey && !e.altKey && !e.ctrlKey && e.key === 'ArrowUp') {
        if (inInput) {
            const input = e.target;
            if (input.selectionStart !== 0 || input.selectionEnd !== 0) return;
            e.preventDefault();
            const isSecondary = input.classList.contains('secondary-text');
            if (isSecondary) {
                const primaryInput = input.closest('.lyrics-group-content').querySelector('.primary-text');
                if (primaryInput) {
                    primaryInput.focus();
                    primaryInput.setSelectionRange(primaryInput.value.length, primaryInput.value.length);
                }
                return;
            }
        } else {
            e.preventDefault();
        }
        const data = lyricsState.parsedData;
        if (data && lyricsState.activeGroupIndex > 0) {
            const newIdx = lyricsState.activeGroupIndex - 1;
            setActiveGroup(newIdx);
            _scrollToActiveGroup();
            _focusGroupInput(newIdx, 'tail');
        }
        return;
    }

    if (!e.shiftKey && !e.altKey && !e.ctrlKey && e.key === 'ArrowDown') {
        if (inInput) {
            const input = e.target;
            const len = input.value.length;
            if (input.selectionStart !== len || input.selectionEnd !== len) return;
            e.preventDefault();
            const isPrimary = input.classList.contains('primary-text');
            if (isPrimary) {
                const group = input.closest('.lyrics-group-content');
                const secondaryInput = group ? group.querySelector('.secondary-text') : null;
                if (secondaryInput) {
                    secondaryInput.focus();
                    secondaryInput.setSelectionRange(0, 0);
                    return;
                }
            }
        } else {
            e.preventDefault();
        }
        const data = lyricsState.parsedData;
        if (data && lyricsState.activeGroupIndex < data.groups.length - 1) {
            const newIdx = lyricsState.activeGroupIndex + 1;
            setActiveGroup(newIdx);
            _scrollToActiveGroup();
            _focusGroupInput(newIdx, 'head');
        }
        return;
    }
}

function _focusActiveGroupInput() {
    const container = document.getElementById('lyrics-editor-lines');
    if (!container) return;
    const activeEl = container.querySelector('.lyrics-group.active');
    if (!activeEl) return;
    const textInput = activeEl.querySelector('.lyrics-text-input');
    if (textInput) textInput.focus();
}

function _focusGroupInput(groupIdx, position) {
    const container = document.getElementById('lyrics-editor-lines');
    if (!container) return;
    const groupEl = container.querySelector(`.lyrics-group[data-group-idx="${groupIdx}"]`);
    if (!groupEl) return;
    const textInput = groupEl.querySelector('.lyrics-text-input');
    if (!textInput) return;
    textInput.focus();
    if (position === 'head') {
        textInput.setSelectionRange(0, 0);
    } else {
        const len = textInput.value.length;
        textInput.setSelectionRange(len, len);
    }
}
