import { places, seedChannels } from './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { q, setSetting } = await import('../src/db.js');
const { visibleFacts, visibleNotes, sourceAllowed } = await import('../src/scope.js');
const { lessonsFor } = await import('../src/learning.js');
const { systemPrompt } = await import('../src/prompt.js');
const { evidencePack } = await import('../src/verify.js');
const { cfg } = await import('../src/config.js');
await seedChannels(q);

const now = Date.now();
q(`INSERT INTO facts (key, value, set_by, updated_at, scope, source_channel_id) VALUES
   ('pub','p','x',?, 'public','G'), ('mtsf','m','x',?, 'mts','M'), ('execf','e','x',?, 'private','E'), ('ptf','t','x',?, 'private','PT')`).run(now, now, now, now);
q(`INSERT INTO user_notes (user_id, note, created_at, channel_id) VALUES ('u','legacy',1,null), ('u','said in exec',2,'E'), ('u','said in mts',3,'M')`).run();
q(`INSERT INTO bot_lessons (created_at, updated_at, scope, source_channel_id, text, status) VALUES
   (?,?,'everywhere',null,'PORTABLE-LESSON','active'), (?,?,'mts',null,'MTS-LESSON','active'), (?,?,'private','E','EXEC-LESSON','active'), (?,?,'private','E','RETIRED-LESSON','retired')`).run(now, now, now, now, now, now, now, now);
setSetting('mts_briefing', 'MTS-BRIEFING-TEXT');
setSetting('public_briefing', 'PUBLIC-BRIEFING-TEXT');

const keys = (p) => visibleFacts(p, p.mode).map((f) => f.key).sort().join(',');
const lessons = (p) => lessonsFor(p).map((l) => l.text).sort().join(',');

test('facts climb tiers but never come down', () => {
  assert.equal(keys(places.general), 'pub');
  assert.equal(keys(places.mts), 'mtsf,pub');
  assert.equal(keys(places.exec), 'execf,mtsf,pub');
  assert.equal(keys(places.execThread), 'execf,mtsf,pub');
  assert.equal(keys(places.privateThread), 'execf,mtsf,ptf,pub');
  assert.equal(keys(places.small), 'pub', 'a private place without all of MTS gets no MTS facts');
});

test('notes stay where they were said', () => {
  const n = (p) => visibleNotes('u', p).map((x) => x.note).sort().join(',');
  assert.equal(n(places.mts), 'legacy,said in mts');
  assert.equal(n(places.exec), 'legacy,said in exec,said in mts');
});

test('lessons follow the same tiers', () => {
  assert.equal(lessons(places.general), 'PORTABLE-LESSON');
  assert.equal(lessons(places.mts), 'MTS-LESSON,PORTABLE-LESSON');
  assert.equal(lessons(places.exec), 'EXEC-LESSON,MTS-LESSON,PORTABLE-LESSON');
  assert.equal(lessons(places.small), 'PORTABLE-LESSON');
});

test('private threads are a source only inside themselves', () => {
  assert.equal(sourceAllowed(places.exec, 'PT'), false);
  assert.equal(sourceAllowed(places.privateThread, 'PT'), true);
  assert.equal(sourceAllowed(places.mts, 'E'), false);
  assert.equal(sourceAllowed(places.exec, 'T'), true);
});

test('prompts: exec content never reaches MTS or #general', () => {
  const build = (p) => systemPrompt({ place: p, mode: p.mode, asker: { id: '1', name: 'Tester' }, facts: visibleFacts(p, p.mode) });
  const gen = build(places.general), mts = build(places.mts), exec = build(places.exec), small = build(places.small);
  assert.ok(!/EXEC-LESSON|MTS-LESSON|MTS-BRIEFING-TEXT/.test(gen), '#general got internal content');
  assert.ok(gen.includes('PORTABLE-LESSON'));
  assert.ok(!mts.includes('EXEC-LESSON'), 'MTS got an exec lesson');
  assert.ok(mts.includes('MTS-LESSON') && mts.includes('MTS-BRIEFING-TEXT'));
  assert.ok(exec.includes('EXEC-LESSON') && exec.includes('MTS-BRIEFING-TEXT'));
  assert.ok(!small.includes('MTS-BRIEFING-TEXT'), 'a private place without all of MTS got the MTS briefing');
  assert.ok(!exec.includes('RETIRED-LESSON'));
});

test("the fact-check gets the bot's live question limits from the real prompt in every tier", () => {
  for (const p of [places.general, places.mts, places.exec]) {
    const pack = evidencePack(systemPrompt({ place: p, mode: p.mode, asker: { id: '1', name: 'Tester' } }), 'You get 250 a day.', 'what is my limit?');
    assert.match(pack.stable, /=== BOT SETTINGS \(live config\) ===\n- Your question limits/, p.label);
    assert.ok(pack.stable.includes(`MTS members get ${cfg.perUserDailyLimit}`) && pack.stable.includes(`everyone gets ${cfg.publicPerUserDailyLimit}`), p.label);
  }
});
