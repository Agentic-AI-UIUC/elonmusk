const by = (id) => document.getElementById(id);
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text) e.textContent = text; if (cls) e.className = cls; return e; };
const post = async (url, data) => {
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    return { ok: r.ok, ...await r.json().catch(() => ({})) };
  } catch { return { ok: false, error: 'The bot is not running.' }; }
};
let sessions = [], active = null, feedOf = '', opening = false, saidUntil = 0;

// ---------- sign-ins ----------
async function drawSites() {
  const r = await fetch('/api/signins', { cache: 'no-store' }).then((x) => x.json()).catch(() => null);
  if (!r) return;
  const saved = new Map(r.saved.map((s) => [s.site, s]));
  const rows = [...r.known, ...r.saved.filter((s) => !r.known.some((k) => k.site === s.site))];
  const key = JSON.stringify([rows, r.saved, opening]);
  if (by('sites').dataset.key === key) return;
  by('sites').dataset.key = key;
  by('sites').replaceChildren(...rows.map(({ site, name }) => {
    const s = saved.get(site), li = el('li');
    const when = el('span', !s ? 'Not signed in' : s.ok ? `Signed in since ${new Date(s.savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : `${name} signed it out, sign in again`, s && !s.ok ? 'when bad' : 'when');
    const go = el('button', s ? 'Sign in again' : 'Sign in'); go.disabled = opening; go.onclick = () => signIn(site, name);
    li.append(el('b', name), when);
    if (s) { const x = el('button', 'Forget'); x.onclick = async () => { await post('/api/signins', { forget: site }); drawSites(); }; li.append(x); }
    li.append(go);
    return li;
  }));
}
async function signIn(site, name) {
  if (opening) return;
  opening = true; drawSites();
  by('said').textContent = `Opening ${name || site} in the bot's Safari…`;
  const r = await post('/api/signins', { site });
  opening = false;
  by('said').textContent = r.ok ? '' : r.error || 'That did not work.';
  await refresh(); drawSites();
  if (r.ok) { by('session').scrollIntoView({ block: 'start' }); by('stage').focus(); }
}
by('other').onsubmit = (e) => { e.preventDefault(); const v = by('site').value.trim(); if (v) signIn(v); };
if (location.hash.length > 1) { const site = decodeURIComponent(location.hash.slice(1)); history.replaceState(null, '', '/'); setTimeout(() => signIn(site), 300); }

// ---------- the window ----------
async function refresh() {
  let was = active;
  try { sessions = await fetch('/api/state', { cache: 'no-store' }).then((r) => r.json()); } catch { by('status').textContent = 'The bot is not running.'; return; }
  const pick = by('pick');
  if ([...pick.options].map((o) => o.value).join() !== sessions.map((s) => s.id).join()) {
    const v = pick.value;
    pick.replaceChildren(...sessions.map((s) => new Option((s.goal || 'Browser').slice(0, 80), s.id)));
    if (sessions.some((s) => s.id === v)) pick.value = v;
  }
  pick.hidden = sessions.length < 2;
  active = sessions.find((s) => s.signin) || sessions.find((s) => s.id === pick.value) || null;
  by('status').textContent = active ? (active.signin?.saved ? 'Signed in and saved' : active.status === 'waiting' ? 'Waiting for you' : active.status) : 'On, nothing running';
  by('session').hidden = !active;
  if (!active) { by('screen').removeAttribute('src'); feedOf = ''; if (was?.signin) { by('said').textContent = 'That window is closed. Saved sign-ins are listed above.'; drawSites(); } return; }
  by('title').textContent = active.goal || 'Browser';
  const mine = active.canControl;
  by('stage').classList.toggle('control', mine);
  by('back').hidden = !mine;
  by('done').hidden = !mine || !!active.signin;
  by('save').hidden = by('cancel').hidden = !active.signin;
  by('save').hidden ||= ['linkedin.com', 'x.com', 'reddit.com', 'instagram.com'].includes(active.signin?.site);
  if (Date.now() > saidUntil) by('hint').textContent = active.signin ? 'Click the window, then type or paste as usual. It saves by itself once you are signed in.' : mine ? 'Click the window, then type or paste as usual.' : 'Watching. The controls unlock when the bot asks for you.';
  by('steps').replaceChildren(...(active.signin ? [] : active.steps || []).map((s) => el('li', s)));
  if (feedOf !== active.id) { feedOf = active.id; by('screen').src = `/api/${active.id}/feed`; }
}
let line = Promise.resolve();
const send = (action) => { const id = active?.id; if (!id || !active.canControl) return line; line = line.then(() => post(`/api/${id}/input`, action)).then((r) => { if (!r.ok) { saidUntil = Date.now() + 5000; by('hint').textContent = r.error || 'That did not go through.'; } }); return line; };
// The picture is the whole window; clicks go to the page, which fills it below the toolbar.
by('stage').onclick = (e) => {
  const img = by('screen'), v = active?.viewport;
  if (!active?.canControl || !v?.width || !img.naturalWidth) return;
  const box = img.getBoundingClientRect(), fit = Math.min(box.width / img.naturalWidth, box.height / img.naturalHeight);
  const px = (e.clientX - box.left - (box.width - img.naturalWidth * fit) / 2) / fit, py = (e.clientY - box.top - (box.height - img.naturalHeight * fit) / 2) / fit;
  const k = img.naturalWidth / v.width, x = px / k, y = (py - (img.naturalHeight - v.height * k)) / k;
  if (x >= 0 && y >= 0 && x < v.width && y < v.height) { flush(); send({ action: 'click', x, y }); }
};
let typed = '', wait = null;
function flush() { clearTimeout(wait); if (typed) { const text = typed; typed = ''; send({ action: 'type', text }); } }
const KEYS = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
by('stage').onkeydown = (e) => {
  if (!active?.canControl || e.isComposing) return;
  if (e.metaKey || e.ctrlKey) { if (/^[ax]$/i.test(e.key)) { e.preventDefault(); flush(); send({ action: 'key', key: `Meta+${e.key.toLowerCase()}` }); } return; }
  if (KEYS.has(e.key)) { e.preventDefault(); flush(); send({ action: 'key', key: e.key === 'Tab' && e.shiftKey ? 'Shift+Tab' : e.key }); return; }
  if (e.key.length === 1) { e.preventDefault(); typed += e.key; clearTimeout(wait); wait = setTimeout(flush, 90); }
};
document.addEventListener('paste', (e) => { if (document.activeElement !== by('stage') || !active?.canControl) return; e.preventDefault(); flush(); const text = e.clipboardData.getData('text').replace(/[\r\n]+$/, ''); if (text) send({ action: 'type', text: text.slice(0, 2000) }); });
let rolled = 0;
by('stage').addEventListener('wheel', (e) => { if (!active?.canControl) return; e.preventDefault(); rolled += e.deltaY; if (Math.abs(rolled) > 120) { send({ action: 'scroll', direction: rolled < 0 ? 'up' : 'down' }); rolled = 0; } }, { passive: false });
by('back').onclick = () => send({ action: 'back' });
by('done').onclick = () => send({ action: 'handback' }).then(refresh);
by('save').onclick = () => send({ action: 'save' }).then(refresh);
by('cancel').onclick = () => send({ action: 'cancel' }).then(refresh);
by('pick').onchange = refresh;
refresh(); drawSites();
setInterval(refresh, 1500); setInterval(drawSites, 5000);
