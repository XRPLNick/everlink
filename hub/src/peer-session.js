'use strict';

// Peer-to-peer ILP packet settlement over a Dassie Settlement Hub Hold.
//
// Implements `spec/designs/settlement-hubs.md` §6 and Protocol v2 signed rejects
// (`spec/decisions/signed-rejects.md`):
//   * "The hold is the credit, all of it and nothing more."
//   * Packets travel directly peer-to-peer at wire speed (ZERO hub consensus rounds per packet):
//       1. Payer attaches 128-byte `Signed<Commitment>` to `IlpPrepare`.
//       2. Payee verifies commitment against `IlpPrepare` + remaining hold credit and forwards/handles it.
//       3. On `IlpFulfill`, payee retains `{ commitment, fulfillment }` backup; payer replies with
//          88-byte cumulative `Signed<Claim>(hold, total, through)`.
//       4. On `IlpReject`, payee signs 88-byte `Signed<Release>(hold, sequence, expiry)` so payer can
//          reclaim hold credit immediately and `dispute` any dishonest `claim` later.
//       5. Periodically (or on close), payee settles N fulfilled packets in 1 single hub `redeem` op.

const crypto = require('crypto');
const IlpPacket = require('ilp-packet');
const TYPE_ILP_FULFILL = (IlpPacket.Type && IlpPacket.Type.TYPE_ILP_FULFILL) || IlpPacket.TYPE_ILP_FULFILL || 13;
const { toBuf } = require('./digest');
const {
  signCommitment, verifyCommitment, encodeSignedCommitment, decodeSignedCommitment,
  signClaim, verifyClaim, encodeSignedClaim, decodeSignedClaim,
  releaseOf, signRelease, verifyRelease, encodeSignedRelease, decodeSignedRelease,
  isFulfilledBy,
} = require('./promise');
const { signMemberOperation } = require('./ledger');

function toBig(v) {
  return typeof v === 'bigint' ? v : BigInt(String(v));
}

function serializeSignedClaimJson(sc) {
  return {
    value: {
      hold: toBig(sc.value.hold).toString(10),
      total: toBig(sc.value.total).toString(10),
      through: toBig(sc.value.through).toString(10),
    },
    signature: Buffer.from(toBuf(sc.signature, 64, 'claim signature')).toString('hex'),
  };
}

function serializeSignedCommitmentJson(sc) {
  return {
    value: {
      hold: toBig(sc.value.hold).toString(10),
      sequence: toBig(sc.value.sequence).toString(10),
      amount: toBig(sc.value.amount).toString(10),
      condition: Buffer.from(toBuf(sc.value.condition, 32, 'condition')).toString('hex'),
      expiry: toBig(sc.value.expiry).toString(10),
    },
    signature: Buffer.from(toBuf(sc.signature, 64, 'commitment signature')).toString('hex'),
  };
}

function serializeFulfilledJson({ commitment, fulfillment }) {
  return {
    commitment: serializeSignedCommitmentJson(commitment),
    fulfillment: Buffer.from(toBuf(fulfillment, 32, 'fulfillment')).toString('hex'),
  };
}

function serializeSignedReleaseJson(sr) {
  return {
    value: {
      hold: toBig(sr.value.hold).toString(10),
      sequence: toBig(sr.value.sequence).toString(10),
      expiry: toBig(sr.value.expiry).toString(10),
    },
    signature: Buffer.from(toBuf(sr.signature, 64, 'release signature')).toString('hex'),
  };
}

