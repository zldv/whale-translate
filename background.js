/* 鲸译 · 沉浸式翻译 —— 后台服务 · © 2026 理蛋 · MIT License
 * 负责：读取设置、调度翻译引擎、缓存结果、快捷键与右键菜单。
 */
'use strict';

const DEFAULT_SETTINGS = {
  engine: 'tencent',
  targetLang: 'zh-CN',
  sourceLang: 'auto',
  displayMode: 'replace', // below | replace
  fontSize: 0.95,
  textColor: '',
  textStyle: 'plain', // plain | soft | underline
  autoTranslate: false,
  translateDynamic: true,
  floatingBall: true,
  selectionTranslate: true,
  concurrency: 3,
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini'
  },
  deepl: {
    apiKey: ''
  },
  siteRules: {
    always: [],
    never: []
  }
};

const LANG_NAMES = {
  'zh-CN': 'Simplified Chinese (简体中文)',
  'zh-TW': 'Traditional Chinese (繁體中文)',
  en: 'English',
  ja: 'Japanese (日本語)',
  ko: 'Korean (한국어)',
  fr: 'French (Français)',
  de: 'German (Deutsch)',
  es: 'Spanish (Español)',
  ru: 'Russian (Русский)',
  pt: 'Portuguese (Português)',
  it: 'Italian (Italiano)',
  ar: 'Arabic (العربية)',
  th: 'Thai (ไทย)',
  vi: 'Vietnamese (Tiếng Việt)',
  id: 'Indonesian (Bahasa Indonesia)',
  tr: 'Turkish (Türkçe)',
  nl: 'Dutch (Nederlands)',
  pl: 'Polish (Polski)',
  hi: 'Hindi (हिन्दी)'
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                             */
/* ------------------------------------------------------------------ */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    const job = queue.shift();
    active++;
    job
      .fn()
      .then(job.resolve, job.reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

async function fetchWithTimeout(url, options = {}, timeout = 25000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function splitText(text, max) {
  if (text.length <= max) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.4) cut = rest.lastIndexOf('. ', max);
    if (cut < max * 0.4) cut = rest.lastIndexOf('。', max);
    if (cut < max * 0.4) cut = rest.lastIndexOf('! ', max);
    if (cut < max * 0.4) cut = rest.lastIndexOf('? ', max);
    if (cut < max * 0.4) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.4) cut = max;
    parts.push(rest.slice(0, cut + 1));
    rest = rest.slice(cut + 1);
  }
  if (rest.trim()) parts.push(rest);
  return parts;
}

/* ------------------------------------------------------------------ */
/* 设置                                                                 */
/* ------------------------------------------------------------------ */

function mergeSettings(stored) {
  const s = Object.assign({}, DEFAULT_SETTINGS, stored || {});
  s.openai = Object.assign({}, DEFAULT_SETTINGS.openai, (stored && stored.openai) || {});
  s.deepl = Object.assign({}, DEFAULT_SETTINGS.deepl, (stored && stored.deepl) || {});
  s.siteRules = Object.assign({}, DEFAULT_SETTINGS.siteRules, (stored && stored.siteRules) || {});
  if (!Array.isArray(s.siteRules.always)) s.siteRules.always = [];
  if (!Array.isArray(s.siteRules.never)) s.siteRules.never = [];
  s.fontSize = Number(s.fontSize) || DEFAULT_SETTINGS.fontSize;
  s.concurrency = Math.max(1, Math.min(8, Number(s.concurrency) || 3));
  return s;
}

async function getSettings() {
  const stored = await chrome.storage.sync.get(null);
  return mergeSettings(stored);
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = mergeSettings(Object.assign({}, current, patch || {}));
  await chrome.storage.sync.set(next);
  return next;
}

/* ------------------------------------------------------------------ */
/* 结果缓存                                                             */
/* ------------------------------------------------------------------ */

const cache = new Map();
const CACHE_LIMIT = 2000;

function cacheKey(engine, from, to, text) {
  return engine + '|' + from + '|' + to + '|' + text;
}

