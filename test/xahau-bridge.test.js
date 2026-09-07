'use strict';

// The production bridge cannot reach Xahau from a unit test, so everpocket is replaced by a
// fake with the same surface (VoteContext over the simulator's NPL, XrplContext backed by
// the mock ledger). This proves the bridge's observe/submit/afterRound wiring and that the
// core stays consensus-safe when driven through it on a 3-node simulated cluster.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SimCluster, SimClient, edKeys } = require('../sim/hotpocket-sim');
const { MockXahau } = require('../sim/mock-xahau');
const { XahauBridge, leaseDeadline, EVERNODE_CACHE_FILE, LEASE_TIMESTAMP_SLACK_SEC, LEDGERS_UNTIL_LOST } = require('../contract/src/adapters/xahau-bridge');
const { runRound } = require('../contract/src/round');
const { makeConfig, intentMemo } = require('../contract/src/core/connector');
const stateStore = require('../contract/src/core/state');
const H = require('./helpers');

const MASTER = 'rEverlinkMasterAccountFake1111111111';
const MOMENT = 3600;
// Evernode's moment clock for the fakes: moments start at BASE_IDX + k × 3600 (unix seconds).
const BASE_IDX = Math.floor(Date.now() / 1000) - 3000; // we are 3000 s into the current moment
const SIGNERS = ['rSignerA111111111111111111111111111', 'rSignerB111111111111111111111111111', 'rSignerC111111111111111111111111111'];
const SIGNER_LIST = { LedgerEntryType: 'SignerList', SignerQuorum: 2, SignerEntries: SIGNERS.map((a) => ({ SignerEntry: { Account: a, SignerWeight: 1 } })) };

// everpocket's cluster.json as evdevkit writes it, one signer node per cluster node. The lease
// token id (`name`) is the node's own public key here, so the fake extend flow can find its lease.
function writeClusterJson(cluster, lifeMoments, createdOnTimestamp = Date.now()) {
  const nodes = cluster.nodes.map((n, i) => ({ pubkey: n.publicKey, signerAddress: SIGNERS[i], isUnl: true, isQuorum: true, lifeMoments, targetLifeMoments: lifeMoments, maxLifeMoments: 0, createdOnTimestamp, host: `rHost${i}`, name: n.publicKey, owner: 0, status: { status: 1, onLcl: 0 } }));
  for (const n of cluster.nodes) fs.writeFileSync(path.join(n.stateDir, 'cluster.json'), JSON.stringify({ initialized: true, nodes, pendingNodes: [] }));
}
// everpocket's ClusterManager, as far as the bridge uses it: the cluster record in the node's
// state directory, updated in memory and persisted on request.
function fakeClusterManager(stateDir) {
  const file = path.join(stateDir, 'cluster.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  let updated = false;
  return {
    increaseLifeMoments(pubkey, inc) { const n = data.nodes.find((x) => x.pubkey === pubkey); if (n) { n.lifeMoments += inc; updated = true; } },
    persist() { if (updated) { fs.writeFileSync(file, JSON.stringify(data)); updated = false; } },
  };
}

function fakeEverpocket(mock, calls, forgotten = new Set(), { diverge = null } = {}) {
  // Same shape as everpocket's VoteContext: the bridge registers ctx.unl.onMessage once and
  // feeds every NPL message here; vote() broadcasts and collects for one election.
  class VoteContext {
    constructor(ctx) { this.ctx = ctx; this.n = 0; this.elections = new Map(); }
    getUniqueNumber() { return this.n++; }
    election(name) { if (!this.elections.has(name)) this.elections.set(name, { votes: [], waiters: [] }); return this.elections.get(name); }
    feedUnlMessage(sender, msg) {
      const { e, d } = JSON.parse(msg.toString());
      const el = this.election(e); el.votes.push({ sender, data: d }); el.waiters.forEach((w) => w());
    }
    async subscribe(name, elector) { return this._collect(this.election(name), elector); }
    async vote(name, votes, elector) {
      const el = this.election(name);
      await this.ctx.unl.send(JSON.stringify({ e: name, d: votes[0] }));
      return this._collect(el, elector);
    }
    async _collect(el, elector) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, elector.timeout);
        el.waiters.push(() => { if (el.votes.length >= elector.count) { clearTimeout(timer); resolve(); } });
        if (el.votes.length >= elector.count) { clearTimeout(timer); resolve(); }
      });
      return el.votes.slice();
    }
  }
  class AllVoteElector { constructor(count, timeout) { this.count = count; this.timeout = timeout; } }
  class HotPocketContext {
    constructor(ctx, { voteContext }) { this.ctx = ctx; this.voteContext = voteContext; this.lclSeqNo = ctx.lclSeqNo; this.timestamp = ctx.timestamp; }
    getContractUnl() { return this.ctx.unl.list(); }
  }
  class XrplContext {
    constructor(hpContext, address) {
      this.hpContext = hpContext; this.voteContext = hpContext.voteContext; this.address = address;
      this.xrplApi = {
        get ledgerIndex() { return mock.ledgerIndex; },
        // another account's Domain (the bridge's peering lookup; the real one goes through XrplAccount)
        accountDomain: async (a) => { const i = mock.accountInfo(a); return i ? i.domain : null; },
        // rippled `tx`: the ledger's own record, whatever everpocket remembers.
        getTxnInfo: async (hash) => {
          const v = mock.validated.find((x) => x.hash === hash);
          if (!v) throw new Error('txnNotFound');
          return { hash, validated: true, meta: { TransactionResult: v.resultCode }, ledger_index: v.ledgerIndex };
        },
      };
      this.xrplAcc = {
        getInfo: async () => { const info = mock.accountInfo(address) || { balance: '0', domain: null }; return { Balance: info.balance, ...(info.domain ? { Domain: Buffer.from(info.domain, 'utf8').toString('hex').toUpperCase() } : {}) }; },
        getAccountObjects: async ({ type }) => {
          if (type === 'signer_list') return [SIGNER_LIST];
          if (type !== 'payment_channel') return [];
          return mock.accountChannels(address, { both: true }).map((c) => ({ // account_objects lists a channel for its source and its destination alike
            LedgerEntryType: 'PayChannel', index: c.id, Account: c.account, Destination: c.destination, DestinationTag: c.destinationTag === null ? undefined : c.destinationTag, PublicKey: c.publicKey,
            Amount: c.amount, Balance: c.balance, SettleDelay: c.settleDelay, Expiration: c.expiration ? Math.floor((c.expiration - 946684800000) / 1000) : undefined,
          }));
        },
        getTrustLines: async () => [{ currency: 'EVR', balance: String(mock.evr(address)) }],
        // account_tx as rippled returns it (API v1 shape), validated transactions only.
        getAccountTrx: async (minLedger) => mock.validated.filter((v) => v.ledgerIndex >= minLedger).map((v) => {
          const rec = mock.txByHash.get(v.hash);
          return { tx: { ...rec.tx, hash: v.hash }, meta: { TransactionResult: v.resultCode }, validated: true, ledger_index: v.ledgerIndex };
        }),
      };
      this.submitted = [];
    }
    async init() {
      calls.push('xrpl.init');
      // as everpocket: the list it signs with, loaded at init
      this.signerListInfo = { signerQuorum: SIGNER_LIST.SignerQuorum, signerList: SIGNER_LIST.SignerEntries.map((e) => ({ account: e.SignerEntry.Account, weight: e.SignerEntry.SignerWeight })) };
    }
    async deinit() { calls.push('xrpl.deinit'); }
    // everpocket's transactions.json — minus what a process killed before deinit never wrote.
    getValidatedTransactions() { return mock.validated.filter((v) => !forgotten.has(v.hash)).map((v) => ({ hash: v.hash, resultCode: v.resultCode })); }
    getPendingTransactions() { return mock.pendingValidation.filter((v) => !forgotten.has(v.hash)).map((v) => ({ hash: v.hash })); }
    async multiSignAndSubmitTransaction(tx) {
      // Real everpocket votes on the sequence, gathers signatures, submits once. Emulated by
      // the idempotent mock keyed on the tx body plus a per-round vote on the result.
      const key = JSON.stringify(tx);
      this.submitted.push(tx);
      if (tx.SigningPubKey !== '' || tx.NetworkID !== 21338) throw new Error('Xahau multisig envelope missing (SigningPubKey "", NetworkID)');
      const r = mock.submitMultisigned(tx, key);
      const votes = await this.voteContext.vote(`txSubmit${this.voteContext.getUniqueNumber()}`, [r], new AllVoteElector(this.hpContext.getContractUnl().length, 50));
      // What everpocket did on mainnet on 6 September 2026: the transaction landed, one node was
      // told tefPAST_SEQ and the others "terQUEUED" — a different answer on every node.
      if (diverge && diverge.type === tx.TransactionType && !diverge.done.has(key)) {
        diverge.done.add(key);
        if (this.hpContext.ctx.sim.node === 0) return { ...votes[0].data, resultCode: 'tefPAST_SEQ' };
        throw new Error('Transaction failed with error terQUEUED');
      }
      return votes[0].data;
    }
  }
  class EvernodeContext {
    constructor(x) { this.xrplContext = x; }
    getEvernodeConfig() { return { momentSize: MOMENT, momentBaseInfo: { baseIdx: BASE_IDX, baseTransitionMoment: 0 } }; }
    // everpocket's extend flow: the EVR payment to the host, multisigned; one submission per
    // round across the nodes (the mock dedupes), the result voted so every node sees the same.
    async extendSubmit(hostAddress, moments, tokenID) {
      calls.push(`extend:${tokenID.slice(0, 6)}`);
      const r = mock.extendLease(MASTER, tokenID, moments, `extend:${tokenID}:${this.xrplContext.hpContext.lclSeqNo}`);
      const votes = await this.xrplContext.voteContext.vote(`extend${this.xrplContext.voteContext.getUniqueNumber()}`, [r], new AllVoteElector(this.xrplContext.hpContext.getContractUnl().length, 50));
      return votes[0].data;
    }
    async deinit() { calls.push('evernode.deinit'); }
  }
  class ClusterContext {
    constructor(e) { this.evernodeContext = e; this.clusterManager = fakeClusterManager(e.xrplContext.hpContext.ctx.sim.stateDir); }
    async init() {}
    async deinit() { calls.push('cluster.deinit'); this.clusterManager.persist(); }
    async feedUserMessage(user, raw) { calls.push(`cluster.msg:${JSON.parse(raw.toString()).type}`); await user.send(JSON.stringify({ type: 'maturity_ack', status: 'ok' })); }
  }
  class NomadContext { constructor(c, o) { this.clusterContext = c; this.options = o; } async init() { calls.push('nomad.init'); await this.extend(); } async extend() { calls.push('nomad.extend'); } async deinit() { calls.push('nomad.deinit'); } }
  return { VoteContext, AllVoteElector, HotPocketContext, XrplContext, EvernodeContext, ClusterContext, NomadContext };
}

