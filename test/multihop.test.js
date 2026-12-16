'use strict';

// Comprehensive tests for:
// 1. 3-cluster STREAM E2E (Alice -> A <-> B <-> C -> Bob) via ledger-verified channel-bonded routes
// 2. 4-cluster routing (Alice -> A -> B -> C -> D -> Bob) & maxRouteHops enforcement
// 3. Dishonest / invalid / expired / drained / closed transit channel rejection
// 4. Shortest-path selection, automatic failover, and loop prevention
// 5. Production XahauBridge 3-cluster peering & reducePeeringVotes partial node failure resilience
// 6. Automatic neighbour succession carry-over (B -> B')
// 7. Ledger-verified neighbour payouts (honest confirmation restores cap headroom; lying payout written down)
// 8. Audit regression tests (present flag with high startLcl, triggeredBy prefix, lowercase sendClaim + disconnect,
//    maxClusterPeers cap + idle eviction, byte-identical claims.js between contract and plugin)

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const IlpPacket = require('ilp-packet');
const { createConnection, createServer } = require('ilp-protocol-stream');
const kp = require('ripple-keypairs');

const { createSimConnector } = require('../sim/cluster');
const { MockXahau } = require('../sim/mock-xahau');
const { SimCluster, SimClient, edKeys } = require('../sim/hotpocket-sim');
const { HotPocketPlugin } = require('../plugin/src');
const {
  initialState, makeConfig, processRound, handleReadRequest, clusterPeerKey,
} = require('../contract/src/core/connector');
const claims = require('../contract/src/core/claims');
const { reducePeeringVotes } = require('../contract/src/adapters/npl-vote');
const { XahauBridge } = require('../contract/src/adapters/xahau-bridge');
const { runRound } = require('../contract/src/round');
const H = require('./helpers');

const A_ACCOUNT = 'rC1usterAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B_ACCOUNT = 'rC1usterBBBBBBBBBBBBBBBBBBBBBBBBBB';
const C_ACCOUNT = 'rC1usterCCCCCCCCCCCCCCCCCCCCCCCCCC';
const D_ACCOUNT = 'rC1usterDDDDDDDDDDDDDDDDDDDDDDDDDD';
const E_ACCOUNT = 'rC1usterEEEEEEEEEEEEEEEEEEEEEEEEEE';
const B2_ACCOUNT = 'rC1usterBHeirBBBBBBBBBBBBBBBBBBBBB';

const sleepRounds = (cluster, n) => new Promise((resolve) => {
  let c = 0;
  const h = () => { if (++c >= n) { cluster.off('round', h); resolve(); } };
  cluster.on('round', h);
});

const waitFor = (cluster, pred, maxRounds = 80) => new Promise((resolve, reject) => {
  let c = 0;
  const h = () => {
    if (pred()) { cluster.off('round', h); resolve(c); }
    else if (++c >= maxRounds) { cluster.off('round', h); reject(new Error(`condition not met within ${maxRounds} rounds`)); }
  };
  cluster.on('round', h);
});

async function fundPeer(sim, mock, plugin, drops) {
  const keys = H.channelKeys();
  mock.fund(keys.address, BigInt(drops) + 15_000_000n);
  const ch = mock.createChannel({
    account: keys.address,
    destination: sim.master,
    amount: BigInt(drops) + 5_000_000n,
    publicKey: keys.publicKey,
  });
  await sleepRounds(sim.cluster, 2);
  const ack = await plugin.sendClaim({ channel: ch, amount: drops, privateKey: keys.privateKey });
  assert.equal(ack.ok, true, `claim failed: ${JSON.stringify(ack)}`);
  return { keys, ch };
}

function makeProbe(destination, amount = '100', expiresInMs = 45_000) {
  return IlpPacket.serializeIlpPrepare({
    amount: String(amount),
    destination,
    expiresAt: new Date(Date.now() + expiresInMs),
    executionCondition: crypto.randomBytes(32),
    data: Buffer.alloc(0),
  });
}

function edPair() {
  const seed = kp.generateSeed({ algorithm: 'ed25519' });
  return kp.deriveKeypair(seed);
}

function signedPage(ownerKey, { round = 1, acked = 0, seq = 0, balance = '0', held = '0', routes, entries = [] } = {}, { owner, reader }) {
  const head = { round, acked, seq, balance: String(balance), held: String(held), ...(routes ? { routes } : {}) };
  head.sig = kp.sign(claims.mailboxHeadData(owner, reader, head).toString('hex').toUpperCase(), ownerKey.privateKey);
  return {
    head,
    entries: entries.map((e) => ({
      seq: e.seq,
      m: e.m,
      sig: kp.sign(claims.mailboxEntryData(owner, reader, e.seq, e.m).toString('hex').toUpperCase(), ownerKey.privateKey),
      ...(e.csig ? { csig: e.csig } : {}),
    })),
  };
}

const signAllIntents = (rc) => rc.applyIntentResults(
  rc.intents.filter((i) => i.kind === 'sign').map((i) => ({
    id: i.id,
    ok: true,
    sigs: { env: 'ab'.repeat(64), claim: i.messages.length > 1 ? 'cd'.repeat(64) : null },
  })),
);

// ---------------------------------------------------------------------------
// 1. 3-cluster STREAM E2E (Alice -> A <-> B <-> C -> Bob)
// ---------------------------------------------------------------------------
test('multihop STREAM E2E: Alice at A pays Bob at C across autonomous cluster B without any direct A <-> C channel', async (t) => {
  const mock = new MockXahau();
  const A = createSimConnector({
    mock, masterAddress: A_ACCOUNT, roundTimeMs: 25, startLcl: 1000,
    config: { feeBps: 25, maxClusterPeers: 1, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', minExpiryWindowMs: 1000 },
  });
  const B = createSimConnector({
    mock, masterAddress: B_ACCOUNT, roundTimeMs: 25, startLcl: 2000,
    config: { feeBps: 25, maxClusterPeers: 2, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', minExpiryWindowMs: 1000 },
  });
  const C = createSimConnector({
    mock, masterAddress: C_ACCOUNT, roundTimeMs: 25, startLcl: 3000,
    config: { feeBps: 25, maxClusterPeers: 1, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', payoutThresholdDrops: '500000', minExpiryWindowMs: 1000 },
  });
  t.after(async () => { await A.cluster.stop(); await B.cluster.stop(); await C.cluster.stop(); });

  A.cluster.start(); B.cluster.start(); C.cluster.start();
  const mk = (s) => new HotPocketPlugin({ keys: edKeys(), servers: ['sim://c'], createClient: async ({ keys }) => new SimClient(s.cluster, keys) });
  const alice = mk(A); const relay = mk(B); const bob = mk(C);
  await alice.connect(); await relay.connect(); await bob.connect();
  t.after(async () => { await alice.disconnect(); await relay.disconnect(); await bob.disconnect(); });

  await waitFor(A.cluster, () =>
    mock.accountInfo(A_ACCOUNT).domain &&
    mock.accountInfo(B_ACCOUNT).domain &&
    mock.accountInfo(C_ACCOUNT).domain,
  60);

  const infoA = await alice.getInfo();
  const infoB = await relay.getInfo();
  const infoC = await bob.getInfo();

  await fundPeer(A, mock, alice, 5_000_000);
  await fundPeer(B, mock, relay, 1_000_000);

  const chOf = (src, dst) => [...mock.channels.values()].find((c) => c.account === src && c.destination === dst);
  for (let i = 0; i < 40 && !(chOf(A_ACCOUNT, B_ACCOUNT) && chOf(B_ACCOUNT, A_ACCOUNT) && chOf(B_ACCOUNT, C_ACCOUNT) && chOf(C_ACCOUNT, B_ACCOUNT)); i++) {
    if (!chOf(A_ACCOUNT, B_ACCOUNT)) await alice.sendData(makeProbe(`${infoB.connectorAddress}.p`));
    if (!chOf(B_ACCOUNT, A_ACCOUNT)) await relay.sendData(makeProbe(`${infoA.connectorAddress}.p`));
    if (!chOf(B_ACCOUNT, C_ACCOUNT)) await relay.sendData(makeProbe(`${infoC.connectorAddress}.p`));
    if (!chOf(C_ACCOUNT, B_ACCOUNT)) await bob.sendData(makeProbe(`${infoB.connectorAddress}.p`));
    await sleepRounds(A.cluster, 2);
  }
  assert.ok(chOf(A_ACCOUNT, B_ACCOUNT) && chOf(B_ACCOUNT, A_ACCOUNT), 'A <-> B channels open');
  assert.ok(chOf(B_ACCOUNT, C_ACCOUNT) && chOf(C_ACCOUNT, B_ACCOUNT), 'B <-> C channels open');

  let routeAtoC = null; let routeCtoA = null;
  for (let i = 0; i < 50 && !(routeAtoC && routeCtoA); i++) {
    routeAtoC = ((await alice.getInfo()).peering.routes || []).find((r) => r.target === C_ACCOUNT);
    routeCtoA = ((await bob.getInfo()).peering.routes || []).find((r) => r.target === A_ACCOUNT);
    if (!(routeAtoC && routeCtoA)) await sleepRounds(A.cluster, 2);
  }
  assert.ok(routeAtoC && routeAtoC.nextHop === B_ACCOUNT && routeAtoC.hops === 2 && routeAtoC.funded, JSON.stringify(routeAtoC));
  assert.ok(routeCtoA && routeCtoA.nextHop === B_ACCOUNT && routeCtoA.hops === 2 && routeCtoA.funded, JSON.stringify(routeCtoA));

  const bobAddr = 'rBobPayoutAddress1111111111111111';
  const server = await createServer({ plugin: bob });
  t.after(async () => { try { await server.close(); } catch (_) {} });
  await bob.setPayoutAddress(bobAddr);
  let received = 0n;
  server.on('connection', (sc) => sc.on('stream', (s) => {
    s.setReceiveMax('100000000');
    s.on('money', (amt) => { received += BigInt(amt); });
  }));
  const { destinationAccount, sharedSecret } = server.generateAddressAndSecret();

  const conn = await createConnection({
    plugin: alice, destinationAccount, sharedSecret, slippage: 0.03,
    getExpiry: () => new Date(Date.now() + 90_000),
  });
  const stream = conn.createStream();
  stream.setSendMax('1200000');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`STREAM timed out at ${stream.totalSent}`)), 20_000);
    stream.on('outgoing_money', () => { if (BigInt(stream.totalSent) >= 1_200_000n) { clearTimeout(timer); resolve(); } });
    stream.on('error', (e) => { clearTimeout(timer); reject(e); });
    conn.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  await conn.end();

  await sleepRounds(C.cluster, 10);
  await sleepRounds(A.cluster, 6);

  assert.equal(stream.totalSent, '1200000');
  assert.ok(received >= 1_190_000n && received <= 1_192_000n, `expected 3 hops of 25 bps fee, got ${received}`);
  assert.equal(chOf(A_ACCOUNT, C_ACCOUNT), undefined, 'no direct channel A -> C');
  assert.equal(chOf(C_ACCOUNT, A_ACCOUNT), undefined, 'no direct channel C -> A');

  const peA = (await alice.getInfo()).peering;
  const peB = (await relay.getInfo()).peering;
  const peC = (await bob.getInfo()).peering;
  assert.deepEqual(peA.neighbours.map((n) => n.account), [B_ACCOUNT], 'A only peers with B');
  assert.deepEqual(peC.neighbours.map((n) => n.account), [B_ACCOUNT], 'C only peers with B');

  const aToB = peA.neighbours.find((n) => n.account === B_ACCOUNT);
  const bFromA = peB.neighbours.find((n) => n.account === A_ACCOUNT);
  const bToC = peB.neighbours.find((n) => n.account === C_ACCOUNT);
  const cFromB = peC.neighbours.find((n) => n.account === B_ACCOUNT);
  assert.equal(aToB.oursThere.spent, aToB.channel.claimed);
  assert.equal(aToB.channel.acked, aToB.channel.claimed);
  assert.equal(bFromA.theirBalanceHere, '0');
  assert.equal(bToC.oursThere.spent, bToC.channel.claimed);
  assert.equal(bToC.channel.acked, bToC.channel.claimed);
  assert.equal(cFromB.theirBalanceHere, '0');
  assert.ok(mock.balance(bobAddr) >= 500_000n, `Bob should have received on-ledger payout, got ${mock.balance(bobAddr)}`);
  assert.equal(A.cluster.forked || B.cluster.forked || C.cluster.forked, false, 'no consensus forks on any cluster');
});

