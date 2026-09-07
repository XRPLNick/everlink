'use strict';

// The rules of the link between two clusters (docs/peering.md), on one cluster's core with the
// neighbour played by hand: a neighbour's Fulfill is honoured for the whole of the window
// shaved off the packet; a claim refused for a passing reason is sent again and the books
// heal; a neighbour that signs with a new key is looked up again and its record moves whole;
// an outbox never has a hole in it; a full mailbox takes nothing that needs an answer; the
// neighbour's signed word about our money there lowers our book and never raises it, and past
// the cap the neighbour is done with; a key names one cluster; a cluster gets no credit.

const test = require('node:test');
const assert = require('node:assert/strict');
const kp = require('ripple-keypairs');
const IlpPacket = require('ilp-packet');
const { initialState, makeConfig, processRound, handleReadRequest, clusterPeerKey } = require('../contract/src/core/connector');
const claims = require('../contract/src/core/claims');
const H = require('./helpers');

const T0 = 1_800_000_000_000;
const A_ACCOUNT = 'rMaster';
const B_ACCOUNT = 'rC1usterBBBBBBBBBBBBBBBBBBBBBBBBBB';
const X_ACCOUNT = 'rC1usterXXXXXXXXXXXXXXXXXXXXXXXXXX';
const KEY = { pub: `ED${'AB'.repeat(32)}`, epoch: 1, members: ['ed1', 'ed2', 'ed3'], threshold: 2 }; // ours (nobody signs in these tests)
const CH = 'C'.repeat(64);

function edKeys() {
  const seed = kp.generateSeed({ algorithm: 'ed25519' });
  return kp.deriveKeypair(seed);
}
function domainOf(pub, endpoint = 'sim://b') { return `everlink:${pub};${endpoint}`; }
function outChannelFact(id, { amount, balance = 0, expiration = null, publicKey = KEY.pub }) {
  return { id, account: A_ACCOUNT, destination: B_ACCOUNT, destinationTag: null, publicKey, amount: String(amount), balance: String(balance), settleDelay: 3600, expiration };
}
// An envelope as a neighbour's node would carry it, signed by that neighbour's key.
function envelope({ to = A_ACCOUNT, from = B_ACCOUNT, seq, ack = 0, m, privateKey, csig }) {
  const sig = kp.sign(claims.envelopeData(from, to, seq, ack, m).toString('hex').toUpperCase(), privateKey);
  const e = { t: 'x', from, seq, ack, m, sig };
  if (csig) e.csig = csig;
  return JSON.stringify(e);
}
// A page of a neighbour's mailbox for us, as its key signs it: the head, and the entries.
function page(b, { round = 1, acked = 0, seq = 0, balance = '0', held = '0', entries = [] } = {}, { owner = B_ACCOUNT, reader = A_ACCOUNT, entryKey = b } = {}) {
  const head = { round, acked, seq, balance: String(balance), held: String(held) };
  head.sig = kp.sign(claims.mailboxHeadData(owner, reader, head).toString('hex').toUpperCase(), b.privateKey);
  return { head, entries: entries.map((e) => ({ seq: e.seq, m: e.m, sig: kp.sign(claims.mailboxEntryData(owner, reader, e.seq, e.m).toString('hex').toUpperCase(), (e.key || entryKey).privateKey) })) };
}
const reply = (id, buf) => ({ t: 'ilp', id, p: buf.toString('base64') });
// The bridge's signing, faked: every sign intent gets a signature.
const signAll = (rc) => rc.applyIntentResults(rc.intents.filter((i) => i.kind === 'sign').map((i) => ({ id: i.id, ok: true, sigs: { env: 'ab'.repeat(64), claim: i.messages.length > 1 ? 'cd'.repeat(64) : null } })));