test('XahauBridge drives the core through fake everpocket on a 3-node cluster', async (t) => {
  const mock = new MockXahau();
  mock.fund(MASTER, 60_000_000n); mock.fundEvr(MASTER, 25);
  const calls = []; const forgotten = new Set();
  const config = makeConfig({ masterAddress: MASTER, feeBps: 100, minExpiryWindowMs: 300, redeemThresholdDrops: '1000000', payoutThresholdDrops: '1000000', lastWillGraceRounds: 3 });
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-bridge-'));
  const bridge = new XahauBridge({
    masterAddress: MASTER, network: 'testnet', evrIssuer: config.evrIssuer, factsEvery: 1, nomadEvery: 1,
    nomad: { targetNodeCount: 3, lifeIncrMomentMinLimit: 2 }, evp: fakeEverpocket(mock, calls, forgotten), cacheDir,
    keyDir: (ctx) => path.join(cacheDir, ctx.publicKey.slice(0, 12)), // one bridge object serves three nodes here
  });
  const cluster = new SimCluster({ nodeCount: 3, roundTimeMs: 25, handler: (ctx) => runRound(ctx, { stateDir: ctx.sim.stateDir, config, bridge }) });
  t.after(() => cluster.stop());
  cluster.on('error', (e) => { throw e; });
  writeClusterJson(cluster, 5); // three signer nodes, five moments of hosting each
  for (const [i, n] of cluster.nodes.entries()) mock.addLease(n.publicKey, { host: `rHost${i}`, expiresAt: Date.now() + 5 * MOMENT * 1000, evrPerMoment: 0.000001 });

  const alice = new SimClient(cluster, edKeys()); const bob = new SimClient(cluster, edKeys());
  await alice.connect(); await bob.connect();
  const aOut = []; const bOut = [];
  alice.on('contract_output', ({ outputs }) => outputs.forEach((o) => aOut.push(JSON.parse(o))));
  bob.on('contract_output', ({ outputs }) => outputs.forEach((o) => bOut.push(JSON.parse(o))));

  const aliceX = H.channelKeys();
  mock.fund(aliceX.address, 20_000_000n);
  const channel = mock.createChannel({ account: aliceX.address, destination: MASTER, amount: 5_000_000n, publicKey: aliceX.publicKey });

  // A cluster-management message must be swallowed by the bridge, not the connector.
  await bob.submitContractInput(JSON.stringify({ type: 'maturity_ack', data: bob.publicKey }));
  await cluster.runRound();
  assert.ok(calls.includes('cluster.msg:maturity_ack'));
  assert.equal(bOut[0].type, 'maturity_ack');

  await alice.submitContractInput(H.claimInput(channel, 2_500_000, aliceX.privateKey, { peer: alice.publicKey }));
  await bob.submitContractInput(JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }));
  await cluster.runRound();
  assert.equal(aOut.at(-1).ok, true);

  const { fulfillment, condition } = H.condition();
  await alice.submitContractInput(H.prepareInput('x', { amount: 1_500_000, destination: H.peerAddress(config, bob.publicKey), expiresAt: Date.now() + 20_000, condition }));
  await cluster.runRound();
  const fwd = bOut.find((m) => m.t === 'ilp');
  await bob.submitContractInput(H.fulfillInput(fwd.id, fulfillment));
  await cluster.runRound(); // fulfill; redemption (2.5 XAH) + payout (1.485 XAH) planned and submitted via "multisig"
  mock.close();
  await cluster.runRound(); // facts: validated
  await cluster.runRound();

  assert.equal(mock.channels.get(channel).balance, 2_500_000n, 'redeemed through the bridge');
  assert.equal(mock.balance('rBobPayoutAddress1111111111111111'), 1_485_000n, 'paid out through the bridge');
  assert.ok(bOut.some((m) => m.t === 'payout' && m.status === 'validated'));
  assert.ok(calls.includes('nomad.init'), 'nomad housekeeping ran');
  assert.ok(calls.filter((c) => c === 'xrpl.deinit').length >= 3, 'contexts are torn down every round');
  assert.equal(cluster.forked, false);
  // The threshold key was made through everpocket's elections (the fake here) and voted in;
  // each node's share sits in its own directory outside the state.
  const infoTk = await alice.submitContractReadRequest(JSON.stringify({ t: 'info' }));
  const tk = JSON.parse(typeof infoTk === 'string' ? infoTk : infoTk.toString()).thresholdKey;
  assert.ok(tk && /^ED[0-9A-F]{64}$/.test(tk.pub) && tk.threshold === 2 && tk.nodes === 3, JSON.stringify(tk));
  for (const n of cluster.nodes) assert.equal(`ED${JSON.parse(fs.readFileSync(path.join(cacheDir, n.publicKey.slice(0, 12), 'everlink-key.json'), 'utf8')).pub.toUpperCase()}`, tk.pub);

  // The lease fact came through the vote: the Nomad phase cached Evernode's moment clock, a vote
  // carried it into the agreed state, and the deadline is the moment boundary the hosts will act
  // on — 5 moments after the one the nodes were bought in (we are 3000 s into the current moment,
  // the stamp is placed 900 s later than the purchase, so still this moment) — for a 2-of-3
  // quorum. No last will: more than four hours of hosting left.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cacheDir, EVERNODE_CACHE_FILE), 'utf8')).momentSec, MOMENT);
  let state = stateStore.load(cluster.nodes[0].stateDir);
  assert.deepEqual(state.treasury.clock, { momentSec: MOMENT, baseIdx: BASE_IDX });
  assert.equal(state.treasury.lease.quorum, 2);
  assert.equal(state.treasury.lease.signers, 3);
  assert.equal(state.treasury.lease.aligned, true);
  assert.equal(state.treasury.lease.deadlineMs, (BASE_IDX + 5 * MOMENT) * 1000);
  assert.equal(state.lastWill, null);

  assert.ok(!calls.includes('nomad.extend'), "everpocket's own lease renewal is switched off; the core renews");
  assert.equal(state.treasury.lease.nodes.length, 3);
  assert.deepEqual(state.leases, {}, 'nothing due yet');

  // everpocket's record now says one moment of hosting: ten minutes left on the moment clock.
  // Two things happen on the next observation: the last will fires (Alice's unspent 1 XAH goes
  // back to the account her channel came from — she never named a payout address), and the
  // core starts renewing the leases, one node per round, through everpocket's extend flow —
  // which updates the cluster record. Two renewals later the signer quorum is safe for a day
  // and the wind-down is over.
  writeClusterJson(cluster, 1);
  await cluster.runRound();
  state = stateStore.load(cluster.nodes[0].stateDir);
  assert.equal(state.treasury.lease.deadlineMs, (BASE_IDX + MOMENT) * 1000);
  assert.ok(state.lastWill, 'winding down');
  assert.ok(aOut.some((m) => m.t === 'last_will' && m.active && m.payoutTo === aliceX.address && m.payoutSource === 'channel'), JSON.stringify(aOut.filter((m) => m.t === 'last_will')));
  const first = [...cluster.nodes].map((n) => n.publicKey).sort()[0];
  assert.equal(calls.filter((c) => c.startsWith('extend:')).length, 3, 'one renewal, attempted by every node');
  assert.ok(state.leases[first] && state.leases[first].extendedLcl > 0, `the lowest key (equal expiries) went first: ${JSON.stringify(state.leases)}`);
  for (const n of cluster.nodes) {
    const rec = JSON.parse(fs.readFileSync(path.join(n.stateDir, 'cluster.json'), 'utf8')).nodes.find((x) => x.pubkey === first);
    assert.equal(rec.lifeMoments, 25, 'the cluster record knows, on every node');
  }
  mock.close();
  await cluster.runRound();
  await cluster.runRound();
  assert.equal(mock.balance(aliceX.address), 20_000_000n - 5_000_000n + 1_000_000n, 'alice refunded by the last will');
  assert.ok(aOut.some((m) => m.t === 'payout' && m.status === 'validated' && m.lastWill === true));
  await cluster.runRound();
  state = stateStore.load(cluster.nodes[0].stateDir);
  assert.equal(Object.values(state.leases).filter((l) => l.extendedLcl > 0).length, 3, `all three renewed: ${JSON.stringify(state.leases)}`);
  assert.ok(state.treasury.lease.deadlineMs > Date.now() + 20 * 3600_000, 'a day of hosting again');
  assert.equal(state.lastWill, null, 'the wind-down is over');
  assert.ok(aOut.some((m) => m.t === 'last_will' && m.active === false));
  assert.equal(cluster.forked, false);

  // A round that died between submitting and recording. Rewrite every node's state as the
  // pre-submit save would have left it — four payouts in limbo:
  //   pX  Bob, 0.3 XAH, "planned", no hash; its Payment did reach the ledger (memo pX)
  //   pY  Alice, 0.05 XAH, "planned", no hash, planned long ago; nothing on the ledger
  //   pZ  Bob, 0.2 XAH, "submitted" with a hash everpocket never recorded; validated on the ledger
  //   pW  Alice, 0.04 XAH, "submitted" with a hash that exists nowhere, planned long ago
  // plus two decoys carrying pX's memo: a stranger's Payment *to* the account, and the account's
  // own Payment of the wrong amount. Bob is paid exactly once for each of his; Alice is refunded
  // both of hers — pY without blame (nothing was sent), pW with the usual backoff.
  state = stateStore.load(cluster.nodes[0].stateDir);
  mock.ledgerIndex = 500; // far enough along for "planned long ago" to mean something
  const ledgerNow = mock.ledgerIndex;
  const bobAddr = 'rBobPayoutAddress1111111111111111';
  const payment = (memoId, amount, extra = {}) => ({ TransactionType: 'Payment', Account: MASTER, Destination: bobAddr, Amount: amount, Fee: '12', Memos: intentMemo(memoId), SigningPubKey: '', NetworkID: 21338, ...extra });
  mock.fund('rStranger11111111111111111111111111', 1_000_000n);
  mock.submitMultisigned(payment('pX', '1', { Account: 'rStranger11111111111111111111111111', Destination: MASTER }), 'decoy-stranger');
  mock.submitMultisigned(payment('pX', '299999'), 'decoy-amount');
  const crashedX = mock.submitMultisigned(payment('pX', '300000'), 'crashed-round-pX');
  const crashedZ = mock.submitMultisigned(payment('pZ', '200000'), 'crashed-round-pZ');
  forgotten.add(crashedZ.hash);
  mock.close();
  state.peers[bob.publicKey].pendingPayout = 'pX';
  state.payouts.pX = { peer: bob.publicKey, amount: '300000', destination: bobAddr, tag: null, status: 'planned', txHash: null, lcl: cluster.lclSeqNo, plannedLedger: ledgerNow, lastWill: true };
  state.payouts.pZ = { peer: bob.publicKey, amount: '200000', destination: bobAddr, tag: null, status: 'submitted', txHash: crashedZ.hash, lcl: cluster.lclSeqNo, plannedLedger: ledgerNow, lastWill: true };
  state.peers[alice.publicKey].pendingPayout = 'pY';
  state.payouts.pY = { peer: alice.publicKey, amount: '50000', destination: aliceX.address, tag: null, status: 'planned', txHash: null, lcl: cluster.lclSeqNo, plannedLedger: ledgerNow - LEDGERS_UNTIL_LOST - 1, lastWill: true };
  state.payouts.pW = { peer: alice.publicKey, amount: '40000', destination: aliceX.address, tag: null, status: 'submitted', txHash: 'F'.repeat(64), lcl: cluster.lclSeqNo, plannedLedger: ledgerNow - LEDGERS_UNTIL_LOST - 1, lastWill: true };
  for (const n of cluster.nodes) stateStore.save(n.stateDir, state);
  const aliceBefore = mock.balance(aliceX.address);
  await cluster.runRound(); // reconciled + settled; pY and pW refunded, pW with a backoff
  mock.close();
  await cluster.runRound();
  state = stateStore.load(cluster.nodes[0].stateDir);
  assert.deepEqual(state.payouts, {}, `all resolved: ${JSON.stringify(state.payouts)}`);
  assert.equal(state.peers[bob.publicKey].pendingPayout, null);
  const bobPayouts = bOut.filter((m) => m.t === 'payout');
  assert.ok(bobPayouts.some((m) => m.status === 'submitted' && m.tx === crashedX.hash && m.lastWill), JSON.stringify(bobPayouts));
  assert.ok(bobPayouts.some((m) => m.status === 'validated' && m.tx === crashedX.hash));
  assert.ok(bobPayouts.some((m) => m.status === 'validated' && m.tx === crashedZ.hash), 'the ledger, not everpocket, settled pZ');
  // (the wrong-amount decoy was a real Payment on the mock ledger; it settled nothing)
  assert.equal(mock.balance(bobAddr), 1_485_000n + 299_999n + 300_000n + 200_000n, 'pX and pZ paid exactly once each');
  const alicePayouts = aOut.filter((m) => m.t === 'payout');
  assert.ok(alicePayouts.some((m) => m.status === 'failed' && m.reason === 'submission lost' && m.amt === '50000' && m.retryAfterRounds === 0), JSON.stringify(alicePayouts));
  assert.ok(alicePayouts.some((m) => m.status === 'failed' && m.reason === 'expired' && m.amt === '40000' && m.retryAfterRounds === 20), JSON.stringify(alicePayouts));
  assert.equal(mock.balance(aliceX.address), aliceBefore, 'nothing more went to alice yet');
  assert.equal(state.peers[alice.publicKey].balance, '90000', 'both refunded; the expired one put her address on a 20-round backoff, so the wind-down retries later');
  assert.equal(cluster.forked, false);
});

