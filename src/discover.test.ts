import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { parseOverrides, pollOverrides, setOverrides, startOverrides, stopOverrides } from './overrides.js';
import { setPkcClientForTest, type PkcClient } from './pkc/client.js';
import { nowSec } from './util.js';

const KEY_A = '12D3KooWNv5HzmkcKZkxMn1SrfMyozTdTJSr7kA1bzEKKa7PTS5N';
const KEY_B = '12D3KooWFkZorC92RxQAwMBYMido8xBM88ghpLWA26mrE9W9Xmxd';
const KEY_C = '12D3KooWFL5oGc9p9CYs25eeK5cCpPXXhibECsnqmuxinq2jbtjP';
const KEY_D = '12D3KooWCqU7kP2fJwaDrV8mQ3gKxbEsW9nR4hLycFtXAoS5iMzd';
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

function storedAddress(publicKey: string): { address: string; name: string | null } | undefined {
  const row = getDb().prepare('SELECT address, name FROM communities WHERE public_key = ?').get(publicKey);
  return row ? { ...(row as { address: string; name: string | null }) } : undefined;
}

test('a name a key-loaded record claims becomes its address only once it is verified', async () => {
  setOverrides(parseOverrides([{ address: 'memes.bso', status: 'approved' }]));
  // pkc-js answers before it has checked a key-loaded record's name, so nameResolved is
  // usually still undefined: the claim is unverified.
  fakePkc({
    'memes.bso': { name: 'memes.bso', publicKey: KEY_A, title: 'Memes' },
    [KEY_B]: { name: 'memes.bso', publicKey: KEY_B, title: 'Not memes' },
    [KEY_C]: { name: 'real.bso', publicKey: KEY_C, title: 'Real' },
    'real.bso': { name: 'real.bso', publicKey: KEY_C, title: 'Real' },
    [KEY_D]: { name: 'checked.bso', nameResolved: true, publicKey: KEY_D },
  });
  addCandidate('memes.bso', 'seed', 'SEEDS', nowSec());
  addCandidate(KEY_B, 'submission', 'api', nowSec());
  addCandidate(KEY_C, 'bso', '0xnode', nowSec());
  addCandidate(KEY_D, 'bso', '0xnode', nowSec());
  await tick();

  // Another key claiming memes.bso is listed under its own key, without memes.bso's verdict.
  assert.deepEqual(storedAddress(KEY_B), { address: KEY_B, name: null });
  assert.deepEqual(storedAddress(KEY_A), { address: 'memes.bso', name: 'memes.bso' });
  const reviews = Object.fromEntries(communityViews(true).map((c) => [c.publicKey, c.review]));
  assert.equal(reviews[KEY_A], 'approved');
  assert.equal(reviews[KEY_B], 'unreviewed');
  // A name pkc-js has verified is used at once.
  assert.deepEqual(storedAddress(KEY_D), { address: 'checked.bso', name: 'checked.bso' });

  // An unverified name is checked on its own, and once it resolves to the key it is the address.
  assert.deepEqual(storedAddress(KEY_C), { address: KEY_C, name: null });
  assert.deepEqual(sourcesOf('real.bso'), [`mention:${KEY_C}`]);
  await tick();
  assert.deepEqual(storedAddress(KEY_C), { address: 'real.bso', name: 'real.bso' });
  makeDue(KEY_C);
  await tick();
  assert.deepEqual(storedAddress(KEY_C), { address: 'real.bso', name: 'real.bso' });
});

