'use strict';

// ilp-plugin-hotpocket: an ILP "plugin" (the interface ilp-protocol-stream and friends
// expect: connect/disconnect/isConnected/sendData/registerDataHandler) that talks to a
// Everlink cluster over the HotPocket user channel.
//
// * sendData(prepare)  -> submits {"t":"ilp"} as a contract input and resolves with the
//                         Fulfill/Reject the contract emits for that id (or a locally
//                         generated R00 reject at the packet's expiry).
// * incoming Prepares  -> the contract forwards packets addressed to us as outputs; they
//                         are handed to the registered data handler and its reply is sent
//                         back under the same id.
// * settlement         -> sendClaim() streams signed payment-channel claims to fund our
//                         balance; setPayoutAddress() tells the connector where to pay us.
// * liquidity          -> depositLiquidity() turns balance into shares of the connector's
//                         pool, withdrawLiquidity() turns them back; getPool() reads the pool.
//
// The HotPocket client is injected (`createClient`) so the same plugin runs against the
// real hotpocket-js-client or the in-process simulator.

const EventEmitter = require('events');
const crypto = require('crypto');
const IlpPacket = require('ilp-packet');
const { signClaim, signBind } = require('./claims');

const OUTPUT_EVENT = 'contract_output';
const DEFAULT_TIMEOUT_GRACE_MS = 2000;
const SUBMIT_RETRIES = 20;
const SUBMIT_RETRY_MS = 500;
const REPLY_DRAIN_MS = 3000;
const LP_ANSWER_MS = 30000;
const CLAIM_ANSWER_MS = 30000;

class HotPocketPlugin extends EventEmitter {
  constructor({
    createClient, servers, keys, contractId = null, requiredConnectionCount = 1,
    claimTimeoutMs = CLAIM_ANSWER_MS, claimRedeemFn = null, autoRedeemOnClosing = true,
    redeemOnEveryClaim = false, payoutAccount = null, log = () => {},
  } = {}) {
    super();
    if (typeof createClient !== 'function') throw new Error('createClient({servers, keys, contractId}) is required');
    this._createClient = createClient;
    this._servers = servers;
    this._keys = keys;
    this._contractId = contractId;
    this._requiredConnectionCount = requiredConnectionCount;
    this._claimTimeoutMs = claimTimeoutMs;
    this._claimRedeemFn = typeof claimRedeemFn === 'function' ? claimRedeemFn : null;
    this._autoRedeemOnClosing = autoRedeemOnClosing !== false;
    this._redeemOnEveryClaim = redeemOnEveryClaim === true;
    this._payoutAccount = payoutAccount || null;
    this._log = log;
    this._client = null;
    this._connected = false;
    this._dataHandler = null;
    this._pending = new Map(); // id -> { resolve, timer }
    this._clientOpen = false;
    this._inflightReplies = 0;
    this._acks = new Map();    // `${CH}:${amount}` -> { resolve, reject, timer }
    this._lpWaiters = new Map(); // liquidity request id -> { resolve, reject, timer }
    this._latestClaims = new Map(); // channelId -> { ch, total, sig, publicKey, amt, asset, ledger, ts }
    this._redeemedTotals = new Map(); // channelId -> BigInt string
    this._seenOutputLedgers = new Set();
    this.publicKey = keys && keys.publicKey ? hex(keys.publicKey) : null;
  }

  // Latest cumulative signed claim seen on a given outbound channel (or all channels).
  getLatestClaim(channelId) {
    const rec = this._latestClaims.get(String(channelId || '').toUpperCase());
    return rec ? { ...rec } : null;
  }
  getAllLatestClaims() {
    return [...this._latestClaims.values()].map((r) => ({ ...r }));
  }

  // ---- ilp-plugin interface ------------------------------------------------------------

  async connect() {
    if (this._connected) return;
    this._client = await this._createClient({
      servers: this._servers, keys: this._keys, contractId: this._contractId, requiredConnectionCount: this._requiredConnectionCount,
    });
    this._client.on(OUTPUT_EVENT, (r) => this._onOutputs(r));
    // Diagnostics only: the real client reconnects on its own and tells us about it.
    if (typeof this._client.on === 'function') {
      this._client.on('connection_change', (server, action) => this._log(`connection ${action}: ${server}`));
      this._client.on('disconnect', () => this._log('client reports it gave up its connections'));
    }
    const ok = await this._client.connect();
    if (ok === false) throw new Error('could not connect to the connector cluster');
    this._connected = true;
    this._clientOpen = true;
    this._inflightReplies = 0;
    this.emit('connect');
  }

