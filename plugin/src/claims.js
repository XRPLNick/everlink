'use strict';

// Xahau/XRPL payment-channel claims. A claim is the channel owner's signature over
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

// Messages between clusters (docs/peering.md). A cluster's message to another travels inside
// an envelope {t:"x", from, seq, ack, m, sig} signed under the sender's threshold key over
// "EVLX" || the sender's account || the receiver's account || seq (8 bytes) || ack (8 bytes) ||
// sha256 of the message's canonical JSON — so it can neither be forged, replayed to a third
// cluster or under another account, nor reordered. The answers wait in the receiver's mailbox
// for the sender: each entry signed over "EVLM" || the mailbox owner's account || the reader's
// account || seq || sha256 of the entry, and the box's head (round, how far the owner has taken
// the reader's messages, the newest entry, the reader's balance and hold there) over "EVLH" ||
// owner || reader || sha256 of the head — so a node of the owner's can serve a stale mailbox
// and cannot invent one.
const crypto = require('crypto');
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
}
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; }
function sha(v) { return crypto.createHash('sha256').update(stableJson(v)).digest(); }
function envelopeData(fromAccount, toAccount, seq, ack, m) {
  return Buffer.concat([Buffer.from('EVLX', 'ascii'), Buffer.from(String(fromAccount), 'ascii'), Buffer.from('>', 'ascii'), Buffer.from(String(toAccount), 'ascii'), u64(seq), u64(ack), sha(m)]);
}
function verifyEnvelope({ fromAccount, toAccount, seq, ack, m, signature, publicKey }) {
  try {
    return kp.verify(envelopeData(fromAccount, toAccount, seq, ack, m).toString('hex').toUpperCase(), signature, publicKey);
  } catch (e) {
    return false;
  }
}
function mailboxEntryData(ownerAccount, readerAccount, seq, m) {
  return Buffer.concat([Buffer.from('EVLM', 'ascii'), Buffer.from(String(ownerAccount), 'ascii'), Buffer.from('>', 'ascii'), Buffer.from(String(readerAccount), 'ascii'), u64(seq), sha(m)]);
}
function verifyMailboxEntry({ ownerAccount, readerAccount, seq, m, signature, publicKey }) {
  try {
    return kp.verify(mailboxEntryData(ownerAccount, readerAccount, seq, m).toString('hex').toUpperCase(), signature, publicKey);
  } catch (e) {
    return false;
  }
}
// The head's fields, and nothing else, are what the signature covers.
function mailboxHead(h) { return { round: h.round, acked: h.acked, seq: h.seq, balance: String(h.balance), held: String(h.held) }; }
function mailboxHeadData(ownerAccount, readerAccount, head) {
  return Buffer.concat([Buffer.from('EVLH', 'ascii'), Buffer.from(String(ownerAccount), 'ascii'), Buffer.from('>', 'ascii'), Buffer.from(String(readerAccount), 'ascii'), sha(mailboxHead(head))]);
}
function verifyMailboxHead({ ownerAccount, readerAccount, head, signature, publicKey }) {
  try {
    return kp.verify(mailboxHeadData(ownerAccount, readerAccount, head).toString('hex').toUpperCase(), signature, publicKey);
  } catch (e) {
    return false;
  }
}

// A cluster's phone book, in its account's Domain field: "everlink:<ED key>;<endpoint>,<endpoint>…"
// — the key it signs with and its nodes' user endpoints (wss://host:port; sim:// in the simulator).
const DOMAIN_RE = /^everlink:(ED[0-9A-Fa-f]{64});([^;]+)$/;
function parseEverlinkDomain(s) {
  const m = DOMAIN_RE.exec(String(s || '').trim());
  if (!m) return null;
  const endpoints = m[2].split(',').map((e) => e.trim()).filter((e) => /^(wss?|sim):\/\/[A-Za-z0-9.:_\-\[\]]+$/.test(e)).slice(0, 16);
  if (!endpoints.length) return null;
  return { key: `ed${m[1].slice(2).toLowerCase()}`, pub: m[1].toUpperCase(), endpoints };
}
function formatEverlinkDomain(pub, endpoints) { return `everlink:${pub};${endpoints.join(',')}`; }

module.exports = { verifyClaim, signClaim, signingData, bindingData, signBind, verifyBind, envelopeData, verifyEnvelope, mailboxEntryData, verifyMailboxEntry, mailboxHead, mailboxHeadData, verifyMailboxHead, stableJson, parseEverlinkDomain, formatEverlinkDomain };
