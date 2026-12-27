import http from 'node:http';
import { readFile } from 'node:fs/promises';

const runs = new Map();
let viewer;
export function registerLocalView(run) {
  if (!viewer) return false;
  runs.set(run.sid, run);
  return true;
}
export function unregisterLocalView(run) { runs.delete(run.sid); }
// Signing the bot in to a site (browser.js): open, list, forget, save, cancel.
let desk = null;
export function setSigninDesk(d) { desk = d; }

async function body(req) {
  if (req.headers['content-type'] !== 'application/json') throw Error('expected JSON');
  let input = '';
  for await (const chunk of req) {
    input += chunk;
    if (Buffer.byteLength(input) > 8192) throw Error('input too long');
  }
  return JSON.parse(input);
}
function send(res, code, value, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; img-src 'self' blob:; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
  res.end(type.startsWith('application/json') ? JSON.stringify(value) : value);
}
function allowedKey(k) { return /^[a-zA-Z0-9]$|^(?:Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Space|Home|End|PageUp|PageDown|Shift\+Tab|(?:Meta|Control)\+[acvxz])$/.test(k); }
async function applyInput(run, a) {
  const page = run.page;
  if (!page || page.isClosed()) throw Error('no page');
  if (a.action === 'back') { await page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 }); return; }
  if (a.action === 'tab') { const p = run.context.pages()[Number(a.index)]; if (!p) throw Error('no tab'); run.page = p; return; }
  const size = page.viewportSize();
  if (a.action === 'click') {
    if (!size || !Number.isFinite(a.x) || !Number.isFinite(a.y) || a.x < 0 || a.y < 0 || a.x >= size.width || a.y >= size.height) throw Error('invalid point');
    await page.mouse.click(a.x, a.y); return;
  }
  if (a.action === 'scroll') { await page.mouse.wheel(0, a.direction === 'up' ? -470 : 470); return; }
  if (a.action === 'type' && typeof a.text === 'string' && a.text.length <= 2000) { await page.keyboard.insertText(a.text); return; }
  if (a.action === 'key' && typeof a.key === 'string' && allowedKey(a.key)) { await page.keyboard.press(a.key); return; }
  throw Error('unknown action');
}

export async function startLocalView(port) {
  if (viewer) return viewer.url;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid Mac browser viewer port.');
  const host = `127.0.0.1:${port}`;
  const url = `http://${host}`;
  const assets = new Map();
  for (const [route, name, type] of [['/', 'view.html', 'text/html; charset=utf-8'], ['/view.js', 'view.js', 'text/javascript; charset=utf-8'], ['/view.css', 'view.css', 'text/css; charset=utf-8']]) {
    assets.set(route, [await readFile(new URL(`../deploy/mac/${name}`, import.meta.url)), type]);
  }
  const server = http.createServer(async (req, res) => {
    if (req.headers.host !== host || req.headers['sec-fetch-site'] === 'cross-site' || !['GET', 'POST'].includes(req.method)) { send(res, 403, { error: 'Local viewer only.' }); return; }
    if (req.method === 'POST' && req.headers.origin !== url) { send(res, 403, { error: 'Open the local viewer first.' }); return; }
    const pathname = new URL(req.url, url).pathname;
    try {
      if (req.method === 'GET' && assets.has(pathname)) { const [buffer, type] = assets.get(pathname); send(res, 200, buffer, type); return; }
      if (req.method === 'GET' && pathname === '/api/state') {
        send(res, 200, [...runs.values()].map((r) => ({ id: r.sid, status: r.state.status, title: r.state.title, goal: r.state.goal, steps: r.state.steps.slice(-18).map((s) => s.say), tabs: r.context?.pages().length || 0, viewport: r.page?.viewportSize?.() || null, signin: r.signin ? { ...r.signin } : null, feed: !!r.context?.streamWindow, canControl: r.state.status === 'waiting' && Date.now() < (r.handoffUntil || 0) })));
        return;
      }
      if (req.method === 'GET' && pathname === '/api/signins') { send(res, 200, desk?.list() || { known: [], saved: [] }); return; }
      if (req.method === 'POST' && pathname === '/api/signins') {
        const a = await body(req);
        try {
          if (a.forget) { await desk.forget(String(a.forget)); send(res, 200, { ok: true }); } else send(res, 200, { id: await desk.open(String(a.site || '').trim().slice(0, 300)) });
        } catch (e) { send(res, 409, { error: String(e.message || 'That did not work.').split('\n')[0].slice(0, 200) }); }
        return;
      }
      const match = pathname.match(/^\/api\/([\w-]+)\/(frame|input|feed)$/);
      const run = match && runs.get(match[1]);
      if (!run || run.closed) { send(res, 404, { error: 'Browser is closed.' }); return; }
      if (match[2] === 'frame' && req.method === 'GET') {
        if (run.viewerFrameBusy) { send(res, 409, { error: 'Frame is being captured.' }); return; }
        run.viewerFrameBusy = true;
        try {
          const full = run.preview && run.state.status !== 'waiting' ? await run.context.captureWindow() : null;
          if (full) send(res, 200, full, 'image/png');
          else if (run.preview) send(res, 200, await run.page.screenshot({type:'png'}),'image/png');
          else send(res, 200, await run.page.screenshot({ type: 'jpeg', quality: 62, timeout: 3500 }), 'image/jpeg');
        } finally { run.viewerFrameBusy = false; }
        return;
      }
      // The window as it changes, for the page's <img>. Same machine only, like everything here.
      if (match[2] === 'feed' && req.method === 'GET' && run.context.streamWindow) {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
        const stop = run.context.streamWindow((jpg) => {
          if (res.writableLength > 3e6) return;
          // The browser shows a part once the next boundary arrives, so each frame closes itself.
          res.write(Buffer.concat([Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`), jpg, Buffer.from('\r\n--frame\r\n')]));
        }, { fps: 10, side: 1400, quality: 0.7 });
        res.once('close', stop);
        return;
      }
      if (match[2] === 'input' && req.method === 'POST') {
        if (run.state.status !== 'waiting' || Date.now() >= (run.handoffUntil || 0) || run.viewerInputBusy) { send(res, 409, { error: 'Control is only available while the bot is waiting.' }); return; }
        run.viewerInputBusy = true;
        try {
          const a = await body(req);
          if (run.signin) run.signin.touchedAt = Date.now();
          if (Date.now() >= run.handoffUntil || run.state.status !== 'waiting') throw Error('handoff expired');
          if (run.signin && a.action === 'save') { const site = await desk.save(run); if (!site) { send(res, 409, { error: 'It does not look signed in yet.' }); return; } } else if (run.signin && a.action === 'cancel') await desk.cancel(run);
          else if (a.action === 'handback') run.finishHandoff?.(true);
          else await applyInput(run, a);
          send(res, 200, { ok: true });
        } finally { run.viewerInputBusy = false; }
        return;
      }
      send(res, 404, { error: 'Not found.' });
    } catch { if (!res.headersSent) send(res, 400, { error: 'The browser could not complete that action.' }); else res.end(); }
  });
  server.requestTimeout = 60_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  server.unref();
  viewer = { url, server };
  return url;
}
