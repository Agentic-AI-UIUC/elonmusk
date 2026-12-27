import { DurableObject } from 'cloudflare:workers';
import { readToken } from '../../src/live-link.js';
import PAGE from './watch.html';

// One Durable Object per browser run. The bot connects out to it and sends JPEG frames and the step log; everyone with
// the link gets them over a WebSocket. When the run ends the bot uploads the sped-up video, which stays for KEEP_DAYS.
//   /w/<token>             the page          /w/<token>/ws          the feed
//   /w/<token>/replay.mp4  the video         /w/<token>/last.jpg    the last frame
//   /push/<run id>         the bot's side (a 'p' link in the Authorization header): WebSocket, PUT video, DELETE
const KEEP_DAYS = 30;
const MAX_VIDEO = 60 * 1024 * 1024, CHUNK = 1024 * 1024, MAX_FRAME = 4 * 1024 * 1024, MAX_VIEWERS = 300;
const plain = (status, text) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
const pageHeaders = (host) => ({
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self'; connect-src 'self' wss://" + host + "; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
});

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const [, area, id, rest = ''] = url.pathname.split('/');
    if (area === 'push') {
      const t = readToken(env.LIVE_SHARE_SECRET, (req.headers.get('authorization') || '').replace(/^Bearer /, ''));
      if (!t || t.kind !== 'p' || t.sessionId !== id) return plain(403, 'no');
      return env.RUNS.get(env.RUNS.idFromName(id)).fetch(new Request(`https://run/push/${rest}`, req));
    }
    if (area === 'w') {
      const t = readToken(env.LIVE_SHARE_SECRET, id);
      if (!t || t.kind !== 'w') return plain(404, 'This link has expired or was cut off when it was copied.');
      if (!['GET', 'HEAD'].includes(req.method)) return plain(405, 'no');
      if (!rest) return new Response(PAGE, { headers: pageHeaders(url.host) });
      return env.RUNS.get(env.RUNS.idFromName(t.sessionId)).fetch(new Request(`https://run/watch/${rest}`, req));
    }
    if (url.pathname === '/robots.txt') return plain(200, 'User-agent: *\nDisallow: /');
    return plain(url.pathname === '/' ? 200 : 404, 'Links to browser runs come from the bot in Discord.');
  },
};

