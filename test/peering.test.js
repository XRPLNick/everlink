'use strict';

// Two simulated clusters on one mock ledger become each other's peers (docs/peering.md): each
// publishes its key and endpoints in its account's Domain, one opens a channel to the other's
// account on the first packet that needs it, pays for each packet with a claim its nodes sign
// into the page it keeps for the other, and reads the other's page — its packets, claims and
// answers — out of its nodes, voted in as facts. Nothing is pushed but a hello. Alice at A pays
// Bob at B; Bob rejects one; the books on both sides agree.

const test = require('node:test');
const assert = require('node:assert/strict');
const IlpPacket = require('ilp-packet');
const kp = require('ripple-keypairs');
const { createSimConnector } = require('../sim/cluster');
const { MockXahau } = require('../sim/mock-xahau');
const { SimClient, edKeys } = require('../sim/hotpocket-sim');
const { HotPocketPlugin } = require('../plugin/src');
const { clusterPeerKey } = require('../contract/src/core/connector');
const H = require('./helpers');

const A_ACCOUNT = 'rC1usterAAAAAAAAAAAAAAAAAAAAAAAAAA';
const B_ACCOUNT = 'rC1usterBBBBBBBBBBBBBBBBBBBBBBBBBB';
const sleepRounds = (cluster, n) => new Promise((resolve) => { let c = 0; const h = () => { if (++c >= n) { cluster.off('round', h); resolve(); } }; cluster.on('round', h); });
const waitFor = (cluster, pred, maxRounds) => new Promise((resolve, reject) => {
  let c = 0;
  const h = () => { if (pred()) { cluster.off('round', h); resolve(c); } else if (++c >= maxRounds) { cluster.off('round', h); reject(new Error(`not within ${maxRounds} rounds`)); } };
  cluster.on('round', h);
});