function cacheGet(key) {
  return cache.get(key);
}

function cacheSet(key, value) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) {
    const remove = cache.size - Math.floor(CACHE_LIMIT * 0.85);
    let n = 0;
    for (const k of cache.keys()) {
      cache.delete(k);
      if (++n >= remove) break;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Google 免费翻译                                                      */
/* ------------------------------------------------------------------ */

async function googleTranslate(texts, from, to) {
  const results = [];
  for (const text of texts) {
    results.push(await googleOne(text, from, to));
  }
  return results;
}

async function googleOne(text, from, to) {
  const chunks = splitText(text, 4000);
  let out = '';
  for (const chunk of chunks) {
    out += await googleChunk(chunk, from, to);
  }
  return out;
}

async function googleChunk(text, from, to) {
  const url =
    'https://translate.googleapis.com/translate_a/single?client=gtx&dt=t' +
    '&sl=' + encodeURIComponent(from || 'auto') +
    '&tl=' + encodeURIComponent(to || 'zh-CN');
  const body = new URLSearchParams({ q: text }).toString();
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('返回格式异常');
      return data[0].map((seg) => (seg && typeof seg[0] === 'string' ? seg[0] : '')).join('');
    } catch (err) {
      lastError = err;
      await sleep(500 * (attempt + 1));
    }
  }
  const hint = lastError && lastError.name === 'AbortError' ? '请求超时' : (lastError && lastError.message) || '未知错误';
  throw new Error('Google 翻译失败（' + hint + '）。如果当前网络无法访问 Google，请到设置里改用「腾讯翻译」或 AI 接口。');
}

/* ------------------------------------------------------------------ */
/* 腾讯交互翻译（免费、国内直连）                                        */
/* ------------------------------------------------------------------ */

const TENCENT_LANG = {
  'zh-CN': 'zh',
  'zh-TW': 'zh',
  zh: 'zh',
  en: 'en',
  ja: 'ja',
  ko: 'ko',
  fr: 'fr',
  de: 'de',
  es: 'es',
  ru: 'ru',
  pt: 'pt',
  it: 'it',
  ar: 'ar',
  th: 'th',
  vi: 'vi',
  id: 'id',
  tr: 'tr',
  nl: 'nl',
  pl: 'pl',
  hi: 'hi'
};

function tencentLang(lang) {
  return TENCENT_LANG[lang] || String(lang || 'zh').toLowerCase();
}

async function tencentTranslate(texts, from, to) {
  const target = tencentLang(to);
  const source = from && from !== 'auto' ? tencentLang(from) : 'auto';

  /* 超长段落先切块，保证单次请求体可控 */
  const jobs = [];
  texts.forEach((text, index) => {
    if (text.length <= 4500) {
      jobs.push({ index, part: 0, total: 1, text });
    } else {
      const chunks = splitText(text, 4500);
      chunks.forEach((chunk, part) => jobs.push({ index, part, total: chunks.length, text: chunk }));
    }
  });

  const collected = new Map();
  for (let i = 0; i < jobs.length; i += 10) {
    const batch = jobs.slice(i, i + 10);
    const translated = await tencentRequest(batch.map((job) => job.text), source, target);
    batch.forEach((job, k) => {
      if (!collected.has(job.index)) collected.set(job.index, new Array(job.total).fill(''));
      collected.get(job.index)[job.part] = translated[k] == null ? '' : String(translated[k]);
    });
  }

  return texts.map((_, index) => (collected.get(index) || ['']).join(''));
}

async function tencentRequest(textList, source, target) {
  const body = JSON.stringify({
    header: { fn: 'auto_translation', client_key: 'browser-firefox-extension' },
    type: 'plain',
    model_category: 'normal',
    source: { lang: source, text_list: textList },
    target: { lang: target }
  });
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchWithTimeout('https://transmart.qq.com/api/imt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      const code = data && data.header && data.header.ret_code;
      if (code !== 'succ' || !Array.isArray(data.auto_translation)) {
        throw new Error('返回异常（' + (code || '无 ret_code') + '）');
      }
      return data.auto_translation;
    } catch (err) {
      lastError = err;
      await sleep(500 * (attempt + 1));
    }
  }
  throw new Error('腾讯翻译失败：' + ((lastError && lastError.message) || '未知错误'));
}

