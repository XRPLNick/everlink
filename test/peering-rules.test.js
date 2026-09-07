'use strict';

// The rules of the link between two clusters (docs/peering.md), on one cluster's core with the
// neighbour played by hand through the page it signs for us: the first word is a signed head,
// and nobody is present before a signed word of theirs; a neighbour's Fulfill is honoured for
// the whole of the window shaved off the packet; a claim refused for a passing reason is sent
// again and the books heal; a neighbour that signs with a new key is looked up again and its
// record moves whole; a page never has a hole in it; a full page takes nothing that needs an
// answer; the neighbour's signed word about our money there lowers our book and never raises
// it, and past the cap the neighbour is done with; a key names one cluster; a cluster gets no
// credit; a hello from a stranger reads its Domain once.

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
// A page of a neighbour's for us, as its key signs it: the head, and the entries — its answers
// to ours and its own packets, claims (with the claim's signature riding along) and acks.
function page(b, { round = 1, acked = 0, seq = 0, balance = '0', held = '0', entries = [] } = {}, { owner = B_ACCOUNT, reader = A_ACCOUNT, entryKey = b } = {}) {
  const head = { round, acked, seq, balance: String(balance), held: String(held) };
  head.sig = kp.sign(claims.mailboxHeadData(owner, reader, head).toString('hex').toUpperCase(), b.privateKey);
  return { head, entries: entries.map((e) => ({ seq: e.seq, m: e.m, sig: kp.sign(claims.mailboxEntryData(owner, reader, e.seq, e.m).toString('hex').toUpperCase(), (e.key || entryKey).privateKey), ...(e.csig ? { csig: e.csig } : {}) })) };
}
const reply = (id, buf) => ({ t: 'ilp', id, p: buf.toString('base64') });
const hello = (from) => JSON.stringify({ t: 'x', from });
// The bridge's signing, faked: every sign intent gets a signature.
const signAll = (rc) => rc.applyIntentResults(rc.intents.filter((i) => i.kind === 'sign').map((i) => ({ id: i.id, ok: true, sigs: { env: 'ab'.repeat(64), claim: i.messages.length > 1 ? 'cd'.repeat(64) : null } })));
const headIntents = (rc) => rc.intents.filter((i) => i.kind === 'sign' && i.id.startsWith('h'));

