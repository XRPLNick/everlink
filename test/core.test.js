'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { initialState, makeConfig, processRound, handleReadRequest } = require('../contract/src/core/connector');
const { stableStringify } = require('../contract/src/core/state');
const H = require('./helpers');

const CFG = makeConfig({ masterAddress: 'rMaster', feeBps: 100, minExpiryWindowMs: 1000, redeemThresholdDrops: '1000000000' });
const T0 = 1_800_000_000_000;

function fundedState({ a = 1_000_000, b = 0 } = {}) {
  // Give peers balances via a real claim flow so the state is one the contract could reach.
  const s = initialState();
  const keysA = H.channelKeys();
  const chA = 'A'.repeat(64);
  processRound(s, CFG, { timestamp: T0, lclSeqNo: 1, connected: new Set([H.PEER_A, H.PEER_B]), inputs: [], facts: {
    ledgerIndex: 10, masterBalance: '100000000', evrBalance: '30', channelsComplete: true,
    channels: [H.channelFact(chA, { account: keysA.address, publicKey: keysA.publicKey, amount: 10_000_000 })],
  } });
  const inputs = [];
  if (a) inputs.push({ peer: H.PEER_A, raw: H.claimInput(chA, a, keysA.privateKey) });
  inputs.push({ peer: H.PEER_B, raw: JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }) });
  const rc = processRound(s, CFG, { timestamp: T0 + 1, lclSeqNo: 2, connected: new Set([H.PEER_A, H.PEER_B]), inputs, facts: null });
  if (a) assert.equal(H.outputsTo(rc, H.PEER_A)[0].ok, true, 'claim accepted');
  if (b) s.peers[H.PEER_B].balance = String(b);
  return { s, keysA, chA };
}

function round(s, inputs, { ts = T0 + 10, lcl = 3, connected = [H.PEER_A, H.PEER_B], facts = null } = {}) {
  return processRound(s, CFG, { timestamp: ts, lclSeqNo: lcl, connected: new Set(connected), inputs, facts });
}

test('ILDCP tells a peer its address and the asset', () => {
  const s = initialState();
  const ILDCP = require('ilp-protocol-ildcp');
  const ilp = require('../contract/src/core/ilp');
  const raw = H.prepareInput('q1', { amount: 0, destination: 'peer.config', expiresAt: T0 + 30000, condition: ilp.PEER_PROTOCOL_CONDITION });
  const rc = round(s, [{ peer: H.PEER_A, raw }]);
  const outMsg = H.outputsTo(rc, H.PEER_A)[0];
  assert.equal(H.decodeOut(outMsg).type, 13);
  const info = ILDCP.deserializeIldcpResponse(Buffer.from(outMsg.p, 'base64'));
  assert.equal(info.clientAddress, `${CFG.ilpAddress}.${H.PEER_A}`);
  assert.equal(info.assetCode, 'XAH');
  assert.equal(info.assetScale, 6);
});

test('prepare -> forward -> fulfill moves value minus the fee; state stays balanced', () => {
  const { s } = fundedState({ a: 1_000_000 });
  const { fulfillment, condition } = H.condition();
  const dest = `${H.peerAddress(CFG, H.PEER_B)}.stream1`;
  const rc1 = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('p1', { amount: 100_000, destination: dest, expiresAt: T0 + 30_000, condition }) }]);
  const toB = H.outputsTo(rc1, H.PEER_B);
  assert.equal(toB.length, 1);
  const fwd = H.decodeOut(toB[0]);
  assert.equal(fwd.type, 12);
  assert.equal(fwd.data.amount, '99000'); // 1% fee
  assert.equal(fwd.data.destination, dest);
  assert.equal(fwd.data.expiresAt.getTime(), T0 + 30_000 - 1000);
  assert.equal(s.peers[H.PEER_A].balance, '900000');
  assert.equal(s.peers[H.PEER_A].held, '100000');

  const rc2 = round(s, [{ peer: H.PEER_B, raw: H.fulfillInput(toB[0].id, fulfillment) }], { lcl: 4 });
  const toA = H.outputsTo(rc2, H.PEER_A);
  assert.equal(H.decodeOut(toA[0]).type, 13);
  assert.equal(toA[0].id, 'p1');
  assert.equal(s.peers[H.PEER_A].held, '0');
  assert.equal(s.peers[H.PEER_B].balance, '99000');
  assert.equal(s.treasury.feesAccrued, '1000');
  assert.deepEqual(s.pending, {});
});

test('wrong fulfillment is ignored; reject from the next hop refunds the sender', () => {
  const { s } = fundedState({ a: 1_000_000 });
  const { condition } = H.condition();
  const dest = H.peerAddress(CFG, H.PEER_B);
  const rc1 = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('p1', { amount: 50_000, destination: dest, expiresAt: T0 + 30_000, condition }) }]);
  const outId = H.outputsTo(rc1, H.PEER_B)[0].id;
  const rc2 = round(s, [{ peer: H.PEER_B, raw: H.fulfillInput(outId, Buffer.alloc(32, 7)) }], { lcl: 4 });
  assert.equal(H.outputsTo(rc2, H.PEER_B)[0].t, 'err');
  assert.ok(s.pending[outId], 'still pending');
  const rc3 = round(s, [{ peer: H.PEER_B, raw: H.rejectInput(outId, 'F99', 'nope') }], { lcl: 5 });
  const rej = H.decodeOut(H.outputsTo(rc3, H.PEER_A)[0]);
  assert.equal(rej.type, 14);
  assert.equal(rej.data.code, 'F99');
  assert.equal(s.peers[H.PEER_A].balance, '1000000');
  assert.equal(s.peers[H.PEER_A].held, '0');
});

test('expired packets are refunded with R00 before inputs are processed', () => {
  const { s } = fundedState({ a: 1_000_000 });
  const { fulfillment, condition } = H.condition();
  const rc1 = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('p1', { amount: 50_000, destination: H.peerAddress(CFG, H.PEER_B), expiresAt: T0 + 5_000, condition }) }]);
  const outId = H.outputsTo(rc1, H.PEER_B)[0].id;
  // Bob fulfills, but consensus time is already past the outgoing expiry (T0+4000).
  const rc2 = round(s, [{ peer: H.PEER_B, raw: H.fulfillInput(outId, fulfillment) }], { ts: T0 + 4_500, lcl: 4 });
  const toA = H.decodeOut(H.outputsTo(rc2, H.PEER_A)[0]);
  assert.equal(toA.data.code, 'R00');
  assert.equal(H.outputsTo(rc2, H.PEER_B)[0].reason, 'no such pending packet');
  assert.equal(s.peers[H.PEER_A].balance, '1000000');
  assert.equal(s.peers[H.PEER_B].balance, '0');
  assert.equal(s.stats.expiries, 1);
});

test('rejections: unfunded, unknown peer, offline peer, too large, short expiry, duplicate id', () => {
  const { s } = fundedState({ a: 1_000 });
  const { condition } = H.condition();
  const dest = H.peerAddress(CFG, H.PEER_B);
  const code = (rc) => H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).data.code;
  // balance 1000 + 10000 probe credit < 20000
  assert.equal(code(round(s, [{ peer: H.PEER_A, raw: H.prepareInput('x1', { amount: 20_000, destination: dest, expiresAt: T0 + 30_000, condition }) }])), 'T04');
  assert.equal(code(round(s, [{ peer: H.PEER_A, raw: H.prepareInput('x2', { amount: 10, destination: H.peerAddress(CFG, H.PEER_C), expiresAt: T0 + 30_000, condition }) }])), 'F02');
  assert.equal(code(round(s, [{ peer: H.PEER_A, raw: H.prepareInput('x3', { amount: 10, destination: 'g.elsewhere.bob', expiresAt: T0 + 30_000, condition }) }])), 'F02');
  assert.equal(code(round(s, [{ peer: H.PEER_A, raw: H.prepareInput('x4', { amount: 10, destination: dest, expiresAt: T0 + 30_000, condition }) }], { connected: [H.PEER_A] })), 'T01');
  const big = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('x5', { amount: '5000000000', destination: dest, expiresAt: T0 + 30_000, condition }) }]);
  const bigOut = H.decodeOut(H.outputsTo(big, H.PEER_A)[0]).data;
  assert.equal(bigOut.code, 'F08');
  assert.equal(bigOut.data.readBigUInt64BE(8), 1_000_000_000n);
  assert.equal(code(round(s, [{ peer: H.PEER_A, raw: H.prepareInput('x6', { amount: 10, destination: dest, expiresAt: T0 + 1_500, condition }) }])), 'R02');
  const ok = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('dup', { amount: 10, destination: dest, expiresAt: T0 + 30_000, condition }) }]);
  assert.equal(H.outputsTo(ok, H.PEER_B).length, 1);
  assert.equal(code(round(s, [{ peer: H.PEER_A, raw: H.prepareInput('dup', { amount: 10, destination: dest, expiresAt: T0 + 30_000, condition }) }])), 'F00');
  assert.equal(s.peers[H.PEER_A].balance, '990');
  assert.equal(s.peers[H.PEER_A].held, '10');
});

