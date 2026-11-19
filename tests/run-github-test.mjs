import { setTimeout as sleep } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CDP_PORT = 9333;
const PAGE_URL = 'https://github.com/facebook/react';

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const pending = new Map();
    let nextId = 0;
    ws.addEventListener('error', () => reject(new Error('ws error')));
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          return new Promise((res, rej) => {
            const id = ++nextId;
            pending.set(id, { resolve: res, reject: rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try { ws.close(); } catch (_) {}
        }
      });
    });
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id != null && pending.has(msg.id)) {
        const job = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) job.reject(new Error(msg.error.message));
        else job.resolve(msg.result);
      }
    });
  });
}

async function evaluate(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r.result.value;
}

async function waitFor(cdp, expression, timeout = 60000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await evaluate(cdp, expression);
    if (value) return value;
    await sleep(500);
  }
  throw new Error('等待超时: ' + expression);
}

async function clickAt(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

const rectOf = (expr) => `(() => {
  const host = document.getElementById('wt-ui-host');
  const node = ${expr};
  if (!node || node.hidden) return null;
  const r = node.getBoundingClientRect();
  return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
})()`;

async function main() {
  const extensionPath = fileURLToPath(new URL('..', import.meta.url));
  const version = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json());
  const browser = await connect(version.webSocketDebuggerUrl);
  const { id } = await browser.send('Extensions.loadUnpacked', { path: extensionPath });
  console.log('ext:', id);

  /* 在扩展页写入显示方式 */
  const { targetId } = await browser.send('Target.createTarget', {
    url: `chrome-extension://${id}/popup/popup.html`
  });
  const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
  const extPage = list.find((t) => t.id === targetId);
  const extCdp = await connect(extPage.webSocketDebuggerUrl);
  await extCdp.send('Runtime.enable');
  await sleep(500);
  await evaluate(extCdp, `chrome.storage.sync.set({ displayMode: 'replace' })`);
  await sleep(300);
  extCdp.close();

  /* 找到 GitHub 页面 */
  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
  let pageTarget = targets.find((t) => t.type === 'page' && String(t.url).includes('github.com'));
  if (!pageTarget) {
    const created = await browser.send('Target.createTarget', { url: PAGE_URL });
    await sleep(3000);
    const l2 = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
    pageTarget = l2.find((t) => t.id === created.targetId);
  }
  console.log('page:', pageTarget.url);

  const cdp = await connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await sleep(2000);

  try {
    await waitFor(cdp, `!!document.getElementById('wt-ui-host')`, 60000);
  } catch (e) {
    const info = await evaluate(cdp, `({ title: document.title, ready: document.readyState, url: location.href, bodyLen: document.body ? document.body.innerHTML.length : 0 })`);
    console.log('页面状态:', JSON.stringify(info));
    const shot0 = await cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(new URL('./screenshot-github-fail.png', import.meta.url), Buffer.from(shot0.data, 'base64'));
    throw e;
  }
  await sleep(500);

  const ball = await evaluate(cdp, rectOf(`host.shadowRoot.getElementById('ball')`));
  await clickAt(cdp, ball.cx, ball.cy);
  await waitFor(cdp, `!document.getElementById('wt-ui-host').shadowRoot.getElementById('menu').hidden`, 5000);
  await sleep(250);
  const item = await evaluate(cdp, rectOf(`host.shadowRoot.querySelector('[data-act="toggle"]')`));
  await clickAt(cdp, item.cx, item.cy);

  await waitFor(cdp, `document.querySelectorAll('[data-wt-replaced]').length >= 12`, 90000);
  await sleep(10000);

  const report = await evaluate(cdp, `(() => {
    const replaced = document.querySelectorAll('[data-wt-replaced]').length;
    const blocks = document.querySelectorAll('.wt-translation').length;
    const errors = document.querySelectorAll('[data-wt-error]').length;
    const nav = document.querySelector('nav');
    const doc = document.documentElement;
    return {
      replaced,
      blocks,
      errors,
      navText: nav ? nav.innerText.replace(/\\s+/g, ' ').slice(0, 80) : '',
      overflowX: doc.scrollWidth > window.innerWidth + 3,
      scrollWidth: doc.scrollWidth,
      innerWidth: window.innerWidth,
      progressHidden: document.getElementById('wt-ui-host').shadowRoot.getElementById('progress').hidden
    };
  })()`);
  console.log('结果:', JSON.stringify(report, null, 2));

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('./screenshot-github.png', import.meta.url), Buffer.from(shot.data, 'base64'));

  /* 还原 */
  await sleep(500);
  const ball2 = await evaluate(cdp, rectOf(`host.shadowRoot.getElementById('ball')`));
  await clickAt(cdp, ball2.cx, ball2.cy);
  await waitFor(cdp, `!document.getElementById('wt-ui-host').shadowRoot.getElementById('menu').hidden`, 5000);
  await sleep(200);
  const item2 = await evaluate(cdp, rectOf(`host.shadowRoot.querySelector('[data-act="toggle"]')`));
  await clickAt(cdp, item2.cx, item2.cy);
  await sleep(800);

  const restored = await evaluate(cdp, `({
    replaced: document.querySelectorAll('[data-wt-replaced]').length,
    blocks: document.querySelectorAll('.wt-translation').length,
    errors: document.querySelectorAll('[data-wt-error]').length
  })`);
  console.log('还原:', JSON.stringify(restored));

  const ok = report.replaced >= 12 && report.blocks === 0 && report.errors === 0 &&
    restored.replaced === 0 && restored.blocks === 0 && restored.errors === 0;
  console.log(ok ? 'GITHUB TEST PASS' : 'GITHUB TEST FAIL');
  cdp.close();
  browser.close();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('GITHUB TEST ERROR:', err.message);
  process.exit(1);
});