  async disconnect() {
    if (!this._connected) return;
    this._connected = false;
    for (const [id, p] of this._pending) { clearTimeout(p.timer); p.resolve(localReject('T00', 'plugin disconnected')); this._pending.delete(id); }
    // A liquidity request the connector has not answered may still be applied: say so, rather
    // than pass it off as a refusal.
    for (const w of this._lpWaiters.values()) { clearTimeout(w.timer); w.reject(new Error('plugin disconnected before the connector answered: outcome unknown')); }
    this._lpWaiters.clear();
    for (const w of this._acks.values()) { clearTimeout(w.timer); w.reject(new Error('plugin disconnected before claim_ack')); }
    this._acks.clear();
    // STREAM disconnects the plugin from inside its own packet handling (the peer's mirrored
    // ConnectionClose is what triggers it). Let replies that are already being produced go out
    // before the socket closes, otherwise the peer's packet sits at the connector until it
    // is rejected.
    const deadline = Date.now() + REPLY_DRAIN_MS;
    while (this._inflightReplies > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    this._clientOpen = false;
    this._seenOutputLedgers.clear();
    await this._client.close();
    this.emit('disconnect');
  }

  isConnected() { return this._connected; }

  registerDataHandler(handler) {
    if (this._dataHandler) throw new Error('data handler already registered');
    this._dataHandler = handler;
  }
  deregisterDataHandler() { this._dataHandler = null; }

  // Money handlers exist in the interface for legacy plugins; settlement here is explicit.
  registerMoneyHandler() {}
  deregisterMoneyHandler() {}
  async sendMoney() {}

  async sendData(buffer) {
    if (!this._connected) throw new Error('plugin not connected');
    const pkt = IlpPacket.deserializeIlpPacket(buffer);
    if (pkt.type !== IlpPacket.Type.TYPE_ILP_PREPARE) throw new Error('sendData expects an ILP Prepare');
    const id = crypto.randomBytes(8).toString('hex');
    const reply = new Promise((resolve) => {
      const ttl = Math.max(0, pkt.data.expiresAt.getTime() - Date.now()) + DEFAULT_TIMEOUT_GRACE_MS;
      const timer = setTimeout(() => {
        if (this._pending.delete(id)) resolve(localReject('R00', 'no reply from connector before expiry'));
      }, ttl);
      this._pending.set(id, { resolve, timer });
    });
    await this._submit({ t: 'ilp', id, p: buffer.toString('base64') });
    return reply;
  }

  // ---- settlement helpers --------------------------------------------------------------

  // Send a signed payment-channel claim (cumulative drops). Resolves with the claim_ack.
  // The first claim on a channel must also prove that we hold the channel's key (`bind`: the
  // channel key's signature over our HotPocket key), or the connector refuses it — so that a
  // claim seen on its way in cannot be presented first by someone else. With `privateKey` the
  // plugin signs both; with a ready `signature`, pass a ready `bind` too (signBind) at least once.
  async sendClaim({ channel, amount, privateKey, signature, bind }) {
    // What the connector would refuse at the door is refused here, so the ack always comes.
    if (!/^[0-9A-Fa-f]{64}$/.test(String(channel))) throw new Error('channel must be 64 hex characters');
    if (!/^[0-9]{1,20}$/.test(String(amount)) || BigInt(amount) > 0xffffffffffffffffn) throw new Error('amount must be a whole number of drops');
    const ch = String(channel).toUpperCase();
    const amt = String(amount);
    const sig = signature || signClaim({ channel: ch, amount: amt, privateKey });
    const bindSig = bind || (privateKey && this.publicKey ? signBind({ channel: ch, peerKey: this.publicKey, privateKey }) : undefined);
    const key = `${ch}:${amt}`;
    const waiter = {};
    const ack = new Promise((resolve, reject) => {
      waiter.resolve = resolve; waiter.reject = reject;
      waiter.timer = this._claimTimeoutMs > 0
        ? setTimeout(() => { this._acks.delete(key); reject(new Error('no claim_ack from the connector')); }, this._claimTimeoutMs)
        : null;
    });
    this._acks.set(key, waiter);
    const msg = { t: 'claim', ch, amt, sig };
    if (bindSig) msg.bind = bindSig;
    try { await this._submit(msg); } catch (e) { if (waiter.timer) clearTimeout(waiter.timer); this._acks.delete(key); throw e; }
    return ack;
  }
  // Where payouts go. With `channel: true` they come as claims on a payment channel the
  // connector opens from its account to that address (its threshold key is the channel's key):
  // `payout` events with status 'claim' carry the cumulative claim, which you redeem on the
  // ledger when you like (claimRedemptionTx builds the transaction); 'channel_open',
  // 'channel_closing' and 'channel_closed' tell you about the channel itself. Asked for each
  // time: a settle_to without the flag goes back to Payments.
  async setPayoutAddress(address, tag = null, { channel = false, asset = null } = {}) {
    if (!this._payoutAccount && address) this._payoutAccount = address;
    const msg = { t: 'settle_to', addr: address, tag, channel: !!channel };
    if (asset !== undefined && asset !== null) msg.asset = String(asset);
    return this._submit(msg);
  }
  async withdraw() { return this._submit({ t: 'withdraw' }); }
  async getInfo() { return this._read({ t: 'info' }); }
  async getBalance() { return this._read({ t: 'balance' }); }

  // ---- liquidity -------------------------------------------------------------------------
  //
  // Balance into shares of the connector's pool, and back (docs/money.md, "Liquidity
  // providers"). Each resolves with the connector's answer: {ok:true, ...figures} or
  // {ok:false, reason}. 'all' deposits the whole balance / sells every share that can be sold now.
  async depositLiquidity(drops = 'all') { return this._lp({ t: 'lp', deposit: String(drops) }); }
  async withdrawLiquidity(shares = 'all') { return this._lp({ t: 'lp', withdraw: String(shares) }); }
  async getPool() { return this._read({ t: 'pool' }); }
  async _lp(msg) {
    // The connector answers a liquidity input with one {t:'lp'} output echoing its id — or an
    // {t:'err'} whose ref is that id when the input was refused at the door.
    const id = `lp${(this._lpSeq = (this._lpSeq || 0) + 1)}`;
    const waiter = {};
    const answer = new Promise((resolve, reject) => {
      waiter.resolve = resolve; waiter.reject = reject;
      waiter.timer = setTimeout(() => { this._lpWaiters.delete(id); reject(new Error('no answer from the connector')); }, LP_ANSWER_MS);
    });
    this._lpWaiters.set(id, waiter);
    try { await this._submit({ ...msg, id }); } catch (e) { clearTimeout(waiter.timer); this._lpWaiters.delete(id); throw e; }
    return answer;
  }
  _settleLp(id, answer) {
    const waiter = id && this._lpWaiters.get(id);
    if (!waiter) return false;
    clearTimeout(waiter.timer); this._lpWaiters.delete(id); waiter.resolve(answer);
    return true;
  }

  // ---- internals -------------------------------------------------------------------------

  async _submit(obj) {
    // HotPocket requires each user's input nonces to be strictly increasing. The client's
    // default nonce is Date.now(), which collides when STREAM fires several packets in the same
    // millisecond, so keep our own monotonic one.
    const text = JSON.stringify(obj);
    // hotpocket-js-client returns null while it is between connections (it reconnects on its
    // own); give it a moment rather than failing the packet.
    for (let attempt = 0; ; attempt++) {
      // Microsecond-scaled monotonic nonce: survives >1,000 pipelined packets/sec without
      // timestamp collisions while staying well inside JS safe integers (< 2^53).
      const floor = Date.now() * 1000;
      this._nonce = (this._nonce || 0) >= floor ? this._nonce + 1 : floor;
      const submission = this._clientOpen ? await this._client.submitContractInput(text, this._nonce) : null;
      if (submission && submission.submissionStatus) {
        const status = await submission.submissionStatus;
        if (!status || status.status !== 'accepted') throw new Error(`input rejected: ${status && status.reason}`);
        return status;
      }
      if (!this._clientOpen) throw new Error('plugin is disconnected');
      if (attempt >= SUBMIT_RETRIES) throw new Error('no connection to the connector cluster');
      if (attempt === 0) this._log('submit: client had no connection, waiting for it to reconnect');
      await new Promise((r) => setTimeout(r, SUBMIT_RETRY_MS));
    }
  }
  async _read(obj) {
    const res = await this._client.submitContractReadRequest(JSON.stringify(obj));
    const first = Array.isArray(res) ? res.find((r) => r !== null && r !== undefined) : res;
    return first ? decodeOutput(first) : null;
  }

  _onOutputs({ ledgerSeqNo, outputs }) {
    if (this._requiredConnectionCount > 1 && ledgerSeqNo !== undefined && ledgerSeqNo !== null) {
      if (this._seenOutputLedgers.has(ledgerSeqNo)) return;
      this._seenOutputLedgers.add(ledgerSeqNo);
      if (this._seenOutputLedgers.size > 512) {
        this._seenOutputLedgers.delete(this._seenOutputLedgers.values().next().value);
      }
    }
    for (const raw of outputs || []) {
      let msg;
      try { msg = decodeOutput(raw); } catch (e) { this._log('undecodable output', e); continue; }
      if (!msg || typeof msg !== 'object') continue;
      this._onMessage(msg).catch((e) => this._log('output handling failed', e));
    }
  }

  async _onMessage(msg) {
    switch (msg.t) {
      case 'ilp': {
        const packet = Buffer.from(msg.p, 'base64');
        const pend = this._pending.get(msg.id);
        if (pend) { // reply to one of ours
          clearTimeout(pend.timer); this._pending.delete(msg.id); pend.resolve(packet); return;
        }
        if (!packet.length || packet[0] !== IlpPacket.Type.TYPE_ILP_PREPARE) {
          this._log('ignoring late non-Prepare ILP output', msg.id);
          return;
        }
        // A Prepare forwarded to us: answer it.
        this._inflightReplies += 1;
        try {
          let reply;
          if (!this._dataHandler) reply = localReject('F02', 'no data handler registered');
          else {
            try { reply = await this._dataHandler(packet); } catch (e) { reply = localReject('F00', String(e && e.message ? e.message : e)); }
          }
          await this._submit({ t: 'ilp', id: msg.id, p: reply.toString('base64') });
        } finally {
          this._inflightReplies -= 1;
        }
        return;
      }
      case 'claim_ack': {
        const key = `${String(msg.ch || '').toUpperCase()}:${msg.amt}`;
        const w = this._acks.get(key);
        if (w) { if (w.timer) clearTimeout(w.timer); this._acks.delete(key); w.resolve(msg); }
        this.emit('claim_ack', msg);
        return;
      }
      case 'payout': {
        this._handlePayoutEvent(msg);
        this.emit('payout', msg);
        return;
      }
      case 'lp': {
        // A cash-out is the connector's doing (wind-down or hand-over), not an answer to us.
        if (msg.cashedOut) this._log('connector cashed our shares out', msg); else this._settleLp(msg.id, msg);
        this.emit('lp', msg);
        return;
      }
      case 'last_will': this.emit('last_will', msg); this._log(msg.active ? 'connector is winding down' : 'connector back to normal operation', msg); return;
      case 'successor': this.emit('successor', msg); this._log(msg.phase === 'none' ? 'connector: no successor named any more' : `connector successor ${msg.addr} (${msg.phase})`, msg); return;
      case 'inherited': this.emit('inherited', msg); this._log('balance inherited from the predecessor connector', msg); return;
      case 'ack': this.emit('ack', msg); return;
      case 'err':
        // A liquidity input refused at the door answers the call that made it, as a refusal;
        // so does a claim, when only one is waiting (claims carry no id).
        if (this._settleLp(msg.ref, { t: 'lp', id: msg.ref, ok: false, reason: msg.reason })) return;
        if (msg.ref === 'claim' && this._acks.size === 1) { const [key, w] = [...this._acks.entries()][0]; if (w.timer) clearTimeout(w.timer); this._acks.delete(key); w.resolve({ t: 'claim_ack', ok: false, reason: msg.reason }); }
        this.emit('connector_error', msg); this._log('connector error', msg); return;
      default: this.emit('message', msg);
    }
  }

  _handlePayoutEvent(msg) {
    const ch = msg && msg.ch ? String(msg.ch).toUpperCase() : null;
    if (msg.status === 'claim' && ch && msg.total !== undefined && msg.sig && msg.publicKey) {
      const prev = this._latestClaims.get(ch);
      let curTotal;
      try { curTotal = BigInt(String(msg.total)); } catch (e) { return; }
      const prevTotal = prev ? BigInt(prev.total) : -1n;
      if (curTotal > prevTotal) {
        const latest = {
          ch, total: curTotal.toString(10), sig: String(msg.sig).toUpperCase(), publicKey: String(msg.publicKey),
          amt: msg.amt !== undefined ? String(msg.amt) : null, asset: msg.asset || null, ledger: msg.ledger || 'xahau', ts: Date.now(),
        };
        this._latestClaims.set(ch, latest);
        if (this._redeemOnEveryClaim && this._claimRedeemFn) {
          this._autoRedeem(latest, msg, false);
        }
      }
      return;
    }
    if (msg.status === 'channel_closing' && ch && this._autoRedeemOnClosing && this._claimRedeemFn) {
      const latest = this._latestClaims.get(ch);
      if (latest) this._autoRedeem(latest, msg, true);
    }
  }

  _autoRedeem(latest, triggerMsg, close) {
    const redeemed = BigInt(this._redeemedTotals.get(latest.ch) || '0');
    const target = BigInt(latest.total);
    if (!close && target <= redeemed) return;
    if (close && target <= redeemed && target === 0n) return;
    const tx = claimRedemptionTx({
      account: this._payoutAccount,
      ch: latest.ch,
      total: latest.total,
      sig: latest.sig,
      publicKey: latest.publicKey,
      close: !!close,
    });
    Promise.resolve()
      .then(() => this._claimRedeemFn(tx, latest, triggerMsg))
      .then((result) => {
        const prev = BigInt(this._redeemedTotals.get(latest.ch) || '0');
        if (target > prev) this._redeemedTotals.set(latest.ch, latest.total);
        this.emit('claim_redeemed', { ch: latest.ch, total: latest.total, close: !!close, tx, result });
      })
      .catch((error) => {
        this._log('auto-claim redemption failed', error);
        this.emit('claim_redeem_error', { ch: latest.ch, total: latest.total, close: !!close, tx, error });
      });
  }
}

// HotPocket's JSON protocol hands contract outputs to the client already parsed (the contract's
// bytes are embedded in the server's JSON message), so a real node delivers objects; the
// simulator and the BSON protocol deliver strings/buffers. Accept all three.
function decodeOutput(raw) {
  if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw) && !(raw instanceof Uint8Array)) return raw;
  return JSON.parse(Buffer.isBuffer(raw) || raw instanceof Uint8Array ? Buffer.from(raw).toString('utf8') : String(raw));
}

