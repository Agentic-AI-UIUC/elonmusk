// One-off knowledge build: fetch + summarize every doc linked in the server, then build member profiles.
// node scripts/build-knowledge.js [--force] [--docs-only|--profiles-only]
import { syncDocs } from '../src/docs.js';
import { buildProfiles } from '../src/profiles.js';
const a = new Set(process.argv.slice(2));
const force = a.has('--force');
if (!a.has('--profiles-only')) console.log(await syncDocs({ force }));
if (!a.has('--docs-only')) await buildProfiles({ force });
const { q } = await import('../src/db.js');
console.log('docs:', q('SELECT scope, ok, count(*) n FROM docs GROUP BY scope, ok').all());
console.log('profiles:', q('SELECT scope, count(*) n FROM member_profiles GROUP BY scope').all());
process.exit(0);
