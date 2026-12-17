'use strict';

// Comprehensive verification suite for Milestone 2:
//   1. 5-of-7 BFT quorum defaults, FROST 5-of-7 DKG/signing, ballot-stuffing resistance,
//      BFT lower-median rate oracle, operator/subnet diversity & enforceQuorumTrust gates.
//   2. Throughput & latency pipelining: RFC-27 F08 path-MTU discovery (preserving T04 on
//      in-flight saturation), in-round cumulative claim coalescing, HotPocketPlugin auto-claim
//      redemption watcher, and RFC-39 STREAM receipt verification.
//   3. Cross-ledger multi-asset routing: pure BigInt FX & IOU math, stale-rate T01, inventory
//      guard F08/T04, everlink/deposit IOU funding, 21-node (3 x 5-of-7) XRP -> XAH -> USD
//      STREAM E2E, production XahauBridge dual-ledger (NetworkID omitted on XRPL), and
//      byte-identical claims.js parity.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const IlpPacket = require('ilp-packet');
const { createServer, createConnection, createReceipt } = require('ilp-protocol-stream');

const {
  bftQuorum, dedupeVotes, quorumMajority, reduceLedgerFacts, reduceRateVotes, reducePeeringVotes,
} = require('../contract/src/adapters/npl-vote');
const { ThresholdKey, quorumOf } = require('../contract/src/adapters/threshold-key');
const {
  XahauBridge, operatorDomainOf, subnet24Of, assessQuorumTrust, formatEvrLeaseProduct,
} = require('../contract/src/adapters/xahau-bridge');
const {
  RATE_SCALE, convertAmount, maxInputForOutput, unitsToIouValue, iouValueToUnits,
  xrplCurrencyCode, decodeXrplCurrencyCode,
} = require('../contract/src/core/amounts');
const coreClaims = require('../contract/src/core/claims');
const pluginClaims = require('../plugin/src/claims');
const {
  makeConfig, assetCatalog, initialState, processRound, handleReadRequest,
  depositPeerFromMemos,
} = require('../contract/src/core/connector');
const { runRound, isUnlBootstrapPending } = require('../contract/src/round');
const { MockXahau } = require('../sim/mock-xahau');
const { createSimConnector } = require('../sim/cluster');
const { SimCluster, SimClient, edKeys } = require('../sim/hotpocket-sim');
const {
  HotPocketPlugin, decodeStreamReceipt, verifyStreamReceipt, depositMemo,
} = require('../plugin/src');
const H = require('./helpers');

const A_XAHAU = 'rQ1usterAXahau1111111111111111111';
const B_XAHAU = 'rQ1usterBXahau2222222222222222222';
const C_XAHAU = 'rQ1usterCXahau3333333333333333333';
const A_XRPL  = 'rQ1usterAXrp111111111111111111111';
const B_XRPL  = 'rQ1usterBXrp222222222222222222222';
const USD_ISSUER = 'rUsdTest1ssuer1111111111111111111';
const BOB_ADDR   = 'rBobTestPayout1111111111111111111';
const T0 = 1_750_000_000_000;

const sleepRounds = (cluster, n) => new Promise((resolve) => {
  let c = 0;
  const h = () => { if (++c >= n) { cluster.off('round', h); resolve(); } };
  cluster.on('round', h);
});

const waitFor = (cluster, pred, maxRounds = 100) => new Promise((resolve, reject) => {
  let c = 0;
  const h = () => {
    if (pred()) { cluster.off('round', h); resolve(c); }
    else if (++c >= maxRounds) { cluster.off('round', h); reject(new Error(`not within ${maxRounds} rounds`)); }
  };
  cluster.on('round', h);
});

// ============================================================================================
// 1. 5-of-7 BFT Quorum & Trust Hardening
// ============================================================================================

test('5-of-7 BFT quorum formulas, ballot-stuffing resistance, and BFT lower-median rate oracle', () => {
  assert.equal(bftQuorum(3), 2);
  assert.equal(bftQuorum(5), 4);
  assert.equal(bftQuorum(7), 5);
  assert.equal(quorumOf(3), 2);
  assert.equal(quorumOf(7), 5);
  assert.equal(quorumOf(7, 6), 6);

  const unl = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
  // Byzantine node n7 ballot-stuffs 10 fake votes + stranger s9 votes fake; 5 honest nodes still win.
  const stuffed = [
    ...Array.from({ length: 10 }, () => ({ sender: 'n7', data: { val: 'EVIL' } })),
    { sender: 'stranger', data: { val: 'EVIL' } },
    { sender: 'n6', data: { val: 'EVIL' } },
    { sender: 'n1', data: { val: 'GOOD' } },
    { sender: 'n2', data: { val: 'GOOD' } },
    { sender: 'n3', data: { val: 'GOOD' } },
    { sender: 'n4', data: { val: 'GOOD' } },
    { sender: 'n5', data: { val: 'GOOD' } },
  ];
  assert.equal(dedupeVotes(stuffed, unl).length, 7);
  assert.deepEqual(quorumMajority(stuffed, 7, null, unl), { val: 'GOOD' });

  // 4-of-7 is NOT a BFT quorum (needs 5-of-7).
  const onlyFour = [
    { sender: 'n1', data: { val: 'A' } },
    { sender: 'n2', data: { val: 'A' } },
    { sender: 'n3', data: { val: 'A' } },
    { sender: 'n4', data: { val: 'A' } },
    { sender: 'n5', data: { val: 'B' } },
    { sender: 'n6', data: { val: 'B' } },
    { sender: 'n7', data: { val: 'B' } },
  ];
  assert.equal(quorumMajority(onlyFour, 7, null, unl), null);

  // BFT lower-median FX oracle: 5 honest nodes around 4.0000 XAH/XRP + 2 extreme Byzantine outliers.
  const rateVotes = [
    { sender: 'n1', data: { XRP: '3999000000000' } },
    { sender: 'n2', data: { XRP: '4000000000000' } },
    { sender: 'n3', data: { XRP: '4001000000000' } },
    { sender: 'n4', data: { XRP: '4002000000000' } },
    { sender: 'n5', data: { XRP: '4003000000000' } },
    { sender: 'n6', data: { XRP: '999999000000000' } }, // extreme high lie
    { sender: 'n7', data: { XRP: '1' } },               // extreme low lie
    { sender: 'n7', data: { XRP: '1' } },               // duplicate ignored
    { sender: 'stranger', data: { XRP: '1' } },         // non-UNL ignored
  ];
  // Sorted 7 valid quotes: [1, 3999e9, 4000e9, 4001e9, 4002e9, 4003e9, 999999e9] -> index 3 = 4001e9 (inside honest band!)
  assert.deepEqual(reduceRateVotes(rateVotes, 7, null, unl), { XRP: '4001000000000' });
  // Fewer than 5 valid quotes produces empty result.
  assert.deepEqual(reduceRateVotes(rateVotes.slice(0, 4), 7, null, unl), {});

  // Peering domain votes also enforce 5-of-7 BFT quorum.
  const domainVotes = [
    { sender: 'n1', data: { domains: { [B_XAHAU]: 'everlink:OK' } } },
    { sender: 'n2', data: { domains: { [B_XAHAU]: 'everlink:OK' } } },
    { sender: 'n3', data: { domains: { [B_XAHAU]: 'everlink:OK' } } },
    { sender: 'n4', data: { domains: { [B_XAHAU]: 'everlink:OK' } } },
    { sender: 'n5', data: { domains: { [B_XAHAU]: 'everlink:BAD' } } },
    { sender: 'n6', data: { domains: { [B_XAHAU]: 'everlink:BAD' } } },
    { sender: 'n7', data: { domains: { [B_XAHAU]: 'everlink:BAD' } } },
  ];
  assert.deepEqual(reducePeeringVotes(domainVotes, 7, null, unl), {});
});

