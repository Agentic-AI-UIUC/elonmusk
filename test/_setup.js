// Every test file imports this first: a throwaway database and no background jobs.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'elon-test-')), 'test.db');
process.env.MEMORY_DISABLED = '1';
process.env.LEARNING_DISABLED = '1';

// Places as place.js builds them, for a tiny server: #general (G), an MTS channel (M),
// #staff (E) with an open thread (T) and a private thread (PT).
export const places = {
  general: { kind: 'public', mode: 'public', public: true, allowed: new Set(['G']), includesMts: false, baseId: 'G', channelId: 'G', label: '#general', describe: () => 'Tier: PUBLIC' },
  mts: { kind: 'mts', mode: 'mts', public: false, allowed: new Set(['G', 'M']), includesMts: true, baseId: 'M', channelId: 'M', label: '#mts-chat', describe: () => 'Tier: MTS' },
  exec: { kind: 'private', mode: 'mts', public: false, allowed: new Set(['G', 'M', 'E']), includesMts: true, baseId: 'E', channelId: 'E', label: '#staff', describe: () => 'Tier: EXEC' },
  // A private channel whose readers can't all read MTS (say, two people and the bot).
  small: { kind: 'private', mode: 'mts', public: false, allowed: new Set(['G', 'S']), includesMts: false, baseId: 'S', channelId: 'S', label: '#small', describe: () => 'Tier: PRIVATE' },
};
places.execThread = { ...places.exec, channelId: 'T', label: 'thread in #staff' };
places.privateThread = { ...places.exec, channelId: 'PT', privateThread: true, label: 'private thread' };

export async function seedChannels(q) {
  q(`INSERT OR IGNORE INTO channels (id, name, parent_id, is_thread, is_private) VALUES
     ('G','general',null,0,0), ('M','mts-chat','CAT',0,0), ('E','staff','CAT',0,0), ('S','small',null,0,0),
     ('T','open-thread','E',1,0), ('PT','secret','E',1,1)`).run();
}
