'use strict';

// A tiny in-memory stand-in for the Xahau ledger: XAH balances, an EVR IOU balance,
// payment channels with real claim-signature verification, multisigned submissions that
// are idempotent per intent (so N cluster nodes submitting the same tx behave like
// rippled returning tefALREADY/tefPAST_SEQ to all but one), validation on ledger close,
// an "instant fill" DEX for XAH->EVR, and Evernode-style leases that a host must be paid
// for in EVR.

const crypto = require('crypto');
const { verifyClaim } = require('../contract/src/core/claims');
const { iouValueToUnits, unitsToIouValue, decodeXrplCurrencyCode } = require('../contract/src/core/amounts');

const IOU_INTERNAL_SCALE = 12;
function iouKey(currency, issuer) { return `${decodeXrplCurrencyCode(currency)}:${issuer}`; }

class MockXahau {
  constructor({ evrIssuer = 'rEvernodee8dJLaFsujS6q1EiXvZYmHXr8', dropsPerEvr = 250000n } = {}) {
    this.evrIssuer = evrIssuer;
    this.dropsPerEvr = dropsPerEvr; // DEX price: 0.25 XAH per EVR
    this.ledgerIndex = 1;
    this.accounts = new Map(); // address -> { balance: bigint, evr: number }
    this.channels = new Map(); // id -> channel
    this.applied = new Map();  // dedupeKey -> result
    this.txByHash = new Map(); // hash -> { tx, resultCode, ledgerIndex }
    this.pendingValidation = [];
    this.validated = [];       // { hash, resultCode, ledgerIndex }
    this.leases = new Map();   // nodePubkey -> { host, expiresAt, evrPerMoment, momentMs }
    this.dexRates = new Map(); // assetId -> BigInt string scaled by 1e12
    this.log = [];
    // The clusters on this ledger, by account (sim/cluster.js registers them): how one cluster's
    // nodes reach another's in the simulator — "sim://<account>" endpoints.
    this.clusters = new Map();
  }
  // account_info, as far as the bridges need it: Domain, Flags (lsfDisableMaster), SignerList.
  accountInfo(addr) {
    const a = this.accounts.get(addr);
    return a ? { domain: a.domain || null, balance: a.balance.toString(), flags: a.flags || 0, signerList: a.signerList || null } : null;
  }

  // The ledger's clock, for channel expiries (a test may set `clock`).
  nowMs() { return this.clock ? this.clock() : Date.now(); }

  acct(addr) {
    if (!this.accounts.has(addr)) this.accounts.set(addr, { balance: 0n, evr: 0, ious: new Map(), flags: 0, signerList: null });
    return this.accounts.get(addr);
  }
  fund(addr, drops) { this.acct(addr).balance += BigInt(drops); }
  fundEvr(addr, evr) { this.acct(addr).evr += Number(evr); }
  fundIou(addr, currency, issuer, valueStr) {
    const a = this.acct(addr);
    const k = iouKey(currency, issuer);
    const delta = iouValueToUnits(String(valueStr), IOU_INTERNAL_SCALE);
    a.ious.set(k, (a.ious.get(k) || 0n) + delta);
  }
  balance(addr) { return this.acct(addr).balance; }
  evr(addr) { return this.acct(addr).evr; }
  iouUnits(addr, currency, issuer, scale = 6) {
    const raw = this.acct(addr).ious.get(iouKey(currency, issuer)) || 0n;
    if (scale === IOU_INTERNAL_SCALE) return raw;
    if (scale < IOU_INTERNAL_SCALE) return raw / (10n ** BigInt(IOU_INTERNAL_SCALE - scale));
    return raw * (10n ** BigInt(scale - IOU_INTERNAL_SCALE));
  }
  iouBalance(addr, currency, issuer) {
    const raw = this.acct(addr).ious.get(iouKey(currency, issuer)) || 0n;
    return unitsToIouValue(raw, IOU_INTERNAL_SCALE);
  }
  setDexRate(assetId, scaledRate) { this.dexRates.set(String(assetId), String(scaledRate)); }
  getDexRate(assetId) { return this.dexRates.get(String(assetId)) || null; }