test('a block or hide on a name a record claims applies before the name is verified', async () => {
  setOverrides(
    parseOverrides([
      { address: 'spam.bso', status: 'blocked', reason: 'report' },
      { address: 'quiet.bso', status: 'hidden', nsfw: true },
    ]),
  );
  // A list entry naming a community by name and key: the blocked name is never fetched, so the
  // key's claim to it can never be verified.
  const calls = fakePkc({
    [KEY_C]: { name: 'spam.bso', publicKey: KEY_C, description: 'see leak.bso' },
    [KEY_D]: { name: 'quiet.bso', publicKey: KEY_D, description: 'see next.bso' },
  });
  addCandidate('spam.bso', 'seed', 'list.json', nowSec());
  addCandidate(KEY_C, 'seed', 'list.json', nowSec());
  addCandidate(KEY_D, 'bso', '0xnode', nowSec());
  await tick();
  assert.deepEqual([...calls.communities].sort(), [KEY_C, KEY_D].sort());

  // Neither takes the claimed name as its address, but both keep its restriction.
  assert.deepEqual(storedAddress(KEY_C), { address: KEY_C, name: null });
  assert.deepEqual(storedAddress(KEY_D), { address: KEY_D, name: null });
  const views = communityViews(true);
  assert.deepEqual(Object.fromEntries(views.map((c) => [c.publicKey, c.review])), { [KEY_C]: 'blocked', [KEY_D]: 'hidden' });
  assert.equal(views.find((c) => c.publicKey === KEY_C)?.reason, 'report');
  assert.equal(views.find((c) => c.publicKey === KEY_D)?.nsfw, true);
  assert.deepEqual(communityViews(false), [], 'neither is listed publicly');
  assert.equal(getCandidate('leak.bso'), undefined, 'a blocked community is not harvested');
  assert.deepEqual(sourcesOf('next.bso'), [`mention:${KEY_D}`], 'a hidden one still is');

  // Not fetched again under its key, although the name it claims never resolved.
  makeDue(KEY_C);
  await tick();
  assert.equal(calls.communities.filter((a) => a === KEY_C).length, 1, 'not fetched again under its key');
  assert.ok(getCandidate(KEY_C)!.next_check_at > nowSec() + 24 * 3600);
});

test('a block on any address of a known community stops it being fetched under its other addresses', async () => {
  // A list entry that names a community by name and key makes two candidates for one community.
  const spam = { name: 'spam.bso', publicKey: KEY_C, description: 'see leak.bso' };
  const other = { name: 'other.bso', publicKey: KEY_D };
  const calls = fakePkc({ 'spam.bso': spam, [KEY_C]: spam, 'other.bso': other, [KEY_D]: other });
  addCandidate('spam.bso', 'seed', 'list.json', nowSec());
  addCandidate(KEY_C, 'seed', 'list.json', nowSec());
  addCandidate('other.bso', 'seed', 'list.json', nowSec());
  const fetchesOf = (...addresses: string[]) => calls.communities.filter((a) => addresses.includes(a)).length;
  await tick();
  assert.equal(fetchesOf('spam.bso', KEY_C, 'other.bso'), 3);

  setOverrides(parseOverrides([{ address: 'spam.bso', status: 'blocked' }, { address: 'other.bso', status: 'blocked' }]));
  makeDue('spam.bso');
  makeDue(KEY_C);
  // A crosspost names other.bso's community by its key after the block.
  addCandidate(KEY_D, 'crosspost', 'elsewhere.bso', nowSec());
  await tick();
  assert.equal(fetchesOf('spam.bso', KEY_C, 'other.bso', KEY_D), 3, 'no address of either is fetched again');
  assert.ok(getCandidate(KEY_C)!.next_check_at > nowSec() + 24 * 3600);
  assert.ok(getCandidate(KEY_D)!.next_check_at > nowSec() + 24 * 3600);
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

test('a chain hop cut short by its check deadline leaves alone a client another check is still using', async () => {
  const pending = new Set<(err: Error) => void>();
  // Settles after `ms`, unless the client is destroyed first.
  const later = (ms: number, value: unknown) =>
    new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(fail);
        resolve(value);
      }, ms);
      const fail = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      pending.add(fail);
    });
  const withChain = { raw: { comment: { author: { previousCommentCid: CID_1 } } } };
  const communities: Record<string, [number, unknown]> = {
    'a.bso': [0, { name: 'a.bso', publicKey: KEY_A, posts: { pages: { hot: { comments: [withChain] } } } }],
    'b.bso': [200, { name: 'b.bso', publicKey: KEY_B }],
    'c.bso': [300, { name: 'c.bso', publicKey: KEY_C }],
  };
  const client: PkcClient = {
    getCommunity: (address) => later(...communities[address]!),
    // No node serves the comment: the hop runs until a.bso's check deadline.
    getComment: () => later(60_000, {}),
    destroy: async () => {
      for (const fail of pending) fail(new Error('client destroyed'));
      pending.clear();
    },
  };
  // The real getPkcClient serves this client, so a reset reaches it as it would in production.
  setDepsForTest(null);
  setPkcClientForTest(Promise.resolve(client));
  const savedTimeout = config.checkTimeoutMs;
  mutableConfig.checkTimeoutMs = 400;
  try {
    for (const address of Object.keys(communities)) addCandidate(address, 'seed', 'SEEDS', nowSec());
    // Two workers: a.bso's hop runs out at 400 ms, while c.bso's check (200 to 500 ms) is still waiting.
    assert.equal(await tick(), 3);
  } finally {
    mutableConfig.checkTimeoutMs = savedTimeout;
    setPkcClientForTest(null);
  }
  const c = getCandidate('c.bso')!;
  assert.deepEqual({ failures: c.failures, error: c.last_error, key: c.public_key }, { failures: 0, error: null, key: KEY_C });
  assert.equal(getCandidate('a.bso')!.failures, 0);
});

