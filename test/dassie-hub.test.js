'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const IlpPacket = require('ilp-packet');
const {
  Domain,
  digestOf,
  generateHubKeypair,
  keypairFromSeed,
  COMMITMENT_LEN,
  CLAIM_LEN,
  RELEASE_LEN,
  SIGNED_COMMITMENT_LEN,
  SIGNED_CLAIM_LEN,
  SIGNED_RELEASE_LEN,
  FULFILLED_LEN,
  encodeCommitment,
  decodeCommitment,
  signCommitment,
  verifyCommitment,
  encodeSignedCommitment,
  decodeSignedCommitment,
  encodeClaim,
  decodeClaim,
  signClaim,
  verifyClaim,
  encodeSignedClaim,
  decodeSignedClaim,
  releaseOf,
  encodeRelease,
  decodeRelease,
  signRelease,
  verifyRelease,
  encodeSignedRelease,
  decodeSignedRelease,
  encodeFulfilled,
  decodeFulfilled,
  isFulfilledBy,
  OPEN_MEMO_TYPE,
  createHubRules,
  signMemberOperation,
  initialHubState,
  verifyEscrowAudit,
  processHubBlock,
  makeOpenDepositMemo,
  createPeerPair,
  createSimDassieHub,
  genXrplAddress,
} = require('../hub/src');

function makeValidators(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const k = generateHubKeypair();
    out.push({
      index: i,
      publicKey: k.publicKeyHex,
      privateKey: k.privateKey,
      escrowAccount: genXrplAddress(),
      endpoint: `wss://v${i}.example:8080`,
    });
  }
  return out;
}

function makePrepare({ amount, destination = 'g.dassie.peer', nowMs, ttlMs = 20000 }) {
  const fulfillment = crypto.randomBytes(32);
  const condition = crypto.createHash('sha256').update(fulfillment).digest();
  const ilpPrepareBuf = IlpPacket.serializeIlpPrepare({
    amount: String(amount),
    executionCondition: condition,
    expiresAt: new Date(nowMs + ttlMs),
    destination,
    data: Buffer.alloc(0),
  });
  return { ilpPrepareBuf, fulfillment, condition };
}

function validAudit(rules, overrides = {}) {
  return {
    exists: true,
    masterDisabled: true,
    requireDest: true,
    regularKey: null,
    signerQuorum: rules.quorum,
    signerEntries: rules.validators.map((v) => ({ account: v.escrowAccount, weight: 1 })),
    reserve: '2000000',
    ...(rules.asset.kind === 'token' ? { trustLine: { exists: true, frozen: false, qualityIn: 0, qualityOut: 0 } } : {}),
    ...overrides,
  };
}

// ── 1. Byte-exact `digest.rs` & `promise.rs` encodings & signatures ──────────

test('Dassie Hub digest & promise binary layouts match upstream byte-for-byte', () => {
  // Verify exact SHA-256([tag.length] || tag || parts) layout.
  const payload = Buffer.from('hello-dassie');
  const expected = crypto.createHash('sha256')
    .update(Buffer.from([Domain.Commitment.length]))
    .update(Buffer.from(Domain.Commitment, 'ascii'))
    .update(payload)
    .digest();
  assert.deepEqual(digestOf(Domain.Commitment, [payload]), expected);

  const hubId = digestOf(Domain.Rules, [Buffer.from('test-hub')]);
  const otherHubId = digestOf(Domain.Rules, [Buffer.from('other-hub')]);
  const payer = keypairFromSeed(Buffer.alloc(32, 0x11));
  const payee = keypairFromSeed(Buffer.alloc(32, 0x22));

  const fulfillment = crypto.randomBytes(32);
  const condition = crypto.createHash('sha256').update(fulfillment).digest();
  const commitment = { hold: 7n, sequence: 42n, amount: 123456n, condition, expiry: 1790000000000n };

  const cBuf = encodeCommitment(commitment);
  assert.equal(cBuf.length, COMMITMENT_LEN); // 64 bytes
  assert.deepEqual(decodeCommitment(cBuf), commitment);

  const sc = signCommitment(commitment, hubId, payer.privateKey);
  const scBuf = encodeSignedCommitment(sc);
  assert.equal(scBuf.length, SIGNED_COMMITMENT_LEN); // 128 bytes
  assert.equal(verifyCommitment(decodeSignedCommitment(scBuf), hubId, payer.publicKey), true);
  assert.equal(verifyCommitment(sc, otherHubId, payer.publicKey), false, 'cross-hub replay must fail');
  assert.equal(verifyCommitment(sc, hubId, payee.publicKey), false, 'wrong signer must fail');
  assert.equal(isFulfilledBy(commitment, fulfillment), true);
  assert.equal(isFulfilledBy(commitment, crypto.randomBytes(32)), false);

  const fulBuf = encodeFulfilled({ commitment: sc, fulfillment });
  assert.equal(fulBuf.length, FULFILLED_LEN); // 160 bytes
  const fulDec = decodeFulfilled(fulBuf);
  assert.equal(verifyCommitment(fulDec.commitment, hubId, payer.publicKey), true);
  assert.equal(isFulfilledBy(fulDec.commitment.value, fulDec.fulfillment), true);

  const claim = { hold: 7n, total: 950000n, through: 100n };
  assert.equal(encodeClaim(claim).length, CLAIM_LEN); // 24 bytes
  const sClaim = signClaim(claim, hubId, payer.privateKey);
  const sClaimBuf = encodeSignedClaim(sClaim);
  assert.equal(sClaimBuf.length, SIGNED_CLAIM_LEN); // 88 bytes
  assert.deepEqual(decodeClaim(encodeClaim(claim)), claim);
  assert.equal(verifyClaim(decodeSignedClaim(sClaimBuf), hubId, payer.publicKey), true);
  assert.equal(verifyClaim(sClaim, otherHubId, payer.publicKey), false);

  const rel = releaseOf(commitment);
  assert.equal(encodeRelease(rel).length, RELEASE_LEN); // 24 bytes
  assert.deepEqual(decodeRelease(encodeRelease(rel)), rel);
  const sRel = signRelease(rel, hubId, payee.privateKey);
  const sRelBuf = encodeSignedRelease(sRel);
  assert.equal(sRelBuf.length, SIGNED_RELEASE_LEN); // 88 bytes
  assert.equal(verifyRelease(decodeSignedRelease(sRelBuf), hubId, payee.publicKey), true);
  assert.equal(verifyRelease(sRel, hubId, payer.publicKey), false);
});

