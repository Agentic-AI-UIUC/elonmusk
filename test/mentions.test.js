import './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { q } from '../src/db.js';
import { linkMentions } from '../src/roster.js';

test('a member whose name is an everyday word is pinged as a person, never as the word', () => {
  q("INSERT INTO members (id, username, display_name, global_name, is_bot) VALUES ('111', 'testmember', 'nova', 'nova', 0)").run();
  const users = (t) => linkMentions(t, { extraIds: new Set(['111']) }).users;
  for (const t of ['They went with a nova PC for it.', 'He runs it on a Mac nova at home.', 'Use gpt-5-nova for that.', 'Get the nova one.', 'It is so nova.', 'We tried nova PCs.', 'Bought nova 4 today.']) assert.deepEqual(users(t), [], t);
  for (const t of ['Ask nova about it.', 'Built by Ada and nova last week.', 'That was @nova again.']) assert.deepEqual(users(t), ['111'], t);
});
