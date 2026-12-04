/**
 * utils.js — 纯工具函数，无副作用，无 DOM 依赖
 */

/**
 * HTML 实体解码（如 &amp; → &）
 * @param {*} s
 * @returns {string}
 */
function decodeEntities(s) {
  if (s == null) return '';
  var el = document.createElement('textarea');
  el.innerHTML = String(s);
  return el.value;
}

/**
 * HTML 转义，防止 XSS
 * @param {*} s
 * @returns {string}
 */
function esc(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * JS 字符串转义（用于内联 onclick 属性中的字符串参数）
 * @param {*} s
 * @returns {string}
 */
function escJs(s) {
  if (s == null) return '';
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

/**
 * 将任意字符串转为稳定的合法 CSS id 片段
 * @param {string} s
 * @returns {string}
 */
function eid(s) {
  return btoa(encodeURIComponent(String(s))).replace(/[^a-zA-Z0-9]/g, '');
}

/**
 * 格式化秒数为 m:ss
 * @param {number} sec
 * @returns {string}
 */
function fmtDur(sec) {
  if (!sec) return '—';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * 格式化字节数为 KB / MB
 * @param {number} bytes
 * @returns {string}
 */
function fmtSize(bytes) {
  if (!bytes) return '—';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

/**
 * 复制文本到剪贴板（带非安全上下文兜底）。
 *
 * navigator.clipboard 只在安全上下文（https 或 localhost）可用；
 * 通过 `http://192.168.x.x:端口` 访问时它是 undefined，直接调用会抛错，
 * 界面上就表现为"复制失败"。这里保留 textarea + execCommand 的兜底路径。
 *
 * @param {string} text
 * @returns {Promise<boolean>}
 */
async function copyText(text) {
    const value = String(text == null ? '' : text);
    if (!value) throw new Error('复制内容为空');

    // 1) 首选：安全上下文下的异步剪贴板 API
    if (window.isSecureContext !== false && navigator.clipboard && navigator.clipboard.writeText) {
        try {
            await navigator.clipboard.writeText(value);
            return true;
        } catch (e) {
            // 权限被拒或浏览器限制 → 走兜底
        }
    }

    // 2) 兜底：隐藏 textarea + execCommand('copy')（http 局域网访问也能用）
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;';
    document.body.appendChild(ta);

    const selection = document.getSelection ? document.getSelection() : null;
    const previous = selection && selection.rangeCount ? selection.getRangeAt(0) : null;

    let ok = false;
    try {
        ta.select();
        ta.setSelectionRange(0, value.length);
        ok = document.execCommand('copy');
    } catch (e) {
        ok = false;
    } finally {
        document.body.removeChild(ta);
        if (previous && selection) {
            try {
                selection.removeAllRanges();
                selection.addRange(previous);
            } catch (e) { /* 选区已失效，忽略 */ }
        }
    }
    if (!ok) throw new Error('浏览器不允许访问剪贴板');
    return true;
}

/**
 * 格式化时间戳为 YYYY-MM-DD HH:mm:ss
 * @param {number} timestamp - Unix 时间戳（秒）
 * @returns {string}
 */
function formatDateTime(timestamp) {
  if (!timestamp) return '—';
  const date = new Date(timestamp * 1000);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}