function localReject(code, message) {
  return IlpPacket.serializeIlpReject({ code, triggeredBy: 'local.plugin', message, data: Buffer.alloc(0) });
}
function hex(k) { return typeof k === 'string' ? k : Buffer.from(k).toString('hex'); }

// Factory for the real client (hotpocket-js-client). Servers: ["wss://host:port", ...].
function hotPocketClientFactory({ connectionTimeoutMs = 45000 } = {}) {
  const HotPocket = require('hotpocket-js-client');
  return async ({ servers, keys, contractId, requiredConnectionCount }) => {
    const client = await HotPocket.createClient(servers, keys, { contractId, requiredConnectionCount, connectionTimeoutMs });
    return client;
  };
}

// The transaction that redeems a claim payout on the ledger, for you to sign with your own
// account and submit: a PaymentChannelClaim by the channel's destination for the cumulative
// amount the connector signed. `account` is your Xahau address (the channel's destination);
// the rest is the `payout` event with status 'claim' (`ch`, `total`, `sig`, `publicKey`).
// Add tfClose (Flags 0x00020000) to close the channel at once and return the rest to the
// connector, which it will thank you for at a wind-down.
function claimRedemptionTx({ account, ch, total, sig, publicKey, close = false }) {
  const tx = { TransactionType: 'PaymentChannelClaim', Account: account, Channel: ch, Balance: String(total), Amount: String(total), Signature: String(sig).toUpperCase(), PublicKey: publicKey };
  if (close) tx.Flags = 0x00020000;
  return tx;
}

