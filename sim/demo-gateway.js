'use strict';

// End-to-end Stateless Edge Gateway demo (Zero HotPocket SDK on the client!).
//
// Runs two autonomous 5-of-7 FROST BFT Everlink clusters (Cluster A <-> Cluster B across
// 14 diverse simulated Evernode hosts), mounts a zero-custody EverlinkEdgeGateway, and executes:
//   1. Open Payments + ILP-over-HTTP (RFC-35) with 4x concurrent windowed STREAM pipelining
//   2. SPSP v4 + BTP 2.0 over WebSocket (RFC-23 — Rafiki / Dassie / moneyd wire protocol)
// verifying cryptographic 58-byte RFC-39 STREAM receipts and Two-Books zero-drift settlement.

const crypto = require('crypto');
const http = require('http');
const IlpPacket = require('ilp-packet');
const kp = require('ripple-keypairs');
const { createSimConnector } = require('./cluster');
const { MockXahau } = require('./mock-xahau');
const { edKeys } = require('./hotpocket-sim');
const {
  HotPocketPlugin,
  EverlinkEdgeGateway,
  HttpIlpClientPlugin,
  BtpClientPlugin,
  sendStreamPipelined,
  verifyStreamReceipt,
} = require('../plugin/src');

function genAddr() {
  const pair = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
  return kp.deriveAddress(pair.publicKey);
}

const A_MASTER = genAddr();
const B_MASTER = genAddr();
const ALICE_ADDR = genAddr();
const BOB_ADDR = genAddr();

