// Preflight for CI and deploy.sh. Catches what `node --check` can't:
//   1. syntax of every file,
//   2. named imports that the target module doesn't export (the Dec 8 crash loop was one of these),
//   3. every src module actually loading (link errors, top-level throws),
//   4. nothing private in git: no secrets, no database, no people directory, no MTS/exec notes.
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

// The repo is public on purpose: config, Discord ids and the club text are in git. What must never be:
// the private files, anything shaped like a token or key, a value from your local .env, or a line
// copied out of knowledge/internal-notes.md (MTS/exec context).
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
const PRIVATE = [/(^|\/)\.env$/, /(^|\/)\.env\.(?!example$)/, /^data\//, /\.db(-[a-z]+)?$/, /^deploy\/deploy\.env$/,
  /^knowledge\/people(\.linkedin)?\.json$/, /^knowledge\/(internal-notes\.md|exec-notes\.md|context-guards\.json)$/];
for (const f of tracked) if (PRIVATE.some((re) => re.test(f))) fail(`${f} is private and must not be in git: git rm --cached ${f}`);
const SECRET_SHAPES = [
  ['a Discord bot token', /\b[MNO][A-Za-z\d_-]{23,27}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}\b/],
  ['a Discord webhook URL', /discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]{30,}/],
  ['an xAI key', /\bxai-[A-Za-z\d]{30,}/],
  ['an OpenAI/Anthropic-style key', /\bsk-(?:proj-|ant-)?[A-Za-z\d_-]{32,}/],
  ['a Notion session (token_v2)', /\bv0\d(?:%3A|:)[A-Za-z0-9%_.:-]{100,}/],
  ['a Bedrock API key', /\b(?:ABSK[A-Za-z\d+/=]{40,}|bedrock-api-key-[A-Za-z\d+/=]{40,})/],
  ['an AWS access key id', /\b(?:AKIA|ASIA)[A-Z\d]{16}\b/],
  ['an AWS secret key', /aws_secret_access_key\s*[=:]\s*["']?[A-Za-z\d/+]{40}/i],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z\d]{36,}|github_pat_[A-Za-z\d_]{40,})/],
  ['a Slack token', /\bxox[abprs]-[A-Za-z\d-]{10,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];
const readOr = (f, d = '') => { try { return readFileSync(f, 'utf8'); } catch { return d; } };
const localSecrets = [];
for (const line of readOr(process.env.CHECK_ENV_FILE || join(root, '.env')).split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*["']?(.*?)["']?\s*$/);
  if (m && /TOKEN|KEY|SECRET|PASSWORD/.test(m[1]) && m[2].length >= 12) localSecrets.push([m[1], m[2]]);
}
const exampleNotes = new Set(readOr(join(root, 'knowledge', 'internal-notes.example.md')).split('\n').map((l) => l.trim()));
const notes = ['internal-notes.md', 'exec-notes.md', 'context-guards.json'].flatMap((f) => readOr(join(root, 'knowledge', f)).split('\n')).map((l) => l.trim()).filter((l) => l.length >= 24 && !exampleNotes.has(l));
let scanned = 0;
for (const f of tracked) {
  if (f === 'package-lock.json') continue;
  const s = readOr(join(root, f), null);
  if (s == null || s.includes('\u0000')) continue;
  scanned++;
  for (const [what, re] of SECRET_SHAPES) if (re.test(s)) fail(`${f}: contains what looks like ${what}`);
  for (const [k, v] of localSecrets) if (s.includes(v)) fail(`${f}: contains the value of ${k} from your .env`);
  for (const l of notes) if (s.includes(l)) fail(`${f}: contains private knowledge`);
}

if (bad) process.exit(1);
console.log(`check ok: ${files.length} files parse, imports resolve, ${mods.length} modules load, ${scanned} tracked files hold no secrets or internal notes`);