class HubPayerSession {
  constructor({
    hubId,
    hold,
    holdAmount,
    payerPrivateKey,
    payerPublicKey,
    payeePublicKey,
    maxPacketHoldMs = 30000,
    marginMs = 5000,
    initialSequence = 0n,
    initialOwedTotal = 0n,
    initialThrough = 0n,
    initialSettledTotal = 0n,
  }) {
    this.hubId = toBuf(hubId, 32, 'hubId');
    this.hold = toBig(hold);
    this.holdRemaining = toBig(holdAmount);
    this.payerPrivateKey = payerPrivateKey;
    this.payerPublicKey = toBuf(payerPublicKey, 32, 'payerPublicKey');
    this.payeePublicKey = toBuf(payeePublicKey, 32, 'payeePublicKey');
    this.maxPacketHoldMs = Number(maxPacketHoldMs);
    this.marginMs = Number(marginMs);

    this.sequence = toBig(initialSequence);
    this.owedTotal = toBig(initialOwedTotal);
    this.settledTotal = toBig(initialSettledTotal);
    this.through = toBig(initialThrough);
    this.inFlight = new Map();       // seqStr -> { sequence, amount, expiry, signedCommitment }
    this.inFlightTotal = 0n;
    this.releases = new Map();       // seqStr -> Signed<Release>
    this.latestClaim = null;
    this.stats = { prepared: 0, fulfilled: 0, rejected: 0, releasesStored: 0 };
  }

  availableCredit() {
    const unsettledOwed = this.owedTotal - this.settledTotal;
    const used = unsettledOwed + this.inFlightTotal;
    return this.holdRemaining > used ? this.holdRemaining - used : 0n;
  }

  onRedeemConfirmed({ redeemedTotal, newRemaining }) {
    this.settledTotal = toBig(redeemedTotal);
    this.holdRemaining = toBig(newRemaining);
  }

  preparePacket({ ilpPrepareBuf, nowMs = Date.now() }) {
    const prepare = IlpPacket.deserializeIlpPrepare(ilpPrepareBuf);
    const amount = BigInt(prepare.amount);
    if (amount > this.availableCredit()) {
      throw new Error(`insufficient hold credit: need ${amount}, available ${this.availableCredit()}`);
    }
    const prepareExpMs = prepare.expiresAt.getTime();
    const expiry = BigInt(prepareExpMs - this.marginMs);
    if (expiry <= BigInt(nowMs)) throw new Error('ILP Prepare expires too soon after marginMs');
    if (expiry > BigInt(nowMs + this.maxPacketHoldMs)) {
      throw new Error(`commitment expiry exceeds maxPacketHoldMs (${this.maxPacketHoldMs})`);
    }

    this.sequence += 1n;
    const seq = this.sequence;
    const signedCommitment = signCommitment({
      hold: this.hold,
      sequence: seq,
      amount,
      condition: prepare.executionCondition,
      expiry,
    }, this.hubId, this.payerPrivateKey);

    this.inFlight.set(seq.toString(10), { sequence: seq, amount, expiry, signedCommitment });
    this.inFlightTotal += amount;
    this.stats.prepared += 1;

    return {
      sequence: seq,
      amount,
      expiry,
      ilpPrepareBuf,
      signedCommitment,
      commitmentBytes: encodeSignedCommitment(signedCommitment),
    };
  }

  handleReply({ sequence, ilpReplyBuf, signedRelease = null, releaseBytes = null }) {
    const key = toBig(sequence).toString(10);
    const entry = this.inFlight.get(key);
    if (!entry) throw new Error(`no in-flight commitment for sequence ${key}`);
    this.inFlight.delete(key);
    this.inFlightTotal -= entry.amount;

    const pkt = IlpPacket.deserializeIlpPacket(ilpReplyBuf);
    if (pkt.type === TYPE_ILP_FULFILL) {
      if (!isFulfilledBy(entry.signedCommitment.value, pkt.data.fulfillment)) {
        throw new Error(`invalid fulfillment preimage for sequence ${key}`);
      }
      this.owedTotal += entry.amount;
      if (entry.sequence > this.through) this.through = entry.sequence;
      const signedClaim = signClaim({
        hold: this.hold,
        total: this.owedTotal,
        through: this.through,
      }, this.hubId, this.payerPrivateKey);
      this.latestClaim = signedClaim;
      this.stats.fulfilled += 1;
      return {
        fulfilled: true,
        fulfillment: pkt.data.fulfillment,
        signedClaim,
        claimBytes: encodeSignedClaim(signedClaim),
      };
    }

    // IlpReject: verify Protocol v2 Signed<Release> so hold credit is provably freed.
    let sr = signedRelease;
    if (!sr && releaseBytes) sr = decodeSignedRelease(releaseBytes);
    let releaseVerified = false;
    if (sr && verifyRelease(sr, this.hubId, this.payeePublicKey)) {
      if (
        toBig(sr.value.hold) === this.hold
        && toBig(sr.value.sequence) === entry.sequence
        && toBig(sr.value.expiry) === entry.expiry
      ) {
        releaseVerified = true;
        this.releases.set(key, sr);
        this.stats.releasesStored += 1;
      }
    }
    this.stats.rejected += 1;
    return {
      fulfilled: false,
      reject: pkt.data,
      releaseVerified,
      signedRelease: releaseVerified ? sr : null,
    };
  }

