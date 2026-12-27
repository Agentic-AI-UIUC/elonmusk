import { seedChannels } from './_setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits as P, ChannelType } from 'discord.js';
const { cfg } = await import('../src/config.js');
Object.assign(cfg, { guildId: 'guild', fdeRoleIds: new Set(['f1', 'f2', 'f3']), fdeChannelIds: new Set(['M']), execRoleIds: new Set(['vp', 'pres']), execChannelIds: new Set(['E']) });
const { placeFor, requesterAllowed, restrictedAudienceOK } = await import('../src/place.js');
const { clientBrief, restrictedText, privateQuestion, mayRelay } = await import('../src/partnerships.js');
const { makeVisibility, audienceChannels, canAsk } = await import('../src/access.js');
const { deliverPrivate } = await import('../src/answer.js');
const { TOOLS } = await import('../src/tools.js');
const { docsFor } = await import('../src/docs.js');
const { q } = await import('../src/db.js');
const { recallSources } = await import('../src/recall.js');
await seedChannels(q);
const read = P.ViewChannel | P.ReadMessageHistory;
const roles = new Map(['guild', 'pres', 'vp', 'f1', 'f2', 'f3', 'guest'].map((id) => [id, { id, permissions: { bitfield: id === 'guild' ? read : 0n } }]));
const member = (id, ids, admin = false) => ({ id, displayName: id, user: { bot: false }, roles: { cache: new Map(ids.map((k) => [k, roles.get(k)])) }, permissions: { has: () => admin } });
const president = member('chief', ['pres'], true), vp = member('deputy', ['vp', 'f3']);
const owner = member('owner', [], true), visitor = member('visitor', ['guest']);
const engineers = ['f1', 'f2', 'f3'].map((id) => member(id, [id]));
const people = [owner, president, vp, visitor, ...engineers];
const guild = { id: 'guild', memberCount: people.length, members: { cache: new Map(people.map((m) => [m.id, m])), me: { id: 'bot' } }, roles: { cache: roles, everyone: roles.get('guild') }, channels: { cache: new Map() } };
function room(id, allow = []) {
  const ow = (id, deny = false) => [id, { id, type: 0, allow: { bitfield: deny ? 0n : read }, deny: { bitfield: deny ? read : 0n } }];
  const c = { guild, guildId: guild.id, id, name: id === 'S' ? 'exec-channel' : id, type: ChannelType.GuildText, isThread: () => false, isTextBased: () => true,
    permissionOverwrites: { cache: new Map(id === 'G' ? [] : [ow('guild', true), ...allow.map((k) => ow(k))]) },
    permissionsFor: (m) => ({ has: () => m === guild.members.me || m.permissions?.has(P.Administrator) || id === 'G' || allow.some((k) => m.roles.cache.has(k)) }) };
  guild.channels.cache.set(id, c);
  return c;
}
const general = room('G'), fde = room('M', ['vp', 'f1', 'f2', 'f3']), exec = room('E', ['vp']), other = room('S');
const thread = (parent, id, priv = false) => ({ guild, id, parent, name: id, isThread: () => true, type: priv ? ChannelType.PrivateThread : ChannelType.PublicThread, members: { fetch: async () => new Map([[vp.id, vp]]) } });
const [p, f, e, s, t, pt, ft, gt] = await Promise.all([general, fde, exec, other, thread(exec, 'T'), thread(exec, 'PT', true), thread(fde, 'FT'), thread(general, 'GT', true)].map((c) => placeFor(c)));
const source = { general: 'public-fact', team: 'team-fact', board: 'executive-fact' };

test('exec requires an executive role and the exact parent channel, never ownership or a channel name', () => {
  for (const place of [e, t, pt]) {
    assert.equal(requesterAllowed(place, vp), true);
    assert.equal(requesterAllowed(place, president), true);
    for (const m of [owner, visitor, ...engineers]) assert.equal(requesterAllowed(place, m), false);
    assert.match(clientBrief(place, source), /executive-fact/);
  }
  assert.equal(canAsk('mts', owner, exec), false);
  for (const place of [p, f, s, ft, gt]) {
    assert.ok(!recallSources(place).includes('E'));
    assert.doesNotMatch(clientBrief(place, source), /executive-fact/);
  }
  for (const place of [p, s, gt, null, { kind: 'private' }]) assert.equal(clientBrief(place, source), 'public-fact');
});

