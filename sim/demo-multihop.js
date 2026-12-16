#!/usr/bin/env node
'use strict';

// Narrated multi-hop demo: three autonomous 3-node Everlink clusters (9 HotPocket nodes total)
// sharing a mock Xahau ledger, wired in a line:
//
//   Alice -> Everlink A -> Everlink B -> Everlink C -> Bob
//
// Cluster A is capped at maxClusterPeers = 1 and only opens a payment channel to B.
// Cluster B keeps an open channel to C and announces C in its FROST-signed mailbox head.routes.
// Cluster A verifies B's channel to C directly on the ledger ("a route exists exactly where
// money already does"), then routes Alice's unmodified ilp-protocol-stream payment through B
// to Bob at C without ever opening a direct channel A -> C.
//
//   npm run demo:multihop

const crypto = require('crypto');
const IlpPacket = require('ilp-packet');
const { createConnection, createServer } = require('ilp-protocol-stream');
const kp = require('ripple-keypairs');
const { createSimConnector } = require('./cluster');
const { MockXahau } = require('./mock-xahau');
const { SimClient, edKeys } = require('./hotpocket-sim');
const { HotPocketPlugin } = require('../plugin/src');

const A_ACCOUNT = 'rC1usterAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B_ACCOUNT = 'rC1usterBBBBBBBBBBBBBBBBBBBBBBBBBB';
const C_ACCOUNT = 'rC1usterCCCCCCCCCCCCCCCCCCCCCCCCCC';

const XAH = (drops) => `${(Number(drops) / 1e6).toFixed(6)} XAH`;
const say = (...a) => console.log(...a);
const rounds = (cluster, n) => new Promise((resolve) => {
  let c = 0;
  const h = () => { if (++c >= n) { cluster.off('round', h); resolve(); } };
  cluster.on('round', h);
});
const waitFor = (cluster, pred, maxRounds = 60) => new Promise((resolve, reject) => {
  let c = 0;
  const h = () => {
    if (pred()) { cluster.off('round', h); resolve(c); }
    else if (++c >= maxRounds) { cluster.off('round', h); reject(new Error(`timed out after ${maxRounds} rounds`)); }
  };
  cluster.on('round', h);
});

