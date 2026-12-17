'use strict';

// Off-hub promises matching upstream `justmoon/dassie` (`crates/dassie-hub/src/promise.rs`)
// byte-for-byte:
//   * Commitment (64 bytes):  hold(u64 BE) || sequence(u64 BE) || amount(u64 BE) || condition(32B) || expiry(u64 BE)
//   * Claim      (24 bytes):  hold(u64 BE) || total(u64 BE)    || through(u64 BE)
//   * Release    (24 bytes):  hold(u64 BE) || sequence(u64 BE) || expiry(u64 BE)
//   * Signed<T>:              encoded(T)   || ed25519_signature(64B)
//   * Fulfilled  (160 bytes): Signed<Commitment>(128B) || fulfillment(32B)

const crypto = require('crypto');
const { Domain, toBuf, digestOf, signDigest, verifyDigest } = require('./digest');

const COMMITMENT_LEN = 64;
const CLAIM_LEN = 24;
const RELEASE_LEN = 24;
const SIGNATURE_LEN = 64;
const FULFILLMENT_LEN = 32;
const SIGNED_COMMITMENT_LEN = COMMITMENT_LEN + SIGNATURE_LEN; // 128
const SIGNED_CLAIM_LEN = CLAIM_LEN + SIGNATURE_LEN;           // 88
const SIGNED_RELEASE_LEN = RELEASE_LEN + SIGNATURE_LEN;       // 88
const FULFILLED_LEN = SIGNED_COMMITMENT_LEN + FULFILLMENT_LEN; // 160

const MAX_U64 = (1n << 64n) - 1n;

function toU64(v, label = 'u64') {
  const b = typeof v === 'bigint' ? v : BigInt(String(v));
  if (b < 0n || b > MAX_U64) throw new Error(`${label} out of uint64 range`);
  return b;
}

// ---- Commitment -----------------------------------------------------------------------------

function encodeCommitment({ hold, sequence, amount, condition, expiry }) {
  const cond = toBuf(condition, 32, 'condition');
  const buf = Buffer.alloc(COMMITMENT_LEN);
  buf.writeBigUInt64BE(toU64(hold, 'hold'), 0);
  buf.writeBigUInt64BE(toU64(sequence, 'sequence'), 8);
  buf.writeBigUInt64BE(toU64(amount, 'amount'), 16);
  cond.copy(buf, 24);
  buf.writeBigUInt64BE(toU64(expiry, 'expiry'), 56);
  return buf;
}

function decodeCommitment(raw, offset = 0) {
  const buf = toBuf(raw, null, 'commitment');
  if (buf.length - offset < COMMITMENT_LEN) throw new Error('commitment buffer too short');
  return {
    hold: buf.readBigUInt64BE(offset),
    sequence: buf.readBigUInt64BE(offset + 8),
    amount: buf.readBigUInt64BE(offset + 16),
    condition: Buffer.from(buf.subarray(offset + 24, offset + 56)),
    expiry: buf.readBigUInt64BE(offset + 56),
  };
}

function commitmentDigest(hubId, commitment) {
  return digestOf(Domain.Commitment, [toBuf(hubId, 32, 'hubId'), encodeCommitment(commitment)]);
}

function isFulfilledBy(commitment, fulfillment) {
  const pre = toBuf(fulfillment, 32, 'fulfillment');
  const cond = toBuf(commitment.condition, 32, 'condition');
  const hash = crypto.createHash('sha256').update(pre).digest();
  return crypto.timingSafeEqual(hash, cond);
}

function signCommitment(commitment, hubId, privateKey) {
  const sig = signDigest(commitmentDigest(hubId, commitment), privateKey);
  return {
    value: {
      hold: toU64(commitment.hold, 'hold'),
      sequence: toU64(commitment.sequence, 'sequence'),
      amount: toU64(commitment.amount, 'amount'),
      condition: Buffer.from(toBuf(commitment.condition, 32, 'condition')),
      expiry: toU64(commitment.expiry, 'expiry'),
    },
    signature: sig,
  };
}

function verifyCommitment(signedCommitment, hubId, payerPublicKey) {
  if (!signedCommitment || !signedCommitment.value || !signedCommitment.signature) return false;
  return verifyDigest(commitmentDigest(hubId, signedCommitment.value), signedCommitment.signature, payerPublicKey);
}

function encodeSignedCommitment(signedCommitment) {
  return Buffer.concat([
    encodeCommitment(signedCommitment.value),
    toBuf(signedCommitment.signature, SIGNATURE_LEN, 'signature'),
  ]);
}

function decodeSignedCommitment(raw, offset = 0) {
  const buf = toBuf(raw, null, 'signedCommitment');
  if (buf.length - offset < SIGNED_COMMITMENT_LEN) throw new Error('signedCommitment buffer too short');
  return {
    value: decodeCommitment(buf, offset),
    signature: Buffer.from(buf.subarray(offset + COMMITMENT_LEN, offset + SIGNED_COMMITMENT_LEN)),
  };
}

// ---- Claim ----------------------------------------------------------------------------------

function encodeClaim({ hold, total, through }) {
  const buf = Buffer.alloc(CLAIM_LEN);
  buf.writeBigUInt64BE(toU64(hold, 'hold'), 0);
  buf.writeBigUInt64BE(toU64(total, 'total'), 8);
  buf.writeBigUInt64BE(toU64(through, 'through'), 16);
  return buf;
}

function decodeClaim(raw, offset = 0) {
  const buf = toBuf(raw, null, 'claim');
  if (buf.length - offset < CLAIM_LEN) throw new Error('claim buffer too short');
  return {
    hold: buf.readBigUInt64BE(offset),
    total: buf.readBigUInt64BE(offset + 8),
    through: buf.readBigUInt64BE(offset + 16),
  };
}

