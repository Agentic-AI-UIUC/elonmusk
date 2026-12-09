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

if (bad) process.exit(1);
console.log(`check ok: ${files.length} files parse, imports resolve, ${mods.length} modules load`);