test('claims: monotonic, bounded by funding, signature-checked, bound to first presenter', () => {
  const s = initialState();
  const keys = H.channelKeys();
  const ch = 'C'.repeat(64);
  round(s, [], { facts: { channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 5_000_000 })], channelsComplete: true, masterBalance: '0', evrBalance: '0', ledgerIndex: 1 } });
  let rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 2_000_000, keys.privateKey) }]);
  assert.deepEqual(H.outputsTo(rc, H.PEER_A)[0].credited, '2000000');
  rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 1_500_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].ok, false, 'must exceed previous');
  rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 9_000_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].reason, 'claim exceeds channel funding');
  rc = round(s, [{ peer: H.PEER_B, raw: H.claimInput(ch, 3_000_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_B)[0].reason, 'channel is bound to another peer');
  const other = H.channelKeys();
  rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 3_000_000, other.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].reason, 'bad signature');
  rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 3_000_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].credited, '1000000');
  assert.equal(s.peers[H.PEER_A].balance, '3000000');
  assert.equal(s.channels[ch].lastClaimAmount, '3000000');
});

test('redemption intents: on threshold, and immediately when the owner starts closing', () => {
  const s = initialState();
  const keys = H.channelKeys();
  const ch = 'D'.repeat(64);
  const cfg = makeConfig({ masterAddress: 'rMaster', redeemThresholdDrops: '1000000' });
  const facts = (extra = {}) => ({ ledgerIndex: 5, masterBalance: '30000000', evrBalance: '30', channelsComplete: true, channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 10_000_000, ...extra })] });
  processRound(s, cfg, { timestamp: T0, lclSeqNo: 1, connected: new Set(), inputs: [], facts: facts() });
  let rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 2, connected: new Set(), inputs: [{ peer: H.PEER_A, raw: H.claimInput(ch, 500_000, keys.privateKey) }], facts: null });
  assert.equal(rc.intents.length, 0, 'below threshold');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 3, connected: new Set(), inputs: [{ peer: H.PEER_A, raw: H.claimInput(ch, 1_200_000, keys.privateKey) }], facts: null });
  assert.equal(rc.intents.length, 1);
  assert.equal(rc.intents[0].tx.TransactionType, 'PaymentChannelClaim');
  assert.equal(rc.intents[0].tx.Balance, '1200000');
  assert.equal(rc.intents[0].tx.PublicKey, keys.publicKey);
  assert.equal(rc.intents[0].tx.Flags, undefined, 'threshold redemption leaves the channel open');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'H1', resultCode: 'tesSUCCESS' }]);
  assert.equal(s.channels[ch].redeemPending.hash, 'H1');
  // Ledger catches up -> pending cleared; a further small claim + owner closing -> redeem now.
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 4, connected: new Set(), inputs: [{ peer: H.PEER_A, raw: H.claimInput(ch, 1_250_000, keys.privateKey) }], facts: facts({ balance: 1_200_000, expiration: T0 + 3600_000 }) });
  assert.equal(s.channels[ch].redeemPending.intentId, rc.intents[0].id);
  assert.equal(rc.intents[0].tx.Balance, '1250000');
  assert.equal(rc.intents[0].tx.Flags, 0x00020000, 'closing channel is redeemed with tfClose (destination closes at once)');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'H2', resultCode: 'tesSUCCESS' }]);
  // Fully redeemed but still open and still closing (e.g. the tfClose claim failed): close it bare.
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 5, connected: new Set(), inputs: [], facts: { ...facts({ balance: 1_250_000, expiration: T0 + 3600_000 }), failedTxs: [{ hash: 'H2', resultCode: 'tecUNFUNDED_PAYMENT' }] } });
  assert.equal(rc.intents.length, 1);
  assert.equal(rc.intents[0].kind, 'close');
  assert.equal(rc.intents[0].tx.Flags, 0x00020000);
  assert.equal(rc.intents[0].tx.Balance, undefined);
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'H3', resultCode: 'tesSUCCESS' }]);
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 6, connected: new Set(), inputs: [], facts: facts({ balance: 1_250_000, expiration: T0 + 3600_000 }) });
  assert.equal(rc.intents.length, 0, 'close already pending: not repeated');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 7, connected: new Set(), inputs: [], facts: { ...facts(), channels: [] } });
  assert.equal(s.channels[ch], undefined, 'channel gone from the ledger, gone from state');
});

test('payouts: threshold or withdraw, only from on-ledger funds, refund on failure', () => {
  const cfg = makeConfig({ masterAddress: 'rMaster', payoutThresholdDrops: '5000000', minPayoutDrops: '1000000', reserveDrops: '20000000' });
  const s = initialState();
  const facts = (masterBalance) => ({ ledgerIndex: 7, masterBalance, evrBalance: '30', channels: [], channelsComplete: true });
  processRound(s, cfg, { timestamp: T0, lclSeqNo: 1, connected: new Set(), inputs: [{ peer: H.PEER_B, raw: JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111', tag: 7 }) }], facts: facts('21000000') });
  s.peers[H.PEER_B].balance = '6000000';
  let rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 2, connected: new Set(), inputs: [], facts: null });
  assert.equal(rc.intents.length, 0, 'deferred: only 1 XAH above reserve on ledger');
  assert.equal(rc.log[0].includes('deferred'), true);
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 3, connected: new Set([H.PEER_B]), inputs: [], facts: facts('40000000') });
  assert.equal(rc.intents.length, 1);
  const tx = rc.intents[0].tx;
  assert.equal(tx.TransactionType, 'Payment');
  assert.equal(tx.Amount, '6000000');
  assert.equal(tx.DestinationTag, 7);
  assert.equal(s.peers[H.PEER_B].balance, '0');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: false, error: 'tecUNFUNDED' }]);
  assert.equal(s.peers[H.PEER_B].balance, '6000000', 'refunded');
  assert.deepEqual(s.payouts, {});
  const failed = H.outputsTo(rc, H.PEER_B).at(-1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retryAfterRounds, 20, 'a failed payout is not retried every round (fees are charged for rejected Payments)');
  // Still owed 6 XAH, still above the threshold: no new attempt until the backoff has passed.
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 4, connected: new Set([H.PEER_B]), inputs: [], facts: null });
  assert.equal(rc.intents.length, 0, 'backing off');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 23, connected: new Set([H.PEER_B]), inputs: [], facts: null });
  assert.equal(rc.intents.length, 1, 'retried after the backoff');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: false, error: 'tecUNFUNDED' }]);
  assert.equal(H.outputsTo(rc, H.PEER_B).at(-1).retryAfterRounds, 40, 'backoff doubles');
  // Re-sending the same address changes nothing; a new one (here a new tag) resets the backoff.
  // Withdraw below threshold but above minimum.
  s.peers[H.PEER_B].balance = '1500000';
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 24, connected: new Set([H.PEER_B]), inputs: [{ peer: H.PEER_B, raw: JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111', tag: 7 }) }, { peer: H.PEER_B, raw: JSON.stringify({ t: 'withdraw' }) }], facts: null });
  assert.equal(rc.intents.length, 0, 'same address: still backing off');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 25, connected: new Set([H.PEER_B]), inputs: [{ peer: H.PEER_B, raw: JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111', tag: 8 }) }], facts: null });
  assert.equal(rc.intents.length, 1);
  assert.equal(rc.intents[0].tx.DestinationTag, 8);
  assert.equal(rc.intents[0].tx.Memos[0].Memo.MemoData, Buffer.from(rc.intents[0].id).toString('hex').toUpperCase(), 'every transaction names its intent');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'H9', resultCode: 'tesSUCCESS' }]);
  assert.equal(s.payouts[rc.intents[0].id].status, 'submitted');
  assert.equal(H.outputsTo(rc, H.PEER_B).at(-1).status, 'submitted');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 26, connected: new Set([H.PEER_B]), inputs: [], facts: { ...facts('38500000'), validatedTxs: [{ hash: 'H9', resultCode: 'tesSUCCESS' }] } });
  assert.equal(H.outputsTo(rc, H.PEER_B)[0].status, 'validated');
  assert.deepEqual(s.payouts, {});
  assert.equal(s.peers[H.PEER_B].pendingPayout, null);
  assert.equal(s.peers[H.PEER_B].payoutFailures, 0);
});

test('treasury buys EVR from free equity only', () => {
  const cfg = makeConfig({ masterAddress: 'rMaster', evrReserve: '20', evrTopUpXahDrops: '5000000', reserveDrops: '20000000' });
  const s = initialState();
  s.peers[H.PEER_A] = { ...initialState().peers, balance: '10000000', held: '0', payoutAddress: null, payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, firstSeenLcl: 1, lastSeenLcl: 1 };
  let rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 1, connected: new Set(), inputs: [], facts: { ledgerIndex: 1, masterBalance: '34000000', evrBalance: '5', channels: [], channelsComplete: true } });
  assert.equal(rc.intents.length, 0, 'equity 4 XAH < 5 XAH top-up');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 2, connected: new Set(), inputs: [], facts: { ledgerIndex: 2, masterBalance: '36000000', evrBalance: '5', channels: [], channelsComplete: true } });
  assert.equal(rc.intents.length, 1);
  assert.equal(rc.intents[0].tx.TransactionType, 'OfferCreate');
  assert.equal(rc.intents[0].tx.TakerGets, '5000000');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'O1', resultCode: 'tesSUCCESS' }]);
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 3, connected: new Set(), inputs: [], facts: { ledgerIndex: 3, masterBalance: '31000000', evrBalance: '25', channels: [], channelsComplete: true, validatedTxs: [{ hash: 'O1', resultCode: 'tesSUCCESS' }] } });
  assert.equal(s.treasury.offerPending, null);
  assert.equal(rc.intents.length, 0);
});

test('read requests answer from state without mutating it', () => {
  const { s } = fundedState({ a: 123_456 });
  const before = stableStringify(s);
  const info = handleReadRequest(s, CFG, H.PEER_A, JSON.stringify({ t: 'info' }));
  assert.equal(info.ilpAddress, `${CFG.ilpAddress}.${H.PEER_A}`);
  const bal = handleReadRequest(s, CFG, H.PEER_A, JSON.stringify({ t: 'balance' }));
  assert.equal(bal.balance, '123456');
  assert.equal(handleReadRequest(s, CFG, H.PEER_A, 'garbage').t, 'err');
  assert.equal(stableStringify(s), before);
});

