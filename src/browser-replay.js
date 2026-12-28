import { execFile } from 'node:child_process';
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

// The sped-up video of a browser run: the frames people were shown, the waits between them cut short, and a bar with
// the step and the real clock. Needs ffmpeg (BROWSER_FFMPEG).
export const W = 1280, H = 800, BAR = 56, HOLD = 1.8, FPS = 30;

// frames: [{ at, file }] in order. Returns what to show and for how long, plus marks that pair real times with places
// in the video (the page uses them to jump to a step).
export function timeline(frames, start, end, { still = 900 } = {}) {
  if (!frames.length) return null;
  end = Math.max(end, frames.at(-1).at + 1);
  const gaps = frames.map((f, i) => Math.min(still, Math.max(1, (frames[i + 1]?.at ?? end) - f.at)));
  const total = gaps.reduce((a, b) => a + b, 0) / 1000;
  const want = Math.min(45, Math.max(5, (end - start) / 6000));
  const k = Math.max(1, total / want);
  const shots = [];
  let owed = 0, at = 0;
  for (const [i, f] of frames.entries()) {
    owed += gaps[i] / 1000 / k;
    // Shorter than one video frame: skip it, its time goes to the next one. The last frame always stays.
    if (owed < 1 / FPS && i < frames.length - 1) continue;
    shots.push({ ...f, dur: owed, v: at });
    at += owed; owed = 0;
  }
  shots.at(-1).dur += HOLD;
  const every = Math.ceil(shots.length / 240);
  const marks = [[start, 0], ...shots.filter((_, i) => i && i % every === 0).map((s) => [s.at, Math.round(s.v * 1000) / 1000]), [end, Math.round(at * 1000) / 1000]];
  return { shots, marks, seconds: Math.round((at + HOLD) * 10) / 10, speed: Math.max(1, Math.round((end - start) / 100 / at) / 10) };
}

// A page that only blinks (an ad, a counter) sends frames that look the same. Those are dropped, so the wait gets cut.
export async function distinct(frames) {
  let sharp;
  try { ({ default: sharp } = await import('sharp')); } catch { return frames; }
  const keep = [];
  let before = null;
  for (const [i, f] of frames.entries()) {
    const px = await sharp(f.file).resize(64, 40, { fit: 'fill' }).greyscale().raw().toBuffer().catch(() => null);
    let moved = Infinity;
    if (px && before) { let n = 0; for (let k = 0; k < px.length; k++) if (Math.abs(px[k] - before[k]) > 14) n++; moved = n; }
    if (moved < 12 && i < frames.length - 1) continue; // under half a percent of the picture
    before = px || before;
    keep.push(f);
  }
  return keep;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`).replace(/[^\P{C}\t]/gu, ' ');
const clock = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
export function captionSvg({ text, elapsed, speed, done }) {
  const t = String(text || '');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${BAR}"><rect width="${W}" height="${BAR}" fill="#131416"/><rect width="${W}" height="3" fill="#2c2f34"/><rect width="${Math.round(W * Math.min(1, Math.max(0, done)))}" height="3" fill="#ff6b35"/>
<text x="22" y="37" font-family="Helvetica Neue, Helvetica, Arial, Liberation Sans" font-size="21" fill="#ececea">${esc(t.length > 88 ? `${t.slice(0, 87).trimEnd()}…` : t)}</text>
<text x="${W - 92}" y="37" text-anchor="end" font-family="Helvetica Neue, Helvetica, Arial, Liberation Sans" font-size="19" fill="#989ca3">${clock(elapsed)}</text>
<text x="${W - 22}" y="37" text-anchor="end" font-family="Helvetica Neue, Helvetica, Arial, Liberation Sans" font-size="19" fill="#ececea">${speed}x</text></svg>`;
}
async function captions(shots, steps, { start, end, speed, dir }) {
  const { Resvg } = await import('@resvg/resvg-js');
  const made = new Map(), out = [];
  const grain = Math.max(1000, (end - start) / 240); // the clock moves in steps on long runs, to draw fewer bars
  for (const s of shots) {
    const step = steps.findLast((x) => x.t <= s.at + 150)?.say || 'Opening Safari';
    const elapsed = Math.min(end - start, Math.floor((s.at - start) / grain) * grain);
    const key = `${step}|${elapsed}`;
    if (!made.has(key)) {
      const file = path.join(dir, `bar-${made.size}.png`);
      await writeFile(file, new Resvg(captionSvg({ text: step, elapsed, speed, done: (s.at - start) / Math.max(1, end - start) }), { font: { loadSystemFonts: true, defaultFontFamily: 'Helvetica Neue' } }).render().asPng());
      made.set(key, file);
    }
    out.push(made.get(key));
  }
  return out;
}
// The concat reader drops the last entry's time unless the file is listed again.
const list = (rows) => `ffconcat version 1.0\n${rows.map(([f, d]) => `file '${f.replaceAll("'", "'\\''")}'\nduration ${d.toFixed(4)}`).join('\n')}\nfile '${rows.at(-1)[0].replaceAll("'", "'\\''")}'\n`;

export async function buildReplay({ frames, steps, start, end, dir, ffmpeg = 'ffmpeg' }) {
  const t = timeline(await distinct(frames), start, end);
  if (!t) return null;
  const bars = await captions(t.shots, steps, { start, end, speed: t.speed, dir });
  await writeFile(path.join(dir, 'frames.txt'), list(t.shots.map((s) => [s.file, s.dur])));
  await writeFile(path.join(dir, 'bars.txt'), list(t.shots.map((s, i) => [bars[i], s.dur])));
  const out = path.join(dir, 'replay.mp4');
  const fit = `scale=${W}:${H}:force_original_aspect_ratio=decrease:out_range=tv,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=0x131416,setsar=1,fps=${FPS},format=yuv420p`;
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'frames.txt'), '-f', 'concat', '-safe', '0', '-i', path.join(dir, 'bars.txt'),
    '-filter_complex', `[0:v]${fit}[a];[1:v]scale=${W}:${BAR}:out_range=tv,setsar=1,fps=${FPS},format=yuv420p[b];[a][b]vstack=shortest=1[v]`, '-map', '[v]', '-t', String(t.seconds),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '25', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-movflags', '+faststart', '-an', out];
  await new Promise((resolve, reject) => execFile(ffmpeg, args, { timeout: 240_000 }, (e, _o, err) => (e ? reject(Error(`ffmpeg: ${String(err || e.message).trim().split('\n').at(-1).slice(0, 200)}`)) : resolve())));
  return { file: out, bytes: (await stat(out)).size, seconds: t.seconds, speed: t.speed, marks: t.marks };
}
