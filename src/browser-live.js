import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { liveUrl, makeToken } from './live-link.js';
import { publicAddress } from './browser-preview-share.js';
import { buildReplay } from './browser-replay.js';

// The live page of a Preview run (deploy/live-worker). The Mac connects out and sends the window's frames and the step
// log; nothing on the Mac listens for the public. When the run ends the same link plays it back sped up.
//
// A frame only leaves the Mac after the page passed the privacy check both before and after it was taken: no password,
// card or code field, no address with a token in it, no inbox or settings page of the bot's own accounts. Anything
// taken around a failed check is dropped.
const CHECK_MS = 700, KEEP_DAYS = 30;
export const liveShareReady = (b) => !!(b.shareUrl && b.shareSecret);

export async function startLive(run, config, { by = '', check = CHECK_MS } = {}) {
  const id = randomUUID();
  const link = liveUrl(config.shareUrl, makeToken(config.shareSecret, { sessionId: id, kind: 'w', ttlSec: KEEP_DAYS * 86400 }));
  const pushAt = `${config.shareUrl.replace(/\/+$/, '')}/push/${id}/`;
  const headers = () => ({ authorization: `Bearer ${makeToken(config.shareSecret, { sessionId: id, kind: 'p', ttlSec: 3 * 3600 })}` });
  await mkdir(config.shareDir, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(config.shareDir, 'run-'));
  const start = run.taskStartedAt, frames = [];
  let ws = null, ended = false, tries = 0, watching = 0;
  let pending = [], last = null, ok = null, hidden = false, stopFeed = null, timer = null, writing = Promise.resolve(), n = 0, final = null, pushTimer = null;

  const steps = () => run.state.steps.filter((s) => s.t >= start && !s.task).map(({ t, say }) => ({ t, say }));
  const state = () => ({
    status: final?.status || run.state.status, by, goal: run.state.goal, startedAt: start, endedAt: final?.at || null, hidden,
    url: hidden ? '' : publicAddress(run.state.url || ''), title: hidden ? '' : run.state.title, steps: steps(), summary: final?.summary || '', ...(final?.noReplay ? { noReplay: true } : {}),
  });
  const send = (data) => { if (ws?.readyState === 1) ws.send(data); };
  const update = () => { clearTimeout(pushTimer); pushTimer = setTimeout(() => send(JSON.stringify(state())), 120); };
  function connect() {
    if (ended) return;
    const w = ws = new WebSocket(pushAt.replace(/^http/, 'ws'), { headers: headers() });
    w.onopen = () => { tries = 0; w.send(JSON.stringify(state())); if (last && !hidden) w.send(last.buf); };
    w.onmessage = ({ data }) => { try { watching = JSON.parse(data).watching || 0; } catch { /* not for us */ } };
    w.onerror = () => {};
    w.onclose = () => { if (ws === w) ws = null; if (!ended && ++tries < 30) setTimeout(connect, Math.min(5000, 400 * tries)); };
  }

  function release(batch) {
    for (const f of batch) {
      // Long runs keep fewer frames, so the folder stays small.
      const apart = frames.length > 2400 ? 1200 : frames.length > 1200 ? 500 : 0;
      last = f;
      if (!frames.length || f.at - frames.at(-1).at >= apart) {
        const file = path.join(dir, `${String(++n).padStart(6, '0')}.jpg`);
        frames.push({ at: f.at, file });
        writing = writing.then(() => writeFile(file, f.buf, { mode: 0o600 })).catch(() => {});
      }
      // Same pace as they were taken, a moment later.
      setTimeout(() => { if (last && !hidden && f.at <= last.at && (ws?.bufferedAmount || 0) < 1.5e6) send(f.buf); }, Math.min(check, f.at - batch[0].at));
    }
  }
  const feed = () => { stopFeed?.(); pending = []; stopFeed = run.context.streamWindow((buf, at) => { pending.push({ buf, at }); if (pending.length > 160) pending.shift(); }, { fps: config.liveFps || 5 }); };
  let of = run.context;
  async function look() {
    const from = Date.now();
    let now = null; // null: couldn't tell (the page is mid-load), so hold the frames until the next look
    if (run.privateScreen) now = false;
    else try { now = await run.page.mayShare(); } catch { /* mid-load */ }
    if (now === null) return;
    const blank = !now && /^about:/.test(run.page?.url?.() || 'about:');
    if (now) {
      if (ok && of === run.context) { const batch = pending.filter((f) => f.at <= from); pending = pending.filter((f) => f.at > from); release(batch); }
      else { of = run.context; feed(); } // back from a private page or a reopened window: start from a frame taken now
    } else { pending = pending.filter((f) => f.at > Date.now()); last = null; }
    ok = now;
    if (hidden !== (!now && !blank)) { hidden = !now && !blank; update(); }
  }
  let looking = Promise.resolve();
  const loop = () => { timer = setTimeout(() => { looking = look().catch(() => {}).finally(() => { if (!final) loop(); }); }, check); };
  connect();
  looking = look().catch(() => {});
  loop();

  return {
    link, update,
    get last() { return last && !hidden ? last.buf : null; },
    get watching() { return watching; },
    async pause() { run.privateScreen = true; await looking; await look().catch(() => {}); },
    // Ends the live part right away. The promise in .replay settles later with the finished video, or null.
    async finish({ success, summary }) {
      clearTimeout(timer);
      await looking;
      await look().catch(() => {});
      await new Promise((r) => setTimeout(r, 250));
      await look().catch(() => {}); // the last screen needs a check after it too
      stopFeed?.(); pending = [];
      const enough = frames.length > 0 && !!config.ffmpeg;
      final = { at: Date.now(), status: success ? 'done' : 'stopped', summary: String(summary || '').slice(0, 4000), noReplay: !enough };
      clearTimeout(pushTimer);
      send(JSON.stringify(state()));
      const log = steps();
      const replay = (async () => {
        try {
          if (!enough) return null;
          await writing;
          const r = await buildReplay({ frames, steps: log, start, end: final.at, dir, ffmpeg: config.ffmpeg });
          const video = await readFile(r.file);
          const info = encodeURIComponent(JSON.stringify({ seconds: r.seconds, speed: r.speed, marks: r.marks }));
          const res = await fetch(`${pushAt}replay`, { method: 'PUT', headers: { ...headers(), 'content-type': 'video/mp4', 'x-replay': info }, body: video, signal: AbortSignal.timeout(90_000) });
          if (!res.ok) throw Error(`upload ${res.status}`);
          return { video, seconds: r.seconds, speed: r.speed };
        } catch (e) {
          console.warn('[browser] replay failed:', e.message);
          final.noReplay = true; send(JSON.stringify(state()));
          return null;
        } finally {
          ended = true;
          setTimeout(() => ws?.close(1000), 400).unref?.();
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      })();
      return { replay };
    },
  };
}
