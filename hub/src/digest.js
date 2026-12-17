'use strict';

// Domain-tagged SHA-256 digests and raw Ed25519 signatures matching upstream
// `justmoon/dassie` (`crates/dassie-hub/src/digest.rs`) byte-for-byte.
//
// Digest format: SHA-256([tag.length as u8] || tag_ascii || ...parts)
// Signatures always sign 32-byte domain-separated digests, never raw payloads.

const crypto = require('crypto');

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const Domain = Object.freeze({
  Rules: 'dassie-hub/rules',
  Terms: 'dassie-hub/terms',
  Acceptance: 'dassie-hub/acceptance',
  Block: 'dassie-hub/block',
  Vote: 'dassie-hub/vote',
  Operation: 'dassie-hub/operation',
  OperationId: 'dassie-hub/operation-id',
  StateLeaf: 'dassie-hub/state-leaf',
  StateNode: 'dassie-hub/state-node',
  Commitment: 'dassie-hub/commitment',
  Claim: 'dassie-hub/claim',
  Release: 'dassie-hub/release',
  Result: 'dassie-hub/result',
  Statement: 'dassie-hub/statement',
  Genesis: 'dassie-hub/genesis',
  KeyProof: 'dassie-hub/key-proof',
});

function toBuf(input, expectedLen = null, label = 'buffer') {
  let buf;
  if (Buffer.isBuffer(input)) buf = input;
  else if (input instanceof Uint8Array) buf = Buffer.from(input);
  else if (typeof input === 'string') {
    const clean = input.startsWith('0x') ? input.slice(2) : input;
    if (/^[0-9a-fA-F]+$/.test(clean) && clean.length % 2 === 0) buf = Buffer.from(clean, 'hex');
    else buf = Buffer.from(input, 'utf8');
  } else {
    throw new Error(`${label} must be Buffer, Uint8Array, or string`);
  }
  if (expectedLen !== null && buf.length !== expectedLen) {
    throw new Error(`${label} must be ${expectedLen} bytes (got ${buf.length})`);
  }
  return buf;
}

function digestOf(domainTag, parts = []) {
  if (typeof domainTag !== 'string' || !domainTag.length || domainTag.length > 255) {
    throw new Error('domainTag must be a non-empty ASCII string (<= 255 bytes)');
  }
  const tag = Buffer.from(domainTag, 'ascii');
  const h = crypto.createHash('sha256');
  h.update(Buffer.from([tag.length]));
  h.update(tag);
  for (const part of parts) {
    h.update(Buffer.isBuffer(part) || part instanceof Uint8Array ? part : Buffer.from(String(part), 'utf8'));
  }
  return h.digest();
}

function digestHex(domainTag, parts = []) {
  return digestOf(domainTag, parts).toString('hex');
}

function canonicalJson(v) {
  if (typeof v === 'bigint') return JSON.stringify(v.toString(10));
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return JSON.stringify(Buffer.from(v).toString('hex'));
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
}

function keypairFromSeed(seedInput) {
  const seed = toBuf(seedInput, 32, 'ed25519 seed');
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubObj = crypto.createPublicKey(privateKey);
  const publicKey = Buffer.from(pubObj.export({ type: 'spki', format: 'der' }).subarray(-32));
  return {
    publicKey,
    privateKey,
    publicKeyHex: publicKey.toString('hex'),
    seedHex: seed.toString('hex'),
  };
}

function generateHubKeypair() {
  return keypairFromSeed(crypto.randomBytes(32));
}

function signDigest(digestInput, privateKey) {
  const d = toBuf(digestInput, 32, 'digest');
  const privObj = typeof privateKey === 'string' || Buffer.isBuffer(privateKey) || privateKey instanceof Uint8Array
    ? keypairFromSeed(privateKey).privateKey
    : privateKey;
  return Buffer.from(crypto.sign(null, d, privObj));
}

function verifyDigest(digestInput, sigInput, pubInput) {
  try {
    const d = toBuf(digestInput, 32, 'digest');
    const sig = toBuf(sigInput, 64, 'signature');
    const pub = toBuf(pubInput, 32, 'publicKey');
    const pubObj = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, pub]),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(null, d, pubObj, sig);
  } catch (e) {
    return false;
  }
}

module.exports = {
  Domain,
  toBuf,
  digestOf,
  digestHex,
  canonicalJson,
  generateHubKeypair,
  keypairFromSeed,
  signDigest,
  verifyDigest,
};
