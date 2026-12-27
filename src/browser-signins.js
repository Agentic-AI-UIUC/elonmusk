import { mkdir, readFile, readdir, writeFile, chmod, rename, rm } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

// Sign-ins for the bot's own accounts. The Mac's owner signs in by hand in the local viewer; the cookies stay in one
// private file per site and go back into later sessions. Passwords never pass through the bot.
const TWO_PART = /\.(?:co|com|org|net|ac|edu|gov)\.[a-z]{2}$/;
export function siteRoot(host) {
  const parts = String(host || '').toLowerCase().replace(/\.$/, '').split('.').filter(Boolean);
  if (parts.length < 2 || parts.some((x) => !/^[a-z\d-]+$/.test(x)) || /^\d+$/.test(parts.at(-1))) return '';
  return parts.slice(TWO_PART.test(`.${parts.join('.')}`) ? -3 : -2).join('.');
}
const usable = (c, site, now) => c?.name && typeof c.value === 'string' && siteRoot(String(c.domain || site).replace(/^\./, '')) === site && !(c.expiry && c.expiry * 1000 < now);
const fileOf = (root, site) => path.join(root, `${site}.json`);

// Where to sign in, and the cookie that only a signed-in session has. Any other site works too, without the check.
export const SIGNIN_SITES = {
  'linkedin.com': { name: 'LinkedIn', url: 'https://www.linkedin.com/login', cookie: 'li_at' },
  'x.com': { name: 'X', url: 'https://x.com/i/flow/login', cookie: 'auth_token' },
  'reddit.com': { name: 'Reddit', url: 'https://www.reddit.com/login/', cookie: 'reddit_session' },
  'instagram.com': { name: 'Instagram', url: 'https://www.instagram.com/accounts/login/', cookie: 'sessionid' },
};
export const siteName = (site) => SIGNIN_SITES[site]?.name || site;
export function hasSignin(url, cookies) {
  let site = '';
  try { site = siteRoot(new URL(url).hostname); } catch { return false; }
  const need = SIGNIN_SITES[site]?.cookie;
  return !!need && (cookies || []).some((c) => c?.name === need && c.value);
}

export async function loadSignin(root, host, now = Date.now()) {
  const site = siteRoot(host);
  if (!root || !site) return null;
  try {
    const saved = JSON.parse(await readFile(fileOf(root, site), 'utf8'));
    const cookies = saved.cookies.filter((c) => usable(c, site, now));
    return cookies.length ? { site, host: saved.host, cookies } : null;
  } catch { return null; }
}
export async function saveSignin(root, url, cookies, now = Date.now()) {
  const u = new URL(url);
  const site = siteRoot(u.hostname);
  const keep = (cookies || []).filter((c) => usable(c, site, now)).map(({ name, value, path: p, domain, secure, httpOnly, expiry, sameSite }) => ({ name, value, path: p, domain, secure, httpOnly, ...(expiry ? { expiry } : {}), ...(sameSite ? { sameSite } : {}) }));
  if (!root || !site || u.protocol !== 'https:' || !keep.length) return '';
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  const file = fileOf(root, site);
  await writeFile(`${file}.new`, JSON.stringify({ site, host: u.hostname, savedAt: now, cookies: keep }), { mode: 0o600 });
  await rename(`${file}.new`, file);
  return site;
}
// Sites rotate their cookies, so a session that ends on a signed-in site hands the current ones back. Never when a
// login cookie is gone: that session was signed out, and the saved one may still be good.
export async function refreshSignin(root, url, cookies, now = Date.now()) {
  const before = await loadSignin(root, new URL(url).hostname, now);
  if (!before) return '';
  const names = new Set((cookies || []).map((c) => c.name));
  const need = SIGNIN_SITES[before.site]?.cookie;
  if (need ? !names.has(need) : before.cookies.some((c) => c.httpOnly && !names.has(c.name))) return '';
  return saveSignin(root, url, cookies, now);
}
export async function savedSites(root) {
  try { return (await readdir(root)).filter((f) => /^[a-z\d.-]+\.json$/.test(f)).map((f) => f.slice(0, -5)); } catch { return []; }
}
export async function forgetSignin(root, site) { if (root && siteRoot(site) === site) await rm(fileOf(root, site), { force: true }); }
// The site showed its login page to a saved sign-in: say so until someone signs in again.
export async function markSignedOut(root, site, now = Date.now()) {
  if (!root || siteRoot(site) !== site) return;
  try {
    const file = fileOf(root, site), saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.signedOutAt) return;
    await writeFile(`${file}.new`, JSON.stringify({ ...saved, signedOutAt: now }), { mode: 0o600 });
    await rename(`${file}.new`, file);
  } catch { /* nothing saved */ }
}
// Names and dates only, never cookies. Sync, because the prompt is built in one go.
export function signinList(root) {
  try {
    return readdirSync(root).filter((f) => /^[a-z\d.-]+\.json$/.test(f)).map((f) => {
      const s = JSON.parse(readFileSync(path.join(root, f), 'utf8'));
      return { site: s.site, name: siteName(s.site), savedAt: s.savedAt, ok: !s.signedOutAt };
    });
  } catch { return []; }
}

// The bot's accounts are for reading public pages. Their inboxes, notifications and settings are nobody's business in
// a Discord server: a run that lands there is turned around, and those pages are never shown or read.
const PRIVATE_PATH = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:i\/)?(?:messaging|messages?|inbox|direct|dms?|chat|notifications?|settings|account|accounts|mypreferences|psettings|security|checkpoint|payments?|billing|wallet|mynetwork\/invit[\w-]*|invitation-manager|prefs|manage)(?:\/|$)/i;
export function inPrivateArea(url, signedIn = []) {
  try {
    const u = new URL(url);
    return signedIn.includes(siteRoot(u.hostname)) && (PRIVATE_PATH.test(u.pathname) || /^(?:chat|mail|messages?|accounts?|inbox)\./i.test(u.hostname));
  } catch { return false; }
}
export const LOGIN_WALL = /\/(?:authwall|login|uas\/login|signin|accounts\/login|i\/flow\/login)(?:[/?#]|$)/i;

// The site's own "finish setting up your account" screens. They are the owner's to fill in, and going to the page by its
// address gets past them (Dec 26: a run answered LinkedIn's location and student questions for the account).
export const SETUP_PAGE = /\/(?:onboarding|get-started)(?:\/|$|\?)/i;

// Things that act as the account. Reading is for everyone, these are for server operators.
const ACTS = /^\s*(?:invite\b.*\bto connect|connect|follow|unfollow|message|send|inmail|post|start a post|like|unlike|react|comment|reply|repost|retweet|quote|share|endorse|recommend|accept|ignore|withdraw|remove connection|easy apply|apply|join|leave|subscribe|upvote|downvote|vote|report|block|sign out|log ?out|save changes|delete|edit profile|add (?:section|profile))\b/i;
export const actsAsAccount = (label) => ACTS.test(String(label || '').replace(/^["“]|["”]$/g, ''));