// ── 2. `Terms::check` & XRPL Escrow Audit Gate (XRP + RLUSD) ─────────────────

test('Terms::check & XRPL escrow audit enforce BFT n=3f+1, flags, SignerList, and RLUSD trustline', () => {
  const escrow = genXrplAddress();
  assert.throws(() => createHubRules({ escrowAddress: escrow, validators: makeValidators(3) }), /at least 4/);
  assert.throws(() => createHubRules({ escrowAddress: escrow, validators: makeValidators(5) }), /3f \+ 1/);
  assert.throws(() => createHubRules({ escrowAddress: escrow, validators: makeValidators(6) }), /3f \+ 1/);
  assert.throws(() => createHubRules({ escrowAddress: escrow, validators: makeValidators(7), holdNoticeMs: 20000, maxPacketHoldMs: 30000 }), /holdNoticeMs/);
  assert.throws(() => createHubRules({ escrowAddress: escrow, validators: makeValidators(7), leastPayout: '500000' }), /1,000,000/);
  assert.throws(() => createHubRules({ escrowAddress: escrow, validators: makeValidators(7), payoutFee: '50' }), /multisig fee/);
  assert.throws(() => createHubRules({ escrowAddress: escrow, validators: makeValidators(7), accountReserve: '1000000' }), /accountReserve/);

  const xrpRules = createHubRules({ escrowAddress: escrow, validators: makeValidators(7) });
  assert.equal(xrpRules.n, 7);
  assert.equal(xrpRules.f, 2);
  assert.equal(xrpRules.quorum, 5);

  assert.equal(verifyEscrowAudit(validAudit(xrpRules), xrpRules, xrpRules.validators, xrpRules.quorum).ok, true);
  assert.equal(verifyEscrowAudit(validAudit(xrpRules, { masterDisabled: false }), xrpRules, xrpRules.validators, xrpRules.quorum).ok, false);
  assert.equal(verifyEscrowAudit(validAudit(xrpRules, { requireDest: false }), xrpRules, xrpRules.validators, xrpRules.quorum).ok, false);
  assert.equal(verifyEscrowAudit(validAudit(xrpRules, { regularKey: genXrplAddress() }), xrpRules, xrpRules.validators, xrpRules.quorum).ok, false);
  assert.equal(verifyEscrowAudit(validAudit(xrpRules, { signerQuorum: 4 }), xrpRules, xrpRules.validators, xrpRules.quorum).ok, false);

  // RLUSD token hub checks un-frozen par trustline.
  const rlusdRules = createHubRules({
    escrowAddress: escrow,
    validators: makeValidators(7),
    schemeId: 'hub-xrpl-rlusd',
    asset: { kind: 'token', code: 'RLUSD', issuer: genXrplAddress(), scale: 6 },
    accountReserve: '100000',
    leastPayout: '10000',
    payoutFee: '1000',
  });
  assert.equal(verifyEscrowAudit(validAudit(rlusdRules), rlusdRules, rlusdRules.validators, rlusdRules.quorum).ok, true);
  assert.equal(verifyEscrowAudit(validAudit(rlusdRules, { trustLine: { exists: false } }), rlusdRules, rlusdRules.validators, rlusdRules.quorum).ok, false);
  assert.equal(verifyEscrowAudit(validAudit(rlusdRules, { trustLine: { exists: true, frozen: true, qualityIn: 0, qualityOut: 0 } }), rlusdRules, rlusdRules.validators, rlusdRules.quorum).ok, false);
  assert.equal(verifyEscrowAudit(validAudit(rlusdRules, { trustLine: { exists: true, frozen: false, qualityIn: 1000000001, qualityOut: 0 } }), rlusdRules, rlusdRules.validators, rlusdRules.quorum).ok, false);
});