test('malformed inputs never throw and never change balances', () => {
  const { s } = fundedState({ a: 10 });
  const before = { ...s.peers[H.PEER_A] };
  const bad = ['', 'null', '{}', '{"t":"ilp"}', '{"t":"ilp","id":"x","p":"!!!"}', '{"t":"ilp","id":"x","p":"AAAA"}', '{"t":"claim","ch":"zz","amt":"1","sig":"00"}', '{"t":"settle_to","addr":"nope"}', '{"t":"withdraw"}', JSON.stringify({ t: 'ilp', id: 'y', p: Buffer.from([12, 0, 0]).toString('base64') })];
  const rc = round(s, bad.map((raw) => ({ peer: H.PEER_A, raw })));
  assert.equal(H.outputsTo(rc, H.PEER_A).length, bad.length);
  assert.equal(s.peers[H.PEER_A].balance, before.balance);
  assert.equal(s.peers[H.PEER_A].held, before.held);
});

test('funds the owner pushes on-ledger are credited once, never double-counted', () => {
  const s = initialState();
  const keys = H.channelKeys();
  const ch = 'E'.repeat(64);
  const facts = (balance) => ({ ledgerIndex: 1, masterBalance: '50000000', evrBalance: '30', channelsComplete: true, channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 10_000_000, balance })] });
  round(s, [], { facts: facts(0) });
  let rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 1_000_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].credited, '1000000');
  // Owner submits a PaymentChannelClaim for 4 XAH themselves; ledger balance jumps past our watermark.
  rc = round(s, [], { facts: facts(4_000_000) });
  const ack = H.outputsTo(rc, H.PEER_A)[0];
  assert.equal(ack.onLedger, true);
  assert.equal(ack.credited, '3000000');
  assert.equal(s.peers[H.PEER_A].balance, '4000000');
  assert.equal(s.channels[ch].lastClaimAmount, '4000000');
  // A later off-ledger claim must exceed the new watermark.
  rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 3_500_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].ok, false);
  rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 4_500_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].credited, '500000');
  assert.equal(rc.intents.length, 0, 'unredeemed 0.5 XAH is below threshold');
});

test('channels with a short settle delay are refused; peer cap and idle pruning', () => {
  const s = initialState();
  const keys = H.channelKeys();
  const ch = 'F'.repeat(64);
  const fact = { ...H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 10_000_000 }), settleDelay: 60 };
  round(s, [], { facts: { ledgerIndex: 1, masterBalance: '0', evrBalance: '0', channelsComplete: true, channels: [fact] } });
  let rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(ch, 1_000, keys.privateKey) }]);
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].reason, 'settle delay too short');

  const small = makeConfig({ masterAddress: 'rMaster', maxPeers: 2, idlePeerRounds: 10 });
  const s2 = initialState();
  const hello = (peer, lcl) => processRound(s2, small, { timestamp: T0, lclSeqNo: lcl, connected: new Set(), inputs: [{ peer, raw: JSON.stringify({ t: 'withdraw' }) }], facts: null });
  hello(H.PEER_A, 1); hello(H.PEER_B, 2);
  rc = hello(H.PEER_C, 3);
  assert.equal(H.outputsTo(rc, H.PEER_C)[0].reason, 'connector is full');
  assert.equal(Object.keys(s2.peers).length, 2);
  // After 100 rounds of silence both peers (nothing owed) are pruned and C can join.
  processRound(s2, small, { timestamp: T0, lclSeqNo: 100, connected: new Set(), inputs: [], facts: null });
  assert.equal(Object.keys(s2.peers).length, 0);
  rc = hello(H.PEER_C, 101);
  assert.equal(H.outputsTo(rc, H.PEER_C)[0].reason, 'set a payout address first (settle_to)');
});

test('last will: hosting about to lapse -> no new money in, every claim redeemed, everyone paid out to where the money belongs', () => {
  const { s, keysA, chA } = fundedState({ a: 1_000_000 });
  const all = [H.PEER_A, H.PEER_B, H.PEER_C];
  const lease = (deadlineMs) => ({ lease: { deadlineMs, quorum: 2, signers: 3, momentMs: 3600000 } });
  // Alice pays Bob 0.1 XAH; Bob (settle_to registered) now holds 0.099 XAH, Alice 0.9 XAH from her channel.
  const { fulfillment, condition } = H.condition();
  let rc = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('p1', { amount: 100_000, destination: H.peerAddress(CFG, H.PEER_B), expiresAt: T0 + 30_000, condition }) }], { connected: all });
  rc = round(s, [{ peer: H.PEER_B, raw: H.fulfillInput(H.outputsTo(rc, H.PEER_B)[0].id, fulfillment) }], { lcl: 4, connected: all });
  assert.equal(s.peers[H.PEER_B].balance, '99000');
  // Carol has a balance but neither a payout address nor a channel; Dave has dust.
  const blank = { held: '0', payoutAddress: null, payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, firstSeenLcl: 1, lastSeenLcl: 4 };
  s.peers[H.PEER_C] = { ...blank, balance: '500000' };
  s.peers[`ed${'d'.repeat(64)}`] = { ...blank, balance: '500', payoutAddress: 'rDavePayoutAddress111111111111111' };

  // Three hours of hosting left: business as usual.
  rc = round(s, [], { lcl: 5, connected: all, facts: lease(T0 + 10 + 3 * 3600_000) });
  assert.equal(s.lastWill, null);
  assert.equal(rc.intents.length, 0);
  assert.equal(handleReadRequest(s, CFG, H.PEER_A, JSON.stringify({ t: 'info' })).winding, false);
  assert.deepEqual(handleReadRequest(s, CFG, H.PEER_A, JSON.stringify({ t: 'balance' })).lastWillTo, { address: keysA.address, tag: null, source: 'channel' });

  // Twenty minutes left and not extended: the last will — but not in a cluster's first hundred
  // rounds, when short leases are normal and the Nomad loop has not had its first go.
  rc = round(s, [], { lcl: 6, connected: all, facts: lease(T0 + 10 + 20 * 60_000) });
  assert.equal(s.lastWill, null, 'grace period');
  s.rounds = 200;
  rc = round(s, [], { lcl: 6, connected: all, facts: lease(T0 + 10 + 20 * 60_000) });
  assert.deepEqual(s.lastWill, { sinceLcl: 6, sinceTs: T0 + 10, deadlineMs: T0 + 10 + 20 * 60_000 });
  assert.ok(rc.log.some((l) => l.startsWith('last will:')), rc.log.join('|'));
  const noticeA = H.outputsTo(rc, H.PEER_A).find((m) => m.t === 'last_will');
  assert.deepEqual(noticeA, { t: 'last_will', active: true, deadline: s.lastWill.deadlineMs, balance: '900000', payoutTo: keysA.address, payoutSource: 'channel' });
  assert.equal(H.outputsTo(rc, H.PEER_B).find((m) => m.t === 'last_will').payoutSource, 'settle_to');
  assert.ok(H.outputsTo(rc, H.PEER_C).find((m) => m.t === 'last_will').hint.includes('settle_to'));
  // Alice's 1 XAH claim was far below the 1000 XAH redeem threshold; it is redeemed now anyway, and
  // both known homes are paid: Alice to the account her channel came from, Bob to his address.
  const kinds = rc.intents.map((i) => `${i.kind}:${i.tx.Destination || i.tx.Channel}:${i.tx.Amount || i.tx.Balance}`).sort();
  assert.deepEqual(kinds, [`payout:${keysA.address}:900000`, 'payout:rBobPayoutAddress1111111111111111:99000', `redeem:${chA}:1000000`].sort());
  assert.equal(s.peers[H.PEER_A].balance, '0');
  assert.equal(s.peers[H.PEER_C].balance, '500000', 'nowhere to send it');
  assert.equal(s.peers[`ed${'d'.repeat(64)}`].balance, '500', 'dust is left alone');
  for (const i of rc.intents) rc.applyIntentResults([{ id: i.id, ok: true, hash: `H${i.id}`, resultCode: 'tesSUCCESS' }]);
  assert.equal(H.outputsTo(rc, H.PEER_B).find((m) => m.t === 'payout').lastWill, true);
  assert.equal(handleReadRequest(s, CFG, H.PEER_A, JSON.stringify({ t: 'info' })).winding, true);

  // While winding down: no Prepares, no claims; settle_to still works and is honoured next round.
  rc = round(s, [
    { peer: H.PEER_A, raw: H.prepareInput('p2', { amount: 10, destination: H.peerAddress(CFG, H.PEER_B), expiresAt: T0 + 30_000, condition }) },
    { peer: H.PEER_A, raw: H.claimInput(chA, 1_500_000, keysA.privateKey) },
    { peer: H.PEER_C, raw: JSON.stringify({ t: 'settle_to', addr: 'rCarrPayoutAddress1111111111111111' }) },
  ], { lcl: 7, connected: all });
  const rej = H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]);
  assert.equal(rej.data.code, 'F02');
  assert.match(rej.data.message, /winding down/);
  assert.equal(H.outputsTo(rc, H.PEER_A)[1].reason, 'connector is winding down');
  assert.equal(rc.intents.length, 1);
  assert.equal(rc.intents[0].tx.Destination, 'rCarrPayoutAddress1111111111111111');
  assert.equal(rc.intents[0].tx.Amount, '500000');
  assert.equal(s.payouts[rc.intents[0].id].lastWill, true);
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HC', resultCode: 'tesSUCCESS' }]);

  // Nothing new is planned on the following rounds (no balances left, redemption pending).
  rc = round(s, [], { lcl: 8, connected: all });
  assert.equal(rc.intents.length, 0);

  // The hosting gets extended after all (four more hours): back to normal, claims accepted again.
  rc = round(s, [], { lcl: 9, connected: all, facts: lease(T0 + 10 + 4 * 3600_000) });
  assert.equal(s.lastWill, null);
  assert.deepEqual(H.outputsTo(rc, H.PEER_A)[0], { t: 'last_will', active: false, deadline: T0 + 10 + 4 * 3600_000 });
  rc = round(s, [{ peer: H.PEER_A, raw: H.claimInput(chA, 1_500_000, keysA.privateKey) }], { lcl: 10, connected: all });
  assert.equal(H.outputsTo(rc, H.PEER_A)[0].credited, '500000');
  // An unknown lease (bridge could not tell) never changes the wind-down state.
  rc = round(s, [], { lcl: 11, connected: all, facts: { lease: null } });
  assert.equal(s.lastWill, null);
  assert.equal(s.treasury.lease.deadlineMs, T0 + 10 + 4 * 3600_000);
});