test('5-of-7 FROST DKG and threshold signing: 5 signers succeed, 4 signers cannot sign', async () => {
  const members = Array.from({ length: 7 }, () => edKeys().publicKey).sort();
  const dirs = members.map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-frost7-')));
  const holders = dirs.map((dir) => new ThresholdKey({ dir }));
  const makeBus = (activeIndices) => {
    const elections = new Map();
    return (idx) => async (name, data, { expected, timeoutMs }) => {
      if (!elections.has(name)) elections.set(name, { votes: [], waiters: [] });
      const el = elections.get(name);
      if (data !== undefined && activeIndices.includes(idx)) {
        el.votes.push({ sender: members[idx], data });
        el.waiters.forEach((w) => w());
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, Math.min(timeoutMs, 150));
        const check = () => { if (el.votes.length >= expected) { clearTimeout(t); resolve(); } };
        el.waiters.push(check);
        check();
      });
      return el.votes.slice();
    };
  };
  const makeCtx = (pk, lcl) => ({ publicKey: pk, lclSeqNo: lcl, unl: { list: () => members.map((m) => ({ publicKey: m })) } });

  // 1. All 7 nodes run DKG -> produces a 5-of-7 threshold key.
  const dkgBus = makeBus([0, 1, 2, 3, 4, 5, 6]);
  const facts = await Promise.all(holders.map((h, i) => h.ensure(makeCtx(members[i], 1), {}, dkgBus(i))));
  assert.equal(new Set(facts.map((f) => f.pub)).size, 1);
  assert.equal(facts[0].threshold, 5);
  assert.equal(facts[0].members.length, 7);
  const keyFact = facts[0];

  // 2. Signing with 5 of 7 nodes succeeds and verifies under the group Ed25519 key.
  const msg = Buffer.from(coreClaims.signingData('AA'.repeat(32), '123456'), 'hex');
  const bus5 = makeBus([0, 1, 2, 3, 4]);
  const sigs5 = await Promise.all([0, 1, 2, 3, 4].map((i) => holders[i].sign(makeCtx(members[i], 2), keyFact, [{ id: 'm1', msg }], bus5(i))));
  assert.ok(sigs5[0].m1 && /^[0-9a-f]{128}$/i.test(sigs5[0].m1));
  assert.equal(new Set(sigs5.map((s) => s.m1)).size, 1, 'all 5 signers produced identical signature');
  assert.equal(coreClaims.verifyClaim({ channel: 'AA'.repeat(32), amount: '123456', signature: sigs5[0].m1.toUpperCase(), publicKey: keyFact.pub }), true);

  // 3. Signing with only 4 of 7 nodes fails (returns {}).
  const bus4 = makeBus([0, 1, 2, 3]);
  const sigs4 = await Promise.all([0, 1, 2, 3].map((i) => holders[i].sign(makeCtx(members[i], 3), keyFact, [{ id: 'm2', msg }], bus4(i))));
  assert.deepEqual(sigs4[0], {});
});

test('quorum trust assessment, Nomad diversity filtering, and enforceQuorumTrust core safety gates', async () => {
  assert.equal(operatorDomainOf('wss://node1.sub.example.com:26203'), 'example.com');
  assert.equal(operatorDomainOf('node2.cloud.co.uk'), 'cloud.co.uk');
  assert.equal(operatorDomainOf('192.0.2.1'), null);
  assert.equal(subnet24Of('198.51.100.42'), '198.51.100.0/24');
  assert.equal(subnet24Of('999.1.1.1'), null);

  const mkSignerList = (n, q) => ({
    SignerQuorum: q,
    SignerEntries: Array.from({ length: n }, (_, i) => ({ SignerEntry: { Account: `rSigner${i}`, SignerWeight: 1 } })),
  });
  const diverse7 = Array.from({ length: 7 }, (_, i) => ({
    pubkey: `pk${i}`, signerAddress: `rSigner${i}`, host: `rHost${i}`, domain: `n${i}.op${i}.net`, ip: `10.${i + 1}.0.5`,
  }));

  // Healthy 5-of-7 across 7 independent operators.
  const ok = assessQuorumTrust({ nodes: diverse7, signerList: mkSignerList(7, 5), minQuorum: 5 });
  assert.equal(ok.trusted, true);
  assert.equal(ok.signerCount, 7);
  assert.equal(ok.signerQuorum, 5);
  assert.equal(ok.maxOperatorWeight, 1);

  // 3 of 7 nodes on one operator domain -> liveness violation (7 - 3 = 4 < 5).
  const domConcentrated = diverse7.map((n, i) => (i < 3 ? { ...n, domain: `node${i}.sameop.org` } : n));
  const badDom = assessQuorumTrust({ nodes: domConcentrated, signerList: mkSignerList(7, 5), minQuorum: 5 });
  assert.equal(badDom.trusted, false);
  assert.ok(badDom.issues.some((s) => /liveness violation/i.test(s)));

  // 3 of 7 nodes on the same /24 subnet (even with different domains!) -> untrusted.
  const subConcentrated = diverse7.map((n, i) => (i < 3 ? { ...n, ip: `203.0.113.${10 + i}` } : n));
  const badSub = assessQuorumTrust({ nodes: subConcentrated, signerList: mkSignerList(7, 5), minQuorum: 5 });
  assert.equal(badSub.trusted, false);
  assert.ok(badSub.issues.some((s) => /liveness violation/i.test(s)));

  // 5 of 7 on one operator -> safety + liveness violation.
  const safetyBad = diverse7.map((n, i) => (i < 5 ? { ...n, domain: `n${i}.cartel.io` } : n));
  const badSafe = assessQuorumTrust({ nodes: safetyBad, signerList: mkSignerList(7, 5), minQuorum: 5 });
  assert.equal(badSafe.trusted, false);
  assert.ok(badSafe.issues.some((s) => /safety violation/i.test(s)));

  // Signer quorum 4-of-7 below BFT minimum 5 -> untrusted.
  const lowQ = assessQuorumTrust({ nodes: diverse7, signerList: mkSignerList(7, 4), minQuorum: 5 });
  assert.equal(lowQ.trusted, false);
  assert.ok(lowQ.issues.some((s) => /below BFT minimum/i.test(s)));

  // SelfRenewingNomad.grow() filters preferredHosts by host, operator domain, and /24 subnet.
  const seenPreferred = [];
  class FakeNomadBase {
    constructor(cc, opts) { this.clusterContext = cc; this.options = opts; }
    async grow() { seenPreferred.push(this.options.preferredHosts.slice()); }
  }
  const fakeBridge = new XahauBridge({ masterAddress: A_XAHAU, evp: { NomadContext: FakeNomadBase } });
  const NomadCls = fakeBridge._nomadClass();
  const origList = ['rH1', 'rH2', 'rH3', 'rH4'];
  const opts = {
    preferredHosts: origList,
    hostMetadata: {
      rH1: { domain: 'a.op1.com', ip: '10.1.0.5' },
      rH2: { domain: 'b.op1.com', ip: '10.2.0.5' }, // same operator domain as rH1
      rH3: { domain: 'c.op3.com', ip: '10.1.0.9' }, // same /24 subnet as rH1
      rH4: { domain: 'd.op4.com', ip: '10.4.0.5' }, // diverse!
    },
  };
  const cc = { getClusterNodes: () => [{ host: 'rH1', domain: 'a.op1.com', ip: '10.1.0.5' }], getPendingNodes: () => [] };
  const nomad = new NomadCls(cc, opts);
  await nomad.grow();
  assert.deepEqual(seenPreferred[0], ['rH4'], 'grow() only offers diverse host rH4');
  assert.deepEqual(opts.preferredHosts, origList, 'preferredHosts restored after grow()');

  // strictDiversity skips grow() when no diverse host remains.
  opts.strictDiversity = true;
  opts.preferredHosts = ['rH1', 'rH2', 'rH3'];
  await nomad.grow();
  assert.equal(seenPreferred.length, 1, 'strictDiversity skipped grow() when no diverse host available');

  // Core enforceQuorumTrust gate: refuses LP deposits and neighbour channel opens when untrusted,
  // while still allowing LP withdrawals.
  const cfg = makeConfig({
    masterAddress: A_XAHAU, enforceQuorumTrust: true, minQuorum: 5,
    outChannelDrops: '5000000', reserveDrops: '10000000', lpMinDepositDrops: '1000000', lpMaxPoolDrops: '100000000',
  });
  const s = initialState();
  const key = { pub: `ED${'11'.repeat(32)}`, epoch: 1, members: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'], threshold: 5 };
  const baseFacts = { ledgerIndex: 10, masterBalance: '40000000', evrBalance: '20', channels: [], channelsComplete: true, thresholdKey: key, quorum: ok };
  let rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 1, connected: new Set([H.PEER_A]), inputs: [], facts: baseFacts });
  s.peers[H.PEER_A] = { balance: '5000000', held: '0', payoutAddress: null, payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, lpShares: '0', firstSeenLcl: 1, lastSeenLcl: 1 };
  // Deposit succeeds when quorum is trusted.
  rc = processRound(s, cfg, { timestamp: T0 + 1000, lclSeqNo: 2, connected: new Set([H.PEER_A]), inputs: [{ peer: H.PEER_A, raw: JSON.stringify({ t: 'lp', id: 'd1', deposit: '2000000' }) }], facts: baseFacts });
  assert.equal(H.outputsTo(rc, H.PEER_A).find((m) => m.id === 'd1').ok, true);
  // Quorum degrades -> new LP deposit refused, LP withdrawal still allowed, neighbour channel open blocked.
  const bPub = `ED${'22'.repeat(32)}`;
  rc = processRound(s, cfg, {
    timestamp: T0 + 2000, lclSeqNo: 3, connected: new Set([H.PEER_A]),
    inputs: [
      { peer: H.PEER_A, raw: JSON.stringify({ t: 'lp', id: 'd2', deposit: '1000000' }) },
      { peer: H.PEER_A, raw: JSON.stringify({ t: 'lp', id: 'w1', withdraw: '500000' }) },
    ],
    facts: { ...baseFacts, quorum: badDom, domains: { [B_XAHAU]: `everlink:${bPub};sim://b` } },
  });
  const dep2 = H.outputsTo(rc, H.PEER_A).find((m) => m.id === 'd2');
  const wd1 = H.outputsTo(rc, H.PEER_A).find((m) => m.id === 'w1');
  assert.equal(dep2.ok, false);
  assert.match(dep2.reason, /quorum trust check failed/);
  assert.equal(wd1.ok, true, 'LP withdrawals remain open even if quorum degrades');
  // Ask for neighbour channel while untrusted -> skipped.
  const bPeerKey = s.neighbours[B_XAHAU];
  s.peers[bPeerKey].cluster.wantChannel = 3;
  rc = processRound(s, cfg, { timestamp: T0 + 3000, lclSeqNo: 4, connected: new Set([H.PEER_A]), inputs: [], facts: { ...baseFacts, quorum: badDom } });
  assert.equal(rc.intents.filter((i) => i.kind === 'openChannel').length, 0);
});