test('leaseDeadline: when the signer quorum loses its hosting — never later than the host acts, unknown rather than guessed', () => {
  const base = 1_700_000_000;
  const G = LEASE_TIMESTAMP_SLACK_SEC;
  const node = (signerAddress, lifeMoments, createdOnTimestamp) => ({ pubkey: `ed${signerAddress}`, signerAddress, createdOnTimestamp, lifeMoments });
  const list = (quorum, weights) => ({ SignerQuorum: quorum, SignerEntries: Object.entries(weights).map(([Account, SignerWeight]) => ({ SignerEntry: { Account, SignerWeight } })) });
  const at = (moments) => (base + moments * 3600) * 1000;
  const lease = (args) => leaseDeadline({ momentSec: 3600, nowMs: 0, ...args });

  // Stamped mid-moment (well after the slack): the lease is counted from this moment, and the
  // second-longest-lived signer (2 of 3) sets the deadline.
  const mid = (base + 2000) * 1000;
  const nodes = [node('rA', 2, mid), node('rB', 5, mid), node('rC', 9, mid), { pubkey: 'edD', createdOnTimestamp: mid, lifeMoments: 1 }];
  const f = lease({ nodes, signerList: list(2, { rA: 1, rB: 1, rC: 1 }), baseIdx: base });
  assert.equal(f.reason, null);
  assert.equal(f.lease.deadlineMs, at(5));
  assert.deepEqual([f.lease.quorum, f.lease.signers, f.lease.aligned, f.lease.momentMs], [2, 3, true, 3600000]);
  assert.deepEqual(f.lease.expiries, [at(9), at(5), at(2)]);
  // everpocket's own estimate (stamp + life) is later; the host acts at the boundary.
  assert.ok(f.lease.deadlineMs < mid + 5 * 3600 * 1000);
  // Stamped just after a boundary: the purchase may have been in the moment before, so it is
  // counted from there — one moment earlier than a naive alignment, never later than the host.
  const early = (base + 3600 + 60) * 1000;
  assert.equal(lease({ nodes: [node('rA', 2, early)], signerList: list(1, { rA: 1 }), baseIdx: base }).lease.deadlineMs, at(2));
  assert.equal(lease({ nodes: [node('rA', 2, (base + 3600 + G) * 1000)], signerList: list(1, { rA: 1 }), baseIdx: base }).lease.deadlineMs, at(3), 'past the slack: this moment');
  // Without the moment clock: everpocket's estimate, less one moment and the slack.
  const g = lease({ nodes, signerList: list(2, { rA: 1, rB: 1, rC: 1 }) });
  assert.equal(g.lease.deadlineMs, mid - G * 1000 + 4 * 3600 * 1000);
  assert.equal(g.lease.aligned, false);
  // Weights count: a weight-2 signer reaches a quorum of 2 alone.
  assert.equal(lease({ nodes, signerList: list(2, { rA: 1, rB: 1, rC: 2 }), baseIdx: base }).lease.deadlineMs, at(9));
  // No SignerList known: every signer node is needed, so the earliest expiry counts.
  const h = lease({ nodes, signerList: null, baseIdx: base });
  assert.deepEqual([h.lease.deadlineMs, h.lease.quorum], [at(2), 3]);
  // A signer node without lease data is left out (pessimistic: the deadline can only move
  // earlier) and noted; the answer is withheld only when the counted nodes cannot reach the
  // quorum at all — signers the record does not know, or none at all.
  const partial = lease({ nodes: [node('rA', 2, mid), node('rB', 5, mid), { pubkey: 'edC', signerAddress: 'rC' }], signerList: list(2, { rA: 1, rB: 1, rC: 1 }), baseIdx: base });
  assert.equal(partial.lease.deadlineMs, at(2), 'B and A count, C does not');
  assert.equal(partial.lease.signers, 2);
  assert.match(partial.reason, /edC has no lease data/);
  const short = lease({ nodes: [node('rA', 2, mid), { pubkey: 'edB', signerAddress: 'rB' }], signerList: list(2, { rA: 1, rB: 1 }), baseIdx: base });
  assert.equal(short.lease, null);
  assert.match(short.reason, /no lease data.*cannot reach the quorum/);
  assert.match(lease({ nodes, signerList: list(4, { rA: 1, rB: 1, rC: 1, rX: 1 }), baseIdx: base }).reason, /cannot reach the quorum/);
  assert.match(lease({ nodes: [{ pubkey: 'edD', lifeMoments: 3 }], signerList: null }).reason, /no signer nodes/);
  assert.equal(lease({ nodes: [], signerList: null }).lease, null);
  // A node that left the SignerList is not counted, and does not make the record incomplete.
  assert.equal(lease({ nodes: [...nodes, { pubkey: 'edZ', signerAddress: 'rZ' }], signerList: list(2, { rA: 1, rB: 1, rC: 1 }), baseIdx: base }).lease.deadlineMs, at(5));
});