async function main() {
  const mock = new MockXahau();
  const A = createSimConnector({
    mock, masterAddress: A_ACCOUNT, roundTimeMs: 30, startLcl: 1000,
    config: { feeBps: 25, maxClusterPeers: 1, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', minExpiryWindowMs: 1000 },
  });
  const B = createSimConnector({
    mock, masterAddress: B_ACCOUNT, roundTimeMs: 30, startLcl: 2000,
    config: { feeBps: 25, maxClusterPeers: 2, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', minExpiryWindowMs: 1000 },
  });
  const C = createSimConnector({
    mock, masterAddress: C_ACCOUNT, roundTimeMs: 30, startLcl: 3000,
    config: { feeBps: 25, maxClusterPeers: 1, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', payoutThresholdDrops: '500000', minExpiryWindowMs: 1000 },
  });

  for (const [name, s] of [['A', A], ['B', B], ['C', C]]) {
    s.cluster.on('error', (e) => { console.error(`cluster ${name} error`, e); process.exit(1); });
  }

  say('\n== Everlink Multi-Hop Demo (Alice -> A -> B -> C -> Bob) ==');
  say(`3 autonomous clusters x 3 HotPocket nodes = 9 nodes on a shared mock Xahau ledger`);
  say(`  Cluster A: ${A_ACCOUNT} (maxClusterPeers=1, fee=25 bps)`);
  say(`  Cluster B: ${B_ACCOUNT} (maxClusterPeers=2, fee=25 bps)`);
  say(`  Cluster C: ${C_ACCOUNT} (maxClusterPeers=1, fee=25 bps)\n`);

  A.cluster.start(); B.cluster.start(); C.cluster.start();

  const mkPlugin = (sim) => new HotPocketPlugin({
    keys: edKeys(),
    servers: ['sim://cluster'],
    createClient: async ({ keys }) => new SimClient(sim.cluster, keys),
  });

  const alice = mkPlugin(A);
  const relayPeer = mkPlugin(B);
  const bob = mkPlugin(C);
  await alice.connect();
  await relayPeer.connect();
  await bob.connect();

  // Wait for all three clusters to complete 2-of-3 FROST DKG and publish their Domain on-ledger.
  await waitFor(A.cluster, () =>
    mock.accountInfo(A_ACCOUNT).domain &&
    mock.accountInfo(B_ACCOUNT).domain &&
    mock.accountInfo(C_ACCOUNT).domain,
  40);

  const infoA = await alice.getInfo();
  const infoB = await relayPeer.getInfo();
  const infoC = await bob.getInfo();
  say('All 3 clusters completed 2-of-3 FROST DKG and published their Domain on-ledger:');
  say(`  A key ${infoA.thresholdKey.pub.slice(0, 14)}… -> ${mock.accountInfo(A_ACCOUNT).domain}`);
  say(`  B key ${infoB.thresholdKey.pub.slice(0, 14)}… -> ${mock.accountInfo(B_ACCOUNT).domain}`);
  say(`  C key ${infoC.thresholdKey.pub.slice(0, 14)}… -> ${mock.accountInfo(C_ACCOUNT).domain}\n`);

  // Fund Alice at cluster A and a helper peer at cluster B (used only to open the B -> C link).
  const fundPeer = async (sim, plugin, drops) => {
    const seed = kp.generateSeed({ algorithm: 'ecdsa-secp256k1' });
    const pair = kp.deriveKeypair(seed);
    const addr = kp.deriveAddress(pair.publicKey);
    mock.fund(addr, BigInt(drops) + 10_000_000n);
    const ch = mock.createChannel({ account: addr, destination: sim.master, amount: BigInt(drops) + 2_000_000n, publicKey: pair.publicKey });
    await rounds(sim.cluster, 2);
    const ack = await plugin.sendClaim({ channel: ch, amount: drops, privateKey: pair.privateKey });
    if (!ack.ok) throw new Error(`claim failed: ${ack.reason}`);
    return { addr, ch };
  };

  await fundPeer(A, alice, 5_000_000);
  await fundPeer(B, relayPeer, 1_000_000);
  say('Alice funded 5.000000 XAH at Cluster A.');

  // Step 1: Establish direct payment channel links A -> B and B -> C.
  const sendProbe = async (plugin, dest) => {
    const p = IlpPacket.serializeIlpPrepare({
      amount: '100',
      destination: dest,
      expiresAt: new Date(Date.now() + 30_000),
      executionCondition: crypto.randomBytes(32),
      data: Buffer.alloc(0),
    });
    try { await plugin.sendData(p); } catch (_) { /* ignore */ }
  };

  say('\nEstablishing bilateral links A <-> B and B <-> C...');
  const chOf = (src, dst) => [...mock.channels.values()].find((c) => c.account === src && c.destination === dst);
  for (let i = 0; i < 40 && !(chOf(A_ACCOUNT, B_ACCOUNT) && chOf(B_ACCOUNT, A_ACCOUNT) && chOf(B_ACCOUNT, C_ACCOUNT) && chOf(C_ACCOUNT, B_ACCOUNT)); i++) {
    if (!chOf(A_ACCOUNT, B_ACCOUNT)) await sendProbe(alice, `${infoB.connectorAddress}.probe`);
    if (!chOf(B_ACCOUNT, A_ACCOUNT)) await sendProbe(relayPeer, `${infoA.connectorAddress}.probe`);
    if (!chOf(B_ACCOUNT, C_ACCOUNT)) await sendProbe(relayPeer, `${infoC.connectorAddress}.probe`);
    if (!chOf(C_ACCOUNT, B_ACCOUNT)) await sendProbe(bob, `${infoB.connectorAddress}.probe`);
    await rounds(A.cluster, 2);
  }
  const chAB = chOf(A_ACCOUNT, B_ACCOUNT);
  const chBA = chOf(B_ACCOUNT, A_ACCOUNT);
  const chBC = chOf(B_ACCOUNT, C_ACCOUNT);
  const chCB = chOf(C_ACCOUNT, B_ACCOUNT);
  if (!chAB || !chBA || !chBC || !chCB) throw new Error('bilateral channels A <-> B and B <-> C did not open in time');
  say(`  Link A <-> B on-ledger: ${chAB.id.slice(0, 12)}… (${XAH(chAB.amount)}) / ${chBA.id.slice(0, 12)}… (${XAH(chBA.amount)})`);
  say(`  Link B <-> C on-ledger: ${chBC.id.slice(0, 12)}… (${XAH(chBC.amount)}) / ${chCB.id.slice(0, 12)}… (${XAH(chCB.amount)})`);

  // Step 2: Wait for B to advertise C to A and A to C in signed head.routes, and both ends to verify on-ledger.
  say('\nWaiting for B to advertise onward routes in signed head.routes and A/C to verify them on-ledger...');
  let routeAtoC = null;
  let routeCtoA = null;
  for (let i = 0; i < 40 && !(routeAtoC && routeCtoA); i++) {
    routeAtoC = ((await alice.getInfo()).peering.routes || []).find((r) => r.target === C_ACCOUNT);
    routeCtoA = ((await bob.getInfo()).peering.routes || []).find((r) => r.target === A_ACCOUNT);
    if (!(routeAtoC && routeCtoA)) await rounds(A.cluster, 2);
  }
  if (!routeAtoC || !routeCtoA) throw new Error('Clusters A and C did not verify multi-hop routes through B in time');
  say(`  Cluster A verified route to C: via ${routeAtoC.nextHop} (${routeAtoC.hops} hops, transit channel ${routeAtoC.channels[0].slice(0, 12)}…, funded=${routeAtoC.funded})`);
  say(`  Cluster C verified route to A: via ${routeCtoA.nextHop} (${routeCtoA.hops} hops, transit channel ${routeCtoA.channels[0].slice(0, 12)}…, funded=${routeCtoA.funded})`);
  say(`  Direct channel A <-> C on ledger: ${chOf(A_ACCOUNT, C_ACCOUNT) || chOf(C_ACCOUNT, A_ACCOUNT) ? 'YES (unexpected)' : 'NONE (both ends route purely through B)'}\n`);

  // Step 3: Bob starts an unmodified ilp-protocol-stream server at Cluster C and asks for on-ledger payouts.
  const bobAddr = 'rBobPayoutAddress1111111111111111';
  bob.on('payout', (p) => say(`  [Cluster C -> Bob] payout ${p.status}: ${XAH(p.amt)}${p.tx ? ` tx ${p.tx.slice(0, 12)}…` : ''}`));
  const server = await createServer({ plugin: bob });
  await bob.setPayoutAddress(bobAddr);
  let received = 0n;
  server.on('connection', (conn) => conn.on('stream', (s) => {
    s.setReceiveMax('100000000');
    s.on('money', (amt) => { received += BigInt(amt); });
  }));
  const { destinationAccount, sharedSecret } = server.generateAddressAndSecret();
  say(`Bob's STREAM address at Cluster C: ${destinationAccount.slice(0, 48)}…`);

  // Step 4: Alice pays Bob 1.2 XAH across A -> B -> C with unmodified ilp-protocol-stream.
  const SEND_DROPS = '1200000';
  const t0 = Date.now();
  const conn = await createConnection({
    plugin: alice,
    destinationAccount,
    sharedSecret,
    slippage: 0.03,
    getExpiry: () => new Date(Date.now() + 90_000),
  });
  const stream = conn.createStream();
  stream.setSendMax(SEND_DROPS);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`STREAM timed out after sending ${stream.totalSent}`)), 25_000);
    stream.on('outgoing_money', () => {
      if (BigInt(stream.totalSent) >= BigInt(SEND_DROPS)) { clearTimeout(timer); resolve(); }
    });
    stream.on('error', (e) => { clearTimeout(timer); reject(e); });
    conn.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  await conn.end();
  say(`\nAlice paid Bob ${XAH(stream.totalSent)} across 3 autonomous clusters in ${Date.now() - t0} ms!`);
  say(`  Bob received ${XAH(received)} (total 3-hop connector fees: ${XAH(BigInt(SEND_DROPS) - received)})`);

  // Step 5: Let settlement and mailbox acknowledgements finish.
  await rounds(C.cluster, 10);
  await rounds(A.cluster, 6);

  const peA = (await alice.getInfo()).peering;
  const peB = (await relayPeer.getInfo()).peering;
  const peC = (await bob.getInfo()).peering;
  const aToB = peA.neighbours.find((n) => n.account === B_ACCOUNT);
  const bFromA = peB.neighbours.find((n) => n.account === A_ACCOUNT);
  const bToC = peB.neighbours.find((n) => n.account === C_ACCOUNT);
  const cFromB = peC.neighbours.find((n) => n.account === B_ACCOUNT);

  say('\nFinal books across all three clusters:');
  say(`  Link A -> B: A signed ${XAH(aToB.channel.claimed)}, spent ${XAH(aToB.oursThere.spent)}, acked ${XAH(aToB.channel.acked)}, B holds ${XAH(bFromA.theirBalanceHere)}`);
  say(`  Link B -> C: B signed ${XAH(bToC.channel.claimed)}, spent ${XAH(bToC.oursThere.spent)}, acked ${XAH(bToC.channel.acked)}, C holds ${XAH(cFromB.theirBalanceHere)}`);
  say(`  Direct channel A <-> C: ${chOf(A_ACCOUNT, C_ACCOUNT) || chOf(C_ACCOUNT, A_ACCOUNT) ? 'OPEN (unexpected)' : 'none'} (A neighbours: ${peA.neighbours.map((n) => n.account).join(', ')})`);
  say(`  Bob's on-ledger Xahau balance (${bobAddr}): ${XAH(mock.balance(bobAddr))}`);

  const forked = A.cluster.forked || B.cluster.forked || C.cluster.forked;
  say(`\nconsensus forks: ${forked ? 'YES' : 'none'} (A:${A.cluster.lclSeqNo}, B:${B.cluster.lclSeqNo}, C:${C.cluster.lclSeqNo} rounds)\n`);

  await server.close();
  await alice.disconnect();
  await relayPeer.disconnect();
  await bob.disconnect();
  await A.cluster.stop();
  await B.cluster.stop();
  await C.cluster.stop();
  if (forked) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