/* ------------------------------------------------------------------ */
/* DeepL                                                               */
/* ------------------------------------------------------------------ */

const DEEPL_TARGET = {
  'zh-CN': 'ZH-HANS',
  'zh-TW': 'ZH-HANT',
  en: 'EN-US',
  pt: 'PT-BR',
  ja: 'JA',
  ko: 'KO'
};

function deeplTarget(lang) {
  return DEEPL_TARGET[lang] || String(lang || 'en').toUpperCase();
}

async function deeplTranslate(texts, from, to, apiKey) {
  const key = String(apiKey || '').trim();
  if (!key) throw new Error('还没有配置 DeepL API Key，请到设置页填写。');
  const endpoint = key.endsWith(':fx')
    ? 'https://api-free.deepl.com/v2/translate'
    : 'https://api.deepl.com/v2/translate';
  const results = [];
  for (let i = 0; i < texts.length; i += 20) {
    const batch = texts.slice(i, i + 20);
    const body = new URLSearchParams();
    batch.forEach((t) => body.append('text', t));
    body.append('target_lang', deeplTarget(to));
    if (from && from !== 'auto') body.append('source_lang', String(from).toUpperCase());
    const res = await fetchWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        Authorization: 'DeepL-Auth-Key ' + key,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString()
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 200);
      } catch (_) {}
      throw new Error('DeepL 请求失败（HTTP ' + res.status + '）' + (detail ? '：' + detail : ''));
    }
    const data = await res.json();
    (data.translations || []).forEach((t) => results.push(t.text));
  }
  return results;
}

/* ------------------------------------------------------------------ */
/* OpenAI 兼容接口                                                      */
/* ------------------------------------------------------------------ */

function aiSystemPrompt(to) {
  const lang = LANG_NAMES[to] || to;
  return [
    'You are a professional translator.',
    'Translate the text provided by the user into ' + lang + '.',
    'Output ONLY the translation. Do not add quotes, explanations, notes or prefixes.',
    'Preserve line breaks, markdown formatting, punctuation style and inline placeholders.',
    'Do not translate code, URLs, email addresses or proper nouns that should stay in the original language.'
  ].join(' ');
}

async function openaiTranslate(texts, from, to, cfg) {
  const baseUrl = String((cfg && cfg.baseUrl) || '').trim().replace(/\/+$/, '');
  const apiKey = String((cfg && cfg.apiKey) || '').trim();
  if (!baseUrl) throw new Error('还没有配置接口地址（Base URL），请到设置页填写。');
  if (!apiKey) throw new Error('还没有配置 API Key，请到设置页填写。');
  const model = String((cfg && cfg.model) || '').trim();
  if (!model) throw new Error('还没有配置模型名称，请到设置页填写。');
  const url = baseUrl + '/chat/completions';
  const limit = createLimiter(2);
  const results = new Array(texts.length);

  await Promise.all(
    texts.map((text, index) =>
      limit(async () => {
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await fetchWithTimeout(url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + apiKey
              },
              body: JSON.stringify({
                model,
                temperature: 0.2,
                messages: [
                  { role: 'system', content: aiSystemPrompt(to) },
                  { role: 'user', content: text }
                ]
              })
            });
            if (!res.ok) {
              let detail = '';
              try {
                detail = (await res.text()).slice(0, 200);
              } catch (_) {}
              throw new Error('HTTP ' + res.status + (detail ? ' ' + detail : ''));
            }
            const data = await res.json();
            const content =
              data && data.choices && data.choices[0] && data.choices[0].message
                ? data.choices[0].message.content
                : '';
            if (!content || !String(content).trim()) throw new Error('返回内容为空');
            results[index] = String(content).trim();
            return;
          } catch (err) {
            lastError = err;
            await sleep(400 * (attempt + 1));
          }
        }
        throw new Error('AI 翻译失败：' + ((lastError && lastError.message) || '未知错误'));
      })
    )
  );
  return results;
}