  // Peer-side helper: open a channel to the connector (a normal single-signed tx).
  createChannel({ account, destination, amount, publicKey, settleDelay = 3600 }) {
    const a = this.acct(account);
    amount = BigInt(amount);
    if (a.balance < amount) throw new Error('tecUNFUNDED');
    a.balance -= amount;
    const id = crypto.createHash('sha256').update(`${account}|${destination}|${this.ledgerIndex}|${this.channels.size}`).digest('hex').toUpperCase();
    this.channels.set(id, { id, account, destination, amount, balance: 0n, publicKey, settleDelay, expiration: null });
    return id;
  }
  fundChannel(id, drops) {
    const ch = this.channels.get(id); const a = this.acct(ch.account);
    drops = BigInt(drops);
    if (a.balance < drops) throw new Error('tecUNFUNDED');
    a.balance -= drops; ch.amount += drops;
  }
  // Owner asks to close: sets expiration = now + settleDelay (the connector must redeem before then).
  requestClose(id, nowMs) {
    const ch = this.channels.get(id);
    ch.expiration = nowMs + ch.settleDelay * 1000;
  }
  // The channels paying `address` — and, with `both`, the ones it pays out of (account_objects
  // lists a channel for its source and its destination alike).
  accountChannels(address, { both = false } = {}) {
    return [...this.channels.values()].filter((c) => c.destination === address || (both && c.account === address)).map((c) => ({
      id: c.id, account: c.account, destination: c.destination, destinationTag: c.destinationTag === undefined ? null : c.destinationTag,
      amount: c.amount.toString(), balance: c.balance.toString(),
      publicKey: c.publicKey, settleDelay: c.settleDelay, expiration: c.expiration,
    }));
  }
  // A single-signed transaction from a peer's own account (its redemption of a claim, say).
  submitSingle(tx) {
    const hash = crypto.createHash('sha256').update(JSON.stringify(tx)).update(String(this.ledgerIndex)).update(String(this.txByHash.size)).digest('hex').toUpperCase();
    let resultCode = 'tesSUCCESS';
    try { this.apply(tx); } catch (e) { resultCode = e.message; }
    this.txByHash.set(hash, { tx, resultCode, ledgerIndex: this.ledgerIndex });
    if (resultCode === 'tesSUCCESS' || resultCode.startsWith('tec')) this.pendingValidation.push({ hash, resultCode });
    this.log.push({ ledgerIndex: this.ledgerIndex, type: tx.TransactionType, resultCode, hash });
    return { hash, resultCode };
  }

  // The cluster's multisigned submissions. `dedupeKey` (the intent id) makes the call
  // idempotent across nodes, standing in for sequence-number collisions on a real ledger.
  submitMultisigned(tx, dedupeKey) {
    if (this.applied.has(dedupeKey)) return this.applied.get(dedupeKey);
    const hash = crypto.createHash('sha256').update(JSON.stringify(tx)).update(dedupeKey).digest('hex').toUpperCase();
    let resultCode = 'tesSUCCESS';
    try { this.apply(tx); } catch (e) { resultCode = e.message; }
    const result = { hash, resultCode };
    this.applied.set(dedupeKey, result);
    this.txByHash.set(hash, { tx, resultCode, ledgerIndex: this.ledgerIndex });
    if (resultCode === 'tesSUCCESS' || resultCode.startsWith('tec')) this.pendingValidation.push({ hash, resultCode });
    this.log.push({ ledgerIndex: this.ledgerIndex, type: tx.TransactionType, resultCode, hash });
    return result;
  }

