import { setTimeout as sleep } from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const CDP_PORT = 9333;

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

async function createTarget(browser, url, width, height) {
  const { targetId } = await browser.send('Target.createTarget', { url });
  await sleep(1200);
  const list = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`).then((r) => r.json());
  const target = list.find((t) => t.id === targetId);
  const cdp = await connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false
  });
  await sleep(800);
  return cdp;
}

async function main() {
  const extensionPath = fileURLToPath(new URL('..', import.meta.url));
  const version = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((r) => r.json());
  const browser = await connect(version.webSocketDebuggerUrl);
  const { id } = await browser.send('Extensions.loadUnpacked', { path: extensionPath });
  console.log('extension id:', id);

  const options = await createTarget(browser, `chrome-extension://${id}/options/options.html`, 1000, 1600);
  const optionsInfo = await options.send('Runtime.evaluate', {
    expression: `({ title: document.title, cards: document.querySelectorAll('.card').length, engineCards: document.querySelectorAll('.engine-card').length })`,
    returnByValue: true
  });
  console.log('options:', JSON.stringify(optionsInfo.result.value));
  const shotOptions = await options.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('./screenshot-options.png', import.meta.url), Buffer.from(shotOptions.data, 'base64'));
  options.close();

  const popup = await createTarget(browser, `chrome-extension://${id}/popup/popup.html`, 380, 560);
  const popupInfo = await popup.send('Runtime.evaluate', {
    expression: `({ title: document.title, status: document.getElementById('statusText').textContent, btn: document.getElementById('mainBtnText').textContent })`,
    returnByValue: true
  });
  console.log('popup:', JSON.stringify(popupInfo.result.value));
  const shotPopup = await popup.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(new URL('./screenshot-popup.png', import.meta.url), Buffer.from(shotPopup.data, 'base64'));
  popup.close();

  browser.close();
}

main().catch((err) => {
  console.error('UI TEST ERROR:', err.message);
  process.exit(1);
});
