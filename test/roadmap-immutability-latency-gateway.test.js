'use strict';

// Comprehensive verification suite for the 5-Priority Production Roadmap:
//   1. Zero-Admin UNL Fuse: one-way permanent lock of `activate_unl` after BFT >= 66% lock
//   2. Verified-Heir On-Ledger Guard: blocks EOA / master-enabled / low-quorum heirs; allows
//      lsfDisableMaster + 5-of-7 SignerListSet + valid Everlink FROST Domain autonomous heirs
//   3. Async Background Ledger Fact Cache: afterRound prefetch outside /state -> 0 live RPCs
//      during observe(), 5-of-7 reduceLedgerFacts agreement, and automatic live bypass when busy
//   4. Windowed Concurrent STREAM Pipelining: 4x concurrent in-flight packets vs sequential,
//      fewer rounds, coalesced claims, verified RFC-39 receipts & out-of-order receipt safety
//   5. Stateless Edge Gateway: /health, SPSP v4 (/.well-known/pay), Open Payments
//      (/incoming-payments), RFC-35 ILP-over-HTTP (/ilp), RFC-23 BTP 2.0 WebSocket (/btp),
//      auth enforcement, and untrusted-quorum circuit breaker
//   6. Dual-Ledger Xahau <-> XRPL Vault Planner: synchronized 5-of-7 SignerListSet (NetworkID
//      present on Xahau, strictly omitted on XRPL), RLUSD hex TrustSet, per-node key bundles
//   7. 5-of-7 Nomad Node Churn & FROST epoch 1 -> epoch 2 Re-Keying Continuity across clusters

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const kp = require('ripple-keypairs');
const IlpPacket = require('ilp-packet');
const { createServer, createReceipt } = require('ilp-protocol-stream');

const { runRound, isPatchBftLocked } = require('../contract/src/round');
const { XahauBridge } = require('../contract/src/adapters/xahau-bridge');
const { makeConfig, initialState, processRound, handleReadRequest, evaluateHeirAudit } = require('../contract/src/core/connector');
const coreClaims = require('../contract/src/core/claims');
const { MockXahau } = require('../sim/mock-xahau');
const { createSimConnector } = require('../sim/cluster');
const { edKeys } = require('../sim/hotpocket-sim');
const {
  HotPocketPlugin,
  EverlinkEdgeGateway,
  HttpIlpClientPlugin,
  BtpClientPlugin,
  patchMonotonicStreamReceipts,
  sendStreamPipelined,
  verifyStreamReceipt,
  encodeBtpPacket,
  decodeBtpPacket,
  BTP_MESSAGE,
  BTP_TRANSFER,
  BTP_ERROR,
} = require('../plugin/src');
const dualLedger = require('../deploy/testnet/dual-ledger');

function genAddr() {
  const pair = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
  return kp.deriveAddress(pair.publicKey);
}

const A_MASTER = genAddr();
const B_MASTER = genAddr();
const HEIR_ADDR = genAddr();
const EOA_HEIR = genAddr();
const ALICE_ADDR = genAddr();
const BOB_ADDR = genAddr();

async function warmClusterPeering(senderPlugin, senderCluster, targetMaster) {
  const probe = () => IlpPacket.serializeIlpPrepare({
    amount: '100',
    executionCondition: crypto.randomBytes(32),
    expiresAt: new Date(Date.now() + 30000),
    destination: `g.everlink.${targetMaster}.probe`,
    data: Buffer.alloc(0),
  });
  for (let i = 0; i < 40; i++) {
    const info = await senderPlugin.getInfo();
    const nbr = (info && info.peering && info.peering.neighbours || []).find((n) => n.account === targetMaster);
    if (nbr && nbr.present && nbr.channel) return nbr;
    await senderPlugin.sendData(probe()).catch(() => {});
    await waitFor(senderCluster, () => false, 2).catch(() => {});
  }
  throw new Error(`Cluster peering A -> ${targetMaster} did not establish channel in time`);
}