test('last will details: intents capped per round, only the ledger reserve kept, channel owner remembered after the channel closed', () => {
  const cfg = makeConfig({ masterAddress: 'rMaster', reserveDrops: '20000000', lastWillReserveDrops: '3000000', redeemThresholdDrops: '1000000000' });
  const s = initialState();
  s.rounds = 500;
  const keys = H.channelKeys();
  const ch = 'B'.repeat(64);
  const facts = (extra = {}) => ({ ledgerIndex: 50, masterBalance: '22000000', evrBalance: '1', channelsComplete: true, channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 5_000_000 })], ...extra });
  processRound(s, cfg, { timestamp: T0, lclSeqNo: 1, connected: new Set(), inputs: [], facts: facts() });
  // Alice funds 1 XAH from her channel; six other peers hold 0.1 XAH each with payout addresses.
  processRound(s, cfg, { timestamp: T0, lclSeqNo: 2, connected: new Set(), inputs: [{ peer: H.PEER_A, raw: H.claimInput(ch, 1_000_000, keys.privateKey) }], facts: null });
  assert.equal(s.peers[H.PEER_A].channelOwner, keys.address, 'the funding account is remembered when the channel is bound');
  const blank = { held: '0', payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, firstSeenLcl: 1, lastSeenLcl: 2 };
  for (let i = 0; i < 6; i++) s.peers[`ed${String(i).repeat(64)}`] = { ...blank, balance: '100000', payoutAddress: `rPeer${i}PayoutAddress11111111111111111`.slice(0, 33) };
  // The channel is redeemed and closed by its owner before the wind-down: Alice's channel record goes away ...
  let rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 3, connected: new Set(), inputs: [], facts: facts({ channels: [] }) });
  assert.equal(s.channels[ch], undefined);
  assert.deepEqual(handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'balance' })).lastWillTo, { address: keys.address, tag: null, source: 'channel' }, '... but her money still knows its way home');
  // Wind-down. On the ledger: 22 XAH; the 20 XAH operating reserve would leave 2 XAH for 1.6 XAH of
  // balances — enough — but with the 3 XAH ledger reserve there is 19. Seven payouts are due; only
  // four intents fit in a round, the rest follow in the next one, in the same order on every node.
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 4, connected: new Set(), inputs: [], facts: facts({ channels: [], lease: { deadlineMs: T0 + 10 * 60_000, quorum: 2, signers: 3, momentMs: 3600000 } }) });
  assert.ok(s.lastWill);
  assert.equal(rc.intents.length, 4, 'capped');
  assert.deepEqual(rc.intents.map((i) => i.peer), ['ed0', 'ed1', 'ed2', 'ed3'].map((k) => `ed${k[2].repeat(64)}`), 'peers in key order');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 5, connected: new Set(), inputs: [], facts: null });
  assert.equal(rc.intents.length, 3, 'the rest');
  assert.equal(rc.intents[2].tx.Destination, keys.address, "Alice's, to the account behind her closed channel");
  assert.equal(Object.keys(s.payouts).length, 7);
  assert.ok(Object.values(s.payouts).every((p) => p.lastWill && p.status === 'planned' && p.plannedLedger === 50));

  // A round died after submitting two of them and before recording it. The bridge finds one on
  // the ledger by its memo (validated), cannot find the other after its ledger window: refunded.
  const [found, lost] = Object.keys(s.payouts).slice(0, 2);
  const lostPeerKey = s.payouts[lost].peer;
  assert.equal(s.payouts[found].destination, s.peers[s.payouts[found].peer].payoutAddress, 'the record knows where it was going');
  rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 6, connected: new Set([lostPeerKey]), inputs: [], facts: { ...facts({ channels: [], masterBalance: '21900000', ledgerIndex: 120 }), reconciled: [{ id: found, hash: 'HF', resultCode: 'tesSUCCESS' }, { id: lost, lost: true }] } });
  assert.equal(s.payouts[found], undefined, 'recovered and settled');
  assert.equal(s.payouts[lost], undefined);
  const lostPeer = s.peers[lostPeerKey];
  assert.ok(!lostPeer.payoutFailures, 'a submission that never happened is not held against the address');
  assert.deepEqual(H.outputsTo(rc, lostPeerKey).find((m) => m.t === 'payout'), { t: 'payout', status: 'failed', amt: '100000', reason: 'submission lost', retryAfterRounds: 0, lastWill: true });
  assert.ok(rc.log.some((l) => l.includes('recovered from the ledger')) && rc.log.some((l) => l.includes('never submitted')));
  // ... refunded and, the wind-down still on, planned again in the same round under a new id.
  assert.ok(rc.intents.some((i) => i.peer === lostPeerKey && i.id !== lost), 'replanned');
  assert.equal(lostPeer.balance, '0');
  assert.ok(lostPeer.pendingPayout && lostPeer.pendingPayout !== lost);
});

test('lease renewals: most urgent node first, one per round, per-node backoff, nomad-pending and maxed nodes left alone', () => {
  const cfg = makeConfig({ masterAddress: 'rMaster', leaseExtendAheadMoments: 2, leaseExtendMoments: 24, evrReserve: '0' });
  const s = initialState();
  const M = 3600_000;
  const node = (id, hoursLeft, extra = {}) => ({ id, expiresAt: T0 + hoursLeft * M, signer: true, nomadPending: false, maxReached: false, ...extra });
  const facts = (nodes) => ({ ledgerIndex: 1, masterBalance: '50000000', evrBalance: '5', channels: [], channelsComplete: true, lease: { deadlineMs: T0 + 10 * M, quorum: 2, signers: 3, momentMs: M, nodes } });
  const run = (lcl, nodes, results) => {
    const rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: lcl, connected: new Set(), inputs: [], facts: nodes ? facts(nodes) : null });
    if (results) rc.applyIntentResults(results(rc));
    return rc;
  };
  // Five nodes: B (1 h) and A (1.5 h) are due, C (5 h) is not, D is being brought up by everpocket, E is at its maximum.
  const nodes = [node('edA', 1.5), node('edB', 1), node('edC', 5), node('edD', 0.5, { nomadPending: true }), node('edE', 0.5, { maxReached: true })];
  let rc = run(1, nodes);
  assert.equal(rc.intents.length, 1, 'one renewal per round');
  assert.deepEqual(rc.intents[0], { id: rc.intents[0].id, kind: 'extend', node: 'edB', moments: 24 }, 'the most urgent renewable node');
  assert.equal(s.leases.edB.pending, rc.intents[0].id);
  // Its host will not take the payment: B backs off, A gets its turn next round.
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: false, resultCode: 'tecHOOK_REJECTED' }]);
  assert.deepEqual([s.leases.edB.pending, s.leases.edB.attempts, s.leases.edB.backoffUntilLcl], [null, 1, 1 + 20]);
  rc = run(2, nodes);
  assert.equal(rc.intents[0].node, 'edA');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HA' }]);
  assert.deepEqual([s.leases.edA.attempts, s.leases.edA.extendedLcl, s.leases.edA.lastHash], [0, 2, 'HA']);
  // A's renewal shows in the next fact; B is backing off; nothing else is due.
  rc = run(3, [node('edA', 25.5), ...nodes.slice(1)]);
  assert.equal(rc.intents.length, 0);
  // B is tried again after its backoff, fails again, backs off twice as long; then succeeds and resets.
  rc = run(21, [node('edA', 25.5), ...nodes.slice(1)]);
  assert.equal(rc.intents.length, 1);
  assert.equal(rc.intents[0].node, 'edB');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: false, error: 'Host is not active.' }]);
  assert.deepEqual([s.leases.edB.attempts, s.leases.edB.backoffUntilLcl], [2, 21 + 40]);
  rc = run(61, [node('edA', 25.5), ...nodes.slice(1)]);
  assert.equal(rc.intents[0].node, 'edB');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HB' }]);
  assert.deepEqual([s.leases.edB.attempts, s.leases.edB.backoffUntilLcl, s.leases.edB.extendedLcl], [0, 0, 61]);
  // A node that leaves the cluster takes its bookkeeping with it; renewals can be switched off.
  rc = run(62, [node('edA', 25.5), node('edB', 25)]);
  assert.deepEqual(Object.keys(s.leases).sort(), ['edA', 'edB']);

  // A renewal whose round died before reporting back (still "pending" two rounds later) is
  // written off with a backoff and tried again — never left pending for good.
  rc = run(100, [node('edA', 1)]);
  assert.equal(rc.intents.length, 1);
  assert.ok(s.leases.edA.pending);
  rc = run(101, [node('edA', 1)]);
  assert.equal(rc.intents.length, 0, 'the same round would have reported; one round later is too soon to tell');
  rc = run(102, [node('edA', 1)]);
  assert.deepEqual([s.leases.edA.pending, s.leases.edA.attempts, s.leases.edA.backoffUntilLcl], [null, 1, 122]);
  assert.ok(rc.log.some((l) => l.includes('never reported back')));
  // After a success the fact lags the ledger by an observation: the node is not renewed again
  // while the fact still shows the expiry it was renewed against — unless that goes on for 100 rounds.
  rc = run(122, [node('edA', 1)]);
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HA2' }]);
  rc = run(123, [node('edA', 1)]);
  assert.equal(rc.intents.length, 0, 'fact not caught up yet');
  rc = run(125, [node('edA', 25)]);
  assert.equal(rc.intents.length, 0, 'caught up: not due');
  rc = run(200, [node('edA', 1)]);
  assert.equal(rc.intents.length, 0, 'due again, but renewed 78 rounds ago and the fact has not moved: wait');
  rc = run(223, [node('edA', 1)]);
  assert.equal(rc.intents.length, 1, 'still not moved after 100 rounds: buy again rather than let it lapse');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HA3' }]);
  // The amount bought respects a node's maximum life and the EVR on hand (evrBalance 5, then
  // 1 EVR spent since the last observation reported it).
  rc = run(300, [node('edM', 1, { life: 20, maxLife: 24 })]);
  assert.equal(rc.intents[0].moments, 4, 'up to the maximum');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HM' }]);
  const priced = [node('edP', 1, { leaseAmount: 2 }), node('edR', 1, { leaseAmount: 2 }), node('edQ', 1.2, { leaseAmount: 0.5 })];
  rc = run(301, priced);
  assert.deepEqual([rc.intents[0].node, rc.intents[0].moments], ['edP', 2], 'floor(5 EVR / 2 per moment)');
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HP' }]);
  assert.equal(s.treasury.evrSpentSinceFact, 4);
  rc = run(302, null); // no observation this round: the spent EVR is remembered
  assert.deepEqual([rc.intents[0].node, rc.intents[0].moments], ['edQ', 2], 'R cannot be afforded; the 1 EVR left buys Q two half-EVR moments');
  assert.ok(rc.log.some((l) => l.includes('cannot afford a moment for edR')));
  rc.applyIntentResults([{ id: rc.intents[0].id, ok: true, hash: 'HQ' }]);
  rc = run(303, null);
  assert.equal(rc.intents.length, 0, 'nothing left to pay with');
  rc = run(304, priced); // a fresh observation resets the spent counter
  assert.equal(s.treasury.evrSpentSinceFact, 0);
  assert.deepEqual([rc.intents[0].node, rc.intents[0].moments], ['edR', 2]);
  const off = makeConfig({ masterAddress: 'rMaster', leaseExtendAheadMoments: 0, evrReserve: '0' });
  rc = processRound(s, off, { timestamp: T0, lclSeqNo: 63, connected: new Set(), inputs: [], facts: facts([node('edA', 0.5)]) });
  assert.equal(rc.intents.length, 0);
  assert.deepEqual(handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' })).leases, s.leases);
});