// A: knows B by its Domain, has a channel to B's account, and Alice with 10 XAH of balance.
function neighbourhood(configOverrides = {}) {
  const cfg = makeConfig({ masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', reserveDrops: '20000000', ...configOverrides });
  const s = initialState();
  const b = edKeys();
  const bKey = clusterPeerKey(b.publicKey);
  const alice = H.channelKeys();
  const chA = 'A'.repeat(64);
  const base = { ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'] };
  const facts = (extra = {}) => ({ ...base, channels: [H.channelFact(chA, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 }), outChannelFact(CH, { amount: 5_000_000 })], ...extra });
  let lcl = 0;
  const go = (ts, inputs = [], f = null) => processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts: f });
  const at = () => { const c = s.peers[s.neighbours[B_ACCOUNT]].cluster; return { ...c.at, usable: handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' })).peering.neighbours.find((x) => x.account === B_ACCOUNT).oursThere.balance }; };
  const outbox = (acks = false) => (s.outboxes[B_ACCOUNT] ? s.outboxes[B_ACCOUNT].entries : []).filter((e) => acks || e.m.t !== 'ack');
  const prepare = (id, amount, ts, expiresInMs = 40_000) => {
    const { fulfillment, condition } = H.condition();
    return { raw: H.prepareInput(id, { amount, destination: `${cfg.ilpAddress}.${B_ACCOUNT}.bob`, expiresAt: ts + expiresInMs, condition }), fulfillment, condition };
  };
  const from = (overrides) => ({ mailboxes: { [B_ACCOUNT]: page(b, overrides) } });
  go(T0, [{ peer: H.PEER_A, raw: H.claimInput(chA, 10_000_000, alice.privateKey) }], facts({ domains: { [B_ACCOUNT]: domainOf(b.publicKey) } }));
  assert.equal(s.neighbours[B_ACCOUNT], bKey, 'B is a neighbour by its Domain');
  assert.equal(s.outChannels[CH].peer, bKey, 'the channel to its account is its float');
  go(T0 + 1, [], facts(from({ round: 1 }))); // present, and confirmed: it signed the page
  assert.ok(s.peers[bKey].cluster.confirmedLcl);
  return { s, cfg, b, bKey, alice, go, at, outbox, prepare, from, lcl: () => lcl };
}

test('peering: the first word — a neighbour just learnt, or one somebody wants to route through, is greeted until it answers; nobody is present before a signed word of theirs', () => {
  // Learnt at ledger 500 from its Domain (a packet named it): a signed greeting goes out at once,
  // its mailbox here exists and gets a signed head, and it is not present until it signs back.
  const cfg = makeConfig({ masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, outChannelDrops: '5000000', reserveDrops: '20000000' });
  const s = initialState();
  const b = edKeys(); const bKey = clusterPeerKey(b.publicKey);
  const alice = H.channelKeys(); const chA = 'A'.repeat(64);
  let lcl = 500;
  const go = (ts, inputs = [], f = null) => processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts: f });
  const outbox = () => (s.outboxes[B_ACCOUNT] ? s.outboxes[B_ACCOUNT].entries : []);
  const prepare = (id, ts) => { const { condition } = H.condition(); return H.prepareInput(id, { amount: 1000, destination: `${cfg.ilpAddress}.${B_ACCOUNT}.bob`, expiresAt: ts + 40_000, condition }); };
  go(T0, [{ peer: H.PEER_A, raw: H.claimInput(chA, 10_000_000, alice.privateKey) }], { ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'], channels: [H.channelFact(chA, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 })] });
  let rc = go(T0 + 1, [{ peer: H.PEER_A, raw: prepare('a0', T0 + 1) }]);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, 'no route to that cluster yet: looking it up');
  rc = go(T0 + 2, [], { domains: { [B_ACCOUNT]: domainOf(b.publicKey) } });
  assert.equal(s.neighbours[B_ACCOUNT], bKey);
  assert.deepEqual(outbox().map((e) => e.m), [{ t: 'ack' }], 'greeted the moment it is known, ledger 500 or not');
  assert.ok(s.mailboxes[B_ACCOUNT] && s.mailboxes[B_ACCOUNT].headPending, 'its mailbox here exists, its head is being signed');
  assert.ok(rc.intents.some((i) => i.kind === 'sign' && i.id.startsWith('h')), 'the head sign intent');
  const info = () => handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' })).peering.neighbours[0];
  assert.equal(info().present, false, 'never heard from: not present');
  rc = go(T0 + 3, [{ peer: H.PEER_A, raw: prepare('a1', T0 + 3) }]);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, 'neighbour is not present');
  assert.ok(s.peers[bKey].cluster.wanted, 'and wanted');
  // Greeted again every few rounds while wanted; then it answers (a signed heartbeat): present.
  signAll(rc);
  s.outboxes[B_ACCOUNT].entries = []; // as if taken
  for (let i = 0; i < 4; i++) rc = go(T0 + 4 + i);
  assert.deepEqual(outbox().map((e) => e.m), [{ t: 'ack' }], 'another greeting');
  rc = go(T0 + 9, [{ peer: H.PEER_C, raw: envelope({ seq: 1, m: { t: 'ack' }, privateKey: b.privateKey }) }]);
  assert.equal(info().present, true);
  rc = go(T0 + 10, [{ peer: H.PEER_A, raw: prepare('a2', T0 + 10) }]);
  assert.match(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, /no float at the neighbour yet/, 'present: the packet now wants the channel');
  assert.ok(s.peers[bKey].cluster.wantChannel);
});

