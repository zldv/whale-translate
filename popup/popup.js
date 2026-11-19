'use strict';
/* 鲸译 · 沉浸式翻译 · © 2026 理蛋 · MIT License */

const LANGS = [
  ['zh-CN', '中文（简体）'],
  ['zh-TW', '中文（繁體）'],
  ['en', 'English'],
  ['ja', '日本語'],
  ['ko', '한국어'],
  ['fr', 'Français'],
  ['de', 'Deutsch'],
  ['es', 'Español'],
  ['ru', 'Русский'],
  ['pt', 'Português'],
  ['it', 'Italiano'],
  ['ar', 'العربية'],
  ['th', 'ไทย'],
  ['vi', 'Tiếng Việt'],
  ['id', 'Bahasa Indonesia'],
  ['tr', 'Türkçe'],
  ['nl', 'Nederlands'],
  ['pl', 'Polski'],
  ['hi', 'हिन्दी']
];

const $ = (id) => document.getElementById(id);

let tabId = null;
let tabUrl = '';
let state = null;
let settings = null;

function langName(code) {
  const found = LANGS.find((item) => item[0] === code);
  return found ? found[1] : code;
}

function canInject() {
  return /^(https?|file):/i.test(tabUrl) && !/^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(tabUrl);
}

function buildLangSelect() {
  const select = $('targetLang');
  LANGS.forEach(([value, label]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.appendChild(option);
  });
}

async function loadSettings() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'getSettings' });
    if (res && res.ok && res.settings) {
      settings = res.settings;
      return;
    }
  } catch (_) {}
  try {
    const stored = await chrome.storage.sync.get(null);
    settings = stored || {};
  } catch (_) {
    settings = {};
  }
}

async function findTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (tab) {
      tabId = tab.id;
      tabUrl = tab.url || '';
    }
  } catch (_) {}
}

async function refreshState() {
  if (tabId == null || !canInject()) {
    state = null;
    return;
  }
  try {
    const res = await chrome.tabs.sendMessage(tabId, { type: 'getState' });
    state = res && res.ok ? res : null;
  } catch (_) {
    state = null;
  }
}

function renderNotice() {
  const notice = $('notice');
  const text = $('noticeText');
  const engine = (settings && settings.engine) || 'google';
  let message = '';
  if (engine === 'openai') {
    const cfg = (settings && settings.openai) || {};
    if (!cfg.apiKey || !cfg.baseUrl || !cfg.model) {
      message = 'OpenAI 兼容接口还没配置完整（地址 / Key / 模型）。';
    }
  } else if (engine === 'deepl') {
    const cfg = (settings && settings.deepl) || {};
    if (!cfg.apiKey) message = 'DeepL 还没配置 API Key。';
  }
  notice.hidden = !message;
  text.textContent = message;
}

function render() {
  const statusText = $('statusText');
  const mainBtn = $('mainBtn');
  const mainBtnText = $('mainBtnText');
  const target = (settings && settings.targetLang) || 'zh-CN';

  mainBtn.classList.remove('secondary');
  mainBtn.disabled = false;

  if (!canInject()) {
    statusText.textContent = '浏览器内置页面不支持翻译';
    mainBtnText.textContent = '此页面不可用';
    mainBtn.disabled = true;
    return;
  }
  if (!state) {
    statusText.textContent = '扩展还没在此页生效，刷新后即可使用';
    mainBtnText.textContent = '刷新页面后重试';
    mainBtn.disabled = true;
    return;
  }
  if (state.busy) {
    statusText.textContent = '正在翻译，进度见网页顶部';
    mainBtnText.textContent = '翻译中…';
    mainBtn.disabled = true;
    return;
  }
  if (state.hasTranslations) {
    statusText.textContent = '已翻译成 ' + langName(target);
    mainBtnText.textContent = '显示原文';
    mainBtn.classList.add('secondary');
  } else {
    statusText.textContent = '将翻译成 ' + langName(target);
    mainBtnText.textContent = '翻译此页';
  }
}

function openOptions() {
  chrome.runtime.openOptionsPage();
  window.close();
}

async function init() {
  buildLangSelect();
  await loadSettings();
  await findTab();

  $('targetLang').value = (settings && settings.targetLang) || 'zh-CN';
  $('engine').value = (settings && settings.engine) || 'tencent';
  $('autoTranslate').checked = !!(settings && settings.autoTranslate);
  $('selectionTranslate').checked = !settings || settings.selectionTranslate !== false;

  await refreshState();
  render();
  renderNotice();

  $('mainBtn').addEventListener('click', async () => {
    if (mainBtn.disabled) return;
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'toggle' });
    } catch (_) {}
    setTimeout(() => window.close(), 140);
  });

  $('targetLang').addEventListener('change', async (event) => {
    const value = event.target.value;
    if (settings) settings.targetLang = value;
    try {
      await chrome.storage.sync.set({ targetLang: value });
    } catch (_) {}
    await refreshState();
    render();
  });

  $('engine').addEventListener('change', async (event) => {
    const value = event.target.value;
    if (settings) settings.engine = value;
    try {
      await chrome.storage.sync.set({ engine: value });
    } catch (_) {}
    renderNotice();
  });

  $('autoTranslate').addEventListener('change', async (event) => {
    const checked = event.target.checked;
    if (settings) settings.autoTranslate = checked;
    try {
      await chrome.storage.sync.set({ autoTranslate: checked });
    } catch (_) {}
  });

  $('selectionTranslate').addEventListener('change', async (event) => {
    const checked = event.target.checked;
    if (settings) settings.selectionTranslate = checked;
    try {
      await chrome.storage.sync.set({ selectionTranslate: checked });
    } catch (_) {}
  });

  $('settingsBtn').addEventListener('click', openOptions);
  $('optionsLink').addEventListener('click', openOptions);
  $('noticeBtn').addEventListener('click', openOptions);
}

document.addEventListener('DOMContentLoaded', () => {
  init().catch(() => {});
});