test('inheritance scan: only the predecessor\'s successful XAH payments to us that carry a peer key, from a little before the last agreed point', async () => {
  const { MockXahau } = require('../sim/mock-xahau');
  const { inheritMemo, bequestMemo } = (() => { const c = require('../contract/src/core/connector'); return { inheritMemo: (id, peer) => [{ Memo: { MemoType: c.MEMO_TYPE, MemoData: Buffer.from(id).toString('hex') } }, { Memo: { MemoType: c.INHERIT_MEMO_TYPE, MemoData: Buffer.from(peer).toString('hex') } }], bequestMemo: (id) => [{ Memo: { MemoType: c.MEMO_TYPE, MemoData: Buffer.from(id).toString('hex') } }, { Memo: { MemoType: c.BEQUEST_MEMO_TYPE, MemoData: Buffer.from('treasury').toString('hex') } }] }; })();
  const mock = new MockXahau();
  const PRED = 'rPredecessorAccount11111111111111'; const ME = 'rHeirAccount1111111111111111111111'; const OTHER = 'rSomeoneEse111111111111111111111';
  const PEER = `ed${'a'.repeat(64)}`;
  mock.fund(PRED, 100_000_000n); mock.fund(OTHER, 10_000_000n); mock.fundEvr(PRED, 5);
  const pay = (from, amount, memos, key) => mock.submitMultisigned({ TransactionType: 'Payment', Account: from, Destination: ME, Amount: amount, Fee: '12', Memos: memos }, key);
  const t1 = pay(PRED, '400000', inheritMemo('p1', PEER), 'k1');           // counts
  mock.close();
  pay(OTHER, '400000', inheritMemo('p2', PEER), 'k2');                       // someone else: no
  pay(PRED, '5000', bequestMemo('b1'), 'k3');                                // a bequest: no peer
  pay(PRED, { currency: 'EVR', issuer: mock.evrIssuer, value: '5' }, inheritMemo('p3', PEER), 'k4'); // not XAH: no
  pay(PRED, '1000', inheritMemo('p4', 'not-a-key'), 'k5');                   // no valid key: no
  mock.close();
  const t2 = pay(PRED, '600000', inheritMemo('p5', PEER), 'k6');           // counts
  mock.close();
  const failed = mock.submitMultisigned({ TransactionType: 'Payment', Account: PRED, Destination: ME, Amount: '999999999999', Fee: '12', Memos: inheritMemo('p6', PEER) }, 'k7'); // tecUNFUNDED: no
  mock.close();
  assert.notEqual(failed.resultCode, 'tesSUCCESS');
  const xrpl = {
    xrplApi: { ledgerIndex: mock.ledgerIndex },
    xrplAcc: { getAccountTrx: async (minLedger) => mock.accountTx(ME, minLedger === -1 ? 0 : minLedger) },
  };
  const bridge = new XahauBridge({ masterAddress: ME, evrIssuer: mock.evrIssuer, predecessorAddress: PRED, evp: {} });
  const first = await bridge._inherited(xrpl, { inheritance: { scannedTo: 0, credited: {} } });
  assert.deepEqual(first.inherited.map((i) => [i.peer, i.amount, i.hash]).sort(), [[PEER, '400000', t1.hash], [PEER, '600000', t2.hash]].sort());
  assert.equal(first.scannedTo, mock.ledgerIndex);
  // From a later point: only what falls inside the rescan window before it.
  const later = await bridge._inherited(xrpl, { inheritance: { scannedTo: mock.ledgerIndex + 100, credited: {} } });
  assert.deepEqual(later.inherited, []);
  const mid = await bridge._inherited(xrpl, { inheritance: { scannedTo: 12, credited: {} } }); // 12 - 10 = 2: the first payment (ledger 2) still in the window
  assert.deepEqual(mid.inherited.map((i) => i.hash).sort(), [t1.hash, t2.hash].sort());
});

