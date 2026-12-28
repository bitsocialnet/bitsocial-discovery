import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toHex, type Hex } from 'viem';
import { parseBitsocialRecord, scanBso, viemBsoChain, type BsoChain } from './bso.js';

const KEY = '12D3KooWNv5HzmkcKZkxMn1SrfMyozTdTJSr7kA1bzEKKa7PTS5N';
const KEY_2 = '12D3KooWFkZorC92RxQAwMBYMido8xBM88ghpLWA26mrE9W9Xmxd';
const node = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

test('parseBitsocialRecord takes the public key from the first segment', () => {
  assert.equal(parseBitsocialRecord(`${KEY};foo=bar`), KEY);
  assert.equal(parseBitsocialRecord(` ${KEY} `), KEY);
  assert.equal(parseBitsocialRecord('memes.bso'), null);
  assert.equal(parseBitsocialRecord(''), null);
});

test('viem reads only BSIP-13 registry events and calls text on that same contract', async (t) => {
  const registry = '0x85085e9074542F7608D6B54F1151448f0f54b011';
  const topics = [keccak256(toHex('TextChanged(bytes32,string,string,string)')), node(1), keccak256(toHex('bitsocial'))];
  const requests: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body));
    requests.push({ method, params });
    const result = method === 'eth_getLogs'
      ? [{ address: registry, topics }]
      : encodeAbiParameters([{ type: 'string' }], [KEY]);
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const chain = viemBsoChain('https://rpc.example');
  assert.deepEqual(await chain.textChangedNodes(16n, 31n), [node(1)]);
  assert.equal(await chain.bitsocialText(node(1)), KEY);
  const data = encodeFunctionData({
    abi: parseAbi(['function text(bytes32 node, string key) view returns (string)']),
    args: [node(1), 'bitsocial'],
  });
  assert.deepEqual(requests, [
    { method: 'eth_getLogs', params: [{ address: registry, topics: [topics[0], null, topics[2]], fromBlock: '0x10', toBlock: '0x1f' }] },
    { method: 'eth_call', params: [{ to: registry, data }, 'latest'] },
  ]);
});

function fakeChain(opts: {
  head: bigint;
  logs: { block: bigint; node: Hex }[];
  texts: Record<Hex, string | Error>;
  maxSpan?: bigint;
  calls?: { from: bigint; to: bigint }[];
}): BsoChain {
  return {
    blockNumber: async () => opts.head,
    textChangedNodes: async (from, to) => {
      opts.calls?.push({ from, to });
      if (opts.maxSpan && to - from + 1n > opts.maxSpan) throw new Error('block range too large');
      return opts.logs.filter((l) => l.block >= from && l.block <= to).map((l) => l.node);
    },
    bitsocialText: async (n) => {
      const value = opts.texts[n];
      if (value instanceof Error) throw value;
      return value ?? '';
    },
  };
}

test('scanBso reads each changed node once per range, skipping empty and invalid records', async () => {
  const records: { node: Hex; publicKey: string }[] = [];
  let cursor: bigint | undefined;
  const chain = fakeChain({
    head: 1_000n + 12n,
    logs: [
      { block: 100n, node: node(1) },
      { block: 101n, node: node(1) },
      { block: 200n, node: node(2) },
      { block: 400n, node: node(4) },
      { block: 500n, node: node(5) },
    ],
    texts: { [node(1)]: KEY, [node(2)]: 'not-a-key', [node(5)]: `${KEY_2};x=y` },
  });
  const n = await scanBso({
    chain,
    fromBlock: 0n,
    maxRange: 250n,
    cursor: undefined,
    saveCursor: (b) => (cursor = b),
    onRecord: (r) => records.push(r),
    pauseMs: 0,
  });
  assert.equal(n, 2);
  assert.deepEqual(records, [
    { node: node(1), publicKey: KEY },
    { node: node(5), publicKey: KEY_2 },
  ]);
  assert.equal(cursor, 1_000n, 'cursor stops at head minus confirmations');
});

test('scanBso halves a refused span, grows it back, and resumes after the cursor', async () => {
  const calls: { from: bigint; to: bigint }[] = [];
  const chain = fakeChain({ head: 10_000n + 12n, logs: [], texts: {}, maxSpan: 2_000n, calls });
  let cursor: bigint | undefined;
  await scanBso({ chain, fromBlock: 0n, maxRange: 8_000n, cursor: undefined, saveCursor: (b) => (cursor = b), onRecord: () => {}, pauseMs: 0 });
  assert.equal(cursor, 10_000n);
  assert.ok(calls.some((c) => c.to - c.from + 1n === 2_000n), 'shrank to an accepted span');
  assert.ok(calls.every((c, i) => i === 0 || c.from <= calls[i - 1]!.to + 1n), 'no gaps between ranges');

  calls.length = 0;
  await scanBso({ chain, fromBlock: 0n, maxRange: 8_000n, cursor, saveCursor: () => {}, onRecord: () => {}, pauseMs: 0 });
  assert.equal(calls.length, 0, 'nothing new to scan');
});

test('scanBso keeps the cursor before a range whose records could not be read', async () => {
  const chain = fakeChain({
    head: 500n + 12n,
    logs: [{ block: 300n, node: node(1) }],
    texts: { [node(1)]: new Error('rpc down') },
  });
  let cursor: bigint | undefined;
  await assert.rejects(
    scanBso({ chain, fromBlock: 0n, maxRange: 200n, cursor: undefined, saveCursor: (b) => (cursor = b), onRecord: () => {}, pauseMs: 0 }),
    /rpc down/,
  );
  assert.equal(cursor, 199n, 'the failing range is scanned again next time');
});

test('an unavailable retry stays due without blocking other renewed records', async () => {
  const chain = fakeChain({ head: 112n, logs: [], texts: { [node(1)]: new Error('rpc down'), [node(2)]: KEY } });
  const due = new Set([node(1), node(2)]);
  const keys: string[] = [];
  const count = await scanBso({
    chain, fromBlock: 0n, maxRange: 100n, cursor: 100n, saveCursor: () => assert.fail('no new blocks'),
    retryNodes: () => [...due],
    onRead: (hash) => due.delete(hash),
    onRecord: ({ publicKey }) => keys.push(publicKey),
  });
  assert.equal(count, 1);
  assert.deepEqual(keys, [KEY]);
  assert.deepEqual([...due], [node(1)]);
});