test('a packet whose next hop disconnects is rejected T01 and refunded, unless it was fulfilled that round', () => {
  const { s } = fundedState({ a: 1_000_000 });
  const dest = H.peerAddress(CFG, H.PEER_B);
  const c1 = H.condition();
  let rc = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('d1', { amount: 1_000, destination: dest, expiresAt: T0 + 30_000, condition: c1.condition }) }]);
  const outId = H.outputsTo(rc, H.PEER_B)[0].id;
  // Bob gone next round: refund.
  rc = round(s, [], { lcl: 4, connected: [H.PEER_A] });
  const rej = H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]);
  assert.equal(rej.data.code, 'T01');
  assert.equal(s.peers[H.PEER_A].balance, '1000000');
  assert.deepEqual(s.pending, {});
  // Fulfill arriving in the very round Bob drops out still counts.
  const c2 = H.condition();
  rc = round(s, [{ peer: H.PEER_A, raw: H.prepareInput('d2', { amount: 1_000, destination: dest, expiresAt: T0 + 30_000, condition: c2.condition }) }], { lcl: 5 });
  const outId2 = H.outputsTo(rc, H.PEER_B)[0].id;
  rc = round(s, [{ peer: H.PEER_B, raw: H.fulfillInput(outId2, c2.fulfillment) }], { lcl: 6, connected: [H.PEER_A] });
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_A)[0]).type, 13);
  assert.equal(s.peers[H.PEER_B].balance, '990');
  assert.equal(String(outId).startsWith('n'), true);
});