test('all three engineer roles get the student brief, including in threads, never the board archive', () => {
  for (const m of engineers) {
    assert.equal(requesterAllowed(f, m), true);
    assert.equal(requesterAllowed(ft, m), true);
    assert.equal(clientBrief(ft, source), 'public-fact\n\nteam-fact');
  }
  assert.equal(requesterAllowed(f, owner), false);
  assert.equal(requesterAllowed(f, visitor), false);
  assert.deepEqual([...audienceChannels(guild, 'mts')], ['G', 'M']);
  assert.deepEqual([...audienceChannels(guild, 'public')], ['G']);
  assert.ok(e.includesMts && f.includesMts && !s.includesMts && !gt.includesMts);
});

test('widening permissions or an incomplete roster fails closed, including for old messages', async () => {
  const before = guild.memberCount;
  try {
    guild.memberCount++;
    assert.equal(restrictedAudienceOK(exec), false);
    assert.equal(await placeFor(fde, { fresh: true }), null);
    guild.memberCount = before;
    const mixed = room('E', ['vp', 'guest']);
    assert.equal(await placeFor(mixed, { fresh: true }), null);
    mixed.permissionOverwrites.cache.clear();
    assert.equal(await placeFor(mixed, { fresh: true }), null);
    for (const scope of ['public', 'mts']) assert.equal(audienceChannels(guild, scope).has('E'), false);
  } finally { guild.memberCount = before; guild.channels.cache.set('E', exec); }
});

test('message windows and shared links stay tied to their source audience', async () => {
  q("INSERT INTO messages(id, channel_id, content, created_at) VALUES ('1','E','restricted-marker',1),('2','M','team-marker',2)").run();
  q(`INSERT INTO docs(key, scope, seen_in, ok) VALUES ('restricted','public','["E","G"]',1)`).run();
  for (const place of [f, p, s]) {
    const ctx = { channelId: place.channelId, place, vis: makeVisibility(guild, vp, place), client: { user: { id: 'bot' } } };
    const body = await TOOLS.read_channel({ channel: 'here', around: '1' }, ctx);
    assert.doesNotMatch(body, /restricted-marker/);
    assert.equal(docsFor(place).length, 0);
  }
  assert.equal(docsFor(e).length, 1);
  assert.match(await TOOLS.read_channel({ channel: 'here', around: '1' }, { channelId: 'E', vis: makeVisibility(guild, vp, e) }), /restricted-marker/);
});

test('private work cannot travel via generated posts, reminders, formatted text or a guessed lab', () => {
  const terms = { team: ['DemoProject'], exec: ['DocumentXYZ'], relationships: ['SampleLab'] };
  assert.equal(privateQuestion('Is SampleLab the lab?', f, terms), true);
  assert.equal(privateQuestion('Is OtherLab the lab?', f, terms), true);
  assert.equal(privateQuestion('Who is the end customer?', e, terms), false);
  assert.equal(restrictedText('`Sam.ple Lab`', f, 'Who is our customer?', terms), true);
  assert.equal(restrictedText('SampleLab releases a model', p, 'AI news', terms), false);
  assert.equal(restrictedText('DemoProject', p, '', terms), true);
  assert.equal(restrictedText('DemoProject', f, '', terms), false);
  assert.equal(mayRelay(e, f, 'generated summary', 'post a summary'), false);
  assert.equal(mayRelay(f, p, 'generated summary', 'post a summary'), false);
  assert.equal(mayRelay(e, f, 'meeting at 3', 'remind them: meeting at 3'), true);
});

test('private delivery sends every chunk and file to the asker only and propagates closed DMs', async () => {
  const inbox = [];
  await deliverPrivate({ send: async (x) => inbox.push(x) }, ['first', 'next'], ['last'], (i) => i ? {} : { files: ['image'] });
  assert.deepEqual(inbox.map((m) => m.content), ['first', 'next', 'last']);
  assert.deepEqual(inbox[0].files, ['image']);
  assert.ok(inbox.every((m) => !m.allowedMentions.parse.length));
  await assert.rejects(deliverPrivate({ send: async () => { throw Error('closed'); } }, ['one'], [], () => ({})), /closed/);
});