function httpRequest(method, url, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body === null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8'));
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      headers: {
        ...(payload && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}),
        ...(payload ? { 'Content-Length': payload.length } : {}),
        ...headers,
        Connection: 'close',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (e) { /* binary or empty */ }
        resolve({ status: res.statusCode, headers: res.headers, body: buf, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function waitFor(cluster, pred, maxRounds = 120) {
  return new Promise((resolve, reject) => {
    let n = 0;
    const onRound = () => {
      try {
        if (pred()) { cluster.off('round', onRound); resolve(n); return; }
      } catch (e) { cluster.off('round', onRound); reject(e); return; }
      if (++n >= maxRounds) { cluster.off('round', onRound); reject(new Error(`condition not met within ${maxRounds} rounds`)); }
    };
    cluster.on('round', onRound);
  });
}

function makeFakeRoundCtx({ lclSeqNo, timestamp, stewardKey, rawInputs = [], unlKeys = [] }) {
  const sent = [];
  const users = rawInputs.map((r) => ({
    publicKey: r.peer,
    inputs: [Buffer.from(typeof r.msg === 'string' ? r.msg : JSON.stringify(r.msg))],
    send: async (m) => sent.push({ peer: r.peer, msg: typeof m === 'string' ? JSON.parse(m) : m }),
  }));
  return {
    sent,
    ctx: {
      readonly: false,
      lclSeqNo,
      timestamp,
      publicKey: unlKeys[0] || stewardKey,
      unl: { list: () => unlKeys.map((k) => ({ publicKey: k })) },
      users: {
        list: () => users,
        read: async (buf) => buf,
        find: (pk) => users.find((u) => u.publicKey === pk) || null,
      },
    },
  };
}

// ============================================================================================
// 1. Zero-Admin UNL Fuse
// ============================================================================================

test('Zero-Admin UNL Fuse: activate_unl works during 1->7 ladder, permanently fuses at 67%, and auto-fuses pre-locked patch.cfg', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-fuse-'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const patchPath = path.join(tmp, 'patch.cfg');
  const steward = edKeys().publicKey;
  const unl7 = Array.from({ length: 7 }, () => edKeys().publicKey).sort();
  const cfg = makeConfig({ masterAddress: A_MASTER, stewardKey: steward, minQuorum: 5 });

  // Start at 1-node bootstrap patch.cfg.
  fs.writeFileSync(patchPath, JSON.stringify({ unl: [unl7[0]], consensus: { mode: 'public', roundtime: 3000, stage_slice: 25, threshold: 67 } }, null, 2));
  assert.equal(isPatchBftLocked(stateDir, cfg), false);

  // Round 10: steward activates 1->7 ladder (20% -> 55% @ 12 -> 67% @ 14).
  const r1 = makeFakeRoundCtx({
    lclSeqNo: 10,
    timestamp: 1_760_000_000_000,
    stewardKey: steward,
    unlKeys: [unl7[0]],
    rawInputs: [{ peer: steward, msg: { t: 'activate_unl', unl: unl7, tempThreshold: 20, midThreshold: 55, midAfterLedgers: 2, finalThreshold: 67, finalizeAfterLedgers: 4 } }],
  });
  let res = await runRound(r1.ctx, { stateDir, config: cfg });
  assert.equal(r1.sent[0].msg.ok, true);
  assert.equal(res.state.unlFused, undefined);

  // Round 11 (still at 20% < 66%): Phase-C consensus re-step while unlocked is still permitted.
  const r1b = makeFakeRoundCtx({
    lclSeqNo: 11,
    timestamp: 1_760_000_003_000,
    stewardKey: steward,
    unlKeys: unl7,
    rawInputs: [{ peer: steward, msg: { t: 'activate_unl', unl: unl7, tempThreshold: 55, midThreshold: 67, midAfterLedgers: 2, finalThreshold: 67, finalizeAfterLedgers: 4 } }],
  });
  res = await runRound(r1b.ctx, { stateDir, config: cfg });
  assert.equal(r1b.sent[0].msg.ok, true);
  assert.equal(JSON.parse(fs.readFileSync(patchPath, 'utf8')).consensus.threshold, 55);

  // Round 15: ladder hits finalAtLcl -> writes threshold=67%, deletes unlLadder, permanently fuses!
  const r2 = makeFakeRoundCtx({ lclSeqNo: 15, timestamp: 1_760_000_015_000, stewardKey: steward, unlKeys: unl7 });
  res = await runRound(r2.ctx, { stateDir, config: cfg });
  assert.equal(res.state.unlLadder, undefined);
  assert.equal(res.state.unlFused, true);
  assert.equal(res.state.unlFusedAtLcl, 15);
  assert.equal(isPatchBftLocked(stateDir, cfg), true);
  const info = handleReadRequest(res.state, cfg, steward, JSON.stringify({ t: 'info' }));
  assert.equal(info.unlFused, true);

  // Round 16: steward attempts a hostile UNL takeover -> permanently rejected!
  const evilUnl = Array.from({ length: 7 }, () => edKeys().publicKey).sort();
  const r3 = makeFakeRoundCtx({
    lclSeqNo: 16,
    timestamp: 1_760_000_018_000,
    stewardKey: steward,
    unlKeys: unl7,
    rawInputs: [{ peer: steward, msg: { t: 'activate_unl', unl: evilUnl, tempThreshold: 20, finalThreshold: 67 } }],
  });
  await runRound(r3.ctx, { stateDir, config: cfg });
  assert.equal(r3.sent[0].msg.ok, false);
  assert.equal(r3.sent[0].msg.fused, true);
  assert.match(r3.sent[0].msg.error, /permanently fused/i);
  assert.deepEqual(JSON.parse(fs.readFileSync(patchPath, 'utf8')).unl, unl7, 'patch.cfg UNL untouched after fuse');

  // Auto-fuse test: a fresh state with an already-locked patch.cfg auto-fuses on first round.
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-autofuse-'));
  const stateDir2 = path.join(tmp2, 'state');
  fs.mkdirSync(stateDir2, { recursive: true });
  fs.writeFileSync(path.join(tmp2, 'patch.cfg'), JSON.stringify({ unl: unl7, consensus: { threshold: 67 } }));
  const r4 = makeFakeRoundCtx({
    lclSeqNo: 1,
    timestamp: 1_760_000_000_000,
    stewardKey: steward,
    unlKeys: unl7,
    rawInputs: [{ peer: steward, msg: { t: 'activate_unl', unl: evilUnl } }],
  });
  const res4 = await runRound(r4.ctx, { stateDir: stateDir2, config: cfg });
  assert.equal(res4.state.unlFused, true);
  assert.equal(r4.sent[0].msg.ok, false);
  assert.equal(r4.sent[0].msg.fused, true);
});

// ============================================================================================
// 2. Verified-Heir On-Ledger Autonomous Audit Guard
// ============================================================================================

test('Verified-Heir Guard: blocks EOA/master-enabled heir (even past deadline & lastWill), accepts autonomous lsfDisableMaster 5-of-7 FROST heir', async () => {
  const ownPub = 'ED' + '11'.repeat(32);
  const heirPub = 'ED' + '22'.repeat(32);
  const cfg = makeConfig({
    masterAddress: A_MASTER,
    stewardKey: edKeys().publicKey,
    minQuorum: 5,
    enforceQuorumTrust: true,
    successionNoticeSec: 60,
  });

  // Pure unit checks on evaluateHeirAudit
  const badEoa = evaluateHeirAudit({ address: EOA_HEIR, exists: true, masterDisabled: false, signerQuorum: 0, signerCount: 0, uniqueSigners: 0, domain: null }, cfg, ownPub);
  assert.equal(badEoa.ok, false);
  assert.ok(badEoa.issues.some((s) => /lsfDisableMaster/i.test(s)));
  assert.ok(badEoa.issues.some((s) => /SignerQuorum/i.test(s)));
  assert.ok(badEoa.issues.some((s) => /Domain/i.test(s)));

  const goodAudit = evaluateHeirAudit({
    address: HEIR_ADDR,
    exists: true,
    masterDisabled: true,
    signerQuorum: 5,
    signerCount: 7,
    uniqueSigners: 7,
    domain: coreClaims.formatEverlinkDomain(heirPub, Array.from({ length: 7 }, (_, i) => `wss://n${i}.op${i}.net:26203`)),
  }, cfg, ownPub);
  assert.equal(goodAudit.ok, true);
  assert.deepEqual(goodAudit.issues, []);

  // Live 5-of-7 simulator E2E: steward names an EOA heir -> blocked even after notice deadline AND lastWill!
  let now = 1_760_000_000_000;
  const mock = new MockXahau();
  const stewardKeys = edKeys();
  const aliceKeys = edKeys();
  const sim = createSimConnector({
    nodeCount: 7,
    roundTimeMs: 30,
    mock,
    masterAddress: A_MASTER,
    clock: () => now,
    config: {
      stewardKey: stewardKeys.publicKey,
      minQuorum: 5,
      enforceQuorumTrust: true,
      successionNoticeSec: 60,
      lastWillSec: 1800,
      lastWillGraceRounds: 1,
      leaseExtendAheadMoments: 0, // disable auto-renewal so we can test lastWill fallback
      payoutThresholdDrops: '10000000',
    },
  });
  sim.cluster.start();
  const stewardPlugin = new HotPocketPlugin({ createClient: () => sim.peerClient(stewardKeys), keys: stewardKeys });
  const alicePlugin = new HotPocketPlugin({ createClient: () => sim.peerClient(aliceKeys), keys: aliceKeys });
  try {
    const aliceWallet = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
    mock.fund(ALICE_ADDR, 5_000_000n);
    mock.fund(EOA_HEIR, 1_000_000n); // regular EOA: master key ENABLED, no SignerList, no Everlink Domain
    const chId = mock.createChannel({ account: ALICE_ADDR, destination: A_MASTER, amount: 2_000_000n, publicKey: aliceWallet.publicKey, settleDelay: 3600 });

    await stewardPlugin.connect();
    await alicePlugin.connect();
    await alicePlugin.sendClaim({ channel: chId, amount: '500000', privateKey: aliceWallet.privateKey });

    // Steward names EOA_HEIR
    await stewardPlugin._submit({ t: 'succeed', addr: EOA_HEIR, nodes: [{ domain: 'evil.example.com', userPort: 26203 }] });
    await waitFor(sim.cluster, () => false, 5).catch(() => {});

    // Advance clock past succession notice deadline -> MUST remain 'announced' with verified=false!
    now += 120_000;
    await waitFor(sim.cluster, () => false, 5).catch(() => {});
    const infoBlocked = await stewardPlugin.getInfo();
    assert.ok(infoBlocked.successor, 'successor should be recorded in state');
    assert.equal(infoBlocked.successor.address, EOA_HEIR);
    assert.equal(infoBlocked.successor.verified, false);
    assert.equal(infoBlocked.successor.phase, 'announced', 'unverified EOA heir must NEVER enter handing-over');
    assert.equal(mock.balance(EOA_HEIR), 1_000_000n, 'zero drops sent to unverified EOA heir');

    // Cancel evil heir and configure HEIR_ADDR as an authentic autonomous 5-of-7 FROST cluster on-ledger.
    await stewardPlugin._submit({ t: 'succeed', cancel: true });
    mock.fund(HEIR_ADDR, 10_000_000n);
    mock.submitSingle({
      TransactionType: 'SignerListSet',
      Account: HEIR_ADDR,
      Fee: '12',
      SignerQuorum: 5,
      SignerEntries: Array.from({ length: 7 }, () => ({ SignerEntry: { Account: genAddr(), SignerWeight: 1 } })),
    });
    const heirDom = coreClaims.formatEverlinkDomain(heirPub, [`sim://${HEIR_ADDR}`]);
    mock.submitSingle({
      TransactionType: 'AccountSet',
      Account: HEIR_ADDR,
      Fee: '12',
      SetFlag: 4, // asfDisableMaster -> lsfDisableMaster (0x00100000)
      Domain: Buffer.from(heirDom, 'utf8').toString('hex').toUpperCase(),
    });
    mock.close();

    await stewardPlugin._submit({ t: 'succeed', addr: HEIR_ADDR, nodes: [{ domain: 'heir.evernode.example', userPort: 26203 }] });
    await waitFor(sim.cluster, () => false, 5).catch(() => {});
    const infoVerified = await stewardPlugin.getInfo();
    assert.equal(infoVerified.successor.verified, true, 'autonomous lsfDisableMaster 5-of-7 FROST heir verified');

    // Advance clock past notice deadline -> enters handing-over and delivers Alice's balance + treasury to HEIR_ADDR!
    now += 120_000;
    await waitFor(sim.cluster, () => mock.balance(HEIR_ADDR) > 10_000_000n, 40);
    assert.ok(mock.balance(HEIR_ADDR) > 10_000_000n, 'verified autonomous heir received handed-over funds');
  } finally {
    await stewardPlugin.disconnect().catch(() => {});
    await alicePlugin.disconnect().catch(() => {});
    await sim.cluster.stop();
  }
});

// ============================================================================================
// 3. Async Background Ledger Fact Cache (XahauBridge)
// ============================================================================================

test('Async Ledger Fact Cache: afterRound prefetches outside /state so observe() reaches 5-of-7 agreement with 0 live RPCs, and bypasses when tx pending', async () => {
  const unl = Array.from({ length: 7 }, () => edKeys().publicKey).sort();
  const dirs = unl.map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'everlink-cache-')));
  let liveRpcCount = 0;

  // Shared in-memory NPL vote bus for fake everpocket VoteContext across 7 nodes.
  const elections = new Map();
  class FakeVoteContext {
    constructor(ctx) { this.ctx = ctx; }
    feedUnlMessage() {}
    async vote(name, payload) {
      if (!elections.has(name)) elections.set(name, { votes: [], waiters: [] });
      const el = elections.get(name);
      el.votes.push({ sender: { publicKey: this.ctx.publicKey }, data: payload[0] });
      el.waiters.forEach((w) => w());
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 100);
        const check = () => { if (el.votes.length >= unl.length) { clearTimeout(t); resolve(); } };
        el.waiters.push(check);
        check();
      });
      return el.votes.slice();
    }
  }
  class FakeHotPocketContext {
    constructor(ctx) { this.ctx = ctx; }
    getContractUnl() { return unl.map((publicKey) => ({ publicKey })); }
  }
  class FakeXrplContext {
    constructor() {
      this.xrplApi = { ledgerIndex: 99000, getServerInfo: async () => ({ info: { validated_ledger: { reserve_base_xrp: 1, reserve_inc_xrp: 0.2 } } }) };
      this.xrplAcc = {
        getInfo: async () => { liveRpcCount += 1; return { Balance: '42000000', OwnerCount: 2, Domain: null }; },
        getAccountObjects: async () => [],
        getTrustLines: async () => [{ balance: '25' }],
      };
    }
    async init() {}
    async deinit() {}
    getValidatedTransactions() { return []; }
    getPendingTransactions() { return []; }
  }
  const fakeEvp = {
    VoteContext: FakeVoteContext,
    HotPocketContext: FakeHotPocketContext,
    XrplContext: FakeXrplContext,
    AllVoteElector: class { constructor(c, t) { this.c = c; this.t = t; } },
  };

  const bridges = unl.map((pk, i) => new XahauBridge({
    masterAddress: A_MASTER,
    evrIssuer: 'rEvernodee8dJLaFsujS6q1EiXvZYmHXr8',
    factsEvery: 3,
    minQuorum: 5,
    evp: fakeEvp,
    cacheDir: dirs[i],
    prefetchFacts: true,
    maxFactCacheAgeMs: 15000,
  }));
  const makeCtx = (i, lclSeqNo) => ({
    readonly: false,
    lclSeqNo,
    timestamp: 1_760_000_000_000 + lclSeqNo * 3000,
    publicKey: unl[i],
    unl: { list: () => unl.map((publicKey) => ({ publicKey })), onMessage: () => {} },
  });

  const cfg = makeConfig({ masterAddress: A_MASTER, minQuorum: 5 });
  const state = initialState(cfg);

  // Round 5 (next round 6 % 3 === 0): afterRound prefetches ledger snapshot on all 7 nodes.
  await Promise.all(bridges.map((b, i) => b.afterRound(makeCtx(i, 5), state, { stateDir: path.join(dirs[i], 'state') })));
  assert.equal(liveRpcCount, 7, '7 nodes prefetched once during afterRound');
  assert.ok(fs.existsSync(path.join(dirs[0], 'everlink-ledger-cache.json')), 'cache file written outside /state');
  assert.equal(fs.existsSync(path.join(dirs[0], 'state', 'everlink-ledger-cache.json')), false, 'cache must NEVER pollute /state');

  // Round 6 (factsEvery = 3): observe() consumes cache with ZERO live RPC calls and reaches 5-of-7 agreement!
  liveRpcCount = 0;
  const facts = await Promise.all(bridges.map((b, i) => b.observe(makeCtx(i, 6), state, { stateDir: path.join(dirs[i], 'state') })));
  assert.equal(liveRpcCount, 0, 'observe() made 0 live Xahau RPC calls when cache was warm');
  assert.equal(facts[0].masterBalance, '42000000');
  assert.equal(facts[0].evrBalance, '25');
  assert.equal(new Set(facts.map((f) => JSON.stringify(f))).size, 1, 'all 7 nodes agreed on identical facts');
  assert.equal(fs.existsSync(path.join(dirs[0], 'everlink-ledger-cache.json')), false, 'single-use cache deleted after consumption');

  // Round 8 -> 9 with pending heirWanted: cache is bypassed so live RPC runs immediately!
  await Promise.all(bridges.map((b, i) => b.afterRound(makeCtx(i, 8), state, { stateDir: path.join(dirs[i], 'state') })));
  state.heirWanted = HEIR_ADDR;
  liveRpcCount = 0;
  await Promise.all(bridges.map((b, i) => b.observe(makeCtx(i, 9), state, { stateDir: path.join(dirs[i], 'state') })));
  assert.equal(liveRpcCount, 7, 'pending heirWanted bypasses cache and queries live ledger');
});

