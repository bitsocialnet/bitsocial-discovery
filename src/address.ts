/**
 * A community address is a .bso name or an IPNS public key (`12D3KooW…`
 * base58 or `k51…` base36). Posts and lists can carry either form.
 * The .bso registry's `bitsocial` record points to the key.
 */

const START = String.raw`\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}`;
const PART = String.raw`${START}\p{M}\p{Emoji_Modifier}\u200d`;
const LABEL = `[${START}](?:[${PART}-]{0,61}[${PART}])?`;
const DOMAIN_BODY = `(?:${LABEL}\\.)+[bB][sS][oO]`;
const BASE58 = '1-9A-HJ-NP-Za-km-z';
const ED25519_PEER_ID = `12D3KooW[${BASE58}]{44}`;
const BASE36_IPNS_KEY = 'k51qzi5uqu5[a-z0-9]{48,52}';

const NAME = new RegExp(`^${DOMAIN_BODY}$`, 'u');
const PEER_ID = new RegExp(`^${ED25519_PEER_ID}$`);
const BASE36_KEY = new RegExp(`^${BASE36_IPNS_KEY}$`, 'i');

/**
 * Domain mentions. The lookbehind keeps `foo@bar.bso` from matching mid-token;
 * the lookahead stops `name.bsoxyz` and `name.bso.example.com`, while still
 * allowing a sentence's closing period.
 */
const DOMAIN_IN_TEXT = new RegExp(String.raw`(?<![${PART}_@.-])(${DOMAIN_BODY})(?![${PART}_-]|\.[${PART}_-])`, 'gu');
const PEER_ID_IN_TEXT = new RegExp(`(?<![${BASE58}])(${ED25519_PEER_ID})(?![${BASE58}])`, 'g');
const BASE36_IN_TEXT = new RegExp(`(?<![a-z0-9])(${BASE36_IPNS_KEY})(?![a-z0-9])`, 'gi');

/** Use the same name grammar for seeds, PKC records, submissions and mentions. */
export function isBsoName(value: string): boolean {
  // Case conversion can expand a label past the length limit.
  return NAME.test(value.trim().toLowerCase());
}

export function isPublicKey(value: string): boolean {
  const key = value.trim();
  return PEER_ID.test(key) || BASE36_KEY.test(key);
}

/** Base36 and names are case-insensitive. Preserve base58 peer IDs exactly. */
export function normalizeAddress(value: string): string {
  const trimmed = value.trim();
  return isBsoName(trimmed) || BASE36_KEY.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/** True for a well-formed domain or IPNS key. Says nothing about whether it resolves. */
export function isAddress(value: string): boolean {
  return isBsoName(value) || isPublicKey(value);
}

/** Every community-shaped address mentioned in a piece of text or a URL, deduplicated. */
export function addressesInText(text: unknown): string[] {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set<string>();
  for (const re of [DOMAIN_IN_TEXT, PEER_ID_IN_TEXT, BASE36_IN_TEXT]) {
    for (const match of text.matchAll(re)) {
      const address = match[1]!;
      if (isAddress(address)) found.add(normalizeAddress(address));
    }
  }
  return [...found];
}
