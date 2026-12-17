'use strict';

// Runnable 7-Validator (n = 3f + 1 = 7, q = 2f + 1 = 5) Autonomous Dassie Settlement Hub v2
// on Evernode (Dual-Ledger: XRPL Escrow + Xahau EVR Self-Funding Leases).
//
// Demonstrates:
//   1. XRPL Escrow audit (`lsfDisableMaster`, `lsfRequireDest`, no RegularKey, 5-of-7 SignerList)
//   2. Tag-0 `https://dassie.land/hub/open/v1` deposit onboarding + off-ledger `pay` onboarding
//   3. 100 direct P2P ILP packets over a Hold (95 fulfilled, 5 rejected with Protocol v2 Signed<Release>)
//      running at wire speed with ZERO hub consensus rounds, settled in 1 single `redeem`
//   4. Uncooperative payer `claim` + Protocol v2 `dispute` defeating a dishonest claim of a released packet
//   5. Autonomous Xahau `EVR` lease renewal + Last Will -> §9 Orderly Shutdown Payout Set on XRPL

const crypto = require('crypto');
const IlpPacket = require('ilp-packet');
const {
  generateHubKeypair,
  signMemberOperation,
  makeOpenDepositMemo,
  createPeerPair,
  createSimDassieHub,
  genXrplAddress,
} = require('../hub/src');

