import { setTimeout as sleep } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CDP_PORT = 9333;
const PAGE_MATCH = 'fixture.html';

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

async function waitFor(cdp, expression, timeout = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await evaluate(cdp, expression);
    if (value) return value;
    await sleep(300);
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

  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
  const pageTarget = targets.find((t) => t.type === 'page' && String(t.url).includes(PAGE_MATCH));
  const cdp = await connect(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  /* 在扩展页里写设置 */
  const extTarget = await browser.send('Target.createTarget', {
    url: `chrome-extension://${id}/popup/popup.html`
  });
  const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
  const extPage = list.find((t) => t.id === extTarget.targetId);
  const extCdp = await connect(extPage.webSocketDebuggerUrl);
  await extCdp.send('Runtime.enable');
  await sleep(500);
  await evaluate(extCdp, `chrome.storage.sync.set({ displayMode: 'replace' })`);
  await sleep(400);
  extCdp.close();

  /* 重新加载页面，开始翻译 */
  await cdp.send('Page.reload', { ignoreCache: true });
  await sleep(3000);
  await waitFor(cdp, `!!document.getElementById('wt-ui-host')`, 15000);

  const ball = await evaluate(cdp, rectOf(`host.shadowRoot.getElementById('ball')`));
  await clickAt(cdp, ball.cx, ball.cy);
  await waitFor(cdp, `!document.getElementById('wt-ui-host').shadowRoot.getElementById('menu').hidden`, 5000);
  await sleep(250);
  const item = await evaluate(cdp, rectOf(`host.shadowRoot.querySelector('[data-act="toggle"]')`));
  await clickAt(cdp, item.cx, item.cy);

  await waitFor(cdp, `document.querySelectorAll('.wt-translation').length >= 10`, 60000);
  await sleep(800);

  const replaceInfo = await evaluate(cdp, `(() => {
    const blocks = [...document.querySelectorAll('.wt-translation')];
    const p = document.querySelector('p');
    return {
      translations: blocks.length,
      errors: blocks.filter(b => b.classList.contains('wt-error')).length,
      origWrappers: document.querySelectorAll('.wt-orig').length,
      replaceModes: document.querySelectorAll('[data-wt-mode="replace"]').length,
      origDisplay: p.querySelector('.wt-orig') ? getComputedStyle(p.querySelector('.wt-orig')).display : 'none-found',
      translationDisplay: p.querySelector('.wt-translation') ? getComputedStyle(p.querySelector('.wt-translation')).display : 'none'
    };
  })()`);
  console.log('仅译文模式:', JSON.stringify(replaceInfo));

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('./screenshot-replace.png', import.meta.url), Buffer.from(shot.data, 'base64'));

  /* 动态内容：追加一段，等待自动补翻 */
  await evaluate(cdp, `(() => {
    const p = document.createElement('p');
    p.id = 'dyn';
    p.textContent = 'This paragraph was added after the page finished translating, so it tests dynamic content handling.';
    document.body.appendChild(p);
    return true;
  })()`);

  await waitFor(cdp, `!!document.querySelector('#dyn .wt-translation')`, 20000);
  const dynInfo = await evaluate(cdp, `(() => {
    const el = document.querySelector('#dyn .wt-translation');
    return { text: el.textContent.slice(0, 50), hasOrig: !!document.querySelector('#dyn .wt-orig') };
  })()`);
  console.log('动态内容:', JSON.stringify(dynInfo));

  const ok =
    replaceInfo.translations >= 10 &&
    replaceInfo.errors === 0 &&
    replaceInfo.origWrappers > 0 &&
    replaceInfo.replaceModes > 0 &&
    replaceInfo.origDisplay === 'none' &&
    replaceInfo.translationDisplay === 'block' &&
    dynInfo.text.length > 3;

  console.log(ok ? 'EXTRA TEST PASS' : 'EXTRA TEST FAIL');
  cdp.close();
  browser.close();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('EXTRA TEST ERROR:', err.message);
  process.exit(1);
});
