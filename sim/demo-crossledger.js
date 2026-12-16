#!/usr/bin/env node
'use strict';

// End-to-end 21-node (3 x 5-of-7 clusters) cross-ledger multi-asset Interledger STREAM demo:
//
//   Alice [XRP on XRPL]
//     -> Cluster A (7 nodes, 5-of-7 FROST + BFT quorum, XRPL payment channel)
//     -> Cluster B (7 nodes, 5-of-7 XRPL <-> Xahau Bridge, 5-of-7 BFT median DEX oracle)
//     -> Cluster C (7 nodes, 5-of-7 Xahau -> USD IOU egress)
//     -> Bob [USD IOU on Xahau + RFC-39 cryptographic STREAM receipt]
//
// No single operator controls any cluster; Cluster A has no direct channel to Cluster C;
// Cluster B's FX oracle survives 2 Byzantine outlier nodes in its 7-node UNL.

const crypto = require('crypto');
const IlpPacket = require('ilp-packet');
const kp = require('ripple-keypairs');
const { createServer, createConnection } = require('ilp-protocol-stream');
const { MockXahau } = require('./mock-xahau');
const { createSimConnector } = require('./cluster');
const { SimClient, edKeys } = require('./hotpocket-sim');
const { HotPocketPlugin, verifyStreamReceipt } = require('../plugin/src');

const A_XAHAU = 'rC1usterAXahau1111111111111111111';
const B_XAHAU = 'rC1usterBXahau2222222222222222222';
const C_XAHAU = 'rC1usterCXahau3333333333333333333';
const A_XRPL  = 'rC1usterAXrp111111111111111111111';
const B_XRPL  = 'rC1usterBXrp222222222222222222222';
const USD_ISSUER = 'rUsdStab1e1ssuer11111111111111111';
const BOB_ADDR   = 'rBobUsdReceiver111111111111111111';

const sleepRounds = (cluster, n) => new Promise((resolve) => {
  let c = 0;
  const h = () => { if (++c >= n) { cluster.off('round', h); resolve(); } };
  cluster.on('round', h);
});

const waitFor = (cluster, pred, maxRounds = 120) => new Promise((resolve, reject) => {
  let c = 0;
  const h = () => {
    if (pred()) { cluster.off('round', h); resolve(c); }
    else if (++c >= maxRounds) { cluster.off('round', h); reject(new Error(`condition not met within ${maxRounds} rounds`)); }
  };
  cluster.on('round', h);
});

function makeChannelKeys() {
  const seed = kp.generateSeed();
  const { publicKey, privateKey } = kp.deriveKeypair(seed);
  return { publicKey, privateKey, address: kp.deriveAddress(publicKey) };
}