test('peering: a neighbour\'s Fulfill is honoured past the packet\'s own expiry, for the whole of the window shaved off it; a quiet neighbour never has its packets swept', () => {
  const n = neighbourhood();
  const { s, go, at, outbox, prepare, from } = n;
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  assert.equal(H.outputsTo(rc, H.PEER_A).length, 0, 'nothing back to Alice yet');
  const outId = Object.keys(s.pending)[0];
  const pend = s.pending[outId];
  assert.deepEqual([pend.cluster, pend.outExpiresAt, pend.inExpiresAt], [true, T0 + 2 + 40_000 - 12_000, T0 + 2 + 40_000]);
  assert.deepEqual(outbox().map((e) => e.m.t), ['claim', 'ilp']);
  assert.deepEqual([outbox()[0].claim, outbox()[1].amt], [{ channel: CH, amount: '198000' }, '198000']);
  assert.deepEqual([at().balance, at().held, at().claimed, at().usable], ['-198000', '198000', '198000', '0'], 'debited before the claim is acknowledged; usable is the claim on its way');
  // The neighbour goes quiet for 20 rounds: the packet stays (it may still be fulfilling).
  for (let i = 0; i < 20; i++) rc = go(T0 + 3 + i);
  assert.ok(s.pending[outId], 'still pending');
  assert.ok(!H.outputsTo(rc, H.PEER_A).length);
  // Past our own expiry towards it but within the shave, its answer arrives: honoured.
  const late = T0 + 2 + 40_000 - 12_000 + 5_000;
  rc = go(late, [], from({ round: 2, acked: 2, seq: 2, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true, credited: '198000' } }, { seq: 2, m: reply(outId, IlpPacket.serializeIlpFulfill({ fulfillment: p1.fulfillment, data: Buffer.alloc(0) })) }] }));
  const out = H.outputsTo(rc, H.PEER_A);
  assert.equal(out.length, 1);
  assert.equal(H.decodeOut(out[0]).type, IlpPacket.Type.TYPE_ILP_FULFILL, 'Alice gets the Fulfill');
  assert.deepEqual([at().balance, at().held, at().spent, at().claimed, at().usable], ['0', '0', '198000', '198000', '0'], 'spent there; the books agree');
  assert.equal(s.peers[H.PEER_A].balance, '9800000');
  assert.equal(outbox().length, 0, 'both entries acknowledged (a heartbeat may follow)');
  // Past the sender's own expiry, nothing is honoured: Alice was refunded (R00) and the
  // neighbour's late Fulfill is a stranger.
  const p2 = prepare('a2', 100_000, late + 1);
  rc = go(late + 1, [{ peer: H.PEER_A, raw: p2.raw }]);
  const outId2 = Object.keys(s.pending)[0];
  rc = go(late + 1 + 40_001);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.code, 'R00');
  assert.deepEqual([at().balance, at().held, at().usable], ['0', '0', '99000'], 'the money is back on our book');
  assert.deepEqual(outbox(true).map((e) => [e.seq, e.m.t]), [[3, 'ack'], [4, 'claim'], [5, 'ack']], 'the expired packet\'s entry is a bare ack now (the heartbeat before it too)');
  rc = go(late + 1 + 40_002, [], from({ round: 3, acked: 5, seq: 4, entries: [{ seq: 3, m: { t: 'claim_ack', ch: CH, amt: '297000', ok: true, credited: '99000' } }, { seq: 4, m: reply(outId2, IlpPacket.serializeIlpFulfill({ fulfillment: p2.fulfillment, data: Buffer.alloc(0) })) }] }));
  assert.equal(H.outputsTo(rc, H.PEER_A).length, 0);
  assert.deepEqual([at().balance, at().usable, at().writtenDown], ['0', '0', '99000'], 'the neighbour kept it (it says it holds nothing of ours): written down, the designed loss');
  assert.equal(rc.unearnedAt(s.peers[n.bKey].cluster), 0n, 'what it kept is not counted as held unearned: the cap is not consumed by it');
});

test('peering: a claim refused because the neighbour\'s channel fact lags is no mismatch — it is sent again, acknowledged, and the books heal; a claim refused for good is, and the channel is closed', () => {
  const n = neighbourhood();
  const { s, go, at, outbox, prepare, from, lcl } = n;
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  const outId = Object.keys(s.pending)[0];
  assert.equal(outbox().length, 2);
  // B has not seen the channel yet: it refuses the claim and, the packet being unfunded, rejects it.
  const rej = IlpPacket.serializeIlpReject({ code: 'T04', triggeredBy: 'g.everlink.b', message: 'insufficient balance here for that cluster', data: Buffer.alloc(0) });
  rc = go(T0 + 3, [], from({ round: 2, acked: 2, seq: 2, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: false, reason: 'channel not (yet) observed on ledger' } }, { seq: 2, m: reply(outId, rej) }] }));
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.code, 'T04', 'Alice sees the rejection');
  assert.equal(s.peers[H.PEER_A].balance, '10000000', 'and is refunded');
  const c = s.peers[n.bKey].cluster;
  assert.equal(c.mismatch, undefined, 'no mismatch');
  assert.deepEqual([at().balance, at().held, at().usable, at().claimed], ['0', '0', '0', '198000'], 'nothing of ours there by our book; the watermark stands (the signature is out)');
  assert.equal(outbox().length, 0, 'not sent again this round');
  assert.equal(c.claimRetryLcl, lcl() + 2);
  rc = go(T0 + 4);
  assert.equal(outbox().length, 0);
  rc = go(T0 + 5);
  assert.deepEqual(outbox().map((e) => [e.m.t, e.m.amt]), [['claim', '198000']], 'the claim for the whole watermark, sent again after the wait');
  assert.equal(at().usable, '198000', 'usable once more: it precedes any packet');
  // B took it now: acknowledged, and a packet rides on that balance without a new claim.
  assert.deepEqual(outbox(true).map((e) => [e.seq, e.m.t]), [[3, 'ack'], [4, 'claim']]);
  rc = go(T0 + 6, [], from({ round: 3, acked: 4, seq: 3, entries: [{ seq: 3, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true, credited: '198000' } }], balance: '198000' }));
  assert.deepEqual([at().balance, at().usable, c.acked[CH]], ['198000', '198000', '198000']);
  const p2 = prepare('a2', 100_000, T0 + 7);
  rc = go(T0 + 7, [{ peer: H.PEER_A, raw: p2.raw }]);
  assert.deepEqual(outbox().map((e) => e.m.t), ['ilp'], 'no claim needed');
  assert.deepEqual([at().balance, at().held, at().usable], ['99000', '99000', '99000']);
  // Refused for good (bound to someone else): the books disagree; nothing more is routed for a
  // long while, and the channel to it is closed — the float comes home.
  const p3 = prepare('a3', 900_000, T0 + 8);
  rc = go(T0 + 8, [{ peer: H.PEER_A, raw: p3.raw }]);
  assert.deepEqual(outbox().map((e) => [e.m.t, e.m.amt]).slice(-2), [['claim', '990000'], ['ilp', undefined]], 'the 99,000 usable first, then a claim for the rest');
  const outId3 = Object.keys(s.pending).find((k) => s.pending[k].inId === 'a3');
  rc = go(T0 + 9, [], from({ round: 4, acked: 7, seq: 6, entries: [{ seq: 4, m: reply(Object.keys(s.pending).find((k) => s.pending[k].inId === 'a2'), IlpPacket.serializeIlpFulfill({ fulfillment: p2.fulfillment, data: Buffer.alloc(0) })) }, { seq: 5, m: { t: 'claim_ack', ch: CH, amt: '990000', ok: false, reason: 'channel is bound to another peer' } }, { seq: 6, m: reply(outId3, rej) }] }));
  assert.equal(c.mismatch.reason, 'claim refused: channel is bound to another peer');
  const close = rc.intents.find((i) => i.kind === 'closeChannel');
  assert.deepEqual([close && close.channel, s.outChannels[CH].closePending.why], [CH, 'mismatch']);
  const p4 = prepare('a4', 10_000, T0 + 10);
  rc = go(T0 + 10, [{ peer: H.PEER_A, raw: p4.raw }]);
  assert.match(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, /books do not match/);
  assert.deepEqual([at().spent, at().held, at().balance], ['99000', '0', '0']);
});