// A: knows B by its Domain, has a channel to B's account, and Alice with 10 XAH of balance. The
// key signs every round, as the bridge does, unless a test wants to watch the unsigned.
function neighbourhood(configOverrides = {}, { autoSign = true } = {}) {
  const cfg = makeConfig({ masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, outChannelDrops: '5000000', neighbourBalanceCapDrops: '1000000', reserveDrops: '20000000', ...configOverrides });
  const s = initialState();
  const b = edKeys();
  const bKey = clusterPeerKey(b.publicKey);
  const alice = H.channelKeys();
  const chA = 'A'.repeat(64);
  const base = { ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'] };
  const facts = (extra = {}) => ({ ...base, channels: [H.channelFact(chA, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 }), outChannelFact(CH, { amount: 5_000_000 })], ...extra });
  let lcl = 0;
  const go = (ts, inputs = [], f = null) => { const rc = processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts: f }); if (autoSign) signAll(rc); return rc; };
  const at = () => { const c = s.peers[s.neighbours[B_ACCOUNT]].cluster; return { ...c.at, usable: handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' })).peering.neighbours.find((x) => x.account === B_ACCOUNT).oursThere.balance }; };
  // Our page for B: what we have to say to it (the requests only, unless asked for all).
  const outbox = (all = false) => (s.mailboxes[B_ACCOUNT] ? s.mailboxes[B_ACCOUNT].entries : []).filter((e) => all || e.req);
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

test('peering: the first word — a neighbour just learnt, or one somebody wants to route through, gets our signed head until it answers; nobody is present before a signed word of theirs', () => {
  // Learnt at ledger 500 from its Domain (a packet named it): our page for it exists at once
  // and its head is signed for it to read; it is not present until it signs back.
  const cfg = makeConfig({ masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, outChannelDrops: '5000000', reserveDrops: '20000000' });
  const s = initialState();
  const b = edKeys(); const bKey = clusterPeerKey(b.publicKey);
  const alice = H.channelKeys(); const chA = 'A'.repeat(64);
  let lcl = 500;
  const go = (ts, inputs = [], f = null) => processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts: f });
  const prepare = (id, ts) => { const { condition } = H.condition(); return H.prepareInput(id, { amount: 1000, destination: `${cfg.ilpAddress}.${B_ACCOUNT}.bob`, expiresAt: ts + 40_000, condition }); };
  go(T0, [{ peer: H.PEER_A, raw: H.claimInput(chA, 10_000_000, alice.privateKey) }], { ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'], channels: [H.channelFact(chA, { account: alice.address, publicKey: alice.publicKey, amount: 20_000_000 })] });
  let rc = go(T0 + 1, [{ peer: H.PEER_A, raw: prepare('a0', T0 + 1) }]);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, 'no route to that cluster yet: looking it up');
  rc = go(T0 + 2, [], { domains: { [B_ACCOUNT]: domainOf(b.publicKey) } });
  assert.equal(s.neighbours[B_ACCOUNT], bKey);
  assert.ok(s.mailboxes[B_ACCOUNT] && s.mailboxes[B_ACCOUNT].headPending, 'its page here exists the moment it is known, ledger 500 or not; its head is being signed');
  assert.equal(headIntents(rc).length, 1, 'the head sign intent');
  assert.deepEqual(s.mailboxes[B_ACCOUNT].entries, [], 'nothing to say yet: the head is the word');
  const info = () => handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' })).peering.neighbours[0];
  assert.equal(info().present, false, 'never heard from: not present');
  signAll(rc);
  const served = () => handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'mailbox', for: B_ACCOUNT, after: 0 }));
  assert.deepEqual([served().known, served().head.round, served().head.acked, served().head.seq, typeof served().head.sig], [true, s.rounds, 0, 0, 'string'], 'served to its nodes once signed');
  rc = go(T0 + 3, [{ peer: H.PEER_A, raw: prepare('a1', T0 + 3) }]);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, 'neighbour is not present');
  assert.ok(s.peers[bKey].cluster.wanted, 'and wanted');
  // The head is signed again every few rounds while wanted (a fresh round in it is a fresh
  // word), not every round; then it answers with a signed head of its own: present.
  const signedAt = [];
  const learntAt = s.mailboxes[B_ACCOUNT].head.lcl;
  for (let i = 0; i < 8; i++) { rc = go(T0 + 4 + i); if (headIntents(rc).length) { signedAt.push(lcl); signAll(rc); } }
  assert.deepEqual(signedAt, [learntAt + 4, learntAt + 8], 'every HEARTBEAT_ROUNDS since the last signing');
  rc = go(T0 + 12, [], { mailboxes: { [B_ACCOUNT]: page(b, { round: 1 }) } });
  assert.equal(info().present, true);
  rc = go(T0 + 13, [{ peer: H.PEER_A, raw: prepare('a2', T0 + 13) }]);
  assert.match(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, /no float at the neighbour yet/, 'present: the packet now wants the channel');
  assert.ok(s.peers[bKey].cluster.wantChannel);
  assert.equal(headIntents(rc).length, 1, 'present: the head is signed every round now, for its nodes read it');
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
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t]), [[1, 'claim'], [2, 'ilp']], 'in our page for it: the claim first, then the packet');
  assert.deepEqual([outbox()[0].claim, outbox()[1].amt], [{ channel: CH, amount: '198000' }, '198000']);
  assert.deepEqual([at().balance, at().held, at().claimed, at().usable], ['-198000', '198000', '198000', '0'], 'debited before the claim is acknowledged; usable is the claim on its way');
  const signs = rc.intents.filter((i) => i.kind === 'sign');
  assert.deepEqual(signs.map((i) => [i.id[0], i.messages.length]), [['m', 2], ['m', 1], ['h', 1]], 'the claim entry signed twice over (the entry, the claim), the packet once, and the head');
  signAll(rc);
  assert.deepEqual(outbox().map((e) => [typeof e.sig, e.csig]), [['string', 'CD'.repeat(64)], ['string', undefined]]);
  const served = handleReadRequest(s, n.cfg, H.PEER_A, JSON.stringify({ t: 'mailbox', for: B_ACCOUNT, after: 0 }));
  assert.deepEqual(served.entries.map((e) => [e.seq, e.m.t, e.csig]), [[1, 'claim', 'CD'.repeat(64)], [2, 'ilp', undefined]], 'served with the claim\'s signature riding along');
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
  assert.equal(outbox(true).length, 0, 'both entries acknowledged by its head');
  // Past the sender's own expiry, nothing is honoured: Alice was refunded (R00) and the
  // neighbour's late Fulfill is a stranger.
  const p2 = prepare('a2', 100_000, late + 1);
  rc = go(late + 1, [{ peer: H.PEER_A, raw: p2.raw }]);
  const outId2 = Object.keys(s.pending)[0];
  rc = go(late + 1 + 40_001);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.code, 'R00');
  assert.deepEqual([at().balance, at().held, at().usable], ['0', '0', '99000'], 'the money is back on our book');
  assert.deepEqual(outbox(true).map((e) => [e.seq, e.m.t]), [[3, 'claim'], [4, 'ack']], 'the expired packet\'s entry is a bare ack now; the claim stands');
  rc = go(late + 1 + 40_002, [], from({ round: 3, acked: 4, seq: 4, entries: [{ seq: 3, m: { t: 'claim_ack', ch: CH, amt: '297000', ok: true, credited: '99000' } }, { seq: 4, m: reply(outId2, IlpPacket.serializeIlpFulfill({ fulfillment: p2.fulfillment, data: Buffer.alloc(0) })) }] }));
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
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t, e.m.amt]), [[3, 'claim', '198000']], 'the claim for the whole watermark, sent again after the wait');
  assert.equal(at().usable, '198000', 'usable once more: it precedes any packet');
  // B took it now: acknowledged, and a packet rides on that balance without a new claim.
  rc = go(T0 + 6, [], from({ round: 3, acked: 3, seq: 3, entries: [{ seq: 3, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true, credited: '198000' } }], balance: '198000' }));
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
  rc = go(T0 + 9, [], from({ round: 4, acked: 6, seq: 6, entries: [{ seq: 4, m: reply(Object.keys(s.pending).find((k) => s.pending[k].inId === 'a2'), IlpPacket.serializeIlpFulfill({ fulfillment: p2.fulfillment, data: Buffer.alloc(0) })) }, { seq: 5, m: { t: 'claim_ack', ch: CH, amt: '990000', ok: false, reason: 'channel is bound to another peer' } }, { seq: 6, m: reply(outId3, rej) }] }));
  assert.equal(c.mismatch.reason, 'claim refused: channel is bound to another peer');
  const close = rc.intents.find((i) => i.kind === 'closeChannel');
  assert.deepEqual([close && close.channel, s.outChannels[CH].closePending.why], [CH, 'mismatch']);
  const p4 = prepare('a4', 10_000, T0 + 10);
  rc = go(T0 + 10, [{ peer: H.PEER_A, raw: p4.raw }]);
  assert.match(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, /books do not match/);
  assert.deepEqual([at().spent, at().held, at().balance], ['99000', '0', '0']);
});