// ---------------------------------------------------------------------------
// 2. 4-cluster routing (Alice -> A -> B -> C -> D -> Bob) & maxRouteHops cap
// ---------------------------------------------------------------------------
test('4-cluster multi-hop routing (A -> B -> C -> D) and maxRouteHops enforcement', async (t) => {
  const mock = new MockXahau();
  const baseCfg = { feeBps: 50, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', minExpiryWindowMs: 500, clusterHopWindowMs: 4000 };
  const A = createSimConnector({ mock, masterAddress: A_ACCOUNT, roundTimeMs: 25, startLcl: 1000, config: { ...baseCfg, maxClusterPeers: 1, maxRouteHops: 4 } });
  const B = createSimConnector({ mock, masterAddress: B_ACCOUNT, roundTimeMs: 25, startLcl: 2000, config: { ...baseCfg, maxClusterPeers: 1, maxRouteHops: 4 } });
  const C = createSimConnector({ mock, masterAddress: C_ACCOUNT, roundTimeMs: 25, startLcl: 3000, config: { ...baseCfg, maxClusterPeers: 1, maxRouteHops: 4 } });
  const D = createSimConnector({ mock, masterAddress: D_ACCOUNT, roundTimeMs: 25, startLcl: 4000, config: { ...baseCfg, maxClusterPeers: 0, maxRouteHops: 4 } });
  // A second edge cluster E capped at maxRouteHops: 2 peering only with B -> reaches C (2 hops), NOT D (3 hops).
  const E = createSimConnector({ mock, masterAddress: E_ACCOUNT, roundTimeMs: 25, startLcl: 5000, config: { ...baseCfg, maxClusterPeers: 1, maxRouteHops: 2 } });
  t.after(async () => {
    await A.cluster.stop(); await B.cluster.stop(); await C.cluster.stop(); await D.cluster.stop(); await E.cluster.stop();
  });

  A.cluster.start(); B.cluster.start(); C.cluster.start(); D.cluster.start(); E.cluster.start();
  const mk = (s) => new HotPocketPlugin({ keys: edKeys(), servers: ['sim://c'], createClient: async ({ keys }) => new SimClient(s.cluster, keys) });
  const alice = mk(A); const pB = mk(B); const pC = mk(C); const bob = mk(D); const eve = mk(E);
  await alice.connect(); await pB.connect(); await pC.connect(); await bob.connect(); await eve.connect();
  t.after(async () => { await alice.disconnect(); await pB.disconnect(); await pC.disconnect(); await bob.disconnect(); await eve.disconnect(); });

  const fulfillments = new Map();
  const registerEcho = (plugin) => plugin.registerDataHandler(async (buf) => {
    const p = IlpPacket.deserializeIlpPrepare(buf);
    const f = fulfillments.get(p.executionCondition.toString('hex'));
    if (!f) return IlpPacket.serializeIlpReject({ code: 'F06', triggeredBy: 'g.test', message: 'no preimage', data: Buffer.alloc(0) });
    return IlpPacket.serializeIlpFulfill({ fulfillment: f, data: Buffer.alloc(0) });
  });
  registerEcho(bob);
  registerEcho(pC);

  await waitFor(A.cluster, () =>
    [A_ACCOUNT, B_ACCOUNT, C_ACCOUNT, D_ACCOUNT, E_ACCOUNT].every((acc) => mock.accountInfo(acc).domain),
  60);

  await fundPeer(A, mock, alice, 3_000_000);
  await fundPeer(B, mock, pB, 1_000_000);
  await fundPeer(C, mock, pC, 1_000_000);
  await fundPeer(E, mock, eve, 3_000_000);
  // Register Bob at D so D knows Bob as a peer.
  await bob.setPayoutAddress('rBobPayoutAddress1111111111111111');
  await sleepRounds(D.cluster, 2);

  const infoB = await pB.getInfo(); const infoC = await pC.getInfo(); const infoD = await bob.getInfo();
  const chOf = (src, dst) => [...mock.channels.values()].find((c) => c.account === src && c.destination === dst);
  for (let i = 0; i < 45 && !(chOf(A_ACCOUNT, B_ACCOUNT) && chOf(B_ACCOUNT, C_ACCOUNT) && chOf(C_ACCOUNT, D_ACCOUNT) && chOf(E_ACCOUNT, B_ACCOUNT)); i++) {
    if (!chOf(A_ACCOUNT, B_ACCOUNT)) await alice.sendData(makeProbe(`${infoB.connectorAddress}.p`));
    if (!chOf(B_ACCOUNT, C_ACCOUNT)) await pB.sendData(makeProbe(`${infoC.connectorAddress}.p`));
    if (!chOf(C_ACCOUNT, D_ACCOUNT)) await pC.sendData(makeProbe(`${infoD.connectorAddress}.p`));
    if (!chOf(E_ACCOUNT, B_ACCOUNT)) await eve.sendData(makeProbe(`${infoB.connectorAddress}.p`));
    await sleepRounds(A.cluster, 2);
  }
  assert.ok(chOf(A_ACCOUNT, B_ACCOUNT) && chOf(B_ACCOUNT, C_ACCOUNT) && chOf(C_ACCOUNT, D_ACCOUNT) && chOf(E_ACCOUNT, B_ACCOUNT), 'chain channels open');

  // Wait for 3-hop route A -> B -> C -> D to propagate and verify on ledger.
  let routeToD = null;
  for (let i = 0; i < 60 && !routeToD; i++) {
    routeToD = ((await alice.getInfo()).peering.routes || []).find((r) => r.target === D_ACCOUNT);
    if (!routeToD) await sleepRounds(A.cluster, 2);
  }
  assert.ok(routeToD, 'A verified 3-hop route to D');
  assert.equal(routeToD.hops, 3);
  assert.equal(routeToD.nextHop, B_ACCOUNT);
  assert.deepEqual(routeToD.path, [B_ACCOUNT, C_ACCOUNT, D_ACCOUNT]);
  assert.equal(routeToD.channels.length, 2, 'two transit channels (B->C and C->D) verified on ledger');

  // Send a payment across all 4 clusters: Alice -> A -> B -> C -> D -> Bob.
  const { fulfillment, condition } = H.condition();
  fulfillments.set(condition.toString('hex'), fulfillment);
  const pkt = IlpPacket.serializeIlpPrepare({
    amount: '200000',
    destination: `${infoD.ilpAddress}.invoice`,
    expiresAt: new Date(Date.now() + 50_000),
    executionCondition: condition,
    data: Buffer.alloc(0),
  });
  const reply = IlpPacket.deserializeIlpPacket(await alice.sendData(pkt));
  assert.equal(reply.type, IlpPacket.Type.TYPE_ILP_FULFILL, `expected FULFILL across 4 clusters, got ${JSON.stringify(reply)}`);
  assert.equal(chOf(A_ACCOUNT, D_ACCOUNT), undefined, 'no direct A -> D channel');
  assert.equal(chOf(A_ACCOUNT, C_ACCOUNT), undefined, 'no direct A -> C channel');

  // Check maxRouteHops=2 on cluster E: reaches C (2 hops) but rejects D (3 hops) with F02.
  let routeEtoC = null;
  for (let i = 0; i < 40 && !routeEtoC; i++) {
    routeEtoC = ((await eve.getInfo()).peering.routes || []).find((r) => r.target === C_ACCOUNT);
    if (!routeEtoC) await sleepRounds(E.cluster, 2);
  }
  assert.ok(routeEtoC && routeEtoC.hops === 2, 'E accepts 2-hop route to C');
  assert.equal(((await eve.getInfo()).peering.routes || []).find((r) => r.target === D_ACCOUNT), undefined, 'E ignores 3-hop route to D when maxRouteHops=2');

  const { fulfillment: fC, condition: cC } = H.condition();
  fulfillments.set(cC.toString('hex'), fC);
  const replyEtoC = IlpPacket.deserializeIlpPacket(await eve.sendData(IlpPacket.serializeIlpPrepare({
    amount: '50000', destination: `${infoC.ilpAddress}.ok`, expiresAt: new Date(Date.now() + 40_000), executionCondition: cC, data: Buffer.alloc(0),
  })));
  assert.equal(replyEtoC.type, IlpPacket.Type.TYPE_ILP_FULFILL, 'E routes 2 hops to C');

  const { condition: cD } = H.condition();
  const replyEtoD = IlpPacket.deserializeIlpPacket(await eve.sendData(IlpPacket.serializeIlpPrepare({
    amount: '50000', destination: `${infoD.ilpAddress}.blocked`, expiresAt: new Date(Date.now() + 50_000), executionCondition: cD, data: Buffer.alloc(0),
  })));
  assert.equal(replyEtoD.type, IlpPacket.Type.TYPE_ILP_REJECT);
  assert.equal(replyEtoD.data.code, 'F02', 'E rejects 3-hop route beyond maxRouteHops with F02');
  assert.equal(A.cluster.forked || B.cluster.forked || C.cluster.forked || D.cluster.forked || E.cluster.forked, false);
});

// ---------------------------------------------------------------------------
// 3. Dishonest / invalid / expired / drained / closed transit channel rejection
// ---------------------------------------------------------------------------
test('channel-bonded route verification: rejects missing, wrong-endpoint, expired, drained, and closed transit channels', () => {
  const T0 = 1_800_000_000_000;
  const KEY = { pub: `ED${'11'.repeat(32)}`, epoch: 1, members: ['ed1', 'ed2', 'ed3'], threshold: 2 };
  const CH_AB = 'B'.repeat(64);
  const CH_BC = 'C'.repeat(64);
  const cfg = makeConfig({
    masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, clusterHopWindowMs: 4000,
    maxClusterPeers: 1, maxRouteHops: 4, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', reserveDrops: '20000000',
  });
  const s = initialState();
  const bKeyPair = edPair();
  const alice = H.channelKeys();
  const chAlice = 'A'.repeat(64);
  let lcl = 100;
  const baseFacts = (extra = {}) => ({
    ledgerIndex: 10, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'],
    channels: [
      H.channelFact(chAlice, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 }),
      { id: CH_AB, account: A_ACCOUNT, destination: B_ACCOUNT, destinationTag: null, publicKey: KEY.pub, amount: '5000000', balance: '0', settleDelay: 3600, expiration: null },
    ],
    ...extra,
  });
  const go = (ts, inputs = [], facts = null) => {
    const rc = processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts });
    signAllIntents(rc);
    return rc;
  };

  // Seed Alice and neighbour B with an open channel A -> B (occupying A's 1 maxClusterPeers slot).
  go(T0, [{ peer: H.PEER_A, raw: H.claimInput(chAlice, 10_000_000, alice.privateKey) }], baseFacts({
    domains: { [B_ACCOUNT]: `everlink:${bKeyPair.publicKey};sim://b` },
  }));

  // B announces route to C backed by CH_BC.
  let bRound = 1;
  const announce = () => ({
    mailboxes: {
      [B_ACCOUNT]: signedPage(bKeyPair, {
        round: bRound++,
        routes: [{ target: C_ACCOUNT, path: [C_ACCOUNT], channels: [CH_BC] }],
      }, { owner: B_ACCOUNT, reader: A_ACCOUNT }),
    },
  });

  go(T0 + 1, [], baseFacts(announce()));
  assert.ok(s.routeChannelsWanted[CH_BC], 'A queued CH_BC for ledger verification');

  const sendToC = (id, ts) => {
    const { condition } = H.condition();
    const rc = go(ts, [{ peer: H.PEER_A, raw: H.prepareInput(id, { amount: 10_000, destination: `${cfg.ilpAddress}.${C_ACCOUNT}.bob`, expiresAt: ts + 40_000, condition }) }]);
    const out = H.outputsTo(rc, H.PEER_A)[0];
    return out ? H.decodeOut(out) : null;
  };

  // While verification is pending, A answers T01 verifying channel path on ledger.
  const pendingReply = sendToC('p0', T0 + 2);
  assert.equal(pendingReply.type, IlpPacket.Type.TYPE_ILP_REJECT);
  assert.equal(pendingReply.data.code, 'T01');
  assert.match(pendingReply.data.message, /verifying channel path on ledger/);

  // 1) Missing channel on ledger -> rejected F02.
  go(T0 + 3, [], baseFacts({ routeChannels: { [CH_BC]: { missing: true } } }));
  let r = sendToC('p1', T0 + 4);
  assert.equal(r.data.code, 'F02', 'missing channel rejected F02');

  // 2) Wrong source account -> rejected F02.
  go(T0 + 5, [], baseFacts({ routeChannels: { [CH_BC]: { account: E_ACCOUNT, destination: C_ACCOUNT, amount: '2000000', balance: '0', settleDelay: 3600, expiration: null } } }));
  r = sendToC('p2', T0 + 6);
  assert.equal(r.data.code, 'F02', 'wrong channel owner rejected F02');

  // 3) Wrong destination account -> rejected F02.
  go(T0 + 7, [], baseFacts({ routeChannels: { [CH_BC]: { account: B_ACCOUNT, destination: D_ACCOUNT, amount: '2000000', balance: '0', settleDelay: 3600, expiration: null } } }));
  r = sendToC('p3', T0 + 8);
  assert.equal(r.data.code, 'F02', 'wrong channel destination rejected F02');

  // 4) Expired channel -> rejected F02.
  go(T0 + 9, [], baseFacts({ routeChannels: { [CH_BC]: { account: B_ACCOUNT, destination: C_ACCOUNT, amount: '2000000', balance: '0', settleDelay: 3600, expiration: T0 } } }));
  r = sendToC('p4', T0 + 10);
  assert.equal(r.data.code, 'F02', 'expired transit channel rejected F02');

  // 5) Drained channel (amount === balance) -> rejected F02.
  go(T0 + 11, [], baseFacts({ routeChannels: { [CH_BC]: { account: B_ACCOUNT, destination: C_ACCOUNT, amount: '2000000', balance: '2000000', settleDelay: 3600, expiration: null } } }));
  r = sendToC('p5', T0 + 12);
  assert.equal(r.data.code, 'F02', 'drained transit channel rejected F02');

  // 6) Valid funded channel on ledger -> accepted and forwarded into B's mailbox!
  go(T0 + 13, [], baseFacts({ ...announce(), routeChannels: { [CH_BC]: { account: B_ACCOUNT, destination: C_ACCOUNT, amount: '2000000', balance: '0', settleDelay: 3600, expiration: null } } }));
  const forwarded = sendToC('p6', T0 + 14);
  assert.equal(forwarded, null, 'valid verified route forwards packet instead of rejecting');
  assert.ok(s.mailboxes[B_ACCOUNT].entries.some((e) => e.req && e.m.t === 'ilp'), 'packet pushed to B mailbox');

  // 7) Periodic refresh invalidates route when CH_BC closes on ledger (ROUTE_CHANNEL_REFRESH_ROUNDS = 100).
  for (let i = 0; i < 101; i++) go(T0 + 15 + i, [], baseFacts(announce()));
  assert.ok(s.routeChannelsWanted[CH_BC], 'CH_BC re-queued for periodic refresh');
  go(T0 + 120, [], baseFacts({ ...announce(), routeChannels: { [CH_BC]: { missing: true } } }));
  const afterClose = sendToC('p7', T0 + 121);
  assert.equal(afterClose.data.code, 'F02', 'closed transit channel stops routing after refresh');
});