function httpJson(method, url, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      method,
      headers: {
        Accept: 'application/spsp4+json, application/json',
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
        ...headers,
        Connection: 'close',
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function waitRounds(cluster, n) {
  return new Promise((resolve) => {
    let left = n;
    const onRound = () => {
      if (--left <= 0) {
        cluster.off('round', onRound);
        resolve();
      }
    };
    cluster.on('round', onRound);
  });
}

async function main() {
  console.log('\n=== Everlink Stateless Edge Gateway Demo (SPSP / Open Payments / ILP-over-HTTP / BTP 2.0) ===\n');
  const mock = new MockXahau();
  const baseCfg = {
    feeBps: 25,
    minQuorum: 5,
    enforceQuorumTrust: true,
    maxClusterPeers: 4,
    outChannelDrops: '5000000',
    neighbourBalanceCapDrops: '2000000',
    payoutThresholdDrops: '100000',
    minPayoutDrops: '50000',
  };

  const A = createSimConnector({ nodeCount: 7, roundTimeMs: 35, mock, masterAddress: A_MASTER, config: baseCfg });
  const B = createSimConnector({ nodeCount: 7, roundTimeMs: 35, mock, masterAddress: B_MASTER, config: baseCfg });
  A.cluster.start();
  B.cluster.start();

  const aliceWallet = kp.deriveKeypair(kp.generateSeed({ algorithm: 'ecdsa-secp256k1' }));
  mock.fund(ALICE_ADDR, 10_000_000n);
  const aliceChanId = mock.createChannel({
    account: ALICE_ADDR,
    destination: A_MASTER,
    amount: 5_000_000n,
    publicKey: aliceWallet.publicKey,
    settleDelay: 3600,
  });

  const aliceHpKeys = edKeys();
  const bobHpKeys = edKeys();
  const alicePlugin = new HotPocketPlugin({ createClient: () => A.peerClient(aliceHpKeys), keys: aliceHpKeys });
  const bobPlugin = new HotPocketPlugin({ createClient: () => B.peerClient(bobHpKeys), keys: bobHpKeys });
  await alicePlugin.connect();
  await bobPlugin.connect();
  await bobPlugin.setPayoutAddress(BOB_ADDR);

  // Wait for 5-of-7 FROST DKG & Domain publication on both clusters.
  await waitRounds(A.cluster, 6);
  await waitRounds(B.cluster, 6);

  // Fund Alice's balance on Cluster A via a cryptographically signed payment-channel claim.
  const claimAck = await alicePlugin.sendClaim({ channel: aliceChanId, amount: '3000000', privateKey: aliceWallet.privateKey });
  if (!claimAck.ok) throw new Error(`Alice claim failed: ${claimAck.reason}`);

  // Establish A -> B cluster peering and funded transit channel before starting edge traffic.
  const probe = () => IlpPacket.serializeIlpPrepare({
    amount: '100',
    executionCondition: crypto.randomBytes(32),
    expiresAt: new Date(Date.now() + 30000),
    destination: `g.everlink.${B_MASTER}.probe`,
    data: Buffer.alloc(0),
  });
  for (let i = 0; i < 40; i++) {
    const inf = await alicePlugin.getInfo();
    const nbr = (inf && inf.peering && inf.peering.neighbours || []).find((n) => n.account === B_MASTER);
    if (nbr && nbr.present && nbr.channel) break;
    await alicePlugin.sendData(probe()).catch(() => {});
    await waitRounds(A.cluster, 2);
  }

  // Start the zero-custody Edge Gateway (fronting Cluster A for HTTP/BTP senders and Cluster B for SPSP/Open Payments).
  const gw = new EverlinkEdgeGateway({
    senderPlugin: alicePlugin,
    receiverPlugin: bobPlugin,
    bearerTokens: ['demo-edge-secret-token'],
    requireTrustedQuorum: true,
  });
  const { baseUrl, btpUrl } = await gw.start();
  console.log(`Edge Gateway listening at ${baseUrl} (BTP 2.0 at ${btpUrl})`);

  const health = await httpJson('GET', `${baseUrl}/health`);
  console.log(`Upstream health: ok=${health.body.ok}, custody=${health.body.custody}, quorum=${health.body.quorum.signerQuorum}-of-${health.body.quorum.signerCount}, FROST=${health.body.thresholdKey.pub.slice(0, 14)}…`);

  // 1. Open Payments + ILP-over-HTTP (RFC-35) with 4x Windowed Pipelined STREAM
  const opRes = await httpJson('POST', `${baseUrl}/incoming-payments`, {
    incomingAmount: { value: '600000', assetCode: 'XAH', assetScale: 6 },
    metadata: { description: 'Everlink stateless Open Payments demo' },
  });
  const op = opRes.body;
  console.log(`\n[1] Open Payments incoming payment created: ${op.id}`);
  const httpPlugin = new HttpIlpClientPlugin({ url: `${baseUrl}/ilp`, token: 'demo-edge-secret-token' });
  const t0 = Date.now();
  const r1 = await sendStreamPipelined({
    plugin: httpPlugin,
    destinationAccount: op.ilpStreamConnection.ilpAddress,
    sharedSecret: op.ilpStreamConnection.sharedSecret,
    amount: '600000',
    concurrency: 4,
    maximumPacketAmount: '150000',
  });
  const v1 = verifyStreamReceipt({ receipt: r1.receipt, seed: gw.receiptSeed });
  const opAfter = await httpJson('GET', op.id);
  console.log(`    HTTP pipelined (4x) sent=${r1.totalSent} drops, delivered=${r1.totalDelivered} drops in ${Date.now() - t0} ms`);
  console.log(`    RFC-39 receipt valid=${v1.valid} totalReceived=${v1.totalReceived} | Open Payments received=${opAfter.body.receivedAmount.value}`);

  // 2. SPSP v4 + BTP 2.0 WebSocket (RFC-23 — Rafiki / Dassie protocol)
  const spspRes = await httpJson('GET', `${baseUrl}/.well-known/pay`);
  console.log(`\n[2] SPSP v4 /.well-known/pay -> ${spspRes.body.destination_account.slice(0, 42)}… (receipts_enabled=${spspRes.body.receipts_enabled})`);
  const btpPlugin = new BtpClientPlugin({ url: btpUrl, token: 'demo-edge-secret-token' });
  const t1 = Date.now();
  const r2 = await sendStreamPipelined({
    plugin: btpPlugin,
    destinationAccount: spspRes.body.destination_account,
    sharedSecret: spspRes.body.shared_secret,
    amount: '400000',
    concurrency: 4,
    maximumPacketAmount: '100000',
  });
  const v2 = verifyStreamReceipt({ receipt: r2.receipt, seed: gw.receiptSeed });
  console.log(`    BTP 2.0 WebSocket (4x) sent=${r2.totalSent} drops, delivered=${r2.totalDelivered} drops in ${Date.now() - t1} ms`);
  console.log(`    RFC-39 receipt valid=${v2.valid} totalReceived=${v2.totalReceived}`);

  // Wait a few rounds for Cluster B's on-ledger Xahau payout to Bob.
  await waitRounds(B.cluster, 6);
  const infoA = await alicePlugin.getInfo();
  const nbrB = infoA.peering.neighbours.find((n) => n.account === B_MASTER);
  console.log(`\nTwo-Books A->B: claimed=${nbrB.oursThere.claimed}, spent=${nbrB.oursThere.spent}, unearned=${nbrB.oursThere.unearned}, writtenDown=${nbrB.oursThere.writtenDown}`);
  console.log(`Bob on-ledger XAH balance: ${(Number(mock.balance(BOB_ADDR)) / 1e6).toFixed(6)} XAH\n`);

  await gw.stop();
  await alicePlugin.disconnect();
  await bobPlugin.disconnect();
  await A.cluster.stop();
  await B.cluster.stop();
}

main().catch((err) => {
  console.error('Demo failed:', err);
  process.exit(1);
});