test('peering: a neighbour whose page does not verify is looked up again (not every round); a new key in its Domain moves its record whole, packets in flight included; a channel of its under another key asks too', () => {
  const n = neighbourhood();
  const { s, go, b, bKey, prepare, lcl } = n;
  const b2 = edKeys();
  // A packet on its way to it under the old key.
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  const outId = Object.keys(s.pending)[0];
  // A page signed by a key we do not know as B's: asked, once.
  rc = go(T0 + 3, [], { mailboxes: { [B_ACCOUNT]: page(b2, { round: 2 }) } });
  assert.equal(s.domainWanted[B_ACCOUNT], lcl());
  assert.ok(rc.log.some((l) => l.includes('does not verify under the key we know')));
  assert.equal(s.peers[bKey].cluster.mailboxRound, 1, 'not taken');
  rc = go(T0 + 4, [], { domains: { [B_ACCOUNT]: domainOf(b.publicKey) } }); // the same Domain: nothing changes
  assert.equal(s.domainWanted[B_ACCOUNT], undefined);
  rc = go(T0 + 5, [], { mailboxes: { [B_ACCOUNT]: page(b2, { round: 2 }) } });
  assert.equal(s.domainWanted[B_ACCOUNT], undefined, 'not asked again within DOMAIN_ASK_ROUNDS');
  // Its Domain names the new key now: the record — its money, the channel, the books, the packet — moves to it.
  s.peers[bKey].balance = '4444';
  rc = go(T0 + 6, [], { domains: { [B_ACCOUNT]: domainOf(b2.publicKey) } });
  const bKey2 = clusterPeerKey(b2.publicKey);
  assert.equal(s.neighbours[B_ACCOUNT], bKey2);
  assert.equal(s.peers[bKey], undefined, 'no record left under the old key');
  assert.deepEqual([s.peers[bKey2].balance, s.peers[bKey2].cluster.account, s.peers[bKey2].cluster.pub, s.peers[bKey2].outChannel, s.outChannels[CH].peer, s.pending[outId].to], ['4444', B_ACCOUNT, b2.publicKey, CH, bKey2, bKey2]);
  assert.deepEqual(s.mailboxes[B_ACCOUNT].entries.map((e) => e.m.t), ['claim', 'ilp'], 'our page for it is the same page');
  // Its page under the new key is taken: its answer settles the packet.
  rc = go(T0 + 7, [], { mailboxes: { [B_ACCOUNT]: page(b2, { round: 5, acked: 2, seq: 2, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true } }, { seq: 2, m: reply(outId, IlpPacket.serializeIlpFulfill({ fulfillment: p1.fulfillment, data: Buffer.alloc(0) })) }] }) } });
  assert.equal(s.peers[bKey2].cluster.inSeq, 2, 'taken under the new key');
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).type, IlpPacket.Type.TYPE_ILP_FULFILL);
  assert.deepEqual([s.peers[bKey2].cluster.at.held, s.peers[bKey2].cluster.at.spent], ['0', '198000']);
  // A channel from its account under yet another key: asked again (a rate-limited hint).
  const b3 = edKeys();
  rc = go(T0 + 8, [], { channels: [{ id: 'D'.repeat(64), account: B_ACCOUNT, publicKey: b3.publicKey, amount: '1000000', balance: '0', settleDelay: 3600, expiration: null }], channelsComplete: false });
  assert.equal(s.domainWanted[B_ACCOUNT], undefined, 'too soon after the last ask');
  for (let i = 0; i < 20; i++) rc = go(T0 + 9 + i);
  rc = go(T0 + 30, [], { channels: [{ id: 'D'.repeat(64), account: B_ACCOUNT, publicKey: b3.publicKey, amount: '1000000', balance: '0', settleDelay: 3600, expiration: null }], channelsComplete: false });
  assert.equal(s.domainWanted[B_ACCOUNT], lcl());
  assert.ok(rc.log.some((l) => l.includes('a channel of its under another key')));
  // And every DOMAIN_REFRESH_ROUNDS regardless.
  rc = go(T0 + 31, [], { domains: { [B_ACCOUNT]: domainOf(b2.publicKey) } });
  const c = s.peers[bKey2].cluster;
  c.domainLcl = lcl() - 1000; s.domainAsked[B_ACCOUNT] = lcl() - 1000;
  rc = go(T0 + 32);
  assert.equal(s.domainWanted[B_ACCOUNT], lcl(), 'read again now and then');
});

