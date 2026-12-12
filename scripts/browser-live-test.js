// One real browser run outside Discord, for checking the browser end to end (AgentCore session, the driver, the
// live page, the final screenshot). Costs a few cents. Needs AWS credentials that can use the browser, plus the
// LLM keys and LIVE_VIEW_SECRET / LIVE_BUCKET in the environment.
//   node --env-file=deploy/bot.env --env-file=.env scripts/browser-live-test.js "goal" [start_url] [--twice "follow-up goal"]
import fs from 'node:fs';
import { browser_task, closeAll } from '../src/browser.js';

const args = process.argv.slice(2);
const twice = args.indexOf('--twice');
const followUp = twice >= 0 ? args.splice(twice, 2)[1] : null;
const [goal, startUrl] = args;
if (!goal) { console.error('usage: browser-live-test.js "goal" [start_url] [--twice "follow-up goal"]'); process.exit(1); }

const ctx = {
  asker: { id: process.env.TEST_ASKER_ID || 'local', name: process.env.TEST_ASKER_NAME || 'tester' },
  channelId: 'local-test', place: { label: 'a local test' }, isOperator: true, layers: [],
  post: async (content) => { console.log(`[post] ${content}`); return { edit: async (m) => console.log(`[edit] ${m.content ?? m}`) }; },
};
for (const g of [goal, followUp].filter(Boolean)) {
  const t0 = Date.now();
  ctx.files = []; ctx.layers = [];
  const r = await browser_task({ goal: g, start_url: g === goal ? startUrl : undefined }, ctx);
  console.log(`\n--- result (${((Date.now() - t0) / 1000).toFixed(1)} s) ---\n${r}`);
  for (const f of ctx.files) { const p = `/tmp/${f.name}`; fs.writeFileSync(p, f.attachment); console.log(`[file] ${p} (${f.attachment.length} bytes)`); }
  const cost = ctx.layers.reduce((s, l) => s + (l.cost || 0), 0);
  console.log(`[cost] ${ctx.layers.length} model calls, $${cost.toFixed(3)} (${[...new Set(ctx.layers.map((l) => l.model))].join(', ')})`);
}
await closeAll();
process.exit(0);
