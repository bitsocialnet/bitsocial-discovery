import assert from 'node:assert/strict';
import test from 'node:test';
import { addressesInText, isAddress, normalizeAddress } from './address.js';

const KEY = '12D3KooWNv5HzmkcKZkxMn1SrfMyozTdTJSr7kA1bzEKKa7PTS5N';
const BASE36 = 'k51qzi5uqu5dl6dk0zoaocksijnghdrkxir5m5yfcodish4df6re6v3wbl6njm';

test('domains and both IPNS key forms are addresses; other strings are not', () => {
  for (const ok of ['memes.bso', 'Memes.BSO', 'news-posting.bso', 'sub.name.bso', KEY, BASE36]) assert.ok(isAddress(ok), ok);
  for (const bad of ['memes', 'memes.com', 'news-posting.eth', 'sub.name.ETH', '-bad.bso', `${KEY}x`, 'QmULtQscGrFmc4qcZDbsZMFxyJT1qT3qQVZ28Vc1YhbwLq', '']) {
    assert.ok(!isAddress(bad), bad);
  }
});

test('normalizeAddress lowercases domains but keeps key case', () => {
  assert.equal(normalizeAddress(' Memes.BSO '), 'memes.bso');
  assert.equal(normalizeAddress(KEY), KEY);
  assert.equal(normalizeAddress('Example.ETH'), 'Example.ETH');
});

test('addressesInText finds domains, keys and URLs, deduplicated', () => {
  const text = `Try Funny.bso and funny.bso. Also https://seedit.app/#/s/${KEY} and ${BASE36}, plus art.eth and sub.art.bso!`;
  assert.deepEqual(addressesInText(text).sort(), [BASE36, KEY, 'sub.art.bso', 'funny.bso'].sort());
});

test('addressesInText skips emails, longer hostnames and partial tokens', () => {
  assert.deepEqual(addressesInText('mail me@vitalik.eth or me@art.bso or see name.bso.example.com and foo.bsox'), []);
  assert.deepEqual(addressesInText(`x${KEY}`), []);
});

test('Unicode names have the same label and token boundaries in addresses and text', () => {
  for (const name of ['café.bso', '新闻.bso', 'हिन्दी.bso', '🐈.bso']) {
    assert.ok(isAddress(name), name);
    assert.deepEqual(addressesInText(`See ${name}.`), [name]);
  }
  assert.deepEqual(addressesInText('a@café.bso foo.bso例 bar.bso.例 niño.eth'), []);
});

test('addressesInText ignores non-strings', () => {
  assert.deepEqual(addressesInText(undefined), []);
  assert.deepEqual(addressesInText(42), []);
});

test('base36 keys are case insensitive while base58 peer IDs retain case', () => {
  const upper = BASE36.toUpperCase();
  assert.ok(isAddress(upper));
  assert.equal(normalizeAddress(upper), BASE36);
  assert.deepEqual(addressesInText(`${upper} ${BASE36} ${KEY}`), [KEY, BASE36]);
  assert.ok(!isAddress(KEY.toLowerCase()));
});

test('name labels must still fit after lowercasing', () => {
  const valid = 'İ'.repeat(31) + '.bso';
  const tooLong = 'İ'.repeat(32) + '.bso';
  assert.ok(isAddress(valid) && isAddress(normalizeAddress(valid)));
  assert.ok(!isAddress(tooLong));
  assert.deepEqual(addressesInText(`${valid} ${tooLong}`), [valid.toLowerCase()]);
});