test('peering: a key names one cluster — an account whose Domain copies a confirmed neighbour\'s key is ignored; one that copies an unconfirmed one takes the record until the real one signs; a hello from a stranger reads its Domain once', () => {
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
  const go2 = (f, inputs = []) => processRound(s2, cfg, { timestamp: T0 + lcl, lclSeqNo: ++lcl, connected: new Set(), inputs, facts: f });
  // It comes to know B by B's hello: an account, whose Domain is read once (not again for a
  // while, however often it is said), and then only when it names a cluster.
  rc = go2({ ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, channels: [], thresholdKey: KEY }, [{ peer: H.PEER_C, raw: hello(B_ACCOUNT) }, { peer: H.PEER_B, raw: hello(B_ACCOUNT) }]);
  assert.deepEqual([s2.domainWanted[B_ACCOUNT], Object.keys(s2.peers)], [lcl, []], 'the Domain wanted; the sender is nobody');
  assert.ok(rc.log.some((l) => l.includes(`hello from ${B_ACCOUNT}: reading its Domain`)));
  rc = go2({ domains: { [B_ACCOUNT]: domainOf(b.publicKey) } });
  assert.equal(s2.neighbours[B_ACCOUNT], bKey);
  rc = go2(null, [{ peer: H.PEER_C, raw: hello(B_ACCOUNT) }]);
  assert.equal(s2.domainWanted[B_ACCOUNT], undefined, 'known: nothing to ask');
  rc = go2({ domains: { [X_ACCOUNT]: domainOf(b.publicKey, 'sim://x') } });
  assert.deepEqual([s2.neighbours[X_ACCOUNT], s2.neighbours[B_ACCOUNT], s2.peers[bKey].cluster.account, s2.peers[bKey].cluster.endpoints], [bKey, undefined, X_ACCOUNT, ['sim://x']]);
  rc = go2({ domains: { [B_ACCOUNT]: domainOf(b.publicKey) } });
  assert.deepEqual([s2.neighbours[X_ACCOUNT], s2.neighbours[B_ACCOUNT], s2.peers[bKey].cluster.account], [undefined, bKey, B_ACCOUNT]);
  rc = go2({ mailboxes: { [B_ACCOUNT]: page(b, { round: 1 }) } });
  assert.ok(s2.peers[bKey].cluster.confirmedLcl, 'B signed: the key is its for good');
  rc = go2({ domains: { [X_ACCOUNT]: domainOf(b.publicKey, 'sim://x') } });
  assert.deepEqual([s2.neighbours[X_ACCOUNT], s2.neighbours[B_ACCOUNT]], [undefined, bKey]);
  // Our own key in someone's Domain names nobody; a hello naming a known non-cluster asks nothing for a long while.
  rc = go2({ domains: { [X_ACCOUNT]: domainOf(KEY.pub, 'sim://x') } });
  assert.equal(s2.neighbours[X_ACCOUNT], undefined);
  const Y = 'rC1usterYYYYYYYYYYYYYYYYYYYYYYYYYY';
  rc = go2(null, [{ peer: H.PEER_C, raw: hello(Y) }]);
  assert.equal(s2.domainWanted[Y], lcl);
  rc = go2({ domains: { [Y]: null } });
  assert.equal(s2.domainChecked[Y], lcl);
  rc = go2(null, [{ peer: H.PEER_C, raw: hello(Y) }]);
  assert.equal(s2.domainWanted[Y], undefined, 'no cluster there: not read again for a while');
  rc = go2(null, [{ peer: H.PEER_C, raw: hello(A_ACCOUNT) }]);
  assert.equal(s2.domainWanted[A_ACCOUNT], undefined, 'our own account: nothing');
});

