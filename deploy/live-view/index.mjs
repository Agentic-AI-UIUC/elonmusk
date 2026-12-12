// The live page for Elon's browser runs (src/browser.js), served from a Lambda function URL.
//
//   GET  /w/<token>               watch page: the browser's screen and the step log, for any number of people
//   GET  /c/<token>               take-over page: AgentCore's interactive stream (one person at a time)
//   GET  /api/state/<token>       the run's state.json (status, goal, steps, summary)
//   GET  /api/frame/<token>       the latest screen frame (JPEG), 304 when unchanged
//   POST /api/handback/<token>    take-over only: tells the bot the person is done
//   GET  /dcvjs/...               the DCV web client the take-over page runs (from the AgentCore SDK's npm package)
//
// The bot writes live/<session>/state.json and frame.jpg to S3 while it works; this function only reads them,
// signs AgentCore's live-view URL for the take-over page, and writes handback.json. Tokens are HMAC-signed
// (live-link.mjs, the same file as src/live-link.js) with LIVE_VIEW_SECRET.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { readToken } from './live-link.mjs';
import { presign } from './sigv4.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SECRET = process.env.LIVE_VIEW_SECRET;
const BUCKET = process.env.LIVE_BUCKET;
const REGION = process.env.BROWSER_REGION || process.env.AWS_REGION;
const BROWSER_ID = process.env.BROWSER_ID;
const s3 = new S3Client({ region: process.env.BUCKET_REGION || process.env.AWS_REGION });
const pages = { w: fs.readFileSync(path.join(HERE, 'watch.html'), 'utf8'), c: fs.readFileSync(path.join(HERE, 'control.html'), 'utf8') };

const SECURITY = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};
const res = (statusCode, body, headers = {}) => ({ statusCode, headers: { ...SECURITY, 'cache-control': 'no-store', ...headers }, body });
const json = (code, obj) => res(code, JSON.stringify(obj), { 'content-type': 'application/json; charset=utf-8' });
const html = (code, body) => res(code, body, { 'content-type': 'text/html; charset=utf-8' });
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const boot = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');

const notice = (title, text) => html(404, `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0d10;color:#e7e9ee;font:15px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}div{max-width:420px;padding:24px;text-align:center}h1{font-size:18px;margin:0 0 8px}p{color:#9aa3b2;margin:0}</style><div><h1>${esc(title)}</h1><p>${esc(text)}</p></div>`);

async function getObj(key, ifNoneMatch) {
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key: key, ...(ifNoneMatch ? { IfNoneMatch: ifNoneMatch } : {}) }));
    return { body: Buffer.from(await r.Body.transformToByteArray()), etag: r.ETag, type: r.ContentType };
  } catch (e) {
    const code = e?.$metadata?.httpStatusCode;
    if (code === 304) return { notModified: true };
    if (code === 404 || code === 403 || e?.name === 'NoSuchKey' || e?.name === 'AccessDenied') return null;
    throw e;
  }
}
async function state(sid) {
  const o = await getObj(`live/${sid}/state.json`);
  if (!o) return null;
  try { return JSON.parse(o.body.toString('utf8')); } catch { return null; }
}

