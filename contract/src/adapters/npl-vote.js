'use strict';

// Minimal NPL "election" helper, in the spirit of everpocket's VoteContext but with no
// dependencies, used by the simulator bridge (the production bridge uses everpocket's
// VoteContext so that it shares the single NPL consumer with the Xrpl/Evernode contexts).
//
// Every node broadcasts {e: election, d: data}; vote() resolves with all votes received
// for that election once `expected` arrived or `timeoutMs` elapsed. Callers must reduce
// the result deterministically (quorumMajority, median, ...) — never "first received".

const crypto = require('crypto');

const buses = new WeakMap();

class NplBus {
  constructor(ctx) {
    this.ctx = ctx;
    this.elections = new Map(); // name -> { votes: [], waiters: [] }
    ctx.unl.onMessage((node, msg) => {
      let parsed;
      try { parsed = JSON.parse(msg.toString()); } catch (e) { return; }
      if (!parsed || typeof parsed.e !== 'string') return;
      const el = this.election(parsed.e);
      el.votes.push({ sender: node.publicKey, data: parsed.d });
      for (const w of el.waiters) w();
    });
  }
  election(name) {
    if (!this.elections.has(name)) this.elections.set(name, { votes: [], waiters: [] });
    return this.elections.get(name);
  }
  // `data` undefined: collect the election's votes without casting one (a listener).
  async vote(name, data, { expected, timeoutMs }) {
    const el = this.election(name);
    if (data !== undefined) await this.ctx.unl.send(JSON.stringify({ e: name, d: data }));
    await new Promise((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      function done() { clearTimeout(timer); resolve(); }
      const check = () => { if (el.votes.length >= expected) done(); };
      el.waiters.push(check);
      check();
    });
    return el.votes.slice();
  }
}

function busFor(ctx) {
  if (!buses.has(ctx)) buses.set(ctx, new NplBus(ctx));
  return buses.get(ctx);
}

function canonical(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(canonical);
  const out = {};
  for (const k of Object.keys(v).sort()) {
    if (v[k] !== undefined) out[k] = canonical(v[k]);
  }
  return out;
}

function digest(v) {
  return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

// BFT supermajority quorum size: 2-of-3, 3-of-4, 4-of-5, 5-of-7, etc.
function bftQuorum(expected) {
  const n = Number(expected) || 0;
  return n < 2 ? 1 : Math.max(2, Math.ceil((2 * n) / 3));
}

// One vote per sender (first vote wins) and optionally restricted to active UNL senders,
// preventing a single Byzantine node from ballot-stuffing any NPL election.
function dedupeVotes(votes, allowedSenders = null) {
  const allowed = allowedSenders ? (allowedSenders instanceof Set ? allowedSenders : new Set(allowedSenders)) : null;
  const seen = new Set();
  const out = [];
  for (const v of votes || []) {
    if (!v || typeof v !== 'object') continue;
    const sender = typeof v.sender === 'string' && v.sender ? v.sender : null;
    if (sender) {
      if (allowed && !allowed.has(sender)) continue;
      if (seen.has(sender)) continue;
      seen.add(sender);
    }
    out.push(v);
  }
  return out;
}

// Pick the value most distinct nodes voted for; ties broken by digest order so every node agrees.
function majority(votes, allowedSenders = null) {
  const unique = dedupeVotes(votes, allowedSenders);
  const tally = new Map();
  for (const v of unique) {
    const d = digest(v.data);
    const t = tally.get(d) || { count: 0, value: v.data };
    t.count += 1; tally.set(d, t);
  }
  const ranked = [...tally.entries()].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1));
  return ranked.length ? ranked[0][1].value : null;
}

// The value more than half of `expected` distinct nodes voted for, or null: for results that
// every node must apply identically, a plurality among a partial set of votes is not good enough.
function strictMajority(votes, expected, allowedSenders = null) {
  const unique = dedupeVotes(votes, allowedSenders);
  const tally = new Map();
  for (const v of unique) {
    const d = digest(v.data);
    const t = tally.get(d) || { count: 0, value: v.data };
    t.count += 1; tally.set(d, t);
  }
  for (const t of tally.values()) if (t.count * 2 > expected) return t.value;
  return null;
}

// BFT supermajority reduction: requires at least `customQuorum || bftQuorum(expected)` distinct
// UNL nodes to agree on the exact value (e.g., 5-of-7 on a 7-node cluster, 2-of-3 on a 3-node
// cluster). Returns null if no value reaches the BFT quorum.
function quorumMajority(votes, expected, customQuorum = null, allowedSenders = null) {
  const unique = dedupeVotes(votes, allowedSenders);
  const req = Number.isInteger(customQuorum) && customQuorum > 0 ? customQuorum : bftQuorum(expected);
  const tally = new Map();
  for (const v of unique) {
    const d = digest(v.data);
    const t = tally.get(d) || { count: 0, value: v.data };
    t.count += 1; tally.set(d, t);
  }
  const ranked = [...tally.entries()]
    .filter(([, t]) => t.count >= req)
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1));
  return ranked.length ? ranked[0][1].value : null;
}

