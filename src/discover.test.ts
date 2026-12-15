import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, test } from 'node:test';
import { communityViews } from './api/view.js';
import { config } from './config.js';
import {
  addCandidate,
  deferCandidate,
  dueBsoRetries,
  getCandidate,
  getDb,
  getState,
  markResolved,
  recordSubmission,
  resetDbForTest,
  setState,
  sourcesByAddress,
  trackBsoRecord,
} from './db/index.js';
import { backoffSeconds, refreshSources, setDepsForTest, SUBMISSION_GIVE_UP_FAILURES, tick } from './discover.js';
import { parseOverrides, setOverrides } from './overrides.js';
import type { PkcClient } from './pkc/client.js';
import { nowSec } from './util.js';

const KEY_A = '12D3KooWNv5HzmkcKZkxMn1SrfMyozTdTJSr7kA1bzEKKa7PTS5N';
const KEY_B = '12D3KooWFkZorC92RxQAwMBYMido8xBM88ghpLWA26mrE9W9Xmxd';
const KEY_C = '12D3KooWFL5oGc9p9CYs25eeK5cCpPXXhibECsnqmuxinq2jbtjP';
const CID_1 = 'QmULtQscGrFmc4qcZDbsZMFxyJT1qT3qQVZ28Vc1YhbwLq';
const CID_2 = 'QmemhNu7rQum2TCKHJn1h7UqUmtRV1jtcdLXNfoXCt7nn5';

const mutableConfig = config as unknown as Record<string, unknown>;

function fakePkc(communities: Record<string, unknown>, comments: Record<string, unknown> = {}) {
  const calls = { communities: [] as string[], comments: [] as string[] };
  const client: PkcClient = {
    getCommunity: async (address) => {
      calls.communities.push(address);
      const c = communities[address];
      if (!c) throw new Error(`no such community ${address}`);
      return c;
    },
    getComment: async (cid) => {
      calls.comments.push(cid);
      const c = comments[cid];
      if (!c) throw new Error(`no such comment ${cid}`);
      return c;
    },
    destroy: async () => {},
  };
  setDepsForTest({ pkc: async () => client });
  return calls;
}

function sourcesOf(address: string): string[] {
  return (sourcesByAddress().get(address) ?? []).map((s) => `${s.type}:${s.via}`).sort();
}

function makeDue(address: string): void {
  deferCandidate(address, 0);
}

beforeEach(() => {
  resetDbForTest();
  getDb();
});

afterEach(() => {
  setDepsForTest(null);
  setOverrides(new Map());
  mutableConfig.indexerUrls = [];
  mutableConfig.seeds = [];
});

const seedCommunity = {
  address: 'seed.bso',
  name: 'seed.bso',
  publicKey: KEY_A,
  title: 'Seed',
  description: 'friends: friend.bso',
  createdAt: 100,
  updatedAt: 200,
  features: { safeForWork: false, pseudonymityMode: 'per-post' },
  suggested: { uiType: 'author' },
  posts: {
    pages: {
      hot: {
        comments: [
          {
            content: 'look at mentioned.bso',
            raw: {
              comment: {
                author: { previousCommentCid: CID_1 },
                crosspost: { comment: { communityPublicKey: KEY_B } },
              },
            },
          },
        ],
      },
    },
  },
};

