#!/usr/bin/env node
// Runs the bot on a smol machine (smolmachines.com). See README.md next to this file.
//   node deploy/smol/deploy.mjs create     make the machine and its backup storage, bot off
//   node deploy/smol/deploy.mjs release    put the working tree live; goes back if it doesn't log in
//   node deploy/smol/deploy.mjs secrets    send the secrets file
//   node deploy/smol/deploy.mjs db <file>  put a database in place (bot must be off)
//   node deploy/smol/deploy.mjs signin <site>  sign one of the bot's accounts in by hand, e.g. linkedin.com
//   node deploy/smol/deploy.mjs on | off | status | logs [n] | backup <file> | run <command>
// Needs SMOL_API_KEY in the environment, or in the file SMOL_ENV_FILE names.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

const API = (process.env.SMOL_BASE_URL || 'https://api.smolmachines.com').replace(/\/+$/, '');
const NAME = process.env.SMOL_MACHINE || 'elon-musk-bot';
const STORE = `${NAME}-backups`;
const SECRETS = process.env.BOT_SECRETS_FILE || path.join(homedir(), 'Library/Application Support/ElonMuskBot/smol-secrets.env');
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const PRIVATE = ['people.json', 'people.linkedin.json', 'internal-notes.md', 'exec-notes.md', 'context-guards.json'];
const fromFile = (f) => (f && existsSync(f) ? readFileSync(f, 'utf8').match(/^(?:export )?SMOL_API_KEY=["']?([^"'\n]+)/m)?.[1] : '');
const key = process.env.SMOL_API_KEY || fromFile(process.env.SMOL_ENV_FILE);
if (!key) { console.error('Set SMOL_API_KEY, or SMOL_ENV_FILE to a file that has it.'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body, { raw = false, timeout = 120_000 } = {}) {
  for (let i = 0; ; i++) {
    const res = await fetch(`${API}${p}`, { method, headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'content-type': raw ? 'application/octet-stream' : 'application/json' }) }, ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }), signal: AbortSignal.timeout(timeout) });
    if (res.ok) { const b = Buffer.from(await res.arrayBuffer()); if (raw === 'get') return b; try { return JSON.parse(b.toString()); } catch { return null; } }
    const text = await res.text();
    let j = {}; try { j = JSON.parse(text); } catch { /* not a problem body */ }
    // An interrupted command may have half run, so only a refusal that never started is sent again.
    if (j.retryable && j.code !== 'machine_interrupted' && i < 5) { await sleep(1000 * Number(res.headers.get('retry-after') || 2)); continue; }
    throw Object.assign(new Error(`${method} ${p.replace(/\?.*/, '')}: ${res.status} ${j.detail || text.slice(0, 200)}`), { status: res.status });
  }
}
const find = async () => (await api('GET', `/v1/machines?name=${NAME}`))?.[0] || null;
const need = async () => { const m = await find(); if (!m) throw new Error(`No machine called ${NAME}. Run: create`); return m; };
// A command that fails still answers 200: its exit code is in the body.
async function sh(id, script, { timeout = 60, ok = false } = {}) {
  const r = await api('POST', `/v1/machines/${id}/exec`, { command: ['/bin/sh', '-c', script], timeoutSeconds: timeout }, { timeout: (timeout + 30) * 1000 });
  if (r.exitCode !== 0 && !ok) throw new Error(`Exit ${r.exitCode}: ${String(r.stderr || r.stdout || '').trim().slice(-800)}`);
  return String(r.stdout || '').trim();
}
const put = (id, to, data) => api('PUT', `/v1/machines/${id}/files/${to.replace(/^\//, '')}`, data, { raw: true, timeout: 300_000 });
const get = (id, from) => api('GET', `/v1/machines/${id}/files/${from.replace(/^\//, '')}`, undefined, { raw: 'get', timeout: 300_000 });
const RUNNING = "pgrep -f '[d]eploy/smol/run.mjs' >/dev/null";
const logins = (id) => sh(id, "grep -cF '[bot] logged in as' /workspace/logs/bot.log 2>/dev/null || true").then((n) => Number(n) || 0);
const stopBot = (id) => sh(id, `pkill -TERM -f '[d]eploy/smol/run.mjs'; for i in $(seq 1 70); do ${RUNNING} || exit 0; sleep 1; done; exit 1`, { timeout: 80 });
async function waitLogin(id, before) {
  for (let i = 0; i < 40; i++) { if (await logins(id) > before) return true; await sleep(1500); }
  return false;
}

