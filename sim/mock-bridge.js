'use strict';

// Simulator bridge between the contract and the mock Xahau ledger. It mirrors what the
// production bridge does with everpocket: every node observes the ledger itself, the
// cluster votes over NPL on what it saw, and the majority view becomes the round's facts.
// Submissions are voted on the same way, so a node that saw a different result cannot
// diverge in state. Lease renewals are the core's "extend" intents, as in production.

const path = require('path');
const { busFor, bftQuorum, quorumMajority, reducePeeringVotes, reduceRateVotes } = require('../contract/src/adapters/npl-vote');
const { ThresholdKey } = require('../contract/src/adapters/threshold-key');
const { assessQuorumTrust } = require('../contract/src/adapters/xahau-bridge');
const claims = require('../contract/src/core/claims');
const { signingData: claimSigningData } = claims;
const { inheritedPeerFromMemos, depositPeerFromMemos } = require('../contract/src/core/connector');
const { iouValueToUnits, decodeXrplCurrencyCode } = require('../contract/src/core/amounts');

const MOCK_LEDGERS_UNTIL_LOST = 6; // ledgers (rounds here) before an unseen submission counts as never made

class MockBridge {
  constructor(mock, { masterAddress, factsEvery = 1, voteTimeoutMs = 1500, predecessorAddress = null, minQuorum = null, hostMeta = null, mockXrpl = null, xrplAddress = null, assets = null, baseAsset = 'XAH', rateJitterFn = null } = {}) {
    this.mock = mock;
    this.master = masterAddress;
    this.factsEvery = factsEvery;
    this.voteTimeoutMs = voteTimeoutMs;
    this.predecessor = predecessorAddress;
    this.minQuorum = Number.isInteger(minQuorum) && minQuorum >= 2 ? minQuorum : null;
    this.hostMeta = hostMeta || null;
    this.mockXrpl = mockXrpl || null;
    this.xrplAddress = xrplAddress || null;
    this.assets = assets || null;
    this.baseAsset = String(baseAsset || 'XAH');
    this.rateJitterFn = typeof rateJitterFn === 'function' ? rateJitterFn : null;
    this._closedForRound = 0;
    this._closedXrplForRound = 0;
    // Test hook: intents (by id) whose submission is applied to the ledger but reported as
    // failed — what everpocket did on mainnet on 6 September 2026.
    this.misreport = new Set();
    // Test hook: intents (by id) whose submission never reaches the ledger and is reported failed.
    this.drop = new Set();
    // The cluster's threshold key, one holder per node (the bridge object is shared by the
    // simulator's nodes; the key file lives in each node's own directory, outside its state).
    this.keys = new Map(); // node public key -> ThresholdKey
    this.thresholdKeyEnabled = true;
  }

  _keyFor(ctx) {
    if (!this.keys.has(ctx.publicKey)) this.keys.set(ctx.publicKey, new ThresholdKey({ dir: path.join(ctx.sim.stateDir, '..'), quorum: this.minQuorum, log: () => {} }));
    return this.keys.get(ctx.publicKey);
  }
  _voter(ctx) { return (name, data, opts) => busFor(ctx).vote(name, data, opts); }

  // Signatures under the cluster's key (threshold-key.js): { id: hex } for what a quorum signed.
  async signWithKey(ctx, state, messages) {
    if (!state.thresholdKey) return {};
    return this._keyFor(ctx).sign(ctx, state.thresholdKey, messages, this._voter(ctx));
  }