test('peering: a packet or claim nobody took for ages becomes a bare ack under the same number — no hole for the neighbour to wait at — and is signed afresh; answers are never retired; our head acknowledges what we took', () => {
  const n = neighbourhood({}, { autoSign: false });
  const { s, go, outbox, prepare, from } = n;
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t]), [[1, 'claim'], [2, 'ilp']]);
  assert.equal(rc.intents.filter((i) => i.kind === 'sign' && i.seq).length, 2);
  signAll(rc);
  assert.ok(outbox().every((e) => e.sig));
  const ids = outbox().map((e) => e.id);
  // An answer of ours to it sits in the same page (a claim_ack, say: its claim on a channel of
  // its to us, refused for now).
  rc.mailboxPush(B_ACCOUNT, { t: 'claim_ack', ch: 'E'.repeat(64), amt: '5', ok: false, reason: 'channel not (yet) observed on ledger' });
  // The neighbour never answers: the packet expires (Alice refunded), the entries stay unacknowledged.
  rc = go(T0 + 2 + 41_000);
  signAll(rc);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.code, 'R00');
  for (const e of outbox(true)) e.lcl -= 401; // as if 401 rounds had passed with no acknowledgement
  rc = go(T0 + 2 + 41_001);
  assert.deepEqual(outbox(true).map((e) => [e.seq, e.m.t, e.claim, e.amt, e.sig]), [[1, 'ack', undefined, undefined, null], [2, 'ack', undefined, undefined, 'AB'.repeat(64)], [3, 'claim_ack', undefined, undefined, 'AB'.repeat(64)]], 'the numbers stay; the claim is an ack now, unsigned; the packet became one the round it expired and was signed again at once; the answer is what it was');
  assert.ok(outbox(true).slice(0, 2).every((e, i) => e.id !== ids[i]), 'new ids for the new signatures');
  const signs = rc.intents.filter((i) => i.kind === 'sign' && i.seq);
  assert.deepEqual(signs.map((i) => [i.seq, i.messages.length]), [[1, 1]], 'signed again, the entry only');
  assert.equal(n.at().usable, '0', 'the claim in the stale entry no longer counts as on its way');
  // The watermark is not covered any more: a fresh claim for it goes out, after the entries.
  rc = go(T0 + 2 + 41_002);
  assert.deepEqual(outbox(true).map((e) => [e.seq, e.m.t, e.m.amt]), [[1, 'ack', undefined], [2, 'ack', undefined], [3, 'claim_ack', '5'], [4, 'claim', '198000']]);
  signAll(rc);
  // Its head says how far it took our page: what it took is gone from the page; ours says how
  // far we took its, the round we read it.
  rc = go(T0 + 2 + 41_003, [], from({ round: 2, acked: 3, seq: 2, entries: [{ seq: 1, m: { t: 'ack' } }, { seq: 2, m: { t: 'ack' } }] }));
  assert.equal(s.peers[n.bKey].cluster.inSeq, 2);
  assert.deepEqual(outbox(true).map((e) => e.seq), [4], 'acknowledged up to 3');
  assert.deepEqual([s.mailboxes[B_ACCOUNT].headPending.head.acked, s.mailboxes[B_ACCOUNT].headPending.head.seq], [2, 4], 'our head: its two taken, our newest is 4');
});

