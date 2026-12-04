/**
 * ttml-core.js — TTML 逐字歌词的解析 / 序列化 / 格式识别 / 校验
 *
 * 这一层是纯数据层，不碰 DOM 之外的任何东西，便于单测与复用：
 *   - parse(text)      TTML 文本 → { meta, lines[], raw, warnings[] }
 *   - serialize(model) model → TTML 文本（用 XMLSerializer，自动转义）
 *   - detectFormat(t)  'ttml' | 'lrc' | 'lrc-enhanced' | 'plain' | 'empty'
 *   - formatTime/parseTime  兼容 AMLL DB 的混合写法（15.805 / 1:00.863）
 *
 * 数据模型（对齐 AMLL 的 LyricLine，但扁平化以便编辑）：
 *   line = { id, key, start, end, agent, duet, bg, parent,
 *            translation, translationLang, romanization, syllables[] }
 *   syllable = { id, text, start, end, roman }
 *
 * 约定：背景人声（x-bg）是「紧跟主行之后的一条独立 line」，bg=true，
 * parent 指向主行 id；序列化时再折回主行的 <span ttm:role="x-bg"> 中。
 */

const TtmlCore = (function () {
  'use strict';

  const NS = {
    tt: 'http://www.w3.org/ns/ttml',
    ttm: 'http://www.w3.org/ns/ttml#metadata',
    amll: 'http://www.example.com/ns/amll',
    itunes: 'http://music.apple.com/lyric-ttml-internal',
    xml: 'http://www.w3.org/XML/1998/namespace'
  };

  let _seq = 0;
  function nextId(prefix) {
    _seq += 1;
    return (prefix || 'id') + '_' + _seq.toString(36) + Math.floor(Math.random() * 1296).toString(36);
  }

  /* ═══════════════════════════════════════════════════════════
     时间
  ═══════════════════════════════════════════════════════════ */

  const TIME_RE = /^(?:(\d{1,2}):)?(?:(\d{1,2}):)?(\d{1,3})(?:\.(\d{1,3}))?$/;

  /**
   * 解析 TTML 时间：支持 "15.805" / "1:00.863" / "01:02:03.4"；
   * 单段=秒，两段=分:秒，三段=时:分:秒。非法返回 null。
   * @param {string} str
   * @returns {number|null} 秒
   */
  function parseTime(str) {
    if (str === null || str === undefined) return null;
    const s = String(str).trim();
    if (!s) return null;
    const m = s.match(TIME_RE);
    if (!m) return null;
    const a = m[1] !== undefined ? parseInt(m[1], 10) : null;
    const b = m[2] !== undefined ? parseInt(m[2], 10) : null;
    const sec = parseInt(m[3], 10);
    const fracStr = m[4] || '';
    const frac = fracStr ? parseInt(fracStr.padEnd(3, '0').slice(0, 3), 10) / 1000 : 0;
    let total;
    if (a !== null && b !== null) total = a * 3600 + b * 60 + sec;
    else if (a !== null) total = a * 60 + sec;
    else total = sec;
    return total + frac;
  }

  const pad3 = (n) => String(n).padStart(3, '0');

  /**
   * 输出 AMLL/Apple 的写法：<60s 用 "15.805"，否则 "1:00.863"，≥1h "1:02:03.400"
   * @param {number} sec
   * @returns {string}
   */
  function formatTime(sec) {
    if (sec === null || sec === undefined || isNaN(sec)) return '';
    let v = Math.max(0, Number(sec));
    const totalMs = Math.round(v * 1000);
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const s = totalSec % 60;
    const m = Math.floor(totalSec / 60) % 60;
    const h = Math.floor(totalSec / 3600);
    if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${pad3(ms)}`;
    if (m > 0) return `${m}:${String(s).padStart(2, '0')}.${pad3(ms)}`;
    return `${s}.${pad3(ms)}`;
  }

  /** 给 UI 用的统一秒表：mm:ss.mmm（超过 1 小时 hh:mm:ss.mmm） */
  function formatClock(sec) {
    if (sec === null || sec === undefined || isNaN(sec)) return '--:--.---';
    const totalMs = Math.max(0, Math.round(Number(sec) * 1000));
    const ms = totalMs % 1000;
    const totalSec = Math.floor(totalMs / 1000);
    const s = totalSec % 60;
    const m = Math.floor(totalSec / 60) % 60;
    const h = Math.floor(totalSec / 3600);
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    const msStr = pad3(ms);
    return h > 0 ? `${h}:${mm}:${ss}.${msStr}` : `${mm}:${ss}.${msStr}`;
  }

  /* ═══════════════════════════════════════════════════════════
     格式识别
  ═══════════════════════════════════════════════════════════ */

  const LRC_LINE_RE = /^\s*\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/m;
  const LRC_WORD_RE = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/;

  /**
   * 内容嗅探（不依赖扩展名）
   * @param {string} text
   * @returns {{format:string,label:string,lines:number}}
   */
  function detectFormat(text) {
    if (!text || !String(text).trim()) return { format: 'empty', label: '无歌词', lines: 0 };
    const s = String(text).replace(/^\uFEFF/, '').trim();
    if (s[0] === '<') {
      const head = s.slice(0, 2000);
      if (/<tt[\s>]/.test(head) || /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/ns\/ttml/.test(head)) {
        return { format: 'ttml', label: 'TTML 逐字', lines: (s.match(/<p[\s>]/g) || []).length };
      }
    }
    if (LRC_LINE_RE.test(s)) {
      const wordTags = (s.match(new RegExp(LRC_WORD_RE.source, 'g')) || []).length;
      if (wordTags > 0) return { format: 'lrc-enhanced', label: '增强 LRC 逐字', lines: wordTags };
      return { format: 'lrc', label: 'LRC 行时间轴', lines: (s.match(new RegExp(LRC_LINE_RE.source, 'gm')) || []).length };
    }
    const lines = s.split(/\r?\n/).filter((l) => l.trim()).length;
    return { format: 'plain', label: '纯文本', lines: lines };
  }

  /* ═══════════════════════════════════════════════════════════
     DOM 小工具
  ═══════════════════════════════════════════════════════════ */

  function localName(el) {
    return el.localName || (el.tagName || '').split(':').pop();
  }

  function attr(el, name, ns) {
    if (!el || !el.getAttribute) return null;
    let v = el.getAttribute(name);
    if (v !== null && v !== undefined) return v;
    if (ns) {
      v = el.getAttributeNS(ns, name.indexOf(':') >= 0 ? name.split(':').pop() : name);
      if (v !== null && v !== undefined) return v;
    }
    // 有些手写文件用不同前缀，退化成按 local name 扫一遍
    const local = name.indexOf(':') >= 0 ? name.split(':').pop() : name;
    if (el.attributes) {
      for (let i = 0; i < el.attributes.length; i++) {
        const a = el.attributes[i];
        if (a.localName === local) return a.value;
      }
    }
    return null;
  }

  function numAttr(el, name, ns) {
    const raw = attr(el, name, ns);
    if (raw === null) return null;
    const v = parseFloat(raw);
    return isNaN(v) ? null : v;
  }

  /** 时间属性：必须按 TTML 时间语法解析（"1:00.863" 不能当 1 秒） */
  function timeAttr(el, name, ns) {
    const raw = attr(el, name, ns);
    if (raw === null) return null;
    return parseTime(raw);
  }

  function descendants(el, name) {
    const out = [];
    const walk = (node) => {
      if (!node) return;
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        if (localName(child) === name) out.push(child);
        walk(child);
      }
    };
    walk(el);
    return out;
  }

  function directChildren(el, name) {
    const out = [];
    for (let i = 0; i < el.children.length; i++) {
      if (localName(el.children[i]) === name) out.push(el.children[i]);
    }
    return out;
  }

  /* ═══════════════════════════════════════════════════════════
     模型工厂
  ═══════════════════════════════════════════════════════════ */

  function createSyllable(text, start, end) {
    return {
      id: nextId('s'),
      text: text || '',
      start: typeof start === 'number' ? start : 0,
      end: typeof end === 'number' ? end : (typeof start === 'number' ? start : 0),
      roman: ''
    };
  }

  function createLine(opts) {
    const o = opts || {};
    return {
      id: nextId('l'),
      key: o.key || '',
      start: typeof o.start === 'number' ? o.start : 0,
      end: typeof o.end === 'number' ? o.end : 0,
      agent: o.agent || 'v1',
      duet: !!o.duet,
      bg: !!o.bg,
      parent: o.parent || '',
      translation: o.translation || '',
      translationLang: o.translationLang || '',
      romanization: o.romanization || '',
      syllables: o.syllables || []
    };
  }

  function createModel(meta) {
    return {
      meta: Object.assign(
        { title: '', artists: [], albums: [], lang: '', mainAgent: 'v1', agents: [], extra: [] },
        meta || {}
      ),
      lines: [],
      raw: '',
      warnings: []
    };
  }

  /* ═══════════════════════════════════════════════════════════
     解析
  ═══════════════════════════════════════════════════════════ */

  /**
   * @param {string} text
   * @returns {object} model
   * @throws {Error} 当不是合法 XML / 不是 tt 根节点
   */
  function parse(text) {
    if (!text || !String(text).trim()) throw new Error('歌词为空');
    const parser = new DOMParser();
    const doc = parser.parseFromString(String(text), 'application/xml');
    const perr = doc.getElementsByTagName('parsererror');
    if (perr && perr.length) {
      const msg = (perr[0].textContent || '').replace(/\s+/g, ' ').trim();
      throw new Error('XML 解析失败' + (msg ? '：' + msg.slice(0, 120) : ''));
    }
    const root = doc.documentElement;
    if (!root || localName(root) !== 'tt') throw new Error('根节点不是 <tt>，无法按 TTML 解析');

    const model = createModel();
    model.raw = String(text);
    model.meta.lang = attr(root, 'xml:lang', NS.xml) || attr(root, 'lang', NS.xml) || '';

    const head = directChildren(root, 'head')[0] || descendants(root, 'head')[0];

    // 1) amll:meta / ttm:agent
    if (head) {
      const metas = descendants(head, 'meta');
      for (const m of metas) {
        const key = attr(m, 'key');
        const val = attr(m, 'value');
        if (!key || val === null) continue;
        if (key === 'musicName') { if (!model.meta.title) model.meta.title = val; }
        else if (key === 'artists') { if (model.meta.artists.indexOf(val) < 0) model.meta.artists.push(val); }
        else if (key === 'album') { if (model.meta.albums.indexOf(val) < 0) model.meta.albums.push(val); }
        model.meta.extra.push({ key: key, value: val });
      }
      const agents = descendants(head, 'agent');
      for (const a of agents) {
        const id = attr(a, 'xml:id', NS.xml) || attr(a, 'id');
        if (!id) continue;
        const type = attr(a, 'type') || 'person';
        model.meta.agents.push({ id: id, type: type });
      }
    }
    if (!model.meta.agents.length) model.meta.agents.push({ id: 'v1', type: 'person' });
    const person = model.meta.agents.filter((a) => a.type === 'person')[0] || model.meta.agents[0];
    model.meta.mainAgent = person.id;

    // 2) iTunes 罗马音（音译行，按 itunes:key 关联）
    const romanMap = new Map();
    if (head) {
      for (const el of descendants(head, 'text')) {
        const forKey = attr(el, 'for', NS.itunes) || attr(el, 'for');
        if (!forKey) continue;
        const entries = [];
        const spans = descendants(el, 'span');
        if (spans.length) {
          for (const sp of spans) {
            const t = (sp.textContent || '').trim();
            const b = timeAttr(sp, 'begin');
            const e = timeAttr(sp, 'end');
            if (t) entries.push({ text: t, start: b, end: e });
          }
        } else {
          const t = (el.textContent || '').trim();
          if (t) entries.push({ text: t, start: null, end: null });
        }
        if (entries.length) romanMap.set(forKey, entries);
      }
    }

    // 3) 逐行
    const body = descendants(root, 'body')[0];
    if (!body) {
      model.warnings.push('缺少 <body>');
      return model;
    }

    const pNodes = descendants(body, 'p');
    let keyIndex = 0;
    for (const p of pNodes) {
      keyIndex += 1;
      let start = timeAttr(p, 'begin');
      let end = timeAttr(p, 'end');
      if (start === null) {
        model.warnings.push(`第 ${keyIndex} 行缺少 begin，已跳过`);
        continue;
      }
      if (end === null) end = start;

      const key = attr(p, 'itunes:key', NS.itunes) || attr(p, 'key') || ('L' + keyIndex);
      const agent = attr(p, 'ttm:agent', NS.ttm) || attr(p, 'agent', NS.ttm) || model.meta.mainAgent;
      const line = createLine({
        key: key,
        start: start,
        end: end,
        agent: agent,
        duet: agent !== model.meta.mainAgent,
        bg: false
      });

      const bgNodes = [];
      readParagraphChildren(p, line, bgNodes, start, end, model);

      if (!line.syllables.length && !line.translation) continue;
      if (!line.syllables.length) {
        // 只有翻译没有原文：仍然保留为空原文行，避免丢信息
        line.syllables.push(createSyllable('', start, end));
      }
      attachRoman(line, romanMap);
      model.lines.push(line);

      for (const bg of bgNodes) {
        attachRoman(bg, romanMap);
        bg.parent = line.id;
        model.lines.push(bg);
      }
    }

    if (!model.lines.length) model.warnings.push('未解析到任何歌词行');
    return model;
  }

  /**
   * 读取一个 <p>（或 x-bg span）下的内容。
   * @param {Element} node
   * @param {object} line 目标行
   * @param {Array} bgNodes 收集到的背景行
   */
  function readParagraphChildren(node, line, bgNodes, lineStart, lineEnd, model) {
    const walk = (parent, targetLine, isBgContext) => {
      for (let i = 0; i < parent.childNodes.length; i++) {
        const child = parent.childNodes[i];
        if (child.nodeType === 3) {
          const t = child.nodeValue;
          // 纯空白：只吸收真实词间空格（单空格），忽略换行/缩进——否则
          // 重新解析自己 pretty 过的 XML 会把换行粘进上一个字里。
          if (t && !t.trim()) {
            if (t.length === 1 && targetLine.syllables.length) {
              targetLine.syllables[targetLine.syllables.length - 1].text += t;
            }
            continue;
          }
          if (t && t.trim()) {
            if (!targetLine.syllables.length || targetLine.syllables[targetLine.syllables.length - 1].text.slice(-1) === ' ') {
              // 文本节点：整体作为一个字，时间取行时间
            }
            targetLine.syllables.push(createSyllable(t, lineStart, lineEnd));
          }
          continue;
        }
        if (child.nodeType !== 1) continue;
        const tag = localName(child);
        const role = attr(child, 'ttm:role', NS.ttm) || attr(child, 'role', NS.ttm) || '';

        if (role === 'x-translation' || role === 'translation') {
          const t = (child.textContent || '').trim();
          if (t && !targetLine.translation) {
            targetLine.translation = t;
            targetLine.translationLang = attr(child, 'xml:lang', NS.xml) || attr(child, 'lang', NS.xml) || '';
          }
          continue;
        }
        if (role === 'x-roman' || role === 'romanization') {
          const t = (child.textContent || '').trim();
          if (t && !targetLine.romanization) targetLine.romanization = t;
          continue;
        }
        if (role === 'x-bg' || role === 'bg') {
          if (isBgContext) {
            // 背景行里再套背景：按普通内容处理，避免递归失控
            walk(child, targetLine, true);
            continue;
          }
          const bgLine = createLine({
            start: timeAttr(child, 'begin') !== null ? timeAttr(child, 'begin') : lineStart,
            end: timeAttr(child, 'end') !== null ? timeAttr(child, 'end') : lineEnd,
            agent: targetLine.agent,
            duet: targetLine.duet,
            bg: true
          });
          walk(child, bgLine, true);
          if (bgLine.syllables.length || bgLine.translation) bgNodes.push(bgLine);
          continue;
        }
        if (tag === 'br') {
          // 规范里没有 br；遇到就当作空格
          if (targetLine.syllables.length) targetLine.syllables[targetLine.syllables.length - 1].text += ' ';
          continue;
        }
        // 普通 span / ruby：有 begin/end 视为字，没有就继续下钻
        const b = timeAttr(child, 'begin');
        const e = timeAttr(child, 'end');
        if (b !== null && e !== null) {
          const text = (child.textContent || '');
          targetLine.syllables.push(createSyllable(text, b, e));
        } else if (tag === 'span' || tag === 'ruby') {
          walk(child, targetLine, isBgContext);
        } else {
          const text = (child.textContent || '').trim();
          if (text) targetLine.syllables.push(createSyllable(text, lineStart, lineEnd));
        }
      }
    };
    walk(node, line, false);
  }

  function attachRoman(line, romanMap) {
    const entries = romanMap.get(line.key);
    if (!entries || !entries.length) return;
    const unused = entries.slice();
    for (const syl of line.syllables) {
      if (syl.roman) continue;
      let idx = unused.findIndex((r) => r.start !== null && r.end !== null &&
        Math.abs(r.start - syl.start) < 0.002 && Math.abs(r.end - syl.end) < 0.002);
      if (idx < 0 && line.syllables.length === entries.length) idx = line.syllables.indexOf(syl);
      if (idx >= 0) {
        syl.roman = unused[idx].text;
        unused.splice(idx, 1);
      }
    }
    if (!line.romanization && line.syllables.length && line.syllables.every((s) => s.roman)) {
      line.romanization = line.syllables.map((s) => s.roman).join(' ');
    }
  }

  /* ═══════════════════════════════════════════════════════════
     序列化
  ═══════════════════════════════════════════════════════════ */

  /**
   * @param {object} model
   * @param {object} [opts] {pretty:boolean}
   * @returns {string}
   */
  function serialize(model, opts) {
    const o = opts || {};
    const doc = document.implementation.createDocument(NS.tt, 'tt', null);
    const root = doc.documentElement;
    root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns', NS.tt);
    root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:ttm', NS.ttm);
    root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:amll', NS.amll);
    root.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns:itunes', NS.itunes);
    root.setAttributeNS(NS.itunes, 'itunes:timing', 'Word');
    if (model.meta.lang) root.setAttributeNS(NS.xml, 'xml:lang', model.meta.lang);

    const head = doc.createElementNS(NS.tt, 'head');
    root.appendChild(head);

    const metadata = doc.createElementNS(NS.tt, 'metadata');
    head.appendChild(metadata);

    const agents = (model.meta.agents && model.meta.agents.length)
      ? model.meta.agents
      : [{ id: 'v1', type: 'person' }];
    for (const a of agents) {
      const el = doc.createElementNS(NS.ttm, 'ttm:agent');
      el.setAttributeNS(NS.ttm, 'ttm:type', a.type || 'person');
      el.setAttributeNS(NS.xml, 'xml:id', a.id);
      metadata.appendChild(el);
    }

    // 元数据
    const extras = (model.meta.extra || []).filter((m) => {
      return !(m.key === 'musicName' && m.value === model.meta.title);
    });
    const metaPairs = extras.slice();
    if (model.meta.title) metaPairs.unshift({ key: 'musicName', value: model.meta.title });
    for (const a of model.meta.artists || []) metaPairs.push({ key: 'artists', value: a });
    for (const a of model.meta.albums || []) metaPairs.push({ key: 'album', value: a });
    const seenMeta = new Set();
    for (const m of metaPairs) {
      const sig = m.key + '\u0000' + m.value;
      if (seenMeta.has(sig)) continue;
      seenMeta.add(sig);
      const el = doc.createElementNS(NS.amll, 'amll:meta');
      el.setAttribute('key', m.key);
      el.setAttribute('value', m.value);
      metadata.appendChild(el);
    }

    // 罗马音（逐字音译）
    const mainLines = (model.lines || []).filter((l) => !l.bg);
    const romanGroups = [];
    for (const line of mainLines) {
      const romanSyls = line.syllables.filter((s) => s.roman && s.roman.trim());
      if (romanSyls.length) romanGroups.push({ line: line, syls: romanSyls });
    }
    if (romanGroups.length) {
      const itunesMeta = doc.createElementNS(NS.itunes, 'iTunesMetadata');
      const transliterations = doc.createElementNS(NS.itunes, 'transliterations');
      for (const g of romanGroups) {
        const transliteration = doc.createElementNS(NS.itunes, 'transliteration');
        const textEl = doc.createElementNS(NS.itunes, 'text');
        textEl.setAttributeNS(NS.itunes, 'itunes:for', g.line.key);
        textEl.setAttribute('for', g.line.key);
        for (const syl of g.syls) {
          const sp = doc.createElementNS(NS.itunes, 'span');
          sp.setAttribute('begin', formatTime(syl.start));
          sp.setAttribute('end', formatTime(syl.end));
          sp.textContent = syl.roman;
          textEl.appendChild(sp);
        }
        transliteration.appendChild(textEl);
        transliterations.appendChild(transliteration);
      }
      itunesMeta.appendChild(transliterations);
      metadata.appendChild(itunesMeta);
    }

    const body = doc.createElementNS(NS.tt, 'body');
    root.appendChild(body);
    const div = doc.createElementNS(NS.tt, 'div');
    body.appendChild(div);

    const bgByParent = new Map();
    for (const l of model.lines || []) {
      if (l.bg && l.parent) {
        if (!bgByParent.has(l.parent)) bgByParent.set(l.parent, []);
        bgByParent.get(l.parent).push(l);
      }
    }

    const sorted = mainLines.slice().sort((a, b) => (a.start || 0) - (b.start || 0));
    const all = sorted.length ? sorted : [];
    if (all.length) {
      div.setAttribute('begin', formatTime(all[0].start));
      const lastEnd = all.reduce((max, l) => Math.max(max, l.end || 0), 0);
      div.setAttribute('end', formatTime(lastEnd));
    }

    for (const line of all) {
      const p = doc.createElementNS(NS.tt, 'p');
      p.setAttribute('begin', formatTime(line.start));
      p.setAttribute('end', formatTime(line.end));
      p.setAttribute('itunes:key', line.key || 'L' + (all.indexOf(line) + 1));
      p.setAttributeNS(NS.ttm, 'ttm:agent', line.agent || model.meta.mainAgent);

      for (const syl of line.syllables) {
        if (!syl.text) continue;
        const sp = doc.createElementNS(NS.tt, 'span');
        sp.setAttribute('begin', formatTime(syl.start));
        sp.setAttribute('end', formatTime(syl.end));
        sp.textContent = syl.text;
        p.appendChild(sp);
      }
      if (line.translation) {
        const sp = doc.createElementNS(NS.tt, 'span');
        sp.setAttributeNS(NS.ttm, 'ttm:role', 'x-translation');
        if (line.translationLang) sp.setAttributeNS(NS.xml, 'xml:lang', line.translationLang);
        sp.textContent = line.translation;
        p.appendChild(sp);
      }
      if (line.romanization && !line.syllables.some((s) => s.roman)) {
        const sp = doc.createElementNS(NS.tt, 'span');
        sp.setAttributeNS(NS.ttm, 'ttm:role', 'x-roman');
        sp.textContent = line.romanization;
        p.appendChild(sp);
      }
      const bgs = bgByParent.get(line.id) || [];
      for (const bg of bgs) {
        const wrap = doc.createElementNS(NS.tt, 'span');
        wrap.setAttributeNS(NS.ttm, 'ttm:role', 'x-bg');
        wrap.setAttribute('begin', formatTime(bg.start));
        wrap.setAttribute('end', formatTime(bg.end));
        const inner = bg.syllables.filter((s) => s.text);
        if (inner.length) {
          for (const syl of inner) {
            const sp = doc.createElementNS(NS.tt, 'span');
            sp.setAttribute('begin', formatTime(syl.start));
            sp.setAttribute('end', formatTime(syl.end));
            sp.textContent = syl.text;
            wrap.appendChild(sp);
          }
        } else if (bg.translation) {
          wrap.textContent = bg.translation;
        }
        p.appendChild(wrap);
      }
      div.appendChild(p);
    }

    let xml = new XMLSerializer().serializeToString(doc);
    if (o.pretty !== false) xml = prettyXml(xml);
    return xml;
  }

  function prettyXml(xml) {
    // 只在标签之间换行，不动文本内容
    try {
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) return xml;
      const pad = (n) => '  '.repeat(n);
      const write = (node, depth, out) => {
        if (node.nodeType === 3) {
          const t = node.nodeValue;
          if (t.trim()) out.push(pad(depth) + t.trim());
          return;
        }
        if (node.nodeType !== 1) return;
        const attrs = Array.from(node.attributes).map((a) => ` ${a.name}="${escapeAttr(a.value)}"`).join('');
        const local = node.localName || node.nodeName.replace(/^.*:/, '');
        if (local === 'p') {
          // 行内结构（字 span / 翻译 / 背景）保持单行，避免把排版空白写进歌词
          out.push(pad(depth) + new XMLSerializer().serializeToString(node));
          return;
        }
        const kids = Array.from(node.childNodes).filter((c) => c.nodeType === 1 || (c.nodeType === 3 && c.nodeValue.trim()));
        if (!kids.length) { out.push(`${pad(depth)}<${node.nodeName}${attrs}/>`); return; }
        if (kids.length === 1 && kids[0].nodeType === 3) {
          out.push(`${pad(depth)}<${node.nodeName}${attrs}>${escapeText(kids[0].nodeValue)}</${node.nodeName}>`);
          return;
        }
        out.push(`${pad(depth)}<${node.nodeName}${attrs}>`);
        for (const k of kids) write(k, depth + 1, out);
        out.push(`${pad(depth)}</${node.nodeName}>`);
      };
      const out = [];
      out.push('<?xml version="1.0" encoding="UTF-8"?>');
      write(doc.documentElement, 0, out);
      return out.join('\n');
    } catch (e) {
      return xml;
    }
  }

  function escapeText(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escapeAttr(s) {
    return escapeText(s).replace(/"/g, '&quot;');
  }

  /* ═══════════════════════════════════════════════════════════
     重排 / 统计 / 校验
  ═══════════════════════════════════════════════════════════ */

  /** 行时间由首末字推导；背景行跟随主行 */
  function reflow(model) {
    const mainLines = model.lines.filter((l) => !l.bg);
    for (const line of mainLines) {
      const syls = line.syllables.filter((s) => s.text !== undefined);
      if (syls.length) {
        line.start = Math.min.apply(null, syls.map((s) => s.start));
        line.end = Math.max.apply(null, syls.map((s) => s.end));
      }
      if (line.end < line.start) line.end = line.start;
    }
    // 排序：主行按时间，背景行紧跟主行
    const byId = new Map(model.lines.map((l) => [l.id, l]));
    const ordered = [];
    const sorted = mainLines.slice().sort((a, b) => a.start - b.start);
    for (const l of sorted) {
      ordered.push(l);
      const bgs = model.lines.filter((x) => x.bg && x.parent === l.id);
      bgs.sort((a, b) => a.start - b.start);
      for (const b of bgs) ordered.push(b);
    }
    // 没有 parent 的背景行（异常数据）兜底追加
    for (const l of model.lines) {
      if (l.bg && !ordered.includes(l) && !byId.get(l.parent)) ordered.push(l);
    }
    model.lines = ordered;
    return model;
  }

  function stats(model) {
    const main = model.lines.filter((l) => !l.bg);
    const bg = model.lines.length - main.length;
    const chars = main.reduce((n, l) => n + l.syllables.filter((s) => s.text).length, 0);
    const trans = main.filter((l) => l.translation).length;
    return {
      lines: main.length,
      bgLines: bg,
      chars: chars,
      translations: trans,
      duet: main.filter((l) => l.duet).length,
      duration: main.length ? Math.max.apply(null, main.map((l) => l.end || 0)) : 0
    };
  }

  /**
   * 校验，返回 [{level:'error'|'warn', msg, lineId}]
   */
  function validate(model) {
    const issues = [];
    const main = model.lines.filter((l) => !l.bg);
    if (!main.length) issues.push({ level: 'error', msg: '没有任何歌词行' });
    for (const l of model.lines) {
      if (!l.syllables.length) issues.push({ level: 'warn', msg: `「${lineText(l) || '空行'}」没有歌词文字`, lineId: l.id });
      for (const s of l.syllables) {
        if (s.start > s.end && s.text) {
          issues.push({ level: 'error', msg: `「${s.text}」开始时间晚于结束时间`, lineId: l.id });
        }
      }
      if (l.end < l.start) issues.push({ level: 'error', msg: '行结束时间早于开始时间', lineId: l.id });
    }
    const sorted = main.slice().sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start < sorted[i - 1].end - 0.001) {
        issues.push({ level: 'warn', msg: `行 ${i} 与上一行时间重叠`, lineId: sorted[i].id });
      }
    }
    return issues;
  }

  function lineText(line) {
    return (line.syllables || []).map((s) => s.text || '').join('');
  }

  /** 导出为普通 LRC（行级） */
  function toLrc(model, withTranslation) {
    const out = [];
    const main = model.lines.filter((l) => !l.bg).sort((a, b) => a.start - b.start);
    for (const l of main) {
      const t = lineText(l);
      if (!t && !l.translation) continue;
      const mm = String(Math.floor(l.start / 60)).padStart(2, '0');
      const ss = String(Math.floor(l.start % 60)).padStart(2, '0');
      const ms = String(Math.round((l.start % 1) * 100)).padStart(2, '0');
      out.push(`[${mm}:${ss}.${ms}]${t}`);
      if (withTranslation && l.translation) out.push(`[${mm}:${ss}.${ms}]${l.translation}`);
    }
    return out.join('\n');
  }

  return {
    NS: NS,
    nextId: nextId,
    parseTime: parseTime,
    formatTime: formatTime,
    formatClock: formatClock,
    detectFormat: detectFormat,
    parse: parse,
    serialize: serialize,
    createModel: createModel,
    createLine: createLine,
    createSyllable: createSyllable,
    reflow: reflow,
    stats: stats,
    validate: validate,
    lineText: lineText,
    toLrc: toLrc
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = TtmlCore;