test('peering: a neighbour whose envelope does not verify is looked up again (not every round); a new key in its Domain moves its record whole, packets in flight included; a channel of its under another key asks too', () => {
  const n = neighbourhood();
  const { s, go, b, bKey, prepare, from, lcl } = n;
  const b2 = edKeys();
  // A packet on its way to it under the old key.
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  const outId = Object.keys(s.pending)[0];
  // Signed by a key we do not know as B's: asked, once.
  rc = go(T0 + 3, [{ peer: H.PEER_B, raw: envelope({ seq: 1, m: { t: 'ack' }, privateKey: b2.privateKey }) }]);
  assert.equal(s.domainWanted[B_ACCOUNT], lcl());
  assert.ok(rc.log.some((l) => l.includes('does not verify under the key we know')));
  assert.equal(s.peers[bKey].cluster.inSeq, 0, 'not taken');
  rc = go(T0 + 4, [], { domains: { [B_ACCOUNT]: domainOf(b.publicKey) } }); // the same Domain: nothing changes
  assert.equal(s.domainWanted[B_ACCOUNT], undefined);
  rc = go(T0 + 5, [{ peer: H.PEER_B, raw: envelope({ seq: 1, m: { t: 'ack' }, privateKey: b2.privateKey }) }]);
  assert.equal(s.domainWanted[B_ACCOUNT], undefined, 'not asked again within DOMAIN_ASK_ROUNDS');
  // Its Domain names the new key now: the record — its money, the channel, the books, the packet — moves to it.
  s.peers[bKey].balance = '4444';
  rc = go(T0 + 6, [], { domains: { [B_ACCOUNT]: domainOf(b2.publicKey) } });
  const bKey2 = clusterPeerKey(b2.publicKey);
  assert.equal(s.neighbours[B_ACCOUNT], bKey2);
  assert.equal(s.peers[bKey], undefined, 'no record left under the old key');
  assert.deepEqual([s.peers[bKey2].balance, s.peers[bKey2].cluster.account, s.peers[bKey2].cluster.pub, s.peers[bKey2].outChannel, s.outChannels[CH].peer, s.pending[outId].to], ['4444', B_ACCOUNT, b2.publicKey, CH, bKey2, bKey2]);
  rc = go(T0 + 7, [{ peer: H.PEER_B, raw: envelope({ seq: 1, m: { t: 'ack' }, privateKey: b2.privateKey }) }]);
  assert.equal(s.peers[bKey2].cluster.inSeq, 1, 'taken under the new key');
  // Its answer under the new key settles the packet.
  rc = go(T0 + 8, [], { mailboxes: { [B_ACCOUNT]: page(b2, { round: 5, acked: 2, seq: 2, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true } }, { seq: 2, m: reply(outId, IlpPacket.serializeIlpFulfill({ fulfillment: p1.fulfillment, data: Buffer.alloc(0) })) }] }) } });
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).type, IlpPacket.Type.TYPE_ILP_FULFILL);
  assert.deepEqual([s.peers[bKey2].cluster.at.held, s.peers[bKey2].cluster.at.spent], ['0', '198000']);
  // A channel from its account under yet another key: asked again (a rate-limited hint).
  const b3 = edKeys();
  rc = go(T0 + 9, [], { channels: [{ id: 'D'.repeat(64), account: B_ACCOUNT, publicKey: b3.publicKey, amount: '1000000', balance: '0', settleDelay: 3600, expiration: null }], channelsComplete: false });
  assert.equal(s.domainWanted[B_ACCOUNT], undefined, 'too soon after the last ask');
  for (let i = 0; i < 20; i++) rc = go(T0 + 10 + i);
  rc = go(T0 + 30, [], { channels: [{ id: 'D'.repeat(64), account: B_ACCOUNT, publicKey: b3.publicKey, amount: '1000000', balance: '0', settleDelay: 3600, expiration: null }], channelsComplete: false });
  assert.equal(s.domainWanted[B_ACCOUNT], lcl());
  assert.ok(rc.log.some((l) => l.includes('a channel of its under another key')));
  // And every DOMAIN_REFRESH_ROUNDS regardless.
  rc = go(T0 + 31, [], { domains: { [B_ACCOUNT]: domainOf(b2.publicKey) } });
  const c = s.peers[bKey2].cluster;
  c.domainLcl = lcl() - 1000; s.domainAsked[B_ACCOUNT] = lcl() - 1000;
  rc = go(T0 + 32);
  assert.equal(s.domainWanted[B_ACCOUNT], lcl(), 'read again now and then');
  void from;
});