test('succession: only the steward names an heir; notice, then every balance handed over, the treasury follows, renewals stop', () => {
  const STEWARD = `ed${'5'.repeat(64)}`;
  const HEIR = 'rHeirAccount1111111111111111111111';
  const cfg = makeConfig({ masterAddress: 'rMaster', stewardKey: STEWARD, successionNoticeSec: 3600, reserveDrops: '20000000', lastWillReserveDrops: '3000000', redeemThresholdDrops: '1000000000', baseFeeDrops: '600', leaseExtendAheadMoments: 2, leaseExtendMoments: 24, evrReserve: '0' });
  const s = initialState();
  s.rounds = 500;
  const M = 3600_000;
  const keys = H.channelKeys();
  const ch = 'C'.repeat(64);
  const nodes = [{ id: 'edN1', expiresAt: T0 + 30 * M, signer: true, nomadPending: false, maxReached: false, leaseAmount: 0.000001, life: 26, maxLife: 0 }];
  const facts = (extra = {}) => ({ ledgerIndex: 50, masterBalance: '30000000', evrBalance: '0.9999', channelsComplete: true, channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 5_000_000 })], lease: { deadlineMs: T0 + 30 * M, quorum: 2, signers: 3, momentMs: M, nodes }, ...extra });
  const run = (lcl, ts, inputs = [], f = null, connected = [H.PEER_A, H.PEER_B, STEWARD]) => processRound(s, cfg, { timestamp: ts, lclSeqNo: lcl, connected: new Set(connected), inputs, facts: f });
  run(1, T0, [], facts());
  // Alice funds 1 XAH; Bob has 0.5 XAH and a payout address; Carol 0.2 XAH and nothing else.
  run(2, T0, [{ peer: H.PEER_A, raw: H.claimInput(ch, 1_000_000, keys.privateKey) }, { peer: H.PEER_B, raw: JSON.stringify({ t: 'settle_to', addr: 'rBobPayoutAddress1111111111111111' }) }]);
  const CAROL = `ed${'7'.repeat(64)}`;
  s.peers[H.PEER_B].balance = '500000';
  s.peers[CAROL] = { ...s.peers[H.PEER_B], balance: '200000', payoutAddress: null, payoutTag: null, channelOwner: undefined };
  const heir = { t: 'succeed', addr: HEIR, nodes: [{ domain: 'heir.example.org', userPort: 26203, contractId: 'abc-123' }], build: 'ab'.repeat(32), noticeSec: 60 };

  // Not the steward: refused. No steward configured: refused.
  let rc = run(3, T0, [{ peer: H.PEER_A, raw: JSON.stringify(heir) }]);
  assert.deepEqual(H.outputsTo(rc, H.PEER_A)[0], { t: 'err', reason: 'not the steward' });
  assert.equal(s.succession, null);
  const noSteward = processRound(initialState(), makeConfig({ masterAddress: 'rMaster' }), { timestamp: T0, lclSeqNo: 1, connected: new Set([STEWARD]), inputs: [{ peer: STEWARD, raw: JSON.stringify(heir) }], facts: null });
  assert.match(H.outputsTo(noSteward, STEWARD)[0].reason, /no steward/);

  // The steward names the heir with a 60 s notice: the configured hour wins. Everyone connected hears.
  rc = run(4, T0, [{ peer: STEWARD, raw: JSON.stringify(heir) }]);
  assert.equal(s.succession.phase, 'announced');
  assert.equal(s.succession.deadlineTs, T0 + 3600_000, 'notice clamped up to the configured minimum');
  assert.deepEqual(H.outputsTo(rc, H.PEER_A)[0], { t: 'successor', phase: 'announced', addr: HEIR, nodes: heir.nodes, build: heir.build, deadline: T0 + 3600_000, announced: T0 });
  assert.equal(H.outputsTo(rc, STEWARD).find((m) => m.t === 'ack').of, 'succeed');
  const info = handleReadRequest(s, cfg, H.PEER_A, JSON.stringify({ t: 'info' }));
  assert.equal(info.successor.address, HEIR);
  assert.equal(info.successor.phase, 'announced');
  assert.equal(info.stewardKey, STEWARD);
  // Normal operation during the notice: a payment still routes; a withdrawal is paid to the peer.
  const { fulfillment, condition } = H.condition();
  rc = run(5, T0 + 1000, [{ peer: H.PEER_A, raw: H.prepareInput('p1', { amount: 100_000, destination: `${H.peerAddress(cfg, H.PEER_B)}.x`, expiresAt: T0 + 60_000, condition }) }]);
  assert.equal(H.decodeOut(H.outputsTo(rc, H.PEER_B)[0]).type, 12, 'still routing');
  rc = run(6, T0 + 2000, [{ peer: H.PEER_B, raw: H.fulfillInput(rc.outputs.find((o) => o.peer === H.PEER_B).msg.id, fulfillment) }]);
  assert.equal(s.peers[H.PEER_B].balance, '599900');
  // The steward can take the name back and give it again while the notice runs.
  rc = run(7, T0 + 3000, [{ peer: STEWARD, raw: JSON.stringify({ t: 'succeed', cancel: true }) }]);
  assert.equal(s.succession, null);
  assert.deepEqual(H.outputsTo(rc, H.PEER_A)[0], { t: 'successor', phase: 'none' });
  run(8, T0 + 4000, [{ peer: STEWARD, raw: JSON.stringify(heir) }]);
  assert.equal(s.succession.deadlineTs, T0 + 4000 + 3600_000);

  // Bob asks to withdraw just before the deadline; the deadline passes: hand-over. New packets
  // and claims are refused, the channel (1 XAH claimed, nothing redeemed) is redeemed whatever
  // the threshold, Bob is paid to his own address as he asked, Alice and Carol go to the heir.
  run(9, T0 + 5000, [{ peer: H.PEER_B, raw: JSON.stringify({ t: 'withdraw' }) }]);
  const tDue = T0 + 4000 + 3600_000;
  rc = run(10, tDue, [{ peer: H.PEER_A, raw: H.prepareInput('p2', { amount: 1000, destination: `${H.peerAddress(cfg, H.PEER_B)}.x`, expiresAt: tDue + 60_000, condition }) }, { peer: H.PEER_A, raw: H.claimInput(ch, 1_500_000, keys.privateKey) }], facts({ masterBalance: '30000000' }));
  assert.equal(s.succession.phase, 'handing-over');
  assert.equal(s.succession.reason, 'notice served');
  const outsA = H.outputsTo(rc, H.PEER_A);
  assert.equal(outsA.find((m) => m.t === 'successor').phase, 'handing-over');
  assert.match(H.decodeOut(outsA.find((m) => m.t === 'ilp')).data.message, /handed over to its successor at rHeir/);
  assert.equal(outsA.find((m) => m.t === 'claim_ack').ok, false);
  const redeem = rc.intents.find((i) => i.kind === 'redeem');
  assert.ok(redeem && redeem.tx.Balance === '1000000', 'claim redeemed regardless of threshold');
  const payouts = rc.intents.filter((i) => i.kind === 'payout');
  const toBob = payouts.find((i) => i.peer === H.PEER_B);
  assert.equal(toBob.tx.Destination, 'rBobPayoutAddress1111111111111111', 'a withdrawal with an address is honoured');
  assert.equal(toBob.tx.Amount, '599900');
  assert.equal(toBob.tx.Memos.length, 1);
  const toHeir = payouts.filter((i) => i.tx.Destination === HEIR);
  assert.deepEqual(toHeir.map((i) => [i.peer, i.tx.Amount]).sort(), [[H.PEER_A, '900000'], [CAROL, '200000']].sort());
  for (const i of toHeir) {
    assert.equal(i.tx.Memos.length, 2);
    assert.equal(Buffer.from(i.tx.Memos[1].Memo.MemoData, 'hex').toString(), i.peer, 'the payment carries the peer key the heir credits');
    assert.equal(s.payouts[i.id].inherit, true);
  }
  assert.ok(rc.intents.every((i) => i.kind !== 'bequest'), 'the treasury waits for the peers');
  assert.equal(s.peers[H.PEER_A].balance, '0');

  // Payouts submitted and validated, the redemption too: the treasury follows — EVR first, then
  // the XAH down to the ledger reserve less two fees — and the hand-over is done.
  rc.applyIntentResults(rc.intents.map((i) => ({ id: i.id, ok: true, hash: `H${i.id}` })));
  assert.deepEqual(H.outputsTo(rc, H.PEER_A).filter((m) => m.t === 'payout').map((m) => [m.status, m.inherit, m.to]), [['submitted', true, HEIR]]);
  rc = run(11, tDue + 3000, [], facts({ masterBalance: '31000000', validatedTxs: rc.intents.map((i) => ({ hash: `H${i.id}`, resultCode: 'tesSUCCESS' })), channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 5_000_000, balance: 1_000_000 })] }));
  assert.equal(Object.values(s.payouts).filter((p) => !p.bequest).length, 0, 'peers settled');
  const evrBequest = rc.intents.find((i) => i.kind === 'bequest');
  assert.ok(evrBequest, 'EVR bequest planned');
  assert.deepEqual(evrBequest.tx.Amount, { currency: 'EVR', issuer: cfg.evrIssuer, value: '0.999897' }, 'all the EVR but three moments of every node (leaseExtendAheadMoments + 1)');
  assert.equal(rc.intents.length, 1, 'the XAH waits for the EVR');
  rc.applyIntentResults([{ id: evrBequest.id, ok: true, hash: 'HEVR' }]);
  rc = run(12, tDue + 6000, [], facts({ masterBalance: '31000000', evrBalance: '0', validatedTxs: [{ hash: 'HEVR', resultCode: 'tesSUCCESS' }], channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 5_000_000, balance: 1_000_000 })] }));
  const xahBequest = rc.intents.find((i) => i.kind === 'bequest');
  assert.ok(xahBequest, 'XAH bequest planned once the EVR is through');
  assert.equal(xahBequest.tx.Amount, String(31_000_000 - 3_000_000 - 600 * 5), 'down to the ledger reserve less the real fee: base x (3 signers + 2)');
  assert.equal(Buffer.from(xahBequest.tx.Memos[1].Memo.MemoType, 'hex').toString(), 'everlink/bequest');
  assert.equal(s.succession.phase, 'handing-over', 'not done while the XAH is on its way');
  // The ledger rejects it once: backoff, then again.
  rc.applyIntentResults([{ id: xahBequest.id, ok: false, resultCode: 'tecUNFUNDED_PAYMENT' }]);
  assert.equal(s.succession.bequest.xah.status, 'failed');
  assert.equal(s.succession.bequest.xah.attempts, 1);
  rc = run(13, tDue + 9000, [], null);
  assert.equal(rc.intents.length, 0, 'waiting out the backoff');
  rc = run(13 + 20, tDue + 12000, [], facts({ masterBalance: '31000000', evrBalance: '0', channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 5_000_000, balance: 1_000_000 })] }));
  const again = rc.intents.find((i) => i.kind === 'bequest');
  assert.ok(again, 'retried');
  assert.equal(again.tx.Amount, String(31_000_000 - 3_000_000 - 600 * 5 - 100_000), 'a little less each time the ledger says no');
  rc.applyIntentResults([{ id: again.id, ok: true, hash: 'HXAH' }]);
  rc = run(34, tDue + 15000, [], facts({ masterBalance: '3000000', evrBalance: '0.000003', validatedTxs: [{ hash: 'HXAH', resultCode: 'tesSUCCESS' }], channels: [H.channelFact(ch, { account: keys.address, publicKey: keys.publicKey, amount: 5_000_000, balance: 1_000_000 })] }));
  const evrRest = rc.intents.find((i) => i.kind === 'bequest');
  assert.deepEqual(evrRest && evrRest.tx.Amount, { currency: 'EVR', issuer: cfg.evrIssuer, value: '0.000003' }, 'the EVR held back follows once the XAH is through');
  assert.equal(s.succession.phase, 'handing-over');
  rc.applyIntentResults([{ id: evrRest.id, ok: true, hash: 'HEVR2' }]);
  rc = run(35, tDue + 16000, [], facts({ masterBalance: '3000000', evrBalance: '0', validatedTxs: [{ hash: 'HEVR2', resultCode: 'tesSUCCESS' }], channels: [] }));
  assert.equal(s.succession.phase, 'done');
  assert.equal(H.outputsTo(rc, H.PEER_A).find((m) => m.t === 'successor').phase, 'done');
  // Nothing is renewed any more, whatever the leases say; the last will stays quiet too.
  nodes[0].expiresAt = tDue + 60 * 60_000;
  // (the ledger insisted on keeping a little more than the configured reserve: 3.1 XAH stay)
  rc = run(36, tDue + 18000, [], facts({ masterBalance: '3100000', evrBalance: '0', lease: { deadlineMs: tDue + 60 * 60_000, quorum: 2, signers: 3, momentMs: M, nodes }, channels: [] }));
  assert.equal(rc.intents.length, 0, 'no renewal, no wind-down payouts: everything is with the heir');
  assert.equal(s.lastWill, null);
  assert.match(H.outputsTo(run(37, tDue + 19000, [{ peer: STEWARD, raw: JSON.stringify(heir) }]), STEWARD)[0].reason, /too late: 5 payment\(s\) have reached the heir/);
  run(38, tDue + 19500, [], facts({ ledgerIndex: 60, masterBalance: '3100000', evrBalance: '0', channels: [] }));
  assert.equal(s.succession.phase, 'done', 'a residual the ledger kept is not handed over again and again');
  assert.equal(s.succession.settledBalance, '3100000');
  // Money that turns up afterwards (a channel pushed on-ledger, say) is handed over as well.
  s.peers[CAROL].balance = '50000';
  rc = run(39, tDue + 20000, [], facts({ ledgerIndex: 61, masterBalance: '3150000', evrBalance: '0', channels: [] }));
  assert.equal(s.succession.phase, 'handing-over');
  assert.equal(s.succession.reentries, 1);
  assert.equal(s.succession.reason, 'notice served', 'the original reason stands');
  assert.equal(rc.intents.find((i) => i.kind === 'payout').tx.Destination, HEIR);
});

