'use strict';

// Minimal NPL "election" helper, in the spirit of everpocket's VoteContext but with no
// dependencies, used by the simulator bridge (the production bridge uses everpocket's
// VoteContext so that it shares the single NPL consumer with the Xrpl/Evernode contexts).
//
// Every node broadcasts {e: election, d: data}; vote() resolves with all votes received
// for that election once `expected` arrived or `timeoutMs` elapsed. Callers must reduce
// the result deterministically (majority, min, max...) — never "first received".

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

function digest(v) {
  return crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
}

// Pick the value most nodes voted for; ties broken by digest order so every node agrees.
function majority(votes) {
  const tally = new Map();
  for (const v of votes) {
    const d = digest(v.data);
    const t = tally.get(d) || { count: 0, value: v.data };
    t.count += 1; tally.set(d, t);
  }
  const ranked = [...tally.entries()].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1));
  return ranked.length ? ranked[0][1].value : null;
}

// The value more than half of `expected` nodes voted for, or null: for results that every node
// must apply identically, a plurality among a partial set of votes is not good enough.
function strictMajority(votes, expected) {
  const tally = new Map();
  for (const v of votes) {
    const d = digest(v.data);
    const t = tally.get(d) || { count: 0, value: v.data };
    t.count += 1; tally.set(d, t);
  }
  for (const t of tally.values()) if (t.count * 2 > expected) return t.value;
  return null;
}

// Per-field deterministic reduction for peering observations (`everlink-peering`).
// Nodes read different endpoints of each neighbour, so whole-object majority would drop valid
// threshold-signed pages whenever two nodes fail on different neighbours in the same round.
//   * domains: unsigned account_info strings — require a strict majority per account.
//   * mailboxes: every proposed page was already verified under the neighbour's FROST threshold
//     key (EVLH + EVLM) — pick the valid page with the newest head.round (ties broken by entry
//     count descending, then canonical digest ascending).
function reducePeeringVotes(votes, expected) {
  const seen = new Set();
  const unique = [];
  for (const v of votes || []) {
    if (!v || !v.data || typeof v.data !== 'object') continue;
    const sender = typeof v.sender === 'string' ? v.sender : null;
    if (sender) {
      if (seen.has(sender)) continue;
      seen.add(sender);
    }
    unique.push(v);
  }
  if (!unique.length) return {};

  // Domains: per-account strict majority.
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
    const agreed = strictMajority(perAcct, expected);
    if (agreed !== null || perAcct.filter((x) => x.data === null).length * 2 > expected) {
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

module.exports = { busFor, majority, strictMajority, reducePeeringVotes, digest };
