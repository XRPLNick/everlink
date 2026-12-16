#!/usr/bin/env node
'use strict';

// Packet-level trace of an ILP/STREAM payment through the cluster.
//
// Records every ILP packet the two peers' plugins see - Alice's Prepares and the cluster's
// replies, the Prepares the cluster forwards to Bob and his replies - decodes them (RFC 27),
// decrypts the STREAM frames inside with the receiver's shared secret (RFC 29) and checks every
// Fulfill against its Prepare's condition. The result is a text trace anyone can read and a
// JSON file (raw packets included) anyone can re-check.
//
//   node deploy/testnet/trace-stream.js [amountDrops]      default 1000000 (1 XAH)
//
// Mainnet: Alice opens a channel of amount + 1 XAH, claims exactly `amount`, pays Bob over
// STREAM; Bob has named his payout address so the cluster pays him out on-ledger; Alice closes
// her channel afterwards. With EVERLINK_BOB_CHANNEL=1 Bob asks to be paid by claims instead:
// the cluster opens a channel to his address under its threshold key, hands him a signed claim,
// and the script redeems it with Bob's own account (docs/money.md, "Paying out by claim").
// With EVERLINK_BOB_CLUSTER=<path to another cluster's cluster.json> Bob connects to that
// cluster instead, so the payment crosses two clusters that are each other's peers
// (docs/peering.md): Alice's cluster looks Bob's up by its account's Domain, opens a channel
// to it, and pays for each packet with a claim; both clusters' books are printed afterwards.
// Reads tenant.<net>.json, peers.<net>.json (mainnet, identities are persisted there) and
// contract/dist/cluster.json. Writes out/stream-trace.txt and .json.

const fs = require('fs');
const path = require('path');
const HotPocket = require('hotpocket-js-client');
const IlpPacket = require('ilp-packet');
const { createConnection, createServer } = require('ilp-protocol-stream');
const { HotPocketPlugin, hotPocketClientFactory, claimRedemptionTx } = require(path.join(__dirname, '..', '..', 'plugin', 'src'));
const BOB_CHANNEL = /^(1|true|yes)$/i.test(process.env.EVERLINK_BOB_CHANNEL || '');
const BOB_CLUSTER = process.env.EVERLINK_BOB_CLUSTER ? path.resolve(process.env.EVERLINK_BOB_CLUSTER) : null;
const { Tracer } = require('./trace-lib');
const L = require('./lib');

const net = (process.env.EV_NETWORK || 'testnet').toLowerCase();
const tenant = JSON.parse(fs.readFileSync(path.join(__dirname, `tenant.${net}.json`), 'utf8'));
const cluster = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'contract', 'dist', 'cluster.json'), 'utf8'));
const nodes = cluster.nodes.filter((n) => n.domain && n.userPort);
const bobNodes = BOB_CLUSTER ? JSON.parse(fs.readFileSync(BOB_CLUSTER, 'utf8')).nodes.filter((n) => n.domain && n.userPort) : nodes;
if (!bobNodes.length) throw new Error(`no nodes with a domain and user port in ${BOB_CLUSTER || 'cluster.json'}`);
const AMOUNT = BigInt(process.argv[2] || '1000000');
// Across two clusters a packet crosses six consensus rounds and back — twenty to thirty seconds
// on mainnet — so the packets are given sixty seconds (the most a connector holds one,
// maxHoldMs) instead of STREAM's thirty, and Alice's own plugin answers F08 for any packet
// larger than EVERLINK_MAX_PACKET (195,000 drops: under the 0.2 XAH neighbour cap after the
// fee) so STREAM sizes its packets to the link at once instead of finding the cap by halving,
// a round trip at a time.
const HOPS = Number(process.env.EVERLINK_HOPS || (BOB_CLUSTER ? 2 : 1));
const PACKET_EXPIRY_MS = BOB_CLUSTER ? Math.min(120_000, 30_000 * HOPS) : 30_000;
const MAX_PACKET = BigInt(process.env.EVERLINK_MAX_PACKET || (BOB_CLUSTER ? '195000' : '0'));
const XAH = (d) => `${(Number(d) / 1e6).toFixed(6)} XAH`;
const { say, sleep } = L;
const outDir = path.join(__dirname, 'out');
fs.mkdirSync(outDir, { recursive: true });
const tracer = new Tracer();