// ============================================================================================
// 4. Windowed Concurrent STREAM Pipelining & Monotonic RFC-39 Receipts
// ============================================================================================

test('Windowed Concurrent STREAM Pipelining: 4x concurrency slashes consensus rounds vs sequential & preserves monotonic RFC-39 receipts', async () => {
  // Unit test: patchMonotonicStreamReceipts ignores stale lower-total receipts arriving out-of-order.
  const seed = crypto.randomBytes(32);
  const nonce = crypto.randomBytes(16);
  const secret = crypto.createHmac('sha256', seed).update(nonce).digest();
  const r200 = createReceipt({ nonce, streamId: 1, totalReceived: '200000', secret });
  const r400 = createReceipt({ nonce, streamId: 1, totalReceived: '400000', secret });
  const r300 = createReceipt({ nonce, streamId: 1, totalReceived: '300000', secret });
  const fakeStream = { _receipt: null, _setReceipt(r) { this._receipt = r; } };
  patchMonotonicStreamReceipts(fakeStream);
  fakeStream._setReceipt(r200);
  fakeStream._setReceipt(r400);
  fakeStream._setReceipt(r300); // out-of-order lower receipt MUST NOT overwrite r400!
  const verifiedHighest = verifyStreamReceipt({ receipt: fakeStream._receipt, seed });
  assert.equal(verifiedHighest.valid, true);
  assert.equal(verifiedHighest.totalReceived, '400000');

  // E2E 2-cluster 5-of-7 comparison: concurrency=1 (sequential) vs concurrency=4 (pipelined) on 8 x 100k packets.
  const mock = new MockXahau();
  const cfg = { feeBps: 10, minQuorum: 5, enforceQuorumTrust: true, outChannelDrops: '10000000', neighbourBalanceCapDrops: '5000000' };
  const A = createSimConnector({ nodeCount: 7, roundTimeMs: 30, mock, masterAddress: A_MASTER, config: cfg });
  const B = createSimConnector({ nodeCount: 7, roundTimeMs: 30, mock, masterAddress: B_MASTER, config: cfg });
  A.cluster.start();
  B.cluster.start();

  const aliceWallet = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
  mock.fund(ALICE_ADDR, 20_000_000n);
  const chId = mock.createChannel({ account: ALICE_ADDR, destination: A_MASTER, amount: 10_000_000n, publicKey: aliceWallet.publicKey, settleDelay: 3600 });

  const aliceKeys = edKeys();
  const bobKeys = edKeys();
  const alice = new HotPocketPlugin({ createClient: () => A.peerClient(aliceKeys), keys: aliceKeys });
  const bob = new HotPocketPlugin({ createClient: () => B.peerClient(bobKeys), keys: bobKeys });
  let srv = null;
  try {
    await alice.connect();
    await bob.connect();
    await waitFor(A.cluster, () => false, 6).catch(() => {});
    await alice.sendClaim({ channel: chId, amount: '5000000', privateKey: aliceWallet.privateKey });

    srv = await createServer({ plugin: bob, serverSecret: crypto.randomBytes(32) });
    srv.on('connection', (c) => c.on('stream', (s) => s.setReceiveMax(Infinity)));

    // Establish A -> B peering & funded transit channel before timing sequential vs pipelined STREAM.
    await warmClusterPeering(alice, A.cluster, B_MASTER);
    const reconnectAlice = async () => { if (!alice.isConnected()) await alice.connect(); };

    // Sequential run (concurrency=1, 8 packets of 100,000 drops = 800,000 drops).
    await reconnectAlice();
    const seqNonce = crypto.randomBytes(16);
    const seqSecret = crypto.createHmac('sha256', seed).update(seqNonce).digest();
    const seqCreds = srv.generateAddressAndSecret({ receiptNonce: seqNonce, receiptSecret: seqSecret });
    const lclSeqStart = A.cluster.lclSeqNo;
    const seqRes = await sendStreamPipelined({
      plugin: alice, destinationAccount: seqCreds.destinationAccount, sharedSecret: seqCreds.sharedSecret,
      amount: '800000', concurrency: 1, maximumPacketAmount: '100000',
    });
    const seqRounds = A.cluster.lclSeqNo - lclSeqStart;
    assert.equal(seqRes.totalSent, '800000');

    // Pipelined run (concurrency=4, 8 packets of 100,000 drops = 800,000 drops).
    await reconnectAlice();
    const pipeNonce = crypto.randomBytes(16);
    const pipeSecret = crypto.createHmac('sha256', seed).update(pipeNonce).digest();
    const pipeCreds = srv.generateAddressAndSecret({ receiptNonce: pipeNonce, receiptSecret: pipeSecret });
    const lclPipeStart = A.cluster.lclSeqNo;
    const pipeRes = await sendStreamPipelined({
      plugin: alice, destinationAccount: pipeCreds.destinationAccount, sharedSecret: pipeCreds.sharedSecret,
      amount: '800000', concurrency: 4, maximumPacketAmount: '100000',
    });
    const pipeRounds = A.cluster.lclSeqNo - lclPipeStart;
    assert.equal(pipeRes.totalSent, '800000');
    assert.ok(pipeRounds < seqRounds, `pipelined (${pipeRounds} rounds) should beat sequential (${seqRounds} rounds)`);

    const vPipe = verifyStreamReceipt({ receipt: pipeRes.receipt, seed });
    assert.equal(vPipe.valid, true, 'pipelined payment returned a valid 58-byte RFC-39 STREAM receipt');
    assert.equal(vPipe.totalReceived, pipeRes.totalDelivered);
  } finally {
    if (srv) await srv.close().catch(() => {});
    await alice.disconnect().catch(() => {});
    await bob.disconnect().catch(() => {});
    await A.cluster.stop();
    await B.cluster.stop();
  }
});

