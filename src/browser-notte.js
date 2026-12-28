import { publicTarget } from './browser-local-network.js';
import { addressMayShow } from './browser-preview-share.js';
import { HIDE_INBOX, READ, SCROLL } from './browser-preview.js';
import { inPrivateArea, loadSignin, refreshSignin, savedSites, siteRoot } from './browser-signins.js';

// A Notte cloud browser, driven with Playwright over CDP. One session per requester and channel, clean at the start
// except for the sign-ins the owner saved for the bot's own accounts, the same rule as the Safari setup.
//
// Notte's own viewer link lets whoever holds it click and type, so it is never logged or posted. People watch on the
// bot's own page (browser-live.js), which only ever gets pictures.

const TAG = { app: 'elon-musk-bot' };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function notteApi(notte, method, path, body, timeout = 30_000) {
  const res = await fetch(`${notte.apiUrl.replace(/\/+$/, '')}${path}`, {
    method, headers: { authorization: `Bearer ${notte.apiKey}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* an error page */ }
  if (!res.ok) throw Object.assign(new Error(`Notte ${res.status}: ${String(j?.message || j?.detail || 'request failed').slice(0, 200)}`), { status: res.status });
  return j;
}

export function sessionRequest(config) {
  const { notte } = config;
  const max = Math.max(notte.maxMinutes, config.maxMinutes + 5);
  return {
    max_duration_minutes: max,
    // Longer than the bot keeps an idle browser, so the bot is the one that closes it. Notte's limit is 30.
    idle_timeout_minutes: Math.min(30, max, Math.ceil(config.keepOpenMin) + 5),
    viewport_width: config.width, viewport_height: config.height,
    proxies: notte.country ? [{ type: 'notte', country: notte.country }] : false,
    solve_captchas: true,
    os: 'macos', // one kind of computer every time: sites sign an account out when it changes
    record_session: false, log_session: false, // the bot makes its own replays, after its privacy check
    tags: TAG,
  };
}

const stop = (notte, id) => notteApi(notte, 'DELETE', `/sessions/${encodeURIComponent(id)}/stop`);

// Sessions a crash or restart left open. Called once at startup, when none of them can be ours.
export async function closeNotteOrphans(config) {
  const j = await notteApi(config.notte, 'GET', `/sessions?only_active=true&page_size=100&tags[app]=${TAG.app}`);
  const old = (j?.items || []).filter((s) => s.session_id && s.status !== 'closed');
  const done = await Promise.allSettled(old.map((s) => stop(config.notte, s.session_id)));
  return done.filter((r) => r.status === 'fulfilled').length;
}

// Saved cookies are in WebDriver's shape (expiry); Playwright has expires, -1 for a session cookie.
const SAME = { strict: 'Strict', lax: 'Lax', none: 'None' };
export const toPlaywright = ({ name, value, domain, path, secure, httpOnly, expiry, sameSite }, host) => ({
  name, value, domain: domain || host, path: path || '/', secure: !!secure, httpOnly: !!httpOnly, ...(expiry ? { expires: expiry } : {}),
  ...(SAME[String(sameSite || '').toLowerCase()] && (secure || !/^none$/i.test(sameSite)) ? { sameSite: SAME[String(sameSite).toLowerCase()] } : {}),
});
export const fromPlaywright = ({ expires, ...c }) => ({ ...c, ...(expires > 0 ? { expiry: Math.floor(expires) } : {}) });

const call = (src, args = []) => `(function(){${src}\n}).apply(null, ${JSON.stringify(args)})`;

// What browser.js asks of a page beyond Playwright's own: reading it whole, and the checks that keep private things
// off the public page.
function extend(page, context) {
  if (page.readAll) return page;
  const js = (src, args, ms = 15_000) => Promise.race([
    page.evaluate(call(src, args)),
    new Promise((_, no) => { setTimeout(() => no(new Error('The page took too long to answer.')), ms).unref?.(); }),
  ]);
  return Object.assign(page, {
    readAll: async ({ screens = 14 } = {}) => {
      await js(HIDE_INBOX).catch(() => {});
      let last = -1;
      for (let i = 0; i < screens; i++) {
        const [top, full, seen] = await js(SCROLL, ['down']);
        if (!full) break;
        await delay(420);
        if (top + seen >= full - 30 && top === last) break;
        last = top;
      }
      await delay(250);
      await js(HIDE_INBOX).catch(() => {});
      const r = await js(READ);
      await js(SCROLL, ['top']).catch(() => {});
      return r;
    },
    hideInbox: () => js(HIDE_INBOX, [], 4000).catch(() => {}),
    mayShare: async () => {
      const data = await js(`${HIDE_INBOX}return {url:location.href,hid,sensitive:Array.from(document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"],input[autocomplete^="cc-"]')).some(e=>e.getClientRects().length&&getComputedStyle(e).visibility==='visible')};`, [], 6000);
      if (!data?.url || data.sensitive || data.hid || inPrivateArea(data.url, context.signedIn)) return false;
      try { publicTarget(data.url); return addressMayShow(data.url); } catch { return false; }
    },
    // A redirect can end somewhere goto would have refused: never read or show it.
    leavePrivate: async () => {
      const url = page.url();
      if (/^about:/i.test(url)) return false;
      try { publicTarget(url); return false; } catch { /* not a public website */ }
      await page.goto('about:blank', { timeout: 8000 }).catch(() => {});
      return true;
    },
    labelAt: (x, y) => js('const e=document.elementFromPoint(arguments[0],arguments[1])?.closest("a,button,[role=button],[role=menuitem],input,summary");return e?(e.getAttribute("aria-label")||e.value||e.innerText||e.title||"").replace(/\\s+/g," ").trim().slice(0,160):"";', [Math.round(x), Math.round(y)]).catch(() => ''),
    signsBackIn: async (gone, ms = 12_000) => {
      const says = await js('return document.body?document.body.innerText.slice(0,600):"";').catch(() => '');
      if (!/signing you in|you.ll be signed in/i.test(says)) return false;
      for (const end = Date.now() + ms; Date.now() < end;) { await delay(600); if (gone(page.url())) { await delay(700); return true; } }
      return false;
    },
  });
}

// The page as it changes, a JPEG at a time, from whichever tab the run is on.
function streamPage(context, onFrame, { fps = 5, quality = 60 } = {}) {
  let over = false, cast = null, busy = false, sent = 0;
  const drop = async () => { const c = cast; cast = null; if (c) { await c.cdp.send('Page.stopScreencast').catch(() => {}); await c.cdp.detach().catch(() => {}); } };
  const look = async () => {
    if (over || busy) return;
    busy = true;
    try {
      const page = context.activePage?.();
      if (page && !page.isClosed() && cast?.page !== page) {
        await drop();
        const cdp = await context.newCDPSession(page);
        const mine = cast = { cdp, page };
        cdp.on('Page.screencastFrame', (f) => {
          cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
          const now = Date.now();
          if (over || cast !== mine || now - sent < 1000 / fps) return;
          sent = now;
          onFrame(Buffer.from(f.data, 'base64'), now);
        });
        await cdp.send('Page.startScreencast', { format: 'jpeg', quality, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });
      }
    } catch { cast = null; } finally { busy = false; }
  };
  const timer = setInterval(look, 400);
  timer.unref?.();
  look();
  return () => { over = true; clearInterval(timer); drop(); };
}

// The owner signs one of the bot's accounts in by hand: open(link) gets Notte's viewer link, which can type, so it only
// ever goes to the owner's own screen. Returns the site once its login cookie is there, or ''.
export async function signInByHand(config, { url, done, save, open, minutes = 10 }) {
  const { chromium } = await import('playwright-core');
  const s = await notteApi(config.notte, 'POST', '/sessions/start', { ...sessionRequest(config), max_duration_minutes: minutes + 5, idle_timeout_minutes: Math.min(30, minutes + 5) }, 60_000);
  let remote;
  try {
    remote = await chromium.connectOverCDP(s.cdp_url, { timeout: 45_000 });
    const context = remote.contexts()[0];
    const page = context.pages()[0] || await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
    await open(s.viewer_url);
    for (const end = Date.now() + minutes * 60_000; Date.now() < end;) {
      await delay(2000);
      const cookies = (await context.cookies()).map(fromPlaywright);
      if (done(cookies)) { await delay(3000); return await save(url, (await context.cookies()).map(fromPlaywright)); }
    }
    return '';
  } finally {
    await remote?.close().catch(() => {});
    await stop(config.notte, s.session_id).catch(() => {});
  }
}

export async function openNotteBrowser(config) {
  const { chromium } = await import('playwright-core');
  const { notte } = config;
  const s = await notteApi(notte, 'POST', '/sessions/start', sessionRequest(config), 60_000);
  if (!s?.session_id || !s.cdp_url) throw new Error('Notte did not start a browser.');
  let remote;
  try {
    remote = await chromium.connectOverCDP(s.cdp_url, { timeout: 45_000 });
    const context = remote.contexts()[0] || await remote.newContext();
    context.signedIn = [];
    const cookies = context.cookies.bind(context);
    context.cookies = async (...a) => (await cookies(...a)).map(fromPlaywright);
    for (const site of await savedSites(config.previewSignins)) {
      const saved = await loadSignin(config.previewSignins, site);
      if (!saved) continue;
      await context.addCookies(saved.cookies.map((c) => toPlaywright(c, saved.host)))
        .then(() => context.signedIn.push(saved.site), (e) => console.warn(`[browser] could not restore the ${site} sign-in: ${e.message.split('\n')[0]}`));
    }
    for (const p of context.pages()) extend(p, context);
    context.on('page', (p) => extend(p, context));
    context.streamWindow = (onFrame, opts) => streamPage(context, onFrame, opts);
    const page = extend(context.pages()[0] || await context.newPage(), context);
    let over = false;
    const browser = {
      isConnected: () => !over && remote.isConnected(),
      async close() {
        if (over) return;
        // Sites rotate their cookies: hand the current ones back before the session goes.
        try {
          const url = context.activePage?.()?.url?.() || '';
          if (/^https:/.test(url) && context.signedIn.includes(siteRoot(new URL(url).hostname))) await refreshSignin(config.previewSignins, url, await context.cookies());
        } catch { /* keep the saved ones */ }
        over = true;
        await Promise.race([remote.close().catch(() => {}), delay(3000)]);
        await stop(notte, s.session_id).catch((e) => console.warn('[browser] Notte stop failed:', e.message));
      },
    };
    return { browser, context, page };
  } catch (e) {
    await remote?.close().catch(() => {});
    await stop(notte, s.session_id).catch(() => {});
    // Playwright puts the address it dialled, with its key, in connection errors.
    throw new Error(String(e.message).split('\n')[0].replace(/wss?:\/\/\S+/g, 'the browser'));
  }
}

// Ranked web results. Search engines turn cloud addresses away, so a hosted bot asks Notte first.
export async function notteSearch(notte, query, n, recency) {
  const days = { day: 1, week: 7, month: 31 }[recency];
  const from = days ? new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10) : null;
  const j = await notteApi(notte, 'POST', '/search', { q: query, depth: 'standard', outputType: 'searchResults', maxResults: n, ...(from ? { fromDate: from } : {}) }, 15_000);
  const out = [];
  for (const r of j?.results || []) {
    if (!/^https?:\/\//.test(r?.url || '') || out.some((o) => o.url === r.url)) continue;
    const words = (x, max) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, max);
    out.push({ title: words(r.name, 200) || r.url, url: r.url, snippet: words(r.content, 320) });
    if (out.length >= n) break;
  }
  return out;
}