async function writeTrace() {
  await tracer.analyse();
  const head = [
    `ILP/STREAM packet trace through the Everlink cluster on Xahau ${net}, ${new Date().toISOString()}`,
    `cluster account ${tenant.address}; nodes ${nodes.map((n) => `${n.domain}:${n.userPort}`).join(', ')}${BOB_CLUSTER ? `; Bob at another cluster: ${bobNodes.map((n) => `${n.domain}:${n.userPort}`).join(', ')}` : ''}`,
    'Every line is a real ILP packet (RFC 27) as seen by the two peers\' plugins, with the STREAM frames inside decrypted (RFC 29).',
    '',
  ].join('\n');
  const text = head + tracer.render();
  fs.writeFileSync(path.join(outDir, 'stream-trace.txt'), text);
  fs.writeFileSync(path.join(outDir, 'stream-trace.json'), JSON.stringify({ network: net, cluster: tenant.address, nodes: nodes.map((n) => `${n.domain}:${n.userPort}`), at: new Date().toISOString(), summary: tracer.summary(), packets: tracer.entries }, (k, v) => (typeof v === 'bigint' ? v.toString() : Buffer.isBuffer(v) ? v.toString('hex') : v), 2));
  return text;
}

async function main() {
  const master = tenant.address;
  say(`cluster of ${nodes.length} nodes; account ${master}; Xahau ${tenant.server}; tracing a ${XAH(AMOUNT)} STREAM payment`);
  const client = await L.connect(tenant.server);
  const peersFile = path.join(__dirname, `peers.${net}.json`);
  let aliceX; let bobX;
  if (net === 'mainnet') {
    const peers = JSON.parse(fs.readFileSync(peersFile, 'utf8'));
    const kp = require('ripple-keypairs');
    const load = async (p, name, min) => { const bal = await L.xahBalance(client, p.address); if (bal < min) throw new Error(`${name} ${p.address} needs at least ${min} XAH (has ${bal})`); const pair = kp.deriveKeypair(p.seed); return { ...p, publicKey: pair.publicKey, privateKey: pair.privateKey, xah: bal }; };
    // Alice needs the amount plus a channel's worth on the ledger only if she has no credit at
    // the cluster yet (checked below, once the plugin has asked).
    aliceX = await load(peers.alice, 'alice', 0); bobX = await load(peers.bob, 'bob', 1.2);
  } else {
    aliceX = await L.faucetAccount(client, tenant.server); bobX = await L.faucetAccount(client, tenant.server);
  }
  const aliceWallet = L.xrpl.Wallet.fromSeed(aliceX.seed, { algorithm: 'ecdsa-secp256k1' });
  if (aliceWallet.classicAddress !== aliceX.address) throw new Error(`wallet address ${aliceWallet.classicAddress} != ${aliceX.address}`);
  say(`Alice ${aliceX.address} (${aliceX.xah} XAH), Bob ${bobX.address} (${bobX.xah} XAH), cluster account ${XAH(await L.xahBalance(client, master) * 1e6)}`);

  // Peers with persistent HotPocket identities on mainnet, as in the demo.
  const factory = hotPocketClientFactory();
  const hex = (u) => Buffer.from(u).toString('hex');
  const mk = async (node, name) => {
    let keys;
    if (net === 'mainnet') {
      const peers = JSON.parse(fs.readFileSync(peersFile, 'utf8'));
      if (peers[name].hp && peers[name].hp.privateKey) keys = await HotPocket.generateKeys(peers[name].hp.privateKey);
      else { keys = await HotPocket.generateKeys(); peers[name].hp = { privateKey: hex(keys.privateKey), publicKey: hex(keys.publicKey) }; fs.writeFileSync(peersFile, JSON.stringify(peers, null, 2)); }
    } else keys = await HotPocket.generateKeys();
    const plugin = new HotPocketPlugin({ keys, servers: [`wss://${node.domain}:${node.userPort}`], createClient: factory, log: (...a) => say(`plugin[${name}]:`, ...a) });
    plugin.on('connector_error', (m) => say(`[${name}] connector says:`, JSON.stringify(m)));
    plugin.on('payout', (m) => { if (name === 'bob') bobPayouts.push(m); say(`[${name}] payout ${m.status}: ${m.amt ? XAH(m.amt) : ''} ${m.tx || ''} ${m.ch ? `channel ${m.ch.slice(0, 12)}…` : ''} ${m.total ? `claim total ${XAH(m.total)}` : ''} ${m.reason || m.why || ''}`); });
    return tracer.wrap(plugin, name);
  };
  const bobPayouts = [];
  const alice = await mk(nodes[0], 'alice'); const bob = await mk(BOB_CLUSTER ? bobNodes[0] : nodes[1 % nodes.length], 'bob');
  if (MAX_PACKET > 0n) {
    // Alice's own limit: a packet above it is answered F08 here, with the limit as the maximum,
    // and never sent — what a sender's plugin may do for any path it knows the size of.
    const sendData = alice.sendData.bind(alice);
    alice.sendData = async (buf) => {
      let prepare = null;
      try { const d = IlpPacket.deserializeIlpPacket(buf); if (d.type === IlpPacket.Type.TYPE_ILP_PREPARE) prepare = d.data; } catch (e) { /* not a prepare */ }
      if (prepare && BigInt(prepare.amount) > MAX_PACKET) {
        const data = Buffer.alloc(16); data.writeBigUInt64BE(BigInt(prepare.amount), 0); data.writeBigUInt64BE(MAX_PACKET, 8);
        return IlpPacket.serializeIlpReject({ code: 'F08', triggeredBy: 'local.plugin', message: `packet exceeds the sender's own maximum of ${MAX_PACKET} drops for this path`, data });
      }
      return sendData(buf);
    };
  }
  await alice.connect(); await bob.connect();
  const info = await alice.getInfo();
  const infoB = BOB_CLUSTER ? await bob.getInfo() : info;
  say('connector info:', JSON.stringify({ address: info.connectorAddress, master: info.masterAddress, feeBps: info.feeBps, rounds: info.rounds, stats: info.stats, key: info.thresholdKey && info.thresholdKey.pub, domain: info.peering && info.peering.domain }));
  if (BOB_CLUSTER) say('Bob\'s connector:', JSON.stringify({ address: infoB.connectorAddress, master: infoB.masterAddress, feeBps: infoB.feeBps, rounds: infoB.rounds, key: infoB.thresholdKey && infoB.thresholdKey.pub, domain: infoB.peering && infoB.peering.domain }));
  say(`Alice's ILP address: ${info.connectorAddress}.${alice.publicKey}; Bob's: ${infoB.connectorAddress}.${bob.publicKey}`);
  if (BOB_CLUSTER && !(info.peering && info.peering.domain && infoB.peering && infoB.peering.domain)) say('NOTE: a cluster has not published its Domain yet (no key, or the AccountSet still to land): the first packets will be rejected T01 until it has');
  const books = async (label) => {
    for (const [name, plugin] of [['Alice\'s cluster', alice], ['Bob\'s cluster', bob]]) {
      const pe = (await plugin.getInfo()).peering;
      for (const n of (pe && pe.neighbours) || []) say(`${label} ${name} sees neighbour ${n.account}: ${n.present ? 'present' : 'absent'}; theirs here ${XAH(n.theirBalanceHere)}; ours there usable ${XAH(n.oursThere.balance)}, held ${XAH(n.oursThere.held)}, spent ${XAH(n.oursThere.spent)}, signed ${XAH(n.oursThere.claimed)}, unearned ${XAH(n.oursThere.unearned)}${n.oursThere.writtenDown !== '0' ? `, written down ${XAH(n.oursThere.writtenDown)}` : ''}; channel ${n.channel ? `${n.channel.id.slice(0, 12)}… ${XAH(n.channel.amount)} funded, ${XAH(n.channel.claimed)} claimed, ${XAH(n.channel.acked)} acknowledged` : 'none'}; their word: ${n.reported ? `${XAH(n.reported.balance)} free` : 'none yet'}${n.mismatch ? `; MISMATCH ${n.mismatch}` : ''}`);
      if (BOB_CLUSTER && !((pe && pe.neighbours) || []).length) say(`${label} ${name} has no neighbour yet`);
    }
  };
  if (BOB_CLUSTER) await books('before:');

  // Funding: a channel of amount + 1 XAH and a claim of exactly `amount` (unless credit is left over).
  let credit = BigInt((await alice.getBalance()).balance || 0);
  let channelId = null;
  if (credit < AMOUNT) {
    if (net === 'mainnet' && aliceX.xah < Number(AMOUNT) / 1e6 + 2.4) throw new Error(`alice ${aliceX.address} needs at least ${Number(AMOUNT) / 1e6 + 2.4} XAH on the ledger to open a channel (has ${aliceX.xah}; her credit at the cluster is ${XAH(credit)})`);
    const chanDrops = AMOUNT + 1_000_000n;
    say(`Alice opens a ${XAH(chanDrops)} payment channel to the cluster account ...`);
    const c = await L.createChannel(client, aliceWallet, master, Number(chanDrops), 3600);
    channelId = c.channelId;
    say(`channel ${channelId} (tx ${c.hash})`);
    say('waiting for the cluster to see the channel, then claiming ...');
    let ack = null;
    for (let i = 0; i < 12 && !(ack && ack.ok); i++) {
      if (i) await sleep(10000);
      ack = await alice.sendClaim({ channel: channelId, amount: Number(AMOUNT), privateKey: aliceX.privateKey });
      say(`claim attempt ${i + 1}: ${ack.ok ? 'accepted' : ack.reason}`);
    }
    if (!ack || !ack.ok) throw new Error('claim never accepted: ' + JSON.stringify(ack));
    credit = BigInt((await alice.getBalance()).balance);
  }
  say(`Alice's connector credit: ${XAH(credit)}`);
  await bob.setPayoutAddress(bobX.address, null, { channel: BOB_CHANNEL });
  if (BOB_CHANNEL) say(`Bob asks to be paid by claims on a channel of the cluster's (its key: ${info.thresholdKey ? info.thresholdKey.pub.slice(0, 14) + '…' : 'none yet!'})`);

  // Across two clusters, the first packets are refused while Alice's cluster looks Bob's up by
  // its account's Domain (T01), opens a channel to it and signs the first claim (T04): a small
  // probe every few seconds until the route is there, so that STREAM meets a ready link and the
  // trace shows the link being made.
  if (BOB_CLUSTER) {
    const crypto = require('crypto');
    const dest = `${infoB.connectorAddress}.${bob.publicKey}.warm`;
    say(`warming the link: probes to ${dest} until Alice's cluster can pay Bob's for them ...`);
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) {
      const probe = IlpPacket.serializeIlpPrepare({ amount: '100', destination: dest, expiresAt: new Date(Date.now() + PACKET_EXPIRY_MS), executionCondition: crypto.randomBytes(32), data: Buffer.alloc(0) });
      let code = '?'; let message = '';
      try { const r = IlpPacket.deserializeIlpPacket(await alice.sendData(probe)); if (r.type === IlpPacket.Type.TYPE_ILP_REJECT) { code = r.data.code; message = r.data.message; } else code = 'FULFILL'; } catch (e) { message = String(e && e.message ? e.message : e); }
      say(`  probe ${i + 1}: ${code} ${message}`.trimEnd());
      // Not ready while the cluster is still looking Bob's up (T01), still funding the link (T04),
      // or did not answer at all (R00 is the plugin's own timeout, '?' a transport error).
      ready = !(code === 'T01' || (code === 'T04' && /neighbour|float|cluster/i.test(message)) || code === 'R00' || code === '?');
      if (!ready) await sleep(5000);
    }
    say(ready ? 'the link is up: Bob\'s cluster answers through it' : 'NOTE: the link did not come up in time; STREAM will keep trying');
    await books('link:');
  }

  // The payment. The receiver's shared secret is kept so the trace can decrypt the STREAM frames.
  const server = await createServer({ plugin: bob });
  let received = 0n;
  server.on('connection', (conn) => conn.on('stream', (s) => { s.setReceiveMax('100000000'); s.on('money', (a) => { received += BigInt(a); }); }));
  const { destinationAccount, sharedSecret } = server.generateAddressAndSecret();
  await tracer.useSharedSecret(sharedSecret);
  say(`Bob's STREAM destination: ${destinationAccount}`);
  const t0 = Date.now();
  // STREAM finds the exchange rate with test packets that time out after thirty seconds
  // whatever the expiry says; across two clusters a reply takes some fifty (a round trip is
  // six consensus rounds, each some seven seconds on mainnet), so the rate is given: XAH to
  // XAH less two fees of 25 bps, within the slippage allowed.
  const hopFee = (info.feeBps || 25) / 10000;
  const multiHopRate = Number(((1 - hopFee) ** HOPS).toFixed(6));
  const conn = await createConnection({ plugin: alice, destinationAccount, sharedSecret, slippage: 0.02, getExpiry: () => new Date(Date.now() + PACKET_EXPIRY_MS), ...(BOB_CLUSTER ? { exchangeRate: multiHopRate } : {}) });
  say(`STREAM connection established in ${Date.now() - t0} ms`);
  const stream = conn.createStream();
  const t1 = Date.now();
  stream.setSendMax(AMOUNT.toString());
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`stalled: sent ${stream.totalSent}`)), BOB_CLUSTER ? 600000 : 240000);
    stream.on('outgoing_money', (a) => { say(`  packet fulfilled: +${XAH(a)}`); if (BigInt(stream.totalSent) >= AMOUNT) { clearTimeout(timer); resolve(); } });
    stream.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
  say(`Alice paid Bob ${XAH(stream.totalSent)} in ${Date.now() - t1} ms; Bob received ${XAH(received)}`);
  if (BOB_CLUSTER) { await sleep(12000); await books('after:'); }
  try { await server.close(); } catch (e) { say('note: server close:', e.message); }
  try { await conn.end(); } catch (e) { say('note: connection end:', e.message); }
  await sleep(4000); // let the close packets' replies land in the trace

  console.log('\n' + await writeTrace());
  say(`trace written to ${path.join(outDir, 'stream-trace.txt')} and stream-trace.json`);

  // Settlement, for completeness: Bob's payout (0.5 XAH threshold) and Alice's channel close.
  const bobBefore = bobX.xah; let bobNow = bobBefore;
  if (BOB_CHANNEL) {
    // By claim: the cluster opens its channel to Bob (one ledger round trip), then signs the claim
    // in the round that plans the payout; Bob redeems it here with his own account.
    say('waiting for the cluster\'s channel to Bob and its claim ...');
    let claim = null;
    for (let i = 0; i < 24 && !claim; i++) { await sleep(5000); claim = bobPayouts.find((m) => m.status === 'claim'); if (!claim) say(`  t+${(i + 1) * 5}s: ${bobPayouts.map((m) => m.status).join(', ') || 'nothing yet'}`); }
    if (!claim) say('no claim came (see `node deploy/testnet/run.js --network mainnet --stage status`: Bob keeps his balance)');
    else {
      const opened = bobPayouts.find((m) => m.status === 'channel_open');
      say(`claim: ${XAH(claim.amt)} on channel ${claim.ch} (total ${XAH(claim.total)}, key ${claim.publicKey.slice(0, 14)}…); the channel${opened ? ` was opened with ${XAH(opened.amount)}` : ''}`);
      const bobWallet = L.xrpl.Wallet.fromSeed(bobX.seed, { algorithm: 'ecdsa-secp256k1' });
      const tx = claimRedemptionTx({ account: bobWallet.classicAddress, ...claim });
      say('Bob redeems it on Xahau with his own account ...');
      const res = await L.submit(client, bobWallet, tx);
      say(`redeemed: ${res.hash} (${(res.meta && res.meta.TransactionResult) || 'submitted'}, ledger ${res.ledger_index || '?'})`);
      for (let i = 0; i < 6 && !(bobNow > bobBefore); i++) { await sleep(5000); bobNow = await L.xahBalance(client, bobX.address); say(`  t+${(i + 1) * 5}s: Bob on-ledger ${bobNow} XAH (was ${bobBefore})`); }
      fs.writeFileSync(path.join(outDir, 'bob-claim.json'), JSON.stringify({ at: new Date().toISOString(), cluster: master, channel: claim.ch, opened: opened || null, claim, redemption: res.hash }, null, 2));
      say('written deploy/testnet/out/bob-claim.json');
    }
  } else {
    say('watching Xahau for Bob\'s payout ...');
    for (let i = 0; i < 12 && !(bobNow > bobBefore); i++) { await sleep(10000); bobNow = await L.xahBalance(client, bobX.address); say(`  t+${(i + 1) * 10}s: Bob on-ledger ${bobNow} XAH (was ${bobBefore})`); }
  }
  if (channelId) {
    say('Alice asks to close her channel ...');
    await L.submit(client, aliceWallet, { TransactionType: 'PaymentChannelClaim', Account: aliceWallet.classicAddress, Channel: channelId, Flags: 0x00020000 });
    let closed = false;
    for (let i = 0; i < 12 && !closed; i++) { await sleep(10000); closed = (await L.accountChannels(client, aliceX.address, master)).length === 0; say(`  t+${(i + 1) * 10}s: channel ${closed ? 'closed' : 'still open'}`); }
    say(`Alice on-ledger ${await L.xahBalance(client, aliceX.address)} XAH`);
  }
  await alice.disconnect(); await bob.disconnect(); await client.disconnect();
  process.exit(0);
}

main().catch(async (e) => {
  say('FAILED', e && e.stack ? e.stack : e);
  if (tracer.entries.length) { try { console.log('\n' + await writeTrace()); } catch (e2) { say('could not write the trace:', e2.message); } }
  process.exit(1);
});
