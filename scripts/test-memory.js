import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// A copy of a real bot.db (e.g. a backup from S3). Default: data/local-test.db
const src = process.env.TEST_DB || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'local-test.db');
const dst = '/tmp/mem-test.db';
for (const s of ['', '-wal', '-shm']) fs.rmSync(dst + s, { force: true });
fs.copyFileSync(src, dst);
Object.assign(process.env, { DB_PATH: dst, GUILD_ID: process.env.GUILD_ID || '100000000000000001', MTS_ROLE_ID: process.env.MTS_ROLE_ID || '100000000000000002',
  DISCORD_TOKEN: 'x', DISCORD_APP_ID: 'x', LLM_MODEL: process.env.LLM_MODEL || 'anthropic.claude-opus-4-6-v1' });
const { syncMemory, semanticSearch, memoryStats } = await import('../src/memory.js');
let peak = 0;
const iv = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 200);
const t0 = Date.now();
const r = await syncMemory();
const secs = (Date.now() - t0) / 1000;
console.log(`sync: ${r.windows} windows, ${secs.toFixed(1)}s total (incl. model load), ${(r.embedded / secs).toFixed(1)} windows/s`);
for (const q of ['who won the elevenlabs build night', 'where do lectures happen', 'resources to learn about ai agents',
  'hackathon prizes', 'claude code tips', 'people complaining about drama']) {
  const t = Date.now();
  const res = await semanticSearch(q, { k: 3 });
  console.log(`\n== ${q} (${Date.now() - t}ms)`);
  for (const x of res) console.log(`  ${x.score.toFixed(3)} ${x.text.replace(/\n/g, ' | ').slice(0, 220)}`);
}
// incremental no-op check
const t1 = Date.now(); const r2 = await syncMemory();
console.log(`\nre-sync: embedded ${r2.embedded} in ${Date.now() - t1}ms`);
peak = Math.max(peak, process.memoryUsage().rss);
clearInterval(iv);
console.log('stats', JSON.stringify(memoryStats()), `peak RSS ${(peak / 1048576).toFixed(0)} MB`);
process.exit(0);