// ---------------------------------------------------------------------------
// 4. Shortest-path selection, failover, and loop prevention
// ---------------------------------------------------------------------------
test('shortest-path routing, failover on channel close, and loop prevention', () => {
  const T0 = 1_800_000_000_000;
  const KEY = { pub: `ED${'22'.repeat(32)}`, epoch: 1, members: ['ed1', 'ed2', 'ed3'], threshold: 2 };
  const CH_AB = '1'.repeat(64);
  const CH_AE = '2'.repeat(64);
  const CH_BD = '3'.repeat(64);
  const CH_EC = '4'.repeat(64);
  const CH_CD = '5'.repeat(64);
  const cfg = makeConfig({
    masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, clusterHopWindowMs: 4000,
    maxClusterPeers: 2, maxRouteHops: 4, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', reserveDrops: '20000000',
  });
  const s = initialState();
  const bPair = edPair();
  const ePair = edPair();
  const alice = H.channelKeys();
  const chAlice = 'A'.repeat(64);
  let lcl = 200;
  const baseFacts = (extra = {}) => ({
    ledgerIndex: 20, masterBalance: '50000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'],
    channels: [
      H.channelFact(chAlice, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 }),
      { id: CH_AB, account: A_ACCOUNT, destination: B_ACCOUNT, destinationTag: null, publicKey: KEY.pub, amount: '5000000', balance: '0', settleDelay: 3600, expiration: null },
      { id: CH_AE, account: A_ACCOUNT, destination: E_ACCOUNT, destinationTag: null, publicKey: KEY.pub, amount: '5000000', balance: '0', settleDelay: 3600, expiration: null },
    ],
    ...extra,
  });
  const go = (ts, inputs = [], facts = null) => {
    const rc = processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts });
    signAllIntents(rc);
    return rc;
  };

  go(T0, [{ peer: H.PEER_A, raw: H.claimInput(chAlice, 10_000_000, alice.privateKey) }], baseFacts({
    domains: {
      [B_ACCOUNT]: `everlink:${bPair.publicKey};sim://b`,
      [E_ACCOUNT]: `everlink:${ePair.publicKey};sim://e`,
    },
  }));

  // B announces 2-hop route to D ([D], [CH_BD]) plus a looping route containing A (must be rejected).
  // E announces 3-hop route to D ([C, D], [CH_EC, CH_CD]).
  go(T0 + 1, [], baseFacts({
    mailboxes: {
      [B_ACCOUNT]: signedPage(bPair, {
        round: 1,
        routes: [
          { target: D_ACCOUNT, path: [D_ACCOUNT], channels: [CH_BD] },
          { target: A_ACCOUNT, path: [C_ACCOUNT, A_ACCOUNT], channels: [CH_EC, CH_CD] }, // self-loop must be ignored
        ],
      }, { owner: B_ACCOUNT, reader: A_ACCOUNT }),
      [E_ACCOUNT]: signedPage(ePair, {
        round: 1,
        routes: [{ target: D_ACCOUNT, path: [C_ACCOUNT, D_ACCOUNT], channels: [CH_EC, CH_CD] }],
      }, { owner: E_ACCOUNT, reader: A_ACCOUNT }),
    },
    routeChannels: {
      [CH_BD]: { account: B_ACCOUNT, destination: D_ACCOUNT, amount: '3000000', balance: '0', settleDelay: 3600, expiration: null },
      [CH_EC]: { account: E_ACCOUNT, destination: C_ACCOUNT, amount: '3000000', balance: '0', settleDelay: 3600, expiration: null },
      [CH_CD]: { account: C_ACCOUNT, destination: D_ACCOUNT, amount: '3000000', balance: '0', settleDelay: 3600, expiration: null },
    },
  }));

  // Self-loop route to A must not appear in announcedRoutes.
  const bPeer = s.peers[s.neighbours[B_ACCOUNT]];
  assert.equal(bPeer.cluster.announcedRoutes.some((r) => r.target === A_ACCOUNT), false, 'looping route rejected on applyMailbox');

  // Shortest path (2 hops via B) is chosen over 3 hops via E.
  const info1 = handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' }));
  const best1 = info1.peering.routes.find((r) => r.target === D_ACCOUNT);
  assert.equal(best1.nextHop, B_ACCOUNT);
  assert.equal(best1.hops, 2);

  const { condition: c1 } = H.condition();
  go(T0 + 2, [{ peer: H.PEER_A, raw: H.prepareInput('s1', { amount: 20_000, destination: `${cfg.ilpAddress}.${D_ACCOUNT}.bob`, expiresAt: T0 + 40_000, condition: c1 }) }]);
  assert.ok(s.mailboxes[B_ACCOUNT].entries.some((e) => e.req && e.m.t === 'ilp'), 'packet routed via shorter 2-hop B');
  assert.equal((s.mailboxes[E_ACCOUNT].entries || []).filter((e) => e.req && e.m.t === 'ilp').length, 0);

  // When CH_BD closes, A automatically fails over to 3-hop route via E!
  go(T0 + 3, [], baseFacts({ routeChannels: { [CH_BD]: { missing: true } } }));
  const info2 = handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' }));
  const best2 = info2.peering.routes.find((r) => r.target === D_ACCOUNT);
  assert.equal(best2.nextHop, E_ACCOUNT);
  assert.equal(best2.hops, 3);

  const { condition: c2 } = H.condition();
  go(T0 + 4, [{ peer: H.PEER_A, raw: H.prepareInput('s2', { amount: 20_000, destination: `${cfg.ilpAddress}.${D_ACCOUNT}.bob`, expiresAt: T0 + 40_000, condition: c2 }) }]);
  assert.ok(s.mailboxes[E_ACCOUNT].entries.some((e) => e.req && e.m.t === 'ilp'), 'packet failed over to 3-hop E');

  // Upstream loop prevention: a packet arriving FROM neighbour E cannot route back through E!
  const chFromE = 'E'.repeat(64);
  const { condition: c3 } = H.condition();
  const prepFromE = IlpPacket.serializeIlpPrepare({
    amount: '10000', destination: `${cfg.ilpAddress}.${D_ACCOUNT}.bob`,
    expiresAt: new Date(T0 + 45_000), executionCondition: c3, data: Buffer.alloc(0),
  });
  const eClaimSig = claims.signClaim({ channel: chFromE, amount: '50000', privateKey: ePair.privateKey });
  go(T0 + 5, [], baseFacts({
    channels: [
      H.channelFact(chAlice, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 }),
      { id: CH_AB, account: A_ACCOUNT, destination: B_ACCOUNT, destinationTag: null, publicKey: KEY.pub, amount: '5000000', balance: '0', settleDelay: 3600, expiration: null },
      { id: CH_AE, account: A_ACCOUNT, destination: E_ACCOUNT, destinationTag: null, publicKey: KEY.pub, amount: '5000000', balance: '0', settleDelay: 3600, expiration: null },
      H.channelFact(chFromE, { account: E_ACCOUNT, publicKey: ePair.publicKey, amount: 5_000_000 }),
    ],
    mailboxes: {
      [E_ACCOUNT]: signedPage(ePair, {
        round: 2, seq: 2,
        routes: [{ target: D_ACCOUNT, path: [C_ACCOUNT, D_ACCOUNT], channels: [CH_EC, CH_CD] }],
        entries: [
          { seq: 1, m: { t: 'claim', ch: chFromE, amt: '50000' }, csig: eClaimSig },
          { seq: 2, m: { t: 'ilp', id: 'fromE', p: prepFromE.toString('base64') } },
        ],
      }, { owner: E_ACCOUNT, reader: A_ACCOUNT }),
    },
  }));
  const replyToE = s.mailboxes[E_ACCOUNT].entries.find((e) => e.m.t === 'ilp' && e.m.id === 'fromE');
  assert.ok(replyToE, 'A answered E');
  const decoded = H.decodeOut(replyToE.m);
  assert.equal(decoded.type, IlpPacket.Type.TYPE_ILP_REJECT);
  assert.equal(decoded.data.code, 'F02', 'refuses to bounce packet back through upstream neighbour E');
});

