import assert from 'node:assert/strict';
const { COMMANDS, parseReminderTime } = await import('../src/commands.js');
const { COMMANDS: defs } = await import('../src/command-defs.js');
assert.equal(COMMANDS, defs);
for (const c of COMMANDS) {
  assert.match(c.name, /^[a-z-]{1,32}$/); assert.ok(c.description.length <= 100, c.name);
  assert.ok((c.options || []).length <= 25);
  const walk = (o) => { assert.match(o.name, /^[a-z0-9_-]{1,32}$/); assert.ok(o.description.length <= 100, o.name); (o.options || []).forEach(walk); };
  (c.options || []).forEach(walk);
}
console.log('commands:', COMMANDS.map((c) => c.name).join(' '));
const fmt = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const ref = new Date('2026-12-08T15:30:00Z'); // Tue 9:30 AM CST
console.log('now:', fmt(ref));
for (const s of ['tomorrow 9am', 'tuesday 9 AM', 'in 2 hours', 'friday at 5pm', 'asdf']) {
  const t = parseReminderTime(s, ref); console.log(JSON.stringify(s), '->', t ? fmt(t) : null);
}