// ── 3. Tag-0 Onboarding, Auto-Refunds, `setDisbursal` Gate, `pay` ────────────

test('Tag-0 deposits, auto-refunds, setDisbursal gate, and off-ledger pay maintain Supply Invariant', () => {
  const rules = createHubRules({ escrowAddress: genXrplAddress(), validators: makeValidators(7) });
  const state = initialHubState(rules);
  const alice = generateHubKeypair();
  const bob = generateHubKeypair();
  const aliceXrpl = genXrplAddress();
  const badSender = genXrplAddress();

  // Block 1: verify escrow + valid tag-0 deposit + bad tag-0 deposit (auto-refunded).
  const b1 = processHubBlock(state, rules, {
    timestamp: 1000,
    escrowAudit: validAudit(rules),
    deposits: [
      { hash: 'DEP1', tag: 0, amount: '5000000', memoType: OPEN_MEMO_TYPE, memoData: alice.publicKeyHex, sender: aliceXrpl },
      { hash: 'DEP_BAD', tag: 0, amount: '2000000', memoType: 'wrong', memoData: '', sender: badSender },
    ],
  });
  assert.equal(b1.supply.ok, true);
  assert.equal(state.accounts['1'].publicKey, alice.publicKeyHex);
  assert.equal(state.accounts['1'].balance, '3500000');
  assert.equal(state.accounts['1'].reserve, '1500000');
  assert.equal(b1.xrplIntents.length, 1);
  assert.equal(b1.xrplIntents[0].kind, 'refund');
  assert.equal(b1.xrplIntents[0].tx.Destination, badSender);

  // Block 2: trying `pay` before `setDisbursal` must be rejected!
  const b2 = processHubBlock(state, rules, {
    timestamp: 2000,
    memberOps: [
      signMemberOperation({
        hubId: rules.hubId, account: 1, sequence: 1, maxFee: '1000',
        op: { t: 'pay', key: bob.publicKeyHex, amount: '2000000' }, privateKey: alice.privateKey,
      }),
    ],
  });
  assert.equal(b2.receipts[0].ok, false);
  assert.match(b2.receipts[0].error, /setDisbursal/);

  // Block 3: setDisbursal (reject escrow as disbursal first, then succeed) + `pay` Bob.
  const b3 = processHubBlock(state, rules, {
    timestamp: 3000,
    memberOps: [
      signMemberOperation({
        hubId: rules.hubId, account: 1, sequence: 1, maxFee: '1000',
        op: { t: 'setDisbursal', to: { address: rules.escrowAddress } }, privateKey: alice.privateKey,
      }),
      signMemberOperation({
        hubId: rules.hubId, account: 1, sequence: 1, maxFee: '1000',
        op: { t: 'setDisbursal', to: { address: aliceXrpl, tag: 77 } }, privateKey: alice.privateKey,
      }),
      signMemberOperation({
        hubId: rules.hubId, account: 1, sequence: 2, maxFee: '1000',
        op: { t: 'pay', key: bob.publicKeyHex, amount: '1600000' }, privateKey: alice.privateKey,
      }),
    ],
  });
  assert.equal(b3.receipts[0].ok, false);
  assert.equal(b3.receipts[1].ok, true);
  assert.equal(b3.receipts[2].ok, true);
  assert.equal(b3.receipts[2].createdAccount, 2);
  assert.equal(state.accounts['2'].balance, '100000');
  assert.equal(state.accounts['2'].reserve, '1500000');
  assert.equal(b3.supply.ok, true);
});

// ── 4. Deadlines-First Ordering, Protocol v2 Claim/Dispute & No Double-Pay ───

