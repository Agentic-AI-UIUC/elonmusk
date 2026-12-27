import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicAddress, publicTarget, publicDestination } from '../src/browser-local-network.js';
import { localBrowserKey } from '../src/browser-local.js';
import { localDriverBody } from '../src/browser-local-driver.js';

test('local browsers cannot navigate into the Mac, LAN or link-local networks', () => {
  for (const url of ['http://127.1/', 'http://2130706433', 'http://0x7f000001/', 'https://[::1]/', 'https://[::ffff:127.0.0.1]/', 'http://169.254.169.254', 'http://192.168.1.1/', 'http://100.64.0.1/', 'http://router.local/', 'http://localhost./', 'file:///etc/hosts', 'chrome://settings', 'http://example.com:123/', 'http://user:pass@example.com']) assert.throws(() => publicTarget(url), url);
  assert.equal(publicTarget('https://www.iana.org/domains/reserved').host, 'www.iana.org');
  assert.equal(publicAddress('2606:4700:4700::1111'), true);
  assert.equal(publicAddress('2002:7f00:1::1'), false);
});

test('DNS results are checked before connecting and mixed public/private results are rejected', async () => {
  const good = { address: '93.184.216.34', family: 4 };
  await assert.rejects(() => publicDestination('a.example.net', async () => [good, { address: '::1', family: 6 }]));
  assert.deepEqual(await publicDestination('a.example.net', async () => [good]), good);
  await assert.rejects(() => publicDestination('127.0.0.1'));
});

test('local browser sessions are scoped to requester and channel', () => {
  const key = (u, c) => localBrowserKey({ channelId: c, asker: { id: u } });
  assert.equal(key('01', '20'), key('01', '20'));
  assert.notEqual(key('01', '20'), key('02', '20'));
  assert.notEqual(key('01', '20'), key('01', '21'));
});

test('local transport gives Grok ordered tool results and keeps screenshots in its user observation', () => {
  const body = localDriverBody({ system: [{ text: 'Browser' }], tools: [{ type: 'computer_20251124', name: 'computer', display_width_px: 1280, display_height_px: 800 }], messages: [
    { role: 'user', content: [{ type: 'text', text: 'Look at the screen.' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'discard' }, { type: 'tool_use', id: 'c1', name: 'computer', input: { action: 'screenshot' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'Captured.' }, { type: 'image', source: { media_type: 'image/jpeg', data: 'AQ==' } }] }, { type: 'text', text: 'Page 1.' }] },
  ] });
  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'user']);
  assert.equal(body.messages[2].tool_calls[0].id, 'c1');
  assert.equal(body.messages[3].tool_call_id, 'c1');
  assert.equal(body.messages[4].content[0].image_url.url, 'data:image/jpeg;base64,AQ==');
  assert.ok(!JSON.stringify(body).includes('discard'));
  assert.equal(body.tools[0].function.name, 'computer');
});