function claimDigest(hubId, claim) {
  return digestOf(Domain.Claim, [toBuf(hubId, 32, 'hubId'), encodeClaim(claim)]);
}

function signClaim(claim, hubId, privateKey) {
  const sig = signDigest(claimDigest(hubId, claim), privateKey);
  return {
    value: {
      hold: toU64(claim.hold, 'hold'),
      total: toU64(claim.total, 'total'),
      through: toU64(claim.through, 'through'),
    },
    signature: sig,
  };
}

function verifyClaim(signedClaim, hubId, payerPublicKey) {
  if (!signedClaim || !signedClaim.value || !signedClaim.signature) return false;
  return verifyDigest(claimDigest(hubId, signedClaim.value), signedClaim.signature, payerPublicKey);
}

function encodeSignedClaim(signedClaim) {
  return Buffer.concat([
    encodeClaim(signedClaim.value),
    toBuf(signedClaim.signature, SIGNATURE_LEN, 'signature'),
  ]);
}

function decodeSignedClaim(raw, offset = 0) {
  const buf = toBuf(raw, null, 'signedClaim');
  if (buf.length - offset < SIGNED_CLAIM_LEN) throw new Error('signedClaim buffer too short');
  return {
    value: decodeClaim(buf, offset),
    signature: Buffer.from(buf.subarray(offset + CLAIM_LEN, offset + SIGNED_CLAIM_LEN)),
  };
}

// ---- Release (Protocol v2 — Signed Rejects) -------------------------------------------------

function releaseOf(commitment) {
  return {
    hold: toU64(commitment.hold, 'hold'),
    sequence: toU64(commitment.sequence, 'sequence'),
    expiry: toU64(commitment.expiry, 'expiry'),
  };
}

function encodeRelease({ hold, sequence, expiry }) {
  const buf = Buffer.alloc(RELEASE_LEN);
  buf.writeBigUInt64BE(toU64(hold, 'hold'), 0);
  buf.writeBigUInt64BE(toU64(sequence, 'sequence'), 8);
  buf.writeBigUInt64BE(toU64(expiry, 'expiry'), 16);
  return buf;
}

function decodeRelease(raw, offset = 0) {
  const buf = toBuf(raw, null, 'release');
  if (buf.length - offset < RELEASE_LEN) throw new Error('release buffer too short');
  return {
    hold: buf.readBigUInt64BE(offset),
    sequence: buf.readBigUInt64BE(offset + 8),
    expiry: buf.readBigUInt64BE(offset + 16),
  };
}

function releaseDigest(hubId, release) {
  return digestOf(Domain.Release, [toBuf(hubId, 32, 'hubId'), encodeRelease(release)]);
}

function signRelease(release, hubId, payeePrivateKey) {
  const sig = signDigest(releaseDigest(hubId, release), payeePrivateKey);
  return {
    value: {
      hold: toU64(release.hold, 'hold'),
      sequence: toU64(release.sequence, 'sequence'),
      expiry: toU64(release.expiry, 'expiry'),
    },
    signature: sig,
  };
}

function verifyRelease(signedRelease, hubId, payeePublicKey) {
  if (!signedRelease || !signedRelease.value || !signedRelease.signature) return false;
  return verifyDigest(releaseDigest(hubId, signedRelease.value), signedRelease.signature, payeePublicKey);
}

function encodeSignedRelease(signedRelease) {
  return Buffer.concat([
    encodeRelease(signedRelease.value),
    toBuf(signedRelease.signature, SIGNATURE_LEN, 'signature'),
  ]);
}

function decodeSignedRelease(raw, offset = 0) {
  const buf = toBuf(raw, null, 'signedRelease');
  if (buf.length - offset < SIGNED_RELEASE_LEN) throw new Error('signedRelease buffer too short');
  return {
    value: decodeRelease(buf, offset),
    signature: Buffer.from(buf.subarray(offset + RELEASE_LEN, offset + SIGNED_RELEASE_LEN)),
  };
}

// ---- Fulfilled (Signed<Commitment> || fulfillment) ------------------------------------------

function encodeFulfilled({ commitment, fulfillment }) {
  return Buffer.concat([
    encodeSignedCommitment(commitment),
    toBuf(fulfillment, FULFILLMENT_LEN, 'fulfillment'),
  ]);
}

function decodeFulfilled(raw, offset = 0) {
  const buf = toBuf(raw, null, 'fulfilled');
  if (buf.length - offset < FULFILLED_LEN) throw new Error('fulfilled buffer too short');
  return {
    commitment: decodeSignedCommitment(buf, offset),
    fulfillment: Buffer.from(buf.subarray(offset + SIGNED_COMMITMENT_LEN, offset + FULFILLED_LEN)),
  };
}

module.exports = {
  COMMITMENT_LEN,
  CLAIM_LEN,
  RELEASE_LEN,
  SIGNATURE_LEN,
  FULFILLMENT_LEN,
  SIGNED_COMMITMENT_LEN,
  SIGNED_CLAIM_LEN,
  SIGNED_RELEASE_LEN,
  FULFILLED_LEN,
  encodeCommitment,
  decodeCommitment,
  commitmentDigest,
  isFulfilledBy,
  signCommitment,
  verifyCommitment,
  encodeSignedCommitment,
  decodeSignedCommitment,
  encodeClaim,
  decodeClaim,
  claimDigest,
  signClaim,
  verifyClaim,
  encodeSignedClaim,
  decodeSignedClaim,
  releaseOf,
  encodeRelease,
  decodeRelease,
  releaseDigest,
  signRelease,
  verifyRelease,
  encodeSignedRelease,
  decodeSignedRelease,
  encodeFulfilled,
  decodeFulfilled,
};