test('a resolved seed is stored and expanded through mentions, crossposts and author chains', async () => {
  const calls = fakePkc(
    { 'seed.bso': seedCommunity },
    {
      [CID_1]: { raw: { comment: { communityName: 'chain.bso', author: { previousCommentCid: CID_2 } } } },
      [CID_2]: { communityAddress: 'deeper.bso' },
    },
  );
  addCandidate('seed.bso', 'seed', 'SEEDS', nowSec());
  assert.equal(await tick(), 1);

  const row = getDb().prepare('SELECT * FROM communities').get() as Record<string, unknown>;
  assert.equal(row.public_key, KEY_A);
  assert.equal(row.address, 'seed.bso');
  assert.equal(row.title, 'Seed');
  assert.equal(row.safe_for_work, 0);
  assert.equal(row.pseudonymity_mode, 'per-post');
  assert.equal(row.ui_type, 'author');
  assert.equal(getCandidate('seed.bso')?.public_key, KEY_A);

  assert.deepEqual(sourcesOf('friend.bso'), ['mention:seed.bso']);
  assert.deepEqual(sourcesOf('mentioned.bso'), ['mention:seed.bso']);
  assert.deepEqual(sourcesOf(KEY_B), ['crosspost:seed.bso']);
  assert.deepEqual(sourcesOf('chain.bso'), ['author-chain:seed.bso']);
  assert.deepEqual(sourcesOf('deeper.bso'), ['author-chain:seed.bso']);
  assert.deepEqual(calls.comments, [CID_1, CID_2]);

  // A second check reuses the walked chain instead of fetching it again.
  makeDue('seed.bso');
  await tick();
  assert.deepEqual(calls.comments, [CID_1, CID_2]);
});

test('a failing candidate backs off exponentially and keeps its error', async () => {
  fakePkc({});
  addCandidate('gone.bso', 'seed', 'SEEDS', nowSec());
  await tick();
  let row = getCandidate('gone.bso')!;
  assert.equal(row.failures, 1);
  assert.match(row.last_error ?? '', /no such community/);
  assert.ok(row.next_check_at >= nowSec() + backoffSeconds(1) - 1);

  makeDue('gone.bso');
  await tick();
  row = getCandidate('gone.bso')!;
  assert.equal(row.failures, 2);
  assert.equal(backoffSeconds(2), backoffSeconds(1) * 2);
  assert.equal(backoffSeconds(1_000), Math.ceil(config.retryMaxMs / 1000));
});

test('an address only the submissions API pointed at is dropped after repeated failures; one also found elsewhere is kept', async () => {
  fakePkc({});
  recordSubmission('ghost.bso', nowSec(), 10);
  recordSubmission('linked.bso', nowSec(), 10);
  addCandidate('linked.bso', 'mention', 'seed.bso', nowSec());
  const failAll = async () => {
    makeDue('ghost.bso');
    makeDue('linked.bso');
    await tick();
  };

  for (let i = 1; i < SUBMISSION_GIVE_UP_FAILURES; i++) await failAll();
  assert.equal(getCandidate('ghost.bso')?.failures, SUBMISSION_GIVE_UP_FAILURES - 1);

  await failAll();
  assert.equal(getCandidate('ghost.bso'), undefined);
  assert.deepEqual(sourcesOf('ghost.bso'), []);
  assert.equal(getCandidate('linked.bso')?.failures, SUBMISSION_GIVE_UP_FAILURES);
});

test('a blocked address is never fetched; a blocked key is stored but not harvested', async () => {
  setOverrides(parseOverrides([{ address: 'bad.bso', status: 'blocked' }, { address: KEY_C, status: 'blocked' }]));
  const calls = fakePkc({
    'renamed.bso': { address: 'renamed.bso', name: 'renamed.bso', publicKey: KEY_C, description: 'see leak.bso' },
  });
  addCandidate('bad.bso', 'seed', 'SEEDS', nowSec());
  addCandidate('renamed.bso', 'seed', 'SEEDS', nowSec());
  await tick();

  assert.deepEqual(calls.communities, ['renamed.bso']);
  assert.ok(getCandidate('bad.bso')!.next_check_at > nowSec() + 24 * 3600);
  assert.equal(getCandidate('leak.bso'), undefined);

  // Once its key is known, the blocked community is not fetched again.
  makeDue('renamed.bso');
  await tick();
  assert.deepEqual(calls.communities, ['renamed.bso']);
});

test('a name the record claims but does not resolve to its key is not used as the address', async () => {
  fakePkc({ [KEY_B]: { address: 'spoof.bso', name: 'spoof.bso', nameResolved: false, publicKey: KEY_B } });
  addCandidate(KEY_B, 'bso', '0xnode', nowSec());
  await tick();
  const row = getDb().prepare('SELECT address, name FROM communities').get() as { address: string; name: string | null };
  assert.deepEqual({ ...row }, { address: KEY_B, name: null });
});

