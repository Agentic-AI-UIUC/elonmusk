// Preflight for CI and deploy.sh. Catches what `node --check` can't:
//   1. syntax of every file,
//   2. named imports that the target module doesn't export (the Dec 8 crash loop was one of these),
//   3. every src module actually loading (link errors, top-level throws),
// Lint (undefined names) and unit tests run separately: `npm run lint`, `npm test`.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, mkdtempSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const root = resolve(dirname(new URL(import.meta.url).pathname), '..');
const list = (d, re) => readdirSync(join(root, d)).filter((f) => re.test(f)).map((f) => join(root, d, f));
const files = [...list('src', /\.js$/), ...list('scripts', /\.(m?js)$/), ...list('test', /\.m?js$/)];
let bad = 0;
const fail = (m) => { console.error(`check: ${m}`); bad++; };

for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); } catch (e) { fail(`syntax error in ${f}\n${e.stderr}`); }
}
if (bad) process.exit(1);

// Static named-import check across src/ (index.js can't be imported without logging in, so this covers it).
const exportsOf = new Map();
const namesExported = (file) => {
  if (exportsOf.has(file)) return exportsOf.get(file);
  const s = readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of s.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([\w$]+)/gm)) names.add(m[1]);
  for (const m of s.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(',')) { const n = part.trim().split(/\s+as\s+/).pop(); if (n) names.add(n); }
  if (/^export\s+default\b/m.test(s)) names.add('default');
  const star = [...s.matchAll(/^export\s+\*\s+from\s+'(\.[^']+)'/gm)].map((m) => resolve(dirname(file), m[1]));
  exportsOf.set(file, names);
  for (const t of star) for (const n of namesExported(t)) names.add(n);
  return names;
};
for (const f of [...list('src', /\.js$/), ...list('scripts', /\.(m?js)$/)]) {
  const s = readFileSync(f, 'utf8');
  for (const m of s.matchAll(/^import\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s+from\s+'(\.[^']+)'/gm)) {
    const target = resolve(dirname(f), m[2]);
    let have;
    try { have = namesExported(target); } catch { fail(`${f}: imports missing file ${m[2]}`); continue; }
    for (const part of m[1].split(',')) {
      const n = part.trim().split(/\s+as\s+/)[0].trim();
      if (n && !have.has(n)) fail(`${f.replace(root + '/', '')}: imports { ${n} } from '${m[2]}', which doesn't export it`);
    }
  }
}

// Load every module for real, against a throwaway database, with no network jobs.
const env = { ...process.env, DB_PATH: join(mkdtempSync(join(tmpdir(), 'elon-check-')), 'check.db'), MEMORY_DISABLED: '1', LEARNING_DISABLED: '1' };
const mods = list('src', /\.js$/).map((f) => f.split('/').pop()).filter((f) => !['index.js', 'register-commands.js'].includes(f));
try {
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e',
    `for (const m of ${JSON.stringify(mods)}) { try { await import('./src/' + m); } catch (e) { console.error('load ' + m + ': ' + e.message); process.exitCode = 1; } } process.exit(process.exitCode || 0);`],
  { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });
} catch (e) { fail(`module load failed\n${String(e.stderr || e.message).split('\n').filter((l) => /^load |Error/.test(l)).join('\n')}`); }

// Public repo: no real Discord ids, and (when the private people directory is present locally) no
// member names or handles in anything git tracks. Placeholders (Ada, Grace, 000..., 1000...0N) are fine.
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter((f) => f && !/^knowledge\/.*\.json$|package-lock\.json$/.test(f));
const PUBLIC_IDS = new Set(['159985870458322944']); // MEE6, a public bot account used as a ban-by-id target
const NAMED_ON_PURPOSE = new Set(['rishabh', 'rishabh bansal', 'rishabhcli']); // the maintainer, named in the docs as the contact
const peopleFile = join(root, 'knowledge', 'people.json');
let people = [];
try {
  const raw = JSON.parse(readFileSync(peopleFile, 'utf8'));
  for (const p of Array.isArray(raw) ? raw : raw.people || Object.values(raw)) {
    if (p.name && /\s/.test(p.name.trim())) people.push(p.name.trim().toLowerCase());
    for (const h of [p.discord, p.handle, p.username]) if (h && String(h).length >= 5) people.push(String(h).toLowerCase());
  }
} catch { /* no people directory (CI, fresh clones): ids are still checked */ }
for (const f of tracked) {
  let s; try { s = readFileSync(join(root, f), 'utf8'); } catch { continue; }
  for (const m of s.match(/(?<![\d.])\d{17,20}(?![\d.])/g) || []) if (!/^0+$|^10{14,}\d{1,3}$/.test(m) && !PUBLIC_IDS.has(m)) fail(`${f}: looks like a real Discord id (${m.slice(0, 4)}…); use a placeholder`);
  const low = s.toLowerCase();
  for (const n of people) { if (NAMED_ON_PURPOSE.has(n)) continue; const re = new RegExp(`(^|[^a-z0-9_])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9_]|$)`); if (re.test(low)) fail(`${f}: names a real member ("${n.slice(0, 3)}…"); use a placeholder`); }
}

if (bad) process.exit(1);
console.log(`check ok: ${files.length} files parse, imports resolve, ${mods.length} modules load, no real ids${people.length ? ' or member names' : ''} in tracked files`);