  // Intents whose submission was never recorded or was reported failed: found on the ledger by
  // their memo, or declared lost after their window — as the production bridge's _reconcile.
  _reconcile(state, lcl) {
    const { intentIdFromMemos } = require('../contract/src/core/connector');
    const stale = [];
    for (const [id, p] of Object.entries(state.payouts || {})) if (!p.channel && p.status === 'planned' && !p.txHash && p.lcl < lcl) stale.push({ id, plannedLedger: p.plannedLedger, payout: p, ledgerName: p.ledger || 'xahau' });
    for (const [chId, ch] of Object.entries(state.channels || {})) {
      for (const key of ['redeemPending', 'closePending']) { const pend = ch[key]; if (pend && pend.intentId && !pend.hash && (pend.lcl || 0) < lcl) stale.push({ id: pend.intentId, plannedLedger: pend.ledger, channel: chId, ledgerName: ch.ledger || 'xahau' }); }
    }
    if (!stale.length) return [];
    const out = [];
    const matchAmount = (txAmt, p) => {
      const expected = p.txAmount !== undefined ? p.txAmount : p.amount;
      return typeof expected === 'object' && expected ? JSON.stringify(txAmt) === JSON.stringify(expected) : String(txAmt) === String(expected);
    };
    const reconcileOn = (ledgerMock, acct, ldgName) => {
      const sub = stale.filter((s) => (s.ledgerName || 'xahau') === ldgName);
      if (!sub.length || !ledgerMock || !acct) return;
      const txs = ledgerMock.accountTx(acct, Math.max(1, Math.min(...sub.map((s) => Number(s.plannedLedger) || 1)) - 2));
      for (const s of sub) {
        const hit = txs.find((t) => intentIdFromMemos(t.tx.Memos) === s.id && t.tx.Account === acct && (s.channel ? t.tx.TransactionType === 'PaymentChannelClaim' && t.tx.Channel === s.channel : t.tx.TransactionType === 'Payment' && t.tx.Destination === s.payout.destination && matchAmount(t.tx.Amount, s.payout)));
        if (hit) out.push({ id: s.id, hash: hit.tx.hash, resultCode: hit.meta.TransactionResult });
        else if (ledgerMock.ledgerIndex - (Number(s.plannedLedger) || 0) > MOCK_LEDGERS_UNTIL_LOST) out.push({ id: s.id, lost: true });
      }
    };
    reconcileOn(this.mock, this.master, 'xahau');
    if (this.mockXrpl && this.xrplAddress) reconcileOn(this.mockXrpl, this.xrplAddress, 'xrpl');
    return out.sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  // As the production bridge: every `factsEvery` rounds, and whenever there is ledger work
  // (a settlement or renewal in flight, or a renewal just made) whose outcome the facts carry.
  _hasLedgerWork(state, lcl) {
    return Object.keys(state.payouts).length > 0
      || !!state.treasury.domainPending
      || Object.values(state.channels).some((c) => c.redeemPending || c.closePending)
      || Object.values(state.outChannels || {}).some((c) => c.fundPending || c.closePending)
      || Object.values(state.peers).some((p) => p.outChannelPending)
      || Object.values(state.leases || {}).some((l) => l && (l.pending || (l.extendedLcl && lcl - l.extendedLcl <= 2)))
      || !!state.treasury.offerPending
      || Object.keys(state.routeChannelsWanted || {}).length > 0
      || Object.keys(state.neighbourPayoutsWanted || {}).length > 0
      || !!state.heirWanted
      || !!(state.succession && state.succession.phase === 'handing-over');
  }

  _nonBaseAssets() {
    if (!this.assets || typeof this.assets !== 'object') return [];
    return Object.values(this.assets).filter((a) => a && a.id && a.id !== this.baseAsset);
  }

  async observe(ctx, state) {
    // As the production bridge: the ledger's facts and the neighbours' pages are observed and
    // voted apart — a page differs from node to node and must not keep the ledger's facts from
    // their majority. DEX FX quotes also run in a separate BFT lower-median election.
    const ledgerDue = ctx.lclSeqNo % this.factsEvery === 0 || this._hasLedgerWork(state, ctx.lclSeqNo);
    const peeringDue = Object.keys(state.neighbours || {}).length > 0 || Object.keys(state.domainWanted || {}).length > 0;
    const ratesDue = ledgerDue && this._nonBaseAssets().length > 0 && (
      (this.mock && this.mock.dexRates && this.mock.dexRates.size > 0)
      || (this.mockXrpl && this.mockXrpl.dexRates && this.mockXrpl.dexRates.size > 0)
    );
    if (!ledgerDue && !peeringDue) return null;
    const [ledger, peering, rates] = await Promise.all([
      ledgerDue ? this._observeLedger(ctx, state) : null,
      peeringDue ? this._observePeering(ctx, state) : null,
      ratesDue ? this._observeRates(ctx) : null,
    ]);
    if (ledgerDue && !ledger) return null;
    const out = { ...(ledger || {}), ...(peering || {}) };
    if (rates && Object.keys(rates).length) out.rates = rates;
    return out;
  }

  async _observeRates(ctx) {
    const local = {};
    for (const a of this._nonBaseAssets()) {
      let baseRate = null;
      if (a.ledger === 'xrpl' && this.mockXrpl) baseRate = this.mockXrpl.getDexRate(a.id);
      if (!baseRate && this.mock) baseRate = this.mock.getDexRate(a.id);
      if (!baseRate && this.mockXrpl) baseRate = this.mockXrpl.getDexRate(a.id);
      if (!baseRate) continue;
      const quoted = this.rateJitterFn ? this.rateJitterFn(ctx.sim.node, a.id, baseRate, ctx.lclSeqNo) : baseRate;
      if (quoted !== null && quoted !== undefined) local[a.id] = String(quoted);
    }
    const unlKeys = ctx.unl.list().map((n) => n.publicKey);
    const votes = await busFor(ctx).vote(`rates:${ctx.lclSeqNo}`, local, { expected: unlKeys.length, timeoutMs: this.voteTimeoutMs });
    return reduceRateVotes(votes, unlKeys.length, this.minQuorum, unlKeys);
  }

  async _observePeering(ctx, state) {
    const m = this.mock;
    const local = {};
    const domains = {};
    for (const account of Object.keys(state.domainWanted || {}).sort().slice(0, 20)) { const info = m.accountInfo(account); domains[account] = info ? info.domain : null; }
    if (Object.keys(domains).length) local.domains = domains;
    const mailboxes = {};
    const me = ctx.unl.list().map((n) => n.publicKey).sort().indexOf(ctx.publicKey);
    for (const [account, key] of Object.entries(state.neighbours || {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const p = state.peers[key];
      const target = p && p.cluster && m.clusters.get(account);
      if (!target) continue;
      try {
        const res = await target.readRequest(`ed${require('crypto').createHash('sha256').update(`reader|${this.master}|${ctx.sim.node}`).digest('hex')}`, JSON.stringify({ t: 'mailbox', for: this.master, after: p.cluster.inSeq || 0 }));
        const mb = typeof res === 'string' ? JSON.parse(res) : res;
        // Verified under the neighbour's key before it is proposed, as the production bridge does.
        if (mb && mb.t === 'mailbox' && mb.head && claims.verifyMailboxHead({ ownerAccount: account, readerAccount: this.master, head: mb.head, signature: mb.head.sig, publicKey: p.cluster.pub })) {
          const entries = (mb.entries || []).filter((e) => claims.verifyMailboxEntry({ ownerAccount: account, readerAccount: this.master, seq: e.seq, m: e.m, signature: e.sig, publicKey: p.cluster.pub }));
          mailboxes[account] = { head: mb.head, entries };
        } else if (mb && mb.t === 'mailbox' && mb.head && typeof mb.head.sig === 'string') {
          // Signed mailbox head failed verification under our cached pubkey: the neighbour likely
          // rotated its FROST key (Nomad node churn). Refresh its on-ledger Domain immediately.
          const info = m.accountInfo(account);
          domains[account] = info ? info.domain : null;
        } else if (mb && mb.t === 'mailbox' && mb.known === false && ctx.lclSeqNo % Math.max(1, ctx.unl.count()) === me) {
          // It does not know us: the hello, as an input from a throwaway user of this node's —
          // the one push between clusters (the production bridge stays for it to be taken).
          const caller = `ed${require('crypto').createHash('sha256').update(`hello|${this.master}|${ctx.sim.node}`).digest('hex')}`;
          if (!target.users.has(caller)) target.connectUser(caller, { emit() {} });
          target.queueInput(caller, JSON.stringify({ t: 'x', from: this.master })).catch(() => {});
        }
      } catch (e) { /* not this round */ }
    }
    if (Object.keys(domains).length) local.domains = domains;
    if (Object.keys(mailboxes).length) local.mailboxes = mailboxes;
    const unlKeys = ctx.unl.list().map((n) => n.publicKey);
    const votes = await busFor(ctx).vote(`peering:${ctx.lclSeqNo}`, local, { expected: unlKeys.length, timeoutMs: this.voteTimeoutMs });
    return reducePeeringVotes(votes, unlKeys.length, this.minQuorum, unlKeys);
  }

  async _observeLedger(ctx, state) {
    const m = this.mock;
    const since = state.treasury.ledgerIndex || 0;
    const seen = m.validatedSince(since);
    const lease = this._lease(ctx);
    const local = {
      ledgerIndex: m.ledgerIndex,
      masterBalance: m.balance(this.master).toString(),
      evrBalance: String(m.evr(this.master)),
      channels: m.accountChannels(this.master, { both: true }),
      channelsComplete: true,
      validatedTxs: seen.filter((v) => v.resultCode === 'tesSUCCESS').map((v) => ({ hash: v.hash, resultCode: v.resultCode })),
      failedTxs: seen.filter((v) => v.resultCode !== 'tesSUCCESS').map((v) => ({ hash: v.hash, resultCode: v.resultCode })),
      lease,
      quorum: this._quorum(ctx, lease),
      reconciled: this._reconcile(state, ctx.lclSeqNo),
    };
    // The predecessor's hand-over payments, as the production bridge scans account_tx for them.
    if (this.predecessor) {
      const scannedTo = (state.inheritance && state.inheritance.scannedTo) || 0;
      local.inherited = m.accountTx(this.master, Math.max(1, scannedTo - 5))
        .filter((t) => t.tx.TransactionType === 'Payment' && t.tx.Account === this.predecessor && t.meta.TransactionResult === 'tesSUCCESS' && typeof t.tx.Amount === 'string')
        .map((t) => ({ hash: t.tx.hash, peer: inheritedPeerFromMemos(t.tx.Memos), amount: t.tx.Amount, ledger: t.ledger_index }))
        .filter((t) => t.peer)
        .sort((a, b) => (a.hash < b.hash ? -1 : 1));
      local.inheritedScannedTo = m.ledgerIndex;
    }
    if (this.thresholdKeyEnabled) {
      const tk = await this._keyFor(ctx).ensure(ctx, state, this._voter(ctx));
      if (tk) local.thresholdKey = tk;
    }
    // Peering (docs/peering.md): our own Domain and endpoints (the neighbours are observed apart).
    const own = m.accountInfo(this.master);
    local.ownDomain = own ? own.domain : null;
    local.endpoints = [`sim://${this.master}`];
    if (state.heirWanted) {
      const ha = m.accounts.get(state.heirWanted);
      if (!ha) {
        local.heirAudit = { address: state.heirWanted, exists: false, masterDisabled: false, signerQuorum: 0, signerCount: 0, uniqueSigners: 0, domain: null };
      } else {
        const sl = ha.signerList;
        const entries = (sl && Array.isArray(sl.SignerEntries)) ? sl.SignerEntries : [];
        const uniqueSigners = new Set(entries.map((e) => (e && e.SignerEntry ? e.SignerEntry.Account : (e && e.Account))).filter(Boolean)).size;
        local.heirAudit = {
          address: state.heirWanted,
          exists: true,
          masterDisabled: !!(Number(ha.flags || 0) & 0x00100000),
          signerQuorum: Number(sl && sl.SignerQuorum) || 0,
          signerCount: entries.length,
          uniqueSigners,
          domain: ha.domain || null,
        };
      }
    }
    // Multi-hop transit channels requested by the core, verified directly against the mock ledger(s).
    const wantedRouteEntries = Object.entries(state.routeChannelsWanted || {}).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 32);
    if (wantedRouteEntries.length) {
      const routeChannels = {};
      for (const [chId, req] of wantedRouteEntries) {
        const chLedger = (req && typeof req === 'object' && req.ledger === 'xrpl') ? 'xrpl' : 'xahau';
        const targetMock = chLedger === 'xrpl' ? this.mockXrpl : m;
        if (!targetMock) continue;
        const ch = targetMock.channels.get(chId);
        if (ch) {
          routeChannels[chId] = {
            id: ch.id, ledger: chLedger, account: ch.account, destination: ch.destination,
            amount: ch.amount.toString(), balance: ch.balance.toString(),
            settleDelay: ch.settleDelay, expiration: ch.expiration,
          };
        } else {
          routeChannels[chId] = { id: chId, missing: true };
        }
      }
      if (Object.keys(routeChannels).length) local.routeChannels = routeChannels;
    }
    // Secondary XRPL mock ledger & issued IOUs on both Xahau and XRPL.
    const allAssets = Object.values(this.assets || {});
    const xahauIous = allAssets.filter((a) => a && a.kind === 'iou' && a.ledger === 'xahau');
    const xrplIous = allAssets.filter((a) => a && a.kind === 'iou' && a.ledger === 'xrpl');
    const ious = {};
    const deposits = [];
    const depositsScannedTo = {};
    const scanDeposits = (ledgerMock, account, ldgName, specs) => {
      const scannedTo = Number((state.deposits && state.deposits.scannedTo && state.deposits.scannedTo[ldgName]) || 0);
      const from = Math.max(1, scannedTo - 5);
      const byKey = new Map(specs.map((s) => [`${decodeXrplCurrencyCode(s.currency || s.code)}:${s.issuer}`, s]));
      for (const t of ledgerMock.accountTx(account, from)) {
        if (t.tx.TransactionType !== 'Payment' || t.tx.Destination !== account || t.meta.TransactionResult !== 'tesSUCCESS') continue;
        const peer = depositPeerFromMemos(t.tx.Memos);
        if (!peer) continue;
        const amt = t.meta.delivered_amount || t.tx.Amount;
        if (!amt || typeof amt !== 'object' || !amt.currency || !amt.issuer) continue;
        const spec = byKey.get(`${decodeXrplCurrencyCode(amt.currency)}:${amt.issuer}`);
        if (!spec) continue;
        const units = iouValueToUnits(String(amt.value), spec.scale);
        if (units > 0n) deposits.push({ ledger: ldgName, hash: t.tx.hash, peer, asset: spec.id, amount: units.toString(10) });
      }
      depositsScannedTo[ldgName] = ledgerMock.ledgerIndex;
    };
    if (xahauIous.length) {
      ious.xahau = {};
      for (const a of xahauIous) ious.xahau[a.id] = m.iouUnits(this.master, a.currency || a.code, a.issuer, a.scale).toString(10);
      scanDeposits(m, this.master, 'xahau', xahauIous);
    }
    if (this.mockXrpl && this.xrplAddress) {
      const mx = this.mockXrpl;
      const sinceX = (state.ledgers && state.ledgers.xrpl && state.ledgers.xrpl.ledgerIndex) || 0;
      const seenX = mx.validatedSince(sinceX);
      local.xrpl = { ledgerIndex: mx.ledgerIndex, masterBalance: mx.balance(this.xrplAddress).toString() };
      const xrplChs = mx.accountChannels(this.xrplAddress, { both: true }).map((c) => ({ ...c, ledger: 'xrpl' }));
      local.channels = local.channels.concat(xrplChs).sort((a, b) => (a.id < b.id ? -1 : 1));
      local.xrplChannelsComplete = true;
      for (const v of seenX) {
        const arr = v.resultCode === 'tesSUCCESS' ? local.validatedTxs : local.failedTxs;
        arr.push({ hash: v.hash, resultCode: v.resultCode });
      }
      local.validatedTxs.sort((a, b) => (a.hash < b.hash ? -1 : 1));
      local.failedTxs.sort((a, b) => (a.hash < b.hash ? -1 : 1));
      if (xrplIous.length) {
        ious.xrpl = {};
        for (const a of xrplIous) ious.xrpl[a.id] = mx.iouUnits(this.xrplAddress, a.currency || a.code, a.issuer, a.scale).toString(10);
        scanDeposits(mx, this.xrplAddress, 'xrpl', xrplIous);
      }
    }
    if (Object.keys(ious).length) local.ious = ious;
    if (deposits.length) {
      deposits.sort((a, b) => (a.hash < b.hash ? -1 : 1));
      local.deposits = deposits;
    }
    if (Object.keys(depositsScannedTo).length) local.depositsScannedTo = depositsScannedTo;
    // Neighbour payouts awaiting ledger verification.
    const wantedPayouts = Object.entries(state.neighbourPayoutsWanted || {}).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 20);
    if (wantedPayouts.length) {
      const neighbourPayouts = [];
      for (const [hash, req] of wantedPayouts) {
        const v = m.validated.find((x) => x.hash === hash);
        const rec = m.txByHash.get(hash);
        if (v && rec) {
          if (v.resultCode === 'tesSUCCESS' && rec.tx.TransactionType === 'Payment' && rec.tx.Account === req.account && rec.tx.Destination === this.master && typeof rec.tx.Amount === 'string') {
            neighbourPayouts.push({ hash, account: req.account, ok: true, amount: rec.tx.Amount });
          } else {
            neighbourPayouts.push({ hash, account: req.account, ok: false, reason: v.resultCode || 'invalid payment' });
          }
        } else if (m.ledgerIndex - (Number(req.plannedLedger) || 0) > MOCK_LEDGERS_UNTIL_LOST) {
          neighbourPayouts.push({ hash, account: req.account, ok: false, lost: true });
        }
      }
      if (neighbourPayouts.length) local.neighbourPayouts = neighbourPayouts;
    }
    const unlKeys = ctx.unl.list().map((n) => n.publicKey);
    const votes = await busFor(ctx).vote(`facts:${ctx.lclSeqNo}`, local, { expected: unlKeys.length, timeoutMs: this.voteTimeoutMs });
    return quorumMajority(votes, unlKeys.length, this.minQuorum, unlKeys);
  }

  _quorum(ctx, lease) {
    const mine = ctx.unl.list().map((n) => n.publicKey).sort();
    if (mine.length < 2) return null;
    const nodes = mine.map((pk, idx) => {
      const l = this.mock.leases.get(pk);
      return { pubkey: pk, signerAddress: pk, host: (l && l.host) || `rHost${idx}`, domain: l && l.domain, ip: l && l.ip };
    });
    const signerQuorum = (lease && lease.quorum) || (this.minQuorum && this.minQuorum <= mine.length ? this.minQuorum : bftQuorum(mine.length));
    const signerList = { SignerQuorum: signerQuorum, SignerEntries: nodes.map((n) => ({ SignerEntry: { Account: n.signerAddress, SignerWeight: 1 } })) };
    return assessQuorumTrust({ nodes, signerList, minQuorum: this.minQuorum, hostMeta: this.hostMeta });
  }

  // The lease fact, as the production bridge derives it from cluster.json and the SignerList:
  // every node with the time its hosting is paid until, and when the hosting of a signing
  // quorum (BFT supermajority: 2-of-3, 5-of-7) runs out.
  _lease(ctx) {
    // Only this cluster's own nodes (two clusters can share the mock ledger).
    const mine = new Set(ctx.unl.list().map((n) => n.publicKey));
    const leases = [...this.mock.leases.entries()].filter(([id]) => mine.has(id));
    if (!leases.length) return null;
    const nodes = leases.map(([id, l]) => ({ id, expiresAt: l.expiresAt, signer: true, nomadPending: false, maxReached: false, life: 0, maxLife: 0, leaseAmount: l.evrPerMoment })).sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : 1));
    const expiries = nodes.map((n) => n.expiresAt).sort((a, b) => b - a);
    const quorum = this.minQuorum && this.minQuorum <= leases.length ? this.minQuorum : bftQuorum(leases.length);
    return { deadlineMs: expiries[quorum - 1], quorum, signers: leases.length, signerCount: leases.length, momentMs: leases[0][1].momentMs, aligned: true, expiries, nodes, asOf: ctx.timestamp };
  }

  async submit(ctx, intents) {
    // Payouts by claim, and messages to neighbours: signed under the cluster's key in one batch,
    // as the production bridge does.
    const claims = intents.filter((i) => i.kind === 'claim');
    const signs = intents.filter((i) => i.kind === 'sign');
    const claimResults = [];
    if (claims.length || signs.length) {
      let sigs = {};
      const batch = claims.map((c) => ({ id: c.id, msg: Buffer.from(claimSigningData(c.channel, c.amount), 'hex') }))
        .concat(signs.flatMap((sg) => sg.messages.map((mm) => ({ id: `${sg.id}:${mm.id}`, msg: Buffer.from(mm.msg, 'hex') }))));
      try { sigs = await this.signWithKey(ctx, { thresholdKey: (claims[0] || signs[0]).keyFact }, batch); } catch (e) { /* no signature this round */ }
      for (const c of claims) claimResults.push(sigs[c.id] && !this.drop.has(c.id) ? { id: c.id, ok: true, sig: String(sigs[c.id]).toUpperCase() } : { id: c.id, ok: false, error: 'no signature this round' });
      for (const sg of signs) {
        const got = {}; let all = true;
        for (const mm of sg.messages) { const sgn = sigs[`${sg.id}:${mm.id}`]; if (sgn) got[mm.id] = String(sgn).toUpperCase(); else all = false; }
        claimResults.push(all ? { id: sg.id, ok: true, sigs: got } : { id: sg.id, ok: false, error: 'no signature this round' });
      }
    }
    const local = claimResults.concat(intents.filter((i) => i.kind !== 'claim' && i.kind !== 'sign').map((i) => {
      // A lease renewal: the EVR payment to the node's host (everpocket's extend flow, in
      // production). Keyed per round so every node's call is the same one submission.
      // everpocket charges the base fee times signers + 2 for a multisigned transaction.
      const tx = i.tx && i.tx.Fee !== undefined ? { ...i.tx, Fee: String(BigInt(i.tx.Fee) * BigInt(ctx.unl.count() + 2)) } : i.tx;
      if (this.drop.has(i.id)) return { id: i.id, ok: false, error: 'No enough signatures: Total weight: 1, Quorum: 2' };
      const targetMock = i.ledger === 'xrpl' && this.mockXrpl ? this.mockXrpl : this.mock;
      const targetAcct = i.ledger === 'xrpl' && this.xrplAddress ? this.xrplAddress : this.master;
      const r = i.kind === 'extend'
        ? this.mock.extendLease(this.master, i.node, i.moments, `extend:${i.node}:${ctx.lclSeqNo}`)
        : targetMock.submitMultisigned(tx, `${targetAcct}:${i.id}`); // idempotent per intent across nodes (and per cluster: two clusters share a ledger here)
      if (this.misreport.has(i.id)) return { id: i.id, ok: false, error: `${i.tx ? i.tx.TransactionType : 'extend'} | Could not consider as a valid submission.` };
      return { id: i.id, ok: r.resultCode === 'tesSUCCESS', hash: r.hash, resultCode: r.resultCode };
    }));
    const unlKeys = ctx.unl.list().map((n) => n.publicKey);
    const votes = await busFor(ctx).vote(`submit:${ctx.lclSeqNo}`, local, { expected: unlKeys.length, timeoutMs: this.voteTimeoutMs });
    return quorumMajority(votes, unlKeys.length, this.minQuorum, unlKeys) || local;
  }

  // The ledger closes once per round (guard: N nodes call this). Test hook: `signRequests`
  // ([{ id, msg }]) are signed with the cluster's key by every node in this phase, and what each
  // node arrived at is kept in `signatures` (node public key -> { id: hex }).
  async afterRound(ctx, state) {
    if (this._closedForRound !== ctx.lclSeqNo) { this._closedForRound = ctx.lclSeqNo; this.mock.close(); }
    if (this.mockXrpl && this._closedXrplForRound !== ctx.lclSeqNo) { this._closedXrplForRound = ctx.lclSeqNo; this.mockXrpl.close(); }
    if (this.signRequests && this.signRequests.length && state && state.thresholdKey) {
      const sigs = await this.signWithKey(ctx, state, this.signRequests);
      if (!this.signatures) this.signatures = new Map();
      this.signatures.set(ctx.publicKey, sigs);
    }
  }
}

module.exports = { MockBridge };
