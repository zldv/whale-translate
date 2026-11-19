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

const DEFAULTS = {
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
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini'
  },
  deepl: { apiKey: '' },
  siteRules: { always: [], never: [] }
};

const PRESETS = {
  deepseek: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  ollama: { baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5:7b' },
  siliconflow: { baseUrl: 'https://api.siliconflow.cn/v1', model: 'Qwen/Qwen2.5-7B-Instruct' }
};

const ENGINE_NAME = { tencent: '腾讯', google: 'Google', openai: 'AI', deepl: 'DeepL' };

const $ = (id) => document.getElementById(id);

let state = DEFAULTS;
let statusTimer = null;

function mergeSettings(base, extra) {
  const out = Object.assign({}, base, extra || {});
  out.openai = Object.assign({}, base.openai, (extra && extra.openai) || {});
  out.deepl = Object.assign({}, base.deepl, (extra && extra.deepl) || {});
  out.siteRules = Object.assign({}, base.siteRules, (extra && extra.siteRules) || {});
  if (!Array.isArray(out.siteRules.always)) out.siteRules.always = [];
  if (!Array.isArray(out.siteRules.never)) out.siteRules.never = [];
  return out;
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

function parseLines(value) {
  return String(value || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function showStatus(text, isError) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', !!isError);
  el.classList.add('show');
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => el.classList.remove('show'), 2800);
}

function syncEngineSections() {
  const engine = state.engine || 'google';
  document.querySelectorAll('.engine-card').forEach((card) => {
    card.classList.toggle('active', card.dataset.engine === engine);
  });
  $('openaiSection').hidden = engine !== 'openai';
  $('deeplSection').hidden = engine !== 'deepl';
  $('enginePill').textContent = ENGINE_NAME[engine] || engine;
}

function fill(settings) {
  const engineInput = document.querySelector('input[name="engine"][value="' + settings.engine + '"]');
  if (engineInput) engineInput.checked = true;

  $('targetLang').value = settings.targetLang;
  $('sourceLang').value = settings.sourceLang;
  $('displayMode').value = settings.displayMode;
  $('textStyle').value = settings.textStyle;
  $('fontSize').value = String(settings.fontSize);
  $('fontSizeValue').textContent = Number(settings.fontSize).toFixed(2) + '×';

  $('openaiBaseUrl').value = settings.openai.baseUrl || '';
  $('openaiKey').value = settings.openai.apiKey || '';
  $('openaiModel').value = settings.openai.model || '';
  $('deeplKey').value = settings.deepl.apiKey || '';

  $('autoTranslate').checked = !!settings.autoTranslate;
  $('translateDynamic').checked = settings.translateDynamic !== false;
  $('floatingBall').checked = settings.floatingBall !== false;
  $('selectionTranslate').checked = settings.selectionTranslate !== false;

  $('concurrency').value = String(settings.concurrency);
  $('concurrencyValue').textContent = String(settings.concurrency);

  const hasColor = !!settings.textColor;
  $('customColor').checked = hasColor;
  $('textColor').disabled = !hasColor;
  if (hasColor) $('textColor').value = settings.textColor;

  $('alwaysSites').value = (settings.siteRules.always || []).join('\n');
  $('neverSites').value = (settings.siteRules.never || []).join('\n');

  syncEngineSections();
}

function collect() {
  const engineInput = document.querySelector('input[name="engine"]:checked');
  return {
    engine: engineInput ? engineInput.value : 'google',
    targetLang: $('targetLang').value,
    sourceLang: $('sourceLang').value,
    displayMode: $('displayMode').value,
    textStyle: $('textStyle').value,
    fontSize: Number($('fontSize').value),
    textColor: $('customColor').checked ? $('textColor').value : '',
    autoTranslate: $('autoTranslate').checked,
    translateDynamic: $('translateDynamic').checked,
    floatingBall: $('floatingBall').checked,
    selectionTranslate: $('selectionTranslate').checked,
    concurrency: Number($('concurrency').value),
    openai: {
      baseUrl: $('openaiBaseUrl').value.trim(),
      apiKey: $('openaiKey').value.trim(),
      model: $('openaiModel').value.trim()
    },
    deepl: { apiKey: $('deeplKey').value.trim() },
    siteRules: {
      always: parseLines($('alwaysSites').value),
      never: parseLines($('neverSites').value)
    }
  };
}

async function save() {
  const data = collect();
  await chrome.storage.sync.set(data);
  state = mergeSettings(state, data);
  return data;
}

function renderTestResult(sample, output, error) {
  const box = $('testResult');
  box.hidden = false;
  box.textContent = '';

  const srcLabel = document.createElement('span');
  srcLabel.className = 'label';
  srcLabel.textContent = '原文';
  const src = document.createElement('div');
  src.className = 'src';
  src.textContent = sample;
  box.append(srcLabel, src);

  const outLabel = document.createElement('span');
  outLabel.className = 'label';
  outLabel.textContent = error ? '错误' : '译文';
  const out = document.createElement('div');
  out.className = 'out';
  if (error) out.style.color = '#c0392b';
  out.textContent = error || output;
  box.append(outLabel, out);
}

function bindPasswordToggle(buttonId, inputId) {
  const button = $(buttonId);
  const input = $(inputId);
  button.addEventListener('click', () => {
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    button.textContent = showing ? '显示' : '隐藏';
  });
}

async function init() {
  buildLangSelect();
  try {
    const stored = await chrome.storage.sync.get(null);
    state = mergeSettings(DEFAULTS, stored);
  } catch (_) {
    state = mergeSettings(DEFAULTS, {});
  }
  fill(state);

  document.querySelectorAll('input[name="engine"]').forEach((input) => {
    input.addEventListener('change', () => {
      state.engine = input.value;
      syncEngineSections();
    });
  });

  document.querySelectorAll('[data-preset]').forEach((button) => {
    button.addEventListener('click', () => {
      const preset = PRESETS[button.dataset.preset];
      if (!preset) return;
      $('openaiBaseUrl').value = preset.baseUrl;
      $('openaiModel').value = preset.model;
      showStatus('已填入 ' + button.textContent + ' 预设，记得保存', false);
    });
  });

  $('fontSize').addEventListener('input', () => {
    $('fontSizeValue').textContent = Number($('fontSize').value).toFixed(2) + '×';
  });

  $('concurrency').addEventListener('input', () => {
    $('concurrencyValue').textContent = $('concurrency').value;
  });

  $('customColor').addEventListener('change', () => {
    const enabled = $('customColor').checked;
    $('textColor').disabled = !enabled;
    if (enabled && !$('textColor').value) $('textColor').value = '#3b6ef6';
  });

  bindPasswordToggle('toggleOpenaiKey', 'openaiKey');
  bindPasswordToggle('toggleDeeplKey', 'deeplKey');

  $('saveBtn').addEventListener('click', async () => {
    const button = $('saveBtn');
    button.disabled = true;
    try {
      await save();
      showStatus('已保存 ✓ 新翻译会立即使用这些设置');
    } catch (err) {
      showStatus('保存失败：' + ((err && err.message) || err), true);
    } finally {
      button.disabled = false;
    }
  });

  $('testBtn').addEventListener('click', async () => {
    const button = $('testBtn');
    button.disabled = true;
    const target = $('targetLang').value;
    const sample =
      target === 'en'
        ? '翻译不是替换词语，而是把意思完整地带到另一种语言里。'
        : 'Translation is not about replacing words — it is about carrying meaning across.';
    showStatus('正在测试翻译…', false);
    try {
      const data = await save();
      const res = await chrome.runtime.sendMessage({
        type: 'translate',
        texts: [sample],
        engine: data.engine,
        to: data.targetLang
      });
      if (res && res.ok && res.results && res.results[0]) {
        renderTestResult(sample, res.results[0], '');
        showStatus('连接成功 ✓');
      } else {
        renderTestResult(sample, '', (res && res.error) || '未知错误');
        showStatus('测试失败', true);
      }
    } catch (err) {
      renderTestResult(sample, '', (err && err.message) || String(err));
      showStatus('测试失败', true);
    } finally {
      button.disabled = false;
    }
  });

  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === 's') {
      event.preventDefault();
      $('saveBtn').click();
    }
  });
}

document.addEventListener('DOMContentLoaded', () => {
  init().catch(() => {});
});
