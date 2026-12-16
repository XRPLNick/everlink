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

// Messages between clusters (docs/peering.md). Everything a cluster says to a neighbour waits
// in the page it keeps for that neighbour, which the neighbour's nodes read: each entry signed
// under the cluster's threshold key over "EVLM" || the page owner's account || the reader's
// account || seq (8 bytes) || sha256 of the entry's canonical JSON — so it can neither be forged,
// replayed to a third cluster or under another account, nor reordered — and the page's head
// (round, how far the owner has taken the reader's page, the newest entry, the reader's balance
// and hold there) over "EVLH" || owner || reader || sha256 of the head, so that a node of the
// owner's can serve a stale page and cannot invent one. Nothing is pushed: a cluster that has
// never heard of the owner is told its account (the hello, codec.js) and reads its Domain.
const crypto = require('crypto');
function stableJson(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
}
function u64(n) { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; }
function sha(v) { return crypto.createHash('sha256').update(stableJson(v)).digest(); }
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
// Canonicalize optional multi-hop route announcements carried in a mailbox head.
// Each entry names a reachable target cluster, the ordered cluster path beyond the sender,
// and the payment-channel IDs backing each hop (verified on-ledger by the reader).
// Optional `ledgers` tags each hop as 'xahau' or 'xrpl' (omitted when all hops are 'xahau'
// for backwards-compatible head signatures).
function cleanRoutes(routes) {
  if (!Array.isArray(routes) || !routes.length) return null;
  const out = [];
  for (const r of routes) {
    if (!r || typeof r !== 'object' || typeof r.target !== 'string') continue;
    if (!Array.isArray(r.path) || !Array.isArray(r.channels) || !r.path.length || r.path.length !== r.channels.length) continue;
    const entry = { target: String(r.target), path: r.path.map(String), channels: r.channels.map((c) => String(c).toUpperCase()) };
    if (Array.isArray(r.ledgers) && r.ledgers.length === r.path.length && r.ledgers.every((l) => l === 'xahau' || l === 'xrpl')) {
      if (r.ledgers.some((l) => l !== 'xahau')) entry.ledgers = r.ledgers.slice();
    }
    out.push(entry);
  }
  return out.length ? out : null;
}
// The head's fields, and nothing else, are what the signature covers.
function mailboxHead(h) {
  const base = { round: h.round, acked: h.acked, seq: h.seq, balance: String(h.balance), held: String(h.held) };
  const routes = cleanRoutes(h.routes);
  if (routes) base.routes = routes;
  return base;
}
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

// A cluster's phone book, in its account's Domain field:
//   "everlink:<ED key>;<endpoint>,<endpoint>…[;xrpl=<rAddress>]"
// — the key it signs with, its nodes' user endpoints (wss://host:port; sim:// in the simulator),
// and optionally its secondary XRPL multisig vault address for cross-ledger settlement.
const DOMAIN_RE = /^everlink:(ED[0-9A-Fa-f]{64});([^;]+)(?:;(.*))?$/;
const XRPL_TAG_ADDR_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
function parseEverlinkDomain(s) {
  const m = DOMAIN_RE.exec(String(s || '').trim());
  if (!m) return null;
  const endpoints = m[2].split(',').map((e) => e.trim()).filter((e) => /^(wss?|sim):\/\/[A-Za-z0-9.:_\-\[\]]+$/.test(e)).slice(0, 16);
  if (!endpoints.length) return null;
  const out = { key: `ed${m[1].slice(2).toLowerCase()}`, pub: m[1].toUpperCase(), endpoints };
  if (m[3]) {
    for (const part of m[3].split(';')) {
      const kv = part.trim();
      if (!kv) continue;
      const eq = kv.indexOf('=');
      if (eq < 1) return null;
      const k = kv.slice(0, eq).trim().toLowerCase();
      const v = kv.slice(eq + 1).trim();
      if (k === 'xrpl' && XRPL_TAG_ADDR_RE.test(v)) out.xrpl = v;
    }
  }
  return out;
}
function formatEverlinkDomain(pub, endpoints, opts = null) {
  let out = `everlink:${pub};${endpoints.join(',')}`;
  const xrplAddress = opts && opts.xrplAddress ? String(opts.xrplAddress).trim() : null;
  if (xrplAddress && XRPL_TAG_ADDR_RE.test(xrplAddress)) out += `;xrpl=${xrplAddress}`;
  return out;
}

module.exports = { verifyClaim, signClaim, signingData, bindingData, signBind, verifyBind, mailboxEntryData, verifyMailboxEntry, cleanRoutes, mailboxHead, mailboxHeadData, verifyMailboxHead, stableJson, parseEverlinkDomain, formatEverlinkDomain };