test('peering: a key names one cluster — an account whose Domain copies a confirmed neighbour\'s key is ignored; one that copies an unconfirmed one takes the record until the real one signs', () => {
  const n = neighbourhood();
  const { s, go, b, bKey } = n;
  // B is confirmed (it signed a page): X's Domain naming B's key is ignored, and X not asked again for a long while.
  let rc = go(T0 + 2, [], { domains: { [X_ACCOUNT]: domainOf(b.publicKey, 'sim://x') } });
  assert.deepEqual([s.neighbours[X_ACCOUNT], s.neighbours[B_ACCOUNT], s.peers[bKey].cluster.account, s.peers[bKey].cluster.endpoints, s.domainChecked[X_ACCOUNT]], [undefined, bKey, B_ACCOUNT, ['sim://b'], rc.lcl]);
  assert.ok(rc.log.some((l) => l.includes(`names the key of ${B_ACCOUNT}; ignored`)));
  // A cluster known only by its Domain (nothing signed yet) can be displaced by a copy of its
  // key — and takes its record back with its own Domain, and keeps it once it signs.
  const s2 = initialState();
  const cfg = n.cfg; let lcl = 0;
  const go2 = (f) => processRound(s2, cfg, { timestamp: T0 + lcl, lclSeqNo: ++lcl, connected: new Set(), inputs: [], facts: f });
  go2({ ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, channels: [], thresholdKey: KEY, domains: { [B_ACCOUNT]: domainOf(b.publicKey) } });
  assert.equal(s2.neighbours[B_ACCOUNT], bKey);
  rc = go2({ domains: { [X_ACCOUNT]: domainOf(b.publicKey, 'sim://x') } });
  assert.deepEqual([s2.neighbours[X_ACCOUNT], s2.neighbours[B_ACCOUNT], s2.peers[bKey].cluster.account, s2.peers[bKey].cluster.endpoints], [bKey, undefined, X_ACCOUNT, ['sim://x']]);
  rc = go2({ domains: { [B_ACCOUNT]: domainOf(b.publicKey) } });
  assert.deepEqual([s2.neighbours[X_ACCOUNT], s2.neighbours[B_ACCOUNT], s2.peers[bKey].cluster.account], [undefined, bKey, B_ACCOUNT]);
  rc = processRound(s2, cfg, { timestamp: T0 + lcl, lclSeqNo: ++lcl, connected: new Set(), inputs: [{ peer: H.PEER_C, raw: envelope({ seq: 1, m: { t: 'ack' }, privateKey: b.privateKey }) }], facts: null });
  assert.ok(s2.peers[bKey].cluster.confirmedLcl, 'B signed: the key is its for good');
  rc = go2({ domains: { [X_ACCOUNT]: domainOf(b.publicKey, 'sim://x') } });
  assert.deepEqual([s2.neighbours[X_ACCOUNT], s2.neighbours[B_ACCOUNT]], [undefined, bKey]);
  // Our own key in someone's Domain names nobody.
  rc = go2({ domains: { [X_ACCOUNT]: domainOf(KEY.pub, 'sim://x') } });
  assert.equal(s2.neighbours[X_ACCOUNT], undefined);
});