// ============================================================================================
// 2. Throughput & Latency Pipelining, Auto-Claim Watcher, and RFC-39 STREAM Receipts
// ============================================================================================

test('pipelining: instant RFC-27 F08 path-MTU discovery on cap overflow, T04 preserved on held congestion, and in-round claim coalescing', () => {
  const cfg = makeConfig({
    masterAddress: A_XAHAU, feeBps: 100, minExpiryWindowMs: 1000, clusterHopWindowMs: 3000,
    outChannelDrops: '10000000', neighbourBalanceCapDrops: '1000000', reserveDrops: '20000000',
  });
  const s = initialState();
  const keyA = { pub: `ED${'AA'.repeat(32)}`, epoch: 1, members: ['m1', 'm2', 'm3'], threshold: 2 };
  const bPair = H.channelKeys(); // generates a valid ed25519 or secp key; use ed25519 for cluster key
  const bEd = edKeys();
  const bPub = `ED${bEd.publicKey.slice(2).toUpperCase()}`;
  const CH_AB = '11'.repeat(32);

  // Establish neighbour B with open 10 XAH channel and signed present head.
  const bHead = { round: 1, acked: 0, seq: 0, balance: '0', held: '0' };
  const kp = require('ripple-keypairs');
  const bPrivHex = `ED${bEd.privateKey.slice(2, 66).toUpperCase()}`;
  bHead.sig = kp.sign(coreClaims.mailboxHeadData(B_XAHAU, A_XAHAU, bHead).toString('hex').toUpperCase(), bPrivHex);

  const facts = {
    ledgerIndex: 10, masterBalance: '40000000', evrBalance: '20', channelsComplete: true, thresholdKey: keyA,
    channels: [{ id: CH_AB, account: A_XAHAU, destination: B_XAHAU, destinationTag: null, publicKey: keyA.pub, amount: '10000000', balance: '0', settleDelay: 3600, expiration: null }],
    domains: { [B_XAHAU]: `everlink:${bPub};sim://b` },
    mailboxes: { [B_XAHAU]: { head: bHead, entries: [] } },
  };
  let rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 1, connected: new Set([H.PEER_A]), inputs: [], facts });
  s.peers[H.PEER_A] = { balance: '20000000', held: '0', payoutAddress: null, payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, lpShares: '0', firstSeenLcl: 1, lastSeenLcl: 1 };
  // Give B's channel a second round so applyOutChannelFact attaches it to neighbour B.
  rc = processRound(s, cfg, { timestamp: T0 + 100, lclSeqNo: 2, connected: new Set([H.PEER_A]), inputs: [], facts: { ...facts, domains: undefined, mailboxes: undefined } });

  const dest = `g.everlink.${B_XAHAU}.${H.PEER_B}.x`;
  // 1. Packet structurally larger than 1,000,000 cap (5,000,000 drops) -> instant F08 with exact maximumAmount.
  const big = H.prepareInput('big1', { amount: 5_000_000, destination: dest, expiresAt: T0 + 30_000, condition: H.condition().condition });
  rc = processRound(s, cfg, { timestamp: T0 + 200, lclSeqNo: 3, connected: new Set([H.PEER_A]), inputs: [{ peer: H.PEER_A, raw: big }], facts: null });
  const bigReply = H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]);
  assert.equal(bigReply.type, IlpPacket.Type.TYPE_ILP_REJECT);
  assert.equal(bigReply.data.code, 'F08');
  assert.equal(bigReply.data.data.length, 16);
  assert.equal(bigReply.data.data.readBigUInt64BE(0), 5_000_000n);
  const maxAllowed = bigReply.data.data.readBigUInt64BE(8);
  assert.equal(maxAllowed, 1_010_102n, 'exact max input whose 1% post-fee output equals 1,000,000 cap');

  // 2. Three packets in the SAME consensus round coalesce into ONE cumulative claim entry before all 3 packets!
  const p1 = H.prepareInput('c1', { amount: 200_000, destination: dest, expiresAt: T0 + 30_000, condition: H.condition().condition });
  const p2 = H.prepareInput('c2', { amount: 300_000, destination: dest, expiresAt: T0 + 30_000, condition: H.condition().condition });
  const p3 = H.prepareInput('c3', { amount: 400_000, destination: dest, expiresAt: T0 + 30_000, condition: H.condition().condition });
  rc = processRound(s, cfg, {
    timestamp: T0 + 300, lclSeqNo: 4, connected: new Set([H.PEER_A]),
    inputs: [{ peer: H.PEER_A, raw: p1 }, { peer: H.PEER_A, raw: p2 }, { peer: H.PEER_A, raw: p3 }],
    facts: null,
  });
  const mb = s.mailboxes[B_XAHAU];
  const claimEntries = mb.entries.filter((e) => e.m.t === 'claim');
  const ilpEntries = mb.entries.filter((e) => e.m.t === 'ilp');
  assert.equal(claimEntries.length, 1, 'all 3 same-round packets coalesced into 1 cumulative claim');
  assert.equal(ilpEntries.length, 3);
  assert.equal(claimEntries[0].seq < ilpEntries[0].seq, true, 'coalesced claim precedes all 3 packets');
  assert.equal(claimEntries[0].m.amt, String(198_000 + 297_000 + 396_000), 'exact cumulative total 891,000');

  // 3. One more small packet (200,000 -> 198,000 out) fits cap structurally (198k <= 1M),
  //    but in-flight held (891k) + 198k > 1M -> returns T04 (congestion), NOT F08!
  const p4 = H.prepareInput('c4', { amount: 200_000, destination: dest, expiresAt: T0 + 30_000, condition: H.condition().condition });
  rc = processRound(s, cfg, { timestamp: T0 + 400, lclSeqNo: 5, connected: new Set([H.PEER_A]), inputs: [{ peer: H.PEER_A, raw: p4 }], facts: null });
  const p4Reply = H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]);
  assert.equal(p4Reply.data.code, 'T04');
  assert.match(p4Reply.data.message, /the cap on what the neighbour may hold of ours is reached/);
});

