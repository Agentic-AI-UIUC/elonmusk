// Runs one browser task from the command line with the real AgentCore browser and the real model, outside Discord:
//   BROWSER_LOG_STEPS=1 node --env-file-if-exists=deploy/bot.env --env-file-if-exists=.env scripts/try-browser.js "goal" [start_url]
// Prints the step log and the report, and saves the final screenshot to /tmp/elon-browser-try.png.
import fs from 'node:fs';
import { browser_task, closeAll } from '../src/browser.js';

const [goal, startUrl] = process.argv.slice(2);
if (!goal) { console.error('usage: scripts/try-browser.js "goal" [start_url]'); process.exit(1); }
const ctx = { asker: { id: 'cli', name: 'maintainer' }, channelId: 'cli', place: { label: 'the command line' }, isOperator: true, layers: [] };
const t0 = Date.now();
const out = await browser_task({ goal, start_url: startUrl }, ctx);
console.log(`\n=== result (${Math.round((Date.now() - t0) / 1000)}s) ===\n${out}`);
const cost = (ctx.layers || []).reduce((s, l) => s + (l.cost || 0), 0);
const tot = (k) => (ctx.layers || []).reduce((s, l) => s + (l[k] || 0), 0);
console.log(`model calls: ${ctx.layers.length}, cost $${cost.toFixed(3)}, tokens in ${tot('in')} (cached ${tot('cached')}), out ${tot('out')}`);
const png = ctx.files?.[0]?.attachment;
if (png) { fs.writeFileSync('/tmp/elon-browser-try.png', png); console.log('screenshot: /tmp/elon-browser-try.png'); }
await closeAll();
process.exit(0);