test('the end-of-tick client recycle leaves alone a client a source refresh is still using', async () => {
  let destroyed = 0;
  let commentAsked!: () => void;
  const asked = new Promise<void>((resolve) => (commentAsked = resolve));
  let answerComment!: (comment: unknown) => void;
  const client: PkcClient = {
    getCommunity: async () => ({ name: 'a.bso', publicKey: KEY_A }),
    getComment: () => {
      commentAsked();
      return new Promise((resolve) => (answerComment = resolve));
    },
    destroy: async () => {
      destroyed++;
    },
  };
  // The real getPkcClient serves this client, so tick() recycles it as it would in production.
  setDepsForTest(null);
  setPkcClientForTest(Promise.resolve(client));
  mutableConfig.indexerUrls = ['https://idx.example'];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    if (String(input).endsWith('/api/communities')) return new Response(JSON.stringify({ communities: [] }));
    const raw = JSON.stringify({ comment: { author: { previousCommentCid: CID_1 } } });
    return new Response(
      JSON.stringify({
        posts: [{ cid: CID_2, community_address: 'indexed.bso', timestamp: nowSec() - 10, raw }],
      }),
    );
  }) as typeof fetch;
  const refresh = refreshSources();
  try {
    await asked;
    addCandidate('a.bso', 'seed', 'SEEDS', nowSec());
    assert.equal(await tick(), 1);
    assert.equal(destroyed, 0, 'the client the refresh is waiting on is not destroyed under it');
  } finally {
    answerComment?.({ communityAddress: 'chained.bso' });
    await refresh;
    globalThis.fetch = realFetch;
    setPkcClientForTest(null);
  }
  assert.deepEqual(sourcesOf('chained.bso'), ['author-chain:indexed.bso']);
  assert.equal(destroyed, 1, 'release the client when the last active refresh finishes, even without another tick');
});

