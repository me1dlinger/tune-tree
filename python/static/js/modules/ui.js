/**
 * ui.js — 通用 UI 工具
 * 包含：Toast 提示、Modal 控制、主题切换、页面导航。
 * 依赖：state.js（theme / currentPage）
 */

/* ═══════════════════════════════════════════════════════════
   TOAST
═══════════════════════════════════════════════════════════ */

/**
 * 弹出一条 Toast 通知
 * @param {string} msg
 * @param {'success'|'error'|'warn'|'info'|''} type
 */
function showToast(msg, type = '') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = 'toast' + (type ? ' ' + type : '');
  toast.textContent = msg;
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(10px)';
    toast.style.transition = '0.3s';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}

/* ═══════════════════════════════════════════════════════════
   MODAL
═══════════════════════════════════════════════════════════ */

/**
 * 打开指定 id 的 modal-overlay
 * @param {string} id
 */
function openModal(id) {
  document.getElementById(id).classList.add('open');
}

/**
 * 关闭指定 id 的 modal-overlay
 * @param {string} id
 */
function closeModal(id) {
  document.getElementById(id).classList.remove('open');
}

/**
 * 弹出通用确认框
 * @param {string} title
 * @param {string} msg
 * @param {Function} onOk  — 用户点击确认后的回调
 */
function showConfirm(title, msg, onOk) {
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-msg').textContent = msg;
  document.getElementById('confirm-ok-btn').onclick = () => {
    closeModal('confirm-modal');
    onOk();
  };
  openModal('confirm-modal');
}

// 点击遮罩层关闭 modal
document.querySelectorAll('.modal-overlay').forEach(el => {
  el.addEventListener('click', e => {
    if (e.target !== el) return;
    if (el.id === 'batch-scrape-modal') return;
    if (el.id === 'upload-progress-modal') {
      if (typeof hideUploadPanel === 'function') hideUploadPanel();
      return;
    }
    if (el.id === 'lyrics-editor-modal') {
      if (typeof closeLyricsEditorModal === 'function') closeLyricsEditorModal();
    } else if (el.id === 'ttml-editor-modal') {
      if (typeof TtmlEditor !== 'undefined') TtmlEditor.close();
      else el.classList.remove('open');
    } else {
      el.classList.remove('open');
    }
  });
});

// ESC 关闭：按顺序关闭最上层的窗口（先 modal 再侧边栏）
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;

  const openModals = Array.from(document.querySelectorAll('.modal-overlay.open'));
  if (openModals.length > 0) {
    // 按实际层级取最上层：DOM 顺序不等于 z-index 顺序
    let topModal = openModals[openModals.length - 1];
    let maxZ = -1;
    for (const m of openModals) {
      const z = parseInt(getComputedStyle(m).zIndex || '0', 10);
      if (z >= maxZ) { maxZ = z; topModal = m; }
    }
    if (topModal.id === 'lyrics-editor-modal') {
      if (typeof closeLyricsEditorModal === 'function') closeLyricsEditorModal();
    } else if (topModal.id === 'ttml-editor-modal') {
      if (typeof TtmlEditor !== 'undefined') TtmlEditor.close();
    } else if (topModal.id === 'upload-progress-modal') {
      if (typeof hideUploadPanel === 'function') hideUploadPanel();
    } else {
      topModal.classList.remove('open');
    }
    return;
  }

  const detailPanel = document.getElementById('detail-panel');
  if (detailPanel && !detailPanel.classList.contains('hidden')) {
    detailPanel.classList.add('hidden');
  }
});

/* ═══════════════════════════════════════════════════════════
   THEME
═══════════════════════════════════════════════════════════ */

/**
 * 应用并持久化主题
 * @param {'light'|'dark'} t
 */
function applyTheme(t) {
  theme = t;
  document.documentElement.setAttribute('data-theme', t);
  document.getElementById('theme-label').textContent = t.toUpperCase();
  localStorage.setItem('tt-theme', t);
}

/** 切换明暗主题 */
function toggleTheme() {
  applyTheme(theme === 'dark' ? 'light' : 'dark');
}

/* ═══════════════════════════════════════════════════════════
   PAGE NAV
═══════════════════════════════════════════════════════════ */

/**
 * 切换主内容区页面
 * @param {'artist'|'files'|'stats'|'pending'|'log'} page
 */
function switchPage(page) {
  document.querySelectorAll('.page').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('page-' + page).classList.add('active');
  document.getElementById('nav-' + page).classList.add('active');
  currentPage = page;
  if (page !== 'artist') hideDetailPanel();

  // 同步移动端“视图”下拉菜单
  const labels = {
    artist: '艺术家视图',
    files: '目录浏览',
    stats: '统计概览',
    pending: '待定文件',
    log: '操作日志'
  };
  const labelEl = document.getElementById('view-switch-label');
  if (labelEl && labels[page]) labelEl.textContent = labels[page];
  document.querySelectorAll('.view-switch-item').forEach(item => {
    item.classList.toggle('active', item.dataset.page === page);
  });

  if (page === 'log') {
    loadLogs();
  }

  closeViewSwitch();
  closeMobileSidebar();
}

/* ═══════════════════════════════════════════════════════════
   MOBILE SIDEBAR
   ═══════════════════════════════════════════════════════════ */

function toggleMobileSidebar() {
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.getElementById('mobile-sidebar-overlay');
  sidebar.classList.toggle('mobile-open');
  overlay.classList.toggle('active');
}

function closeMobileSidebar() {
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.getElementById('mobile-sidebar-overlay');
  if (sidebar) sidebar.classList.remove('mobile-open');
  if (overlay) overlay.classList.remove('active');
}

/* ═══════════════════════════════════════════════════════════
   MOBILE VIEW SWITCH DROPDOWN
   ═══════════════════════════════════════════════════════════ */

/** 打开 / 收起移动端“视图”下拉 */
function toggleViewSwitch(e) {
  if (e && e.stopPropagation) e.stopPropagation();
  const menu = document.getElementById('view-switch-menu');
  if (menu) menu.classList.toggle('open');
}

/** 关闭移动端“视图”下拉 */
function closeViewSwitch() {
  const menu = document.getElementById('view-switch-menu');
  if (menu) menu.classList.remove('open');
}

// 点击下拉菜单外部时自动关闭
document.addEventListener('click', (e) => {
  const vs = document.getElementById('view-switch');
  if (vs && !vs.contains(e.target)) closeViewSwitch();
});