test('succession: the last will keeps its promise to peers with a home; a refusing heir, a failed withdrawal and a withdrawn hand-over', () => {
  const STEWARD = `ed${'5'.repeat(64)}`;
  const HEIR = 'rHeirAccount1111111111111111111111';
  const M = 3600_000;
  const cfg = makeConfig({ masterAddress: 'rMaster', stewardKey: STEWARD, successionNoticeSec: 60, lastWillGraceRounds: 0, lastWillReserveDrops: '3000000', redeemThresholdDrops: '1000000000', evrReserve: '100', evrTopUpXahDrops: '1000000' });
  const blank = { held: '0', payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, firstSeenLcl: 1, lastSeenLcl: 1 };
  const fresh = () => { const s = initialState(); s.peers[H.PEER_A] = { ...blank, balance: '400000', payoutAddress: 'rAicePayoutAddress11111111111111111'.slice(0, 33) }; s.peers[H.PEER_B] = { ...blank, balance: '300000', payoutAddress: null }; return s; };
  const facts = (deadlineMs, extra = {}) => ({ ledgerIndex: 5, masterBalance: '50000000', evrBalance: '1', channels: [], channelsComplete: true, lease: { deadlineMs, quorum: 2, signers: 3, momentMs: M, nodes: [] }, ...extra });
  const name = { t: 'succeed', addr: HEIR, nodes: [{ domain: 'heir.example.org', userPort: 26203 }] };
  const go = (s, lcl, ts, inputs, f) => processRound(s, cfg, { timestamp: ts, lclSeqNo: lcl, connected: new Set([H.PEER_A, H.PEER_B, STEWARD]), inputs, facts: f });

  // 1. No naming once the last will runs: the notice must have been given while all was well.
  let s = fresh();
  let rc = go(s, 1, T0, [], facts(T0 + 20 * 60_000));
  assert.ok(s.lastWill);
  rc = go(s, 2, T0 + 1000, [{ peer: STEWARD, raw: JSON.stringify(name) }], null);
  assert.match(H.outputsTo(rc, STEWARD)[0].reason, /last will is running/);
  assert.equal(s.succession, null);

  // 2. Heir named while all is well; the hosting lapses before the notice is served: Alice,
  //    who has a payout address, is paid there as the last will promised; only homeless Bob
  //    goes to the heir. No EVR top-up is planned for a cluster that is handing over.
  s = fresh();
  go(s, 1, T0, [{ peer: STEWARD, raw: JSON.stringify(name) }], facts(T0 + 30 * M));
  rc = go(s, 2, T0 + 1000, [], facts(T0 + 20 * 60_000));
  assert.equal(s.succession.phase, 'handing-over');
  assert.equal(s.succession.reason, 'last will');
  let byPeer = Object.fromEntries(rc.intents.filter((i) => i.kind === 'payout').map((i) => [i.peer, i.tx]));
  assert.equal(byPeer[H.PEER_A].Destination, s.peers[H.PEER_A].payoutAddress);
  assert.equal(byPeer[H.PEER_B], undefined, 'homeless Bob is given time to name an address first');
  assert.ok(!rc.intents.some((i) => i.kind === 'evr-topup'), 'no buying while handing over');
  const notice = H.outputsTo(rc, H.PEER_B).find((m) => m.t === 'last_will');
  assert.equal(notice.heir, HEIR);
  assert.match(notice.hint, /goes to the heir/);
  rc.applyIntentResults(rc.intents.map((i) => ({ id: i.id, ok: true, hash: `H${i.id}` })));
  rc = go(s, 102, T0 + 400_000, [], null);
  byPeer = Object.fromEntries(rc.intents.filter((i) => i.kind === 'payout').map((i) => [i.peer, i.tx]));
  assert.equal(byPeer[H.PEER_B].Destination, HEIR, 'then to the heir');

  // 3. The notice is served; the heir refuses Alice's balance three times over: from then on
  //    her own address is tried. Bob has none and keeps waiting on the heir, with backoff.
  s = fresh();
  go(s, 1, T0, [{ peer: STEWARD, raw: JSON.stringify(name) }], facts(T0 + 30 * M));
  let lcl = 2; let ts = T0 + 61_000;
  for (let attempt = 1; attempt <= 3; attempt++) {
    rc = go(s, lcl, ts, [], null);
    const a = rc.intents.find((i) => i.peer === H.PEER_A);
    assert.equal(a.tx.Destination, HEIR, `attempt ${attempt} goes to the heir`);
    rc.applyIntentResults(rc.intents.map((i) => ({ id: i.id, ok: false, resultCode: 'tecDST_TAG_NEEDED' })));
    assert.equal(s.peers[H.PEER_A].balance, '400000', 'refunded');
    lcl += s.peers[H.PEER_A].payoutBackoffUntilLcl - lcl + 1; ts += 1000;
  }
  rc = go(s, lcl, ts, [], null);
  assert.equal(rc.intents.find((i) => i.peer === H.PEER_A).tx.Destination, s.peers[H.PEER_A].payoutAddress, 'after three refusals, home');
  assert.equal(rc.intents.find((i) => i.peer === H.PEER_B).tx.Destination, HEIR, 'Bob has nowhere else');
  assert.equal(s.succession.delivered, 0);
  const planned = rc.intents;

  // 4. Nothing has reached that heir: the steward can still take the name back — but not while
  //    a payment to it is in flight; once the heir has refused again, yes. The cluster goes back
  //    to normal: balances refunded, backoffs forgotten, packets accepted again.
  rc = go(s, lcl + 1, ts + 1000, [{ peer: STEWARD, raw: JSON.stringify({ t: 'succeed', cancel: true }) }], null);
  assert.match(H.outputsTo(rc, STEWARD)[0].reason, /in flight/);
  // Alice's payment home goes through; the heir refuses Bob's once more.
  rc.applyIntentResults(planned.map((i) => ({ id: i.id, ok: !s.payouts[i.id].inherit, hash: `H${i.id}`, resultCode: s.payouts[i.id].inherit ? 'tecDST_TAG_NEEDED' : 'tesSUCCESS' })));
  rc = go(s, lcl + 2, ts + 2000, [{ peer: STEWARD, raw: JSON.stringify({ t: 'succeed', cancel: true }) }], { ledgerIndex: 6, masterBalance: '50000000', evrBalance: '1', channels: [], channelsComplete: true, validatedTxs: planned.filter((i) => s.payouts[i.id]).map((i) => ({ hash: `H${i.id}`, resultCode: 'tesSUCCESS' })) });
  assert.equal(s.succession, null);
  assert.equal(s.peers[H.PEER_B].balance, '300000', 'refunded');
  assert.equal(s.peers[H.PEER_B].inheritFailures, 0);
  assert.equal(s.peers[H.PEER_B].payoutBackoffUntilLcl, 0);
  assert.deepEqual(H.outputsTo(rc, H.PEER_B).find((m) => m.t === 'successor'), { t: 'successor', phase: 'none' });

  // 5. A withdrawal that fails during a hand-over is still a withdrawal on the retry.
  s = fresh();
  s.peers[H.PEER_A].withdrawRequested = true;
  go(s, 1, T0, [{ peer: STEWARD, raw: JSON.stringify(name) }], facts(T0 + 30 * M));
  rc = go(s, 2, T0 + 61_000, [], null);
  const w = rc.intents.find((i) => i.peer === H.PEER_A);
  assert.equal(w.tx.Destination, s.peers[H.PEER_A].payoutAddress);
  rc.applyIntentResults([{ id: w.id, ok: false, error: 'Could not consider as a valid submission' }]);
  assert.equal(s.peers[H.PEER_A].withdrawRequested, true, 'the request survives the failure');
  rc = go(s, 2 + s.peers[H.PEER_A].payoutBackoffUntilLcl, T0 + 62_000, [], null);
  assert.equal(rc.intents.find((i) => i.peer === H.PEER_A).tx.Destination, s.peers[H.PEER_A].payoutAddress, 'retried to her address, not the heir');
});