test('peering: a neighbour whose page here is full has nothing that needs an answer taken until it reads; its acknowledgements still get through; only signed entries are served; a cluster gets no credit here', () => {
  // This cluster plays B: A is the neighbour, known by its Domain; A's page for us carries its claims.
  const a = edKeys();
  const aKey = clusterPeerKey(a.publicKey);
  const cfg = makeConfig({ masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, mailboxMaxEntries: 2 });
  const s = initialState();
  let lcl = 0;
  const go = (ts, inputs = [], f = null) => processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs, facts: f });
  const OTHER = 'rC1usterAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const theirs = (overrides) => ({ mailboxes: { [OTHER]: page(a, overrides, { owner: OTHER, reader: A_ACCOUNT }) } });
  go(T0, [{ peer: H.PEER_A, raw: JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }) }], { ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, channels: [], thresholdKey: KEY, domains: { [OTHER]: `everlink:${a.publicKey};sim://a` } });
  assert.equal(s.neighbours[OTHER], aKey);
  const mb = () => handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'mailbox', for: OTHER, after: 0 }));
  // Two claims on a channel we have not seen: two refusals fill our page for it. Nothing is
  // served until the key has signed it (the head too).
  const claimMsg = (amt) => ({ t: 'claim', ch: CH, amt: String(amt) });
  let rc = go(T0 + 1, [], theirs({ round: 1, seq: 2, entries: [{ seq: 1, m: claimMsg(100), csig: 'cd'.repeat(64) }, { seq: 2, m: claimMsg(200), csig: 'cd'.repeat(64) }] }));
  assert.equal(s.peers[aKey].cluster.inSeq, 2);
  assert.deepEqual([mb().head, mb().entries], [null, []], 'unsigned: not served');
  assert.deepEqual(rc.intents.filter((i) => i.kind === 'sign').map((i) => i.id[0]), ['m', 'm', 'h'], 'two entries and the head to sign');
  signAll(rc);
  assert.deepEqual([mb().head.round, mb().head.acked, mb().head.seq, mb().head.balance, typeof mb().head.sig], [2, 2, 2, '0', 'string']);
  assert.deepEqual(mb().entries.map((e) => [e.seq, e.m.t, e.m.ok, e.m.reason, typeof e.sig]), [[1, 'claim_ack', false, 'channel not (yet) observed on ledger', 'string'], [2, 'claim_ack', false, 'channel not (yet) observed on ledger', 'string']]);
  // A third claim in its page: not taken (our page for it is full), so it is not lost — it
  // stays in A's page until we read it, our head telling A how far we got.
  rc = go(T0 + 2, [], theirs({ round: 2, seq: 3, entries: [{ seq: 3, m: claimMsg(300), csig: 'cd'.repeat(64) }] }));
  signAll(rc);
  assert.equal(s.peers[aKey].cluster.inSeq, 2, 'not taken');
  assert.equal(mb().entries.length, 2, 'nothing dropped, nothing added');
  assert.equal(mb().head.acked, 2);
  assert.ok(rc.log.some((l) => l.includes('our page for it is full')));
  // A read the first answer and its head says so: pruned, and the waiting claim is taken.
  rc = go(T0 + 3, [], theirs({ round: 3, acked: 1, seq: 3, entries: [{ seq: 3, m: claimMsg(300), csig: 'cd'.repeat(64) }] }));
  signAll(rc);
  assert.equal(s.peers[aKey].cluster.inSeq, 3);
  assert.deepEqual(mb().entries.map((e) => e.seq), [2, 3]);
  assert.equal(mb().head.acked, 3);
  // Its acks pass a full page (nothing to answer); a packet from a cluster with no balance
  // here is refused outright, no probe credit.
  rc = go(T0 + 4, [], theirs({ round: 4, acked: 1, seq: 4, entries: [{ seq: 4, m: { t: 'ack' } }] }));
  assert.equal(s.peers[aKey].cluster.inSeq, 4, 'an ack is taken however full the page');
  rc = go(T0 + 5, [], theirs({ round: 5, acked: 3, seq: 5, entries: [{ seq: 5, m: JSON.parse(H.prepareInput('x1', { amount: 100, destination: `${cfg.ilpAddress}.${A_ACCOUNT}.${H.PEER_A}`, expiresAt: T0 + 5 + 30_000, condition: H.condition().condition })) }] }));
  signAll(rc);
  assert.equal(s.peers[aKey].cluster.inSeq, 5);
  const answer = mb().entries.find((e) => e.m.t === 'ilp');
  assert.equal(H.decodeOut(answer.m).data.code, 'T04');
  assert.match(H.decodeOut(answer.m).data.message, /a claim must precede the packet/);
  assert.equal(s.peers[aKey].balance, '0', 'no credit given');
  // A cluster speaks through its page: an input under its key (a node of its playing it) is refused.
  rc = go(T0 + 6, [{ peer: aKey, raw: JSON.stringify({ t: 'withdraw' }) }]);
  assert.match(s.mailboxes[OTHER].entries.map((e) => e.m.reason || '').join(' '), /a cluster speaks through its signed page/);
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
  assert.deepEqual([at().balance, s.peers[bKey].cluster.mailboxRound, s.peers[bKey].cluster.inSeq], ['-198000', 3, 0], 'the head counted (its round, its acked); the entries did not');
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t]), [[3, 'claim']], 'the claim it took (its head said so) but never acknowledged is sent again');
  // It took the claim (acknowledged) and the packet, and rejected the packet: it holds 198,000 of ours.
  const rej = IlpPacket.serializeIlpReject({ code: 'F06', triggeredBy: 'g.bob', message: 'no', data: Buffer.alloc(0) });
  rc = go(T0 + 6, [], from({ round: 4, acked: 3, seq: 2, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true } }, { seq: 2, m: reply(outId, rej) }], balance: '198000' }));
  assert.deepEqual([at().balance, at().usable, at().held], ['198000', '198000', '0']);
  // It says more: not believed. It says less: believed, and remembered.
  rc = go(T0 + 7, [], from({ round: 5, acked: 3, seq: 2, balance: '500000' }));
  assert.deepEqual([at().balance, at().usable], ['198000', '198000'], 'a neighbour\'s word raises nothing');
  rc = go(T0 + 8, [], from({ round: 6, acked: 3, seq: 3, balance: '100000' }));
  assert.deepEqual([at().balance, at().usable], ['198000', '198000'], 'an incomplete page (an entry not yet read) does not count');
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