test('reconciliation ignores memos that are not live payouts (redemptions, closes, settled payouts, strangers) instead of choking on them', async () => {
  const { MockXahau } = require('../sim/mock-xahau');
  const { intentMemo } = require('../contract/src/core/connector');
  const mock = new MockXahau();
  const ME = 'rHeirAccount1111111111111111111111'; const PEER_ADDR = 'rPeerAddress111111111111111111111'; const STRANGER = 'rStranger1111111111111111111111111';
  mock.fund(ME, 100_000_000n); mock.fund(STRANGER, 10_000_000n);
  const CH = 'C'.repeat(64);
  const state = { payouts: { p9: { peer: 'edX', amount: '400000', destination: PEER_ADDR, tag: null, status: 'planned', txHash: null, lcl: 1, plannedLedger: 1 } }, channels: { [CH]: { redeemPending: { intentId: 'r3', hash: null, lcl: 1, ledger: 1 } } } };
  mock.submitMultisigned({ TransactionType: 'Payment', Account: ME, Destination: PEER_ADDR, Amount: '1', Fee: '12', Memos: intentMemo('p1') }, 'k1'); // a payout long settled and gone from state
  mock.submitMultisigned({ TransactionType: 'Payment', Account: STRANGER, Destination: ME, Amount: '1', Fee: '12', Memos: intentMemo('p9') }, 'k2'); // a stranger writing our memo
  mock.submitMultisigned({ TransactionType: 'Payment', Account: ME, Destination: PEER_ADDR, Amount: '400000', Fee: '12', Memos: intentMemo('r3') }, 'k3'); // a Payment wearing a redemption's memo
  const real = mock.submitMultisigned({ TransactionType: 'Payment', Account: ME, Destination: PEER_ADDR, Amount: '400000', Fee: '12', Memos: intentMemo('p9') }, 'k4');
  const redeem = mock.submitMultisigned({ TransactionType: 'PaymentChannelClaim', Account: ME, Channel: CH, Balance: '1', Amount: '1', Fee: '12', Memos: intentMemo('r3') }, 'k5'); // the redemption itself (the mock rejects it: no such channel — a failure is still an answer)
  mock.close();
  const xrpl = { xrplApi: { ledgerIndex: mock.ledgerIndex }, xrplAcc: { getAccountTrx: async (minLedger) => mock.accountTx(ME, minLedger === -1 ? 0 : minLedger) } };
  const bridge = new XahauBridge({ masterAddress: ME, evrIssuer: mock.evrIssuer, evp: {} });
  const out = await bridge._reconcile({ lclSeqNo: 5 }, xrpl, state);
  assert.deepEqual(out, [{ id: 'p9', hash: real.hash, resultCode: 'tesSUCCESS' }, { id: 'r3', hash: redeem.hash, resultCode: redeem.resultCode }]);
  assert.notEqual(redeem.resultCode, 'tesSUCCESS');
});