// ---------------------------------------------------------------------------
// 5. Production XahauBridge 3-cluster peering & reducePeeringVotes partial failure
// ---------------------------------------------------------------------------
test('reducePeeringVotes: preserves independent neighbours on partial node failures and enforces majority for unsigned domains', () => {
  const bPair = edPair();
  const cPair = edPair();
  const pageB1 = signedPage(bPair, { round: 5, seq: 1, balance: '100' }, { owner: B_ACCOUNT, reader: A_ACCOUNT });
  const pageB2 = signedPage(bPair, { round: 6, seq: 2, balance: '200' }, { owner: B_ACCOUNT, reader: A_ACCOUNT });
  const pageC1 = signedPage(cPair, { round: 9, seq: 1, balance: '50' }, { owner: C_ACCOUNT, reader: A_ACCOUNT });

  const votes = [
    // Node 0: missed B's page, saw C's page, saw B's domain
    { sender: 'n0', data: { domains: { [B_ACCOUNT]: 'everlink:EDB;wss://b:1', [D_ACCOUNT]: 'everlink:EDD;wss://d:1' }, mailboxes: { [C_ACCOUNT]: pageC1 } } },
    // Node 1: saw B at round 5, saw C's page, saw B's domain
    { sender: 'n1', data: { domains: { [B_ACCOUNT]: 'everlink:EDB;wss://b:1' }, mailboxes: { [B_ACCOUNT]: pageB1, [C_ACCOUNT]: pageC1 } } },
    // Node 2: saw B at round 6 (fresher!), missed C's page, saw no domains
    { sender: 'n2', data: { mailboxes: { [B_ACCOUNT]: pageB2 } } },
  ];

  const reduced = reducePeeringVotes(votes, 3);
  assert.ok(reduced, 'reduced peering vote is non-null');
  // Unsigned domains: B had 2/3 majority -> kept; D had only 1/3 -> dropped.
  assert.deepEqual(reduced.domains, { [B_ACCOUNT]: 'everlink:EDB;wss://b:1' });
  // Threshold-signed mailboxes: BOTH B (fresher round 6) AND C (even though node 2 missed it) are preserved!
  assert.equal(reduced.mailboxes[B_ACCOUNT].head.round, 6);
  assert.equal(reduced.mailboxes[C_ACCOUNT].head.round, 9);
});