test('peering: a neighbour that answers a packet but acknowledges less of our page than it answered has the packet counted once — spent, not also as unseen — so the cap on what it holds of ours holds', () => {
  const n = neighbourhood();
  const { s, go, at, outbox, prepare, from, bKey } = n;
  const p1 = prepare('a1', 200_000, T0 + 2);
  let rc = go(T0 + 2, [{ peer: H.PEER_A, raw: p1.raw }]);
  const outId = Object.keys(s.pending)[0];
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t, e.amt]), [[1, 'claim', undefined], [2, 'ilp', '198000']]);
  // It fulfils the packet (so it took entry 2) and acknowledges the claim, but its head says
  // it took our page only up to 1, and that it holds nothing of ours free.
  rc = go(T0 + 3, [], from({ round: 2, acked: 1, seq: 2, entries: [{ seq: 1, m: { t: 'claim_ack', ch: CH, amt: '198000', ok: true } }, { seq: 2, m: reply(outId, IlpPacket.serializeIlpFulfill({ fulfillment: p1.fulfillment, data: Buffer.alloc(0) })) }], balance: '0' }));
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).type, IlpPacket.Type.TYPE_ILP_FULFILL);
  assert.deepEqual(outbox().map((e) => [e.seq, e.m.t, e.amt]), [[2, 'ilp', undefined]], 'the packet stays in the page until its head takes it, but is no debit on its way any more');
  assert.deepEqual([at().balance, at().spent, at().writtenDown, rc.unearnedAt(s.peers[bKey].cluster)], ['0', '198000', undefined, 0n], 'spent once; nothing written down; nothing of ours unearned there');
  // The cap is on what it holds unearned by our count: a packet for the whole cap goes, one drop more does not.
  const p2 = prepare('a2', 1_010_102, T0 + 4); // 1,000,000 out after the fee (rounded up)
  rc = go(T0 + 4, [{ peer: H.PEER_A, raw: p2.raw }]);
  assert.equal(H.outputsTo(rc, H.PEER_A).length, 0, 'forwarded');
  assert.equal(s.outChannels[CH].claimed, '1198000');
  const p3 = prepare('a3', 10_000, T0 + 5);
  rc = go(T0 + 5, [{ peer: H.PEER_A, raw: p3.raw }]);
  assert.match(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.message, /the cap on what the neighbour may hold of ours is reached/);
});

