'use strict';

// The unchanged contract, run as a 3-node simulated HotPocket cluster against a mock
// Xahau ledger: claims in, packets routed, channels redeemed, peers paid out, hosts paid.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSimConnector } = require('../sim/cluster');
const { events } = require('../sim/hotpocket-sim');
const H = require('./helpers');

function collect(client) {
  const got = [];
  client.on(events.contractOutput, ({ outputs }) => { for (const o of outputs) got.push(JSON.parse(o)); });
  return got;
}
async function submit(client, msg) {
  const { submissionStatus } = await client.submitContractInput(typeof msg === 'string' ? msg : JSON.stringify(msg));
  return submissionStatus;
}
const find = (arr, pred) => arr.find(pred);
const sleepRounds = (cluster, n) => new Promise((resolve) => { let c = 0; const h = () => { if (++c >= n) { cluster.off('round', h); resolve(); } }; cluster.on('round', h); });
// Wait until `pred()` holds, checking after every round, for at most `maxRounds` rounds.
const waitFor = (cluster, pred, maxRounds) => new Promise((resolve, reject) => {
  let c = 0;
  const h = () => { if (pred()) { cluster.off('round', h); resolve(c); } else if (++c >= maxRounds) { cluster.off('round', h); reject(new Error(`not within ${maxRounds} rounds`)); } };
  cluster.on('round', h);
});