export class LiveRun extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.viewers = new Set();
    this.bot = null;
    this.frame = null;
    ctx.blockConcurrencyWhile(async () => {
      this.sql = ctx.storage.sql;
      this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v BLOB)');
      this.sql.exec('CREATE TABLE IF NOT EXISTS video (i INTEGER PRIMARY KEY, data BLOB)');
      const s = this.read('state');
      this.state = s ? JSON.parse(s) : null;
      this.frame = this.read('frame');
    });
  }
  read(k) { return [...this.sql.exec('SELECT v FROM kv WHERE k = ?', k)][0]?.v ?? null; }
  write(k, v) { this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v); }
  tell(data) { for (const v of this.viewers) { try { v.send(data); } catch { this.viewers.delete(v); } } }
  page() { return JSON.stringify({ ...this.state, watching: this.viewers.size, connected: !!this.bot, gone: !this.bot && Date.now() - (this.state?.seenAt || 0) > 90_000, now: Date.now() }); }
  save() { if (this.state) this.write('state', JSON.stringify(this.state)); if (this.frame && !this.state?.hidden) this.write('frame', this.frame); }

  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === '/push/' && req.headers.get('upgrade') === 'websocket') return this.fromBot();
    if (pathname === '/push/replay' && req.method === 'PUT') return this.takeVideo(req);
    if (pathname === '/push/' && req.method === 'DELETE') {
      for (const v of this.viewers) { try { v.close(1000, 'gone'); } catch { /* already closed */ } }
      this.state = null; this.frame = null;
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return plain(200, 'gone');
    }
    if (!this.state) return plain(404, 'Nothing here yet.');
    if (pathname === '/watch/ws' && req.headers.get('upgrade') === 'websocket') return this.toViewer();
    if (pathname === '/watch/state') return new Response(this.page(), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
    if (pathname === '/watch/last.jpg') return this.frame ? new Response(this.frame, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'no-store' } }) : plain(404, 'No picture.');
    if (pathname === '/watch/replay.mp4') return this.video(req);
    return plain(404, 'Nothing here.');
  }

  async fromBot() {
    const [out, bot] = Object.values(new WebSocketPair());
    bot.accept();
    bot.binaryType = 'arraybuffer';
    try { this.bot?.close(1000, 'replaced'); } catch { /* already closed */ }
    this.bot = bot;
    await this.ctx.storage.setAlarm(Date.now() + KEEP_DAYS * 86400_000);
    let savedAt = 0;
    bot.addEventListener('message', ({ data }) => {
      if (typeof data === 'string') {
        if (data.length > 200_000) return;
        try { this.state = { ...this.state, ...JSON.parse(data), seenAt: Date.now() }; } catch { return; }
        if (this.state.hidden) this.frame = null;
        this.tell(this.page());
        if (Date.now() - savedAt > 5000 || ['done', 'stopped'].includes(this.state.status)) { savedAt = Date.now(); this.save(); }
      } else if (data.byteLength <= MAX_FRAME) {
        this.frame = data;
        this.tell(data);
      }
    });
    const gone = () => { if (this.bot === bot) { this.bot = null; if (this.state) this.state.seenAt = Date.now(); this.save(); this.tell(this.page()); } };
    bot.addEventListener('close', gone);
    bot.addEventListener('error', gone);
    return new Response(null, { status: 101, webSocket: out });
  }

  toViewer() {
    if (this.viewers.size >= MAX_VIEWERS) return plain(503, 'Too many people are watching right now.');
    const [out, v] = Object.values(new WebSocketPair());
    v.accept();
    this.viewers.add(v);
    const gone = () => { if (this.viewers.delete(v)) this.tell(this.page()); };
    v.addEventListener('close', gone);
    v.addEventListener('error', gone);
    this.tell(this.page());
    if (this.frame && !this.state.hidden) v.send(this.frame);
    try { this.bot?.send(JSON.stringify({ watching: this.viewers.size })); } catch { /* the bot is between connections */ }
    return new Response(null, { status: 101, webSocket: out });
  }

  async takeVideo(req) {
    const size = Number(req.headers.get('content-length') || 0);
    if (!size || size > MAX_VIDEO) return plain(413, 'too big');
    const all = new Uint8Array(await req.arrayBuffer());
    let info = {};
    try { info = JSON.parse(decodeURIComponent(req.headers.get('x-replay') || '%7B%7D')); } catch { /* plain video */ }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM video');
      for (let i = 0; i * CHUNK < all.length; i++) this.sql.exec('INSERT INTO video (i, data) VALUES (?, ?)', i, all.slice(i * CHUNK, (i + 1) * CHUNK));
    });
    this.state = { ...this.state, replay: { ...info, bytes: all.length } };
    this.save();
    this.tell(this.page());
    return plain(200, 'ok');
  }

  video(req) {
    const total = this.state.replay?.bytes;
    if (!total) return plain(404, 'No replay for this run.');
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
    let from = 0, to = total - 1;
    if (m && (m[1] || m[2])) {
      if (m[1]) { from = Number(m[1]); if (m[2]) to = Math.min(to, Number(m[2])); } else from = Math.max(0, total - Number(m[2]));
      if (from > to) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } });
    }
    const headers = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'content-length': String(to - from + 1), 'cache-control': 'private, max-age=86400', ...(m ? { 'content-range': `bytes ${from}-${to}/${total}` } : {}) };
    if (req.method === 'HEAD') return new Response(null, { status: m ? 206 : 200, headers });
    const { sql } = this;
    let i = Math.floor(from / CHUNK);
    const body = new ReadableStream({
      pull(c) {
        if (i * CHUNK > to) { c.close(); return; }
        const row = [...sql.exec('SELECT data FROM video WHERE i = ?', i)][0];
        if (!row) { c.close(); return; }
        const at = i * CHUNK;
        c.enqueue(new Uint8Array(row.data).slice(Math.max(0, from - at), Math.min(CHUNK, to + 1 - at)));
        i++;
      },
    });
    return new Response(body, { status: m ? 206 : 200, headers });
  }

  async alarm() { await this.ctx.storage.deleteAll(); this.state = null; this.frame = null; }
}
