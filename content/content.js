/* 鲸译 · 沉浸式翻译 —— 内容脚本 · © 2026 理蛋 · MIT License
 * 负责：把页面切成段落、注入双语译文、划词翻译气泡、悬浮控制球。
 */
(() => {
  'use strict';

  if (window.__whaleTranslateLoaded) return;
  window.__whaleTranslateLoaded = true;

  /* ------------------------------------------------------------------ */
  /* 常量与状态                                                           */
  /* ------------------------------------------------------------------ */

  const HOST_ID = 'wt-ui-host';
  const T_CLASS = 'wt-translation';
  const O_CLASS = 'wt-orig';

  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CODE', 'PRE', 'TEXTAREA',
    'INPUT', 'SELECT', 'OPTION', 'SVG', 'IFRAME', 'CANVAS', 'VIDEO', 'AUDIO',
    'KBD', 'SAMP', 'VAR', 'OBJECT', 'EMBED', 'BUTTON', 'METER', 'PROGRESS'
  ]);

  const LOCAL_DEFAULTS = {
    engine: 'tencent',
    targetLang: 'zh-CN',
    sourceLang: 'auto',
    displayMode: 'replace',
    fontSize: 0.95,
    textColor: '',
    textStyle: 'plain',
    autoTranslate: false,
    translateDynamic: true,
    floatingBall: true,
    selectionTranslate: true,
    concurrency: 3,
    siteRules: { always: [], never: [] }
  };

  const ENGINE_LABEL = { tencent: '腾讯', google: 'Google', deepl: 'DeepL', openai: 'AI' };

  let settings = null;
  let active = false;
  let busy = false;
  let runId = 0;
  let translatedEls = new WeakSet();
  const textReplacements = new Map();
  let observer = null;
  let dynTimer = null;
  let ui = null;
  let pendingSelection = null;
  let suppressSelBtnUntil = 0;
  let bubbleSeq = 0;
  let progressSeq = 0;
  let toastTimer = null;
  let menuOpen = false;
  let dragState = null;

  /* ------------------------------------------------------------------ */
  /* 小工具                                                               */
  /* ------------------------------------------------------------------ */

  function truncate(text, max) {
    const value = String(text == null ? '' : text);
    return value.length > max ? value.slice(0, max) + '…' : value;
  }

  function pathHasHost(event) {
    if (!event || typeof event.composedPath !== 'function') return false;
    try {
      return event.composedPath().some((node) => node && node.id === HOST_ID);
    } catch (_) {
      return false;
    }
  }

  function isEditableTarget(el) {
    if (!el || typeof el.closest !== 'function') return false;
    if (el.closest('input, textarea, select')) return true;
    const editable = el.closest('[contenteditable]');
    if (editable && editable.getAttribute('contenteditable') !== 'false') return true;
    return false;
  }

  function hasTranslations() {
    return !!document.querySelector('.' + T_CLASS + ', [data-wt-replaced]');
  }

  /* ------------------------------------------------------------------ */
  /* 设置                                                                 */
  /* ------------------------------------------------------------------ */

  async function loadSettings() {
    try {
      const stored = (await chrome.storage.sync.get(null)) || {};
      /* v1.0.1：默认显示方式改为「仅译文」，老设置一次性迁移过来 */
      if (stored.displayModeVersion !== 2) {
        stored.displayMode = 'replace';
        stored.displayModeVersion = 2;
        try {
          await chrome.storage.sync.set({ displayMode: 'replace', displayModeVersion: 2 });
        } catch (_) {}
      }
      settings = Object.assign({}, LOCAL_DEFAULTS, stored);
      settings.siteRules = Object.assign(
        {},
        LOCAL_DEFAULTS.siteRules,
        (stored && stored.siteRules) || {}
      );
      if (!Array.isArray(settings.siteRules.always)) settings.siteRules.always = [];
      if (!Array.isArray(settings.siteRules.never)) settings.siteRules.never = [];
      settings.fontSize = Number(settings.fontSize) || LOCAL_DEFAULTS.fontSize;
      settings.concurrency = Math.max(1, Math.min(6, Number(settings.concurrency) || 3));
    } catch (_) {
      settings = Object.assign({}, LOCAL_DEFAULTS, {
        siteRules: { always: [], never: [] }
      });
    }
  }

  function matchSiteRules(list) {
    const host = String(location.hostname || '').toLowerCase();
    if (!host) return false;
    return (list || []).some((raw) => {
      let rule = String(raw || '').trim().toLowerCase();
      if (!rule) return false;
      rule = rule.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (rule.startsWith('*.')) rule = rule.slice(2);
      if (!rule) return false;
      return host === rule || host.endsWith('.' + rule);
    });
  }

  function siteAllowed() {
    return !matchSiteRules(settings && settings.siteRules ? settings.siteRules.never : []);
  }

  function shouldAutoTranslate() {
    if (!settings) return false;
    if (matchSiteRules(settings.siteRules ? settings.siteRules.always : [])) return true;
    return !!settings.autoTranslate;
  }

  /* ------------------------------------------------------------------ */
  /* 页面结构分析                                                         */
  /* ------------------------------------------------------------------ */

  function isSkippedLite(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.isContentEditable) return true;
    if (el.classList && (el.classList.contains(T_CLASS) || el.classList.contains(O_CLASS))) return true;
    return false;
  }

  function isBlock(el) {
    const display = getComputedStyle(el).display;
    if (!display) return false;
    if (display === 'block' || display === 'flow-root' || display === 'list-item') return true;
    if (display === 'table-cell' || display === 'table-caption' || display === 'table-row') return true;
    if (display === 'flex' || display === 'grid') return true;
    return false;
  }

  function closestBlock(el) {
    let cur = el;
    while (cur && cur !== document.body) {
      if (isBlock(cur)) return cur;
      cur = cur.parentElement;
    }
    return document.body;
  }

  function gatherText(block) {
    const parts = [];
    const walk = (node) => {
      const children = node.childNodes;
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.nodeType === 3) {
          const value = child.nodeValue;
          if (value && value.trim()) parts.push(value.replace(/\s+/g, ' '));
        } else if (child.nodeType === 1) {
          if (isSkippedLite(child)) continue;
          if (child !== block && isBlock(child)) continue;
          walk(child);
        }
      }
    };
    walk(block);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') {
      try {
        return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
      } catch (_) {
        /* 旧版本参数不兼容时退回下方逻辑 */
      }
    }
    return el.getClientRects().length > 0;
  }

  function isTargetLanguage(text) {
    const target = String((settings && settings.targetLang) || 'zh-CN');
    const cjk = (text.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g) || []).length;
    const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
    const hangul = (text.match(/[\uac00-\ud7af]/g) || []).length;
    const latin = (text.match(/[A-Za-z]/g) || []).length;
    const total = cjk + kana + hangul + latin;
    if (!total) return false;
    if (target.indexOf('zh') === 0) return (cjk + kana * 0.15) / total > 0.55;
    if (target === 'ja') return kana > 0 && (kana + cjk) / total > 0.5;
    if (target === 'ko') return hangul / total > 0.5;
    if (target === 'en') return latin / total > 0.95;
    return false;
  }

  function isTranslatable(text) {
    if (!text) return false;
    const trimmed = text.trim();
    if (trimmed.length < 2) return false;
    if (trimmed.length > 8000) return false;
    if (!/[\p{L}]/u.test(trimmed)) return false;
    if (isTargetLanguage(trimmed)) return false;
    return true;
  }

  function acceptTextNode(node) {
    const value = node.nodeValue;
    if (!value || !value.trim()) return false;
    const parent = node.parentElement;
    if (!parent) return false;
    if (isSkippedLite(parent)) return false;
    if (parent.closest('.' + T_CLASS + ', .' + O_CLASS)) return false;
    return true;
  }

  function collectUnits(root) {
    const units = [];
    if (!root) return units;
    const seen = new Set();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return acceptTextNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const block = closestBlock(node.parentElement);
      if (!block || seen.has(block)) continue;
      seen.add(block);
      if (translatedEls.has(block)) continue;
      if (block.querySelector(':scope > .' + T_CLASS)) {
        translatedEls.add(block);
        continue;
      }
      if (!isVisible(block)) continue;
      const text = gatherText(block);
      if (!isTranslatable(text)) continue;
      units.push({ el: block, text });
    }
    return units;
  }

  /* ------------------------------------------------------------------ */
  /* 翻译                                                                 */
  /* ------------------------------------------------------------------ */

  function sendTranslate(texts) {
    const list = Array.isArray(texts) ? texts : [texts];
    return chrome.runtime
      .sendMessage({
        type: 'translate',
        texts: list,
        engine: settings.engine,
        from: settings.sourceLang,
        to: settings.targetLang
      })
      .catch((err) => ({
        ok: false,
        error: '无法连接扩展后台：' + ((err && err.message) || err) + '（可刷新页面重试）'
      }));
  }

  function applyTranslationStyle(node) {
    node.style.setProperty('font-size', (Number(settings.fontSize) || 0.95) + 'em', 'important');
    if (settings.textColor) {
      node.style.setProperty('color', settings.textColor, 'important');
    }
    node.setAttribute('data-wt-style', settings.textStyle || 'plain');
  }

  function placeTranslation(el, node) {
    const display = getComputedStyle(el).display;
    const asSibling =
      display === 'flex' || display === 'inline-flex' ||
      display === 'grid' || display === 'inline-grid' ||
      display === 'table' || display === 'table-row' || display === 'table-row-group';
    if (asSibling) {
      el.insertAdjacentElement('afterend', node);
      node.classList.add('wt-after');
      const parent = el.parentElement;
      if (parent) {
        const pd = getComputedStyle(parent).display;
        if (pd.indexOf('flex') !== -1 || pd.indexOf('grid') !== -1) {
          node.classList.add('wt-flex-item');
        }
      }
    } else {
      el.appendChild(node);
    }
  }

  /* 替换模式：直接改写文本节点，保留元素结构与排版 */
  function isTinyElement(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    if (getComputedStyle(el).display === 'contents') return false;
    const rect = el.getBoundingClientRect();
    return rect.width < 2 && rect.height < 2;
  }

  function replaceUnitText(el, text) {
    const nodes = [];
    const walk = (node) => {
      for (let i = 0; i < node.childNodes.length; i++) {
        const child = node.childNodes[i];
        if (child.nodeType === 3) {
          if (!child.nodeValue || !child.nodeValue.trim()) continue;
          const parent = child.parentElement;
          if (!parent || !isVisible(parent) || isTinyElement(parent)) continue;
          nodes.push(child);
        } else if (child.nodeType === 1) {
          if (isSkippedLite(child)) continue;
          if (child.classList.contains(T_CLASS)) continue;
          if (child !== el && isBlock(child)) continue;
          walk(child);
        }
      }
    };
    walk(el);
    if (nodes.length === 0) return false;

    const records = nodes.map((node) => ({ node, original: node.nodeValue }));
    const weights = nodes.map((node) => Math.max(1, node.nodeValue.trim().length));
    const total = weights.reduce((sum, value) => sum + value, 0);

    let offset = 0;
    nodes.forEach((node, index) => {
      let chunk;
      if (index === nodes.length - 1) {
        chunk = text.slice(offset);
      } else {
        const share = Math.max(1, Math.round((text.length * weights[index]) / total));
        chunk = text.slice(offset, offset + share);
        offset += share;
      }
      node.nodeValue = chunk;
    });

    textReplacements.set(el, records);
    el.setAttribute('data-wt-replaced', '1');
    return true;
  }

  function chooseMode(el, originalText) {
    if (settings.displayMode === 'replace') return 'replace';
    /* 双语模式下，按钮、导航等控件插入块级译文会撑乱排版，直接替换成中文 */
    if (!originalText || originalText.length > 24) return 'block';
    const display = getComputedStyle(el).display;
    if (display.indexOf('flex') !== -1 || display.indexOf('grid') !== -1) return 'replace';
    if (el.closest('a, button, summary, label, nav, header, [role="button"], [role="navigation"]')) {
      return 'replace';
    }
    return 'block';
  }

  function injectTranslation(el, text, originalText) {
    if (!el || !el.isConnected) return;
    if (translatedEls.has(el)) return;
    if (el.querySelector(':scope > .' + T_CLASS)) return;

    if (chooseMode(el, originalText) === 'replace') {
      if (replaceUnitText(el, text)) translatedEls.add(el);
      return;
    }

    const node = document.createElement('span');
    node.className = T_CLASS;
    node.textContent = text;
    applyTranslationStyle(node);
    placeTranslation(el, node);
    translatedEls.add(el);
  }

  function injectError(el, originalText, message) {
    if (!el || !el.isConnected) return;
    if (el.querySelector(':scope > .' + T_CLASS)) return;

    /* 替换模式不破坏原文，只做标记；重新翻译时会再次尝试 */
    if (chooseMode(el, originalText) === 'replace') {
      el.setAttribute('data-wt-error', truncate(message, 120));
      if (!el.title) el.title = '鲸译翻译失败：' + message;
      return;
    }

    const node = document.createElement('span');
    node.className = T_CLASS + ' wt-error';
    node.textContent = '⚠ 翻译失败：' + truncate(message, 70) + '（点击重试）';
    node.title = String(message || '');
    applyTranslationStyle(node);

    node.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (node.dataset.retrying === '1') return;
      node.dataset.retrying = '1';
      node.textContent = '翻译中…';
      const res = await sendTranslate(originalText);
      if (res && res.ok && res.results && res.results[0]) {
        node.textContent = res.results[0];
        node.classList.remove('wt-error');
        node.title = '';
        node.style.removeProperty('cursor');
        delete node.dataset.retrying;
      } else {
        node.textContent = '⚠ 翻译失败：' + truncate((res && res.error) || '未知错误', 70) + '（点击重试）';
        delete node.dataset.retrying;
      }
    });

    placeTranslation(el, node);
    translatedEls.add(el);
  }

  function injectError(el, originalText, message) {
    if (!el || !el.isConnected) return;
    if (el.querySelector(':scope > .' + T_CLASS)) return;
    const node = document.createElement('span');
    node.className = T_CLASS + ' wt-error';
    node.textContent = '⚠ 翻译失败：' + truncate(message, 70) + '（点击重试）';
    node.title = String(message || '');
    applyTranslationStyle(node);

    node.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (node.dataset.retrying === '1') return;
      node.dataset.retrying = '1';
      node.textContent = '翻译中…';
      const res = await sendTranslate(originalText);
      if (res && res.ok && res.results && res.results[0]) {
        node.textContent = res.results[0];
        node.classList.remove('wt-error');
        node.title = '';
        node.style.removeProperty('cursor');
        delete node.dataset.retrying;
      } else {
        node.textContent = '⚠ 翻译失败：' + truncate((res && res.error) || '未知错误', 70) + '（点击重试）';
        delete node.dataset.retrying;
      }
    });

    placeTranslation(el, node);
    translatedEls.add(el);
  }

  async function translateUnits(units, options) {
    if (busy || !units || units.length === 0) return;
    const silent = !!(options && options.silent);
    busy = true;
    const myRun = ++runId;
    const total = units.length;
    let done = 0;
    let failed = 0;

    if (!silent) {
      showProgress(0, total);
    }

    const queue = units.slice();
    const batchSize = settings.engine === 'tencent' ? 8 : 1;
    const worker = async () => {
      while (queue.length > 0) {
        if (myRun !== runId) return;

        const batch = [];
        let chars = 0;
        while (queue.length > 0 && batch.length < batchSize) {
          const next = queue[0];
          if (batch.length > 0 && chars + next.text.length > 5000) break;
          batch.push(queue.shift());
          chars += next.text.length;
        }

        const live = batch.filter((unit) => unit.el.isConnected);
        if (live.length > 0) {
          try {
            const res = await sendTranslate(live.map((unit) => unit.text));
            if (myRun !== runId) return;
            if (!res || !res.ok) throw new Error((res && res.error) || '翻译失败');
            const list = res.results || [];
            live.forEach((unit, index) => {
              const output = list[index];
              if (!output || !String(output).trim()) {
                failed++;
                injectError(unit.el, unit.text, '译文为空');
              } else {
                injectTranslation(unit.el, String(output).trim(), unit.text);
                translatedEls.add(unit.el);
              }
            });
          } catch (err) {
            if (myRun !== runId) return;
            failed += live.length;
            live.forEach((unit) => injectError(unit.el, unit.text, (err && err.message) || '翻译失败'));
          }
        }

        done += batch.length;
        if (!silent) updateProgress(done, total);
      }
    };

    const workers = Math.max(1, Math.min(6, Number(settings.concurrency) || 3));
    await Promise.all(Array.from({ length: workers }, () => worker()));

    if (myRun !== runId) return;
    busy = false;
    if (!silent) finishProgress(failed);
    updateBall();
  }

  async function translatePage() {
    if (!settings) return;
    if (busy) {
      toast('正在翻译中，请稍候…');
      return;
    }
    const units = collectUnits(document.body);
    if (units.length === 0) {
      toast(hasTranslations() ? '这一页已经翻译过了' : '没有找到可翻译的文本');
      return;
    }
    active = true;
    updateBall();
    await translateUnits(units);
  }

  function restoreTextReplacements() {
    for (const records of textReplacements.values()) {
      records.forEach((record) => {
        try {
          record.node.nodeValue = record.original;
        } catch (_) {}
      });
    }
    textReplacements.clear();
  }

  function restorePage() {
    runId++;
    busy = false;
    active = false;
    restoreTextReplacements();
    document.querySelectorAll('.' + T_CLASS).forEach((node) => node.remove());
    document.querySelectorAll('[data-wt-replaced]').forEach((el) => el.removeAttribute('data-wt-replaced'));
    document.querySelectorAll('[data-wt-error]').forEach((el) => el.removeAttribute('data-wt-error'));
    document.querySelectorAll('[data-wt-mode]').forEach((el) => el.removeAttribute('data-wt-mode'));
    translatedEls = new WeakSet();
    hideProgress();
    updateBall();
  }

  function applyStyleToExisting() {
    document.querySelectorAll('.' + T_CLASS).forEach((node) => {
      node.style.setProperty('font-size', (Number(settings.fontSize) || 0.95) + 'em', 'important');
      if (settings.textColor) {
        node.style.setProperty('color', settings.textColor, 'important');
      } else {
        node.style.removeProperty('color');
      }
      node.setAttribute('data-wt-style', settings.textStyle || 'plain');
    });
  }

  /* ------------------------------------------------------------------ */
  /* 动态内容                                                             */
  /* ------------------------------------------------------------------ */

  function isOurNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.id === HOST_ID) return true;
    return node.classList.contains(T_CLASS) || node.classList.contains(O_CLASS) || node.classList.contains('wt-after');
  }

  function scheduleDynamic(mutations) {
    if (!active || busy || !settings || !settings.translateDynamic) return;
    const roots = [];
    for (const mutation of mutations) {
      if (!mutation.addedNodes || mutation.addedNodes.length === 0) continue;
      for (const node of mutation.addedNodes) {
        if (node.nodeType === 1 && !isOurNode(node)) roots.push(node);
      }
    }
    if (roots.length === 0) return;

    clearTimeout(dynTimer);
    dynTimer = setTimeout(() => {
      if (!active || busy) return;
      const units = [];
      const seen = new Set();
      for (const root of roots) {
        if (!root.isConnected) continue;
        for (const unit of collectUnits(root)) {
          if (seen.has(unit.el)) continue;
          seen.add(unit.el);
          units.push(unit);
        }
      }
      if (units.length > 0) translateUnits(units, { silent: true });
    }, 900);
  }

  /* ------------------------------------------------------------------ */
  /* UI 样式与结构                                                        */
  /* ------------------------------------------------------------------ */

  const UI_CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button {
      font-family: inherit;
      color: inherit;
      border: 0;
      background: none;
      cursor: pointer;
      padding: 0;
      margin: 0;
    }

    .wt-progress {
      position: fixed;
      top: 14px;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 7px 10px 7px 12px;
      border-radius: 999px;
      background: rgba(16, 34, 75, 0.93);
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 12px;
      font-weight: 500;
      line-height: 1.2;
      letter-spacing: 0.2px;
      box-shadow: 0 8px 24px rgba(8, 20, 48, 0.28);
      pointer-events: auto;
      z-index: 10;
    }
    .wt-spinner {
      width: 13px;
      height: 13px;
      border-radius: 50%;
      border: 2px solid rgba(255, 255, 255, 0.28);
      border-top-color: #8ab6ff;
      animation: wt-spin 0.8s linear infinite;
      flex: none;
    }
    @keyframes wt-spin { to { transform: rotate(360deg); } }
    .wt-mini-btn {
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.14);
      color: #dbe6ff;
      font-size: 11px;
      line-height: 1.4;
    }
    .wt-mini-btn:hover { background: rgba(255, 255, 255, 0.22); }

    .wt-ball {
      position: fixed;
      width: 46px;
      height: 46px;
      border-radius: 50%;
      background: linear-gradient(145deg, #5b8dff 0%, #2f5fe0 100%);
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 17px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 6px 18px rgba(47, 95, 224, 0.38), inset 0 1px 0 rgba(255, 255, 255, 0.35);
      cursor: grab;
      pointer-events: auto;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      transition: transform 0.15s ease, box-shadow 0.15s ease;
      z-index: 9;
    }
    .wt-ball:hover { transform: translateY(-1px) scale(1.04); }
    .wt-ball:active { cursor: grabbing; transform: scale(0.96); }

    .wt-menu {
      position: fixed;
      min-width: 172px;
      padding: 6px;
      border-radius: 14px;
      background: rgba(255, 255, 255, 0.97);
      box-shadow: 0 14px 38px rgba(10, 26, 62, 0.2), 0 0 0 1px rgba(16, 34, 75, 0.06);
      backdrop-filter: blur(12px);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      pointer-events: auto;
      z-index: 11;
    }
    .wt-menu-item {
      display: flex;
      align-items: center;
      gap: 9px;
      width: 100%;
      padding: 9px 10px;
      border-radius: 9px;
      font-size: 13px;
      font-weight: 500;
      line-height: 1.2;
      color: #1d2b4f;
      text-align: left;
    }
    .wt-menu-item:hover { background: rgba(59, 110, 246, 0.09); }
    .wt-menu-item svg { opacity: 0.65; flex: none; }
    .wt-menu-tip {
      padding: 6px 10px 4px;
      font-size: 11px;
      color: #8a9ab5;
      letter-spacing: 0.2px;
    }

    .wt-sel-btn {
      position: fixed;
      width: 28px;
      height: 28px;
      border-radius: 8px;
      background: linear-gradient(145deg, #5b8dff, #2f5fe0);
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 12px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow: 0 4px 14px rgba(47, 95, 224, 0.4);
      pointer-events: auto;
      cursor: pointer;
      z-index: 12;
    }
    .wt-sel-btn:hover { filter: brightness(1.06); }

    .wt-bubble {
      position: fixed;
      width: min(384px, calc(100vw - 24px));
      max-height: 56vh;
      display: flex;
      flex-direction: column;
      border-radius: 14px;
      background: #ffffff;
      box-shadow: 0 18px 48px rgba(10, 26, 62, 0.24), 0 0 0 1px rgba(16, 34, 75, 0.06);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      pointer-events: auto;
      overflow: hidden;
      z-index: 13;
    }
    .wt-bubble-head {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 12px 8px;
      flex: none;
    }
    .wt-logo {
      width: 20px;
      height: 20px;
      border-radius: 6px;
      background: linear-gradient(145deg, #5b8dff, #2f5fe0);
      color: #fff;
      font-size: 11px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      flex: none;
    }
    .wt-bubble-title {
      font-size: 12.5px;
      font-weight: 600;
      color: #1d2b4f;
      letter-spacing: 0.2px;
    }
    .wt-badge {
      margin-left: auto;
      padding: 2px 7px;
      border-radius: 999px;
      background: #eef3ff;
      color: #4a6bcf;
      font-size: 10.5px;
      font-weight: 600;
      letter-spacing: 0.3px;
    }
    .wt-icon-btn {
      flex: none;
      width: 22px;
      height: 22px;
      border-radius: 6px;
      color: #8a9ab5;
      font-size: 15px;
      line-height: 1;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .wt-icon-btn:hover { background: rgba(16, 34, 75, 0.07); color: #1d2b4f; }
    .wt-bubble-orig {
      margin: 0 12px 8px;
      padding: 8px 10px;
      border-radius: 8px;
      background: #f4f7fd;
      color: #6b7a96;
      font-size: 12px;
      line-height: 1.55;
      max-height: 84px;
      overflow: auto;
      white-space: pre-wrap;
      overflow-wrap: break-word;
      flex: none;
    }
    .wt-bubble-body {
      padding: 0 12px 6px;
      color: #1d2b4f;
      font-size: 14px;
      line-height: 1.68;
      overflow: auto;
      white-space: pre-wrap;
      overflow-wrap: break-word;
      flex: 1 1 auto;
      min-height: 24px;
    }
    .wt-bubble-body.loading { color: #8a9ab5; }
    .wt-bubble-body.error { color: #c0392b; }
    .wt-bubble-foot {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      padding: 6px 12px 10px;
      flex: none;
    }
    .wt-text-btn {
      padding: 4px 9px;
      border-radius: 7px;
      color: #3b6ef6;
      font-size: 11.5px;
      font-weight: 600;
    }
    .wt-text-btn:hover { background: rgba(59, 110, 246, 0.09); }

    .wt-toast {
      position: fixed;
      left: 50%;
      bottom: 36px;
      transform: translateX(-50%);
      padding: 8px 14px;
      border-radius: 999px;
      background: rgba(16, 34, 75, 0.93);
      color: #fff;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
      font-size: 12.5px;
      line-height: 1.3;
      box-shadow: 0 8px 24px rgba(8, 20, 48, 0.28);
      pointer-events: none;
      z-index: 14;
    }

    @media (prefers-color-scheme: dark) {
      .wt-menu { background: rgba(23, 32, 54, 0.97); box-shadow: 0 14px 38px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.06); }
      .wt-menu-item { color: #e6ecfb; }
      .wt-menu-item:hover { background: rgba(120, 160, 255, 0.14); }
      .wt-menu-tip { color: #7c8cab; }
      .wt-bubble { background: #171f31; box-shadow: 0 18px 48px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(255, 255, 255, 0.06); }
      .wt-bubble-title { color: #e9eefb; }
      .wt-bubble-orig { background: #202a41; color: #9fb0cc; }
      .wt-bubble-body { color: #e9eefb; }
      .wt-badge { background: #1e2b4a; color: #9bb8ff; }
      .wt-icon-btn { color: #8fa1c2; }
      .wt-icon-btn:hover { background: rgba(255, 255, 255, 0.08); color: #e9eefb; }
      .wt-text-btn { color: #8ab6ff; }
    }
  `;

  const UI_HTML = `
    <div id="progress" class="wt-progress" hidden>
      <span class="wt-spinner"></span>
      <span id="progressText">翻译中…</span>
      <button id="progressCancel" class="wt-mini-btn" type="button">停止</button>
    </div>

    <button id="ball" class="wt-ball" type="button" hidden>
      <span id="ballText">译</span>
    </button>

    <div id="menu" class="wt-menu" hidden>
      <button class="wt-menu-item" data-act="toggle" type="button">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>
        <span data-label="toggle">翻译本页</span>
      </button>
      <button class="wt-menu-item" data-act="selection" type="button">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4l7 16 2.5-6.5L20 11z"/></svg>
        <span data-label="selection">划词翻译：开</span>
      </button>
      <button class="wt-menu-item" data-act="options" type="button">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        <span>设置</span>
      </button>
      <div class="wt-menu-tip">快捷键 Alt + T</div>
    </div>

    <div id="selBtn" class="wt-sel-btn" hidden>译</div>

    <div id="bubble" class="wt-bubble" hidden>
      <div class="wt-bubble-head">
        <span class="wt-logo">鲸</span>
        <span class="wt-bubble-title">鲸译</span>
        <span id="bubbleEngine" class="wt-badge"></span>
        <button id="bubbleClose" class="wt-icon-btn" type="button" title="关闭">×</button>
      </div>
      <div id="bubbleOrig" class="wt-bubble-orig"></div>
      <div id="bubbleBody" class="wt-bubble-body"></div>
      <div class="wt-bubble-foot">
        <button id="bubbleCopy" class="wt-text-btn" type="button">复制译文</button>
      </div>
    </div>

    <div id="toast" class="wt-toast" hidden></div>
  `;

  function buildUI() {
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>' + UI_CSS + '</style>' + UI_HTML;
    document.documentElement.appendChild(host);

    const byId = (id) => root.getElementById(id);

    ui = {
      host,
      root,
      progress: byId('progress'),
      progressText: byId('progressText'),
      progressCancel: byId('progressCancel'),
      ball: byId('ball'),
      ballText: byId('ballText'),
      menu: byId('menu'),
      selBtn: byId('selBtn'),
      bubble: byId('bubble'),
      bubbleOrig: byId('bubbleOrig'),
      bubbleBody: byId('bubbleBody'),
      bubbleCopy: byId('bubbleCopy'),
      bubbleClose: byId('bubbleClose'),
      bubbleEngine: byId('bubbleEngine'),
      toast: byId('toast'),
      menuToggleText: root.querySelector('[data-label="toggle"]'),
      menuSelectionText: root.querySelector('[data-label="selection"]')
    };

    /* 悬浮球：拖动 + 点击展开菜单 */
    ui.ball.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const rect = ui.ball.getBoundingClientRect();
      dragState = { startX: event.clientX, startY: event.clientY, left: rect.left, top: rect.top, moved: false };
      try { ui.ball.setPointerCapture(event.pointerId); } catch (_) {}
    });
    ui.ball.addEventListener('pointermove', (event) => {
      if (!dragState) return;
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragState.moved = true;
      if (!dragState.moved) return;
      setBallPos(dragState.left + dx, dragState.top + dy);
    });
    const endDrag = () => {
      if (!dragState) return;
      const moved = dragState.moved;
      dragState = null;
      if (moved) saveBallPos();
      else toggleMenu();
    };
    ui.ball.addEventListener('pointerup', endDrag);
    ui.ball.addEventListener('pointercancel', () => {
      dragState = null;
    });

    ui.menu.addEventListener('click', (event) => {
      const item = event.target.closest ? event.target.closest('.wt-menu-item') : null;
      if (!item) return;
      const action = item.dataset.act;
      closeMenu();
      if (action === 'toggle') toggle();
      else if (action === 'selection') toggleSelectionFeature();
      else if (action === 'options') openOptions();
    });

    ui.progressCancel.addEventListener('click', () => {
      runId++;
      busy = false;
      hideProgress();
      toast('已停止翻译');
    });

    ui.selBtn.addEventListener('mousedown', (event) => event.preventDefault());
    ui.selBtn.addEventListener('click', () => {
      const pending = pendingSelection;
      hideSelBtn();
      if (pending && pending.text) showBubble(pending.text, pending.rect);
    });

    ui.bubbleClose.addEventListener('click', hideBubble);
    ui.bubbleCopy.addEventListener('click', async () => {
      const text = ui.bubbleBody.textContent || '';
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        ui.bubbleCopy.textContent = '已复制 ✓';
      } catch (_) {
        ui.bubbleCopy.textContent = '复制失败';
      }
      setTimeout(() => {
        ui.bubbleCopy.textContent = '复制译文';
      }, 1600);
    });

    loadBallPos().then((pos) => setBallPos(pos.left, pos.top));
  }

  /* ------------------------------------------------------------------ */
  /* UI 行为                                                              */
  /* ------------------------------------------------------------------ */

  function setBallPos(left, top) {
    if (!ui) return;
    const size = 46;
    const maxLeft = Math.max(8, window.innerWidth - size - 8);
    const maxTop = Math.max(8, window.innerHeight - size - 8);
    const x = Math.max(8, Math.min(maxLeft, left));
    const y = Math.max(8, Math.min(maxTop, top));
    ui.ball.style.left = x + 'px';
    ui.ball.style.top = y + 'px';
  }

  async function loadBallPos() {
    let saved = null;
    try {
      const data = await chrome.storage.local.get('wtBallPos');
      saved = data && data.wtBallPos;
    } catch (_) {}
    if (saved && typeof saved.left === 'number' && typeof saved.top === 'number') {
      return saved;
    }
    return { left: window.innerWidth - 66, top: window.innerHeight - 104 };
  }

  function saveBallPos() {
    if (!ui) return;
    const rect = ui.ball.getBoundingClientRect();
    chrome.storage.local
      .set({ wtBallPos: { left: rect.left, top: rect.top } })
      .catch(() => {});
  }

  function updateBall() {
    if (!ui) return;
    const translated = hasTranslations();
    ui.ballText.textContent = translated ? '原' : '译';
    ui.ball.title = translated ? '鲸译：点击还原原文' : '鲸译：点击展开菜单';
    ui.menuToggleText.textContent = translated ? '显示原文' : '翻译本页';
    ui.menuSelectionText.textContent =
      settings && settings.selectionTranslate ? '划词翻译：开' : '划词翻译：关';
  }

  function updateBallVisibility() {
    if (!ui) return;
    ui.ball.hidden = !(settings && settings.floatingBall && siteAllowed());
    if (ui.ball.hidden) closeMenu();
  }

  function toggleMenu() {
    if (menuOpen) closeMenu();
    else openMenu();
  }

  function openMenu() {
    if (!ui) return;
    updateBall();
    ui.menu.hidden = false;
    menuOpen = true;
    const ballRect = ui.ball.getBoundingClientRect();
    const menuRect = ui.menu.getBoundingClientRect();
    let left = ballRect.right - menuRect.width;
    let top = ballRect.top - menuRect.height - 10;
    if (top < 8) top = ballRect.bottom + 10;
    left = Math.max(8, Math.min(window.innerWidth - menuRect.width - 8, left));
    top = Math.max(8, Math.min(window.innerHeight - menuRect.height - 8, top));
    ui.menu.style.left = left + 'px';
    ui.menu.style.top = top + 'px';
  }

  function closeMenu() {
    if (!ui) return;
    ui.menu.hidden = true;
    menuOpen = false;
  }

  function showProgress(done, total) {
    if (!ui) return;
    const seq = ++progressSeq;
    ui.progress.hidden = false;
    ui.progressCancel.hidden = false;
    ui.progress.dataset.seq = String(seq);
    updateProgress(done, total);
  }

  function updateProgress(done, total) {
    if (!ui) return;
    ui.progressText.textContent = total ? '翻译中 ' + done + '/' + total : '翻译中…';
  }

  function finishProgress(failed) {
    if (!ui) return;
    const seq = ++progressSeq;
    ui.progressCancel.hidden = true;
    ui.progressText.textContent = failed ? '完成 · ' + failed + ' 段失败' : '翻译完成 ✓';
    setTimeout(() => {
      if (seq === progressSeq) ui.progress.hidden = true;
    }, failed ? 2800 : 1600);
  }

  function hideProgress() {
    if (!ui) return;
    progressSeq++;
    ui.progress.hidden = true;
  }

  function toast(text) {
    if (!ui) return;
    ui.toast.textContent = text;
    ui.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      ui.toast.hidden = true;
    }, 2200);
  }

  function showSelBtn(rect) {
    if (!ui) return;
    const size = 28;
    let left = rect.right + 6;
    let top = rect.bottom + 6;
    if (left + size > window.innerWidth - 8) left = window.innerWidth - size - 8;
    if (top + size > window.innerHeight - 8) top = Math.max(8, rect.top - size - 6);
    ui.selBtn.style.left = Math.max(6, left) + 'px';
    ui.selBtn.style.top = Math.max(6, top) + 'px';
    ui.selBtn.hidden = false;
  }

  function hideSelBtn() {
    if (!ui) return;
    ui.selBtn.hidden = true;
    pendingSelection = null;
  }

  function positionBubble(rect) {
    if (!ui) return;
    const width = ui.bubble.offsetWidth;
    const height = ui.bubble.offsetHeight;
    let left = Math.min(Math.max(8, rect.left), window.innerWidth - width - 8);
    let top = rect.bottom + 10;
    if (top + height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - height - 10);
    }
    ui.bubble.style.left = Math.max(8, left) + 'px';
    ui.bubble.style.top = Math.max(8, top) + 'px';
  }

  function hideBubble() {
    if (!ui) return;
    bubbleSeq++;
    ui.bubble.hidden = true;
    ui.bubbleBody.className = 'wt-bubble-body';
  }

  async function showBubble(text, rect) {
    if (!ui) return;
    const seq = ++bubbleSeq;
    const original = String(text || '').slice(0, 3000);
    ui.bubbleEngine.textContent = ENGINE_LABEL[(settings && settings.engine) || 'google'] || '翻译';
    ui.bubbleOrig.textContent = truncate(original, 260);
    ui.bubbleBody.className = 'wt-bubble-body loading';
    ui.bubbleBody.textContent = '翻译中…';
    ui.bubbleCopy.textContent = '复制译文';
    ui.bubble.hidden = false;
    ui.bubble.style.visibility = 'hidden';
    positionBubble(rect);
    ui.bubble.style.visibility = 'visible';

    const res = await sendTranslate(original);
    if (seq !== bubbleSeq) return;

    if (res && res.ok && res.results && res.results[0]) {
      ui.bubbleBody.className = 'wt-bubble-body';
      ui.bubbleBody.textContent = res.results[0];
    } else {
      ui.bubbleBody.className = 'wt-bubble-body error';
      ui.bubbleBody.textContent = (res && res.error) || '翻译失败';
    }
    positionBubble(rect);
  }

  function translateSelection() {
    const selection = window.getSelection();
    const text = selection ? selection.toString().trim() : '';
    if (!text) {
      toast('请先选中要翻译的文字');
      return;
    }
    let rect = null;
    if (selection.rangeCount > 0) {
      try {
        rect = selection.getRangeAt(0).getBoundingClientRect();
      } catch (_) {}
    }
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      rect = {
        left: window.innerWidth / 2 - 120,
        top: 80,
        right: window.innerWidth / 2 + 120,
        bottom: 120
      };
    }
    showBubble(text.slice(0, 3000), rect);
  }

  async function toggleSelectionFeature() {
    if (!settings) return;
    settings.selectionTranslate = !settings.selectionTranslate;
    updateBall();
    try {
      await chrome.storage.sync.set({ selectionTranslate: settings.selectionTranslate });
    } catch (_) {}
    toast(settings.selectionTranslate ? '划词翻译已开启' : '划词翻译已关闭');
  }

  function openOptions() {
    chrome.runtime.sendMessage({ type: 'openOptions' }).catch(() => {});
  }

  async function toggle() {
    if (hasTranslations() || active) {
      restorePage();
      toast('已还原原文');
    } else {
      await translatePage();
    }
    updateBall();
  }

  /* ------------------------------------------------------------------ */
  /* 事件绑定                                                             */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    document.addEventListener('mouseup', (event) => {
      if (!settings || !settings.selectionTranslate) return;
      if (event.button !== 0) return;
      if (pathHasHost(event)) return;
      if (Date.now() < suppressSelBtnUntil) return;
      if (isEditableTarget(event.target)) return;

      setTimeout(() => {
        const selection = window.getSelection();
        const text = selection ? selection.toString().trim() : '';
        if (!text || text.length > 3000) {
          hideSelBtn();
          return;
        }
        if (!selection.rangeCount) {
          hideSelBtn();
          return;
        }
        let rect = null;
        try {
          rect = selection.getRangeAt(0).getBoundingClientRect();
        } catch (_) {}
        if (!rect || (rect.width === 0 && rect.height === 0)) {
          hideSelBtn();
          return;
        }
        pendingSelection = { text, rect };
        showSelBtn(rect);
      }, 40);
    });

    document.addEventListener('pointerdown', (event) => {
      if (pathHasHost(event)) return;
      if (menuOpen) closeMenu();
      if (!ui.bubble.hidden) {
        hideBubble();
        suppressSelBtnUntil = Date.now() + 320;
      }
      hideSelBtn();
    }, true);

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        closeMenu();
        hideBubble();
        hideSelBtn();
      }
    });

    window.addEventListener('scroll', () => {
      hideSelBtn();
      if (ui && !ui.bubble.hidden) hideBubble();
    }, { passive: true });

    window.addEventListener('resize', () => {
      if (!ui || ui.ball.hidden) return;
      const rect = ui.ball.getBoundingClientRect();
      setBallPos(rect.left, rect.top);
    });

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || typeof msg.type !== 'string') {
        sendResponse({ ok: false });
        return false;
      }
      try {
        switch (msg.type) {
          case 'toggle':
            toggle();
            sendResponse({ ok: true });
            break;
          case 'translatePage':
            translatePage();
            sendResponse({ ok: true });
            break;
          case 'restore':
            restorePage();
            sendResponse({ ok: true });
            break;
          case 'selectionTranslate':
            translateSelection();
            sendResponse({ ok: true });
            break;
          case 'getState':
            sendResponse({
              ok: true,
              active,
              busy,
              hasTranslations: hasTranslations(),
              allowed: siteAllowed()
            });
            break;
          default:
            sendResponse({ ok: false, error: '未知指令' });
        }
      } catch (err) {
        sendResponse({ ok: false, error: (err && err.message) || String(err) });
      }
      return false;
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      loadSettings().then(() => {
        updateBallVisibility();
        updateBall();
        applyStyleToExisting();
      });
    });
  }

  /* ------------------------------------------------------------------ */
  /* 启动                                                                 */
  /* ------------------------------------------------------------------ */

  async function init() {
    await loadSettings();
    buildUI();
    bindEvents();
    updateBallVisibility();
    updateBall();

    if (document.body) {
      observer = new MutationObserver(scheduleDynamic);
      observer.observe(document.body, { childList: true, subtree: true });
    }

    if (siteAllowed() && shouldAutoTranslate()) {
      setTimeout(() => {
        if (!busy && !hasTranslations()) translatePage();
      }, 900);
    }
  }

  init().catch(() => {});
})();