test('two clusters peer over the ledger and the link: Alice at A pays Bob at B by a claim that rides with the packet; a second payment spends the float; a rejection refunds both books', async (t) => {
  const mock = new MockXahau();
  // Both clusters have run a while (a young ledger hid the greeting rule: a neighbour never heard
  // from counted as present in a cluster's first rounds, and the first mainnet pair waited on each other).
  const A = createSimConnector({ mock, masterAddress: A_ACCOUNT, roundTimeMs: 30, startLcl: 1000, config: { feeBps: 100, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000' } });
  const B = createSimConnector({ mock, masterAddress: B_ACCOUNT, roundTimeMs: 30, startLcl: 2000, config: { feeBps: 100 } });
  t.after(async () => { await A.cluster.stop(); await B.cluster.stop(); });
  const FEE = 12n * 5n;
  const aliceKeys = H.channelKeys(); mock.fund(aliceKeys.address, 30_000_000n);
  const aliceChannel = mock.createChannel({ account: aliceKeys.address, destination: A_ACCOUNT, amount: 20_000_000n, publicKey: aliceKeys.publicKey });
  const alice = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://a'], createClient: async ({ keys }) => new SimClient(A.cluster, keys) });
  const bob = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://b'], createClient: async ({ keys }) => new SimClient(B.cluster, keys) });
  const fulfillments = new Map(); let bobRejects = false;
  bob.registerDataHandler(async (buf) => {
    const p = IlpPacket.deserializeIlpPrepare(buf);
    if (bobRejects) return IlpPacket.serializeIlpReject({ code: 'F06', triggeredBy: 'g.bob', message: 'not today', data: Buffer.alloc(0) });
    return IlpPacket.serializeIlpFulfill({ fulfillment: fulfillments.get(p.executionCondition.toString('hex')), data: Buffer.alloc(0) });
  });
  A.cluster.start(); B.cluster.start();
  await alice.connect(); await bob.connect();
  await bob.setPayoutAddress('rBobPayoutAddress1111111111111111');
  await sleepRounds(A.cluster, 3);
  const infoA = await alice.getInfo(); const infoB = await bob.getInfo();
  assert.ok(infoA.thresholdKey && infoB.thresholdKey, 'both clusters have their key');
  assert.equal(infoA.connectorAddress, `g.everlink.${A_ACCOUNT}`, 'the prefix carries the account');
  assert.equal(infoB.ilpAddress, `g.everlink.${B_ACCOUNT}.${bob.publicKey.replace(/^ed/, 'ed')}`);
  assert.equal((await alice.sendClaim({ channel: aliceChannel, amount: 15_000_000, privateKey: aliceKeys.privateKey })).ok, true);
  // Each cluster published its phone book on the ledger.
  await waitFor(A.cluster, () => mock.accountInfo(A_ACCOUNT).domain && mock.accountInfo(B_ACCOUNT).domain, 20);
  assert.equal(mock.accountInfo(B_ACCOUNT).domain, `everlink:${infoB.thresholdKey.pub};sim://${B_ACCOUNT}`);
  assert.equal((await alice.getInfo()).peering.domain, mock.accountInfo(A_ACCOUNT).domain);

  const pay = async (drops, maxTries = 30) => {
    const tries = [];
    for (let i = 0; i < maxTries; i++) {
      const { fulfillment, condition } = H.condition(); fulfillments.set(condition.toString('hex'), fulfillment);
      const prepare = IlpPacket.serializeIlpPrepare({ amount: String(drops), destination: `${infoB.ilpAddress}.x`, expiresAt: new Date(Date.now() + 40_000), executionCondition: condition, data: Buffer.alloc(0) });
      const reply = IlpPacket.deserializeIlpPacket(await alice.sendData(prepare));
      tries.push(reply.type === IlpPacket.Type.TYPE_ILP_FULFILL ? 'FULFILL' : `${reply.data.code} ${reply.data.message}`);
      if (reply.type === IlpPacket.Type.TYPE_ILP_FULFILL || reply.data.code.startsWith('F')) return { reply, tries };
      await sleepRounds(A.cluster, 2);
    }
    return { reply: null, tries };
  };
  // 1. The first payment finds the way: A looks B up, opens a channel to it, then pays.
  const first = await pay(200_000);
  assert.ok(first.reply && first.reply.type === IlpPacket.Type.TYPE_ILP_FULFILL, first.tries.join(' | '));
  assert.ok(first.tries.some((x) => x.startsWith('T01 no route to that cluster yet')), first.tries.join(' | '));
  assert.ok(first.tries.some((x) => x.startsWith('T04 no float at the neighbour yet')), first.tries.join(' | '));
  assert.equal((await bob.getBalance()).balance, '196020', 'Bob got the packet less two fees of 1 %');
  assert.equal((await alice.getBalance()).balance, '14800000');
  await sleepRounds(A.cluster, 3);
  let pa = (await alice.getInfo()).peering; let pb = (await bob.getInfo()).peering;
  let nb = pa.neighbours.find((n) => n.account === B_ACCOUNT); let na = pb.neighbours.find((n) => n.account === A_ACCOUNT);
  assert.ok(nb && na, JSON.stringify([pa, pb]));
  assert.equal(nb.key, clusterPeerKey(infoB.thresholdKey.pub), 'A knows B by the key in B\'s Domain');
  assert.equal(na.key, clusterPeerKey(infoA.thresholdKey.pub));
  assert.ok(nb.present && na.present);
  // A's channel to B holds the float; A paid 198,000 to B by a claim for exactly that.
  const chan = [...mock.channels.values()].find((c) => c.account === A_ACCOUNT && c.destination === B_ACCOUNT);
  assert.ok(chan && chan.amount === 5_000_000n && chan.publicKey === infoA.thresholdKey.pub, 'a channel under A\'s key');
  assert.deepEqual([nb.channel.id, nb.channel.claimed, nb.oursThere.balance, nb.oursThere.held], [chan.id, '198000', '0', '0'], JSON.stringify(nb));
  assert.deepEqual([na.theirBalanceHere], ['0'], 'B spent all of A\'s claim on the packet');
  assert.equal(nb.reported.balance, '0', 'and says so');
  // 2. A second payment: another claim rides along (the float is spent as it comes).
  const second = await pay(300_000);
  assert.ok(second.reply && second.reply.type === IlpPacket.Type.TYPE_ILP_FULFILL, second.tries.join(' | '));
  assert.equal((await bob.getBalance()).balance, String(196_020 + 294_030));
  await sleepRounds(A.cluster, 3);
  nb = (await alice.getInfo()).peering.neighbours.find((n) => n.account === B_ACCOUNT);
  assert.equal(nb.channel.claimed, '495000');
  // 3. Bob refuses: B's Reject comes back through the mailbox, Alice is refunded, and A's money
  //    at B is back on A's book — nothing spent.
  bobRejects = true;
  const third = await pay(100_000);
  assert.ok(third.reply && third.reply.data.code === 'F06', third.tries.join(' | '));
  assert.equal((await alice.getBalance()).balance, '14500000', 'refunded');
  await sleepRounds(A.cluster, 3);
  nb = (await alice.getInfo()).peering.neighbours.find((n) => n.account === B_ACCOUNT);
  na = (await bob.getInfo()).peering.neighbours.find((n) => n.account === A_ACCOUNT);
  assert.deepEqual([nb.oursThere.balance, nb.oursThere.held, na.theirBalanceHere], ['99000', '0', '99000'], `both books: ${JSON.stringify([nb.oursThere, na.theirBalanceHere])}`);
  assert.equal(nb.channel.claimed, '594000', 'the claim for the rejected packet stands; the money is A\'s balance at B now');
  // 4. The next payment spends that balance first: no new claim needed.
  bobRejects = false;
  const fourth = await pay(50_000);
  assert.ok(fourth.reply && fourth.reply.type === IlpPacket.Type.TYPE_ILP_FULFILL, fourth.tries.join(' | '));
  await sleepRounds(A.cluster, 3);
  nb = (await alice.getInfo()).peering.neighbours.find((n) => n.account === B_ACCOUNT);
  assert.deepEqual([nb.channel.claimed, nb.oursThere.balance], ['594000', '49500']);
  // The pool of A counts its money at B: the channel's unclaimed rest and the balance there.
  const poolA = await alice.getPool();
  const spentByA = 198_000n + 297_000n + 99_000n; // claims signed (the rejected one included: its money sits at B as A's balance)
  // 50 XAH - 5 XAH into the channel (- its fee) - the Domain's fee + Alice's 15 XAH claim (redeemed, a fee)
  // + 5 XAH channel - 594,000 claimed + 49,500 at B - Alice's 14.45 XAH - 3 XAH reserve
  assert.equal(poolA.poolValue, String(50_000_000n - 5_000_000n - 3n * FEE + 15_000_000n + 5_000_000n - spentByA + 49_500n - 14_450_000n - 3_000_000n), JSON.stringify(poolA));
  // B redeems A's claims on its own schedule (above its threshold, or at the end); the ledger shows
  // nothing redeemed yet at 0.594 XAH under a 10 XAH threshold.
  assert.equal(mock.channels.get(chan.id).balance, 0n);
  assert.equal(A.cluster.forked || B.cluster.forked, false);
  await alice.disconnect(); await bob.disconnect();
});