test('Deadlines-first execution, Protocol v2 Claim + Dispute, and superseding Redeem prevent double-pay', async () => {
  const rules = createHubRules({
    escrowAddress: genXrplAddress(),
    validators: makeValidators(7),
    holdNoticeMs: 45000,
    maxPacketHoldMs: 30000,
    marginMs: 5000,
  });
  const state = initialHubState(rules);
  const alice = generateHubKeypair();
  const bob = generateHubKeypair();
  const aAddr = genXrplAddress();
  const bAddr = genXrplAddress();
  let now = 1_700_000_000_000;

  processHubBlock(state, rules, {
    timestamp: now,
    escrowAudit: validAudit(rules),
    deposits: [{ hash: 'D1', tag: 0, amount: '8000000', memoType: OPEN_MEMO_TYPE, memoData: alice.publicKeyHex, sender: aAddr }],
  });
  processHubBlock(state, rules, {
    timestamp: now += 1000,
    memberOps: [
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 1, maxFee: '1000', op: { t: 'setDisbursal', to: { address: aAddr } }, privateKey: alice.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 2, maxFee: '1000', op: { t: 'pay', key: bob.publicKeyHex, amount: '2000000' }, privateKey: alice.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 2, sequence: 1, maxFee: '1000', op: { t: 'setDisbursal', to: { address: bAddr } }, privateKey: bob.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 3, maxFee: '1000', op: { t: 'holdOpen', payee: 2, amount: '1000000' }, privateKey: alice.privateKey }),
    ],
  });

  const { payer, payee } = createPeerPair({
    hubId: rules.hubId, hold: 1, holdAmount: '1000000', payerKeys: alice, payeeKeys: bob,
    maxPacketHoldMs: rules.maxPacketHoldMs, marginMs: rules.marginMs,
  });

  // Packet 1 (100,000): fulfilled, payer withholds Claim -> Bob uses `claim`.
  const p1 = makePrepare({ amount: 100000, nowMs: now });
  const prep1 = payer.preparePacket({ ilpPrepareBuf: p1.ilpPrepareBuf, nowMs: now });
  await payee.receivePrepare({
    ilpPrepareBuf: prep1.ilpPrepareBuf, commitmentBytes: prep1.commitmentBytes, nowMs: now,
    handler: () => IlpPacket.serializeIlpFulfill({ fulfillment: p1.fulfillment, data: Buffer.alloc(0) }),
  });

  // Packet 2 (200,000): rejected with Signed<Release>, malicious Bob submits it too!
  const p2 = makePrepare({ amount: 200000, nowMs: now });
  const prep2 = payer.preparePacket({ ilpPrepareBuf: p2.ilpPrepareBuf, nowMs: now });
  const recv2 = await payee.receivePrepare({
    ilpPrepareBuf: prep2.ilpPrepareBuf, commitmentBytes: prep2.commitmentBytes, nowMs: now,
    handler: () => IlpPacket.serializeIlpReject({ code: 'T00', triggeredBy: 'g.bob', message: 'no', data: Buffer.alloc(0) }),
  });
  const hr2 = payer.handleReply({ sequence: prep2.sequence, ilpReplyBuf: recv2.ilpReplyBuf, releaseBytes: recv2.releaseBytes });
  assert.equal(hr2.releaseVerified, true);

  // Also test deadlines-first ordering: submit `holdReduce` BEFORE `claim` in memberOps; `claim` must execute first!
  const claimOp = payee.buildClaimOp({
    account: 2, sequence: 2, maxFee: '1000',
    extraItems: [{ commitment: prep2.signedCommitment, fulfillment: p2.fulfillment }],
  });
  const reduceOp = signMemberOperation({
    hubId: rules.hubId, account: 1, sequence: 4, maxFee: '1000',
    op: { t: 'holdReduce', hold: 1, amount: '800000' }, privateKey: alice.privateKey,
  });
  const bClaim = processHubBlock(state, rules, { timestamp: now += 1000, memberOps: [reduceOp, claimOp] });
  // `claim` ran first taking 300,000 -> remaining became 700,000 -> `holdReduce(800,000)` failed!
  assert.equal(bClaim.receipts[0].ok, true, 'deadline claim op must run before ordinary holdReduce');
  assert.equal(bClaim.receipts[1].ok, false, 'holdReduce should fail because remaining is 700,000 after claim');
  assert.equal(state.holds['1'].waiting, '300000');
  assert.equal(state.holds['1'].remaining, '700000');

  // Alice disputes packet 2 with Bob's Signed<Release>.
  const bDispute = processHubBlock(state, rules, {
    timestamp: now += 1000,
    memberOps: [payer.buildDisputeOp({ account: 1, sequence: 4, maxFee: '1000', sequences: [prep2.sequence] })],
  });
  assert.equal(bDispute.receipts[0].ok, true);
  assert.equal(bDispute.receipts[0].disputedReturned, '200000');
  assert.equal(state.holds['1'].waiting, '100000');
  assert.equal(state.holds['1'].remaining, '900000');

  // Now Alice comes back online and sends Packet 3 (150,000) + a superseding Signed<Claim> covering seq 1 & 3 (total = 250,000, through = 3).
  // Wait: update payer's owedTotal for p1 (since p1 actually fulfilled) and do p3 cleanly:
  payer.handleReply({
    sequence: prep1.sequence,
    ilpReplyBuf: IlpPacket.serializeIlpFulfill({ fulfillment: p1.fulfillment, data: Buffer.alloc(0) }),
  });
  const p3 = makePrepare({ amount: 150000, nowMs: now });
  const prep3 = payer.preparePacket({ ilpPrepareBuf: p3.ilpPrepareBuf, nowMs: now });
  const recv3 = await payee.receivePrepare({
    ilpPrepareBuf: prep3.ilpPrepareBuf, commitmentBytes: prep3.commitmentBytes, nowMs: now,
    handler: () => IlpPacket.serializeIlpFulfill({ fulfillment: p3.fulfillment, data: Buffer.alloc(0) }),
  });
  const hr3 = payer.handleReply({ sequence: prep3.sequence, ilpReplyBuf: recv3.ilpReplyBuf });
  payee.acceptClaim(hr3.claimBytes);

  // Wait for packet 1's waiting claim (100,000) to mature & pay Bob first, THEN redeem total=250,000!
  now += rules.holdNoticeMs + 1000;
  processHubBlock(state, rules, { timestamp: now });
  const bobBeforeRedeem = BigInt(state.accounts['2'].balance);
  assert.equal(state.holds['1'].waiting, '0');

  const bRedeem = processHubBlock(state, rules, {
    timestamp: now += 1000,
    memberOps: [payee.buildRedeemOp({ account: 2, sequence: 3, maxFee: '1000' })],
  });
  assert.equal(bRedeem.receipts[0].ok, true);
  // Packet 1 (100,000) was ALREADY paid from waiting; superseding redeem MUST only pay 150,000 (not 250,000)!
  assert.equal(bRedeem.receipts[0].credited, '150000');
  assert.equal(BigInt(state.accounts['2'].balance), bobBeforeRedeem + 150000n - BigInt(rules.operationFee));
  assert.equal(state.holds['1'].remaining, '750000');
  assert.equal(bRedeem.supply.ok, true);
});