test('a new registry scan starts at deployment even with an old cursor and resumes independently', async () => {
  const node = `0x${'ab'.repeat(32)}` as const;
  const scans: [bigint, bigint][] = [];
  let head = 26_527_640n;
  setState('ens:cursor', '27000000');
  setDepsForTest({
    bso: () => ({
      blockNumber: async () => head,
      textChangedNodes: async (from, to) => {
        scans.push([from, to]);
        return [node];
      },
      bitsocialText: async () => KEY_A,
    }),
  });
  await refreshSources();
  assert.deepEqual(scans, [[26_527_619n, 26_527_628n]]);
  assert.deepEqual(sourcesOf(KEY_A), [`bso:${node}`]);
  head += 1n;
  await refreshSources();
  assert.deepEqual(scans[1], [26_527_629n, 26_527_629n]);
  assert.equal(getState('bso:cursor'), '26527629');
  assert.equal(getState('ens:cursor'), '27000000');
});

test('legacy names cannot enter the queue via seeds, saved candidates, claimed names or previous comments', async () => {
  const calls = fakePkc(
    { [KEY_A]: { ...seedCommunity, name: 'legacy.eth', nameResolved: true } },
    { [CID_1]: { raw: { comment: {} }, communityAddress: 'from-comment.eth' } },
  );
  addCandidate('saved.eth', 'seed', 'SEEDS', 0);
  mutableConfig.seeds = ['bad.eth', KEY_A];
  await refreshSources();
  await tick();
  assert.deepEqual(calls.communities, [KEY_A]);
  assert.equal(getCandidate('bad.eth'), undefined);
  assert.equal(getCandidate('from-comment.eth'), undefined);
  const row = getDb().prepare('SELECT address, name FROM communities').get();
  assert.deepEqual(row, { address: KEY_A, name: null });
});

test('an explicit seed and a resolved name keep Unicode .bso labels', async () => {
  mutableConfig.seeds = ['café.bso'];
  const calls = fakePkc({ 'café.bso': { name: 'café.bso', nameResolved: true, publicKey: KEY_A } });
  await refreshSources();
  await tick();
  assert.deepEqual(calls.communities, ['café.bso']);
  assert.deepEqual(getDb().prepare('SELECT address, name FROM communities').get(), { address: 'café.bso', name: 'café.bso' });
});

test('upgrading requeues resolved legacy candidates by key once and keeps operator blocks', async () => {
  for (const [address, key] of [['old.eth', KEY_A], ['other.ETH', KEY_A], ['blocked.eth', KEY_B], ['known.eth', KEY_C]] as const) {
    addCandidate(address, 'seed', 'SEEDS', 1);
    markResolved(address, key, 2, 99);
  }
  addCandidate('unresolved.eth', 'seed', 'SEEDS', 1);
  addCandidate(KEY_C, 'seed', 'SEEDS', 3);
  deferCandidate(KEY_C, nowSec() + 3600);
  const existing = getCandidate(KEY_C);
  const schema = readFileSync(new URL('./db/schema.sql', import.meta.url), 'utf8');
  getDb().exec(schema);
  setOverrides(parseOverrides([{ address: 'blocked.eth', status: 'blocked' }]));
  const calls = fakePkc({ [KEY_A]: { publicKey: KEY_A }, [KEY_B]: seedCommunity });
  await tick();
  assert.deepEqual(calls.communities, [KEY_A]);
  assert.equal(getCandidate(KEY_A)?.public_key, KEY_A);
  assert.equal(getCandidate('blocked.eth')?.public_key, KEY_B);
  assert.deepEqual(getCandidate(KEY_C), existing);
  getDb().exec(schema);
  await tick();
  assert.deepEqual(calls.communities, [KEY_A]);
});

test('a blocked historical alias still protects its key during a registry scan', async () => {
  addCandidate('legacy.eth', 'seed', 'SEEDS', 1);
  markResolved('legacy.eth', KEY_A, 1, 2);
  setOverrides(parseOverrides([{ address: 'legacy.eth', status: 'blocked' }]));
  const calls = fakePkc({ [KEY_A]: seedCommunity });
  addCandidate(KEY_A, 'bso', '0xnode', nowSec());
  await tick();
  assert.deepEqual(calls.communities, []);
  assert.equal(getCandidate('friend.bso'), undefined);
});