async function create() {
  let m = await find();
  if (m) { console.log(`${NAME} exists already (${m.state}).`); return; }
  await api('POST', '/v1/filesystems', { name: STORE }).catch((e) => { if (e.status !== 409) throw e; });
  m = await api('POST', '/v1/machines', {
    name: NAME, labels: { app: NAME }, source: { type: 'image', reference: 'docker.io/library/node:26-bookworm-slim' },
    resources: { cpus: 2, memoryMb: 2048, diskGb: 12 }, network: { mode: 'open' }, autoStopSeconds: 0,
    remoteMounts: [{ source: `fs://${STORE}`, mountPath: '/backups', readonly: false }],
    // No ports: nothing on the internet can reach it, it only connects out.
    command: ['/bin/sh', '-c', 'mkdir -p /workspace/logs /workspace/state /workspace/releases; while true; do [ -x /workspace/start.sh ] && /workspace/start.sh; sleep 5; done'],
    start: true, waitReady: true,
  }, { timeout: 240_000 });
  await sh(m.id, 'mkdir -p /workspace/state /workspace/logs /workspace/releases && touch /workspace/paused && chmod 700 /workspace/state');
  await sh(m.id, 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ffmpeg fonts-liberation procps ca-certificates >/dev/null 2>&1; ffmpeg -version | head -1', { timeout: 300 }).then(console.log);
  console.log(`Created ${NAME}, bot off.`);
}

async function secrets(m) {
  if (statSync(SECRETS).mode & 0o077) throw new Error(`${SECRETS} is readable by others: chmod 600 it first.`);
  await put(m.id, '/workspace/secrets.env', readFileSync(SECRETS));
  await sh(m.id, 'chmod 600 /workspace/secrets.env');
  console.log('Secrets sent.');
}

async function release(m) {
  for (const f of PRIVATE.filter((x) => x !== 'people.linkedin.json')) if (!existsSync(path.join(repo, 'knowledge', f))) throw new Error(`Missing knowledge/${f}: the bot would forget who people are.`);
  execFileSync(process.execPath, ['scripts/check.mjs'], { cwd: repo, stdio: 'inherit' });
  const id = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const dir = mkdtempSync(path.join(tmpdir(), 'elon-release-'));
  try {
    const tar = path.join(dir, 'r.tgz');
    execFileSync('tar', ['--no-xattrs', '-czf', tar, 'src', 'knowledge', 'scripts', 'package.json', 'package-lock.json', 'deploy/bot.env', 'deploy/smol'], { cwd: repo, env: { ...process.env, COPYFILE_DISABLE: '1' } });
    await put(m.id, `/workspace/releases/${id}.tgz`, readFileSync(tar));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const rel = `/workspace/releases/${id}`;
  console.log(`Installing ${id}...`);
  await sh(m.id, `set -e; mkdir -p ${rel}; tar -xzf ${rel}.tgz -C ${rel}; rm ${rel}.tgz; chmod -R go-rwx ${rel}; cd ${rel}; npm ci --omit=dev --no-audit --no-fund --loglevel=error; node --check src/index.js`, { timeout: 280 });
  const old = await sh(m.id, 'readlink /workspace/current || true');
  const off = await sh(m.id, 'test -f /workspace/paused && echo off || true') === 'off';
  const point = (to) => sh(m.id, `ln -sfn ${to} /workspace/current && cp ${to}/deploy/smol/start.sh /workspace/start.sh && chmod 700 /workspace/start.sh`);
  const before = await logins(m.id);
  await point(rel);
  if (off) { console.log(`${id} is in place. The bot is off: turn it on with "on".`); return; }
  await stopBot(m.id);
  if (await waitLogin(m.id, before)) {
    console.log(`Live: ${id}${old ? ` (was ${path.basename(old)})` : ''}`);
    await sh(m.id, `cd /workspace/releases && ls -1d */ | sort | head -n -4 | xargs -r rm -rf`);
    return;
  }
  console.error(`${id} did not log in.${old ? ` Going back to ${path.basename(old)}.` : ''}\n${await sh(m.id, 'tail -15 /workspace/logs/bot.log')}`);
  if (old) { await point(old); await stopBot(m.id).catch(() => {}); }
  process.exitCode = 1;
}

async function signin(m, site) {
  process.env.NOTTE_API_KEY ||= readFileSync(SECRETS, 'utf8').match(/^NOTTE_API_KEY=["']?([^"'\n]+)/m)?.[1] || '';
  const { cfg } = await import('../../src/config.js');
  const { signInByHand } = await import('../../src/browser-notte.js');
  const { SIGNIN_SITES, hasSignin, saveSignin } = await import('../../src/browser-signins.js');
  const known = SIGNIN_SITES[site];
  if (!known) throw new Error(`Pick one of: ${Object.keys(SIGNIN_SITES).join(', ')}`);
  const dir = mkdtempSync(path.join(tmpdir(), 'elon-signin-'));
  try {
    console.log(`Opening ${known.name}'s login page in your browser. Sign in to the bot's account there; you have 10 minutes.`);
    const got = await signInByHand(cfg.browser, { url: known.url, done: (c) => hasSignin(known.url, c), save: (u, c) => saveSignin(dir, u, c), open: (u) => execFileSync('open', [u]) });
    if (!got) throw new Error('No sign-in seen. Nothing was saved.');
    await sh(m.id, 'mkdir -p /workspace/state/signins && chmod 700 /workspace/state/signins');
    await put(m.id, `/workspace/state/signins/${got}.json`, readFileSync(path.join(dir, `${got}.json`)));
    await sh(m.id, `chmod 600 /workspace/state/signins/${got}.json`);
    console.log(`${known.name} is signed in for the bot.`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'create') await create();
else {
  const m = await need();
  if (cmd === 'secrets') await secrets(m);
  else if (cmd === 'release') await release(m);
  else if (cmd === 'signin') await signin(m, arg);
  else if (cmd === 'db') {
    await sh(m.id, `! ${RUNNING}`).catch(() => { throw new Error('The bot is running there. Turn it off first.'); });
    await put(m.id, '/workspace/state/new.db', readFileSync(arg));
    console.log(await sh(m.id, `cd /workspace/state && node -e "const {DatabaseSync:D}=require('node:sqlite');const d=new D('new.db');const ok=d.prepare('pragma integrity_check').get().integrity_check;if(ok!=='ok')process.exit(1);console.log('messages:',d.prepare('select count(*) n from messages').get().n)" && rm -f bot.db bot.db-wal bot.db-shm new.db-wal new.db-shm && mv new.db bot.db && chmod 600 bot.db`));
  } else if (cmd === 'on') {
    const before = await logins(m.id);
    await sh(m.id, 'rm -f /workspace/paused');
    console.log(await waitLogin(m.id, before) ? 'The bot is on Discord.' : `It has not logged in yet:\n${await sh(m.id, 'tail -15 /workspace/logs/bot.log')}`);
  } else if (cmd === 'off') { await sh(m.id, 'touch /workspace/paused'); await stopBot(m.id); console.log('The bot is off.'); } else if (cmd === 'logs') console.log(await sh(m.id, `tail -n ${Number(arg) || 60} /workspace/logs/bot.log`));
  else if (cmd === 'backup') { const f = await sh(m.id, 'ls -1 /backups/bot-*.db | tail -1'); writeFileSync(arg, await get(m.id, f), { mode: 0o600 }); console.log(`Saved ${path.basename(f)} to ${arg}`); } else if (cmd === 'run') console.log(await sh(m.id, arg, { timeout: 170 }));
  else if (cmd === 'status') console.log(`${m.name}: ${m.state}\n${await sh(m.id, `echo "release: $(basename "$(readlink /workspace/current)")"; [ -f /workspace/paused ] && echo "bot: off" || { ${RUNNING} && echo "bot: running" || echo "bot: NOT running"; }; ps -o etime=,rss= -p "$(pgrep -f '[d]eploy/smol/run.mjs' | head -1)" 2>/dev/null; df -h /workspace | tail -1; ls -1 /backups | tail -2`, { ok: true })}`);
  else { console.error('create | release | secrets | signin <site> | db <file> | on | off | status | logs [n] | backup <file> | run <command>'); process.exitCode = 1; }
}