test('XahauBridge: a submission result that differs from node to node is voted, and a redemption reported failed but landed is not made twice', async (t) => {
  const mock = new MockXahau();
  mock.fund(MASTER, 60_000_000n); mock.fundEvr(MASTER, 25);
  const calls = [];
  const config = makeConfig({ masterAddress: MASTER, feeBps: 100, minExpiryWindowMs: 300, redeemThresholdDrops: '1000000', payoutThresholdDrops: '1000000', lastWillGraceRounds: 3 });
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-bridge-'));
  const diverge = { type: 'PaymentChannelClaim', done: new Set() };
  const bridge = new XahauBridge({
    masterAddress: MASTER, network: 'testnet', evrIssuer: config.evrIssuer, factsEvery: 1, nomadEvery: 1,
    nomad: { targetNodeCount: 3, lifeIncrMomentMinLimit: 2 }, evp: fakeEverpocket(mock, calls, new Set(), { diverge }), cacheDir,
    keyDir: (ctx) => path.join(cacheDir, ctx.publicKey.slice(0, 12)),
  });
  const logs = [];
  bridge.log = (...a) => logs.push(a.join(' '));
  const cluster = new SimCluster({ nodeCount: 3, roundTimeMs: 25, handler: (ctx) => runRound(ctx, { stateDir: ctx.sim.stateDir, config, bridge }) });
  t.after(() => cluster.stop());
  cluster.on('error', (e) => { throw e; });
  writeClusterJson(cluster, 5);
  for (const [i, n] of cluster.nodes.entries()) mock.addLease(n.publicKey, { host: `rHost${i}`, expiresAt: Date.now() + 5 * MOMENT * 1000, evrPerMoment: 0.000001 });
  const alice = new SimClient(cluster, edKeys());
  await alice.connect();
  const aOut = [];
  alice.on('contract_output', ({ outputs }) => outputs.forEach((o) => aOut.push(JSON.parse(o))));
  const aliceX = H.channelKeys();
  mock.fund(aliceX.address, 20_000_000n);
  const channel = mock.createChannel({ account: aliceX.address, destination: MASTER, amount: 5_000_000n, publicKey: aliceX.publicKey });
  await cluster.runRound();
  await alice.submitContractInput(H.claimInput(channel, 2_500_000, aliceX.privateKey, { peer: alice.publicKey }));
  await cluster.runRound(); // the claim; the redemption is planned and submitted: node 0 hears tefPAST_SEQ, the others terQUEUED
  assert.ok(logs.some((l) => /outvoted/.test(l)), `node 0 was outvoted: ${logs.filter((l) => /results/.test(l)).join(' | ')}`);
  assert.equal(cluster.forked, false, 'every node applied the same result');
  mock.close();
  await cluster.runRound(); // the ledger: the redemption is there, found by its memo
  await cluster.runRound();
  await cluster.runRound();
  assert.equal(mock.channels.get(channel).balance, 2_500_000n, 'redeemed');
  assert.equal(mock.log.filter((l) => l.type === 'PaymentChannelClaim').length, 1, 'once: the failure report was not believed');
  assert.equal(cluster.forked, false);
  await cluster.stop();
});