test('XahauBridge 3-cluster peering: verifies transit channel via xrplApi.getLedgerEntry and routes Alice -> A -> B -> C -> Bob', async (t) => {
  const SIGNERS = ['rSignerA111111111111111111111111111', 'rSignerB111111111111111111111111111', 'rSignerC111111111111111111111111111'];
  const SIGNER_LIST = { LedgerEntryType: 'SignerList', SignerQuorum: 2, SignerEntries: SIGNERS.map((a) => ({ SignerEntry: { Account: a, SignerWeight: 1 } })) };
  const MOMENT = 3600;
  const mock = new MockXahau();
  const clustersByEndpoint = new Map();
  let ledgerEntryLookups = 0;

  function fakeEvp() {
    class VoteContext {
      constructor(ctx) { this.ctx = ctx; this.n = 0; this.elections = new Map(); }
      getUniqueNumber() { return this.n++; }
      election(name) { if (!this.elections.has(name)) this.elections.set(name, { votes: [], waiters: [] }); return this.elections.get(name); }
      feedUnlMessage(sender, msg) { const { e, d } = JSON.parse(msg.toString()); const el = this.election(e); el.votes.push({ sender, data: d }); el.waiters.forEach((w) => w()); }
      async subscribe(name, elector) { return this._collect(this.election(name), elector); }
      async vote(name, votes, elector) { const el = this.election(name); await this.ctx.unl.send(JSON.stringify({ e: name, d: votes[0] })); return this._collect(el, elector); }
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
          accountDomain: async (a) => { const i = mock.accountInfo(a); return i ? i.domain : null; },
          getLedgerEntry: async (id) => {
            ledgerEntryLookups += 1;
            const c = mock.channels.get(String(id).toUpperCase());
            if (!c) return null;
            return {
              LedgerEntryType: 'PayChannel', index: c.id, Account: c.account, Destination: c.destination,
              Amount: String(c.amount), Balance: String(c.balance), SettleDelay: c.settleDelay, PublicKey: c.publicKey,
              Expiration: c.expiration ? Math.floor((c.expiration - 946684800000) / 1000) : undefined,
            };
          },
          getTxnInfo: async (hash) => {
            const v = mock.validated.find((x) => x.hash === hash);
            if (!v) throw new Error('txnNotFound');
            const rec = mock.txByHash.get(hash);
            return { ...(rec ? rec.tx : {}), hash, validated: true, meta: { TransactionResult: v.resultCode }, ledger_index: v.ledgerIndex };
          },
        };
        this.xrplAcc = {
          getInfo: async () => { const info = mock.accountInfo(address) || { balance: '0', domain: null }; return { Balance: info.balance, ...(info.domain ? { Domain: Buffer.from(info.domain, 'utf8').toString('hex').toUpperCase() } : {}) }; },
          getAccountObjects: async ({ type }) => {
            if (type === 'signer_list') return [SIGNER_LIST];
            if (type !== 'payment_channel') return [];
            return mock.accountChannels(address, { both: true }).map((c) => ({
              LedgerEntryType: 'PayChannel', index: c.id, Account: c.account, Destination: c.destination,
              DestinationTag: c.destinationTag === null ? undefined : c.destinationTag, PublicKey: c.publicKey,
              Amount: c.amount, Balance: c.balance, SettleDelay: c.settleDelay,
              Expiration: c.expiration ? Math.floor((c.expiration - 946684800000) / 1000) : undefined,
            }));
          },
          getTrustLines: async () => [{ currency: 'EVR', balance: String(mock.evr(address)) }],
          getAccountTrx: async (minLedger) => mock.validated.filter((v) => v.ledgerIndex >= minLedger).map((v) => {
            const rec = mock.txByHash.get(v.hash);
            return { tx: { ...rec.tx, hash: v.hash }, meta: { TransactionResult: v.resultCode }, validated: true, ledger_index: v.ledgerIndex };
          }),
        };
      }
      async init() { this.signerListInfo = { signerQuorum: SIGNER_LIST.SignerQuorum, signerList: SIGNER_LIST.SignerEntries.map((e) => ({ account: e.SignerEntry.Account, weight: e.SignerEntry.SignerWeight })) }; }
      async deinit() {}
      getValidatedTransactions() { return mock.validated.map((v) => ({ hash: v.hash, resultCode: v.resultCode })); }
      getPendingTransactions() { return mock.pendingValidation.map((v) => ({ hash: v.hash })); }
      async multiSignAndSubmitTransaction(tx) {
        const key = JSON.stringify(tx);
        const r = mock.submitMultisigned(tx, key);
        const votes = await this.voteContext.vote(`txSubmit${this.voteContext.getUniqueNumber()}`, [r], new AllVoteElector(this.hpContext.getContractUnl().length, 50));
        return votes[0].data;
      }
    }
    const BASE_IDX = Math.floor(Date.now() / 1000) - 3000;
    class EvernodeContext {
      constructor(x) { this.xrplContext = x; }
      getEvernodeConfig() { return { momentSize: MOMENT, momentBaseInfo: { baseIdx: BASE_IDX, baseTransitionMoment: 0 } }; }
      async deinit() {}
    }
    class ClusterContext {
      constructor(e) { this.evernodeContext = e; this.clusterManager = { increaseLifeMoments() {}, persist() {} }; }
      async init() {}
      async deinit() {}
    }
    class NomadContext {
      constructor(c, o) { this.clusterContext = c; this.options = o; }
      async init() {}
      async extend() {}
      async deinit() {}
    }
    return { VoteContext, AllVoteElector, HotPocketContext, XrplContext, EvernodeContext, ClusterContext, NomadContext };
  }

  const mkCluster = (account, tag, maxClusterPeers) => {
    mock.fund(account, 60_000_000n); mock.fundEvr(account, 25);
    const config = makeConfig({
      masterAddress: account, feeBps: 50, maxClusterPeers, maxRouteHops: 4,
      minExpiryWindowMs: 300, clusterHopWindowMs: 2000, outChannelDrops: '3000000', neighbourBalanceCapDrops: '2000000', lastWillGraceRounds: 3,
    });
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), `everlink-mh-${tag}-`));
    const bridge = new XahauBridge({
      masterAddress: account, network: 'testnet', evrIssuer: config.evrIssuer, factsEvery: 1, nomadEvery: 1000,
      nomad: { targetNodeCount: 3, lifeIncrMomentMinLimit: 2 }, evp: fakeEvp(), cacheDir,
      keyDir: (ctx) => path.join(cacheDir, ctx.publicKey.slice(0, 12)),
    });
    const cluster = new SimCluster({ nodeCount: 3, roundTimeMs: 30, handler: (ctx) => runRound(ctx, { stateDir: ctx.sim.stateDir, config, bridge }) });
    bridge._neighbourClient = async (endpoint) => {
      const target = clustersByEndpoint.get(endpoint);
      if (!target) return null;
      const me = `ed${crypto.createHash('sha256').update(`${tag}|${endpoint}|${Math.random()}`).digest('hex')}`;
      target.connectUser(me, { emit() {} });
      return {
        submitContractReadRequest: (text) => target.readRequest(me, text),
        submitContractInput: async (text) => {
          const status = target.queueInput(me, text).then(() => ({ status: 'accepted', ledgerSeqNo: 0 }), (e) => ({ status: 'rejected', reason: String(e) }));
          return { hash: 'x', submissionStatus: status };
        },
        close: async () => target.disconnectUser(me),
      };
    };
    const nodes = cluster.nodes.map((n, i) => ({
      pubkey: n.publicKey, signerAddress: SIGNERS[i], isUnl: true, isQuorum: true,
      lifeMoments: 20, targetLifeMoments: 20, maxLifeMoments: 0, createdOnTimestamp: Date.now(),
      host: `rHost${i}`, name: n.publicKey, owner: 0, status: { status: 1, onLcl: 0 }, domain: `node${i}.${tag}.test`, userPort: 26201,
    }));
    for (const n of cluster.nodes) fs.writeFileSync(path.join(n.stateDir, 'cluster.json'), JSON.stringify({ initialized: true, nodes, pendingNodes: [] }));
    for (const n of nodes) clustersByEndpoint.set(`wss://${n.domain}:${n.userPort}`, cluster);
    for (const [i, n] of cluster.nodes.entries()) mock.addLease(n.publicKey, { host: `rHost${i}`, expiresAt: Date.now() + 20 * MOMENT * 1000, evrPerMoment: 0.000001 });
    cluster.on('error', (e) => { throw e; });
    return { cluster, bridge, config, account, master: account };
  };

  const A = mkCluster(A_ACCOUNT, 'a', 1);
  const B = mkCluster(B_ACCOUNT, 'b', 1);
  const C = mkCluster(C_ACCOUNT, 'c', 0);
  t.after(async () => { await A.cluster.stop(); await B.cluster.stop(); await C.cluster.stop(); });

  const mkPl = (s) => new HotPocketPlugin({ keys: edKeys(), servers: ['sim://c'], createClient: async ({ keys }) => new SimClient(s.cluster, keys) });
  const alice = mkPl(A); const relay = mkPl(B); const bob = mkPl(C);
  await alice.connect(); await relay.connect(); await bob.connect();
  t.after(async () => { await alice.disconnect(); await relay.disconnect(); await bob.disconnect(); });

  const fulfillments = new Map();
  bob.registerDataHandler(async (buf) => {
    const p = IlpPacket.deserializeIlpPrepare(buf);
    const f = fulfillments.get(p.executionCondition.toString('hex'));
    if (!f) return IlpPacket.serializeIlpReject({ code: 'F06', triggeredBy: 'g.bob', message: 'nope', data: Buffer.alloc(0) });
    return IlpPacket.serializeIlpFulfill({ fulfillment: f, data: Buffer.alloc(0) });
  });

  A.cluster.start(); B.cluster.start(); C.cluster.start();
  await waitFor(A.cluster, () =>
    mock.accountInfo(A_ACCOUNT).domain && mock.accountInfo(B_ACCOUNT).domain && mock.accountInfo(C_ACCOUNT).domain,
  60);

  await fundPeer(A, mock, alice, 3_000_000);
  await fundPeer(B, mock, relay, 1_000_000);
  await bob.setPayoutAddress('rBobPayoutAddress1111111111111111');
  await sleepRounds(C.cluster, 2);

  const infoB = await relay.getInfo(); const infoC = await bob.getInfo();
  const chOf = (src, dst) => [...mock.channels.values()].find((c) => c.account === src && c.destination === dst);
  for (let i = 0; i < 40 && !(chOf(A_ACCOUNT, B_ACCOUNT) && chOf(B_ACCOUNT, C_ACCOUNT)); i++) {
    if (!chOf(A_ACCOUNT, B_ACCOUNT)) await alice.sendData(makeProbe(`${infoB.connectorAddress}.p`));
    if (!chOf(B_ACCOUNT, C_ACCOUNT)) await relay.sendData(makeProbe(`${infoC.connectorAddress}.p`));
    await sleepRounds(A.cluster, 2);
  }
  assert.ok(chOf(A_ACCOUNT, B_ACCOUNT) && chOf(B_ACCOUNT, C_ACCOUNT), 'channels A->B and B->C opened through XahauBridge');

  let route = null;
  for (let i = 0; i < 40 && !route; i++) {
    route = ((await alice.getInfo()).peering.routes || []).find((r) => r.target === C_ACCOUNT);
    if (!route) await sleepRounds(A.cluster, 2);
  }
  assert.ok(route && route.nextHop === B_ACCOUNT && route.hops === 2, 'XahauBridge verified route to C via B');
  assert.ok(ledgerEntryLookups > 0, 'XahauBridge queried xrplApi.getLedgerEntry for transit channel');

  const { fulfillment, condition } = H.condition();
  fulfillments.set(condition.toString('hex'), fulfillment);
  const reply = IlpPacket.deserializeIlpPacket(await alice.sendData(IlpPacket.serializeIlpPrepare({
    amount: '300000', destination: `${infoC.ilpAddress}.x`, expiresAt: new Date(Date.now() + 40_000), executionCondition: condition, data: Buffer.alloc(0),
  })));
  assert.equal(reply.type, IlpPacket.Type.TYPE_ILP_FULFILL, 'payment fulfilled across 3 clusters via XahauBridge');
  assert.equal(chOf(A_ACCOUNT, C_ACCOUNT), undefined, 'no direct A -> C channel');
  assert.equal(A.cluster.forked || B.cluster.forked || C.cluster.forked, false);
});