function makeIlpPrepare({ amount, destination, nowMs, ttlMs = 20000 }) {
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

async function main() {
  console.log('\n=== Autonomous Dassie Settlement Hub v2 on Evernode (7-Host 5-of-7 BFT) ===\n');

  let now = Date.UTC(2026, 11, 18, 0, 0, 0);
  const clock = () => now;

  const hub = createSimDassieHub({
    nodeCount: 7,
    roundTimeMs: 25,
    clock,
    leaseMoments: 3,
    evrFunding: 20, // enough for 1 lease extension wave, then triggers Last Will -> §9 Shutdown
    rulesOverrides: {
      holdNoticeMs: 45000,
      maxPacketHoldMs: 30000,
      marginMs: 5000,
      shutdownNoticeMs: 30000,
      reconfigureNoticeMs: 30000,
      leaseExtendAheadMoments: 2,
      leaseExtendMoments: 2,
      lastWillSec: 3600,
    },
  });

  const cliA = hub.client();
  const cliB = hub.client();
  await cliA.connect();
  await cliB.connect();

  const nodeAKeys = generateHubKeypair();
  const nodeBKeys = generateHubKeypair();
  const nodeAXrpl = genXrplAddress();
  const nodeBXrpl = genXrplAddress();
  hub.mockXrpl.fund(nodeAXrpl, 20_000_000n); // 20 XRP

  // ── 1. Escrow Audit & Tag-0 Onboarding ────────────────────────────────────
  await hub.cluster.runRound();
  let info = await hub.query(cliA, { t: 'info' });
  console.log(`[1] Hub ${info.hubId.slice(0, 16)}… active on ${info.validatorCount} Evernode hosts (quorum ${info.quorum}/${info.validatorCount})`);
  console.log(`    XRPL Escrow: ${info.escrow.address} | verified=${info.escrow.verified} (lsfDisableMaster + lsfRequireDest + 5-of-7 SignerList)`);

  // Node A opens Account #1 via XRPL Tag-0 Deposit + `https://dassie.land/hub/open/v1` memo.
  hub.mockXrpl.submitSingle({
    TransactionType: 'Payment',
    Account: nodeAXrpl,
    Destination: hub.escrowAddress,
    DestinationTag: 0,
    Amount: '10000000', // 10 XRP
    Memos: makeOpenDepositMemo(nodeAKeys.publicKeyHex),
    Fee: '12',
  });
  await hub.cluster.runRound();
  const acctA = (await hub.query(cliA, { t: 'account', key: nodeAKeys.publicKeyHex })).account;
  console.log(`[2] Node A onboarded via XRPL tag-0 deposit -> Account #${acctA.number} (balance=${acctA.balance} drops, reserve=${acctA.reserve} drops)`);

  // Node A sets disbursal, onboards Node B via `pay` (2 XRP), and opens a 3 XRP Hold for Node B.
  let seqA = 0;
  let seqB = 0;
  const rDisA = await hub.submitOp(cliA, signMemberOperation({
    hubId: hub.rules.hubId, account: acctA.number, sequence: ++seqA, maxFee: '1000',
    op: { t: 'setDisbursal', to: { address: nodeAXrpl, tag: null } }, privateKey: nodeAKeys.privateKey,
  }), { autoRunRound: true });
  if (!rDisA.ok) throw new Error(rDisA.error);

  const rPayB = await hub.submitOp(cliA, signMemberOperation({
    hubId: hub.rules.hubId, account: acctA.number, sequence: ++seqA, maxFee: '1000',
    op: { t: 'pay', key: nodeBKeys.publicKeyHex, amount: '2000000' }, privateKey: nodeAKeys.privateKey,
  }), { autoRunRound: true });
  if (!rPayB.ok) throw new Error(rPayB.error);
  const acctBNum = rPayB.createdAccount;

  const rDisB = await hub.submitOp(cliB, signMemberOperation({
    hubId: hub.rules.hubId, account: acctBNum, sequence: ++seqB, maxFee: '1000',
    op: { t: 'setDisbursal', to: { address: nodeBXrpl, tag: null } }, privateKey: nodeBKeys.privateKey,
  }), { autoRunRound: true });
  if (!rDisB.ok) throw new Error(rDisB.error);

  const rHold = await hub.submitOp(cliA, signMemberOperation({
    hubId: hub.rules.hubId, account: acctA.number, sequence: ++seqA, maxFee: '1000',
    op: { t: 'holdOpen', payee: acctBNum, amount: '3000000' }, privateKey: nodeAKeys.privateKey,
  }), { autoRunRound: true });
  if (!rHold.ok) throw new Error(rHold.error);
  const holdNum = rHold.hold;
  console.log(`    Node B onboarded off-ledger via \`pay\` -> Account #${acctBNum} | Hold #${holdNum} opened (3,000,000 drops credit)`);

  // ── 2. 100 P2P ILP Packets at Wire Speed (ZERO Hub Rounds!) ──────────────
  const { payer, payee } = createPeerPair({
    hubId: hub.rules.hubId,
    hold: holdNum,
    holdAmount: '3000000',
    payerKeys: nodeAKeys,
    payeeKeys: nodeBKeys,
    maxPacketHoldMs: hub.rules.maxPacketHoldMs,
    marginMs: hub.rules.marginMs,
  });

  const heightBefore = (await hub.query(cliA, { t: 'info' })).height;
  const t0 = Date.now();
  for (let i = 1; i <= 100; i++) {
    const shouldReject = i % 20 === 0; // 5 rejects, 95 fulfills
    const pkt = makeIlpPrepare({ amount: 10000, destination: `g.dassie.nodeB.pkt.${i}`, nowMs: now });
    const prep = payer.preparePacket({ ilpPrepareBuf: pkt.ilpPrepareBuf, nowMs: now });
    const recv = await payee.receivePrepare({
      ilpPrepareBuf: prep.ilpPrepareBuf,
      commitmentBytes: prep.commitmentBytes,
      nowMs: now,
      handler: () => shouldReject
        ? IlpPacket.serializeIlpReject({ code: 'T00', triggeredBy: 'g.dassie.nodeB', message: 'simulated transient reject', data: Buffer.alloc(0) })
        : IlpPacket.serializeIlpFulfill({ fulfillment: pkt.fulfillment, data: Buffer.alloc(0) }),
    });
    const handled = payer.handleReply({
      sequence: prep.sequence,
      ilpReplyBuf: recv.ilpReplyBuf,
      releaseBytes: recv.releaseBytes || null,
    });
    if (handled.fulfilled) {
      payee.acceptClaim(handled.claimBytes);
    } else if (!handled.releaseVerified) {
      throw new Error(`Expected verified Protocol v2 Signed<Release> at packet ${i}`);
    }
  }
  const p2pMs = Date.now() - t0;
  const heightAfterP2p = (await hub.query(cliA, { t: 'info' })).height;
  console.log(`[3] Routed 100 P2P ILP packets (${payer.stats.fulfilled} fulfilled, ${payer.stats.rejected} rejected w/ Signed<Release>) in ${p2pMs} ms`);
  console.log(`    Hub consensus rounds consumed during all 100 packets: ${heightAfterP2p - heightBefore} (zero per-packet consensus!)`);

  // Settle all 95 fulfilled packets in 1 single `redeem` on the 5-of-7 Evernode Hub.
  const rRedeem = await hub.submitOp(cliB, payee.buildRedeemOp({
    account: acctBNum, sequence: ++seqB, maxFee: '1000',
  }), { autoRunRound: true });
  if (!rRedeem.ok) throw new Error(rRedeem.error);
  payer.onRedeemConfirmed({ redeemedTotal: payee.latestClaim.value.total, newRemaining: rRedeem.remaining });
  payee.onRedeemConfirmed({ redeemedTotal: payee.latestClaim.value.total, redeemedThrough: payee.latestClaim.value.through, newRemaining: rRedeem.remaining });
  console.log(`    1 single \`redeem\` settled +${rRedeem.credited} drops to Node B (hold remaining=${rRedeem.remaining} drops)`);

  // ── 3. Uncooperative Payer `Claim` + Protocol v2 `Dispute` ───────────────
  // Packet 101: fulfilled, but Node A "goes dark" (no Signed<Claim> sent).
  const p101 = makeIlpPrepare({ amount: 50000, destination: 'g.dassie.nodeB.uncoop.101', nowMs: now });
  const prep101 = payer.preparePacket({ ilpPrepareBuf: p101.ilpPrepareBuf, nowMs: now });
  await payee.receivePrepare({
    ilpPrepareBuf: prep101.ilpPrepareBuf, commitmentBytes: prep101.commitmentBytes, nowMs: now,
    handler: () => IlpPacket.serializeIlpFulfill({ fulfillment: p101.fulfillment, data: Buffer.alloc(0) }),
  });

  // Packet 102: rejected with Signed<Release>, yet malicious Node B later submits it in a `claim`!
  const p102 = makeIlpPrepare({ amount: 40000, destination: 'g.dassie.nodeB.released.102', nowMs: now });
  const prep102 = payer.preparePacket({ ilpPrepareBuf: p102.ilpPrepareBuf, nowMs: now });
  const recv102 = await payee.receivePrepare({
    ilpPrepareBuf: prep102.ilpPrepareBuf, commitmentBytes: prep102.commitmentBytes, nowMs: now,
    handler: () => IlpPacket.serializeIlpReject({ code: 'T00', triggeredBy: 'g.dassie.nodeB', message: 'rejected', data: Buffer.alloc(0) }),
  });
  payer.handleReply({ sequence: prep102.sequence, ilpReplyBuf: recv102.ilpReplyBuf, releaseBytes: recv102.releaseBytes });

  const rClaim = await hub.submitOp(cliB, payee.buildClaimOp({
    account: acctBNum, sequence: ++seqB, maxFee: '1000',
    extraItems: [{ commitment: prep102.signedCommitment, fulfillment: p102.fulfillment }],
  }), { autoRunRound: true });
  if (!rClaim.ok) throw new Error(rClaim.error);

  const rDispute = await hub.submitOp(cliA, payer.buildDisputeOp({
    account: acctA.number, sequence: ++seqA, maxFee: '1000', sequences: [prep102.sequence],
  }), { autoRunRound: true });
  if (!rDispute.ok) throw new Error(rDispute.error);

  // Advance clock past `holdNoticeMs` so honest #101 matures to Node B.
  now += hub.rules.holdNoticeMs + 1000;
  await hub.cluster.runRound();
  const bAfterDispute = (await hub.query(cliB, { t: 'account', number: acctBNum })).account;
  console.log(`[4] Protocol v2 Dispute defeated dishonest claim of released packet #102 (returned ${rDispute.disputedReturned} drops to Hold)`);
  console.log(`    Honest uncooperative packet #101 (+50,000 drops) matured after holdNoticeMs -> Node B balance=${bAfterDispute.balance} drops`);

  // ── 4. Autonomous Evernode EVR Renewal & Last Will -> §9 Shutdown ────────
  // Advance 1.5 hours so host leases enter `leaseExtendAheadMoments` (2 moments = 2h).
  now += Math.floor(1.5 * 3600000);
  await hub.cluster.runRound();
  await hub.cluster.runRound();
  info = await hub.query(cliA, { t: 'info' });
  console.log(`[5] Evernode autonomous Xahau EVR lease renewals executed: ${info.stats.leaseRenewals} (remaining EVR=${info.evernode.evrBalance})`);

  // Drain remaining EVR & advance until quorum lease runway drops inside `lastWillSec` (3600s).
  hub.mockXahau.acct(hub.evrTreasuryAddress).evr = 0;
  now += Math.floor(1.1 * 3600000);
  await hub.cluster.runRound(); // triggers Last Will -> Shutdown announced
  now += hub.rules.shutdownNoticeMs + 1000;
  await hub.cluster.runRound(); // finalizes §9 Shutdown Payout Set & submits 5-of-7 XRPL payouts
  await hub.cluster.runRound(); // validates XRPL payouts on-ledger via BFT observation

  const ps = await hub.query(cliA, { t: 'payout_set' });
  const finalInfo = await hub.query(cliA, { t: 'info' });
  console.log(`[6] Evernode Last Will triggered §9 Orderly Shutdown -> Payout Set hash=${ps.payoutSetHash.slice(0, 16)}… (${ps.payoutSet.length} payouts)`);
  for (const p of ps.payoutSet) {
    console.log(`    Account #${p.account} -> ${p.destination} : ${p.amount} drops (XRPL escrow seq ${p.escrowSequence})`);
  }
  console.log(`    XRPL balances after shutdown: Node A=${hub.mockXrpl.balance(nodeAXrpl)} drops | Node B=${hub.mockXrpl.balance(nodeBXrpl)} drops`);
  console.log(`    Supply Invariant: ok=${finalInfo.supply.ok} | liabilities=${finalInfo.supply.totalLiabilities} <= escrowBacking=${finalInfo.supply.escrowBacking} | cluster forked=${hub.cluster.forked}\n`);

  await cliA.close();
  await cliB.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