test('peering: an outbox entry nobody acknowledged for ages becomes a bare ack under the same number — no hole for the neighbour to wait at — and is signed afresh; the message it takes next carries our newest acknowledgement', () => {
  const n = neighbourhood();
  const { s, go, outbox, prepare, from } = n;
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t]), [[1, 'claim'], [2, 'ilp']]);
  assert.equal(rc.intents.filter((i) => i.kind === 'sign' && i.seq).length, 2);
  signAll(rc);
  assert.ok(outbox().every((e) => e.sigs && e.sigs.env));
  const ids = outbox().map((e) => e.id);
  // The neighbour never answers: the packet expires (Alice refunded), the entries stay unacknowledged.
  rc = go(T0 + 2 + 41_000);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.code, 'R00');
  for (const e of outbox(true)) e.lcl -= 401; // as if 401 rounds had passed with no acknowledgement
  rc = go(T0 + 2 + 41_001);
  assert.deepEqual(outbox(true).map((e) => [e.seq, e.m, e.claim, e.amt, e.sigs]), [[1, { t: 'ack' }, undefined, undefined, null], [2, { t: 'ack' }, undefined, undefined, null]], 'the numbers stay; the bodies are acks; unsigned');
  assert.ok(outbox(true).every((e, i) => e.id !== ids[i]), 'new ids for the new signatures');
  const signs = rc.intents.filter((i) => i.kind === 'sign' && i.seq);
  assert.deepEqual(signs.map((i) => [i.seq, i.messages.length]), [[1, 1], [2, 1]], 'signed again, envelope only');
  assert.equal(n.at().usable, '0', 'the claim in the stale entry no longer counts as on its way');
  // The watermark is not covered any more: a fresh claim for it goes out, after the entries.
  rc = go(T0 + 2 + 41_002);
  assert.deepEqual(outbox(true).map((e) => [e.seq, e.m.t, e.m.amt]), [[1, 'ack', undefined], [2, 'ack', undefined], [3, 'claim', '198000']]);
  signAll(rc);
  // We read two answers since the head entry was written and it has waited a while: it is
  // signed again with the newer acknowledgement, so the neighbour's box here drains.
  assert.equal(outbox(true)[0].ack, 0);
  rc = go(T0 + 2 + 41_003, [], from({ round: 2, acked: 0, seq: 2, entries: [{ seq: 1, m: { t: 'ack' } }, { seq: 2, m: { t: 'ack' } }] }));
  assert.equal(s.peers[n.bKey].cluster.mailboxSeq, 2);
  const head = outbox(true)[0]; const headId = head.id;
  for (let i = 0; i < 4; i++) rc = go(T0 + 2 + 41_004 + i);
  assert.deepEqual([outbox(true)[0].seq, outbox(true)[0].ack, outbox(true)[0].sigs, outbox(true)[0].id !== headId], [1, 2, null, true], 'the same number, the newer ack, to be signed again');
});

