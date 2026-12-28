// The bot on a smol machine: a second copy of the database every 6 hours, on storage that outlives the machine, a log
// that can't fill the disk, then the bot itself.
import { copyFile, mkdir, readdir, rename, rm, stat, truncate } from 'node:fs/promises';
import path from 'node:path';
import { backup } from 'node:sqlite';

process.umask(0o077);
const BACKUPS = process.env.BACKUP_DIR || '/backups';
const LOG = process.env.BOT_LOG || '/workspace/logs/bot.log';
const KEEP = 28;
const { db } = await import('../../src/db.js');

let saving = false;
async function snapshot() {
  if (saving) return;
  saving = true;
  const name = `bot-${new Date().toISOString().replace(/[:.]/g, '-')}.db`;
  // SQLite writes the copy on the machine's own disk; only the finished file goes to the shared storage.
  const local = path.join('/workspace/state', `.${name}.partial`);
  try {
    await mkdir(BACKUPS, { recursive: true });
    await backup(db, local);
    await copyFile(local, path.join(BACKUPS, `.${name}`));
    await rename(path.join(BACKUPS, `.${name}`), path.join(BACKUPS, name));
    const old = (await readdir(BACKUPS)).filter((x) => /^bot-[\dTZ-]+\.db$/.test(x)).sort().slice(0, -KEEP);
    for (const x of old) await rm(path.join(BACKUPS, x), { force: true });
    console.log('[host] database copy saved');
  } catch (e) { console.warn(`[host] database copy failed: ${e.code || e.message}`); } finally {
    await rm(local, { force: true }).catch(() => {});
    saving = false;
  }
}
async function trimLog() {
  try {
    if ((await stat(LOG)).size < 20e6) return;
    await copyFile(LOG, `${LOG}.1`);
    await truncate(LOG); // the shell appends, so writing goes on from the start
  } catch { /* no log yet */ }
}
setTimeout(snapshot, 60_000).unref();
setInterval(snapshot, 6 * 3600_000).unref();
await trimLog();
setInterval(trimLog, 3600_000).unref();
await import('../../src/index.js');