// ── 5. 7-Host Evernode E2E: 100 P2P Packets, Reconfigure (§8), EVR & Last Will §9 ──

test('7-validator (5-of-7) Evernode Hub E2E: P2P ILP, fee-free Reconfigure, EVR renewals & Last Will Shutdown', async () => {
  let now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const hub = createSimDassieHub({
    nodeCount: 7,
    roundTimeMs: 25,
    clock: () => now,
    leaseMoments: 3,
    evrFunding: 20,
    rulesOverrides: {
      holdNoticeMs: 45000,
      maxPacketHoldMs: 30000,
      reconfigureNoticeMs: 20000,
      shutdownNoticeMs: 20000,
      leaseExtendAheadMoments: 2,
      leaseExtendMoments: 2,
      lastWillSec: 3600,
    },
  });

  const cliA = hub.client();
  const cliB = hub.client();
  await cliA.connect();
  await cliB.connect();

  const alice = generateHubKeypair();
  const bob = generateHubKeypair();
  const aliceAddr = genXrplAddress();
  const bobAddr = genXrplAddress();
  hub.mockXrpl.fund(aliceAddr, 20_000_000n);

  // Round 1: verify XRPL escrow across all 7 HotPocket nodes.
  await hub.cluster.runRound();
  let info = await hub.query(cliA, { t: 'info' });
  assert.equal(info.escrow.verified, true);
  assert.equal(info.validatorCount, 7);
  assert.equal(info.quorum, 5);
  assert.equal(hub.cluster.forked, false);

  // Tag-0 deposit -> Account #1.
  hub.mockXrpl.submitSingle({
    TransactionType: 'Payment',
    Account: aliceAddr,
    Destination: hub.escrowAddress,
    DestinationTag: 0,
    Amount: '12000000',
    Memos: makeOpenDepositMemo(alice.publicKeyHex),
    Fee: '12',
  });
  await hub.cluster.runRound();

  let seqA = 0; let seqB = 0;
  assert.equal((await hub.submitOp(cliA, signMemberOperation({
    hubId: hub.rules.hubId, account: 1, sequence: ++seqA, maxFee: '1000',
    op: { t: 'setDisbursal', to: { address: aliceAddr } }, privateKey: alice.privateKey,
  }), { autoRunRound: true })).ok, true);

  const payRes = await hub.submitOp(cliA, signMemberOperation({
    hubId: hub.rules.hubId, account: 1, sequence: ++seqA, maxFee: '1000',
    op: { t: 'pay', key: bob.publicKeyHex, amount: '3000000' }, privateKey: alice.privateKey,
  }), { autoRunRound: true });
  assert.equal(payRes.ok, true);
  assert.equal(payRes.createdAccount, 2);

  assert.equal((await hub.submitOp(cliB, signMemberOperation({
    hubId: hub.rules.hubId, account: 2, sequence: ++seqB, maxFee: '1000',
    op: { t: 'setDisbursal', to: { address: bobAddr } }, privateKey: bob.privateKey,
  }), { autoRunRound: true })).ok, true);

  const holdRes = await hub.submitOp(cliA, signMemberOperation({
    hubId: hub.rules.hubId, account: 1, sequence: ++seqA, maxFee: '1000',
    op: { t: 'holdOpen', payee: 2, amount: '2000000' }, privateKey: alice.privateKey,
  }), { autoRunRound: true });
  assert.equal(holdRes.ok, true);

  // 100 P2P ILP packets (0 hub rounds) + 1 single redeem.
  const { payer, payee } = createPeerPair({
    hubId: hub.rules.hubId, hold: holdRes.hold, holdAmount: '2000000', payerKeys: alice, payeeKeys: bob,
  });
  const heightPre = (await hub.query(cliA, { t: 'info' })).height;
  for (let i = 1; i <= 100; i++) {
    const reject = i % 20 === 0;
    const pkt = makePrepare({ amount: 10000, destination: `g.dassie.b.${i}`, nowMs: now });
    const prep = payer.preparePacket({ ilpPrepareBuf: pkt.ilpPrepareBuf, nowMs: now });
    const recv = await payee.receivePrepare({
      ilpPrepareBuf: prep.ilpPrepareBuf, commitmentBytes: prep.commitmentBytes, nowMs: now,
      handler: () => reject
        ? IlpPacket.serializeIlpReject({ code: 'T00', triggeredBy: 'g.dassie.b', message: 'reject', data: Buffer.alloc(0) })
        : IlpPacket.serializeIlpFulfill({ fulfillment: pkt.fulfillment, data: Buffer.alloc(0) }),
    });
    const handled = payer.handleReply({ sequence: prep.sequence, ilpReplyBuf: recv.ilpReplyBuf, releaseBytes: recv.releaseBytes || null });
    if (handled.fulfilled) payee.acceptClaim(handled.claimBytes);
    else assert.equal(handled.releaseVerified, true);
  }
  assert.equal((await hub.query(cliA, { t: 'info' })).height, heightPre, 'P2P packets must consume 0 hub rounds');
  assert.equal(payer.stats.fulfilled, 95);
  assert.equal(payer.stats.rejected, 5);

  const redRes = await hub.submitOp(cliB, payee.buildRedeemOp({ account: 2, sequence: ++seqB, maxFee: '1000' }), { autoRunRound: true });
  assert.equal(redRes.ok, true);
  assert.equal(redRes.credited, '950000');

  // §8 Validator Reconfigure: reject 4-of-7 (< quorum), accept 5-of-7, verify fee-free withdraw during notice, then XRPL SignerListSet!
  const replacementVal = makeValidators(1)[0];
  const nextVals = hub.validators.slice(0, 6).concat([replacementVal]).map((v) => ({
    publicKey: v.publicKey,
    escrowAccount: v.escrowAccount,
    endpoint: v.endpoint,
  }));
  const badVop = await hub.submitValidatorOp(cliA, { t: 'reconfigure', validators: nextVals, quorum: 5 }, {
    signers: hub.validators.slice(0, 4), // only 4 < 5!
    autoRunRound: true,
  });
  assert.equal(badVop.ok, false, '4-of-7 must NOT pass quorum');

  const okVop = await hub.submitValidatorOp(cliA, { t: 'reconfigure', validators: nextVals, quorum: 5 }, {
    signers: hub.validators.slice(0, 5),
    autoRunRound: true,
  });
  assert.equal(okVop.ok, true);

  // During reconfigure notice window, `withdraw` has opFee === 0 (even with maxFee: '0')!
  const bobBeforeWd = BigInt((await hub.query(cliB, { t: 'account', number: 2 })).account.balance);
  const wdRes = await hub.submitOp(cliB, signMemberOperation({
    hubId: hub.rules.hubId, account: 2, sequence: ++seqB, maxFee: '0',
    op: { t: 'withdraw', amount: '1000000', to: { address: bobAddr } }, privateKey: bob.privateKey,
  }), { autoRunRound: true });
  assert.equal(wdRes.ok, true, 'fee-free withdrawal during reconfigure notice must succeed with maxFee=0');
  const bobAfterWd = BigInt((await hub.query(cliB, { t: 'account', number: 2 })).account.balance);
  assert.equal(bobBeforeWd - bobAfterWd, 1000000n + BigInt(hub.rules.payoutFee));

  // Advance past reconfigureNoticeMs -> SignerListSet applied on XRPL and verified!
  now += hub.rules.reconfigureNoticeMs + 1000;
  await hub.cluster.runRound(); // submits SignerListSet
  await hub.cluster.runRound(); // validates SignerListSet + withdrawal on XRPL
  assert.equal(hub.mockXrpl.balance(bobAddr), 1000000n);
  info = await hub.query(cliA, { t: 'info' });
  assert.equal(info.escrow.verified, true, 'escrow audit must pass under rotated 5-of-7 SignerList');
  assert.equal(hub.mockXrpl.accountInfo(hub.escrowAddress).signerList.SignerEntries.some((e) => e.SignerEntry.Account === replacementVal.escrowAccount), true);

  // Autonomous Evernode EVR Lease Renewal when leases enter leaseExtendAheadMoments window.
  now += Math.floor(1.5 * 3600000);
  await hub.cluster.runRound();
  await hub.cluster.runRound();
  info = await hub.query(cliA, { t: 'info' });
  assert.ok(info.stats.leaseRenewals >= 1, 'hub must autonomously renew Evernode Xahau EVR leases');

  // Exhaust EVR & advance until quorum runway enters `lastWillSec` -> Last Will triggers §9 Shutdown!
  hub.mockXahau.acct(hub.evrTreasuryAddress).evr = 0;
  now += Math.floor(1.1 * 3600000);
  await hub.cluster.runRound();
  info = await hub.query(cliA, { t: 'info' });
  assert.equal(info.evernode.lastWillTriggered, true);
  assert.ok(info.shutdown && !info.shutdown.finalized);

  // Ordinary `transfer` must be blocked during shutdown notice.
  const blockedTx = await hub.submitOp(cliA, signMemberOperation({
    hubId: hub.rules.hubId, account: 1, sequence: ++seqA, maxFee: '1000',
    op: { t: 'transfer', to: 2, amount: '1000' }, privateKey: alice.privateKey,
  }), { autoRunRound: true });
  assert.equal(blockedTx.ok, false);
  assert.match(blockedTx.error, /shutting down/);

  // Advance past shutdownNoticeMs -> §9 Payout Set finalized & delivered on XRPL!
  now += hub.rules.shutdownNoticeMs + 1000;
  await hub.cluster.runRound(); // emits deterministic Payout Set
  await hub.cluster.runRound(); // confirms XRPL payouts

  const ps = await hub.query(cliA, { t: 'payout_set' });
  assert.equal(ps.shutdown.finalized, true);
  assert.equal(ps.payoutSet.length, 2);
  assert.ok(ps.payoutSetHash && ps.payoutSetHash.length === 64);

  const finalInfo = await hub.query(cliA, { t: 'info' });
  assert.equal(finalInfo.supply.ok, true);
  assert.equal(finalInfo.escrow.pendingWithdrawals, 0);
  assert.ok(hub.mockXrpl.balance(aliceAddr) > 16_000_000n, 'Alice received full principal + hold + account reserve back on XRPL');
  assert.ok(hub.mockXrpl.balance(bobAddr) > 3_800_000n, 'Bob received withdraw + redeemed funds + account reserve back on XRPL');
  assert.equal(hub.cluster.forked, false, 'all 7 Evernode hosts must remain in byte-identical state consensus');

  await cliA.close();
  await cliB.close();
});

