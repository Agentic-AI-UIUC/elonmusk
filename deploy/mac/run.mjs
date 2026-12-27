import { spawn } from 'node:child_process';
import { chmod, mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { backup } from 'node:sqlite';

process.umask(0o077);
const root = process.env.MAC_BOT_STATE;
if (!root || process.platform !== 'darwin' || !['local', 'safari-preview'].includes(process.env.BROWSER_BACKEND)) throw Error('Mac bot runtime is not configured.');
const dir = path.join(root, 'backups');
await mkdir(dir, { recursive: true, mode: 0o700 });
const {db} = await import('../../src/db.js');
const keepAwake = spawn('/usr/bin/caffeinate', ['-s', '-w', String(process.pid)], { stdio: 'ignore' });
keepAwake.on('error', () => {});
keepAwake.unref();
let saving = false;
async function snapshot() {
  if (saving) return;
  saving = true;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const temp = path.join(dir, `.mac-auto-${stamp}.partial`);
  try {
    await backup(db, temp);
    await chmod(temp, 0o600);
    await rename(temp, path.join(dir, `mac-auto-${stamp}.db`));
    const existing = (await readdir(dir)).filter((x) => /^mac-auto-[\dTZ-]+\.db$/.test(x)).sort();
    for (const name of existing.slice(0, -28)) await rm(path.join(dir, name), { force: true });
    console.log('[mac] SQLite checkpoint saved');
  } catch (e) { console.warn(`[mac] SQLite checkpoint failed: ${e.code || e.name}`); }
  finally { await rm(temp, { force: true }).catch(() => {}); saving = false; }
}
setTimeout(snapshot, 60_000).unref();
setInterval(snapshot, 6 * 60 * 60_000).unref();
const {cfg} = await import('../../src/config.js');
if (cfg.browser.localViewPort) {
  const {startLocalView} = await import('../../src/browser-local-view.js');
  await startLocalView(cfg.browser.localViewPort);
  console.log('[mac] Browser viewer listening on loopback');
}
await import('../../src/index.js');