  buildDisputeOp({ account, sequence, maxFee = '1000', sequences = null }) {
    const keys = sequences
      ? sequences.map((s) => toBig(s).toString(10)).filter((k) => this.releases.has(k))
      : [...this.releases.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    if (!keys.length) throw new Error('no verified signed releases available for dispute');
    const releases = keys.map((k) => serializeSignedReleaseJson(this.releases.get(k)));
    return signMemberOperation({
      hubId: this.hubId,
      account,
      sequence,
      maxFee,
      op: { t: 'dispute', hold: Number(this.hold), releases },
      privateKey: this.payerPrivateKey,
    });
  }
}

class HubPayeeSession {
  constructor({
    hubId,
    hold,
    holdAmount,
    payeePrivateKey,
    payeePublicKey,
    payerPublicKey,
    maxPacketHoldMs = 30000,
    clockPrecisionMs = 2000,
    initialRedeemedTotal = 0n,
    initialRedeemedThrough = 0n,
  }) {
    this.hubId = toBuf(hubId, 32, 'hubId');
    this.hold = toBig(hold);
    this.holdRemaining = toBig(holdAmount);
    this.payeePrivateKey = payeePrivateKey;
    this.payeePublicKey = toBuf(payeePublicKey, 32, 'payeePublicKey');
    this.payerPublicKey = toBuf(payerPublicKey, 32, 'payerPublicKey');
    this.maxPacketHoldMs = Number(maxPacketHoldMs);
    this.clockPrecisionMs = Number(clockPrecisionMs);

    this.redeemedTotal = toBig(initialRedeemedTotal);
    this.redeemedThrough = toBig(initialRedeemedThrough);
    this.expectedTotal = toBig(initialRedeemedTotal);
    this.inFlight = new Map();
    this.inFlightTotal = 0n;
    this.unredeemedFulfilled = new Map(); // seqStr -> { commitment, fulfillment }
    this.releasedSeqs = new Map();        // seqStr -> expiry (BigInt)
    this.latestClaim = null;
    this.stats = { received: 0, fulfilled: 0, rejected: 0, claimsAccepted: 0 };
  }

  availableCredit() {
    const used = (this.expectedTotal - this.redeemedTotal) + this.inFlightTotal;
    return this.holdRemaining > used ? this.holdRemaining - used : 0n;
  }

  onRedeemConfirmed({ redeemedTotal, redeemedThrough, newRemaining }) {
    this.redeemedTotal = toBig(redeemedTotal);
    this.redeemedThrough = toBig(redeemedThrough);
    this.holdRemaining = toBig(newRemaining);
    for (const seqStr of [...this.unredeemedFulfilled.keys()]) {
      if (BigInt(seqStr) <= this.redeemedThrough) this.unredeemedFulfilled.delete(seqStr);
    }
  }