test('HotPocketPlugin auto-claim redemption watcher and RFC-39 STREAM receipt verification', async () => {
  // 1. Auto-claim redemption watcher on channel_closing.
  const EventEmitter = require('events');
  const fakeClient = new EventEmitter();
  fakeClient.connect = async () => true;
  fakeClient.close = async () => {};
  fakeClient.submitContractInput = async () => ({ submissionStatus: Promise.resolve({ status: 'accepted' }) });

  const redeemedCalls = [];
  const plugin = new HotPocketPlugin({
    keys: edKeys(),
    servers: ['sim://test'],
    createClient: async () => fakeClient,
    payoutAccount: BOB_ADDR,
    claimRedeemFn: async (tx, latest, trigger) => {
      redeemedCalls.push({ tx, latest, trigger });
      return { hash: 'AUTO_REDEEM_HASH' };
    },
  });
  await plugin.connect();

  const chId = 'AA'.repeat(32);
  const pubKey = `ED${'BB'.repeat(32)}`;
  const sig1 = '11'.repeat(64);
  const sig2 = '22'.repeat(64);
  fakeClient.emit('contract_output', {
    outputs: [
      JSON.stringify({ t: 'payout', status: 'claim', ch: chId, amt: '100000', total: '100000', sig: sig1, publicKey: pubKey }),
      JSON.stringify({ t: 'payout', status: 'claim', ch: chId, amt: '150000', total: '250000', sig: sig2, publicKey: pubKey }),
      JSON.stringify({ t: 'payout', status: 'claim', ch: chId, amt: '50000', total: '150000', sig: sig1, publicKey: pubKey }), // older out-of-order ignored
    ],
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(plugin.getLatestClaim(chId).total, '250000');
  assert.equal(plugin.getAllLatestClaims().length, 1);
  assert.equal(redeemedCalls.length, 0, 'does not auto-redeem on every claim by default');

  const redeemedPromise = new Promise((resolve) => plugin.once('claim_redeemed', resolve));
  fakeClient.emit('contract_output', {
    outputs: [JSON.stringify({ t: 'payout', status: 'channel_closing', ch: chId, why: 'wind-down' })],
  });
  const ev = await redeemedPromise;
  assert.equal(redeemedCalls.length, 1);
  assert.equal(ev.total, '250000');
  assert.equal(ev.close, true);
  assert.equal(redeemedCalls[0].tx.TransactionType, 'PaymentChannelClaim');
  assert.equal(redeemedCalls[0].tx.Account, BOB_ADDR);
  assert.equal(redeemedCalls[0].tx.Balance, '250000');
  assert.equal(redeemedCalls[0].tx.Signature, sig2);
  assert.equal(redeemedCalls[0].tx.Flags, 0x00020000, 'sets tfClose when channel is closing');
  await plugin.disconnect();

  // 2. RFC-39 STREAM receipt verification against real ilp-protocol-stream createReceipt().
  const nonce = crypto.randomBytes(16);
  const seed = crypto.randomBytes(32);
  const derivedSecret = crypto.createHmac('sha256', seed).update(nonce).digest();
  const realReceipt = createReceipt({ nonce, secret: derivedSecret, streamId: 3, totalReceived: 9_876_543 });
  assert.equal(realReceipt.length, 58);

  const decoded = decodeStreamReceipt(realReceipt);
  assert.equal(decoded.version, 1);
  assert.equal(decoded.streamId, 3);
  assert.equal(decoded.totalReceived, '9876543');

  const vDirect = verifyStreamReceipt({ receipt: realReceipt.toString('base64'), secret: derivedSecret });
  assert.equal(vDirect.valid, true);
  assert.equal(vDirect.totalReceived, '9876543');

  const vSeed = verifyStreamReceipt({ receipt: realReceipt, seed });
  assert.equal(vSeed.valid, true);

  // Tampered HMAC, wrong secret, wrong version, and truncated receipt all fail cleanly.
  const tampered = Buffer.from(realReceipt);
  tampered[25] ^= 0x01; // flip 1 bit in totalReceived
  assert.equal(verifyStreamReceipt({ receipt: tampered, secret: derivedSecret }).valid, false);
  assert.equal(verifyStreamReceipt({ receipt: realReceipt, secret: crypto.randomBytes(32) }).valid, false);
  const badVer = Buffer.from(realReceipt);
  badVer[0] = 2;
  assert.equal(verifyStreamReceipt({ receipt: badVer, secret: derivedSecret }).valid, false);
  assert.equal(verifyStreamReceipt({ receipt: Buffer.alloc(10), secret: derivedSecret }).valid, false);
});

// ============================================================================================
// 3. Cross-Ledger & Multi-Asset Routing (Amounts, Stale Rates, Inventory, Deposits, Bridge, E2E)
// ============================================================================================

test('pure BigInt FX/IOU math, currency encoding, and byte-identical claims.js with ;xrpl= & ledgers', () => {
  // Exact scale conversion: 2.000000 XAH (scale 6, rate 1e12) -> USD cents (scale 2, rate 2e12 = 2 XAH/USD) with 0 fee = 100 cents.
  const c1 = convertAmount({ amount: 2_000_000n, fromScale: 6, toScale: 2, fromRate: RATE_SCALE, toRate: 2n * RATE_SCALE, feeBps: 0 });
  assert.equal(c1.outAmount, 100n);
  // Reverse: 100 cents USD -> XAH drops with 50 bps fee (fee = 1 cent -> net 99 cents -> 1.98 XAH = 1,980,000 drops).
  const c2 = convertAmount({ amount: 100n, fromScale: 2, toScale: 6, fromRate: 2n * RATE_SCALE, toRate: RATE_SCALE, feeBps: 50 });
  assert.equal(c2.fee, 1n);
  assert.equal(c2.outAmount, 1_980_000n);

  // Exact BigInt inverse: maxInputForOutput(maxOut) produces outAmount <= maxOut and (maxIn+1) > maxOut.
  const maxIn = maxInputForOutput({ maxOut: 500_000n, fromScale: 6, toScale: 6, fromRate: 4n * RATE_SCALE, toRate: RATE_SCALE, feeBps: 50 });
  assert.ok(convertAmount({ amount: maxIn, fromScale: 6, toScale: 6, fromRate: 4n * RATE_SCALE, toRate: RATE_SCALE, feeBps: 50 }).outAmount <= 500_000n);
  assert.ok(convertAmount({ amount: maxIn + 1n, fromScale: 6, toScale: 6, fromRate: 4n * RATE_SCALE, toRate: RATE_SCALE, feeBps: 50 }).outAmount > 500_000n);

  // IOU value formatting & parsing (including scientific notation).
  assert.equal(unitsToIouValue(1_234_500n, 6), '1.2345');
  assert.equal(unitsToIouValue(1_000_000n, 6), '1');
  assert.equal(unitsToIouValue(50n, 6), '0.00005');
  assert.equal(iouValueToUnits('1.2345', 6), 1_234_500n);
  assert.equal(iouValueToUnits('1.5e-3', 6), 1_500n);
  assert.equal(iouValueToUnits('2.5e2', 2), 25_000n);

  // 3-char standard and 40-char non-standard (RLUSD) XRPL/Xahau currency codes.
  assert.equal(xrplCurrencyCode('USD'), 'USD');
  const rlusdHex = xrplCurrencyCode('RLUSD');
  assert.equal(rlusdHex, '524C555344000000000000000000000000000000');
  assert.equal(decodeXrplCurrencyCode(rlusdHex), 'RLUSD');

  // Byte-identical contract/src/core/claims.js and plugin/src/claims.js.
  const a = fs.readFileSync(path.join(__dirname, '..', 'contract', 'src', 'core', 'claims.js'));
  const b = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'src', 'claims.js'));
  assert.equal(a.equals(b), true, 'contract/src/core/claims.js and plugin/src/claims.js must be byte-identical');

  // Domain formatting & parsing with and without ;xrpl=.
  const pub = `ED${'AB'.repeat(32)}`;
  const dPlain = coreClaims.formatEverlinkDomain(pub, ['wss://n1.example.com:26203']);
  assert.equal(dPlain, `everlink:${pub};wss://n1.example.com:26203`);
  assert.deepEqual(pluginClaims.parseEverlinkDomain(dPlain), { key: `ed${'ab'.repeat(32)}`, pub, endpoints: ['wss://n1.example.com:26203'] });

  const dXrpl = coreClaims.formatEverlinkDomain(pub, ['wss://n1.example.com:26203'], { xrplAddress: A_XRPL });
  assert.equal(dXrpl, `everlink:${pub};wss://n1.example.com:26203;xrpl=${A_XRPL}`);
  assert.equal(pluginClaims.parseEverlinkDomain(dXrpl).xrpl, A_XRPL);

  // cleanRoutes omits ledgers when all xahau, preserves ledgers when any xrpl.
  const rXah = coreClaims.cleanRoutes([{ target: B_XAHAU, path: [B_XAHAU], channels: ['aa'.repeat(32)], ledgers: ['xahau'] }]);
  assert.equal('ledgers' in rXah[0], false);
  const rMixed = coreClaims.cleanRoutes([{ target: C_XAHAU, path: [B_XAHAU, C_XAHAU], channels: ['aa'.repeat(32), 'bb'.repeat(32)], ledgers: ['xrpl', 'xahau'] }]);
  assert.deepEqual(rMixed[0].ledgers, ['xrpl', 'xahau']);
});