// ---------------------------------------------------------------------------
// 6. Automatic neighbour succession carry-over (B -> B')
// ---------------------------------------------------------------------------
test('automatic neighbour succession carry-over: B hands over to heir B\', A closes ch_AB, inherits balance at B\', and spends it', async (t) => {
  const mock = new MockXahau();
  const stewardKeys = edKeys();
  const A = createSimConnector({
    mock, masterAddress: A_ACCOUNT, roundTimeMs: 25, startLcl: 1000,
    config: { feeBps: 100, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', minExpiryWindowMs: 500, clusterHopWindowMs: 3000 },
  });
  const B = createSimConnector({
    mock, masterAddress: B_ACCOUNT, roundTimeMs: 25, startLcl: 2000,
    config: { feeBps: 100, stewardKey: stewardKeys.publicKey, successionNoticeSec: 1, minExpiryWindowMs: 500, clusterHopWindowMs: 3000, lastWillGraceRounds: 5 },
  });
  const B2 = createSimConnector({
    mock, masterAddress: B2_ACCOUNT, roundTimeMs: 25, startLcl: 3000,
    config: { feeBps: 100, predecessorAddress: B_ACCOUNT, minExpiryWindowMs: 500, clusterHopWindowMs: 3000 },
  });
  t.after(async () => { await A.cluster.stop(); await B.cluster.stop(); await B2.cluster.stop(); });

  A.cluster.start(); B.cluster.start(); B2.cluster.start();
  const mkPl = (s, k = edKeys()) => new HotPocketPlugin({ keys: k, servers: ['sim://c'], createClient: async ({ keys }) => new SimClient(s.cluster, keys) });
  const alice = mkPl(A);
  const bobKeys = edKeys();
  const bobAtB = mkPl(B, bobKeys);
  const bobAtB2 = mkPl(B2, bobKeys);
  const stewardAtB = new SimClient(B.cluster, stewardKeys);
  await alice.connect(); await bobAtB.connect(); await bobAtB2.connect(); await stewardAtB.connect();
  t.after(async () => { await alice.disconnect(); await bobAtB.disconnect(); await bobAtB2.disconnect(); await stewardAtB.close(); });

  const fulfillments = new Map();
  let bobRejects = true;
  const handler = async (buf) => {
    const p = IlpPacket.deserializeIlpPrepare(buf);
    if (bobRejects) return IlpPacket.serializeIlpReject({ code: 'F06', triggeredBy: 'g.bob', message: 'reject to leave balance', data: Buffer.alloc(0) });
    return IlpPacket.serializeIlpFulfill({ fulfillment: fulfillments.get(p.executionCondition.toString('hex')), data: Buffer.alloc(0) });
  };
  bobAtB.registerDataHandler(handler);
  bobAtB2.registerDataHandler(handler);

  await waitFor(A.cluster, () =>
    mock.accountInfo(A_ACCOUNT).domain && mock.accountInfo(B_ACCOUNT).domain && mock.accountInfo(B2_ACCOUNT).domain,
  60);

  await fundPeer(A, mock, alice, 5_000_000);
  await bobAtB.setPayoutAddress('rBobPayoutAddress1111111111111111');
  await bobAtB2.setPayoutAddress('rBobPayoutAddress1111111111111111');
  await sleepRounds(B.cluster, 2);
  const infoB = await bobAtB.getInfo();
  const infoB2 = await bobAtB2.getInfo();

  // Send a rejected packet from Alice -> A -> B -> Bob so A opens ch_AB and ends up holding 99,000 drops free balance at B!
  let gotF06 = false;
  for (let i = 0; i < 35 && !gotF06; i++) {
    const { condition } = H.condition();
    const r = IlpPacket.deserializeIlpPacket(await alice.sendData(IlpPacket.serializeIlpPrepare({
      amount: '100000', destination: `${infoB.ilpAddress}.x`, expiresAt: new Date(Date.now() + 40_000), executionCondition: condition, data: Buffer.alloc(0),
    })));
    if (r.type === IlpPacket.Type.TYPE_ILP_REJECT && r.data.code === 'F06') gotF06 = true;
    else await sleepRounds(A.cluster, 2);
  }
  assert.ok(gotF06, 'rejected packet leaves 99,000 drops free balance for A at B');
  await sleepRounds(A.cluster, 4);

  let nbAtA = (await alice.getInfo()).peering.neighbours.find((n) => n.account === B_ACCOUNT);
  assert.equal(nbAtA.oursThere.balance, '99000', 'A holds 99,000 drops free at B before succession');
  const chABId = nbAtA.channel.id;
  assert.ok(mock.channels.has(chABId), 'ch_AB exists before succession');

  // Steward names B2 as B's heir (1s notice).
  await stewardAtB.submitContractInput(JSON.stringify({
    t: 'succeed', addr: B2_ACCOUNT, nodes: [{ domain: 'b2.example.org', userPort: 26203 }],
  }));

  // Wait for B to hand over and A to inherit the 99,000 drops at B2!
  let nb2AtA = null;
  for (let i = 0; i < 160; i++) {
    const peA = (await alice.getInfo()).peering;
    nb2AtA = peA.neighbours.find((n) => n.account === B2_ACCOUNT);
    if (nb2AtA && BigInt(nb2AtA.oursThere.balance) >= 99_000n && nb2AtA.present) break;
    await sleepRounds(A.cluster, 2);
  }
  assert.ok(nb2AtA && nb2AtA.oursThere.balance === '99000', `expected A to inherit 99,000 drops at B2, got ${JSON.stringify(nb2AtA)}`);

  // A should have begun/completed closing ch_AB (expiration set or closed on ledger).
  const chABAfter = mock.channels.get(chABId);
  assert.ok(!chABAfter || chABAfter.expiration !== null, 'A automatically closed ch_AB when B handed over');

  // Now Bob accepts at B2; Alice pays Bob 50,000 drops (49,500 after A's fee) — A spends its inherited 99,000 balance at B2 without opening any channel to B2!
  bobRejects = false;
  const { fulfillment, condition } = H.condition();
  fulfillments.set(condition.toString('hex'), fulfillment);
  const payReply = IlpPacket.deserializeIlpPacket(await alice.sendData(IlpPacket.serializeIlpPrepare({
    amount: '50000', destination: `${infoB2.ilpAddress}.paid`, expiresAt: new Date(Date.now() + 40_000), executionCondition: condition, data: Buffer.alloc(0),
  })));
  assert.equal(payReply.type, IlpPacket.Type.TYPE_ILP_FULFILL, 'Alice paid Bob at heir B2 spending A\'s inherited balance');
  await sleepRounds(A.cluster, 4);

  nb2AtA = (await alice.getInfo()).peering.neighbours.find((n) => n.account === B2_ACCOUNT);
  assert.equal(nb2AtA.channel, null, 'spent inherited balance first without needing a new channel to B2');
  assert.equal(nb2AtA.oursThere.balance, '49500', '49,500 drops remaining of the 99,000 inherited balance');
  assert.equal(A.cluster.forked || B.cluster.forked || B2.cluster.forked, false);
});

// ---------------------------------------------------------------------------
// 7. Ledger-verified neighbour payouts (honest confirmation vs lying payout hash)
// ---------------------------------------------------------------------------
test('ledger-verified neighbour payouts: honest payment restores cap headroom without double-counting; fake payout hash is written down and trips hard mismatch at cap', () => {
  const T0 = 1_800_000_000_000;
  const KEY = { pub: `ED${'33'.repeat(32)}`, epoch: 1, members: ['ed1', 'ed2', 'ed3'], threshold: 2 };
  const CH_AB = '6'.repeat(64);
  const cfg = makeConfig({
    masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, clusterHopWindowMs: 4000,
    outChannelDrops: '5000000', neighbourBalanceCapDrops: '500000', reserveDrops: '20000000',
  });

  // Helper to construct cluster A having signed 400,000 drops at B (held as free balance at B after a rejection).
  function makeScenario(claimedDrops = '400000') {
    const s = initialState();
    const bPair = edPair();
    const alice = H.channelKeys();
    const chAlice = 'A'.repeat(64);
    let lcl = 300;
    const baseFacts = (extra = {}) => ({
      ledgerIndex: 50, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'],
      channels: [
        H.channelFact(chAlice, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 }),
        { id: CH_AB, account: A_ACCOUNT, destination: B_ACCOUNT, destinationTag: null, publicKey: KEY.pub, amount: '5000000', balance: '0', settleDelay: 3600, expiration: null },
      ],
      ...extra,
    });
    const go = (ts, inputs = [], facts = null) => {
      const rc = processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts });
      signAllIntents(rc);
      return rc;
    };
    go(T0, [{ peer: H.PEER_A, raw: H.claimInput(chAlice, 10_000_000, alice.privateKey) }], baseFacts({
      domains: { [B_ACCOUNT]: `everlink:${bPair.publicKey};sim://b` },
    }));
    // Simulate A having already claimed & gotten acked for `claimedDrops` at B (all free there, unearned = claimedDrops).
    const bKey = s.neighbours[B_ACCOUNT];
    const bPeer = s.peers[bKey];
    s.outChannels[CH_AB].claimed = claimedDrops;
    bPeer.cluster.acked[CH_AB] = claimedDrops;
    bPeer.cluster.at.claimed = claimedDrops;
    bPeer.cluster.at.balance = claimedDrops;
    go(T0 + 1, [], baseFacts({
      mailboxes: { [B_ACCOUNT]: signedPage(bPair, { round: 1, balance: claimedDrops }, { owner: B_ACCOUNT, reader: A_ACCOUNT }) },
    }));
    const readInfo = () => handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' }));
    return { s, bPair, bPeer, go, baseFacts, readInfo };
  }

  // Case A: Honest neighbour pays A 400,000 drops on-ledger.
  {
    const { s, bPair, go, baseFacts, readInfo } = makeScenario('400000');
    const poolBefore = BigInt(readInfo().pool.poolValue);
    assert.equal(readInfo().peering.neighbours[0].oursThere.unearned, '400000');

    // B announces payout TX_REAL in its signed page and lowers B's reported balance to 0.
    const txHash = 'F'.repeat(64);
    go(T0 + 2, [], baseFacts({
      mailboxes: {
        [B_ACCOUNT]: signedPage(bPair, {
          round: 2, seq: 1, balance: '0',
          entries: [{ seq: 1, m: { t: 'payout', status: 'validated', amt: '400000', tx: txHash } }],
        }, { owner: B_ACCOUNT, reader: A_ACCOUNT }),
      },
    }));

    // Before ledger verification: paidOut=400000 (pool no longer counts it at B), BUT unearned is STILL 400000 (word alone never restores cap headroom!).
    let nb = readInfo().peering.neighbours[0];
    assert.equal(nb.oursThere.paidOut, '400000');
    assert.equal(nb.oursThere.verifiedPaidOut, '0');
    assert.equal(nb.oursThere.unearned, '400000', 'unverified payout word must NOT restore cap headroom');
    assert.ok(s.neighbourPayoutsWanted[txHash], 'payout hash queued for ledger verification');

    // Now the ledger confirms TX_REAL landed in A's account (+400,000 to masterBalance as well).
    go(T0 + 3, [], baseFacts({
      masterBalance: '40400000',
      neighbourPayouts: [{ hash: txHash, account: B_ACCOUNT, ok: true, amount: '400000' }],
    }));
    nb = readInfo().peering.neighbours[0];
    assert.equal(nb.oursThere.verifiedPaidOut, '400000');
    assert.equal(nb.oursThere.unearned, '0', 'ledger-verified payout restores cap headroom');
    assert.equal(s.neighbourPayoutsWanted[txHash], undefined);
    // Pool value must be conserved (no double subtraction of paidOut + verifiedPaidOut!).
    assert.equal(BigInt(readInfo().pool.poolValue), poolBefore, 'poolValue conserved with no double subtraction');
  }

  // Case B: Dishonest neighbour announces a fake payout of 500,000 (= cap) that never lands on-ledger.
  {
    const { s, bPair, bPeer, go, baseFacts, readInfo } = makeScenario('500000');
    const fakeHash = 'E'.repeat(64);
    go(T0 + 2, [], baseFacts({
      mailboxes: {
        [B_ACCOUNT]: signedPage(bPair, {
          round: 2, seq: 1, balance: '0',
          entries: [{ seq: 1, m: { t: 'payout', status: 'validated', amt: '500000', tx: fakeHash } }],
        }, { owner: B_ACCOUNT, reader: A_ACCOUNT }),
      },
    }));
    assert.equal(readInfo().peering.neighbours[0].oursThere.unearned, '500000', 'fake payout does not free cap headroom');
    assert.equal(bPeer.cluster.mismatch || null, null);

    // Bridge reports fakeHash was never found on ledger (lost).
    go(T0 + 3, [], baseFacts({
      neighbourPayouts: [{ hash: fakeHash, account: B_ACCOUNT, ok: false, lost: true }],
    }));
    const nb = readInfo().peering.neighbours[0];
    assert.equal(nb.oursThere.paidOut, '0', 'fake payout removed from paidOut');
    assert.equal(nb.oursThere.writtenDown, '500000', 'fake payout reclassified as writtenDown loss');
    assert.ok(bPeer.cluster.mismatch && bPeer.cluster.mismatch.hard === true, 'reaches cap and triggers permanent hard mismatch');
  }
});