test('inheritance scan under a dust flood: a page-filling ledger is read whole and the scan moves on, so a later hand-over payment is still found', async () => {
  const { MockXahau } = require('../sim/mock-xahau');
  const c = require('../contract/src/core/connector');
  const inheritMemo = (id, peer) => [{ Memo: { MemoType: c.MEMO_TYPE, MemoData: Buffer.from(id).toString('hex') } }, { Memo: { MemoType: c.INHERIT_MEMO_TYPE, MemoData: Buffer.from(peer).toString('hex') } }];
  const mock = new MockXahau();
  const PRED = 'rPredecessorAccount11111111111111'; const ME = 'rHeirAccount1111111111111111111111'; const FLOOD = 'rFooder111111111111111111111111111';
  const PEER = `ed${'b'.repeat(64)}`;
  mock.fund(PRED, 100_000_000n); mock.fund(FLOOD, 100_000_000n);
  mock.close(); mock.close(); // ledger 3
  for (let i = 0; i < 1200; i++) mock.submitMultisigned({ TransactionType: 'Payment', Account: FLOOD, Destination: ME, Amount: '1', Fee: '12' }, `dust${i}`);
  mock.close(); // the flood validates in ledger 4
  const real = mock.submitMultisigned({ TransactionType: 'Payment', Account: PRED, Destination: ME, Amount: '700000', Fee: '12', Memos: inheritMemo('p1', PEER) }, 'real');
  mock.close(); // ledger 5
  mock.close(); mock.close(); // 7
  const calls = [];
  const xrpl = {
    xrplApi: {
      ledgerIndex: mock.ledgerIndex,
      getAccountTrx: async (address, o) => {
        calls.push({ min: o.ledger_index_min, max: o.ledger_index_max, limit: o.limit });
        const all = mock.accountTx(address, o.ledger_index_min === -1 ? 0 : o.ledger_index_min).filter((t) => o.ledger_index_max === -1 || t.ledger_index <= o.ledger_index_max);
        return o.limit ? all.slice(0, o.limit) : all;
      },
    },
    xrplAcc: { getAccountTrx: async () => { throw new Error('not used when the api pages'); } },
  };
  const bridge = new XahauBridge({ masterAddress: ME, evrIssuer: mock.evrIssuer, predecessorAddress: PRED, evp: {} });
  const st = { inheritance: { scannedTo: 0, credited: {} } };
  const s1 = await bridge._inherited(xrpl, st);
  assert.deepEqual(s1.inherited, [], 'the first page is all flood');
  assert.equal(s1.scannedTo, 4, 'the flooded ledger was read whole and is done with');
  assert.equal(calls[calls.length - 1].limit, undefined, 'read whole');
  st.inheritance.scannedTo = s1.scannedTo;
  const s2 = await bridge._inherited(xrpl, st);
  assert.deepEqual(s2.inherited.map((i) => [i.peer, i.amount, i.hash]), [[PEER, '700000', real.hash]], 'the real payment behind the flood is found');
  assert.equal(s2.scannedTo, 5, 'one ledger at a time while the flood keeps filling the page from the rescan window');
  st.inheritance.scannedTo = s2.scannedTo;
  const s3 = await bridge._inherited(xrpl, st);
  assert.equal(s3.scannedTo, 6);
  assert.deepEqual(s3.inherited, []);
});


// ---- Peering through the production bridge ----------------------------------------------