  apply(tx) {
    const from = this.acct(tx.Account);
    const fee = BigInt(tx.Fee || 0);
    switch (tx.TransactionType) {
      case 'Payment': {
        if (typeof tx.Amount === 'string') {
          const amt = BigInt(tx.Amount);
          if (from.balance < amt + fee) throw new Error('tecUNFUNDED_PAYMENT');
          from.balance -= amt + fee;
          this.acct(tx.Destination).balance += amt;
        } else if (tx.Amount && tx.Amount.currency === 'EVR' && (!tx.Amount.issuer || tx.Amount.issuer === this.evrIssuer)) {
          const v = Number(tx.Amount.value);
          if (from.evr < v) throw new Error('tecPATH_PARTIAL');
          if (from.balance < fee) throw new Error('tecUNFUNDED_PAYMENT');
          from.evr -= v; from.balance -= fee;
          this.acct(tx.Destination).evr += v;
        } else if (tx.Amount && typeof tx.Amount === 'object' && tx.Amount.currency && tx.Amount.issuer && tx.Amount.value !== undefined) {
          const k = iouKey(tx.Amount.currency, tx.Amount.issuer);
          const amt = iouValueToUnits(String(tx.Amount.value), IOU_INTERNAL_SCALE);
          if (amt <= 0n) throw new Error('temBAD_AMOUNT');
          if (from.balance < fee) throw new Error('tecUNFUNDED_PAYMENT');
          const cur = from.ious.get(k) || 0n;
          if (cur < amt) throw new Error('tecPATH_PARTIAL');
          from.ious.set(k, cur - amt);
          from.balance -= fee;
          const dst = this.acct(tx.Destination);
          dst.ious.set(k, (dst.ious.get(k) || 0n) + amt);
        } else throw new Error('temBAD_AMOUNT');
        return;
      }
      case 'PaymentChannelCreate': {
        const amt = BigInt(tx.Amount);
        if (from.balance < amt + fee + 200000n) throw new Error('tecUNFUNDED');
        from.balance -= amt + fee;
        const id = crypto.createHash('sha256').update(`${tx.Account}|${tx.Destination}|${this.ledgerIndex}|${this.channels.size}|${tx.Memos ? JSON.stringify(tx.Memos) : ''}`).digest('hex').toUpperCase();
        this.channels.set(id, { id, account: tx.Account, destination: tx.Destination, destinationTag: tx.DestinationTag, amount: amt, balance: 0n, publicKey: tx.PublicKey, settleDelay: tx.SettleDelay, expiration: null });
        return;
      }
      case 'PaymentChannelFund': {
        const ch = this.channels.get(tx.Channel);
        if (!ch) throw new Error('tecNO_ENTRY');
        if (tx.Account !== ch.account) throw new Error('tecNO_PERMISSION');
        const amt = BigInt(tx.Amount);
        if (from.balance < amt + fee) throw new Error('tecUNFUNDED');
        from.balance -= amt + fee; ch.amount += amt;
        return;
      }
      case 'PaymentChannelClaim': {
        const ch = this.channels.get(tx.Channel);
        if (!ch) throw new Error('tecNO_ENTRY');
        if (tx.Account !== ch.destination && tx.Account !== ch.account) throw new Error('tecNO_PERMISSION');
        // An expired channel is closed by any transaction that touches it: the remainder goes home.
        if (ch.expiration && ch.expiration <= this.nowMs()) { from.balance -= fee; this.acct(ch.account).balance += ch.amount - ch.balance; this.channels.delete(ch.id); return; }
        if (tx.Balance !== undefined) {
          const balance = BigInt(tx.Balance);
          const amount = BigInt(tx.Amount || tx.Balance);
          if (tx.Account !== ch.account) {
            if (!verifyClaim({ channel: tx.Channel, amount: amount.toString(), signature: tx.Signature, publicKey: tx.PublicKey })) throw new Error('temBAD_SIGNATURE');
            if (tx.PublicKey !== ch.publicKey) throw new Error('temBAD_SIGNER');
          }
          if (balance > amount || balance > ch.amount) throw new Error('tecUNFUNDED_PAYMENT');
          if (balance <= ch.balance) throw new Error('tecUNFUNDED_PAYMENT');
          const delta = balance - ch.balance;
          ch.balance = balance;
          this.acct(ch.destination).balance += delta;
        }
        from.balance -= fee;
        // tfClose from the destination closes at once: the unclaimed remainder goes back to the owner.
        if ((Number(tx.Flags || 0) & 0x00020000) && tx.Account === ch.destination) {
          this.acct(ch.account).balance += ch.amount - ch.balance;
          this.channels.delete(ch.id);
        } else if ((Number(tx.Flags || 0) & 0x00020000) && tx.Account === ch.account) {
          // From the source: at once when drained, else the expiry is set a settle delay out.
          if (ch.balance === ch.amount) this.channels.delete(ch.id);
          else if (!ch.expiration) ch.expiration = this.nowMs() + ch.settleDelay * 1000;
        }
        return;
      }
      case 'AccountSet': {
        if (tx.Domain !== undefined) from.domain = Buffer.from(String(tx.Domain), 'hex').toString('utf8');
        if (Number(tx.SetFlag) === 1) from.flags = (from.flags || 0) | 0x00020000;
        if (Number(tx.ClearFlag) === 1) from.flags = (from.flags || 0) & ~0x00020000;
        if (Number(tx.SetFlag) === 4) from.flags = (from.flags || 0) | 0x00100000;
        if (Number(tx.ClearFlag) === 4) from.flags = (from.flags || 0) & ~0x00100000;
        from.balance -= fee;
        return;
      }
      case 'SignerListSet': {
        const q = Number(tx.SignerQuorum) || 0;
        from.signerList = q > 0
          ? { SignerQuorum: q, SignerEntries: Array.isArray(tx.SignerEntries) ? tx.SignerEntries.slice() : [] }
          : null;
        from.balance -= fee;
        return;
      }
      case 'OfferCreate': {
        // Instant-fill DEX: sell TakerGets XAH for EVR at the fixed price; IOC semantics.
        const gets = BigInt(tx.TakerGets);
        if (from.balance < gets + fee) throw new Error('tecUNFUNDED_OFFER');
        const evrOut = Number(gets / this.dropsPerEvr);
        if (evrOut < Number(tx.TakerPays.value)) throw new Error('tecKILLED'); // limit not met
        from.balance -= gets + fee;
        from.evr += evrOut;
        return;
      }
      default:
        throw new Error('temUNKNOWN');
    }
  }