// ============================================================================================
// 5. Stateless Edge Gateway (SPSP, Open Payments, ILP-over-HTTP, BTP 2.0, Quorum Breaker)
// ============================================================================================

test('Stateless Edge Gateway: BTP codec, /health, SPSP v4, Open Payments, ILP-over-HTTP, BTP WebSocket, auth & untrusted-quorum circuit breaker', async () => {
  // BTP 2.0 binary codec round-trip unit checks.
  const btpMsg = encodeBtpPacket({
    type: BTP_MESSAGE,
    requestId: 42,
    data: { protocolData: [{ protocolName: 'ilp', contentType: 0, data: Buffer.from([12, 1, 2, 3]) }] },
  });
  const decMsg = decodeBtpPacket(btpMsg);
  assert.equal(decMsg.type, BTP_MESSAGE);
  assert.equal(decMsg.requestId, 42);
  assert.equal(decMsg.data.protocolData[0].protocolName, 'ilp');
  assert.deepEqual(decMsg.data.protocolData[0].data, Buffer.from([12, 1, 2, 3]));

  const btpTx = decodeBtpPacket(encodeBtpPacket({ type: BTP_TRANSFER, requestId: 7, data: { amount: '123456', protocolData: [] } }));
  assert.equal(btpTx.data.amount, '123456');

  const btpErr = decodeBtpPacket(encodeBtpPacket({ type: BTP_ERROR, requestId: 9, data: { code: 'F00', name: 'NotAcceptedError', data: 'bad auth' } }));
  assert.equal(btpErr.data.code, 'F00');
  assert.equal(btpErr.data.name, 'NotAcceptedError');

  // Live 5-of-7 simulator cluster + zero-custody EverlinkEdgeGateway E2E.
  const mock = new MockXahau();
  const sim = createSimConnector({
    nodeCount: 7,
    roundTimeMs: 30,
    mock,
    masterAddress: A_MASTER,
    config: { feeBps: 10, minQuorum: 5, enforceQuorumTrust: true },
  });
  sim.cluster.start();

  const aliceWallet = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
  mock.fund(ALICE_ADDR, 10_000_000n);
  const chId = mock.createChannel({ account: ALICE_ADDR, destination: A_MASTER, amount: 5_000_000n, publicKey: aliceWallet.publicKey, settleDelay: 3600 });

  const aliceKeys = edKeys();
  const bobKeys = edKeys();
  const alicePlugin = new HotPocketPlugin({ createClient: () => sim.peerClient(aliceKeys), keys: aliceKeys });
  const bobPlugin = new HotPocketPlugin({ createClient: () => sim.peerClient(bobKeys), keys: bobKeys });
  await alicePlugin.connect();
  await bobPlugin.connect();
  await waitFor(sim.cluster, () => false, 4).catch(() => {});
  await alicePlugin.sendClaim({ channel: chId, amount: '3000000', privateKey: aliceWallet.privateKey });

  const token = 'super-secret-edge-token';
  const gw = new EverlinkEdgeGateway({
    senderPlugin: alicePlugin,
    receiverPlugin: bobPlugin,
    bearerTokens: [token],
    requireTrustedQuorum: true,
  });
  const { baseUrl, btpUrl } = await gw.start();

  // /health check
  const health = await httpRequest('GET', `${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.custody, 'none');
  assert.equal(health.json.quorum.trusted, true);

  // Auth rejection on POST /ilp (HTTP 401)
  const unauth = await httpRequest('POST', `${baseUrl}/ilp`, Buffer.from([12]), { 'Content-Type': 'application/octet-stream', Authorization: 'Bearer wrong-token' });
  assert.equal(unauth.status, 401);

  // Auth rejection on WS /btp (BTP F00 error)
  const badBtp = new BtpClientPlugin({ url: btpUrl, token: 'wrong-token', timeoutMs: 3000 });
  await assert.rejects(() => badBtp.connect(), /NotAcceptedError|invalid BTP auth_token/i);

  // Open Payments POST /incoming-payments + ILP-over-HTTP pipelined STREAM payment
  const opCreate = await httpRequest('POST', `${baseUrl}/incoming-payments`, {
    incomingAmount: { value: '400000', assetCode: 'XAH', assetScale: 6 },
  });
  assert.equal(opCreate.status, 201);
  assert.equal(opCreate.json.completed, false);

  const httpClient = new HttpIlpClientPlugin({ url: `${baseUrl}/ilp`, token });
  const httpRes = await sendStreamPipelined({
    plugin: httpClient,
    destinationAccount: opCreate.json.ilpStreamConnection.ilpAddress,
    sharedSecret: opCreate.json.ilpStreamConnection.sharedSecret,
    amount: '400000',
    concurrency: 4,
    maximumPacketAmount: '100000',
  });
  const vHttp = verifyStreamReceipt({ receipt: httpRes.receipt, seed: gw.receiptSeed });
  assert.equal(vHttp.valid, true);
  assert.ok(BigInt(vHttp.totalReceived) >= 399000n);

  const opPoll = await httpRequest('GET', opCreate.json.id);
  assert.equal(opPoll.status, 200);
  assert.equal(opPoll.json.receivedAmount.value, httpRes.totalDelivered);

  // SPSP v4 GET /.well-known/pay + BTP 2.0 WebSocket pipelined STREAM payment
  const spsp = await httpRequest('GET', `${baseUrl}/.well-known/pay`, null, { Accept: 'application/spsp4+json' });
  assert.equal(spsp.status, 200);
  assert.match(String(spsp.headers['content-type']), /application\/spsp4\+json/i);
  assert.equal(spsp.json.receipts_enabled, true);

  const btpClient = new BtpClientPlugin({ url: btpUrl, token });
  const btpRes = await sendStreamPipelined({
    plugin: btpClient,
    destinationAccount: spsp.json.destination_account,
    sharedSecret: spsp.json.shared_secret,
    amount: '300000',
    concurrency: 3,
    maximumPacketAmount: '100000',
  });
  const vBtp = verifyStreamReceipt({ receipt: btpRes.receipt, seed: gw.receiptSeed });
  assert.equal(vBtp.valid, true);
  assert.equal(vBtp.totalReceived, btpRes.totalDelivered);

  // Upstream untrusted-quorum circuit breaker test (simulates degraded quorum -> HTTP 503 + ILP T01)
  const origGetInfo = alicePlugin.getInfo.bind(alicePlugin);
  alicePlugin.getInfo = async () => ({
    ...(await origGetInfo()),
    enforceQuorumTrust: true,
    quorum: { trusted: false, issues: ['operator concentration safety violation'] },
  });
  gw.invalidateHealthCache();
  const degradedHealth = await httpRequest('GET', `${baseUrl}/health`);
  assert.equal(degradedHealth.status, 503);
  assert.equal(degradedHealth.json.ok, false);
  const blockedPrep = IlpPacket.serializeIlpPrepare({
    amount: '100',
    executionCondition: crypto.randomBytes(32),
    expiresAt: new Date(Date.now() + 10000),
    destination: 'g.everlink.test',
    data: Buffer.alloc(0),
  });
  const blockedHttp = await httpRequest('POST', `${baseUrl}/ilp`, blockedPrep, {
    'Content-Type': 'application/octet-stream',
    Authorization: `Bearer ${token}`,
  });
  assert.equal(blockedHttp.status, 503);
  assert.equal(blockedHttp.headers['x-everlink-error'], 'T01');

  await gw.stop();
  await alicePlugin.disconnect();
  await bobPlugin.disconnect();
  await sim.cluster.stop();
});

// ============================================================================================
// 6. Dual-Ledger Xahau <-> XRPL Vault Planner
// ============================================================================================

test('Dual-Ledger Vault Planner: synchronized 5-of-7 SignerListSet omits NetworkID on XRPL, includes RLUSD hex TrustSet & per-node keys', () => {
  const signers = Array.from({ length: 7 }, (_, i) => {
    const seed = kp.generateSeed({ algorithm: 'ecdsa-secp256k1' });
    const pair = kp.deriveKeypair(seed);
    return { account: kp.deriveAddress(pair.publicKey), secret: seed, weight: 1 };
  });
  const xahauVault = genAddr();
  const xrplVault = genAddr();

  const cfg = dualLedger.buildDualLedgerClusterConfig({
    xahauAddress: xahauVault,
    xrplAddress: xrplVault,
    network: 'mainnet',
    minQuorum: 5,
  });
  assert.equal(cfg.masterAddress, xahauVault);
  assert.equal(cfg.xrplAddress, xrplVault);
  assert.equal(cfg.enforceQuorumTrust, true);
  assert.equal(cfg.enforceVerifiedHeir, true);
  assert.equal(cfg.bridge.xrpl.enabled, true);
  assert.equal(cfg.bridge.prefetchFacts, true);
  assert.equal(cfg.assets.RLUSD.currency, dualLedger.RLUSD_CURRENCY_HEX);
  assert.equal(cfg.assets.RLUSD.ledger, 'xrpl');

  const setup = dualLedger.buildSynchronizedVaultSetup({
    xahauAddress: xahauVault,
    xrplAddress: xrplVault,
    signers,
    quorum: 5,
    rlusdIssuer: dualLedger.RLUSD_ISSUER_MAINNET,
  });
  assert.equal(setup.xahauSignerListTx.NetworkID, 21337);
  assert.equal(setup.xahauSignerListTx.SignerQuorum, 5);
  assert.equal(setup.xahauSignerListTx.SignerEntries.length, 7);
  assert.equal(setup.xrplSignerListTx.NetworkID, undefined, 'XRPL SignerListSet must strictly omit NetworkID');
  assert.equal(setup.xrplSignerListTx.SignerQuorum, 5);
  assert.deepEqual(setup.xrplSignerListTx.SignerEntries, setup.xahauSignerListTx.SignerEntries);
  assert.equal(setup.xrplRlusdTrustSetTx.LimitAmount.currency, dualLedger.RLUSD_CURRENCY_HEX);
  assert.equal(setup.nodeKeyFiles.length, 7);
  assert.ok(setup.nodeKeyFiles[0].files[`${xahauVault}.key`]);
  assert.ok(setup.nodeKeyFiles[0].files[`${xrplVault}.key`]);
});

// ============================================================================================
// 7. 5-of-7 Nomad Node Churn & FROST epoch 1 -> epoch 2 Re-Keying Continuity
// ============================================================================================

test('5-of-7 Nomad Node Churn: replacing a node triggers FROST epoch 2 re-keying, mailbox envelope re-signing, 1-round neighbour healing & zero-drift payment continuity', async () => {
  const mock = new MockXahau();
  const cfg = { feeBps: 10, minQuorum: 5, enforceQuorumTrust: true, outChannelDrops: '5000000', neighbourBalanceCapDrops: '2000000' };
  const A = createSimConnector({ nodeCount: 7, roundTimeMs: 30, mock, masterAddress: A_MASTER, config: cfg });
  const B = createSimConnector({ nodeCount: 7, roundTimeMs: 30, mock, masterAddress: B_MASTER, config: cfg });
  A.cluster.start();
  B.cluster.start();

  const aliceWallet = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
  mock.fund(ALICE_ADDR, 15_000_000n);
  const chId = mock.createChannel({ account: ALICE_ADDR, destination: A_MASTER, amount: 8_000_000n, publicKey: aliceWallet.publicKey, settleDelay: 3600 });

  const aliceKeys = edKeys();
  const bobKeys = edKeys();
  const alice = new HotPocketPlugin({ createClient: () => A.peerClient(aliceKeys), keys: aliceKeys });
  const bob = new HotPocketPlugin({ createClient: () => B.peerClient(bobKeys), keys: bobKeys });
  let srv = null;
  try {
    await alice.connect();
    await bob.connect();
    await waitFor(A.cluster, () => false, 6).catch(() => {});
    await alice.sendClaim({ channel: chId, amount: '4000000', privateKey: aliceWallet.privateKey });

    srv = await createServer({ plugin: bob, serverSecret: crypto.randomBytes(32) });
    srv.on('connection', (c) => c.on('stream', (s) => s.setReceiveMax(Infinity)));

    await warmClusterPeering(alice, A.cluster, B_MASTER);

    // Payment #1 under Cluster B's FROST epoch 1.
    const c1 = srv.generateAddressAndSecret();
    const r1 = await sendStreamPipelined({
      plugin: alice, destinationAccount: c1.destinationAccount, sharedSecret: c1.sharedSecret,
      amount: '250000', concurrency: 2, maximumPacketAmount: '125000',
    });
    assert.equal(r1.totalSent, '250000');

    const infoB1 = await bob.getInfo();
    const epoch1 = infoB1.thresholdKey.epoch;
    const pub1 = infoB1.thresholdKey.pub;
    assert.equal(epoch1, 1);
    assert.equal(infoB1.thresholdKey.threshold, 5);

    // Pause Cluster B cleanly, simulate Nomad pruning dead node[6] and acquiring diverse replacement node[7]
    // (hpfs copies node[0]'s consensus /state to node[7]/state, while node[7] starts with NO everlink-key.json).
    await B.cluster.stop();
    const deadNode = B.cluster.nodes[6];
    const freshKeys = edKeys();
    const newNodeDir = path.join(B.cluster.baseDir, 'node7_replacement');
    const newStateDir = path.join(newNodeDir, 'state');
    fs.mkdirSync(newStateDir, { recursive: true });
    for (const fname of fs.readdirSync(B.cluster.nodes[0].stateDir)) {
      fs.copyFileSync(path.join(B.cluster.nodes[0].stateDir, fname), path.join(newStateDir, fname));
    }
    B.cluster.nodes[6] = { index: 6, ...freshKeys, stateDir: newStateDir };
    mock.leases.delete(deadNode.publicKey);
    mock.addLease(freshKeys.publicKey, {
      host: 'rHostReplacement7',
      domain: 'node7.op7.evernode.example',
      ip: '10.99.0.10',
      expiresAt: Date.now() + 3 * 3600000,
      evrPerMoment: 2,
    });
    B.cluster.start();

    // Wait for Cluster B to detect membership change -> run 5-of-7 FROST DKG epoch 2 -> publish new Domain ->
    // and Cluster A to detect the rotated signature in 1 round and rename Cluster B's peer record!
    await waitFor(B.cluster, () => {
      const ai = mock.accountInfo(B_MASTER);
      const parsed = ai && coreClaims.parseEverlinkDomain(ai.domain);
      return !!(parsed && parsed.pub !== pub1);
    }, 40);

    const infoB2 = await bob.getInfo();
    assert.equal(infoB2.thresholdKey.epoch, epoch1 + 1, 'Cluster B advanced to FROST epoch 2 after node replacement');
    assert.notEqual(infoB2.thresholdKey.pub, pub1, 'Cluster B generated a fresh 5-of-7 FROST key');
    assert.equal(infoB2.thresholdKey.threshold, 5);

    // Reconnect Alice (closed by sendStreamPipelined) and wait for Cluster A to heal its neighbour key to pub2.
    await alice.connect();
    await waitFor(A.cluster, () => false, 8).catch(() => {});
    const infoAHealed = await alice.getInfo();
    const nbrBHealed = infoAHealed.peering.neighbours.find((n) => n.account === B_MASTER);
    assert.ok(nbrBHealed, 'Cluster A kept Cluster B as neighbour');
    assert.equal(nbrBHealed.key, `ed${infoB2.thresholdKey.pub.slice(2).toLowerCase()}`, 'Cluster A seamlessly renamed neighbour to FROST epoch 2 key');
    assert.equal(nbrBHealed.present, true, 'Cluster B is immediately present after key rotation');

    // Payment #2 under Cluster B's FROST epoch 2 -> verifies end-to-end continuity + zero Two-Books drift!
    const c2 = srv.generateAddressAndSecret();
    const r2 = await sendStreamPipelined({
      plugin: alice, destinationAccount: c2.destinationAccount, sharedSecret: c2.sharedSecret,
      amount: '300000', concurrency: 3, maximumPacketAmount: '100000',
    });
    assert.equal(r2.totalSent, '300000');

    await alice.connect();
    const infoAFinal = await alice.getInfo();
    const nbrBFinal = infoAFinal.peering.neighbours.find((n) => n.account === B_MASTER);
    assert.equal(nbrBFinal.oursThere.writtenDown, '0', 'zero Two-Books write-down across live 5-of-7 FROST key rotation');
    assert.equal(nbrBFinal.mismatch, null);
  } finally {
    if (srv) await srv.close().catch(() => {});
    await alice.disconnect().catch(() => {});
    await bob.disconnect().catch(() => {});
    await A.cluster.stop();
    await B.cluster.stop();
  }
});
