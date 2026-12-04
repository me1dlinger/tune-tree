/**
 * ttml-timeline.js — 逐字歌词的结构时间轴（canvas）
 *
 * 用途：一眼看清整首歌的行分布、间奏、对唱段；拖动整行微调时间；点击定位播放。
 * 刻意不做波形（避免大文件 decodeAudioData 卡死），只画结构块 + 刻度 + 播放头。
 *
 * 用法：
 *   const tl = TtmlTimeline.create(canvasEl, {
 *     getModel: () => model,
 *     getDuration: () => duration,
 *     getTime: () => currentTime,
 *     onSeek: (t) => {},
 *     onSelectLine: (lineId) => {},
 *     onMoveLine: (lineId, start, end) => {},   // 拖动中实时回调
 *     onMoveEnd: () => {}                       // 拖动结束（用于入撤销栈）
 *   });
 *   tl.render();
 */

const TtmlTimeline = (function () {
  'use strict';

  const PAD = 10;
  const RULER_H = 16;
  const BLOCK_TOP = 22;

  function create(canvas, opts) {
    const o = opts || {};
    const ctx = canvas.getContext('2d');
    const wrap = canvas.parentElement;
    let pxPerSec = 6;
    let hoverLine = null;
    let drag = null;
    let raf = 0;
    let dpr = window.devicePixelRatio || 1;

    function duration() {
      const d = o.getDuration ? o.getDuration() : 0;
      const m = o.getModel ? o.getModel() : null;
      const end = m && m.lines.length ? Math.max.apply(null, m.lines.map((l) => l.end || 0)) : 0;
      return Math.max(d || 0, end || 0, 1);
    }

    function totalWidth() {
      return Math.max(wrap.clientWidth, duration() * pxPerSec + PAD * 2);
    }

    function resize() {
      dpr = window.devicePixelRatio || 1;
      const w = totalWidth();
      canvas.style.width = w + 'px';
      canvas.style.height = '72px';
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(72 * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function timeToX(t) {
      return PAD + t * pxPerSec;
    }
    function xToTime(x) {
      return Math.max(0, (x - PAD) / pxPerSec);
    }

    function model() { return o.getModel ? o.getModel() : null; }
    function time() { return o.getTime ? o.getTime() : 0; }

    /**
     * 读取当前主题下的时间轴配色。
     * 所有颜色都来自 CSS 变量（ttml.css 里按 [data-theme] 分主题定义），
     * 这样浅色/深色主题下都有足够对比度，切换主题时也只需重绘。
     */
    function palette() {
      return {
        bg: cssVar('--ttml-tl-bg', cssVar('--bg3', '#17171c')),
        tick: cssVar('--ttml-tl-tick', 'rgba(255,255,255,.16)'),
        tickText: cssVar('--ttml-tl-tick-text', cssVar('--text2', '#9aa0b4')),
        line: cssVar('--ttml-tl-line', 'rgba(255,255,255,.08)'),
        block: cssVar('--ttml-tl-block', 'rgba(200,255,64,.20)'),
        blockAlt: cssVar('--ttml-tl-block-alt', 'rgba(200,255,64,.12)'),
        blockBorder: cssVar('--ttml-tl-block-border', 'rgba(200,255,64,.22)'),
        blockHover: cssVar('--ttml-tl-block-hover', 'rgba(200,255,64,.34)'),
        blockSelected: cssVar('--ttml-tl-block-selected', 'rgba(200,255,64,.46)'),
        blockActive: cssVar('--ttml-tl-block-active', 'rgba(200,255,64,.88)'),
        blockText: cssVar('--ttml-tl-block-text', '#e2e6f2'),
        blockTextActive: cssVar('--ttml-tl-block-text-active', '#10140a'),
        stroke: cssVar('--ttml-tl-block-stroke', cssVar('--accent', '#c8ff40')),
        bgline: cssVar('--ttml-tl-bgline', 'rgba(255,255,255,.24)'),
        playhead: cssVar('--ttml-tl-playhead', cssVar('--accent', '#c8ff40')),
        fontMono: cssVar('--font-mono', 'monospace'),
        fontSans: cssVar('--font-sans', 'sans-serif')
      };
    }

    function draw() {
      raf = 0;
      const m = model();
      const w = totalWidth();
      const dur = duration();
      ctx.clearRect(0, 0, w, 72);
      const pal = palette();

      // 背景
      ctx.fillStyle = pal.bg;
      roundRect(ctx, 0, 0, w, 72, 8);
      ctx.fill();

      // 刻度
      const stepSec = pickStep(pxPerSec);
      ctx.strokeStyle = pal.tick;
      ctx.fillStyle = pal.tickText;
      ctx.font = '10px ' + pal.fontMono;
      ctx.textAlign = 'left';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let t = 0; t <= dur + stepSec; t += stepSec) {
        const x = Math.floor(timeToX(t)) + 0.5;
        if (x < 0 || x > w) continue;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, RULER_H);
        ctx.fillText(fmtTick(t), x + 3, 11);
      }
      ctx.stroke();
      ctx.strokeStyle = pal.line;
      ctx.beginPath();
      ctx.moveTo(0, RULER_H + 0.5);
      ctx.lineTo(w, RULER_H + 0.5);
      ctx.stroke();

      if (!m || !m.lines.length) {
        drawPlayhead(pal);
        return;
      }

      // 行块：主行实色，背景行半高、叠在主行内
      const main = m.lines.filter((l) => !l.bg);
      main.forEach((line, i) => {
        const x = timeToX(line.start);
        const wd = Math.max(1.5, (line.end - line.start) * pxPerSec);
        const isActive = line.id === (o.getActiveLineId ? o.getActiveLineId() : null);
        const isHover = hoverLine && hoverLine.id === line.id;
        const isSelected = line.id === (o.getSelectedLineId ? o.getSelectedLineId() : null);
        const base = i % 2 === 0 ? pal.block : pal.blockAlt;
        ctx.fillStyle = isActive ? pal.blockActive
          : isSelected ? pal.blockSelected
            : isHover ? pal.blockHover : base;
        roundRect(ctx, x, BLOCK_TOP, wd, 22, 3);
        ctx.fill();
        // 基线描边：让每个块在两种主题下都有清晰的边界（浅色主题尤其需要）
        ctx.strokeStyle = isActive || isSelected || isHover ? pal.stroke : pal.blockBorder;
        ctx.lineWidth = 1;
        roundRect(ctx, x + 0.5, BLOCK_TOP + 0.5, Math.max(0, wd - 1), 21, 3);
        ctx.stroke();
        // 文字（够宽才画）
        if (wd > 26) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x + 4, BLOCK_TOP, wd - 8, 22);
          ctx.clip();
          const label = TtmlCore.lineText(line) || '—';
          ctx.fillStyle = isActive ? pal.blockTextActive : pal.blockText;
          ctx.font = '10px ' + pal.fontSans;
          ctx.fillText(label, x + 5, BLOCK_TOP + 14);
          ctx.restore();
        }
        // 对唱标记
        if (line.duet) {
          ctx.fillStyle = cssVar('--blue', '#4da6ff');
          ctx.fillRect(x, BLOCK_TOP, 2, 22);
        }
        // 背景行
        const bgs = m.lines.filter((b) => b.bg && b.parent === line.id);
        bgs.forEach((b) => {
          ctx.fillStyle = pal.bgline;
          roundRect(ctx, timeToX(b.start), BLOCK_TOP + 17, Math.max(1, (b.end - b.start) * pxPerSec), 5, 2);
          ctx.fill();
        });
      });

      drawPlayhead(pal);
    }

    function drawPlayhead(pal) {
      const p = pal || palette();
      const x = timeToX(time());
      ctx.strokeStyle = p.playhead;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.floor(x) + 0.5, 0);
      ctx.lineTo(Math.floor(x) + 0.5, 72);
      ctx.stroke();
      ctx.fillStyle = p.playhead;
      ctx.beginPath();
      ctx.moveTo(x - 4, 0);
      ctx.lineTo(x + 4, 0);
      ctx.lineTo(x, 6);
      ctx.closePath();
      ctx.fill();
    }

    function pickStep(pps) {
      const want = 60 / pps; // 至少 60px 一格
      const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
      for (const s of steps) if (s >= want) return s;
      return 600;
    }

    function fmtTick(t) {
      const m = Math.floor(t / 60);
      const s = Math.floor(t % 60);
      return m + ':' + String(s).padStart(2, '0');
    }

    function cssVar(name, fallback) {
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    }

    function roundRect(c, x, y, w, h, r) {
      const rr = Math.min(r, w / 2, h / 2);
      c.beginPath();
      c.moveTo(x + rr, y);
      c.arcTo(x + w, y, x + w, y + h, rr);
      c.arcTo(x + w, y + h, x, y + h, rr);
      c.arcTo(x, y + h, x, y, rr);
      c.arcTo(x, y, x + w, y, rr);
      c.closePath();
    }

    function schedule() {
      if (!raf) raf = requestAnimationFrame(draw);
    }

    function hitTest(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      const x = clientX - rect.left;
      const y = clientY - rect.top;
      if (y < RULER_H) return { type: 'ruler', t: xToTime(x) };
      const m = model();
      if (!m) return { type: 'empty', t: xToTime(x) };
      const t = xToTime(x);
      // 从上往下找，背景行优先（块更矮）
      const main = m.lines.filter((l) => !l.bg);
      for (let i = main.length - 1; i >= 0; i--) {
        const l = main[i];
        if (t >= l.start && t <= l.end) return { type: 'line', line: l, t: t };
      }
      return { type: 'empty', t: t };
    }

    function onDown(e) {
      if (e.button !== undefined && e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      const hit = hitTest(e.clientX, e.clientY);
      if (hit.type === 'line' && o.onSelectLine) o.onSelectLine(hit.line.id);
      if (hit.type === 'line' && !e.shiftKey) {
        drag = {
          mode: 'move',
          line: hit.line,
          offset: hit.t - hit.line.start,
          startX: e.clientX,
          moved: false
        };
      } else {
        drag = { mode: 'seek' };
        if (o.onSeek) o.onSeek(hit.t);
      }
      schedule();
    }

    function onMove(e) {
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const t = xToTime(x);
      if (!drag) {
        const hit = hitTest(e.clientX, e.clientY);
        const next = hit.type === 'line' ? hit.line : null;
        if ((next && (!hoverLine || next.id !== hoverLine.id)) || (!next && hoverLine)) {
          hoverLine = next;
          canvas.style.cursor = next ? 'grab' : 'text';
          schedule();
        }
        return;
      }
      if (drag.mode === 'seek') {
        if (o.onSeek) o.onSeek(t);
        return;
      }
      // 拖动整行
      const newStart = Math.max(0, t - drag.offset);
      const dur = drag.line.end - drag.line.start;
      drag.moved = true;
      const snapped = Math.max(0, Math.round(newStart * 100) / 100);
      if (o.onMoveLine) o.onMoveLine(drag.line, snapped, snapped + dur);
    }

    function onUp(e) {
      try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
      if (drag && drag.mode === 'move' && drag.moved && o.onMoveEnd) o.onMoveEnd(drag.line);
      drag = null;
      schedule();
    }

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('pointerleave', function () {
      if (!drag && hoverLine) { hoverLine = null; schedule(); }
    });
    canvas.addEventListener('wheel', function (e) {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      pxPerSec = Math.min(80, Math.max(2, pxPerSec * (e.deltaY < 0 ? 1.15 : 0.87)));
      resize();
      schedule();
    }, { passive: false });

    const ro = new ResizeObserver(function () { resize(); schedule(); });
    ro.observe(wrap);

    // 切换明暗主题时 canvas 不会自动重绘（颜色是绘制时读取的），这里监听一下
    let mo = null;
    if (typeof MutationObserver !== 'undefined') {
      mo = new MutationObserver(function () { schedule(); });
      mo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'class', 'style']
      });
    }

    resize();

    return {
      render: schedule,
      redraw: draw,
      setZoom: function (v) {
        pxPerSec = Math.min(80, Math.max(2, v));
        resize();
        schedule();
      },
      getZoom: function () { return pxPerSec; },
      scrollToTime: function (t) {
        const x = timeToX(t);
        if (x < wrap.scrollLeft + 40 || x > wrap.scrollLeft + wrap.clientWidth - 40) {
          wrap.scrollLeft = Math.max(0, x - wrap.clientWidth / 2);
        }
      },
      destroy: function () {
        ro.disconnect();
        if (mo) mo.disconnect();
        if (raf) cancelAnimationFrame(raf);
        canvas.removeEventListener('pointerdown', onDown);
      }
    };
  }

  return { create: create };
})();