test('multi-asset core: stale FX rate T01, destination inventory guard F08/T04, and everlink/deposit IOU funding + payout', () => {
  const usdSpec = { code: 'USD', scale: 6, ledger: 'xahau', currency: 'USD', issuer: USD_ISSUER, payoutThreshold: '500000', minPayout: '100000', reserve: '0' };
  const cfg = makeConfig({
    masterAddress: A_XAHAU, feeBps: 25, fxSpreadBps: 25, rateMaxAgeRounds: 5,
    minExpiryWindowMs: 1000, reserveDrops: '10000000', assets: { USD: usdSpec },
  });
  const s = initialState();
  const baseFacts = (extra = {}) => ({
    ledgerIndex: 10, masterBalance: '40000000', evrBalance: '20', channels: [], channelsComplete: true,
    ious: { xahau: { USD: '1000000' } }, // 1.000000 USD on-ledger inventory
    rates: { USD: '2000000000000' },     // 1 USD = 2 XAH
    ...extra,
  });

  // 1. Peer B selects USD IOU; channel: true is rejected for IOUs.
  let rc = processRound(s, cfg, {
    timestamp: T0, lclSeqNo: 1, connected: new Set([H.PEER_A, H.PEER_B]),
    inputs: [
      { peer: H.PEER_B, raw: JSON.stringify({ t: 'settle_to', addr: BOB_ADDR, channel: true, asset: 'USD' }) },
      { peer: H.PEER_B, raw: JSON.stringify({ t: 'settle_to', addr: BOB_ADDR, asset: 'USD' }) },
    ],
    facts: baseFacts(),
  });
  const bOuts = H.outputsTo(rc, H.PEER_B);
  assert.equal(bOuts[0].t, 'err');
  assert.match(bOuts[0].reason, /native assets/);
  assert.equal(bOuts[1].t, 'ack');
  assert.equal(bOuts[1].asset, 'USD');

  // ILDCP for Peer B reports USD scale 6; for Peer A reports XAH scale 6.
  const ildcpCond = crypto.createHash('sha256').update(Buffer.alloc(32)).digest();
  const ildcpReq = IlpPacket.serializeIlpPrepare({ amount: '0', destination: 'peer.config', expiresAt: new Date(T0 + 30_000), executionCondition: ildcpCond, data: Buffer.alloc(0) });
  rc = processRound(s, cfg, {
    timestamp: T0 + 100, lclSeqNo: 2, connected: new Set([H.PEER_A, H.PEER_B]),
    inputs: [
      { peer: H.PEER_A, raw: JSON.stringify({ t: 'ilp', id: 'i1', p: ildcpReq.toString('base64') }) },
      { peer: H.PEER_B, raw: JSON.stringify({ t: 'ilp', id: 'i2', p: ildcpReq.toString('base64') }) },
    ],
    facts: null,
  });
  const bIldcp = IlpPacket.deserializeIlpFulfill(H.outputsTo(rc, H.PEER_B)[0].p ? Buffer.from(H.outputsTo(rc, H.PEER_B)[0].p, 'base64') : Buffer.alloc(0));
  assert.ok(bIldcp.data.toString('utf8').includes('USD'));

  // 2. Inventory guard: Peer A tries to send 5 XAH (-> ~2.48 USD) when only 1.0 USD is in inventory -> F08 with exact maxIn.
  s.peers[H.PEER_A].balance = '10000000';
  const destB = H.peerAddress(cfg, H.PEER_B);
  rc = processRound(s, cfg, {
    timestamp: T0 + 200, lclSeqNo: 3, connected: new Set([H.PEER_A, H.PEER_B]),
    inputs: [{ peer: H.PEER_A, raw: H.prepareInput('inv1', { amount: 5_000_000, destination: destB, expiresAt: T0 + 30_000, condition: H.condition().condition }) }],
    facts: null,
  });
  const invRej = H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]);
  assert.equal(invRej.data.code, 'F08');
  const maxInAllowed = invRej.data.data.readBigUInt64BE(8);
  assert.ok(maxInAllowed > 2_000_000n && maxInAllowed < 2_020_000n);

  // Zero inventory -> T04.
  rc = processRound(s, cfg, {
    timestamp: T0 + 300, lclSeqNo: 4, connected: new Set([H.PEER_A, H.PEER_B]),
    inputs: [{ peer: H.PEER_A, raw: H.prepareInput('inv2', { amount: 500_000, destination: destB, expiresAt: T0 + 30_000, condition: H.condition().condition }) }],
    facts: baseFacts({ ious: { xahau: { USD: '0' } } }),
  });
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.code, 'T04');

  // 3. Stale FX rate (> rateMaxAgeRounds=5 since lcl 4) -> T01.
  rc = processRound(s, cfg, {
    timestamp: T0 + 400, lclSeqNo: 20, connected: new Set([H.PEER_A, H.PEER_B]),
    inputs: [{ peer: H.PEER_A, raw: H.prepareInput('stale1', { amount: 500_000, destination: destB, expiresAt: T0 + 30_000, condition: H.condition().condition }) }],
    facts: null,
  });
  const staleRej = H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]);
  assert.equal(staleRej.data.code, 'T01');
  assert.match(staleRej.data.message, /stale FX rate/i);

  // 4. everlink/deposit memo parsing & one-time crediting + IOU payout intent.
  const peerC = edKeys().publicKey;
  const memos = depositMemo(peerC);
  assert.equal(depositPeerFromMemos(memos), peerC);
  rc = processRound(s, cfg, {
    timestamp: T0 + 500, lclSeqNo: 21, connected: new Set([peerC]),
    inputs: [{ peer: peerC, raw: JSON.stringify({ t: 'settle_to', addr: BOB_ADDR }) }],
    facts: baseFacts({
      ious: { xahau: { USD: '2000000' } },
      deposits: [
        { ledger: 'xahau', hash: 'DEP_HASH_1', peer: peerC, asset: 'USD', amount: '750000' },
        { ledger: 'xahau', hash: 'DEP_HASH_1', peer: peerC, asset: 'USD', amount: '750000' }, // duplicate ignored
      ],
    }),
  });
  const cOuts = H.outputsTo(rc, peerC);
  assert.ok(cOuts.some((m) => m.t === 'deposit_ack' && m.asset === 'USD' && m.amt === '750000'));
  const iouPayout = rc.intents.find((i) => i.kind === 'payout' && i.peer === peerC);
  assert.ok(iouPayout, 'IOU payout planned once balance >= payoutThreshold');
  assert.deepEqual(iouPayout.tx.Amount, { currency: 'USD', issuer: USD_ISSUER, value: '0.75' });
});