test('succession: an heir named while the hosting lapses is handed everything at once; the heir credits inherited balances once', () => {
  const STEWARD = `ed${'5'.repeat(64)}`;
  const HEIR = 'rHeirAccount1111111111111111111111';
  const cfg = makeConfig({ masterAddress: 'rMaster', stewardKey: STEWARD, successionNoticeSec: 604800, lastWillGraceRounds: 0, lastWillReserveDrops: '3000000', redeemThresholdDrops: '1000000000' });
  const s = initialState();
  const M = 3600_000;
  s.peers[H.PEER_A] = { balance: '400000', held: '0', payoutAddress: null, payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, firstSeenLcl: 1, lastSeenLcl: 1 };
  const facts = (deadlineMs) => ({ ledgerIndex: 5, masterBalance: '10000000', evrBalance: '1', channels: [], channelsComplete: true, lease: { deadlineMs, quorum: 2, signers: 3, momentMs: M, nodes: [] } });
  // Hosting fine, heir named with a week's notice.
  let rc = processRound(s, cfg, { timestamp: T0, lclSeqNo: 1, connected: new Set([H.PEER_A, STEWARD]), inputs: [{ peer: STEWARD, raw: JSON.stringify({ t: 'succeed', addr: HEIR, nodes: [{ domain: 'heir.example.org', userPort: 26203 }] }) }], facts: facts(T0 + 30 * M) });
  assert.equal(s.succession.phase, 'announced');
  // The hosting lapses (renewals failed): the last will would pay Alice out — but she has no
  // address, so under the last will alone her 0.4 XAH would be stuck. With an heir, it goes there.
  rc = processRound(s, cfg, { timestamp: T0 + 60_000, lclSeqNo: 2, connected: new Set([H.PEER_A]), inputs: [], facts: facts(T0 + 20 * 60_000) });
  assert.ok(s.lastWill, 'last will active');
  assert.equal(s.succession.phase, 'handing-over');
  assert.equal(s.succession.reason, 'last will');
  assert.equal(rc.intents.find((i) => i.kind === 'payout'), undefined, 'Alice was just told she can still name an address: she gets a hundred rounds');
  rc = processRound(s, cfg, { timestamp: T0 + 400_000, lclSeqNo: 102, connected: new Set([H.PEER_A]), inputs: [], facts: null });
  const inherit = rc.intents.find((i) => i.kind === 'payout');
  assert.equal(inherit.tx.Destination, HEIR);
  assert.equal(inherit.tx.Amount, '400000');

  // The heir's side: a Payment from the predecessor carrying Alice's key credits her — once,
  // even if the fact repeats; a payment carrying no key, or from anyone else, is not a fact.
  const heirCfg = makeConfig({ masterAddress: HEIR, predecessorAddress: 'rMaster' });
  const h = initialState();
  const inherited = [{ hash: 'HI1', peer: H.PEER_A, amount: '400000', ledger: 9 }];
  rc = processRound(h, heirCfg, { timestamp: T0, lclSeqNo: 1, connected: new Set([H.PEER_A]), inputs: [], facts: { ledgerIndex: 10, masterBalance: '10400000', evrBalance: '0', channels: [], channelsComplete: true, inherited, inheritedScannedTo: 10 } });
  assert.equal(h.peers[H.PEER_A].balance, '400000');
  assert.deepEqual(H.outputsTo(rc, H.PEER_A)[0], { t: 'inherited', amt: '400000', tx: 'HI1', from: 'rMaster', balance: '400000' });
  processRound(h, heirCfg, { timestamp: T0, lclSeqNo: 2, connected: new Set(), inputs: [], facts: { ledgerIndex: 11, masterBalance: '10400000', evrBalance: '0', channels: [], channelsComplete: true, inherited, inheritedScannedTo: 11 } });
  assert.equal(h.peers[H.PEER_A].balance, '400000', 'credited once');
  assert.equal(h.inheritance.scannedTo, 11);
  processRound(h, heirCfg, { timestamp: T0, lclSeqNo: 3, connected: new Set(), inputs: [], facts: { ledgerIndex: 12, masterBalance: '10400000', evrBalance: '0', channels: [], channelsComplete: true, inherited: [{ hash: 'HI2', peer: 'not-a-key', amount: '5' }, { hash: 'HI3', peer: H.PEER_A, amount: '0' }], inheritedScannedTo: 12 } });
  assert.equal(h.peers[H.PEER_A].balance, '400000');
  const bal = handleReadRequest(h, heirCfg, H.PEER_A, JSON.stringify({ t: 'balance' }));
  assert.deepEqual(bal.inherited, [{ tx: 'HI1', amt: '400000' }]);
  assert.equal(handleReadRequest(h, heirCfg, H.PEER_A, JSON.stringify({ t: 'info' })).predecessorAddress, 'rMaster');
});

test('succession: the hosting kept while the XAH travels is shared by all nodes, no EVR leaves beside a renewal, and late money pays its own fee', () => {
  const STEWARD = `ed${'5'.repeat(64)}`;
  const HEIR = 'rHeirAccount1111111111111111111111';
  const M = 3600_000;
  const cfg = makeConfig({ masterAddress: 'rMaster', stewardKey: STEWARD, successionNoticeSec: 60, lastWillReserveDrops: '3000000', redeemThresholdDrops: '1000000000', baseFeeDrops: '12', leaseExtendAheadMoments: 2, leaseExtendMoments: 24, evrReserve: '0' });
  const s = initialState();
  s.rounds = 500;
  const node = (id, hoursLeft) => ({ id, expiresAt: T0 + hoursLeft * M, signer: true, nomadPending: false, maxReached: false, leaseAmount: 1, life: 10, maxLife: 0 });
  const facts = (extra = {}) => ({ ledgerIndex: 50, masterBalance: '30000000', evrBalance: '30', channels: [], channelsComplete: true, lease: { deadlineMs: T0 + 30 * M, quorum: 2, signers: 3, signerCount: 3, momentMs: M, nodes: [node('edA', 30), node('edB', 30), node('edC', 30)] }, ...extra });
  const go = (lcl, ts, inputs = [], f = null) => processRound(s, cfg, { timestamp: ts, lclSeqNo: lcl, connected: new Set([STEWARD]), inputs, facts: f });
  go(1, T0, [{ peer: STEWARD, raw: JSON.stringify({ t: 'succeed', addr: HEIR, nodes: [{ domain: 'heir.example.org', userPort: 26203 }] }) }], facts());
  // No peers, no claims: the hand-over is only the treasury. The EVR goes first, less three
  // moments (2 ahead + 1) for each of the three nodes: 30 - 9 = 21.
  let rc = go(2, T0 + 61_000, [], facts());
  assert.equal(s.succession.phase, 'handing-over');
  const evr = rc.intents.find((i) => i.kind === 'bequest');
  assert.equal(evr.tx.Amount.value, '21');
  rc.applyIntentResults([{ id: evr.id, ok: true, hash: 'HE' }]);
  // Now every node comes due at once. Each is renewed by three moments at most (its share of
  // what was kept), one per round, and the XAH bequest — which does not spend EVR — goes out
  // beside the first renewal; nothing else does.
  const due = facts({ evrBalance: '9', validatedTxs: [{ hash: 'HE', resultCode: 'tesSUCCESS' }], lease: { deadlineMs: T0 + 1.5 * M, quorum: 2, signers: 3, signerCount: 3, momentMs: M, nodes: [node('edA', 1.5), node('edB', 1.5), node('edC', 1.5)] } });
  rc = go(3, T0 + 62_000, [], due);
  const extend = rc.intents.find((i) => i.kind === 'extend');
  assert.ok(extend && extend.moments === 3, `three moments, not twenty-four: ${JSON.stringify(rc.intents)}`);
  const xah = rc.intents.find((i) => i.kind === 'bequest');
  assert.ok(xah && typeof xah.tx.Amount === 'string', 'the XAH can go beside a renewal');
  assert.equal(xah.tx.Amount, String(30_000_000 - 3_000_000 - 2 * 60), 'reserve, its own fee and the fee of the EVR sweep to come');
  rc.applyIntentResults([{ id: extend.id, ok: true, hash: 'HX1' }, { id: xah.id, ok: true, hash: 'HXAH' }]);
  // The XAH is through: no more renewals, whatever is due — and the EVR sweep waits for a
  // round without a renewal, which is now every round.
  rc = go(4, T0 + 63_000, [], facts({ masterBalance: '3000060', evrBalance: '6', validatedTxs: [{ hash: 'HXAH', resultCode: 'tesSUCCESS' }], lease: due.lease }));
  assert.ok(!rc.intents.some((i) => i.kind === 'extend'), 'nothing renewed once the XAH is through');
  const sweep = rc.intents.find((i) => i.kind === 'bequest');
  assert.equal(sweep.tx.Amount.value, '6', 'the EVR left is swept');
  rc.applyIntentResults([{ id: sweep.id, ok: true, hash: 'HE2' }]);
  rc = go(5, T0 + 64_000, [], facts({ ledgerIndex: 51, masterBalance: '3000000', evrBalance: '0', validatedTxs: [{ hash: 'HE2', resultCode: 'tesSUCCESS' }], lease: due.lease }));
  assert.equal(s.succession.phase, 'done');
  // A peer's money arrives late (0.5 XAH pushed on-ledger): handed over in full, the fee
  // dipping the account just under its floor, as the ledger allows.
  go(6, T0 + 65_000, [], facts({ ledgerIndex: 52, masterBalance: '3000000', evrBalance: '0', lease: due.lease }));
  s.peers[H.PEER_A] = { balance: '500000', held: '0', payoutAddress: null, payoutTag: null, withdrawRequested: false, inflight: {}, pendingPayout: null, firstSeenLcl: 6, lastSeenLcl: 6 };
  rc = go(7, T0 + 66_000, [], facts({ ledgerIndex: 53, masterBalance: '3500000', evrBalance: '0', lease: due.lease }));
  assert.equal(s.succession.phase, 'handing-over');
  const late = rc.intents.find((i) => i.kind === 'payout');
  assert.equal(late.tx.Destination, HEIR);
  assert.equal(late.tx.Amount, '500000');
  rc.applyIntentResults([{ id: late.id, ok: true, hash: 'HL' }]);
  rc = go(8, T0 + 67_000, [], facts({ ledgerIndex: 54, masterBalance: '2999940', evrBalance: '0', validatedTxs: [{ hash: 'HL', resultCode: 'tesSUCCESS' }], lease: due.lease }));
  assert.equal(s.succession.phase, 'done', 'the XAH bequest measures against what the ledger kept: nothing to send, done again');
  // The next late arrival finds the account under its floor: the fee comes out of the money
  // itself and the peer keeps 60 drops of dust.
  go(9, T0 + 68_000, [], facts({ ledgerIndex: 55, masterBalance: '2999940', evrBalance: '0', lease: due.lease }));
  s.peers[H.PEER_A].balance = '200000';
  rc = go(10, T0 + 69_000, [], facts({ ledgerIndex: 56, masterBalance: '3199940', evrBalance: '0', lease: due.lease }));
  const late2 = rc.intents.find((i) => i.kind === 'payout');
  assert.ok(late2, 'not deferred for ever');
  assert.equal(late2.tx.Amount, String(200_000 - 60));
  assert.equal(s.peers[H.PEER_A].balance, '60', 'the fee, as dust');
});