test('peering: a neighbour whose mailbox here is full has nothing that needs an answer taken until it reads; its acknowledgements still get through; only signed entries are served; a cluster gets no credit here', () => {
  // This cluster plays B: A is the neighbour, known by its Domain; A's channel to us is on the ledger.
  const a = edKeys();
  const aKey = clusterPeerKey(a.publicKey);
  const cfg = makeConfig({ masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, mailboxMaxEntries: 2 });
  const s = initialState();
  let lcl = 0;
  const go = (ts, inputs = [], f = null) => processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts: f });
  const OTHER = 'rC1usterAAAAAAAAAAAAAAAAAAAAAAAAAA';
  go(T0, [{ peer: H.PEER_A, raw: JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }) }], { ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, channels: [], thresholdKey: KEY, domains: { [OTHER]: `everlink:${a.publicKey};sim://a` } });
  assert.equal(s.neighbours[OTHER], aKey);
  const mb = () => handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'mailbox', for: OTHER, after: 0 }));
  // Two claims on a channel we have not seen: two refusals fill the box. Nothing is served
  // until the key has signed it (the head too).
  const claimMsg = (amt) => ({ t: 'claim', ch: CH, amt: String(amt), sig: 'ab'.repeat(64) });
  let rc = go(T0 + 1, [{ peer: H.PEER_C, raw: envelope({ from: OTHER, seq: 1, m: claimMsg(100), privateKey: a.privateKey, csig: 'cd'.repeat(64) }) }, { peer: H.PEER_C, raw: envelope({ from: OTHER, seq: 2, m: claimMsg(200), privateKey: a.privateKey, csig: 'cd'.repeat(64) }) }]);
  assert.equal(s.peers[aKey].cluster.inSeq, 2);
  assert.deepEqual([mb().head, mb().entries], [null, []], 'unsigned: not served');
  assert.deepEqual(rc.intents.filter((i) => i.kind === 'sign').map((i) => i.id[0]), ['m', 'm', 'h'], 'two entries and the head to sign');
  signAll(rc);
  assert.deepEqual([mb().head.round, mb().head.acked, mb().head.seq, mb().head.balance, typeof mb().head.sig], [2, 2, 2, '0', 'string']);
  assert.deepEqual(mb().entries.map((e) => [e.seq, e.m.t, e.m.ok, e.m.reason, typeof e.sig]), [[1, 'claim_ack', false, 'channel not (yet) observed on ledger', 'string'], [2, 'claim_ack', false, 'channel not (yet) observed on ledger', 'string']]);
  // A third claim: not taken (the box is full), so it is not lost — A keeps sending it.
  rc = go(T0 + 2, [{ peer: H.PEER_C, raw: envelope({ from: OTHER, seq: 3, m: claimMsg(300), privateKey: a.privateKey, csig: 'cd'.repeat(64) }) }]);
  signAll(rc);
  assert.equal(s.peers[aKey].cluster.inSeq, 2, 'not taken');
  assert.equal(mb().entries.length, 2, 'nothing dropped, nothing added');
  assert.ok(rc.log.some((l) => l.includes('its mailbox here is full')));
  // A read the first answer and says so in its next envelope (a bare ack): pruned, taken, and
  // the next claim goes through.
  rc = go(T0 + 3, [{ peer: H.PEER_C, raw: envelope({ from: OTHER, seq: 3, ack: 1, m: { t: 'ack' }, privateKey: a.privateKey }) }]);
  signAll(rc);
  assert.equal(s.peers[aKey].cluster.inSeq, 3);
  assert.deepEqual(mb().entries.map((e) => e.seq), [2]);
  rc = go(T0 + 4, [{ peer: H.PEER_C, raw: envelope({ from: OTHER, seq: 4, ack: 1, m: claimMsg(300), privateKey: a.privateKey, csig: 'cd'.repeat(64) }) }]);
  signAll(rc);
  assert.equal(s.peers[aKey].cluster.inSeq, 4);
  assert.deepEqual(mb().entries.map((e) => e.seq), [2, 3]);
  assert.equal(mb().head.acked, 4);
  // A packet from a cluster with no balance here: refused outright, no probe credit.
  rc = go(T0 + 5, [{ peer: H.PEER_C, raw: envelope({ from: OTHER, seq: 5, ack: 3, m: JSON.parse(H.prepareInput('x1', { amount: 100, destination: `${cfg.ilpAddress}.${A_ACCOUNT}.${H.PEER_A}`, expiresAt: T0 + 5 + 30_000, condition: H.condition().condition })), privateKey: a.privateKey }) }]);
  signAll(rc);
  const answer = mb().entries.find((e) => e.m.t === 'ilp');
  assert.equal(H.decodeOut(answer.m).data.code, 'T04');
  assert.match(H.decodeOut(answer.m).data.message, /a claim must precede the packet/);
  assert.equal(s.peers[aKey].balance, '0', 'no credit given');
  // An unknown account's envelope asks for its Domain, once in a while; a known non-cluster is not asked for a long time.
  rc = go(T0 + 6, [{ peer: H.PEER_C, raw: envelope({ from: B_ACCOUNT, seq: 1, m: { t: 'ack' }, privateKey: a.privateKey }) }]);
  assert.equal(s.domainWanted[B_ACCOUNT], lcl);
  rc = go(T0 + 7, [], { domains: { [B_ACCOUNT]: null } });
  assert.equal(s.domainChecked[B_ACCOUNT], lcl);
  rc = go(T0 + 8, [{ peer: H.PEER_C, raw: envelope({ from: B_ACCOUNT, seq: 1, m: { t: 'ack' }, privateKey: a.privateKey }) }]);
  assert.equal(s.domainWanted[B_ACCOUNT], undefined);
});