test('production XahauBridge dual-ledger: omits NetworkID on XRPL txs while keeping NetworkID on Xahau txs', async (t) => {
  const mockXahau = new MockXahau();
  const mockXrpl = new MockXahau();
  mockXahau.fund(A_XAHAU, 60_000_000n);
  mockXahau.fundEvr(A_XAHAU, 25);
  mockXrpl.fund(A_XRPL, 60_000_000n);
  mockXahau.setDexRate('XRP', '4000000000000');

  const submittedXahau = [];
  const submittedXrpl = [];

  function fakeDualEvp() {
    class VoteContext {
      constructor(ctx) { this.ctx = ctx; this.elections = new Map(); }
      election(name) { if (!this.elections.has(name)) this.elections.set(name, { votes: [], waiters: [] }); return this.elections.get(name); }
      feedUnlMessage(sender, msg) { const { e, d } = JSON.parse(msg.toString()); const el = this.election(e); el.votes.push({ sender, data: d }); el.waiters.forEach((w) => w()); }
      async subscribe(name, elector) { return this._collect(this.election(name), elector); }
      async vote(name, votes, elector) { const el = this.election(name); await this.ctx.unl.send(JSON.stringify({ e: name, d: votes[0] })); return this._collect(el, elector); }
      async _collect(el, elector) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, elector.timeout);
          const done = () => { if (el.votes.length >= elector.count) { clearTimeout(timer); resolve(); } };
          el.waiters.push(done);
          done();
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
        this.hpContext = hpContext; this.address = address;
        const isXrpl = address === A_XRPL;
        const ledgerMock = isXrpl ? mockXrpl : mockXahau;
        this.xrplApi = {
          get ledgerIndex() { return ledgerMock.ledgerIndex; },
          getDexRate: async (assetId) => ledgerMock.getDexRate(assetId),
          getTxnInfo: async (hash) => { const v = ledgerMock.validated.find((x) => x.hash === hash); if (!v) throw new Error('txnNotFound'); return { hash, validated: true, meta: { TransactionResult: v.resultCode } }; },
        };
        this.xrplAcc = {
          getInfo: async () => ({ Balance: ledgerMock.balance(address).toString() }),
          getAccountObjects: async ({ type }) => {
            if (type !== 'payment_channel') return [];
            return ledgerMock.accountChannels(address, { both: true }).map((c) => ({
              LedgerEntryType: 'PayChannel', index: c.id, Account: c.account, Destination: c.destination, PublicKey: c.publicKey, Amount: c.amount, Balance: c.balance, SettleDelay: c.settleDelay,
            }));
          },
          getTrustLines: async () => [{ currency: 'EVR', balance: String(ledgerMock.evr(address)) }],
          getAccountTrx: async () => [],
        };
      }
      async init() {}
      async deinit() {}
      getValidatedTransactions() { const m = this.address === A_XRPL ? mockXrpl : mockXahau; return m.validated.map((v) => ({ hash: v.hash, resultCode: v.resultCode })); }
      getPendingTransactions() { const m = this.address === A_XRPL ? mockXrpl : mockXahau; return m.pendingValidation.map((v) => ({ hash: v.hash })); }
      async multiSignAndSubmitTransaction(tx) {
        const isXrpl = this.address === A_XRPL;
        if (isXrpl) {
          submittedXrpl.push(tx);
          if (tx.NetworkID !== undefined) throw new Error('telNETWORK_ID_MAKES_TX_NON_CANONICAL');
          if (tx.SigningPubKey !== '') throw new Error('missing SigningPubKey ""');
          return mockXrpl.submitMultisigned(tx, JSON.stringify(tx));
        }
        submittedXahau.push(tx);
        if (tx.NetworkID !== 21338) throw new Error('Xahau tx missing NetworkID 21338');
        return mockXahau.submitMultisigned(tx, JSON.stringify(tx));
      }
    }
    return { VoteContext, AllVoteElector, HotPocketContext, XrplContext };
  }

  const config = makeConfig({
    masterAddress: A_XAHAU, xrplAddress: A_XRPL, feeBps: 25, fxSpreadBps: 25,
    minExpiryWindowMs: 500, payoutThresholdDrops: '100000', minPayoutDrops: '100000', reserveDrops: '10000000', xrplReserveDrops: '10000000',
  });
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-dual-'));
  const bridge = new XahauBridge({
    masterAddress: A_XAHAU, network: 'testnet', evrIssuer: config.evrIssuer, factsEvery: 1,
    xrpl: { enabled: true, network: 'testnet', masterAddress: A_XRPL },
    assets: assetCatalog(config), baseAsset: 'XAH',
    evp: fakeDualEvp(), cacheDir,
    keyDir: (ctx) => path.join(cacheDir, ctx.publicKey.slice(0, 12)),
  });
  const cluster = new SimCluster({ nodeCount: 3, roundTimeMs: 30, handler: (ctx) => runRound(ctx, { stateDir: ctx.sim.stateDir, config, bridge }) });
  t.after(() => cluster.stop());

  const alice = new SimClient(cluster, edKeys());
  const bob = new SimClient(cluster, edKeys());
  await alice.connect(); await bob.connect();
  const aliceX = H.channelKeys();
  mockXahau.fund(aliceX.address, 20_000_000n);
  const xahCh = mockXahau.createChannel({ account: aliceX.address, destination: A_XAHAU, amount: 10_000_000n, publicKey: aliceX.publicKey });

  await cluster.runRound(); // observe Xahau + XRPL + BFT rates
  await bob.submitContractInput(JSON.stringify({ t: 'settle_to', addr: BOB_ADDR, asset: 'XRP' }));
  await alice.submitContractInput(H.claimInput(xahCh, 4_000_000, aliceX.privateKey, { peer: alice.publicKey }));
  await cluster.runRound();

  const bOut = [];
  bob.on('contract_output', ({ outputs }) => outputs.forEach((o) => bOut.push(JSON.parse(o))));
  const { fulfillment, condition } = H.condition();
  await alice.submitContractInput(H.prepareInput('pay1', { amount: 2_000_000, destination: H.peerAddress(config, bob.publicKey), expiresAt: Date.now() + 20_000, condition }));
  await cluster.runRound();
  const fwd = bOut.find((m) => m.t === 'ilp');
  assert.ok(fwd, 'Bob received converted XRP Prepare');
  await bob.submitContractInput(H.fulfillInput(fwd.id, fulfillment));
  await cluster.runRound(); // submits XRP payout on XRPL without NetworkID!
  mockXrpl.close(); mockXahau.close();
  await cluster.runRound();

  assert.ok(submittedXrpl.length > 0, 'submitted XRP payout to secondary XRPL context');
  assert.equal(submittedXrpl[0].NetworkID, undefined, 'XRPL envelope omitted NetworkID');
  assert.equal(submittedXrpl[0].Account, A_XRPL);
  assert.equal(submittedXrpl[0].Destination, BOB_ADDR);
  assert.ok(mockXrpl.balance(BOB_ADDR) > 490_000n, 'Bob received ~0.4975 XRP on XRPL for 2 XAH');
  assert.equal(cluster.forked, false);
});

test('21-node (3 x 5-of-7) cross-ledger multi-asset STREAM E2E: Alice [XRP] -> A -> B [bridge + 2 Byzantine rate outliers] -> C -> Bob [USD IOU + RFC-39 receipt]', async (t) => {
  const mockXahau = new MockXahau();
  const mockXrpl = new MockXahau();
  mockXahau.setDexRate('XRP', '4000000000000');
  mockXrpl.setDexRate('XRP', '4000000000000');
  mockXahau.setDexRate('USD', '2000000000000');

  const usdCatalog = {
    USD: { code: 'USD', scale: 6, ledger: 'xahau', currency: 'USD', issuer: USD_ISSUER, payoutThreshold: '100000', minPayout: '50000', reserve: '0' },
  };
  const bridgeJitter = (nodeIdx, assetId, baseRate) => {
    if (assetId !== 'XRP') return baseRate;
    const base = BigInt(baseRate);
    if (nodeIdx === 5) return (base * 100n).toString(10);
    if (nodeIdx === 6) return (base / 100n).toString(10);
    return baseRate;
  };

  const A = createSimConnector({
    nodeCount: 7, roundTimeMs: 40, mock: mockXahau, mockXrpl, masterAddress: A_XAHAU, xrplAddress: A_XRPL, startLcl: 1000,
    config: { assetCode: 'XRP', assetScale: 6, preferClusterLedger: 'xrpl', feeBps: 25, fxSpreadBps: 25, maxClusterPeers: 1, maxRouteHops: 4, minQuorum: 5, enforceQuorumTrust: true, outChannelDrops: '10000000', neighbourBalanceCapDrops: '2000000', minExpiryWindowMs: 1000, clusterHopWindowMs: 4000 },
  });
  const B = createSimConnector({
    nodeCount: 7, roundTimeMs: 40, mock: mockXahau, mockXrpl, masterAddress: B_XAHAU, xrplAddress: B_XRPL, startLcl: 2000,
    rateJitterFn: bridgeJitter,
    config: { assetCode: 'XAH', assetScale: 6, feeBps: 25, fxSpreadBps: 25, maxClusterPeers: 2, maxRouteHops: 4, minQuorum: 5, enforceQuorumTrust: true, outChannelDrops: '20000000', neighbourBalanceCapDrops: '5000000', minExpiryWindowMs: 1000, clusterHopWindowMs: 4000 },
  });
  const C = createSimConnector({
    nodeCount: 7, roundTimeMs: 40, mock: mockXahau, masterAddress: C_XAHAU, startLcl: 3000,
    config: { assetCode: 'XAH', assetScale: 6, assets: usdCatalog, feeBps: 25, fxSpreadBps: 25, maxClusterPeers: 1, maxRouteHops: 4, minQuorum: 5, enforceQuorumTrust: true, payoutThresholdDrops: '100000', minPayoutDrops: '50000', outChannelDrops: '10000000', neighbourBalanceCapDrops: '2000000', minExpiryWindowMs: 1000, clusterHopWindowMs: 4000 },
  });
  mockXahau.fundIou(C_XAHAU, 'USD', USD_ISSUER, '200');

  const alice = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://a'], createClient: async ({ keys }) => new SimClient(A.cluster, keys) });
  const bob = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://c'], createClient: async ({ keys }) => new SimClient(C.cluster, keys) });
  t.after(async () => {
    await alice.disconnect().catch(() => {});
    await bob.disconnect().catch(() => {});
    await A.cluster.stop(); await B.cluster.stop(); await C.cluster.stop();
  });

  A.cluster.start(); B.cluster.start(); C.cluster.start();
  await alice.connect(); await bob.connect();
  await waitFor(A.cluster, () => mockXahau.accountInfo(A_XAHAU)?.domain && mockXahau.accountInfo(B_XAHAU)?.domain && mockXahau.accountInfo(C_XAHAU)?.domain, 40);

  // Verify 5-of-7 FROST + trusted quorums on A and C.
  const infoA = await alice.getInfo();
  const infoC = await bob.getInfo();
  assert.equal(infoA.thresholdKey.threshold, 5);
  assert.equal(infoA.thresholdKey.nodes, 7);
  assert.equal(infoA.quorum.trusted, true);
  assert.equal(infoC.thresholdKey.threshold, 5);
  assert.equal(infoC.quorum.trusted, true);

  await bob.setPayoutAddress(BOB_ADDR, null, { asset: 'USD' });
  const aliceChKeys = H.channelKeys();
  mockXrpl.fund(aliceChKeys.address, 25_000_000n);
  const aliceXrplCh = mockXrpl.createChannel({ account: aliceChKeys.address, destination: A_XRPL, amount: 15_000_000n, publicKey: aliceChKeys.publicKey });
  await sleepRounds(A.cluster, 2);
  assert.equal((await alice.sendClaim({ channel: aliceXrplCh, amount: '5000000', privateKey: aliceChKeys.privateKey })).ok, true);

  // Establish A --XRPL--> B --Xahau--> C without any direct A <-> C channel.
  const probeB = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://b'], createClient: async ({ keys }) => new SimClient(B.cluster, keys) });
  await probeB.connect();
  const pBKeys = H.channelKeys();
  mockXahau.fund(pBKeys.address, 5_000_000n);
  const pBCh = mockXahau.createChannel({ account: pBKeys.address, destination: B_XAHAU, amount: 2_000_000n, publicKey: pBKeys.publicKey });
  await sleepRounds(B.cluster, 2);
  assert.equal((await probeB.sendClaim({ channel: pBCh, amount: '500000', privateKey: pBKeys.privateKey })).ok, true);

  const fireProbe = async (plugin, dest) => {
    const pkt = IlpPacket.serializeIlpPrepare({ amount: '10000', destination: dest, expiresAt: new Date(Date.now() + 30_000), executionCondition: crypto.randomBytes(32), data: Buffer.alloc(0) });
    await plugin.sendData(pkt);
  };
  for (let i = 0; i < 15; i++) {
    await fireProbe(probeB, `g.everlink.${C_XAHAU}.${bob.publicKey}.probe`);
    await fireProbe(alice, `g.everlink.${B_XAHAU}.${probeB.publicKey}.probe`);
    const route = (await alice.getInfo()).peering.routes.find((r) => r.target === C_XAHAU && r.funded);
    if (route) break;
    await sleepRounds(A.cluster, 2);
  }
  await probeB.disconnect();
  assert.ok((await alice.getInfo()).peering.routes.some((r) => r.target === C_XAHAU && r.funded), 'A verified multi-hop route to C');

  // Stream 1.000000 XRP -> Bob USD IOU with RFC-39 STREAM receipt enabled.
  const receiptNonce = crypto.randomBytes(16);
  const receiptSecret = crypto.randomBytes(32);
  const server = await createServer({ plugin: bob });
  let bobReceived = 0n;
  server.on('connection', (conn) => conn.on('stream', (stream) => {
    stream.setReceiveMax(100_000_000);
    stream.on('money', (amt) => { bobReceived += BigInt(amt); });
  }));
  const { destinationAccount, sharedSecret } = server.generateAddressAndSecret({ receiptNonce, receiptSecret });
  const conn = await createConnection({ plugin: alice, destinationAccount, sharedSecret, slippage: 0.05 });
  const stream = conn.createStream();
  await stream.sendTotal(1_000_000);
  const receipt = stream.receipt;
  await conn.end();
  await server.close();

  await waitFor(C.cluster, () => mockXahau.iouUnits(BOB_ADDR, 'USD', USD_ISSUER, 6) >= bobReceived && bobReceived > 0n, 40);
  const verified = verifyStreamReceipt({ receipt, secret: receiptSecret });
  assert.equal(verified.valid, true);
  assert.equal(BigInt(verified.totalReceived), bobReceived);
  assert.ok(bobReceived > 1_900_000n && bobReceived < 2_000_000n, `expected ~1.975 USD for 1 XRP, got ${bobReceived}`);
  assert.equal(mockXahau.iouUnits(BOB_ADDR, 'USD', USD_ISSUER, 6), bobReceived);
  assert.equal(A.cluster.forked, false);
  assert.equal(B.cluster.forked, false);
  assert.equal(C.cluster.forked, false);
});