test('3-node cluster: claim, route, redeem, pay out, and keep the hosts paid', async (t) => {
  const sim = createSimConnector({
    nodeCount: 3, roundTimeMs: 30, factsEvery: 1,
    config: { feeBps: 100, minExpiryWindowMs: 500, redeemThresholdDrops: '2000000', payoutThresholdDrops: '1500000', reserveDrops: '20000000', evrReserve: '20', evrTopUpXahDrops: '2000000', evrTopUpMinEvr: '6', leaseExtendMoments: 4 },
  });
  const { cluster, mock, master } = sim;
  t.after(() => cluster.stop());
  const errors = [];
  cluster.on('error', (e) => errors.push(e));

  // Alice opens a 5 XAH channel to the connector's multisig account.
  const aliceKeys = H.channelKeys();
  mock.fund(aliceKeys.address, 100_000_000n);
  const channel = mock.createChannel({ account: aliceKeys.address, destination: master, amount: 5_000_000n, publicKey: aliceKeys.publicKey });

  const alice = sim.peerClient(); const bob = sim.peerClient();
  await alice.connect(); await bob.connect();
  const aOut = collect(alice); const bOut = collect(bob);
  cluster.start();

  // Round with facts first so the channel is observed, then Alice's claim.
  await sleepRounds(cluster, 1);
  await submit(alice, H.claimInput(channel, 3_000_000, aliceKeys.privateKey, { peer: alice.publicKey }));
  await sleepRounds(cluster, 2);
  const ack = find(aOut, (m) => m.t === 'claim_ack');
  assert.ok(ack && ack.ok, `claim accepted: ${JSON.stringify(ack)}`);
  assert.equal(ack.credited, '3000000');

  // Bob registers a payout address; Alice pays Bob 2 XAH through the connector.
  await submit(bob, { t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' });
  const { fulfillment, condition } = H.condition();
  const dest = `${H.peerAddress(sim.config, bob.publicKey)}.invoice42`;
  await submit(alice, H.prepareInput('pay1', { amount: 2_000_000, destination: dest, expiresAt: Date.now() + 30_000, condition }));
  await sleepRounds(cluster, 2);
  const fwd = find(bOut, (m) => m.t === 'ilp');
  assert.ok(fwd, 'bob received the forwarded prepare');
  assert.equal(H.decodeOut(fwd).data.amount, '1980000');
  await submit(bob, H.fulfillInput(fwd.id, fulfillment));
  await sleepRounds(cluster, 2);
  const ful = find(aOut, (m) => m.t === 'ilp' && m.id === 'pay1');
  assert.ok(ful, 'alice got a reply');
  assert.equal(H.decodeOut(ful).type, 13);

  // Settlement: the channel is redeemed on-ledger (3 XAH >= 2 XAH threshold) and Bob is
  // paid out (1.98 XAH >= 1.5 XAH threshold), both by multisigned txs the mock validates.
  await sleepRounds(cluster, 4);
  const paid = find(bOut, (m) => m.t === 'payout' && m.status === 'validated');
  assert.ok(paid, `bob paid out: ${JSON.stringify(bOut.filter((m) => m.t === 'payout'))}`);
  assert.equal(paid.amt, '1980000');
  assert.equal(mock.balance('rBobPayoutAddress1111111111111111'), 1_980_000n);
  assert.equal(mock.channels.get(channel).balance, 3_000_000n, 'claim redeemed on ledger');

  // Read requests reflect the same state.
  const bal = JSON.parse(await alice.submitContractReadRequest(JSON.stringify({ t: 'balance' })));
  assert.equal(bal.balance, '1000000');
  const info = JSON.parse(await bob.submitContractReadRequest(JSON.stringify({ t: 'info' })));
  assert.equal(info.ilpAddress, H.peerAddress(sim.config, bob.publicKey));

  // Hosting keeps itself paid: fast-forward the leases toward expiry and watch the cluster
  // renew them — one per round, the most urgent first — paying each host in EVR; when EVR
  // runs low the treasury buys more with XAH.
  for (const lease of mock.leases.values()) lease.expiresAt = Date.now() + lease.momentMs; // < 2 moments left
  await waitFor(cluster, () => [...mock.leases.values()].every((l) => l.expiresAt > Date.now() + 4 * l.momentMs), 12);
  const hostEvr = ['rHost0', 'rHost1', 'rHost2'].reduce((sum, h) => sum + mock.evr(h), 0);
  assert.equal(hostEvr, 3 * 4 * 2, 'paid 3 hosts x 4 moments x 2 EVR');
  // 30 - 24 = 6 EVR left < 20 reserve -> top-up offers (2 XAH at 0.25 XAH/EVR = 8 EVR each) until the reserve is met
  await sleepRounds(cluster, 6);
  assert.ok(mock.evr(master) >= 20, `EVR topped up: ${mock.evr(master)}`);
  assert.ok(mock.log.some((l) => l.type === 'OfferCreate' && l.resultCode === 'tesSUCCESS'));

  await cluster.stop();
  assert.deepEqual(errors, [], 'no consensus forks');
  assert.equal(cluster.forked, false);
});

test('3-node cluster: when the hosts can no longer be paid, the last will pays everyone out; a rescue reverses it', async (t) => {
  const sim = createSimConnector({
    nodeCount: 3, roundTimeMs: 30, factsEvery: 1,
    // evrReserve 0: the treasury never buys EVR, so nothing but our own hand can rescue the hosting.
    config: { feeBps: 100, minExpiryWindowMs: 500, redeemThresholdDrops: '2000000', payoutThresholdDrops: '1500000', reserveDrops: '20000000', evrReserve: '0', lastWillGraceRounds: 5, leaseExtendMoments: 4 },
  });
  const { cluster, mock, master } = sim;
  t.after(() => cluster.stop());
  const errors = [];
  cluster.on('error', (e) => errors.push(e));

  const aliceKeys = H.channelKeys();
  mock.fund(aliceKeys.address, 100_000_000n);
  const channel = mock.createChannel({ account: aliceKeys.address, destination: master, amount: 5_000_000n, publicKey: aliceKeys.publicKey });
  const alice = sim.peerClient(); const bob = sim.peerClient();
  await alice.connect(); await bob.connect();
  const aOut = collect(alice); const bOut = collect(bob);
  cluster.start();

  // Alice claims 3 XAH (redeemed on-ledger: above the 2 XAH threshold) and pays Bob 1 XAH; Bob's
  // 0.99 XAH stays below his payout threshold. Alice never registers a payout address.
  await sleepRounds(cluster, 1);
  await submit(alice, H.claimInput(channel, 3_000_000, aliceKeys.privateKey, { peer: alice.publicKey }));
  await submit(bob, { t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' });
  await sleepRounds(cluster, 2);
  const { fulfillment, condition } = H.condition();
  await submit(alice, H.prepareInput('pay1', { amount: 1_000_000, destination: H.peerAddress(sim.config, bob.publicKey), expiresAt: Date.now() + 30_000, condition }));
  await sleepRounds(cluster, 2);
  await submit(bob, H.fulfillInput(find(bOut, (m) => m.t === 'ilp').id, fulfillment));
  await sleepRounds(cluster, 4);
  assert.equal(mock.channels.get(channel).balance, 3_000_000n, 'claim redeemed');
  assert.equal(JSON.parse(await alice.submitContractReadRequest(JSON.stringify({ t: 'balance' }))).balance, '2000000');
  assert.equal(mock.balance('rBobPayoutAddress1111111111111111'), 0n, 'below the payout threshold');

  // The account's EVR is gone and the hosts' leases are inside the last half hour: every attempt
  // to extend them fails, so the cluster executes its last will while it can still sign.
  mock.acct(master).evr = 0;
  for (const lease of mock.leases.values()) lease.expiresAt = Date.now() + 20 * 60_000;
  await sleepRounds(cluster, 6);
  const info = JSON.parse(await alice.submitContractReadRequest(JSON.stringify({ t: 'info' })));
  assert.equal(info.winding, true, JSON.stringify(info.lease));
  assert.ok(!mock.log.some((l) => l.type === 'Payment' && l.resultCode === 'tecPATH_PARTIAL'), 'no renewal was even attempted: the core knows it cannot pay for a moment');
  const noticeA = find(aOut, (m) => m.t === 'last_will' && m.active);
  assert.ok(noticeA, 'alice was told');
  assert.equal(noticeA.payoutTo, aliceKeys.address, 'no payout address: back to the account that funded her channel');
  assert.equal(noticeA.payoutSource, 'channel');
  assert.equal(mock.balance(aliceKeys.address), 100_000_000n - 5_000_000n + 2_000_000n, 'alice got her 2 XAH back');
  assert.equal(mock.balance('rBobPayoutAddress1111111111111111'), 990_000n, 'bob got his 0.99 XAH although it was below the threshold');
  const bobPaid = find(bOut, (m) => m.t === 'payout' && m.status === 'validated');
  assert.equal(bobPaid.lastWill, true);
  // No new money is taken while winding down.
  await submit(alice, H.claimInput(channel, 3_500_000, aliceKeys.privateKey, { peer: alice.publicKey }));
  await sleepRounds(cluster, 2);
  assert.equal(find(aOut, (m) => m.t === 'claim_ack' && m.amt === '3500000').reason, 'connector is winding down');

  // A rescue: EVR arrives, the renewals go through, and normal service resumes.
  mock.fundEvr(master, 30);
  await waitFor(cluster, () => [...mock.leases.values()].every((l) => l.expiresAt > Date.now() + 3 * l.momentMs), 400);
  await waitFor(cluster, () => find(aOut, (m) => m.t === 'last_will' && m.active === false), 20);
  assert.equal(JSON.parse(await alice.submitContractReadRequest(JSON.stringify({ t: 'info' }))).winding, false);
  await submit(alice, H.claimInput(channel, 3_500_000, aliceKeys.privateKey, { peer: alice.publicKey }));
  await sleepRounds(cluster, 2);
  assert.equal(find(aOut, (m) => m.t === 'claim_ack' && m.amt === '3500000' && m.ok).credited, '500000');

  await cluster.stop();
  assert.deepEqual(errors, [], 'no consensus forks');
  assert.equal(cluster.forked, false);
});

test('3-node cluster: a host that will not take the payment does not stop the other two from being renewed', async (t) => {
  const sim = createSimConnector({ nodeCount: 3, roundTimeMs: 30, factsEvery: 1, config: { leaseExtendMoments: 4, lastWillGraceRounds: 5 } });
  const { cluster, mock } = sim;
  t.after(() => cluster.stop());
  const errors = [];
  cluster.on('error', (e) => errors.push(e));
  const alice = sim.peerClient(); await alice.connect();
  const [n0, n1, n2] = cluster.nodes.map((n) => n.publicKey);
  cluster.start();
  await sleepRounds(cluster, 2);

  // All three leases inside the renewal window, the middle host refusing every payment. Under
  // everpocket's serial queue the refusing host would have blocked the nodes behind it for good;
  // here the two others are renewed within a few rounds and the refusing one is retried on its
  // own backoff. The most urgent node (n2, expiring first) goes first.
  mock.leases.get(n0).expiresAt = Date.now() + 90 * 60_000;
  mock.leases.get(n1).expiresAt = Date.now() + 60 * 60_000; mock.leases.get(n1).refuse = true;
  mock.leases.get(n2).expiresAt = Date.now() + 45 * 60_000;
  await waitFor(cluster, () => mock.leases.get(n0).expiresAt > Date.now() + 4 * 3600_000 && mock.leases.get(n2).expiresAt > Date.now() + 4 * 3600_000, 12);
  await sleepRounds(cluster, 2); // the lease fact follows the ledger by an observation
  const order = mock.log.filter((l) => l.type === 'Payment').map((l) => l.resultCode);
  assert.equal(order[0], 'tesSUCCESS', `most urgent first: ${JSON.stringify(mock.log)}`);
  assert.ok(mock.log.some((l) => l.lease === n1 && l.resultCode === 'tecHOOK_REJECTED'), 'the refusing host was tried');
  assert.ok(mock.leases.get(n1).expiresAt < Date.now() + 2 * 3600_000, 'and not renewed');
  let info = JSON.parse(await alice.submitContractReadRequest(JSON.stringify({ t: 'info' })));
  assert.ok(info.leases[n1].attempts >= 1 && info.leases[n1].backoffUntilLcl > cluster.lclSeqNo, JSON.stringify(info.leases));
  assert.ok(!info.leases[n0].attempts && !info.leases[n2].attempts, 'the others succeeded first time');
  // The signer quorum (2 of 3) is safe, so no last will: its deadline is the second-latest expiry.
  assert.equal(info.winding, false);
  assert.ok(info.lease.deadlineMs > Date.now() + 4 * 3600_000, JSON.stringify(info.lease));
  // The host relents: the next attempt after the backoff succeeds and the attempt count resets.
  mock.leases.get(n1).refuse = false;
  await waitFor(cluster, () => mock.leases.get(n1).expiresAt > Date.now() + 4 * 3600_000, 300);
  info = JSON.parse(await alice.submitContractReadRequest(JSON.stringify({ t: 'info' })));
  assert.equal(info.leases[n1].attempts, 0);
  assert.ok(info.leases[n1].extendedLcl > 0);

  await cluster.stop();
  assert.deepEqual(errors, [], 'no consensus forks');
  assert.equal(cluster.forked, false);
});

test('3-node cluster observing the ledger every third round renews each node once, and buys only what it can pay for', async (t) => {
  const sim = createSimConnector({ nodeCount: 3, roundTimeMs: 30, factsEvery: 3, config: { leaseExtendMoments: 4, lastWillGraceRounds: 5, evrReserve: '0' } });
  const { cluster, mock, master } = sim;
  t.after(() => cluster.stop());
  const errors = [];
  cluster.on('error', (e) => errors.push(e));
  const alice = sim.peerClient(); await alice.connect();
  cluster.start();
  await sleepRounds(cluster, 3);
  // 20 EVR on hand, hosts charge 2 EVR a moment: two nodes get their 4 moments (16 EVR), the
  // third can only be bought 2 (4 EVR) — and, with the lease fact refreshed only every third
  // round, no node is paid for twice on a stale fact.
  mock.acct(master).evr = 20;
  for (const lease of mock.leases.values()) lease.expiresAt = Date.now() + 30 * 60_000;
  await waitFor(cluster, () => mock.evr(master) < 10, 40);
  await sleepRounds(cluster, 12);
  const payments = mock.log.filter((l) => l.type === 'Payment' && l.resultCode === 'tesSUCCESS');
  assert.equal(payments.length, 3, `one renewal per node: ${JSON.stringify(mock.log)}`);
  const bought = [...mock.leases.values()].map((l) => Math.round((l.expiresAt - Date.now() - 30 * 60_000) / l.momentMs)).sort();
  assert.deepEqual(bought, [2, 4, 4], 'sized to the EVR on hand');
  assert.equal(mock.evr(master), 0);
  const info = JSON.parse(await alice.submitContractReadRequest(JSON.stringify({ t: 'info' })));
  assert.ok(Object.values(info.leases).every((l) => l.extendedLcl > 0 && !l.pending && l.attempts === 0), JSON.stringify(info.leases));
  await cluster.stop();
  assert.deepEqual(errors, [], 'no consensus forks');
});

test('a node with corrupted state is detected as a fork', async (t) => {
  const sim = createSimConnector({ nodeCount: 3, roundTimeMs: 20, leases: false });
  const { cluster } = sim;
  t.after(() => cluster.stop());
  const errors = [];
  cluster.on('error', (e) => errors.push(e));
  const alice = sim.peerClient(); await alice.connect();
  cluster.start();
  await sleepRounds(cluster, 2);
  // Tamper with node 2's state file between rounds.
  const fs = require('fs'); const path = require('path');
  const f = path.join(cluster.nodes[2].stateDir, 'connector-state.json');
  const s = JSON.parse(fs.readFileSync(f, 'utf8')); s.treasury.feesAccrued = '999999999';
  fs.writeFileSync(f, JSON.stringify(s));
  await submit(alice, { t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }).catch(() => {});
  await new Promise((r) => setTimeout(r, 150));
  await cluster.stop();
  assert.equal(cluster.forked, true);
  assert.match(errors[0].message, /diverged/);
});

const doneInfoBequest = (raw) => JSON.parse(Buffer.from(raw).toString()).successor.bequest;

test('3-node cluster hands over to its heir: balances follow the peers, the treasury follows, the old cluster stops renewing', async (t) => {
  const { MockXahau } = require('../sim/mock-xahau');
  const { edKeys } = require('../sim/hotpocket-sim');
  const mock = new MockXahau();
  const steward = edKeys();
  const A_MASTER = 'rPredecessorAccount11111111111111';
  const B_MASTER = 'rHeirAccount1111111111111111111111';
  const shared = { feeBps: 100, minExpiryWindowMs: 500, redeemThresholdDrops: '1000000000', payoutThresholdDrops: '1000000000', reserveDrops: '20000000', lastWillReserveDrops: '3000000', evrReserve: '0', leaseExtendMoments: 4, baseFeeDrops: '12' };
  const A = createSimConnector({ nodeCount: 3, roundTimeMs: 30, factsEvery: 1, mock, masterAddress: A_MASTER, config: { ...shared, stewardKey: steward.publicKey, successionNoticeSec: 1 } });
  const B = createSimConnector({ nodeCount: 3, roundTimeMs: 30, factsEvery: 1, mock, masterAddress: B_MASTER, config: { ...shared, predecessorAddress: A_MASTER } });
  t.after(() => { A.cluster.stop(); B.cluster.stop(); });
  const errors = [];
  A.cluster.on('error', (e) => errors.push(e)); B.cluster.on('error', (e) => errors.push(e));

  // Alice funds cluster A with a channel claim and pays Bob through it; Bob names no address.
  const aliceKeys = H.channelKeys();
  mock.fund(aliceKeys.address, 100_000_000n);
  const channel = mock.createChannel({ account: aliceKeys.address, destination: A_MASTER, amount: 5_000_000n, publicKey: aliceKeys.publicKey });
  const aliceA = A.peerClient();
  const bobKeys = edKeys();
  const bobAtA = A.peerClient(bobKeys); const bobAtB = B.peerClient(bobKeys);
  const stewardAtA = A.peerClient(steward);
  await aliceA.connect(); await bobAtA.connect(); await bobAtB.connect(); await stewardAtA.connect();
  const aOut = collect(aliceA); const bOutA = collect(bobAtA); const bOutB = collect(bobAtB); const sOut = collect(stewardAtA);
  A.cluster.start(); B.cluster.start();
  await sleepRounds(A.cluster, 1);
  await submit(aliceA, H.claimInput(channel, 3_000_000, aliceKeys.privateKey, { peer: aliceA.publicKey }));
  await submit(bobAtA, { t: 'withdraw' }); // Bob makes himself known to A (and is told he has no address; he never sets one)
  await sleepRounds(A.cluster, 2);
  assert.ok(find(aOut, (m) => m.t === 'claim_ack' && m.ok), 'claim accepted');
  const { fulfillment, condition } = H.condition();
  await submit(aliceA, H.prepareInput('pay1', { amount: 2_000_000, destination: `${H.peerAddress(A.config, bobKeys.publicKey)}.inv`, expiresAt: Date.now() + 30_000, condition }));
  await sleepRounds(A.cluster, 2);
  const fwd = find(bOutA, (m) => m.t === 'ilp');
  assert.ok(fwd, `bob got the prepare: bob ${JSON.stringify(bOutA)} alice ${JSON.stringify(aOut).slice(0, 600)}`);
  await submit(bobAtA, H.fulfillInput(fwd.id, fulfillment));
  await sleepRounds(A.cluster, 2);
  assert.equal(H.decodeOut(find(aOut, (m) => m.t === 'ilp' && m.id === 'pay1')).type, 13, 'paid');

  // The steward names B as A's heir with the shortest notice the configuration allows (1 s).
  // Everyone connected to A hears it; a stranger's attempt is refused.
  await submit(aliceA, { t: 'succeed', addr: B_MASTER, nodes: [{ domain: 'b.example.org', userPort: 26203 }] });
  await sleepRounds(A.cluster, 2);
  assert.equal(find(aOut, (m) => m.t === 'err' && m.reason === 'not the steward') !== undefined, true);
  await submit(stewardAtA, { t: 'succeed', addr: B_MASTER, nodes: [{ domain: 'b.example.org', userPort: 26203 }], build: 'cd'.repeat(32) });
  await sleepRounds(A.cluster, 2);
  assert.ok(find(sOut, (m) => m.t === 'ack' && m.of === 'succeed'), `steward acked: ${JSON.stringify(sOut)}`);
  assert.equal(find(bOutA, (m) => m.t === 'successor').phase, 'announced');
  const infoA = JSON.parse(Buffer.from(await aliceA.submitContractReadRequest(JSON.stringify({ t: 'info' }))).toString());
  assert.equal(infoA.successor.address, B_MASTER);

  // The notice passes: A hands over. Bob's 1.98 XAH and Alice's 1 XAH arrive at B as inherited
  // balances under the same keys; Alice's channel is redeemed first; then the treasury follows.
  await waitFor(A.cluster, () => find(bOutA, (m) => m.t === 'successor' && m.phase === 'handing-over'), 120);
  await waitFor(B.cluster, () => find(bOutB, (m) => m.t === 'inherited'), 200);
  const inh = find(bOutB, (m) => m.t === 'inherited');
  assert.equal(inh.amt, '1980000');
  assert.equal(inh.from, A_MASTER);
  const balB = JSON.parse(Buffer.from(await bobAtB.submitContractReadRequest(JSON.stringify({ t: 'balance' }))).toString());
  assert.equal(balB.balance, '1980000', "Bob's balance is at B without his doing anything");
  assert.deepEqual(balB.inherited.map((i) => i.amt), ['1980000']);
  const aliceAtB = B.peerClient(aliceA.keys);
  await aliceAtB.connect();
  const aliceBalB = async () => JSON.parse(Buffer.from(await aliceAtB.submitContractReadRequest(JSON.stringify({ t: 'balance' }))).toString()).balance;
  await waitFor(B.cluster, () => mock.accountTx(B_MASTER).filter((x) => x.tx.Account === A_MASTER).length >= 2, 200);
  await sleepRounds(B.cluster, 3);
  assert.equal(await aliceBalB(), '1000000', "Alice's unspent balance is at B too");
  assert.equal(mock.channels.get(channel).balance, 3_000_000n, "Alice's claim was redeemed before the hand-over");

  // The bequest: A's EVR, then its XAH down to the ledger reserve, to B; then A is done.
  await waitFor(A.cluster, () => find(bOutA, (m) => m.t === 'successor' && m.phase === 'done'), 400);
  assert.equal(mock.evr(A_MASTER), 0, 'the EVR held back for the XAH\'s journey follows once the XAH is through');
  assert.equal(mock.balance(A_MASTER), 3_000_000n, 'A keeps exactly the ledger reserve');
  assert.equal(mock.evr(B_MASTER), 60, 'B holds all the EVR');
  assert.deepEqual(Object.keys(doneInfoBequest(await aliceA.submitContractReadRequest(JSON.stringify({ t: 'info' })))).sort(), ['evr', 'evr2', 'xah']);
  assert.ok(mock.balance(B_MASTER) > 50_000_000n + 40_000_000n, `B holds the XAH (${mock.balance(B_MASTER)})`);
  const doneInfo = JSON.parse(Buffer.from(await aliceA.submitContractReadRequest(JSON.stringify({ t: 'info' }))).toString());
  assert.equal(doneInfo.successor.phase, 'done');
  assert.equal(doneInfo.successor.bequest.xah.status, 'validated');

  // A packet to A now points at B; a claim is refused; and A no longer renews its leases:
  // with its hosting about to end, nothing is bought and nothing is paid out.
  await submit(aliceA, H.prepareInput('pay2', { amount: 1000, destination: `${H.peerAddress(A.config, bobKeys.publicKey)}.inv`, expiresAt: Date.now() + 30_000, condition }));
  await sleepRounds(A.cluster, 2);
  const rej = H.decodeOut(find(aOut, (m) => m.t === 'ilp' && m.id === 'pay2'));
  assert.equal(rej.data.code, 'F02');
  assert.match(rej.data.message, /handed over to its successor at rHeirAccount/);
  const before = [...mock.leases.entries()].filter(([id]) => A.cluster.nodes.some((n) => n.publicKey === id));
  for (const [, l] of before) l.expiresAt = Date.now() + 30 * 60_000;
  await sleepRounds(A.cluster, 12);
  for (const [, l] of before) assert.ok(l.expiresAt < Date.now() + 31 * 60_000, 'not renewed');
  assert.equal(mock.balance(A_MASTER), 3_000_000n, 'nothing more leaves A');
  assert.deepEqual(errors, []);
});

test('3-node cluster: a liquidity provider buys into the pool, earns the fees, sells at the new value and is paid out; the last will cashes the other one out last', async (t) => {
  const { SimClient, edKeys } = require('../sim/hotpocket-sim');
  const { HotPocketPlugin } = require('../plugin/src');
  const IlpPacket = require('ilp-packet');
  const sim = createSimConnector({
    nodeCount: 3, roundTimeMs: 30, factsEvery: 1,
    config: { feeBps: 100, minExpiryWindowMs: 500, redeemThresholdDrops: '4000000', payoutThresholdDrops: '1500000', reserveDrops: '20000000', lastWillReserveDrops: '3000000', evrReserve: '0', lastWillGraceRounds: 5, leaseExtendMoments: 4, baseFeeDrops: '12', lpMinDepositDrops: '1000000', lpMaxPoolDrops: '60000000' },
  });
  const { cluster, mock, master } = sim;
  t.after(() => cluster.stop());
  const errors = [];
  cluster.on('error', (e) => errors.push(e));
  const FEE = 12n * 5n; // what a multisigned transaction costs: 3 signers + 2
  const ALICE_HOME = 'rAnnPayoutAddress1111111111111111'; // (no 'l': not a base58 letter)

  // Alice, through the plugin: a 10 XAH channel, 6 XAH claimed (redeemed: above the threshold).
  // Carol, a raw client: a 5 XAH channel, 3 XAH claimed (stays unredeemed). Bob just receives.
  const aliceKeys = H.channelKeys(); const carolKeys = H.channelKeys();
  mock.fund(aliceKeys.address, 100_000_000n); mock.fund(carolKeys.address, 100_000_000n);
  const aliceChannel = mock.createChannel({ account: aliceKeys.address, destination: master, amount: 10_000_000n, publicKey: aliceKeys.publicKey });
  const carolChannel = mock.createChannel({ account: carolKeys.address, destination: master, amount: 5_000_000n, publicKey: carolKeys.publicKey });
  const alice = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://cluster'], createClient: async ({ keys }) => new SimClient(cluster, keys) });
  const bob = sim.peerClient(); const carol = sim.peerClient();
  await alice.connect(); await bob.connect(); await carol.connect();
  const bOut = collect(bob); const cOut = collect(carol);
  const lpEvents = []; alice.on('lp', (m) => lpEvents.push(m));
  const payouts = []; alice.on('payout', (m) => payouts.push(m));
  cluster.start();
  await sleepRounds(cluster, 1);
  assert.equal((await alice.sendClaim({ channel: aliceChannel, amount: 6_000_000, privateKey: aliceKeys.privateKey })).ok, true);
  await submit(carol, H.claimInput(carolChannel, 3_000_000, carolKeys.privateKey, { peer: carol.publicKey }));
  await submit(bob, { t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' });
  await waitFor(cluster, () => mock.channels.get(aliceChannel).balance === 6_000_000n, 12);
  await sleepRounds(cluster, 2);

  // The pool before anyone buys in: 50 XAH of float + 6 XAH redeemed - the redemption's fee
  // + 3 XAH still in Carol's claim - 9 XAH owed - 3 XAH of ledger reserve = 47 XAH less a fee —
  // and less the fee of the AccountSet every cluster makes once to publish its Domain (peering).
  let pool = await alice.getPool();
  assert.equal(pool.poolValue, String(47_000_000n - 2n * FEE), JSON.stringify(pool));
  assert.equal(pool.totalShares, '0');
  assert.equal(pool.open, true);
  assert.equal(pool.liquidValue, String(56_000_000n - 2n * FEE - 20_000_000n - 9_000_000n), 'what could be paid out now, keeping the 20 XAH operating reserve');
  const V0 = BigInt(pool.poolValue);
  // Alice deposits 4 XAH of her 6: the pool begins — one share per drop of the cluster's own
  // float, and 4 M shares for her. Carol's 2 XAH buy in at the same price.
  const dep = await alice.depositLiquidity(4_000_000);
  assert.equal(dep.ok, true, JSON.stringify(dep));
  assert.deepEqual([dep.deposited, dep.shares, dep.yourShares, dep.totalShares, dep.poolValue, dep.balance], ['4000000', '4000000', '4000000', String(V0 + 4_000_000n), String(V0 + 4_000_000n), '2000000']);
  assert.equal(lpEvents.length, 1);
  assert.deepEqual(await alice.depositLiquidity('abc'), { t: 'lp', id: 'lp2', ok: false, reason: 'bad amount' }, 'refused at the door: answered, not left hanging');
  await submit(carol, { t: 'lp', deposit: '2000000' });
  await sleepRounds(cluster, 2);
  const carolDep = find(cOut, (m) => m.t === 'lp');
  assert.equal(carolDep.shares, '2000000', JSON.stringify(carolDep));
  const S1 = V0 + 6_000_000n;
  assert.equal(carolDep.totalShares, String(S1));
  assert.equal((await alice.getInfo()).pool.ownShares, String(V0));

  // Alice pays Bob 1 XAH through the connector: the 1 % fee is the pool's, so every share —
  // the cluster's own, Alice's and Carol's — is worth a little more.
  const { fulfillment, condition } = H.condition();
  const prepare = IlpPacket.serializeIlpPrepare({ amount: '1000000', destination: `${H.peerAddress(sim.config, bob.publicKey)}.x`, expiresAt: new Date(Date.now() + 30_000), executionCondition: condition, data: Buffer.alloc(0) });
  const replyP = alice.sendData(prepare);
  await waitFor(cluster, () => find(bOut, (m) => m.t === 'ilp'), 6);
  await submit(bob, H.fulfillInput(find(bOut, (m) => m.t === 'ilp').id, fulfillment));
  assert.equal(IlpPacket.deserializeIlpPacket(await replyP).type, IlpPacket.Type.TYPE_ILP_FULFILL);
  await sleepRounds(cluster, 2);
  pool = await alice.getPool();
  const V1 = V0 + 6_000_000n + 10_000n;
  assert.equal(pool.poolValue, String(V1), 'deposits and the fee');
  assert.equal(pool.yourShares, '4000000');
  assert.equal(pool.yourValue, String((4_000_000n * V1) / S1));
  assert.ok(BigInt(pool.yourValue) > 4_000_000n, 'worth more than she put in');
  assert.equal(pool.sellableShares, '4000000', 'all of it sells: the ledger holds far more than is owed');

  // She sells everything at the new value, into her balance, and has that paid out.
  const sold = await alice.withdrawLiquidity('all');
  assert.equal(sold.ok, true, JSON.stringify(sold));
  const credited = (4_000_000n * V1) / S1;
  assert.deepEqual([sold.withdrawn, sold.credited, sold.yourShares, sold.balance, sold.totalShares], ['4000000', String(credited), '0', String(1_000_000n + credited), String(S1 - 4_000_000n)], '1 XAH of balance left after paying Bob, plus the sale');
  await alice.setPayoutAddress(ALICE_HOME);
  await alice.withdraw();
  await waitFor(cluster, () => payouts.some((m) => m.status === 'validated'), 12);
  assert.equal(mock.balance(ALICE_HOME), 1_000_000n + credited, 'paid on the ledger: her 1 XAH and what her shares were worth');
  assert.equal((await alice.getBalance()).lpShares, '0');
  pool = await alice.getPool();
  assert.equal(pool.poolValue, String(V1 - credited - FEE), "the pool is worth what is left: Carol's and the cluster's shares, less the fee of Alice's payout");

  // The hosts can no longer be paid: the last will. Bob's balance goes home first; Carol's 1 XAH
  // of balance goes to the account that funded her channel; then, with nothing else left to
  // pay, her 2 M shares are sold at what the pool is worth and follow — less her payout's fee.
  mock.acct(master).evr = 0;
  for (const lease of mock.leases.values()) lease.expiresAt = Date.now() + 20 * 60_000;
  await waitFor(cluster, () => find(cOut, (m) => m.t === 'lp' && m.cashedOut), 40);
  const cashed = find(cOut, (m) => m.t === 'lp' && m.cashedOut);
  assert.equal(cashed.withdrawn, '2000000');
  pool = await alice.getPool();
  assert.equal(pool.open, false);
  assert.equal(pool.totalShares, String(V0), "the cluster's own shares are all that remain");
  assert.equal(pool.providerShares, '0');
  await waitFor(cluster, () => mock.balance(carolKeys.address) === 100_000_000n - 5_000_000n + 1_000_000n + BigInt(cashed.credited), 20);
  assert.equal(mock.balance('rBobPayoutAddress1111111111111111'), 990_000n);
  assert.equal(mock.channels.get(carolChannel).balance, 3_000_000n, 'her claim was redeemed on the way');
  // Her shares were sold at the pool's value once everyone else was paid: what the account then
  // held above the ledger's reserve, times her share of it, less one fee.
  const carolPaid = find(cOut, (m) => m.t === 'payout' && m.status === 'validated' && m.amt === cashed.credited);
  assert.ok(carolPaid, JSON.stringify(cOut.filter((m) => m.t === 'payout')));
  assert.ok(BigInt(cashed.credited) > 2_000_000n - 10_000n && BigInt(cashed.credited) < 2_010_000n, `about 2 XAH: ${cashed.credited}`);
  // Nobody buys in or sells while the connector winds down.
  await submit(carol, { t: 'lp', deposit: '1000000' });
  await sleepRounds(cluster, 2);
  assert.equal(find(cOut, (m) => m.t === 'lp' && m.ok === false).reason, 'connector is winding down: providers are cashed out last');

  await cluster.stop();
  assert.deepEqual(errors, [], 'no consensus forks');
  assert.equal(cluster.forked, false);
});

test('3-node cluster: a submission reported failed is not believed — a payout and a redemption that landed all the same are paid and redeemed once; one that never landed is refunded after its window', async (t) => {
  const sim = createSimConnector({
    nodeCount: 3, roundTimeMs: 30, factsEvery: 1,
    config: { feeBps: 100, minExpiryWindowMs: 500, redeemThresholdDrops: '2000000', payoutThresholdDrops: '1500000', minPayoutDrops: '500000', reserveDrops: '20000000', evrReserve: '0', leaseExtendMoments: 4 },
  });
  const { cluster, mock, master, bridge } = sim;
  t.after(() => cluster.stop());
  const errors = [];
  cluster.on('error', (e) => errors.push(e));
  const aliceKeys = H.channelKeys();
  mock.fund(aliceKeys.address, 100_000_000n);
  const channel = mock.createChannel({ account: aliceKeys.address, destination: master, amount: 5_000_000n, publicKey: aliceKeys.publicKey });
  const alice = sim.peerClient(); const bob = sim.peerClient();
  await alice.connect(); await bob.connect();
  const aOut = collect(alice); const bOut = collect(bob);
  // Every submission of this run is applied to the ledger but reported as failed, as everpocket
  // did on mainnet on 6 September 2026 ("Could not consider as a valid submission" for a
  // redemption that was validated seconds later).
  const origSubmit = bridge.submit.bind(bridge);
  bridge.submit = async (ctx, intents) => { for (const i of intents) if (i.kind !== 'extend') bridge.misreport.add(i.id); return origSubmit(ctx, intents); };
  cluster.start();
  await sleepRounds(cluster, 1);
  await submit(alice, H.claimInput(channel, 3_000_000, aliceKeys.privateKey, { peer: alice.publicKey }));
  await submit(bob, { t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' });
  await sleepRounds(cluster, 2);
  const { fulfillment, condition } = H.condition();
  await submit(alice, H.prepareInput('pay1', { amount: 2_000_000, destination: H.peerAddress(sim.config, bob.publicKey), expiresAt: Date.now() + 30_000, condition }));
  await sleepRounds(cluster, 2);
  await submit(bob, H.fulfillInput(find(bOut, (m) => m.t === 'ilp').id, fulfillment));
  // The redemption (3 XAH) and Bob's payout (1.98 XAH) are planned, submitted, "fail" — and land.
  await waitFor(cluster, () => mock.balance('rBobPayoutAddress1111111111111111') === 1_980_000n, 10);
  await sleepRounds(cluster, 8);
  assert.equal(mock.balance('rBobPayoutAddress1111111111111111'), 1_980_000n, 'paid exactly once');
  assert.equal(mock.channels.get(channel).balance, 3_000_000n, 'redeemed');
  assert.equal(mock.log.filter((l) => l.type === 'PaymentChannelClaim').length, 1, 'redeemed exactly once: no second claim for a fee');
  assert.equal(mock.log.filter((l) => l.type === 'Payment' && !l.lease).length, 1, 'one Payment to Bob, not two');
  const bobBal = JSON.parse(await bob.submitContractReadRequest(JSON.stringify({ t: 'balance' })));
  assert.equal(bobBal.balance, '0', 'nothing refunded to him');
  assert.equal(bobBal.pendingPayout, null);
  const validated = find(bOut, (m) => m.t === 'payout' && m.status === 'validated');
  assert.ok(validated, JSON.stringify(bOut.filter((m) => m.t === 'payout')));
  assert.ok(!bOut.some((m) => m.t === 'payout' && m.status === 'failed'), 'never told it failed');
  assert.equal(find(bOut, (m) => m.t === 'payout' && m.status === 'submitted').tx, validated.tx, 'the hash came from the ledger, by memo');

  // Now a submission that really never happens: reported failed, nothing on the ledger. After
  // its window the payout is refunded and tried again — and the retry goes through.
  bridge.submit = async (ctx, intents) => { for (const i of intents) if (i.kind !== 'extend' && !bridge.drop.has(i.id) && !bridge.misreport.has(i.id) && bridge.dropNext) { bridge.drop.add(i.id); bridge.dropNext = false; } return origSubmit(ctx, intents); };
  bridge.dropNext = true;
  const firstFwd = find(bOut, (m) => m.t === 'ilp').id;
  await submit(alice, H.prepareInput('pay2', { amount: 900_000, destination: H.peerAddress(sim.config, bob.publicKey), expiresAt: Date.now() + 30_000, condition }));
  await sleepRounds(cluster, 2);
  await submit(bob, H.fulfillInput(find(bOut, (m) => m.t === 'ilp' && m.id !== firstFwd).id, fulfillment));
  await sleepRounds(cluster, 2);
  await submit(bob, { t: 'withdraw' }); // 0.891 XAH: below the threshold, above the minimum
  await waitFor(cluster, () => bOut.some((m) => m.t === 'payout' && m.status === 'failed' && m.reason === 'submission lost'), 40);
  const lost = find(bOut, (m) => m.t === 'payout' && m.status === 'failed');
  assert.equal(lost.retryAfterRounds, 0, 'nobody\'s fault: no backoff');
  await waitFor(cluster, () => mock.balance('rBobPayoutAddress1111111111111111') === 1_980_000n + 891_000n, 20);
  assert.equal(mock.log.filter((l) => l.type === 'Payment' && !l.lease).length, 2, 'the retry, once');
  await cluster.stop();
  assert.deepEqual(errors, [], 'no consensus forks');
  assert.equal(cluster.forked, false);
});

test('3-node cluster: a peer paid by claims on a channel of the cluster\'s — opened on the first payout, signed by the nodes, redeemed by the peer, topped up, and closed when drained', async (t) => {
  const IlpPacket = require('ilp-packet');
  const { SimClient, edKeys } = require('../sim/hotpocket-sim');
  const { HotPocketPlugin, claimRedemptionTx } = require('../plugin/src');
  const kp = require('ripple-keypairs');
  // 8 XAH steps, so the first channel outlasts the first payout and the second payout tops it up.
  let clockOffset = 0;
  const sim = createSimConnector({ roundTimeMs: 30, config: { feeBps: 100, outChannelDrops: '8000000' }, clock: () => Date.now() + clockOffset });
  const { cluster, mock, master } = sim;
  t.after(() => cluster.stop());
  const FEE = 12n * 5n;
  const aliceKeys = H.channelKeys();
  mock.fund(aliceKeys.address, 30_000_000n);
  const aliceChannel = mock.createChannel({ account: aliceKeys.address, destination: master, amount: 20_000_000n, publicKey: aliceKeys.publicKey });
  const alice = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://cluster'], createClient: async ({ keys }) => new SimClient(cluster, keys) });
  const bob = new HotPocketPlugin({ keys: edKeys(), servers: ['sim://cluster'], createClient: async ({ keys }) => new SimClient(cluster, keys) });
  const bobHome = kp.deriveAddress(H.channelKeys().publicKey);
  await alice.connect(); await bob.connect();
  const payouts = []; bob.on('payout', (m) => payouts.push(m));
  bob.registerDataHandler(async (prepareBuf) => {
    const p = IlpPacket.deserializeIlpPrepare(prepareBuf);
    return IlpPacket.serializeIlpFulfill({ fulfillment: fulfillments.get(p.executionCondition.toString('hex')), data: Buffer.alloc(0) });
  });
  const fulfillments = new Map();
  cluster.start();
  await sleepRounds(cluster, 2);
  assert.ok((await alice.getInfo()).thresholdKey, 'the cluster has its key');
  assert.equal((await alice.sendClaim({ channel: aliceChannel, amount: 15_000_000, privateKey: aliceKeys.privateKey })).ok, true);
  await bob.setPayoutAddress(bobHome, null, { channel: true });
  await sleepRounds(cluster, 2);
  assert.equal((await bob.getBalance()).channelPayouts, true);

  const pay = async (drops) => {
    const { fulfillment, condition } = H.condition();
    fulfillments.set(condition.toString('hex'), fulfillment);
    const prepare = IlpPacket.serializeIlpPrepare({ amount: String(drops), destination: `${H.peerAddress(sim.config, bob.publicKey)}.x`, expiresAt: new Date(Date.now() + 30_000), executionCondition: condition, data: Buffer.alloc(0) });
    const reply = IlpPacket.deserializeIlpPacket(await alice.sendData(prepare));
    assert.equal(reply.type, IlpPacket.Type.TYPE_ILP_FULFILL, JSON.stringify(reply));
  };
  // 1. Alice pays Bob 6 XAH; Bob is owed 5.94 (above the 5 XAH threshold): the cluster opens an
  //    8 XAH channel to his address, then pays him with a claim the nodes sign together.
  await pay(6_000_000);
  await waitFor(cluster, () => payouts.some((m) => m.status === 'claim'), 20);
  const opened = payouts.find((m) => m.status === 'channel_open');
  const claim = payouts.find((m) => m.status === 'claim');
  assert.ok(opened && opened.ch && opened.amount === '8000000', JSON.stringify(payouts));
  assert.equal(opened.publicKey, (await alice.getInfo()).thresholdKey.pub, 'the channel key is the cluster key');
  assert.deepEqual([claim.ch, claim.amt, claim.total], [opened.ch, '5940000', '5940000'], JSON.stringify(claim));
  assert.ok(kp.verify(require('ripple-binary-codec').encodeForSigningClaim({ channel: claim.ch, amount: claim.total }), claim.sig, claim.publicKey), 'a valid claim under the cluster key');
  const chOnLedger = mock.channels.get(claim.ch);
  assert.ok(chOnLedger && chOnLedger.account === master && chOnLedger.destination === bobHome && chOnLedger.amount === 8_000_000n);
  let bal = await bob.getBalance();
  assert.equal(bal.balance, '0', 'the claim settled his balance');
  assert.deepEqual([bal.outChannel.id, bal.outChannel.claimed, bal.outChannel.redeemed], [claim.ch, '5940000', '0']);
  const pool = await alice.getPool();
  // 50 XAH float - 8 XAH into the channel - the fee of opening it + 15 XAH of Alice's claim
  // (redeemed: above the 10 XAH threshold, another fee) + 2.06 XAH still unclaimed in Bob's
  // channel - Alice's 9 XAH - 3 XAH of ledger reserve ... = 45.06 XAH less two fees + the 0.06 fee earned,
  // and less the fee of the cluster's Domain AccountSet.
  assert.equal(pool.poolValue, String(50_000_000n - 8_000_000n + 15_000_000n + 2_060_000n - 9_000_000n - 3_000_000n - 3n * FEE), JSON.stringify(pool));

  // 2. Bob redeems on the ledger with his own account: 5.94 XAH arrive.
  const redeem = mock.submitSingle(claimRedemptionTx({ account: bobHome, ...claim }));
  assert.equal(redeem.resultCode, 'tesSUCCESS');
  assert.equal(mock.balance(bobHome), 5_940_000n);
  await waitFor(cluster, () => cluster.forked, 3).catch(() => {});
  assert.equal(cluster.forked, false);

  // 3. Another 6 XAH: the channel holds 2.06 unclaimed, not enough — topped up by 8 XAH first,
  //    then the claim for the cumulative 11.88.
  await pay(6_000_000);
  await waitFor(cluster, () => payouts.filter((m) => m.status === 'claim').length === 2, 24);
  const claim2 = payouts.filter((m) => m.status === 'claim')[1];
  assert.deepEqual([claim2.ch, claim2.amt, claim2.total], [claim.ch, '5940000', '11880000'], JSON.stringify(claim2));
  assert.equal(mock.channels.get(claim.ch).amount, 16_000_000n, 'funded once more');
  bal = await bob.getBalance();
  assert.deepEqual([bal.outChannel.claimed, bal.outChannel.redeemed, bal.outChannel.amount], ['11880000', '5940000', '16000000']);
  assert.equal(mock.submitSingle(claimRedemptionTx({ account: bobHome, ...claim2 })).resultCode, 'tesSUCCESS');
  assert.equal(mock.balance(bobHome), 11_880_000n);
  assert.equal((await alice.getInfo()).outChannels.unclaimed, '4120000');

  // 4. Bob switches back to Payments: the channel is nobody's now and is closed from our side,
  //    which sets its expiry (he holds nothing unredeemed, so nothing is at stake for him).
  await bob.setPayoutAddress(bobHome);
  await waitFor(cluster, () => payouts.some((m) => m.status === 'channel_closing'), 12);
  assert.equal(payouts.find((m) => m.status === 'channel_closing').why, 'orphan');
  await waitFor(cluster, () => mock.channels.get(claim.ch) && mock.channels.get(claim.ch).expiration, 6);
  // ... and once the ledger's clock is past the expiry, the same transaction brings the 4.12 XAH home.
  const before = mock.balance(master);
  clockOffset = 3600 * 1000 + 1000;
  await waitFor(cluster, () => !mock.channels.get(claim.ch), 30);
  const back = mock.balance(master) - before;
  // (the hour that passed also made the leases due: each renewal costs the mock 12 drops)
  assert.ok(back <= 4_120_000n - FEE && back >= 4_120_000n - FEE - 36n, `the remainder came home, less the closing fee: ${back}`);
  await waitFor(cluster, () => payouts.some((m) => m.status === 'channel_closed'), 6);
  assert.equal((await bob.getBalance()).outChannel, null);
  assert.equal(cluster.forked, false);
  await alice.disconnect(); await bob.disconnect();
});

test('simulated HotPocket: an input from a user who leaves before a ledger takes it is dropped, as on the real thing; one who stays is taken', async (t) => {
  const sim = createSimConnector({ nodeCount: 3, roundTimeMs: 30, factsEvery: 1, config: { feeBps: 100 } });
  const { cluster } = sim;
  t.after(() => cluster.stop());
  const leaver = sim.peerClient(); const stayer = sim.peerClient();
  await leaver.connect(); await stayer.connect();
  // Both submit the same harmless input; the leaver closes at once, as the bridge's carry did
  // on mainnet on 7 September 2026 — and its input is nobody's.
  const gone = submit(leaver, { t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }); // its status, once there is one
  await new Promise((r) => setImmediate(r)); // queued
  await leaver.close();
  const kept = submit(stayer, { t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' });
  cluster.start();
  await sleepRounds(cluster, 2);
  assert.deepEqual(await gone, { status: 'rejected', reason: 'user left before a ledger took the input' });
  assert.equal((await kept).status, 'accepted');
  await leaver.connect(); // back, to ask
  const balLeaver = JSON.parse(await cluster.readRequest(leaver.publicKey, JSON.stringify({ t: 'balance' })));
  const balStayer = JSON.parse(await cluster.readRequest(stayer.publicKey, JSON.stringify({ t: 'balance' })));
  assert.deepEqual([balLeaver.payoutAddress, balStayer.payoutAddress], [null, 'rBobPayoutAddress1111111111111111'], 'the leaver was never heard; the stayer was');
});
