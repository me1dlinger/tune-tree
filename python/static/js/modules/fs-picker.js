/**
 * fs-picker.js — 服务端目录选择器
 *
 * 用途：添加 / 编辑音乐库时，直接在服务端浏览目录选路径，不用手输。
 * 依赖：api.js（GET）、ui.js（openModal/closeModal）、utils.js（esc）
 *
 *   openFsPicker({ initial: '/vol1/1000/Music', onPick: (dir) => {} })
 *   pickLibraryPath('library-add-path', 'library-add-name')  // 表单快捷入口
 */

let _fsPicker = { path: '', resolve: null };
let _fsPickerBound = false;

function _fsPickerEl(id) {
  return document.getElementById(id);
}

function _fsPickerBind() {
  if (_fsPickerBound) return;
  _fsPickerBound = true;

  _fsPickerEl('fs-picker-close').addEventListener('click', closeFsPicker);
  _fsPickerEl('fs-picker-cancel').addEventListener('click', closeFsPicker);
  _fsPickerEl('fs-picker-up').addEventListener('click', () => {
    const path = _fsPicker.path;
    if (!path) return;
    const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
    parts.pop();
    loadFsDir(parts.join('/') || '/');
  });
  _fsPickerEl('fs-picker-go').addEventListener('click', () => {
    const value = (_fsPickerEl('fs-picker-path').value || '').trim();
    loadFsDir(value);
  });
  _fsPickerEl('fs-picker-path').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      loadFsDir((_fsPickerEl('fs-picker-path').value || '').trim());
    }
  });
  _fsPickerEl('fs-picker-refresh').addEventListener('click', () => loadFsDir(_fsPicker.path));
  _fsPickerEl('fs-picker-choose').addEventListener('click', () => {
    if (!_fsPicker.path) return;
    const cb = _fsPicker.resolve;
    const picked = _fsPicker.path;
    closeFsPicker();
    if (cb) cb(picked);
  });

  // 目录列表用事件委托，避免每行都挂监听
  _fsPickerEl('fs-picker-list').addEventListener('click', (e) => {
    const row = e.target.closest('.fs-picker-dir');
    if (row && row.dataset.path) loadFsDir(row.dataset.path);
  });
  _fsPickerEl('fs-picker-roots').addEventListener('click', (e) => {
    const chip = e.target.closest('.fs-picker-chip');
    if (chip && chip.dataset.path) loadFsDir(chip.dataset.path);
  });
}

/**
 * 打开目录选择器
 * @param {{ initial?: string, onPick?: (path: string) => void }} options
 */
function openFsPicker(options) {
  const opts = options || {};
  const modal = _fsPickerEl('fs-picker-modal');
  if (!modal) return;
  _fsPickerBind();
  _fsPicker.resolve = typeof opts.onPick === 'function' ? opts.onPick : null;
  _fsPicker.path = '';
  const input = _fsPickerEl('fs-picker-path');
  if (input) input.value = opts.initial || '';
  openModal('fs-picker-modal');
  loadFsDir(opts.initial || '');
}

function closeFsPicker() {
  _fsPicker.resolve = null;
  closeModal('fs-picker-modal');
}

/**
 * 加载并渲染某个目录
 * @param {string} path 空串表示服务端默认起点（MUSIC_ROOT / 家目录）
 */
async function loadFsDir(path) {
  const list = _fsPickerEl('fs-picker-list');
  const roots = _fsPickerEl('fs-picker-roots');
  const chooseBtn = _fsPickerEl('fs-picker-choose');
  if (!list) return;

  list.innerHTML = '<div class="fs-picker-empty">加载中…</div>';
  if (chooseBtn) chooseBtn.disabled = true;

  try {
    const qs = path ? '?path=' + encodeURIComponent(path) : '';
    const data = await GET('/fs/list' + qs);
    if (!data || data.ok === false) throw new Error((data && data.message) || '读取失败');

    _fsPicker.path = data.path || '';
    if (_fsPickerEl('fs-picker-path')) _fsPickerEl('fs-picker-path').value = _fsPicker.path;

    // 快捷入口
    if (roots) {
      roots.innerHTML = (data.roots || []).map((r) =>
        `<button class="fs-picker-chip" data-path="${escJs(r.path)}" title="${esc(r.path)}">${esc(r.name || r.path)}</button>`
      ).join('');
    }

    // 子目录
    const dirs = data.dirs || [];
    if (!dirs.length) {
      list.innerHTML = '<div class="fs-picker-empty">该目录下没有子目录，可以在这里直接「选择此目录」</div>';
    } else {
      list.innerHTML = dirs.map((d) =>
        `<button class="fs-picker-dir" data-path="${escJs(d.path)}">
           <i class="bi bi-folder-fill"></i><span>${esc(d.name)}</span>
         </button>`
      ).join('');
    }
    if (chooseBtn) chooseBtn.disabled = false;
  } catch (e) {
    const msg = e.serverMessage || e.message || '读取目录失败';
    list.innerHTML = `<div class="fs-picker-empty">${esc(msg)}</div>`;
    if (chooseBtn) chooseBtn.disabled = true;
  }
}

/**
 * 表单内「浏览」按钮入口：选中目录后回填路径，名称留空时用目录名兜底
 * @param {string} pathInputId
 * @param {string} [nameInputId]
 */
function pickLibraryPath(pathInputId, nameInputId) {
  const pathInput = document.getElementById(pathInputId);
  if (!pathInput) return;
  openFsPicker({
    initial: (pathInput.value || '').trim(),
    onPick(dir) {
      pathInput.value = dir;
      const nameInput = nameInputId ? document.getElementById(nameInputId) : null;
      if (nameInput && !nameInput.value.trim()) {
        const base = dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
        nameInput.value = base || '音乐库';
      }
    }
  });
}
