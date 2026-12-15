/**
 * A community address is a .bso name or an IPNS public key (`12D3KooW…`
 * base58 or `k51…` base36). Posts and lists can carry either form.
 * The .bso registry's `bitsocial` record points to the key.
 */

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const DOMAIN_BODY = `(?:${LABEL}\\.)+bso`;
const BASE58 = '1-9A-HJ-NP-Za-km-z';
const ED25519_PEER_ID = `12D3KooW[${BASE58}]{44}`;
const BASE36_IPNS_KEY = 'k51qzi5uqu5[a-z0-9]{48,52}';

const NAME = new RegExp(`^${DOMAIN_BODY}$`, 'i');
const KEY = new RegExp(`^(?:${ED25519_PEER_ID}|${BASE36_IPNS_KEY})$`);

/**
 * Domain mentions. The lookbehind keeps `foo@bar.bso` from matching mid-token;
 * the lookahead stops `name.bsoxyz` and `name.bso.example.com`, while still
 * allowing a sentence's closing period.
 */
const DOMAIN_IN_TEXT = new RegExp(`(?<![\\w@.-])(${DOMAIN_BODY})(?![\\w-]|\\.[\\w-])`, 'gi');
const PEER_ID_IN_TEXT = new RegExp(`(?<![${BASE58}])(${ED25519_PEER_ID})(?![${BASE58}])`, 'g');
const BASE36_IN_TEXT = new RegExp(`(?<![a-z0-9])(${BASE36_IPNS_KEY})(?![a-z0-9])`, 'g');

/** Explicit seeds and names returned by PKC may include Unicode registry labels. */
export function hasBsoSuffix(value: string): boolean {
  return /\.bso$/i.test(value.trim());
}

export function isPublicKey(value: string): boolean {
  return KEY.test(value.trim());
}

/** Only .bso names are case-insensitive. Keep the key as supplied. */
export function normalizeAddress(value: string): string {
  const trimmed = value.trim();
  return hasBsoSuffix(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** True for a well-formed domain or IPNS key. Says nothing about whether it resolves. */
export function isAddress(value: string): boolean {
  return NAME.test(value.trim()) || isPublicKey(value);
}

/** Every community-shaped address mentioned in a piece of text or a URL, deduplicated. */
export function addressesInText(text: unknown): string[] {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set<string>();
  for (const re of [DOMAIN_IN_TEXT, PEER_ID_IN_TEXT, BASE36_IN_TEXT]) {
    for (const match of text.matchAll(re)) found.add(normalizeAddress(match[1]!));
  }
  return [...found];
}