test('reduceLedgerFacts agrees across 5-of-7 1-ledger jitter, tolerates lease cache skew, and resists 2 Byzantine liars', () => {
  const unl = ['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7'];
  const baseFact = {
    masterBalance: '7782714',
    evrBalance: '0.1198',
    channels: [],
    channelsComplete: true,
    validatedTxs: [],
    failedTxs: [],
    reconciled: [],
    quorum: { trusted: true, signerCount: 7, signerQuorum: 5, maxOperatorWeight: 1, uniqueHosts: 7, uniqueOperators: 7, issues: [] },
    ownDomain: 'everlink:EDAA;a:1',
    endpoints: ['a:1'],
    thresholdKey: { pub: 'ED' + 'AA'.repeat(32), epoch: 1, members: unl, threshold: 5 },
    lease: { deadlineMs: 1800000000000, quorum: 5, signers: 7, aligned: false },
    leaseNote: null,
    clock: null,
  };

  // 1. 7/7 honest nodes split 4-vs-3 across adjacent 3s Xahau ledgers (27891715 vs 27891716)
  //    and 1 node has an already-aligned cached Evernode clock -> still agrees 7/7 on core state!
  const jitterVotes = unl.map((sender, idx) => ({
    sender,
    data: {
      ...baseFact,
      ledgerIndex: idx < 4 ? 27891715 : 27891716,
      ...(idx === 0 ? { clock: { momentSec: 3600, baseIdx: 1234 }, lease: { ...baseFact.lease, aligned: true } } : {}),
    },
  }));
  const agreed1 = reduceLedgerFacts(jitterVotes, 7, 5, unl);
  assert.ok(agreed1, 'should reach 5-of-7 quorum despite 4-vs-3 adjacent ledgerIndex split');
  assert.equal(agreed1.masterBalance, '7782714');
  assert.equal(agreed1.ledgerIndex, 27891715);
  assert.equal(agreed1.lease.aligned, false);
  assert.equal(agreed1.thresholdKey.pub, baseFact.thresholdKey.pub);

  // 2. 5 honest nodes (27891715..27891716) + 2 Byzantine liars (fake balance & ledgerIndex 999999999)
  const byzVotes = [
    { sender: 'n1', data: { ...baseFact, ledgerIndex: 27891715 } },
    { sender: 'n2', data: { ...baseFact, ledgerIndex: 27891715 } },
    { sender: 'n3', data: { ...baseFact, ledgerIndex: 27891715 } },
    { sender: 'n4', data: { ...baseFact, ledgerIndex: 27891716 } },
    { sender: 'n5', data: { ...baseFact, ledgerIndex: 27891716 } },
    { sender: 'n6', data: { ...baseFact, masterBalance: '99999999999', ledgerIndex: 999999999 } },
    { sender: 'n7', data: { ...baseFact, masterBalance: '99999999999', ledgerIndex: 999999999 } },
  ];
  const agreed2 = reduceLedgerFacts(byzVotes, 7, 5, unl);
  assert.ok(agreed2);
  assert.equal(agreed2.masterBalance, '7782714');
  assert.ok(agreed2.ledgerIndex >= 27891715 && agreed2.ledgerIndex <= 27891716);

  // Even if the 2 Byzantine nodes match core state and only lie about ledgerIndex, lower-median stays honest
  const byzHeightVotes = [
    ...byzVotes.slice(0, 5),
    { sender: 'n6', data: { ...baseFact, ledgerIndex: 999999999 } },
    { sender: 'n7', data: { ...baseFact, ledgerIndex: 999999999 } },
  ];
  const agreed2b = reduceLedgerFacts(byzHeightVotes, 7, 5, unl);
  assert.ok(agreed2b);
  assert.ok(agreed2b.ledgerIndex >= 27891715 && agreed2b.ledgerIndex <= 27891716);

  // 3. Core balance split 4-vs-3 (< 5 quorum) MUST return null
  const splitCoreVotes = unl.map((sender, idx) => ({
    sender,
    data: { ...baseFact, ledgerIndex: 27891715, masterBalance: idx < 4 ? '7782714' : '7782715' },
  }));
  assert.equal(reduceLedgerFacts(splitCoreVotes, 7, 5, unl), null);
});

