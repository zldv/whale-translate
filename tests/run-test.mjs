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

    ws.addEventListener('error', (event) => reject(new Error('WS error: ' + event.message)));

    ws.addEventListener('open', () => {
      const api = {
        ws,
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
      };
      resolve(api);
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
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (result.exceptionDetails) {
    throw new Error('evaluate failed: ' + JSON.stringify(result.exceptionDetails.exception));
  }
  return result.result.value;
}

async function waitFor(cdp, expression, timeout = 20000) {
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

function rectOf(selectorExpr) {
  return `(() => {
    const host = document.getElementById('wt-ui-host');
    if (!host || !host.shadowRoot) return null;
    const node = ${selectorExpr};
    if (!node || node.hidden) return null;
    const r = node.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
  })()`;
}

async function main() {
  const extensionPath = fileURLToPath(new URL('..', import.meta.url));
  const version = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json());
  const browser = await connect(version.webSocketDebuggerUrl);
  const loaded = await browser.send('Extensions.loadUnpacked', { path: extensionPath });
  console.log('扩展已加载:', loaded.id);
  browser.close();

  const targets = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
  const page = targets.find((t) => t.type === 'page' && String(t.url).includes(PAGE_MATCH));
  if (!page) {
    console.log('targets:', targets.map((t) => [t.type, t.url]));
    throw new Error('没有找到测试页面 target');
  }

  const cdp = await connect(page.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  await cdp.send('Page.reload', { ignoreCache: true });
  await sleep(2500);
  await waitFor(cdp, `document.readyState === 'complete'`, 15000);

  const injected = await waitFor(cdp, `!!document.getElementById('wt-ui-host')`, 20000);
  console.log('content script 注入:', injected);

  await sleep(600);

  const ball = await evaluate(cdp, rectOf(`host.shadowRoot.getElementById('ball')`));
  if (!ball) throw new Error('悬浮球没有出现（可能被设置隐藏）');
  console.log('悬浮球:', ball);

  await clickAt(cdp, ball.cx, ball.cy);
  await waitFor(cdp, `!document.getElementById('wt-ui-host').shadowRoot.getElementById('menu').hidden`, 5000);
  await sleep(250);

  const toggleItem = await evaluate(cdp, rectOf(`host.shadowRoot.querySelector('[data-act="toggle"]')`));
  console.log('菜单项:', toggleItem);
  await clickAt(cdp, toggleItem.cx, toggleItem.cy);

  const count = await waitFor(cdp, `document.querySelectorAll('.wt-translation').length + document.querySelectorAll('[data-wt-replaced]').length`, 60000);
  await sleep(1200);

  const report = await evaluate(
    cdp,
    `(() => {
      const blocks = [...document.querySelectorAll('.wt-translation')];
      return {
        total: blocks.length + document.querySelectorAll('[data-wt-replaced]').length,
        errors: blocks.filter(b => b.classList.contains('wt-error')).length,
        sample: blocks.slice(0, 4).map(b => b.textContent.slice(0, 80)),
        originalVisible: !!document.querySelector('p'),
        ballLabel: document.getElementById('wt-ui-host').shadowRoot.getElementById('ballText').textContent
      };
    })()`
  );
  console.log('翻译结果:', JSON.stringify(report, null, 2));

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('./screenshot.png', import.meta.url), Buffer.from(shot.data, 'base64'));

  /* 测试还原 */
  const ball2 = await evaluate(cdp, rectOf(`host.shadowRoot.getElementById('ball')`));
  await clickAt(cdp, ball2.cx, ball2.cy);
  await waitFor(cdp, `!document.getElementById('wt-ui-host').shadowRoot.getElementById('menu').hidden`, 5000);
  await sleep(250);
  const toggleItem2 = await evaluate(cdp, rectOf(`host.shadowRoot.querySelector('[data-act="toggle"]')`));
  await clickAt(cdp, toggleItem2.cx, toggleItem2.cy);
  await sleep(800);

  const restored = await evaluate(
    cdp,
    `({
      translations: document.querySelectorAll('.wt-translation').length + document.querySelectorAll('[data-wt-replaced]').length,
      orig: document.querySelectorAll('.wt-orig').length + document.querySelectorAll('[data-wt-replaced]').length,
      modes: document.querySelectorAll('[data-wt-mode]').length
    })`
  );
  console.log('还原检查:', JSON.stringify(restored));

  /* 划词翻译 */
  await evaluate(cdp, `(() => {
    const target = document.querySelectorAll('p')[1];
    const range = document.createRange();
    range.selectNodeContents(target);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    return true;
  })()`);
  await sleep(900);

  const selDebug = await evaluate(cdp, `(() => {
    const root = document.getElementById('wt-ui-host').shadowRoot;
    const btn = root.getElementById('selBtn');
    return {
      selection: window.getSelection().toString().slice(0, 30),
      selBtnHidden: btn.hidden,
      selBtnStyle: btn.getAttribute('style'),
      bubbleHidden: root.getElementById('bubble').hidden,
      toast: root.getElementById('toast').textContent
    };
  })()`);
  console.log('划词调试:', JSON.stringify(selDebug));

  const selBtn = await evaluate(cdp, rectOf(`host.shadowRoot.getElementById('selBtn')`));
  if (!selBtn) throw new Error('划词按钮没有出现');
  console.log('划词按钮:', selBtn);
  await clickAt(cdp, selBtn.cx, selBtn.cy);

  await waitFor(
    cdp,
    `(() => {
      const root = document.getElementById('wt-ui-host').shadowRoot;
      const body = root.getElementById('bubbleBody');
      return !root.getElementById('bubble').hidden && body.textContent.length > 3 && !body.classList.contains('loading');
    })()`,
    45000
  );

  const bubble = await evaluate(cdp, `(() => {
    const root = document.getElementById('wt-ui-host').shadowRoot;
    return {
      orig: root.getElementById('bubbleOrig').textContent.slice(0, 50),
      body: root.getElementById('bubbleBody').textContent.slice(0, 60),
      engine: root.getElementById('bubbleEngine').textContent
    };
  })()`);
  console.log('划词气泡:', JSON.stringify(bubble, null, 2));

  const shot2 = await cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('./screenshot-selection.png', import.meta.url), Buffer.from(shot2.data, 'base64'));

  const ok =
    report.total > 5 &&
    report.errors === 0 &&
    restored.translations === 0 &&
    restored.orig === 0 &&
    restored.modes === 0 &&
    bubble.body.length > 3 &&
    !bubble.body.includes('翻译中');

  console.log(ok ? 'TEST PASS' : 'TEST FAIL');
  cdp.close();
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error('TEST ERROR:', err.message);
  process.exit(1);
});