  async receivePrepare({ ilpPrepareBuf, signedCommitment = null, commitmentBytes = null, nowMs = Date.now(), handler }) {
    this.stats.received += 1;
    const rejectWith = (code, message) => ({
      ok: false,
      fulfilled: false,
      error: message,
      ilpReplyBuf: IlpPacket.serializeIlpReject({
        code,
        triggeredBy: 'g.dassie.hub.payee',
        message,
        data: Buffer.alloc(0),
      }),
      signedRelease: null,
    });

    let sc = signedCommitment;
    try {
      if (!sc && commitmentBytes) sc = decodeSignedCommitment(commitmentBytes);
    } catch (e) {
      return rejectWith('F00', `malformed commitment: ${e.message}`);
    }
    if (!sc || !verifyCommitment(sc, this.hubId, this.payerPublicKey)) {
      return rejectWith('F00', 'invalid commitment signature');
    }

    const prepare = IlpPacket.deserializeIlpPrepare(ilpPrepareBuf);
    const c = sc.value;
    if (toBig(c.hold) !== this.hold) return rejectWith('F00', 'commitment hold mismatch');
    if (toBig(c.amount) !== BigInt(prepare.amount)) return rejectWith('F00', 'commitment amount mismatch');
    if (!crypto.timingSafeEqual(toBuf(c.condition, 32, 'condition'), prepare.executionCondition)) {
      return rejectWith('F00', 'commitment condition mismatch');
    }
    const nowBig = BigInt(nowMs);
    if (toBig(c.expiry) <= nowBig) return rejectWith('R00', 'commitment already expired');
    if (toBig(c.expiry) > nowBig + BigInt(this.maxPacketHoldMs + this.clockPrecisionMs)) {
      return rejectWith('R00', 'commitment expiry exceeds maxPacketHoldMs');
    }

    const seq = toBig(c.sequence);
    const seqStr = seq.toString(10);
    if (seq <= this.redeemedThrough || this.inFlight.has(seqStr) || this.unredeemedFulfilled.has(seqStr)) {
      return rejectWith('F00', `duplicate or already-redeemed sequence ${seqStr}`);
    }
    const relExp = this.releasedSeqs.get(seqStr);
    if (relExp !== undefined && nowBig < relExp) {
      return rejectWith('F00', `sequence ${seqStr} was released and has not expired`);
    }
    if (toBig(c.amount) > this.availableCredit()) {
      return rejectWith('T04', 'insufficient hold credit');
    }

    const amt = toBig(c.amount);
    this.inFlight.set(seqStr, { amount: amt, commitment: sc });
    this.inFlightTotal += amt;

    let ilpReplyBuf;
    try {
      ilpReplyBuf = await handler(ilpPrepareBuf, prepare);
    } catch (e) {
      ilpReplyBuf = IlpPacket.serializeIlpReject({
        code: 'T00',
        triggeredBy: 'g.dassie.hub.payee',
        message: e && e.message ? e.message : 'handler error',
        data: Buffer.alloc(0),
      });
    } finally {
      this.inFlight.delete(seqStr);
      this.inFlightTotal -= amt;
    }

    const pkt = IlpPacket.deserializeIlpPacket(ilpReplyBuf);
    if (pkt.type === TYPE_ILP_FULFILL) {
      if (!isFulfilledBy(c, pkt.data.fulfillment)) {
        return rejectWith('F05', 'handler returned non-matching fulfillment');
      }
      this.unredeemedFulfilled.set(seqStr, { commitment: sc, fulfillment: Buffer.from(pkt.data.fulfillment) });
      this.expectedTotal += amt;
      this.stats.fulfilled += 1;
      return { ok: true, fulfilled: true, ilpReplyBuf, signedRelease: null };
    }

    // Reject path: issue Protocol v2 Signed<Release>.
    this.releasedSeqs.set(seqStr, toBig(c.expiry));
    const signedRelease = signRelease(releaseOf(c), this.hubId, this.payeePrivateKey);
    this.stats.rejected += 1;
    return {
      ok: true,
      fulfilled: false,
      ilpReplyBuf,
      signedRelease,
      releaseBytes: encodeSignedRelease(signedRelease),
    };
  }

