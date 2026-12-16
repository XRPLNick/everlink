#!/usr/bin/env node
'use strict';
// The pool, on a real cluster (docs/money.md, "Liquidity providers"): Alice opens a payment
// channel to the cluster's account and claims it, buys into the pool with part of her balance,
// reads what her shares are worth, sells them back, and has the proceeds paid out to her
// account — watching Xahau for each of the cluster's own transactions on the way (the
// redemption of her claim, her payout, the close of her channel).
//
//   node deploy/testnet/pool.js [depositDrops]     (EV_NETWORK=mainnet; default 1 XAH)
//   node deploy/testnet/pool.js --read              (print the pool and Alice's holding; nothing moves)
//
// Reads deploy/testnet/tenant.<network>.json (address and server only), peers.<network>.json
// (Alice's account and HotPocket identity) and contract/dist/cluster.json. Alice needs about
// 3.5 XAH on the ledger: the channel (EVERLINK_CHANNEL_DROPS, 2 XAH) plus her reserve and fees.
const fs = require('fs');
const path = require('path');
const HotPocket = require('hotpocket-js-client');
const { HotPocketPlugin, hotPocketClientFactory } = require(path.join(__dirname, '..', '..', 'plugin', 'src'));
const L = require('./lib');

const NETWORK = (process.env.EV_NETWORK || 'mainnet').toLowerCase();
const readOnly = process.argv.includes('--read');
const depositDrops = Number(process.argv.filter((a) => !a.startsWith('--'))[2] || process.env.EVERLINK_DEPOSIT_DROPS || 1_000_000);
const channelDrops = Number(process.env.EVERLINK_CHANNEL_DROPS || 2_000_000);
const tenant = JSON.parse(fs.readFileSync(path.join(__dirname, `tenant.${NETWORK}.json`), 'utf8'));
const peersFile = path.join(__dirname, `peers.${NETWORK}.json`);
const peers = JSON.parse(fs.readFileSync(peersFile, 'utf8'));
const cluster = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'contract', 'dist', 'cluster.json'), 'utf8'));
const nodes = cluster.nodes.filter((n) => n.domain && n.userPort);
const XAH = (d) => `${(Number(d) / 1e6).toFixed(6)} XAH`;
const { say, sleep } = L;
const hex = (u) => Buffer.from(u).toString('hex');

// The account's own recent transactions of one type that mention a channel — to name the hash.
// (account_tx also lists transactions by others that touched the account, e.g. the channel's
// owner closing it, so the Account field is checked.)
async function findOwnTx(client, account, type, channel) {
  const res = await client.request({ command: 'account_tx', account, limit: 40, ledger_index_min: -1, ledger_index_max: -1 });
  for (const t of res.result.transactions || []) {
    const tx = t.tx || t.tx_json || {};
    if (tx.Account === account && tx.TransactionType === type && (!channel || tx.Channel === channel) && t.meta && t.meta.TransactionResult === 'tesSUCCESS') return { hash: tx.hash || t.hash, ledger: tx.ledger_index || t.ledger_index };
  }
  return null;
}