test('refreshSources reads indexer communities and credits comment pointers to their community', async () => {
  fakePkc({});
  mutableConfig.indexerUrls = ['https://idx.example'];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/api/communities')) return new Response(JSON.stringify({ communities: [{ address: 'indexed.bso' }, { address: 'bad.eth' }] }));
    return new Response(
      JSON.stringify({
        posts: [
          {
            cid: CID_1,
            community_address: 'indexed.bso',
            timestamp: nowSec() - 10,
            title: 'new place: elsewhere.bso',
            content: null,
            link: null,
            raw: JSON.stringify({ comment: { crosspost: { comment: { communityName: 'origin.bso' } } } }),
          },
        ],
      }),
    );
  }) as typeof fetch;
  try {
    await refreshSources();
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(getCandidate('bad.eth'), undefined);
  assert.deepEqual(sourcesOf('indexed.bso'), ['indexer:https://idx.example']);
  assert.deepEqual(sourcesOf('elsewhere.bso'), ['mention:indexed.bso']);
  assert.deepEqual(sourcesOf('origin.bso'), ['crosspost:indexed.bso']);
});

test('a verdict on a legacy community name survives a refresh by key', async () => {
  addCandidate(KEY_A, 'seed', 'SEEDS', 1);
  markResolved(KEY_A, KEY_A, 2, 3);
  getDb().prepare(`INSERT INTO communities (public_key, address, name, first_seen_at, last_resolved_at)
    VALUES (?, 'Old.ETH', 'Old.ETH', 1, 2)`).run(KEY_A);
  getDb().exec(readFileSync(new URL('./db/schema.sql', import.meta.url), 'utf8'));
  setOverrides(parseOverrides([{ address: 'old.eth', status: 'hidden' }]));
  const calls = fakePkc({ [KEY_A]: { publicKey: KEY_A, name: 'old.eth' } });
  await tick();
  assert.deepEqual(calls.communities, [KEY_A]);
  assert.equal(communityViews(true)[0]?.review, 'hidden');
  assert.deepEqual(communityViews(true)[0]?.aliases, [KEY_A]);
  assert.deepEqual(communityViews(false), []);
  setOverrides(parseOverrides([{ address: 'old.eth', status: 'blocked' }]));
  makeDue(KEY_A);
  await tick();
  assert.deepEqual(calls.communities, [KEY_A]);
});

test('retry empty records after a parent renewal without another TextChanged event', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const root = `0x${'aa'.repeat(32)}` as const;
  const child = `0x${'bb'.repeat(32)}` as const;
  let renewed = false;
  let reads = 0;
  setDepsForTest({
    bso: () => ({
      blockNumber: async () => 26_527_640n,
      textChangedNodes: async () => [root, child],
      bitsocialText: async (node) => {
        reads++;
        return renewed ? (node === root ? KEY_A : KEY_B) : '';
      },
    }),
  });
  await refreshSources();
  await refreshSources();
  assert.equal(reads, 2);
  assert.equal(getCandidate(KEY_A), undefined);
  renewed = true;
  now += 24 * 3600 * 1000;
  await refreshSources();
  assert.deepEqual(sourcesOf(KEY_A), [`bso:${root}`]);
  assert.deepEqual(sourcesOf(KEY_B), [`bso:${child}`]);
  now += 24 * 3600 * 1000;
  await refreshSources();
  assert.equal(reads, 4);
});

test('empty record retries are bounded and stop after a final read at the grace deadline', () => {
  const day = 86_400;
  const node = `0x${'ac'.repeat(32)}` as const;
  trackBsoRecord(node, true, 0);
  assert.deepEqual(dueBsoRetries(day - 1), []);
  assert.deepEqual(dueBsoRetries(day), [node]);
  trackBsoRecord(node, true, day);
  assert.deepEqual(dueBsoRetries(90 * day), [node]);
  trackBsoRecord(node, true, 90 * day);
  assert.deepEqual(dueBsoRetries(91 * day), []);
});