  acceptClaim(signedClaimOrBytes) {
    const sc = (Buffer.isBuffer(signedClaimOrBytes) || typeof signedClaimOrBytes === 'string')
      ? decodeSignedClaim(signedClaimOrBytes)
      : signedClaimOrBytes;
    if (!sc || !verifyClaim(sc, this.hubId, this.payerPublicKey)) {
      throw new Error('invalid claim signature');
    }
    if (toBig(sc.value.hold) !== this.hold) throw new Error('claim hold mismatch');
    const total = toBig(sc.value.total);
    const through = toBig(sc.value.through);
    if (this.latestClaim) {
      if (total < toBig(this.latestClaim.value.total) || through < toBig(this.latestClaim.value.through)) {
        throw new Error('claim regressed');
      }
    }
    // Sum of unredeemed packets strictly above `through` that aren't covered yet by this claim.
    let aboveThrough = 0n;
    for (const [seqStr, item] of this.unredeemedFulfilled.entries()) {
      if (BigInt(seqStr) > through) aboveThrough += toBig(item.commitment.value.amount);
    }
    const minExpected = this.expectedTotal - aboveThrough;
    if (total < minExpected) {
      throw new Error(`claim underpays: got ${total}, expected at least ${minExpected}`);
    }

    this.latestClaim = sc;
    for (const seqStr of [...this.unredeemedFulfilled.keys()]) {
      if (BigInt(seqStr) <= through) this.unredeemedFulfilled.delete(seqStr);
    }
    this.stats.claimsAccepted += 1;
    return { accepted: true, total, through, unredeemedLeft: this.unredeemedFulfilled.size };
  }

  buildRedeemOp({ account, sequence, maxFee = '1000' }) {
    if (!this.latestClaim) throw new Error('no accepted claim to redeem');
    return signMemberOperation({
      hubId: this.hubId,
      account,
      sequence,
      maxFee,
      op: { t: 'redeem', signedClaim: serializeSignedClaimJson(this.latestClaim) },
      privateKey: this.payeePrivateKey,
    });
  }

  buildClaimOp({ account, sequence, maxFee = '1000', maxItems = 1024, extraItems = [] }) {
    const items = [...this.unredeemedFulfilled.entries()]
      .sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : 1))
      .slice(0, maxItems)
      .map(([, item]) => serializeFulfilledJson(item));
    for (const ex of extraItems) items.push(serializeFulfilledJson(ex));
    if (!items.length) throw new Error('no unredeemed fulfilled commitments to claim');
    return signMemberOperation({
      hubId: this.hubId,
      account,
      sequence,
      maxFee,
      op: { t: 'claim', hold: Number(this.hold), fulfilled: items },
      privateKey: this.payeePrivateKey,
    });
  }
}

function createPeerPair({
  hubId,
  hold,
  holdAmount,
  payerKeys,
  payeeKeys,
  maxPacketHoldMs = 30000,
  marginMs = 5000,
  clockPrecisionMs = 2000,
}) {
  const payer = new HubPayerSession({
    hubId,
    hold,
    holdAmount,
    payerPrivateKey: payerKeys.privateKey,
    payerPublicKey: payerKeys.publicKey,
    payeePublicKey: payeeKeys.publicKey,
    maxPacketHoldMs,
    marginMs,
  });
  const payee = new HubPayeeSession({
    hubId,
    hold,
    holdAmount,
    payeePrivateKey: payeeKeys.privateKey,
    payeePublicKey: payeeKeys.publicKey,
    payerPublicKey: payerKeys.publicKey,
    maxPacketHoldMs,
    clockPrecisionMs,
  });
  return { payer, payee };
}

module.exports = {
  HubPayerSession,
  HubPayeeSession,
  createPeerPair,
  serializeSignedClaimJson,
  serializeSignedCommitmentJson,
  serializeFulfilledJson,
  serializeSignedReleaseJson,
};
