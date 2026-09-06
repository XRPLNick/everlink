'use strict';

// Xahau/XRPL payment-channel claims (copy of contract/src/core/claims.js so the plugin has no dependency on the contract package). A claim is the channel owner's signature over
// "CLM\0" || channelId || amount(uint64 BE drops). Verification is pure crypto, so every
// node of the cluster reaches the same verdict without talking to the ledger.

const codec = require('ripple-binary-codec');
const kp = require('ripple-keypairs');

function signingData(channelId, drops) {
  return codec.encodeForSigningClaim({ channel: channelId, amount: String(drops) });
}

function verifyClaim({ channel, amount, signature, publicKey }) {
  try {
    return kp.verify(signingData(channel, amount), signature, publicKey);
  } catch (e) {
    return false;
  }
}

// Used by peers (the plugin) — never by the contract, which holds no channel keys.
function signClaim({ channel, amount, privateKey }) {
  return kp.sign(signingData(channel, amount), privateKey);
}

// Binding a channel to a peer. A channel's first claim must prove that the presenter holds the
// channel's key, or anyone who sees the claim on its way in — the operator of the node it
// crosses — could present it first under a key of their own and be credited. The proof is the
// channel key's signature over "EVLB" || channelId || the peer's 32-byte HotPocket key: a
// different prefix from a claim's "CLM\0", so neither can pass for the other.
function peerKeyBytes(peerKey) {
  const k = String(peerKey);
  const hex = k.length === 66 && /^ed/i.test(k) ? k.slice(2) : k;
  if (!/^[0-9A-Fa-f]{64}$/.test(hex)) throw new Error('peer key must be 32 bytes of hex (with or without the "ed" prefix)');
  return Buffer.from(hex, 'hex');
}
function bindingData(channelId, peerKey) {
  return Buffer.concat([Buffer.from('EVLB', 'ascii'), Buffer.from(channelId, 'hex'), peerKeyBytes(peerKey)]).toString('hex').toUpperCase();
}
function signBind({ channel, peerKey, privateKey }) {
  return kp.sign(bindingData(channel, peerKey), privateKey);
}
function verifyBind({ channel, peerKey, signature, publicKey }) {
  try {
    return kp.verify(bindingData(channel, peerKey), signature, publicKey);
  } catch (e) {
    return false;
  }
}

module.exports = { verifyClaim, signClaim, signingData, bindingData, signBind, verifyBind };