// BFT lower-median oracle reduction for FX rate quotes (`{ [assetId]: "<scaled BigInt string>" }`):
// requires at least `bftQuorum(expected)` distinct UNL quotes per asset, sorts ascending as BigInt,
// and picks index floor((k - 1) / 2). In a 5-of-7 cluster, up to 2 lying Byzantine nodes cannot
// drag the median outside the honest range, and 1-tick DEX jitter across honest nodes never breaks
// agreement.
function reduceRateVotes(votes, expected, customQuorum = null, allowedSenders = null) {
  const unique = dedupeVotes(votes, allowedSenders);
  const req = Number.isInteger(customQuorum) && customQuorum > 0 ? customQuorum : bftQuorum(expected);
  const assets = new Set();
  for (const v of unique) {
    if (v.data && typeof v.data === 'object') {
      for (const k of Object.keys(v.data)) assets.add(k);
    }
  }
  const out = {};
  for (const a of [...assets].sort()) {
    const vals = [];
    for (const v of unique) {
      const raw = v.data && v.data[a];
      if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'bigint') continue;
      const s = String(raw).trim();
      if (!/^[0-9]{1,30}$/.test(s)) continue;
      const b = BigInt(s);
      if (b > 0n) vals.push(b);
    }
    if (vals.length < req) continue;
    vals.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    out[a] = vals[Math.floor((vals.length - 1) / 2)].toString(10);
  }
  return out;
}

// Per-field deterministic reduction for peering observations (`everlink-peering`).
// Nodes read different endpoints of each neighbour, so whole-object majority would drop valid
// threshold-signed pages whenever two nodes fail on different neighbours in the same round.
//   * domains: unsigned account_info strings — require a BFT quorum per account.
//   * mailboxes: every proposed page was already verified under the neighbour's FROST threshold
//     key (EVLH + EVLM) — pick the valid page with the newest head.round (ties broken by entry
//     count descending, then canonical digest ascending).
function reducePeeringVotes(votes, expected, customQuorum = null, allowedSenders = null) {
  const unique = dedupeVotes(votes, allowedSenders).filter((v) => v.data && typeof v.data === 'object');
  if (!unique.length) return {};
  const req = Number.isInteger(customQuorum) && customQuorum > 0 ? customQuorum : bftQuorum(expected);

  // Domains: per-account BFT quorum.
  const domainAccounts = new Set();
  for (const v of unique) {
    if (v.data.domains && typeof v.data.domains === 'object') {
      for (const a of Object.keys(v.data.domains)) domainAccounts.add(a);
    }
  }
  const domains = {};
  for (const a of [...domainAccounts].sort()) {
    const perAcct = [];
    for (const v of unique) {
      if (v.data.domains && Object.prototype.hasOwnProperty.call(v.data.domains, a)) {
        perAcct.push({ sender: v.sender, data: v.data.domains[a] });
      }
    }
    const agreed = quorumMajority(perAcct, expected, req);
    if (agreed !== null || perAcct.filter((x) => x.data === null).length >= req) {
      domains[a] = agreed;
    }
  }

  // Mailboxes: per-account newest threshold-signed head wins.
  const mbAccounts = new Set();
  for (const v of unique) {
    if (v.data.mailboxes && typeof v.data.mailboxes === 'object') {
      for (const a of Object.keys(v.data.mailboxes)) mbAccounts.add(a);
    }
  }
  const mailboxes = {};
  for (const a of [...mbAccounts].sort()) {
    let best = null;
    let bestRound = -1;
    let bestEntries = -1;
    let bestDigest = '';
    for (const v of unique) {
      const mb = v.data.mailboxes && v.data.mailboxes[a];
      if (!mb || !mb.head || !Number.isInteger(mb.head.round)) continue;
      const r = mb.head.round;
      const len = Array.isArray(mb.entries) ? mb.entries.length : 0;
      const d = digest(mb);
      if (!best || r > bestRound || (r === bestRound && (len > bestEntries || (len === bestEntries && d < bestDigest)))) {
        best = mb; bestRound = r; bestEntries = len; bestDigest = d;
      }
    }
    if (best) mailboxes[a] = best;
  }

  const out = {};
  if (Object.keys(domains).length) out.domains = domains;
  if (Object.keys(mailboxes).length) out.mailboxes = mailboxes;
  return out;
}