test('peering: the neighbour\'s signed word about our money there lowers our book and never raises it; a forged page is ignored; only a complete page counts; its acknowledgements count up to what we signed; past the cap it is done with', () => {
  const n = neighbourhood();
  const { s, go, at, outbox, prepare, from, b, bKey } = n;
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  const outId = Object.keys(s.pending)[0];
  // A page that says it holds nothing of ours while our packet is still on its way to it: as expected, nothing changes.
  rc = go(T0 + 3, [], from({ round: 2, acked: 0, seq: 0, balance: '0' }));
  assert.deepEqual([at().balance, at().usable, at().writtenDown], ['-198000', '0', undefined]);
  // A page signed by another key: ignored (and its Domain read again); an entry not signed by it: taken no further.
  const x = edKeys();
  rc = go(T0 + 4, [], { mailboxes: { [B_ACCOUNT]: page(x, { round: 3, acked: 2, seq: 1, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true } }], balance: '0' }) } });
  assert.deepEqual([at().balance, s.peers[bKey].cluster.mailboxRound, s.domainWanted[B_ACCOUNT]], ['-198000', 2, rc.lcl]);
  rc = go(T0 + 5, [], { mailboxes: { [B_ACCOUNT]: page(b, { round: 3, acked: 2, seq: 2, entries: [{ seq: 1, m: { t: 'ack' }, key: x }, { seq: 2, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true } }], balance: '198000' }) } });
  assert.deepEqual([at().balance, s.peers[bKey].cluster.mailboxRound, s.peers[bKey].cluster.mailboxSeq], ['-198000', 3, 0], 'the head counted (its round, its acked); the entries did not');
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t]), [[3, 'claim']], 'the claim it took (its head said so) but never acknowledged is sent again');
  // It took the claim (acknowledged) and the packet, and rejected the packet: it holds 198,000 of ours.
  const rej = IlpPacket.serializeIlpReject({ code: 'F06', triggeredBy: 'g.bob', message: 'no', data: Buffer.alloc(0) });
  rc = go(T0 + 6, [], from({ round: 4, acked: 3, seq: 2, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true } }, { seq: 2, m: reply(outId, rej) }], balance: '198000' }));
  assert.deepEqual([at().balance, at().usable, at().held], ['198000', '198000', '0']);
  // It says more: not believed. It says less: believed, and remembered.
  rc = go(T0 + 7, [], from({ round: 5, acked: 3, seq: 2, balance: '500000' }));
  assert.deepEqual([at().balance, at().usable], ['198000', '198000'], 'a neighbour\'s word raises nothing');
  rc = go(T0 + 8, [], from({ round: 6, acked: 3, seq: 3, balance: '100000' }));
  assert.deepEqual([at().balance, at().usable], ['198000', '198000'], 'an incomplete page (an answer not yet read) does not count');
  rc = go(T0 + 9, [], from({ round: 7, acked: 3, seq: 3, entries: [{ seq: 3, m: { t: 'ack' } }], balance: '100000' }));
  assert.deepEqual([at().balance, at().usable, at().writtenDown], ['100000', '100000', '98000']);
  assert.ok(rc.log.some((l) => l.includes('98000 drops written down')));
  // Its acknowledgement of more than we signed counts only up to what we signed; of a channel
  // we never had, not at all.
  rc = go(T0 + 10, [], from({ round: 8, acked: 3, seq: 5, entries: [{ seq: 4, m: { t: 'claim_ack', ch: CH, amt: '9000000', ok: true } }, { seq: 5, m: { t: 'claim_ack', ch: 'F'.repeat(64), amt: '9000000', ok: true } }], balance: '100000' }));
  assert.deepEqual([at().balance, s.peers[bKey].cluster.acked], ['100000', { [CH]: '198000' }]);
  // Its 'must exceed previous claim' with what it has is an acknowledgement of that much.
  s.outChannels[CH].claimed = '300000'; s.peers[bKey].cluster.at.claimed = '300000';
  rc = go(T0 + 11, [], from({ round: 9, acked: 3, seq: 6, entries: [{ seq: 6, m: { t: 'claim_ack', ch: CH, amt: '250000', ok: false, reason: 'claim amount must exceed previous claim', last: '300000' } }], balance: '202000' }));
  assert.deepEqual([at().balance, s.peers[bKey].cluster.acked[CH], s.peers[bKey].cluster.mismatch], ['202000', '300000', null]);
  assert.equal(outbox().length, 0, 'nothing to send again: the watermark is covered');
  // The pool counts our money there as what we signed less what it earned, kept, or paid back — never by its word.
  assert.equal(rc.atNeighbours(), 202_000n);
  // Winding down, our balance there is asked for; what it says it paid comes off the pool's count.
  s.lastWill = { sinceLcl: 1, sinceTs: T0, deadlineMs: T0 + 100 };
  rc = go(T0 + 12);
  assert.deepEqual(outbox().map((e) => e.m.t), ['withdraw']);
  rc = go(T0 + 13, [], from({ round: 10, acked: 4, seq: 8, entries: [{ seq: 7, m: { t: 'payout', status: 'submitted', amt: '202000', tx: 'HP1' } }, { seq: 8, m: { t: 'payout', status: 'validated', amt: '202000', tx: 'HP1' } }], balance: '0' }));
  assert.deepEqual([at().paidOut, at().balance, at().writtenDown, rc.atNeighbours()], ['202000', '0', '98000', 0n], 'the fall of its book is the payment, not a loss');
  rc = go(T0 + 14, [], from({ round: 11, acked: 4, seq: 8, entries: [{ seq: 8, m: { t: 'payout', status: 'validated', amt: '202000', tx: 'HP1' } }], balance: '0' }));
  assert.equal(at().paidOut, '202000', 'once per transaction');
  // Had the payment failed, the money is ours there again — by its word, which here can only give back.
  rc = go(T0 + 15, [], from({ round: 12, acked: 4, seq: 9, entries: [{ seq: 9, m: { t: 'payout', status: 'failed', amt: '202000', tx: 'HP1', reason: 'tecNO_DST' } }], balance: '202000' }));
  assert.deepEqual([at().paidOut, at().balance, at().writtenDown], ['0', '202000', '98000']);
  // Past the cap of what it kept, it is done with: the books disagree for good, and the channel to it is closed.
  s.lastWill = null; s.outChannels[CH].closePending = null; // as if the wind-down had been left and the channel kept
  s.peers[bKey].cluster.at.balance = '1000000'; s.peers[bKey].cluster.at.claimed = '1300000';
  rc = go(T0 + 16, [], from({ round: 13, acked: 4, seq: 9, balance: '0' }));
  const c = s.peers[bKey].cluster;
  assert.deepEqual([c.at.writtenDown, c.mismatch.hard, s.outChannels[CH].closePending && s.outChannels[CH].closePending.why], ['1098000', true, 'mismatch']);
  const p2 = prepare('a2', 10_000, T0 + 17);
  rc = go(T0 + 17, [{ peer: H.PEER_A, raw: p2.raw }]);
  assert.match(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, /books do not match/);
  for (let i = 0; i < 401; i++) rc = go(T0 + 18 + i);
  rc = go(T0 + 500, [{ peer: H.PEER_A, raw: prepare('a3', 10_000, T0 + 500).raw }], from({ round: 14, acked: 4, seq: 9, balance: '0' })); // present again
  assert.match(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, /books do not match/, 'for good');
});