test('lifting a block makes the community due again at once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'discovery-unblock-'));
  const file = join(dir, 'overrides.json');
  const writeOverrides = async (entries: unknown[], mtimeSec: number) => {
    await writeFile(file, JSON.stringify(entries));
    await utimes(file, mtimeSec, mtimeSec);
    await pollOverrides(file);
  };
  const calls = fakePkc({
    'bad.bso': { name: 'bad.bso', publicKey: KEY_A },
    // Its record claims a name that never resolves to it.
    [KEY_B]: { name: 'claimed.bso', publicKey: KEY_B },
  });
  const fetchesOf = (address: string) => calls.communities.filter((a) => a === address).length;
  const blocked = ['bad.bso', KEY_B];
  try {
    addCandidate('bad.bso', 'seed', 'SEEDS', nowSec());
    addCandidate(KEY_B, 'bso', '0xnode', nowSec());
    await tick();
    assert.deepEqual(blocked.map(fetchesOf), [1, 1]);

    // Blocked by its key, and by the name it claims: the next check is pushed back by RETRY_MAX_MS.
    await writeOverrides([{ address: KEY_A, status: 'blocked' }, { address: 'claimed.bso', status: 'blocked' }], 1_000_000);
    blocked.forEach(makeDue);
    await tick();
    assert.deepEqual(blocked.map(fetchesOf), [1, 1]);
    for (const address of blocked) assert.ok(getCandidate(address)!.next_check_at > nowSec() + 24 * 3600);

    await writeOverrides([], 2_000_000);
    for (const address of blocked) {
      assert.ok(getCandidate(address)!.next_check_at <= nowSec(), `${address} is due again once the block is lifted`);
    }
    await tick();
    assert.deepEqual(blocked.map(fetchesOf), [2, 2]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a block lifted while the service was down makes the community due when it starts again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'discovery-unblock-'));
  const file = join(dir, 'overrides.json');
  const calls = fakePkc({ 'bad.bso': { name: 'bad.bso', publicKey: KEY_A }, 'worse.bso': { name: 'worse.bso', publicKey: KEY_B } });
  const fetchesOf = (address: string) => calls.communities.filter((a) => a === address).length;
  const deferred = (address: string) => getCandidate(address)!.next_check_at > nowSec() + 24 * 3600;
  // A restart: the verdicts in memory are gone, the database is not.
  const restart = async (source: string) => {
    stopOverrides();
    setOverrides(new Map());
    mutableConfig.overridesSource = source;
    await startOverrides();
  };
  try {
    await writeFile(file, JSON.stringify([{ address: 'bad.bso', status: 'blocked' }, { address: KEY_B, status: 'blocked' }]));
    await restart(file);
    addCandidate('bad.bso', 'seed', 'SEEDS', nowSec());
    addCandidate('worse.bso', 'seed', 'SEEDS', nowSec());
    await tick();
    // worse.bso is blocked by its key, which is only known once it has been fetched.
    assert.deepEqual(['bad.bso', 'worse.bso'].map(fetchesOf), [0, 1]);
    makeDue('worse.bso');
    await tick();
    assert.ok(deferred('bad.bso') && deferred('worse.bso'));

    // A start that cannot load the file refuses to run and changes nothing.
    await rm(file);
    await assert.rejects(restart(file), /could not be loaded/);
    assert.ok(deferred('bad.bso') && deferred('worse.bso'));

    // bad.bso's block is lifted while the service is down.
    await writeFile(file, JSON.stringify([{ address: KEY_B, status: 'blocked' }]));
    await restart(file);
    assert.ok(!deferred('bad.bso'), 'bad.bso is due at once');
    assert.ok(deferred('worse.bso'), 'worse.bso is still blocked');
    await tick();
    assert.deepEqual(['bad.bso', 'worse.bso'].map(fetchesOf), [1, 1]);

    // Started without OVERRIDES_SOURCE: the blocks the last run applied are lifted too.
    await restart('');
    assert.ok(!deferred('worse.bso'), 'worse.bso is due at once');
    await tick();
    assert.deepEqual(['bad.bso', 'worse.bso'].map(fetchesOf), [1, 2]);
  } finally {
    stopOverrides();
    mutableConfig.overridesSource = '';
    await rm(dir, { recursive: true, force: true });
  }
});

test('a legacy name saved without resolution cannot lend its approval after a refresh', async () => {
  addCandidate(KEY_A, 'seed', 'SEEDS', 1);
  getDb().prepare(`INSERT INTO communities (public_key, address, name, first_seen_at, last_resolved_at)
    VALUES (?, 'Old.ETH', 'Old.ETH', 1, 2)`).run(KEY_A);
  getDb().exec(readFileSync(new URL('./db/schema.sql', import.meta.url), 'utf8'));
  setOverrides(parseOverrides([{ address: 'old.eth', status: 'approved', nsfw: false }]));
  fakePkc({ [KEY_A]: { publicKey: KEY_A, features: { safeForWork: false } } });
  await tick();
  const view = communityViews(true)[0];
  assert.ok(view);
  assert.equal(view.review, 'unreviewed');
  assert.equal(view.nsfw, true);
});

test('lifting a mixed-case historical alias block makes the key due and keeps the old name out of the queue', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'discovery-old-name-'));
  const file = join(dir, 'overrides.json');
  const calls = fakePkc({ [KEY_A]: { publicKey: KEY_A } });
  try {
    addCandidate(KEY_A, 'seed', 'SEEDS', 1);
    getDb().prepare('INSERT INTO legacy_aliases VALUES (?, ?)').run(KEY_A, 'Old.ETH');
    await writeFile(file, JSON.stringify([{ address: 'old.eth', status: 'blocked' }]));
    await utimes(file, 750_000, 750_000);
    await pollOverrides(file);
    await tick();
    assert.deepEqual(calls.communities, []);
    assert.ok(getCandidate(KEY_A)!.next_check_at > nowSec());
    await rm(file);
    await pollOverrides(file);
    await tick();
    assert.deepEqual(calls.communities, [KEY_A]);
    assert.equal(getCandidate('Old.ETH'), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