// ILP RFC-39 STREAM Receipt decoder and verifier (58-byte binary format matching ilp-protocol-stream):
//   version (1 byte, = 1) || nonce (16 bytes) || streamId (1 byte) || totalReceived (8 bytes uint64 BE) || hmac (32 bytes)
// HMAC-SHA256 is computed over the first 26 bytes using the 32-byte receipt secret (or HMAC(seed, nonce)
// when verifying statelessly with a server receipt seed).
const STREAM_RECEIPT_VERSION = 1;
const STREAM_RECEIPT_LENGTH = 58;

function toReceiptBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input);
  if (typeof input === 'string') return Buffer.from(input, 'base64');
  return null;
}

function decodeStreamReceipt(receipt) {
  const buf = toReceiptBuffer(receipt);
  if (!buf || buf.length !== STREAM_RECEIPT_LENGTH) throw new Error('receipt malformed: expected 58 bytes');
  const version = buf.readUInt8(0);
  const nonce = Buffer.from(buf.subarray(1, 17));
  const streamId = buf.readUInt8(17);
  const totalReceived = buf.readBigUInt64BE(18).toString(10);
  const hmac = Buffer.from(buf.subarray(26, 58));
  return { version, nonce, streamId, totalReceived, hmac };
}

function verifyStreamReceipt({ receipt, secret = null, seed = null }) {
  const buf = toReceiptBuffer(receipt);
  if (!buf || buf.length !== STREAM_RECEIPT_LENGTH) return { valid: false, reason: 'receipt malformed: expected 58 bytes' };
  const decoded = decodeStreamReceipt(buf);
  if (decoded.version !== STREAM_RECEIPT_VERSION) return { valid: false, reason: `unsupported receipt version: ${decoded.version}` };
  let keyBuf = null;
  if (typeof secret === 'function') {
    const resolved = secret(decoded);
    keyBuf = Buffer.isBuffer(resolved) ? resolved : Buffer.from(resolved);
  } else if (secret !== null && secret !== undefined) {
    keyBuf = Buffer.isBuffer(secret) ? secret : (secret instanceof Uint8Array ? Buffer.from(secret) : Buffer.from(String(secret), /^[0-9a-fA-F]{64}$/.test(String(secret)) ? 'hex' : 'base64'));
  } else if (seed !== null && seed !== undefined) {
    const seedBuf = Buffer.isBuffer(seed) ? seed : (seed instanceof Uint8Array ? Buffer.from(seed) : Buffer.from(String(seed), /^[0-9a-fA-F]{64}$/.test(String(seed)) ? 'hex' : 'base64'));
    keyBuf = crypto.createHmac('sha256', seedBuf).update(decoded.nonce).digest();
  }
  if (!keyBuf || keyBuf.length === 0) return { valid: false, reason: 'receipt secret or seed required' };
  const expected = crypto.createHmac('sha256', keyBuf).update(buf.subarray(0, 26)).digest();
  if (decoded.hmac.length !== expected.length || !crypto.timingSafeEqual(decoded.hmac, expected)) {
    return { valid: false, reason: 'invalid hmac' };
  }
  return { valid: true, ...decoded };
}

// Memo helper for funding an issued-currency (IOU) balance on-ledger via a Payment to the cluster.
function depositMemo(peerPublicKey) {
  const key = String(peerPublicKey || '').toLowerCase();
  if (!/^ed[0-9a-f]{64}$/.test(key)) throw new Error('peerPublicKey must be an ed25519 HotPocket public key (ed + 64 hex)');
  return [{
    Memo: {
      MemoType: Buffer.from('everlink/deposit', 'utf8').toString('hex').toUpperCase(),
      MemoData: Buffer.from(key, 'utf8').toString('hex').toUpperCase(),
    },
  }];
}

module.exports = {
  HotPocketPlugin, hotPocketClientFactory, signClaim, signBind, claimRedemptionTx,
  decodeStreamReceipt, verifyStreamReceipt, depositMemo, STREAM_RECEIPT_VERSION,
};