test('peering: our own Domain — an AccountSet the bridge could not submit is tried again soon; one submitted is waited for', () => {
  const cfg = makeConfig({ masterAddress: A_ACCOUNT, feeBps: 100, minExpiryWindowMs: 1000, outChannelDrops: '5000000', reserveDrops: '20000000' });
  const s = initialState();
  let lcl = 0;
  const base = { ledgerIndex: 7, masterBalance: '40000000', evrBalance: '30', channelsComplete: true, thresholdKey: KEY, endpoints: ['sim://a'], channels: [], ownDomain: null };
  const go = (ts, results = null, f = base) => { const rc = processRound(s, cfg, { timestamp: ts, lclSeqNo: ++lcl, connected: new Set([H.PEER_A]), inputs: [], facts: f }); if (results) rc.applyIntentResults(results(rc)); return rc; };
  const domainIntent = (rc) => rc.intents.find((i) => i.kind === 'domain');
  const want = claims.formatEverlinkDomain(KEY.pub, ['sim://a']);
  // The key and the endpoints known: the AccountSet goes out; a ledger node refuses it for the moment.
  let rc = go(T0, (r) => [{ id: domainIntent(r).id, ok: false, error: 'Could not consider as a valid submission.' }]);
  assert.equal(Buffer.from(domainIntent(rc).tx.Domain, 'hex').toString('utf8'), want);
  assert.equal(s.treasury.domainPending.reported, 'Could not consider as a valid submission.');
  for (let i = 1; i <= 20; i++) { rc = go(T0 + i); assert.equal(domainIntent(rc), undefined, `round ${i}: not yet`); }
  rc = go(T0 + 21, (r) => [{ id: domainIntent(r).id, ok: true, hash: 'H1' }]);
  assert.ok(domainIntent(rc), 'tried again after the short backoff');
  assert.equal(s.treasury.domainPending.hash, 'H1');
  // Submitted: waited for, a long while — the ledger showing the Domain ends the wait.
  for (let i = 22; i < 122; i++) { rc = go(T0 + i); assert.equal(domainIntent(rc), undefined, `round ${i}: submitted, waiting`); }
  rc = go(T0 + 122, null, { ...base, ownDomain: want });
  assert.equal(s.treasury.domainPending, null);
  assert.equal(domainIntent(rc), undefined, 'published: nothing more to do');
  assert.equal(handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' })).peering.domain, want);
});
