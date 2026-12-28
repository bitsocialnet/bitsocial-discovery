/**
 * Discover community keys from BSIP-13 registry events. A TextChanged event
 * identifies the namehash, but its value can be stale. Read the current
 * record straight from the registry, which returns "" for inactive names.
 */
import { createPublicClient, http, keccak256, parseAbi, toEventSelector, toHex, type Hex } from 'viem';
import { mainnet } from 'viem/chains';
import { isPublicKey, normalizeAddress } from '../address.js';
import { errorMessage } from '../util.js';

const BSO_REGISTRY = '0x85085e9074542F7608D6B54F1151448f0f54b011';
const TEXT_KEY = 'bitsocial';
const TEXT_CHANGED = toEventSelector('TextChanged(bytes32,string,string,string)');
const KEY_TOPIC = keccak256(toHex(TEXT_KEY));
const REGISTRY_ABI = parseAbi(['function text(bytes32 node, string key) view returns (string)']);

/** Stay this far behind head so a reorg cannot hide a log behind the cursor. */
const CONFIRMATIONS = 12n;
const MIN_RANGE = 500n;
/** Pause between log requests: free endpoints block bursts (rpc.mevblocker.io did after ~40). */
const DEFAULT_PAUSE_MS = 500;

/** What the scan needs from Ethereum; a seam so tests run without a chain. */
export interface BsoChain {
  blockNumber(): Promise<bigint>;
  textChangedNodes(from: bigint, to: bigint): Promise<Hex[]>;
  bitsocialText(node: Hex): Promise<string>;
}

export function viemBsoChain(url: string): BsoChain {
  const client = createPublicClient({ chain: mainnet, transport: http(url, { retryCount: 2, timeout: 30_000 }) });
  return {
    blockNumber: () => client.getBlockNumber(),
    textChangedNodes: async (from, to) => {
      const logs = await client.request({
        method: 'eth_getLogs',
        params: [{ address: BSO_REGISTRY, fromBlock: toHex(from), toBlock: toHex(to), topics: [TEXT_CHANGED, null, KEY_TOPIC] }],
      });
      return logs.map((log) => log.topics[1]).filter((node): node is Hex => node !== undefined);
    },
    bitsocialText: (node) =>
      client.readContract({ address: BSO_REGISTRY, abi: REGISTRY_ABI, functionName: 'text', args: [node, TEXT_KEY] }),
  };
}

/** The IPNS public key a `bitsocial` record points at, or null when it is not one. */
export function parseBitsocialRecord(value: string): string | null {
  const first = value.split(';')[0]?.trim() ?? '';
  return isPublicKey(first) ? normalizeAddress(first) : null;
}

export interface BsoScanOptions {
  chain: BsoChain;
  /** Where to start when no cursor is saved. */
  fromBlock: bigint;
  maxRange: bigint;
  /** Last block already scanned, if any. */
  cursor: bigint | undefined;
  saveCursor(block: bigint): void;
  onRecord(record: { node: Hex; publicKey: string }): void;
  onRead?(node: Hex, empty: boolean): void;
  retryNodes?(): Hex[];
  log?: (message: string) => void;
  /** Milliseconds between log requests. */
  pauseMs?: number;
}

/**
 * Scan from the cursor to (head − confirmations). Each block range is fully
 * resolved before the cursor moves past it, so an RPC failure resumes the
 * same range next time instead of losing names. A provider that refuses a
 * span gets half of it, down to MIN_RANGE; the span grows back after success.
 * Returns the number of records reported.
 */
export async function scanBso(opts: BsoScanOptions): Promise<number> {
  const head = (await opts.chain.blockNumber()) - CONFIRMATIONS;
  let from = opts.cursor === undefined ? opts.fromBlock : opts.cursor + 1n;
  let range = opts.maxRange;
  let reported = 0;
  const pauseMs = opts.pauseMs ?? DEFAULT_PAUSE_MS;
  let first = true;

  const readRecord = async (node: Hex) => {
    const value = await opts.chain.bitsocialText(node);
    const publicKey = parseBitsocialRecord(value);
    if (publicKey) {
      opts.onRecord({ node, publicKey });
      reported++;
    }
    opts.onRead?.(node, value === '');
  };

  while (from <= head) {
    if (!first && pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
    first = false;
    const to = from + range - 1n < head ? from + range - 1n : head;
    let nodes: Hex[];
    try {
      nodes = await opts.chain.textChangedNodes(from, to);
    } catch (err) {
      if (range <= MIN_RANGE) throw err;
      range = range / 2n > MIN_RANGE ? range / 2n : MIN_RANGE;
      continue;
    }

    for (const node of new Set(nodes)) await readRecord(node);

    opts.saveCursor(to);
    from = to + 1n;
    if (range < opts.maxRange) range = range * 2n < opts.maxRange ? range * 2n : opts.maxRange;
  }
  // Renewal emits no TextChanged for the name or its subdomains.
  for (const node of opts.retryNodes?.() ?? []) {
    try {
      await readRecord(node);
    } catch (err) {
      // The failed node stays due. Do not let it starve other retries.
      opts.log?.(`[bso] failed to recheck ${node}: ${errorMessage(err)}`);
    }
  }
  if (reported) opts.log?.(`[bso] ${reported} bitsocial records up to block ${head}`);
  return reported;
}