(async () => {
  const master = tenant.address;
  const client = await L.connect(tenant.server);
  const alice = peers.alice;
  const wallet = L.xrpl.Wallet.fromSeed(alice.seed, { algorithm: 'ecdsa-secp256k1' });
  if (wallet.classicAddress !== alice.address) throw new Error(`wallet address ${wallet.classicAddress} != ${alice.address}`);
  const claimKey = require('ripple-keypairs').deriveKeypair(alice.seed).privateKey; // signs her claims (as the demo does)
  let keys;
  if (alice.hp && alice.hp.privateKey) keys = await HotPocket.generateKeys(alice.hp.privateKey);
  else { keys = await HotPocket.generateKeys(); peers.alice.hp = { privateKey: hex(keys.privateKey), publicKey: hex(keys.publicKey) }; fs.writeFileSync(peersFile, JSON.stringify(peers, null, 2)); }
  const node = nodes[0];
  const plugin = new HotPocketPlugin({ keys, servers: [`wss://${node.domain}:${node.userPort}`], createClient: hotPocketClientFactory(), log: (...a) => say('plugin:', ...a) });
  const payouts = [];
  plugin.on('payout', (m) => { payouts.push(m); say(`payout ${m.status}: ${XAH(m.amt)} ${m.tx || ''} ${m.reason || ''}`); });
  plugin.on('lp', (m) => say('lp event:', JSON.stringify(m)));
  plugin.on('connector_error', (m) => say('connector says:', JSON.stringify(m)));
  await plugin.connect();

  const info = await plugin.getInfo();
  say(`cluster ${info.masterAddress} (${nodes.length} nodes, via ${node.domain}); build ${info.build || 'unknown'}; steward ${info.stewardKey ? info.stewardKey.slice(0, 12) + '…' : 'none'}; predecessor ${info.predecessorAddress || 'none'}; rounds ${info.rounds}`);
  const show = async (label) => {
    const p = await plugin.getPool();
    say(`${label}: pool worth ${XAH(p.poolValue)} (${XAH(p.liquidValue)} liquid), ${p.totalShares} shares (${p.ownShares} the cluster's own, ${p.providerShares} providers'); Alice ${p.yourShares} shares worth ${XAH(p.yourValue)}, ${p.sellableShares} sellable now; min ${XAH(p.minDeposit)}, cap ${XAH(p.cap)}, open ${p.open}`);
    return p;
  };
  await show('pool');
  const bal0 = await plugin.getBalance();
  say(`Alice ${alice.address}: on-ledger ${await L.xahBalance(client, alice.address)} XAH; at the connector ${XAH(bal0.balance)} balance, ${bal0.lpShares} shares`);
  if (readOnly) { await plugin.disconnect(); await client.disconnect(); process.exit(0); }
  const t = tenant.network === 'mainnet' ? 'real money on Xahau mainnet' : tenant.network;
  say(`this run: channel of ${XAH(channelDrops)}, claim it all, deposit ${XAH(depositDrops)}, sell back, pay out, close (${t})`);
  const out = { cluster: master, build: info.build, node: `${node.domain}:${node.userPort}` };

  // 1. Fund: a channel to the cluster's account, claimed in full.
  let balance = BigInt(bal0.balance);
  if (balance < BigInt(depositDrops)) {
    const onLedger = await L.xahBalance(client, alice.address);
    if (onLedger * 1e6 < channelDrops + 1_500_000) throw new Error(`Alice ${alice.address} has ${onLedger} XAH: needs the channel (${XAH(channelDrops)}) plus reserve and fees`);
    say(`Alice opens a ${XAH(channelDrops)} channel to ${master} ...`);
    const { channelId, hash } = await L.createChannel(client, wallet, master, channelDrops, 3600);
    out.channel = channelId; out.channelCreateTx = hash;
    say(`channel ${channelId} (tx ${hash}); waiting for the cluster to see it ...`);
    let ack = null;
    for (let i = 0; i < 18 && !(ack && ack.ok); i++) {
      if (i) await sleep(10000);
      ack = await plugin.sendClaim({ channel: channelId, amount: channelDrops, privateKey: claimKey });
      say(`claim attempt ${i + 1}: ${ack.ok ? `accepted, credited ${XAH(ack.credited)}` : ack.reason}`);
    }
    if (!ack || !ack.ok) throw new Error('claim never accepted: ' + JSON.stringify(ack));
    balance = BigInt((await plugin.getBalance()).balance);
  }
  say(`Alice's connector balance: ${XAH(balance)}`);

  // 2. Buy in.
  const before = await show('before the deposit');
  const dep = await plugin.depositLiquidity(depositDrops);
  say(`deposit: ${JSON.stringify(dep)}`);
  if (!dep.ok) throw new Error(`deposit refused: ${dep.reason}`);
  out.deposit = dep;
  const after = await show('after the deposit');
  if (before.totalShares === '0') say(`the pool began with this deposit: the cluster's ${XAH(before.poolValue)} of float became ${after.ownShares} shares of its own, one per drop`);

  // 3. The redemption of her claim, on the ledger (the cluster redeems at once: 2 XAH is over its threshold).
  if (out.channel) {
    for (let i = 0; i < 24; i++) {
      const chans = await L.accountChannels(client, alice.address, master);
      const redeemed = chans.length ? Number(chans[0].balance) : 0;
      if (redeemed >= channelDrops) { const tx = await findOwnTx(client, master, 'PaymentChannelClaim', out.channel); out.redeemTx = tx; say(`claim redeemed on-ledger by the cluster${tx ? `: ${tx.hash} (ledger ${tx.ledger})` : ''}`); break; }
      say(`  t+${i * 10}s: ${XAH(redeemed)} of the claim redeemed on-ledger`);
      await sleep(10000);
    }
  }
  await show('with the claim redeemed');

  // 4. Sell back — everything that sells now — and read again.
  const sold = await plugin.withdrawLiquidity('all');
  say(`sale: ${JSON.stringify(sold)}`);
  if (!sold.ok) throw new Error(`sale refused: ${sold.reason}`);
  out.sale = sold;
  await show('after the sale');
  const bal1 = await plugin.getBalance();
  say(`Alice's connector balance: ${XAH(bal1.balance)}, ${bal1.lpShares} shares`);

  // 5. Pay out, and watch for it.
  const ledgerBefore = await L.xahBalance(client, alice.address);
  await plugin.setPayoutAddress(alice.address);
  await plugin.withdraw();
  for (let i = 0; i < 24; i++) {
    await sleep(10000);
    const now = await L.xahBalance(client, alice.address);
    const validated = payouts.find((m) => m.status === 'validated');
    say(`  t+${(i + 1) * 10}s: Alice on-ledger ${now} XAH (was ${ledgerBefore})${validated ? `; payout ${validated.tx}` : ''}`);
    if (validated && now > ledgerBefore) { out.payoutTx = validated.tx; out.payoutDrops = validated.amt; break; }
  }
  if (!out.payoutTx) say('payout not seen validated yet (check `node deploy/testnet/run.js --network mainnet --stage status`; the balance stays hers)');

  // 6. Close the channel. Nothing is left in it, so the ledger closes it on Alice's own request
  //    at once (a channel with funds left would only get an expiry, and the cluster, as the
  //    destination, would close it — see demo-testnet.js).
  if (out.channel) {
    const own = await L.submit(client, wallet, { TransactionType: 'PaymentChannelClaim', Account: wallet.classicAddress, Channel: out.channel, Flags: 0x00020000 });
    out.aliceCloseTx = own.hash;
    for (let i = 0; i < 18; i++) {
      if ((await L.accountChannels(client, alice.address, master)).length === 0) {
        const tx = await findOwnTx(client, master, 'PaymentChannelClaim', out.channel);
        if (tx && tx.hash !== out.redeemTx?.hash) { out.closeTx = tx; say(`channel closed by the cluster: ${tx.hash} (ledger ${tx.ledger})`); } else say(`channel closed on Alice's own request (${own.hash}): nothing was left in it`);
        break;
      }
      say(`  t+${(i + 1) * 10}s: channel still open`);
      await sleep(10000);
    }
  }
  say(`Alice on-ledger ${await L.xahBalance(client, alice.address)} XAH; cluster account ${await L.xahBalance(client, master)} XAH`);
  await show('at the end');
  fs.mkdirSync(path.join(__dirname, 'out'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'out', 'pool.json'), JSON.stringify({ at: new Date().toISOString(), ...out }, null, 2));
  say('written deploy/testnet/out/pool.json');
  await plugin.disconnect(); await client.disconnect();
  process.exit(0);
})().catch((e) => { say('FAILED', e && e.stack ? e.stack : e); process.exit(1); });