// ---------------------------------------------------------------------------
// 8. Audit regression tests
// ---------------------------------------------------------------------------
test('audit regressions: info.present with high startLcl, triggeredBy prefix, lowercase sendClaim + disconnect, maxClusterPeers cap + idle eviction, byte-identical claims.js', async (t) => {
  // 8a. Byte-identical claims.js between contract and plugin
  const contractClaims = fs.readFileSync(path.join(__dirname, '..', 'contract', 'src', 'core', 'claims.js'));
  const pluginClaims = fs.readFileSync(path.join(__dirname, '..', 'plugin', 'src', 'claims.js'));
  assert.equal(Buffer.compare(contractClaims, pluginClaims), 0, 'contract/src/core/claims.js and plugin/src/claims.js must be byte-identical');

  // 8b. info.peering.neighbours[].present respects state.lastLcl even with startLcl = 5000 (state.rounds << lclSeqNo)
  // AND 8c. triggeredBy on connector rejects equals g.everlink.<masterAddress>
  // AND 8d. planNeighbourChannels enforces maxClusterPeers in a single round AND evicts idle channels
  {
    const T0 = 1_800_000_000_000;
    const KEY = { pub: `ED${'44'.repeat(32)}`, epoch: 1, members: ['ed1', 'ed2', 'ed3'], threshold: 2 };
    const cfg = makeConfig({
      masterAddress: A_ACCOUNT, maxClusterPeers: 1, outChannelDrops: '2000000',
      outChannelIdleRounds: 10, clusterPresenceRounds: 5, reserveDrops: '10000000',
    });
    const s = initialState();
    const bPair = edPair();
    const cPair = edPair();
    let lcl = 5000;
    const baseFacts = (extra = {}) => ({
      ledgerIndex: 100, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'],
      channels: [], ...extra,
    });
    const go = (ts, inputs = [], facts = null) => {
      const rc = processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts });
      signAllIntents(rc);
      return rc;
    };

    // Reject triggeredBy must include masterAddress (g.everlink.<masterAddress>), not bare g.everlink.
    const { condition } = H.condition();
    const rejRc = go(T0, [{ peer: H.PEER_A, raw: H.prepareInput('bad1', { amount: 1000, destination: 'g.somewhere.else', expiresAt: T0 + 30_000, condition }) }], baseFacts());
    const rej = H.decodeOut(H.outputsTo(rejRc, H.PEER_A)[0]);
    assert.equal(rej.data.code, 'F02');
    assert.equal(rej.data.triggeredBy, `g.everlink.${A_ACCOUNT}`, 'triggeredBy carries clusterPrefix');

    // Learn B and C, both sign a head at lcl ~5002 -> both present.
    go(T0 + 1, [], baseFacts({
      domains: {
        [B_ACCOUNT]: `everlink:${bPair.publicKey};sim://b`,
        [C_ACCOUNT]: `everlink:${cPair.publicKey};sim://c`,
      },
    }));
    go(T0 + 2, [], baseFacts({
      mailboxes: {
        [B_ACCOUNT]: signedPage(bPair, { round: 1 }, { owner: B_ACCOUNT, reader: A_ACCOUNT }),
        [C_ACCOUNT]: signedPage(cPair, { round: 1 }, { owner: C_ACCOUNT, reader: A_ACCOUNT }),
      },
    }));
    let info = handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' }));
    assert.equal(info.peering.neighbours.every((n) => n.present), true, 'both present right after head');

    // Request channels for BOTH B and C in the SAME round when maxClusterPeers = 1!
    s.peers[s.neighbours[B_ACCOUNT]].cluster.wantChannel = lcl;
    s.peers[s.neighbours[C_ACCOUNT]].cluster.wantChannel = lcl;
    const openRc = go(T0 + 3, [], baseFacts());
    const openIntents = openRc.intents.filter((i) => i.kind === 'openChannel');
    assert.equal(openIntents.length, 1, 'maxClusterPeers=1 allows only 1 openChannel intent in a round');
    assert.equal(openIntents[0].tx.Destination, B_ACCOUNT, 'deterministic order picks B first');

    // Advance > clusterPresenceRounds (5) with no heads from B or C -> info.present MUST flip to false despite lcl=5000+ >> rounds!
    for (let i = 0; i < 7; i++) go(T0 + 4 + i, [], baseFacts());
    info = handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' }));
    assert.equal(info.peering.neighbours.every((n) => n.present === false), true, 'info.present becomes false when silent even with startLcl=5000');

    // Idle channel eviction: B has an open channel idle for > outChannelIdleRounds/2 (idle>=6 rounds), C wants a channel, maxClusterPeers=1 -> B's channel evicted!
    const chB = '7'.repeat(64);
    const chFact = { id: chB, account: A_ACCOUNT, destination: B_ACCOUNT, destinationTag: null, publicKey: KEY.pub, amount: '2000000', balance: '0', settleDelay: 3600, expiration: null };
    s.peers[s.neighbours[B_ACCOUNT]].outChannelPending = null;
    go(T0 + 20, [], baseFacts({ channels: [chFact] }));
    s.outChannels[chB].lastClaimLcl = lcl - 8; // idle >= outChannelIdleRounds/2 (5)
    // Make C present and wanting a channel while B is idle.
    go(T0 + 21, [], baseFacts({
      channels: [chFact],
      mailboxes: { [C_ACCOUNT]: signedPage(cPair, { round: 2 }, { owner: C_ACCOUNT, reader: A_ACCOUNT }) },
    }));
    s.peers[s.neighbours[C_ACCOUNT]].cluster.wantChannel = lcl;
    const evictRc = go(T0 + 22, [], baseFacts({ channels: [chFact] }));
    const closeIntent = evictRc.intents.find((i) => i.kind === 'closeChannel' && i.channel === chB);
    assert.ok(closeIntent, 'idle neighbour channel B evicted to free slot for C');
    assert.equal(s.outChannels[chB].closePending.why, 'evicted');
  }

  // 8e. HotPocketPlugin.sendClaim works with lowercase hex channel ID and rejects cleanly on disconnect()
  {
    const mock = new MockXahau();
    const sim = createSimConnector({ mock, masterAddress: A_ACCOUNT, roundTimeMs: 25 });
    t.after(async () => { await sim.cluster.stop(); });
    sim.cluster.start();
    const plugin = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://a'], createClient: async ({ keys }) => new SimClient(sim.cluster, keys) });
    await plugin.connect();
    const keys = H.channelKeys();
    mock.fund(keys.address, 20_000_000n);
    const chUpper = mock.createChannel({ account: keys.address, destination: A_ACCOUNT, amount: 5_000_000n, publicKey: keys.publicKey });
    await sleepRounds(sim.cluster, 2);
    // Lowercase channel ID must resolve instead of hanging!
    const ack = await plugin.sendClaim({ channel: chUpper.toLowerCase(), amount: 1_000_000, privateKey: keys.privateKey });
    assert.equal(ack.ok, true, 'sendClaim resolves with lowercase 64-hex channel ID');
    assert.equal(ack.ch, chUpper);

    // Pending sendClaim rejects cleanly on disconnect() instead of leaking/hanging.
    const hangingPlugin = new HotPocketPlugin({
      keys: edKeys(),
      servers: ['sim://fake'],
      claimTimeoutMs: 60_000,
      createClient: async () => ({
        on() {},
        async connect() { return true; },
        async close() {},
        async submitContractInput() { return { submissionStatus: Promise.resolve({ status: 'accepted' }) }; },
      }),
    });
    await hangingPlugin.connect();
    const pendingClaim = hangingPlugin.sendClaim({ channel: chUpper, amount: 2_000_000, privateKey: keys.privateKey });
    await new Promise((r) => setTimeout(r, 20));
    await hangingPlugin.disconnect();
    await assert.rejects(pendingClaim, /plugin disconnected before claim_ack/);
    await plugin.disconnect();
  }
});
