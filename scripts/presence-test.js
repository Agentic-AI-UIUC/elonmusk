// Dry test of announcement parsing and event teasers against a scratch DB. Usage: DB_PATH=/tmp/p.db node scripts/presence-test.js
import { DatabaseSync } from 'node:sqlite';
const { _test, whenText } = await import('../src/presence.js');
const { q } = await import('../src/db.js');
const live = new DatabaseSync('/opt/elon-musk-bot/data/bot.db', { readOnly: true });
const ann = live.prepare("SELECT m.id, m.created_at, m.content FROM messages m JOIN channels c ON c.id = m.channel_id WHERE lower(c.name) = 'announcements' AND m.created_at > ? ORDER BY m.created_at").all(Date.now() - 30 * 86400e3);
const msgs = [...ann.map((r) => ({ id: r.id, createdTimestamp: r.created_at, content: r.content, author: { bot: false } })),
  { id: 'fake1', createdTimestamp: Date.now(), content: '@everyone Build night this Thursday 7pm at Siebel CS 1404! Bring a laptop, we are building agents with the Claude API. Pizza provided.', author: { bot: false } },
  { id: 'fake2', createdTimestamp: Date.now(), content: '@everyone tomorrow night we have a fun AI trivia social in the CIF, come through!!', author: { bot: false } }];
for (const m of msgs) {
  await _test.parseAnnouncement(m).catch((e) => console.log('ERR', e.message));
  const r = q('SELECT result FROM announce_parsed WHERE message_id = ?').get(m.id);
  console.log(new Date(m.createdTimestamp).toISOString().slice(0, 16), '|', m.content.replace(/\s+/g, ' ').slice(0, 90), '\n   =>', r?.result);
}
const { nextPublicEvent } = await import('../src/presence.js');
console.log('deduped:', (await import('../src/presence.js'))._test.announced().map((e) => `${e.name} @ ${new Date(e.start).toISOString()} known=${e.timeKnown}`));
for (const e of q('SELECT * FROM announced_events').all()) {
  const ev = { id: `a:${e.id}`, name: e.name, start: e.start_at, timeKnown: !!e.time_known, location: e.location, description: '' };
  const line = await _test.eventTemplate(ev);
  console.log('EVENT', e.name, new Date(e.start_at).toISOString(), e.time_known, e.location, e.status, '\n   template:', line, '\n   24h before:', line.replace('{when}', whenText(e.start_at, !!e.time_known, e.start_at - 23 * 3600e3)), '\n   2h before:', line.replace('{when}', whenText(e.start_at, !!e.time_known, e.start_at - 2 * 3600e3)));
}