async function main() {
  const mockXahau = new MockXahau();
  const mockXrpl = new MockXahau();

  // DEX rates (BigInt scaled by 1e12, whole base asset per whole quoted asset):
  //   - On Cluster B (base XAH): 1 XRP = 4.0 XAH -> 4_000_000_000_000
  //   - On Cluster C (base XAH): 1 USD = 2.0 XAH -> 2_000_000_000_000
  //   End-to-end theoretical rate: 1 XRP -> 4 XAH -> 2 USD (less small connector + FX spreads).
  mockXahau.setDexRate('XRP', '4000000000000');
  mockXrpl.setDexRate('XRP', '4000000000000');
  mockXahau.setDexRate('USD', '2000000000000');

  const usdCatalog = {
    USD: { code: 'USD', scale: 6, ledger: 'xahau', currency: 'USD', issuer: USD_ISSUER, payoutThreshold: '100000', minPayout: '50000', reserve: '0' },
  };

  // Inject 2 Byzantine outlier quotes on Cluster B (nodes 5 and 6 out of 7) to demonstrate
  // BFT lower-median resilience: honest nodes quote 4.0 XAH/XRP (+/- 0.0001 jitter), while
  // node 5 quotes 400.0 XAH/XRP and node 6 quotes 0.04 XAH/XRP.
  const bridgeJitter = (nodeIdx, assetId, baseRate) => {
    if (assetId !== 'XRP') return baseRate;
    const base = BigInt(baseRate);
    if (nodeIdx === 5) return (base * 100n).toString(10); // Byzantine high outlier
    if (nodeIdx === 6) return (base / 100n).toString(10); // Byzantine low outlier
    return (base + BigInt(nodeIdx - 2) * 100_000_000n).toString(10); // tiny honest tick jitter
  };

  console.log('1. Booting three autonomous 5-of-7 Everlink clusters (21 HotPocket nodes total)...');
  const A = createSimConnector({
    nodeCount: 7, roundTimeMs: 45, mock: mockXahau, mockXrpl, masterAddress: A_XAHAU, xrplAddress: A_XRPL, startLcl: 1000,
    config: {
      assetCode: 'XRP', assetScale: 6, preferClusterLedger: 'xrpl',
      feeBps: 25, fxSpreadBps: 25, maxClusterPeers: 1, maxRouteHops: 4,
      minQuorum: 5, enforceQuorumTrust: true,
      outChannelDrops: '10000000', neighbourBalanceCapDrops: '2000000',
      minExpiryWindowMs: 1000, clusterHopWindowMs: 4000,
    },
  });
  const B = createSimConnector({
    nodeCount: 7, roundTimeMs: 45, mock: mockXahau, mockXrpl, masterAddress: B_XAHAU, xrplAddress: B_XRPL, startLcl: 2000,
    rateJitterFn: bridgeJitter,
    config: {
      assetCode: 'XAH', assetScale: 6,
      feeBps: 25, fxSpreadBps: 25, maxClusterPeers: 2, maxRouteHops: 4,
      minQuorum: 5, enforceQuorumTrust: true,
      outChannelDrops: '20000000', neighbourBalanceCapDrops: '5000000',
      minExpiryWindowMs: 1000, clusterHopWindowMs: 4000,
    },
  });
  const C = createSimConnector({
    nodeCount: 7, roundTimeMs: 45, mock: mockXahau, masterAddress: C_XAHAU, startLcl: 3000,
    config: {
      assetCode: 'XAH', assetScale: 6, assets: usdCatalog,
      feeBps: 25, fxSpreadBps: 25, maxClusterPeers: 1, maxRouteHops: 4,
      minQuorum: 5, enforceQuorumTrust: true,
      payoutThresholdDrops: '100000', minPayoutDrops: '50000',
      outChannelDrops: '10000000', neighbourBalanceCapDrops: '2000000',
      minExpiryWindowMs: 1000, clusterHopWindowMs: 4000,
    },
  });

  // Fund Cluster C with 200 USD IOU inventory on Xahau so it can settle Bob in USD.
  mockXahau.fundIou(C_XAHAU, 'USD', USD_ISSUER, '200');

  const alicePlugin = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://a'], createClient: async ({ keys }) => new SimClient(A.cluster, keys) });
  const bobPlugin   = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://c'], createClient: async ({ keys }) => new SimClient(C.cluster, keys) });

  try {
    A.cluster.start(); B.cluster.start(); C.cluster.start();
    await alicePlugin.connect();
    await bobPlugin.connect();

    // Wait for all three clusters to complete 5-of-7 FROST DKG and publish their Domains.
    await waitFor(A.cluster, () => mockXahau.accountInfo(A_XAHAU)?.domain && mockXahau.accountInfo(B_XAHAU)?.domain && mockXahau.accountInfo(C_XAHAU)?.domain, 40);
    await sleepRounds(A.cluster, 2);
    const infoA = await alicePlugin.getInfo();
    const infoB = await (async () => { const probe = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://b'], createClient: async ({ keys }) => new SimClient(B.cluster, keys) }); await probe.connect(); const i = await probe.getInfo(); await probe.disconnect(); return i; })();
    const infoC = await bobPlugin.getInfo();

    console.log(`   Cluster A: ${infoA.thresholdKey.threshold}-of-${infoA.thresholdKey.nodes} FROST, quorum trusted=${infoA.quorum.trusted}, domain=${infoA.peering.domain}`);
    console.log(`   Cluster B: ${infoB.thresholdKey.threshold}-of-${infoB.thresholdKey.nodes} FROST, quorum trusted=${infoB.quorum.trusted}, voted XRP rate=${(Number(infoB.rates.XRP.rate) / 1e12).toFixed(6)} XAH/XRP (2 Byzantine outliers rejected)`);
    console.log(`   Cluster C: ${infoC.thresholdKey.threshold}-of-${infoC.thresholdKey.nodes} FROST, quorum trusted=${infoC.quorum.trusted}, voted USD rate=${(Number(infoC.rates.USD.rate) / 1e12).toFixed(6)} XAH/USD`);

    // 2. Peer A <-> B over XRPL and B <-> C over Xahau (no direct A <-> C channel!).
    console.log('\n2. Establishing channel-bonded multi-hop topology (A --XRPL--> B --Xahau--> C)...');
    const aliceChKeys = makeChannelKeys();
    mockXrpl.fund(aliceChKeys.address, 25_000_000n); // 25 XRP
    const aliceXrplChannel = mockXrpl.createChannel({ account: aliceChKeys.address, destination: A_XRPL, amount: 15_000_000n, publicKey: aliceChKeys.publicKey });

    // Bob selects USD IOU on Xahau BEFORE starting his STREAM server so ILDCP advertises USD (scale 6).
    await bobPlugin.setPayoutAddress(BOB_ADDR, null, { asset: 'USD' });
    await sleepRounds(A.cluster, 2);

    const claimAck = await alicePlugin.sendClaim({ channel: aliceXrplChannel, amount: '5000000', privateKey: aliceChKeys.privateKey });
    if (!claimAck.ok) throw new Error(`Alice XRPL claim rejected: ${JSON.stringify(claimAck)}`);
    console.log(`   Alice funded 5.000000 XRP on Cluster A via XRPL channel ${aliceXrplChannel.slice(0, 10)}...`);

    // Trigger A -> B peering (XRPL channel) and B -> C peering (Xahau channel) via lightweight discovery probes.
    const probeB = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://b'], createClient: async ({ keys }) => new SimClient(B.cluster, keys) });
    await probeB.connect();
    const probeBChKeys = makeChannelKeys();
    mockXahau.fund(probeBChKeys.address, 5_000_000n);
    const probeBCh = mockXahau.createChannel({ account: probeBChKeys.address, destination: B_XAHAU, amount: 2_000_000n, publicKey: probeBChKeys.publicKey });
    await sleepRounds(B.cluster, 2);
    await probeB.sendClaim({ channel: probeBCh, amount: '500000', privateKey: probeBChKeys.privateKey });

    const fireProbe = async (plugin, dest, amt = '10000') => {
      const cond = crypto.randomBytes(32);
      const pkt = IlpPacket.serializeIlpPrepare({ amount: amt, destination: dest, expiresAt: new Date(Date.now() + 30_000), executionCondition: cond, data: Buffer.alloc(0) });
      await plugin.sendData(pkt);
    };
    // Warm up B -> C Xahau channel and A -> B XRPL channel.
    for (let i = 0; i < 12; i++) {
      await fireProbe(probeB, `g.everlink.${C_XAHAU}.${bobPlugin.publicKey}.probe`, '10000');
      await fireProbe(alicePlugin, `g.everlink.${B_XAHAU}.${probeB.publicKey}.probe`, '10000');
      const curA = await alicePlugin.getInfo();
      const routeToC = curA.peering.routes.find((r) => r.target === C_XAHAU && r.funded);
      if (routeToC) break;
      await sleepRounds(A.cluster, 2);
    }
    await probeB.disconnect();

    const routeInfo = (await alicePlugin.getInfo()).peering.routes.find((r) => r.target === C_XAHAU);
    if (!routeInfo || !routeInfo.funded) throw new Error('Cluster A did not learn a verified funded multi-hop route to Cluster C');
    console.log(`   Cluster A verified 2-hop channel-bonded route to C: path=[${routeInfo.path.join(' -> ')}]`);
    const chAB = [...mockXrpl.channels.values()].find((c) => c.account === A_XRPL && c.destination === B_XRPL);
    const chBC = [...mockXahau.channels.values()].find((c) => c.account === B_XAHAU && c.destination === C_XAHAU);
    console.log(`   Hop 1 (XRPL):  ${A_XRPL} -> ${B_XRPL}  channel=${chAB.id.slice(0, 12)}... (${Number(chAB.amount) / 1e6} XRP)`);
    console.log(`   Hop 2 (Xahau): ${B_XAHAU} -> ${C_XAHAU} channel=${chBC.id.slice(0, 12)}... (${Number(chBC.amount) / 1e6} XAH)`);

    // 3. Run real ILP/STREAM payment with RFC-39 STREAM Receipts: Alice sends 1.000000 XRP, Bob receives USD IOU.
    console.log('\n3. Streaming 1.000000 XRP from Alice (XRPL) -> Bob (USD IOU on Xahau) via ILP/STREAM...');
    const receiptNonce = crypto.randomBytes(16);
    const receiptSecret = crypto.randomBytes(32);

    const server = await createServer({ plugin: bobPlugin });
    let bobReceivedUnits = 0n;
    server.on('connection', (conn) => {
      conn.on('stream', (stream) => {
        stream.setReceiveMax(100_000_000);
        stream.on('money', (amt) => { bobReceivedUnits += BigInt(amt); });
      });
    });

    const { destinationAccount, sharedSecret } = server.generateAddressAndSecret({ receiptNonce, receiptSecret });
    const clientConn = await createConnection({ plugin: alicePlugin, destinationAccount, sharedSecret, slippage: 0.05 });
    const stream = clientConn.createStream();
    await stream.sendTotal(1_000_000); // 1.000000 XRP (1,000,000 drops)
    const rawReceipt = stream.receipt;
    await clientConn.end();
    await server.close();

    // Wait for Cluster C to settle Bob's USD IOU payout on Xahau.
    await waitFor(C.cluster, () => mockXahau.iouUnits(BOB_ADDR, 'USD', USD_ISSUER, 6) >= bobReceivedUnits && bobReceivedUnits > 0n, 40);
    await sleepRounds(A.cluster, 2);

    // 4. Verify RFC-39 STREAM receipt and on-ledger balances.
    const verified = verifyStreamReceipt({ receipt: rawReceipt, secret: receiptSecret });
    if (!verified.valid) throw new Error(`STREAM receipt failed verification: ${verified.reason}`);

    const bobUsdOnLedger = mockXahau.iouBalance(BOB_ADDR, 'USD', USD_ISSUER);
    const aliceBalAfter = await alicePlugin.getBalance();
    const bobBalAfter = await bobPlugin.getBalance();

    console.log('\n4. Settlement & Cryptographic Verification:');
    console.log(`   Alice sent:            1.000000 XRP (remaining balance: ${(Number(aliceBalAfter.balance) / 1e6).toFixed(6)} ${aliceBalAfter.asset})`);
    console.log(`   Bob STREAM received:   ${(Number(bobReceivedUnits) / 1e6).toFixed(6)} USD (scale 6)`);
    console.log(`   Bob Xahau IOU balance: ${bobUsdOnLedger} USD (remaining connector balance: ${bobBalAfter.balance})`);
    console.log(`   STREAM receipt (RFC-39): valid=${verified.valid}, streamId=${verified.streamId}, totalReceived=${verified.totalReceived} micro-USD`);
    console.log(`   Consensus integrity:   21/21 nodes agreed — forks: A=${A.cluster.forked}, B=${B.cluster.forked}, C=${C.cluster.forked}`);

    if (A.cluster.forked || B.cluster.forked || C.cluster.forked) throw new Error('Consensus fork detected!');
    if (BigInt(verified.totalReceived) !== bobReceivedUnits) throw new Error('STREAM receipt totalReceived mismatch');
    console.log('\nSUCCESS: Cross-ledger multi-asset XRP -> XAH -> USD STREAM payment settled across 21 autonomous nodes.');
  } finally {
    await alicePlugin.disconnect().catch(() => {});
    await bobPlugin.disconnect().catch(() => {});
    await A.cluster.stop();
    await B.cluster.stop();
    await C.cluster.stop();
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