// Deterministic BFT reduction for ledger-fact observations (`everlink-facts`).
// Security-critical ledger state (balances, reserves, channels, validated/failed txs, quorum,
// ownDomain, endpoints, inherited/deposits/ious/routeChannels/neighbourPayouts) requires a strict
// BFT supermajority exact digest (`>= req`, e.g. 5-of-7). Observation height (`ledgerIndex`,
// `xrpl.ledgerIndex`) ticks every ~3s on Xahau Mainnet and naturally splits geographically
// distributed nodes across adjacent ledgers; it is reduced via BFT lower-median across the
// winning quorum bucket so 1-ledger skew never breaks agreement while up to f Byzantine nodes
// cannot push it outside the honest range. Per-node lease/clock cache transitions and thresholdKey
// are each reduced via strict `>= req` quorumMajority among the winning bucket.
function reduceLedgerFacts(votes, expected, customQuorum = null, allowedSenders = null) {
  const unique = dedupeVotes(votes, allowedSenders).filter((v) => v.data && typeof v.data === 'object');
  const req = Number.isInteger(customQuorum) && customQuorum > 0 ? customQuorum : bftQuorum(expected);
  if (unique.length < req) return null;

  const coreOf = (d) => {
    const c = { ...d };
    delete c.ledgerIndex;
    delete c.lease;
    delete c.leaseNote;
    delete c.clock;
    delete c.thresholdKey;
    delete c.inheritedScannedTo;
    delete c.depositsScannedTo;
    if (c.xrpl && typeof c.xrpl === 'object') {
      const x = { ...c.xrpl };
      delete x.ledgerIndex;
      c.xrpl = x;
    }
    return c;
  };

  const tally = new Map();
  for (const v of unique) {
    const core = coreOf(v.data);
    const d = digest(canonical(core));
    const t = tally.get(d) || { count: 0, core, votes: [] };
    t.count += 1;
    t.votes.push(v);
    tally.set(d, t);
  }
  const ranked = [...tally.entries()]
    .filter(([, t]) => t.count >= req)
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1));
  if (!ranked.length) return null;

  const bucket = ranked[0][1];
  const winners = bucket.votes;
  const out = JSON.parse(JSON.stringify(bucket.core));

  const ledgerVals = winners
    .map((v) => Number(v.data.ledgerIndex))
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  out.ledgerIndex = ledgerVals.length ? ledgerVals[Math.floor((ledgerVals.length - 1) / 2)] : 0;

  if (out.xrpl && typeof out.xrpl === 'object') {
    const xrplLedgerVals = winners
      .map((v) => Number(v.data.xrpl && v.data.xrpl.ledgerIndex))
      .filter((n) => Number.isFinite(n) && n >= 0)
      .sort((a, b) => a - b);
    if (xrplLedgerVals.length) {
      out.xrpl.ledgerIndex = xrplLedgerVals[Math.floor((xrplLedgerVals.length - 1) / 2)];
    }
  }

  const agreedLease = quorumMajority(
    winners.map((v) => ({
      sender: v.sender,
      data: canonical({
        lease: v.data.lease === undefined ? null : v.data.lease,
        leaseNote: v.data.leaseNote === undefined ? null : v.data.leaseNote,
        clock: v.data.clock === undefined ? null : v.data.clock,
      }),
    })),
    expected,
    req,
  );
  if (agreedLease !== null) {
    out.lease = agreedLease.lease;
    out.leaseNote = agreedLease.leaseNote;
    out.clock = agreedLease.clock;
  } else {
    out.lease = null;
    out.leaseNote = null;
    out.clock = null;
  }

  const agreedTk = quorumMajority(
    winners
      .filter((v) => v.data.thresholdKey)
      .map((v) => ({ sender: v.sender, data: canonical(v.data.thresholdKey) })),
    expected,
    req,
  );
  if (agreedTk !== null) out.thresholdKey = agreedTk;

  if (out.inherited) {
    const inhVals = winners
      .map((v) => Number(v.data.inheritedScannedTo))
      .filter((n) => Number.isFinite(n) && n >= 0);
    if (inhVals.length) out.inheritedScannedTo = Math.min(...inhVals);
  }

  const depKeys = new Set();
  for (const v of winners) {
    if (v.data.depositsScannedTo && typeof v.data.depositsScannedTo === 'object') {
      for (const k of Object.keys(v.data.depositsScannedTo)) depKeys.add(k);
    }
  }
  if (depKeys.size) {
    const scanned = {};
    for (const k of [...depKeys].sort()) {
      const vals = winners
        .map((v) => Number(v.data.depositsScannedTo && v.data.depositsScannedTo[k]))
        .filter((n) => Number.isFinite(n) && n >= 0);
      if (vals.length >= req) scanned[k] = Math.min(...vals);
    }
    if (Object.keys(scanned).length) out.depositsScannedTo = scanned;
  }

  return out;
}

module.exports = {
  busFor, bftQuorum, dedupeVotes, majority, strictMajority, quorumMajority, reduceLedgerFacts, reduceRateVotes, reducePeeringVotes, canonical, digest,
};