// ── 6. Hold Lifecycle (`holdFund`/`holdReduce`/`holdRelease`), `close` & P2P Security Guards ──

test('Hold lifecycle (fund/reduce/release), account close, and P2P session security guards', async () => {
  const rules = createHubRules({
    escrowAddress: genXrplAddress(),
    validators: makeValidators(7),
    holdNoticeMs: 45000,
    maxPacketHoldMs: 30000,
    marginMs: 5000,
  });
  const state = initialHubState(rules);
  const alice = generateHubKeypair();
  const bob = generateHubKeypair();
  const aAddr = genXrplAddress();
  const bAddr = genXrplAddress();
  let now = 1_700_000_000_000;

  processHubBlock(state, rules, {
    timestamp: now,
    escrowAudit: validAudit(rules),
    deposits: [{ hash: 'H1', tag: 0, amount: '8000000', memoType: OPEN_MEMO_TYPE, memoData: alice.publicKeyHex, sender: aAddr }],
  });
  processHubBlock(state, rules, {
    timestamp: now += 1000,
    memberOps: [
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 1, maxFee: '1000', op: { t: 'setDisbursal', to: { address: aAddr } }, privateKey: alice.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 2, maxFee: '1000', op: { t: 'pay', key: bob.publicKeyHex, amount: '2000000' }, privateKey: alice.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 2, sequence: 1, maxFee: '1000', op: { t: 'setDisbursal', to: { address: bAddr } }, privateKey: bob.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 3, maxFee: '1000', op: { t: 'holdOpen', payee: 2, amount: '500000' }, privateKey: alice.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 4, maxFee: '1000', op: { t: 'holdFund', hold: 1, amount: '250000' }, privateKey: alice.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 1, sequence: 5, maxFee: '1000', op: { t: 'holdReduce', hold: 1, amount: '200000' }, privateKey: alice.privateKey }),
    ],
  });
  assert.equal(state.holds['1'].remaining, '750000', 'holdReduce must not take effect before holdNoticeMs');

  // Advance past holdNoticeMs -> reduction matures.
  now += rules.holdNoticeMs + 1000;
  processHubBlock(state, rules, { timestamp: now });
  assert.equal(state.holds['1'].remaining, '550000');

  // P2P session security guards: credit cap, tampered commitment signature, and released-sequence replay.
  const { payer, payee } = createPeerPair({
    hubId: rules.hubId, hold: 1, holdAmount: '550000', payerKeys: alice, payeeKeys: bob,
  });
  const tooBig = makePrepare({ amount: 600000, nowMs: now });
  assert.throws(() => payer.preparePacket({ ilpPrepareBuf: tooBig.ilpPrepareBuf, nowMs: now }), /insufficient hold credit/);

  const pOk = makePrepare({ amount: 100000, nowMs: now });
  const prepOk = payer.preparePacket({ ilpPrepareBuf: pOk.ilpPrepareBuf, nowMs: now });
  const tampered = Buffer.from(prepOk.commitmentBytes);
  tampered[tampered.length - 1] ^= 0xff;
  const badSigRes = await payee.receivePrepare({
    ilpPrepareBuf: prepOk.ilpPrepareBuf, commitmentBytes: tampered, nowMs: now,
    handler: () => IlpPacket.serializeIlpFulfill({ fulfillment: pOk.fulfillment, data: Buffer.alloc(0) }),
  });
  assert.equal(badSigRes.ok, false);
  assert.match(badSigRes.error, /invalid commitment signature/);

  // Reject packet -> payee records released sequence -> replaying same commitment while unexpired is rejected.
  const rejRes = await payee.receivePrepare({
    ilpPrepareBuf: prepOk.ilpPrepareBuf, commitmentBytes: prepOk.commitmentBytes, nowMs: now,
    handler: () => IlpPacket.serializeIlpReject({ code: 'T00', triggeredBy: 'g.bob', message: 'nope', data: Buffer.alloc(0) }),
  });
  assert.equal(rejRes.ok, true);
  assert.equal(rejRes.fulfilled, false);
  const replayRes = await payee.receivePrepare({
    ilpPrepareBuf: prepOk.ilpPrepareBuf, commitmentBytes: prepOk.commitmentBytes, nowMs: now + 100,
    handler: () => IlpPacket.serializeIlpFulfill({ fulfillment: pOk.fulfillment, data: Buffer.alloc(0) }),
  });
  assert.equal(replayRes.ok, false);
  assert.match(replayRes.error, /released/);

  // Bob releases the hold -> returns remaining + holdReserve to Alice -> Bob closes Account #2 to XRPL ledger.
  const bClose = processHubBlock(state, rules, {
    timestamp: now += 1000,
    memberOps: [
      signMemberOperation({ hubId: rules.hubId, account: 2, sequence: 2, maxFee: '1000', op: { t: 'holdRelease', hold: 1 }, privateKey: bob.privateKey }),
      signMemberOperation({ hubId: rules.hubId, account: 2, sequence: 3, maxFee: '1000', op: { t: 'close', closeTo: { ledger: { address: bAddr } } }, privateKey: bob.privateKey }),
    ],
  });
  assert.equal(bClose.receipts[0].ok, true);
  assert.equal(bClose.receipts[1].ok, true);
  assert.equal(state.holds['1'], undefined);
  assert.equal(bClose.xrplIntents.length, 1);
  assert.equal(bClose.xrplIntents[0].kind, 'close');
  assert.equal(bClose.supply.ok, true);
});