// Two clusters, each driven by its own XahauBridge over fake everpocket, on one mock ledger.
// The HotPocket client the bridge would open to a neighbour's node is stood in for by a wrapper
// over the other simulated cluster (an input's status arrives as HotPocket's does, once a
// ledger has taken it); everything else — Domains, the hello, the pages, signing, the core —
// is the production path.
test('XahauBridge peering: two clusters find each other by Domain (a hello from the one that looked the other up), one pays the other by a signed claim in its page, the answer comes back through the other\'s', async (t) => {
  const { clusterPeerKey } = require('../contract/src/core/connector');
  const A_ACCOUNT = 'rC1usterAAAAAAAAAAAAAAAAAAAAAAAAAA'; const B_ACCOUNT = 'rC1usterBBBBBBBBBBBBBBBBBBBBBBBBBB';
  const mock = new MockXahau();
  const clustersByEndpoint = new Map();
  const hellos = []; // every input a bridge pushed to a neighbour: hellos, and nothing else
  const mk = (account, tag) => {
    mock.fund(account, 60_000_000n); mock.fundEvr(account, 25);
    const calls = [];
    const config = makeConfig({ masterAddress: account, feeBps: 100, minExpiryWindowMs: 300, clusterHopWindowMs: 2000, redeemThresholdDrops: '1000000', payoutThresholdDrops: '1000000', lastWillGraceRounds: 3, outChannelDrops: '3000000', neighbourBalanceCapDrops: '2000000' });
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), `everlink-peer-${tag}-`));
    const bridge = new XahauBridge({
      masterAddress: account, network: 'testnet', evrIssuer: config.evrIssuer, factsEvery: 1, nomadEvery: 1000,
      nomad: { targetNodeCount: 3, lifeIncrMomentMinLimit: 2 }, evp: fakeEverpocket(mock, calls, new Set()), cacheDir,
      keyDir: (ctx) => path.join(cacheDir, ctx.publicKey.slice(0, 12)),
    });
    const cluster = new SimCluster({ nodeCount: 3, roundTimeMs: 30, handler: (ctx) => runRound(ctx, { stateDir: ctx.sim.stateDir, config, bridge }) });
    // The bridge's client to a neighbour: the other cluster, in process.
    bridge._neighbourClient = async (endpoint) => {
      const target = clustersByEndpoint.get(endpoint);
      if (!target) return null;
      const me = `ed${require('crypto').createHash('sha256').update(`${tag}|${endpoint}|${Math.random()}`).digest('hex')}`;
      target.connectUser(me, { emit() {} });
      return {
        submitContractReadRequest: (text) => target.readRequest(me, text),
        submitContractInput: async (text) => { const status = target.queueInput(me, text).then(() => ({ status: 'accepted', ledgerSeqNo: 0 }), (e) => ({ status: 'rejected', reason: String(e && e.message ? e.message : e) })); hellos.push(text); return { hash: 'x', submissionStatus: status }; },
        close: async () => target.disconnectUser(me),
      };
    };
    // Three nodes with domains, so the bridge finds endpoints for the account's Domain.
    const nodes = cluster.nodes.map((n, i) => ({ pubkey: n.publicKey, signerAddress: SIGNERS[i], isUnl: true, isQuorum: true, lifeMoments: 20, targetLifeMoments: 20, maxLifeMoments: 0, createdOnTimestamp: Date.now(), host: `rHost${i}`, name: n.publicKey, owner: 0, status: { status: 1, onLcl: 0 }, domain: `node${i}.${tag}.test`, userPort: 26201 }));
    for (const n of cluster.nodes) fs.writeFileSync(path.join(n.stateDir, 'cluster.json'), JSON.stringify({ initialized: true, nodes, pendingNodes: [] }));
    for (const n of nodes) clustersByEndpoint.set(`wss://${n.domain}:${n.userPort}`, cluster);
    for (const [i, n] of cluster.nodes.entries()) mock.addLease(n.publicKey, { host: `rHost${i}`, expiresAt: Date.now() + 20 * MOMENT * 1000, evrPerMoment: 0.000001 });
    cluster.on('error', (e) => { throw e; });
    return { cluster, bridge, config, account };
  };
  const A = mk(A_ACCOUNT, 'a'); const B = mk(B_ACCOUNT, 'b');
  t.after(async () => { await A.cluster.stop(); await B.cluster.stop(); });

  const alice = new SimClient(A.cluster, edKeys()); const bob = new SimClient(B.cluster, edKeys());
  await alice.connect(); await bob.connect();
  const aOut = []; const bOut = [];
  alice.on('contract_output', ({ outputs }) => outputs.forEach((o) => aOut.push(JSON.parse(o))));
  bob.on('contract_output', ({ outputs }) => outputs.forEach((o) => bOut.push(JSON.parse(o))));
  const aliceX = H.channelKeys(); mock.fund(aliceX.address, 20_000_000n);
  const channel = mock.createChannel({ account: aliceX.address, destination: A_ACCOUNT, amount: 10_000_000n, publicKey: aliceX.publicKey });
  A.cluster.start(); B.cluster.start();
  const rounds = (n) => new Promise((resolve) => { let c = 0; const h = () => { if (++c >= n) { A.cluster.off('round', h); resolve(); } }; A.cluster.on('round', h); });
  await rounds(4);
  await alice.submitContractInput(H.claimInput(channel, 5_000_000, aliceX.privateKey, { peer: alice.publicKey }));
  await bob.submitContractInput(JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }));
  await rounds(3);
  assert.equal(aOut.find((m) => m.t === 'claim_ack').ok, true);
  const info = async (c, who) => JSON.parse(await c.readRequest(who.publicKey, JSON.stringify({ t: 'info' })));
  let infoA = await info(A.cluster, alice); let infoB = await info(B.cluster, bob);
  assert.ok(infoA.thresholdKey && infoB.thresholdKey);
  // Each cluster published its Domain through the bridge's multisign: the key and three endpoints.
  for (let i = 0; i < 30 && !(mock.accountInfo(A_ACCOUNT).domain && mock.accountInfo(B_ACCOUNT).domain); i++) await rounds(1);
  assert.equal(mock.accountInfo(B_ACCOUNT).domain, `everlink:${infoB.thresholdKey.pub};wss://node0.b.test:26201,wss://node1.b.test:26201,wss://node2.b.test:26201`);
  // Alice pays Bob at B, retrying as the route comes up: a lookup, a channel, then the payment.
  const bobAddress = infoB.ilpAddress;
  let fulfilled = false; const tries = [];
  for (let i = 0; i < 40 && !fulfilled; i++) {
    const { fulfillment, condition } = H.condition();
    const id = `p${i}`;
    await alice.submitContractInput(H.prepareInput(id, { amount: 400_000, destination: `${bobAddress}.x`, expiresAt: Date.now() + 30_000, condition }));
    let reply = null;
    for (let r = 0; r < 40 && !reply; r++) { await rounds(1); reply = aOut.find((m) => m.t === 'ilp' && m.id === id); const fwd = bOut.find((m) => m.t === 'ilp' && !m.done && H.decodeOut(m).type === 12); if (fwd) { fwd.done = true; await bob.submitContractInput(H.fulfillInput(fwd.id, fulfillment)); } }
    if (!reply) { tries.push('no reply'); continue; }
    const d = H.decodeOut(reply);
    tries.push(d.type === 13 ? 'FULFILL' : `${d.data.code} ${d.data.message}`);
    if (d.type === 13) fulfilled = true; else await rounds(2);
  }
  assert.ok(fulfilled, tries.join(' | '));
  await rounds(3);
  // The one push between the clusters: A's hello to B (B looked A up and read A's page from
  // then on); B never had to say hello (A learnt B from Alice's packet).
  assert.ok(hellos.length >= 1 && hellos.every((h) => JSON.parse(h).t === 'x'), JSON.stringify(hellos));
  assert.deepEqual([...new Set(hellos)], [JSON.stringify({ t: 'x', from: A_ACCOUNT })]);
  infoA = await info(A.cluster, alice); infoB = await info(B.cluster, bob);
  const nb = infoA.peering.neighbours.find((n) => n.account === B_ACCOUNT); const na = infoB.peering.neighbours.find((n) => n.account === A_ACCOUNT);
  assert.ok(nb && na, JSON.stringify([infoA.peering, infoB.peering]));
  assert.equal(nb.key, clusterPeerKey(infoB.thresholdKey.pub));
  assert.deepEqual([nb.channel.claimed, nb.oursThere.balance, na.theirBalanceHere], ['396000', '0', '0'], JSON.stringify([nb, na]));
  const chan = [...mock.channels.values()].find((c) => c.account === A_ACCOUNT && c.destination === B_ACCOUNT);
  assert.ok(chan && chan.amount === 3_000_000n && chan.publicKey === infoA.thresholdKey.pub);
  const bobBal = JSON.parse(await B.cluster.readRequest(bob.publicKey, JSON.stringify({ t: 'balance' })));
  assert.equal(bobBal.balance, '392040');
  assert.equal(A.cluster.forked || B.cluster.forked, false);
});