const TYPES = { '.js': 'application/javascript; charset=utf-8', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8' };
function staticFile(rel) {
  const clean = path.normalize(rel).replace(/^([/\\])+/, '');
  if (clean.startsWith('..') || clean.includes(`..${path.sep}`)) return null;
  const file = path.join(HERE, 'dcvjs', clean);
  if (!file.startsWith(path.join(HERE, 'dcvjs') + path.sep)) return null;
  const gz = `${file}.gz`;
  if (fs.existsSync(gz)) return { body: fs.readFileSync(gz).toString('base64'), gzip: true, type: TYPES[path.extname(file)] || 'application/octet-stream' };
  if (fs.existsSync(file)) return { body: fs.readFileSync(file).toString('base64'), gzip: false, type: TYPES[path.extname(file)] || 'application/octet-stream' };
  return null;
}

export const handler = async (event) => {
  const method = event?.requestContext?.http?.method || 'GET';
  const p = event?.rawPath || '/';
  try {
    if (p === '/' || p === '') return html(200, '<!doctype html><meta charset="utf-8"><title>Elon Musk live view</title><p style="font:15px system-ui;padding:24px">Live views of Elon Musk\'s browser runs. Open the link Elon posted in Discord.</p>');
    if (p === '/favicon.ico' || p === '/robots.txt') return p === '/robots.txt' ? res(200, 'User-agent: *\nDisallow: /\n', { 'content-type': 'text/plain' }) : res(404, '');

    if (p.startsWith('/dcvjs/') && method === 'GET') {
      const f = staticFile(p.slice('/dcvjs/'.length));
      if (!f) return res(404, 'not found', { 'content-type': 'text/plain' });
      return { statusCode: 200, isBase64Encoded: true, body: f.body, headers: { ...SECURITY, 'content-type': f.type, 'cache-control': 'public, max-age=604800, immutable', ...(f.gzip ? { 'content-encoding': 'gzip' } : {}) } };
    }

    const m = p.match(/^\/(w|c|api\/state|api\/frame|api\/handback)\/([A-Za-z0-9_.-]{20,200})$/);
    if (!m) return notice('Not found', 'That link is not a live view.');
    const [, route, token] = m;
    const t = readToken(SECRET, token);
    if (!t) return route.startsWith('api/') ? json(403, { error: 'expired or invalid link' }) : notice('Link expired', 'This live view link has expired or is not valid. Ask Elon for a new one.');

    if (route === 'w' || route === 'c') {
      if (method !== 'GET') return res(405, '');
      if (route !== t.kind) return notice('Wrong link', 'This link is for a different view.');
      const st = await state(t.sessionId);
      if (route === 'w') return html(200, pages.w.replace('__BOOT__', boot({ token, state: st })));
      // Take-over: only while the session is open. The signed URL lasts 300 s, enough to connect; a reload signs a new one.
      if (!st || st.closed) return notice('This run is over', 'The browser session has closed, so there is nothing to take over.');
      const creds = { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN };
      const host = `bedrock-agentcore.${REGION}.amazonaws.com`;
      const signedUrl = presign({ host, path: `/browser-streams/${BROWSER_ID}/sessions/${t.sessionId}/live-view`, service: 'bedrock-agentcore', region: REGION, credentials: creds, expiresIn: 300 });
      return html(200, pages.c.replace('__BOOT__', boot({ token, signedUrl, w: st.w || 1920, h: st.h || 1080, state: st })));
    }
    if (route === 'api/state') {
      const st = await state(t.sessionId);
      return st ? json(200, st) : json(404, { error: 'no state yet' });
    }
    if (route === 'api/frame') {
      const inm = event.headers?.['if-none-match'];
      const o = await getObj(`live/${t.sessionId}/frame.jpg`, inm);
      if (!o) return res(404, '');
      if (o.notModified) return { statusCode: 304, headers: { ...SECURITY, 'cache-control': 'no-store', etag: inm } };
      return { statusCode: 200, isBase64Encoded: true, body: o.body.toString('base64'), headers: { ...SECURITY, 'content-type': o.type || 'image/jpeg', 'cache-control': 'no-store', etag: o.etag || '' } };
    }
    if (route === 'api/handback') {
      if (method !== 'POST') return res(405, '');
      if (t.kind !== 'c') return json(403, { error: 'watch links cannot hand back' });
      await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: `live/${t.sessionId}/handback.json`, Body: JSON.stringify({ at: Date.now() }), ContentType: 'application/json' }));
      return json(200, { ok: true });
    }
    return notice('Not found', 'That link is not a live view.');
  } catch (e) {
    console.error(e);
    return route500(p);
  }
};
const route500 = (p) => (p.startsWith('/api/') ? json(500, { error: 'server error' }) : notice('Something broke', 'The live view hit an error. Try reloading in a moment.'));