  // Leases: a node's hosting runs out at `expiresAt` unless the tenant pays the host. A host
  // with `refuse` set will not take the payment (its hook rejects it), as a host that has gone
  // inactive on the Evernode registry would.
  addLease(nodePubkey, { host, expiresAt, evrPerMoment = 2, momentMs = 3600000, refuse = false }) {
    this.leases.set(nodePubkey, { host, expiresAt, evrPerMoment, momentMs, refuse });
  }
  extendLease(tenant, nodePubkey, moments, dedupeKey) {
    const lease = this.leases.get(nodePubkey);
    if (!lease) throw new Error('no lease');
    if (lease.refuse) {
      if (this.applied.has(dedupeKey)) return this.applied.get(dedupeKey);
      const result = { hash: crypto.createHash('sha256').update(dedupeKey).digest('hex').toUpperCase(), resultCode: 'tecHOOK_REJECTED' };
      this.applied.set(dedupeKey, result);
      this.log.push({ ledgerIndex: this.ledgerIndex, type: 'Payment', resultCode: result.resultCode, hash: result.hash, lease: nodePubkey });
      return result;
    }
    const fresh = !this.applied.has(dedupeKey); // N nodes submit the same renewal: one payment, one extension
    const res = this.submitMultisigned({
      TransactionType: 'Payment', Account: tenant, Destination: lease.host, Fee: '12',
      Amount: { currency: 'EVR', issuer: this.evrIssuer, value: String(lease.evrPerMoment * moments) },
      Memos: [{ type: 'evnExtendLease', data: nodePubkey }],
    }, dedupeKey);
    if (fresh && res.resultCode === 'tesSUCCESS') lease.expiresAt += moments * lease.momentMs;
    return res;
  }

  // account_tx, as far as the bridges need it: validated transactions touching `address`
  // (as sender or destination) from `fromLedger` on, oldest first.
  accountTx(address, fromLedger = -1) {
    const out = [];
    for (const v of this.validated) {
      const rec = this.txByHash.get(v.hash);
      if (!rec || v.ledgerIndex < fromLedger) continue;
      const tx = rec.tx;
      if (tx.Account !== address && tx.Destination !== address) continue;
      out.push({
        tx: { ...tx, hash: v.hash },
        meta: {
          TransactionResult: v.resultCode,
          delivered_amount: (typeof tx.Amount === 'string' || (tx.Amount && typeof tx.Amount === 'object')) ? tx.Amount : undefined,
        },
        validated: true,
        ledger_index: v.ledgerIndex,
      });
    }
    return out;
  }

  close() {
    this.ledgerIndex += 1;
    for (const v of this.pendingValidation.splice(0)) this.validated.push({ ...v, ledgerIndex: this.ledgerIndex });
  }
  validatedSince(ledgerIndex) {
    return this.validated.filter((v) => v.ledgerIndex > ledgerIndex);
  }
}

module.exports = { MockXahau };