/* ------------------------------------------------------------------ */
/* 调度                                                                 */
/* ------------------------------------------------------------------ */

async function translateTexts(texts, settings, engine, from, to) {
  switch (engine) {
    case 'tencent':
      return tencentTranslate(texts, from, to);
    case 'deepl':
      return deeplTranslate(texts, from, to, settings.deepl && settings.deepl.apiKey);
    case 'openai':
      return openaiTranslate(texts, from, to, settings.openai);
    case 'google':
    default:
      return googleTranslate(texts, from, to);
  }
}

async function handleTranslate(msg) {
  const list = Array.isArray(msg.texts)
    ? msg.texts.map((t) => String(t == null ? '' : t))
    : [String(msg.text == null ? '' : msg.text)];
  if (list.length === 0) return { ok: true, results: [] };

  const settings = await getSettings();
  const engine = msg.engine || settings.engine;
  const from = msg.from || settings.sourceLang || 'auto';
  const to = msg.to || settings.targetLang || 'zh-CN';

  const results = new Array(list.length);
  const pending = [];
  const pendingIndex = [];

  list.forEach((text, i) => {
    if (!text.trim()) {
      results[i] = text;
      return;
    }
    const key = cacheKey(engine, from, to, text);
    const hit = cacheGet(key);
    if (hit !== undefined) {
      results[i] = hit;
    } else {
      pending.push(text);
      pendingIndex.push(i);
    }
  });

  if (pending.length > 0) {
    const translated = await translateTexts(pending, settings, engine, from, to);
    translated.forEach((value, k) => {
      const text = pending[k];
      results[pendingIndex[k]] = value;
      cacheSet(cacheKey(engine, from, to, text), value);
    });
  }

  return { ok: true, results };
}

/* ------------------------------------------------------------------ */
/* 消息路由                                                             */
/* ------------------------------------------------------------------ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || typeof msg.type !== 'string') {
        sendResponse({ ok: false, error: '无效消息' });
        return;
      }
      switch (msg.type) {
        case 'translate':
          sendResponse(await handleTranslate(msg));
          break;
        case 'getSettings':
          sendResponse({ ok: true, settings: await getSettings() });
          break;
        case 'saveSettings':
          sendResponse({ ok: true, settings: await saveSettings(msg.settings) });
          break;
        case 'openOptions':
          await chrome.runtime.openOptionsPage();
          sendResponse({ ok: true });
          break;
        case 'ping':
          sendResponse({ ok: true });
          break;
        default:
          sendResponse({ ok: false, error: '未知消息类型：' + msg.type });
      }
    } catch (err) {
      sendResponse({ ok: false, error: (err && err.message) || String(err) });
    }
  })();
  return true;
});

/* ------------------------------------------------------------------ */
/* 安装与快捷键、右键菜单                                                */
/* ------------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'install') {
    try {
      await chrome.runtime.openOptionsPage();
    } catch (_) {}
  }
  try {
    chrome.contextMenus.removeAll(() => {
      chrome.contextMenus.create({
        id: 'whale-translate-selection',
        title: '鲸译：翻译选中文本',
        contexts: ['selection']
      });
      chrome.contextMenus.create({
        id: 'whale-translate-page',
        title: '鲸译：翻译整个页面',
        contexts: ['page']
      });
    });
  } catch (_) {}
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || !tab.id) return;
  if (info.menuItemId === 'whale-translate-selection') {
    chrome.tabs.sendMessage(tab.id, { type: 'selectionTranslate' }).catch(() => {});
  } else if (info.menuItemId === 'whale-translate-page') {
    chrome.tabs.sendMessage(tab.id, { type: 'translatePage' }).catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-translate') return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'toggle' }).catch(() => {});
    }
  } catch (_) {}
});