test('isUnlBootstrapPending gates observe during UNL < 66% bootstrap ladder and releases at 67%', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-bootgate-'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const unl7 = Array.from({ length: 7 }, (_, i) => ({ publicKey: `ed${String(i).padStart(64, '0')}` }));
  const ctx7 = { unl: { list: () => unl7 } };
  const ctx1 = { unl: { list: () => [unl7[0]] } };
  const cfg5 = { minQuorum: 5 };

  // Without patch.cfg (simulator mode): false when unl >= minQuorum, true when unl < minQuorum
  assert.equal(isUnlBootstrapPending(ctx7, stateDir, {}, cfg5), false);
  assert.equal(isUnlBootstrapPending(ctx1, stateDir, {}, cfg5), true);
  assert.equal(isUnlBootstrapPending(ctx7, stateDir, { unlLadder: { finalThreshold: 67 } }, cfg5), true);

  // With patch.cfg (Sashimono mode): true at 20% and 55%, false once locked at 67%
  const patchPath = path.join(tmp, 'patch.cfg');
  fs.writeFileSync(patchPath, JSON.stringify({ unl: unl7.map((u) => u.publicKey), consensus: { threshold: 20 } }));
  assert.equal(isUnlBootstrapPending(ctx7, stateDir, {}, cfg5), true);
  fs.writeFileSync(patchPath, JSON.stringify({ unl: unl7.map((u) => u.publicKey), consensus: { threshold: 55 } }));
  assert.equal(isUnlBootstrapPending(ctx7, stateDir, {}, cfg5), true);
  fs.writeFileSync(patchPath, JSON.stringify({ unl: unl7.map((u) => u.publicKey), consensus: { threshold: 67 } }));
  assert.equal(isUnlBootstrapPending(ctx7, stateDir, {}, cfg5), false);

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('formatEvrLeaseProduct eliminates IEEE-754 dust in Evernode EVR lease extensions', () => {
  assert.equal(formatEvrLeaseProduct(0.00001, 24), '0.00024');
  assert.equal(formatEvrLeaseProduct(0.00007, 24), '0.00168');
  assert.equal(formatEvrLeaseProduct(0.000001, 24), '0.000024');
  assert.equal(formatEvrLeaseProduct('0.0001', 6), '0.0006');
  assert.throws(() => formatEvrLeaseProduct(0, 24));
  assert.throws(() => formatEvrLeaseProduct(-0.001, 24));
});

test('HotPocketPlugin ignores late non-Prepare ILP outputs instead of feeding them to dataHandler', async () => {
  const { EventEmitter } = require('events');
  const fakeClient = new EventEmitter();
  const submitted = [];
  fakeClient.connect = async () => true;
  fakeClient.close = async () => {};
  fakeClient.submitContractInput = async (text) => {
    submitted.push(text);
    return { submissionStatus: Promise.resolve({ status: 'accepted' }) };
  };

  const plugin = new HotPocketPlugin({
    servers: ['wss://fake:26201'],
    keys: edKeys(),
    createClient: async () => fakeClient,
  });
  let handlerCalls = 0;
  plugin.registerDataHandler(async () => {
    handlerCalls += 1;
    return IlpPacket.serializeIlpReject({ code: 'F00', triggeredBy: 'test', message: 'unexpected', data: Buffer.alloc(0) });
  });
  await plugin.connect();

  const lateFulfill = IlpPacket.serializeIlpFulfill({ fulfillment: Buffer.alloc(32, 7), data: Buffer.alloc(0) });
  const lateReject = IlpPacket.serializeIlpReject({ code: 'R00', triggeredBy: 'g.everlink.test', message: 'late', data: Buffer.alloc(0) });
  fakeClient.emit('contract_output', {
    outputs: [
      { t: 'ilp', id: 'orphan-fulfill-id', p: lateFulfill.toString('base64') },
      { t: 'ilp', id: 'orphan-reject-id', p: lateReject.toString('base64') },
    ],
  });
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(handlerCalls, 0);
  assert.equal(submitted.length, 0);
  await plugin.disconnect();
});

test('HotPocketPlugin with requiredConnectionCount > 1 deduplicates outputs by ledgerSeqNo and unwraps array reads', async () => {
  const { EventEmitter } = require('events');
  const fakeClient = new EventEmitter();
  fakeClient.connect = async () => true;
  fakeClient.close = async () => {};
  fakeClient.submitContractInput = async () => ({ submissionStatus: Promise.resolve({ status: 'accepted' }) });
  fakeClient.submitContractReadRequest = async () => [null, { t: 'info', rounds: 42 }, { t: 'info', rounds: 42 }];

  const plugin = new HotPocketPlugin({
    servers: ['wss://n1:26201', 'wss://n2:26201', 'wss://n3:26201'],
    keys: edKeys(),
    requiredConnectionCount: 3,
    createClient: async () => fakeClient,
  });
  let handlerCalls = 0;
  plugin.registerDataHandler(async () => {
    handlerCalls += 1;
    return IlpPacket.serializeIlpFulfill({ fulfillment: Buffer.alloc(32, 3), data: Buffer.alloc(0) });
  });
  await plugin.connect();

  const info = await plugin.getInfo();
  assert.equal(info.rounds, 42);

  const prep = IlpPacket.serializeIlpPrepare({
    amount: '100',
    destination: 'g.everlink.test.peer',
    expiresAt: new Date(Date.now() + 30_000),
    executionCondition: crypto.createHash('sha256').update(Buffer.alloc(32, 3)).digest(),
    data: Buffer.alloc(0),
  });
  const payload = { ledgerSeqNo: 777, outputs: [{ t: 'ilp', id: 'n1', p: prep.toString('base64') }] };
  // Simulate 3 connected cluster nodes delivering identical contract_output for ledger 777
  fakeClient.emit('contract_output', payload);
  fakeClient.emit('contract_output', payload);
  fakeClient.emit('contract_output', payload);
  await new Promise((r) => setTimeout(r, 50));

  assert.equal(handlerCalls, 1);
  await plugin.disconnect();
});

test('Two-Books reconciliation: neighbour lagging head.held during 1-round expiry skew is not falsely written down', () => {
  const kp = require('ripple-keypairs');
  const bPair = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ed25519' }));
  const { clusterPeerKey } = require('../contract/src/core/connector');
  const bKey = clusterPeerKey(bPair.publicKey);
  const KEY = { pub: `ED${'AB'.repeat(32)}`, epoch: 1, members: ['ed1', 'ed2', 'ed3', 'ed4', 'ed5', 'ed6', 'ed7'], threshold: 5 };
  const CH = 'D'.repeat(64);
  const cfg = makeConfig({
    masterAddress: A_XAHAU,
    feeBps: 25,
    minExpiryWindowMs: 8000,
    clusterHopWindowMs: 12000,
    maxHoldMs: 120000,
    outChannelDrops: '1500000',
    neighbourBalanceCapDrops: '250000',
    reserveDrops: '5000000',
    minQuorum: 5,
    enforceQuorumTrust: false,
  });
  const s = initialState();
  const baseFacts = {
    ledgerIndex: 100,
    masterBalance: '10000000',
    evrBalance: '1',
    channelsComplete: true,
    thresholdKey: KEY,
    endpoints: ['wss://a:26201'],
    channels: [{ id: CH, account: A_XAHAU, destination: B_XAHAU, destinationTag: null, publicKey: KEY.pub, amount: '1500000', balance: '0', settleDelay: 3600, expiration: null }],
  };
  const signHead = (head) => ({
    ...head,
    sig: kp.sign(coreClaims.mailboxHeadData(B_XAHAU, A_XAHAU, head).toString('hex').toUpperCase(), bPair.privateKey),
  });
  const signEntry = (seq, m) => ({
    seq,
    m,
    sig: kp.sign(coreClaims.mailboxEntryData(B_XAHAU, A_XAHAU, seq, m).toString('hex').toUpperCase(), bPair.privateKey),
  });
  const signAll = (rc) => rc.applyIntentResults(
    rc.intents.filter((i) => i.kind === 'sign').map((i) => ({ id: i.id, ok: true, sigs: { env: 'ab'.repeat(64), claim: i.messages.length > 1 ? 'cd'.repeat(64) : null } })),
  );

  // Round 1: learn Cluster B's Domain and establish presence
  let rc = processRound(s, cfg, {
    timestamp: T0,
    lclSeqNo: 1,
    connected: new Set([H.PEER_A]),
    inputs: [],
    facts: { ...baseFacts, domains: { [B_XAHAU]: `everlink:${bPair.publicKey};wss://b:26201` }, mailboxes: { [B_XAHAU]: { head: signHead({ round: 1, acked: 0, seq: 0, balance: '0', held: '0' }), entries: [] } } },
  });
  signAll(rc);

  // Simulate state right after Cluster A swept an expired 240,000-drop packet locally:
  // Cluster A already refunded at.held -> at.balance (240000), while Cluster B's latest signed head
  // still holds those 240,000 drops in flight (balance='0', held='240000').
  const c = s.peers[bKey].cluster;
  s.outChannels[CH].claimed = '240000';
  c.acked[CH] = '240000';
  c.at.claimed = '240000';
  c.at.balance = '240000';
  c.at.held = '0';

  // Round 2: B's head reports balance='0', held='240000' (1-round expiry skew) -> MUST NOT write down!
  rc = processRound(s, cfg, {
    timestamp: T0 + 10_000,
    lclSeqNo: 2,
    connected: new Set([H.PEER_A]),
    inputs: [],
    facts: { ...baseFacts, mailboxes: { [B_XAHAU]: { head: signHead({ round: 2, acked: 0, seq: 0, balance: '0', held: '240000' }), entries: [] } } },
  });
  signAll(rc);
  assert.equal(c.at.writtenDown || '0', '0');
  assert.equal(c.mismatch || null, null);
  assert.equal(c.at.balance, '240000');

  // Round 3: B then reports balance='0', held='0' (funds actually disappeared/stolen!) -> MUST write down immediately!
  rc = processRound(s, cfg, {
    timestamp: T0 + 20_000,
    lclSeqNo: 3,
    connected: new Set([H.PEER_A]),
    inputs: [],
    facts: { ...baseFacts, mailboxes: { [B_XAHAU]: { head: signHead({ round: 3, acked: 0, seq: 1, balance: '0', held: '0' }), entries: [signEntry(1, { t: 'ack' })] } } },
  });
  signAll(rc);
  assert.equal(c.at.writtenDown, '240000');
  assert.equal(c.at.balance, '0');
});
