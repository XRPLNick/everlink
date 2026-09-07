'use strict';

// Wire protocol between a peer and the connector, carried as JSON strings over the
// HotPocket user channel. The peer's identity is its HotPocket user public key
// ("ed" + 64 hex) — HotPocket authenticates every input with an ed25519 signature,
// so the connector never has to authenticate peers itself.
//
// Peer -> connector (contract inputs):
//   {"t":"ilp","id":"<peer-chosen id>","p":"<base64 ILP packet>"}
//        Prepare: a new packet to route. Fulfill/Reject: reply to a Prepare the connector
//        forwarded to this peer under that id.
//   {"t":"claim","ch":"<64-hex channel id>","amt":"<cumulative drops>","sig":"<hex>","bind":"<hex>"}
//        Inbound settlement: a signed Xahau payment-channel claim (RFC "CLM\0" format). `bind`,
//        the channel key's signature over the presenter's key, is required on a channel's first
//        claim and ignored after (claims.js).
//   {"t":"settle_to","addr":"r...","tag":123,"channel":true}
//        Where outbound payouts for this peer should go (Xahau classic address); with
//        channel: true, by claims on a payment channel the connector opens to that address.
//   {"t":"withdraw"}
//        Ask for the whole available balance to be paid out now.
//   {"t":"lp","deposit":"<drops>"|"all"}   {"t":"lp","withdraw":"<shares>"|"all"}
//        Liquidity: move balance into the pool for shares, or shares back into balance (money.md).
//   {"t":"x","from":"r...","seq":n,"ack":k,"m":{...},"sig":"<hex>","csig":"<hex>"}
//        A message from another cluster (docs/peering.md), carried by any node of it: `m` is an
//        ordinary input of that cluster's (ilp, claim, settle_to, withdraw, ack), `sig` its
//        threshold key's signature over the envelope (both accounts, seq, ack, the message),
//        `csig` the claim's signature when m is one. Taken once, in order.
//   {"t":"ack"}   a cluster peer's heartbeat
//   {"t":"succeed","addr":"r...","nodes":[{"domain":"host","userPort":26203,"contractId":"..."}],"build":"<sha256>","noticeSec":604800}
//        From the steward key only: name the cluster that inherits this one (money.md, "Succession").
//        {"t":"succeed","cancel":true} withdraws the name while the notice is still running.
//
// Peer -> connector (read requests, served in readonly mode, no state change):
//   {"t":"info"}  {"t":"balance"}  {"t":"channels"}  {"t":"pool"}  {"t":"mailbox","for":"r...","after":k}
//        (the mailbox this cluster keeps for the cluster with that account: a signed head and
//        a page of signed entries after `after` — docs/peering.md)
//
// Connector -> peer (contract outputs):
//   {"t":"ilp","id":..,"p":..}          forwarded Prepare, or Fulfill/Reject reply
//   {"t":"claim_ack","ch":..,"amt":..,"ok":true|false,"reason":..,"credited":..}
//   {"t":"payout","status":"submitted"|"validated"|"failed","amt":..,"tx":..}
//   {"t":"payout","status":"claim","amt":..,"ch":..,"total":..,"sig":..,"publicKey":..}   a payout by claim
//   {"t":"payout","status":"channel_open"|"channel_closing"|"channel_closed","ch":..}     the connector's channel to you
//   {"t":"last_will","active":true|false,"deadline":..,"balance":..,"payoutTo":..}  winding down / recovered
//   {"t":"lp","ok":true|false,"reason":..,"deposited":..,"withdrawn":..,"credited":..,"shares":..,"yourShares":..}
//   {"t":"successor","phase":"announced"|"handing-over"|"done"|"none","addr":..,"nodes":[..],"build":..,"deadline":..}
//   {"t":"inherited","amt":..,"tx":..,"from":..}   a balance that arrived from the predecessor cluster
//   {"t":"err","reason":..,"ref":..}

const MAX_INPUT_BYTES = 64 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HEX64_RE = /^[0-9A-Fa-f]{64}$/;
const HEX_RE = /^[0-9A-Fa-f]+$/;
const DROPS_RE = /^[0-9]{1,20}$/;
const MAX_UINT64 = (1n << 64n) - 1n;
// Decimal string of drops (or shares) that the core's uint64 arithmetic can take.
const isDrops = (v) => typeof v === 'string' && DROPS_RE.test(v) && BigInt(v) <= MAX_UINT64;
const XRPL_ADDR_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const HOSTNAME_RE = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const MAX_SUCCESSOR_NODES = 16;
const MAX_NOTICE_SEC = 10 * 366 * 86400;

function parseInput(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(String(buf));
  if (buf.length === 0 || buf.length > MAX_INPUT_BYTES) return { error: 'bad size' };
  let msg;
  try { msg = JSON.parse(buf.toString('utf8')); } catch (e) { return { error: 'not json' }; }
  if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return { error: 'missing type' };
  // An `err` answer names what it answers: the message's id when it has a well-formed one, else its type.
  const ref = typeof msg.id === 'string' && ID_RE.test(msg.id) ? msg.id : msg.t;
  const r = parseTyped(msg);
  if (r.error) r.ref = ref;
  return r;
}

function parseTyped(msg) {
  const bad = (error) => ({ error });
  switch (msg.t) {
    case 'ilp': {
      if (!ID_RE.test(msg.id || '')) return { error: 'bad id' };
      if (typeof msg.p !== 'string' || msg.p.length > 48 * 1024) return { error: 'bad packet' };
      let packet;
      try { packet = Buffer.from(msg.p, 'base64'); } catch (e) { return { error: 'bad packet' }; }
      if (packet.length === 0) return { error: 'bad packet' };
      return { msg: { t: 'ilp', id: msg.id, packet } };
    }
    case 'claim': {
      if (!HEX64_RE.test(msg.ch || '')) return { error: 'bad channel' };
      if (!isDrops(msg.amt)) return { error: 'bad amount' };
      if (typeof msg.sig !== 'string' || !HEX_RE.test(msg.sig) || msg.sig.length > 200) return { error: 'bad signature' };
      const out = { t: 'claim', channel: msg.ch.toUpperCase(), amount: msg.amt, signature: msg.sig.toUpperCase() };
      // Optional on any claim, required by the core on a channel's first: the channel key's
      // signature over the presenter's key (claims.js, bindingData).
      if (msg.bind !== undefined && msg.bind !== null) {
        if (typeof msg.bind !== 'string' || !HEX_RE.test(msg.bind) || msg.bind.length > 200) return { error: 'bad binding' };
        out.bind = msg.bind.toUpperCase();
      }
      return { msg: out };
    }
    case 'settle_to': {
      if (!XRPL_ADDR_RE.test(msg.addr || '')) return { error: 'bad address' };
      let tag = null;
      if (msg.tag !== undefined && msg.tag !== null) {
        if (!Number.isInteger(msg.tag) || msg.tag < 0 || msg.tag > 0xffffffff) return { error: 'bad tag' };
        tag = msg.tag;
      }
      // channel: true asks to be paid by claims on a channel of the connector's (money.md).
      if (msg.channel !== undefined && msg.channel !== null && typeof msg.channel !== 'boolean') return { error: 'bad channel flag' };
      return { msg: { t: 'settle_to', address: msg.addr, tag, channel: msg.channel === true } };
    }
    case 'withdraw':
      return { msg: { t: 'withdraw' } };
    case 'lp': {
      // Optional id: echoed in the answer (and as `ref` in an err), so a client can match them.
      if (msg.id !== undefined && msg.id !== null && !ID_RE.test(msg.id)) return bad('bad id');
      const hasDeposit = msg.deposit !== undefined && msg.deposit !== null;
      const hasWithdraw = msg.withdraw !== undefined && msg.withdraw !== null;
      if (hasDeposit === hasWithdraw) return bad(hasDeposit ? 'deposit or withdraw, not both' : 'deposit or withdraw');
      const v = hasDeposit ? msg.deposit : msg.withdraw;
      if (v !== 'all' && !isDrops(v)) return bad('bad amount');
      const out = hasDeposit ? { t: 'lp', deposit: v } : { t: 'lp', withdraw: v };
      if (msg.id !== undefined && msg.id !== null) out.id = msg.id;
      return { msg: out };
    }
    case 'succeed': {
      if (msg.cancel === true) return { msg: { t: 'succeed', cancel: true } };
      if (!XRPL_ADDR_RE.test(msg.addr || '')) return { error: 'bad address' };
      if (!Array.isArray(msg.nodes) || msg.nodes.length < 1 || msg.nodes.length > MAX_SUCCESSOR_NODES) return { error: 'bad nodes' };
      const nodes = [];
      for (const n of msg.nodes) {
        if (!n || typeof n !== 'object' || !HOSTNAME_RE.test(n.domain || '')) return { error: 'bad nodes' };
        if (!Number.isInteger(n.userPort) || n.userPort < 1 || n.userPort > 65535) return { error: 'bad nodes' };
        const node = { domain: n.domain, userPort: n.userPort };
        if (n.contractId !== undefined && n.contractId !== null) {
          if (typeof n.contractId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(n.contractId)) return { error: 'bad nodes' };
          node.contractId = n.contractId;
        }
        nodes.push(node);
      }
      let build = null;
      if (msg.build !== undefined && msg.build !== null) {
        if (!HEX64_RE.test(msg.build)) return { error: 'bad build' };
        build = msg.build.toLowerCase();
      }
      let noticeSec = null;
      if (msg.noticeSec !== undefined && msg.noticeSec !== null) {
        if (!Number.isInteger(msg.noticeSec) || msg.noticeSec < 0 || msg.noticeSec > MAX_NOTICE_SEC) return { error: 'bad notice' };
        noticeSec = msg.noticeSec;
      }
      return { msg: { t: 'succeed', address: msg.addr, nodes, build, noticeSec } };
    }
    case 'x': {
      // A message from another cluster, carried by one of its nodes (docs/peering.md): verified
      // and attributed by the core; the carrier is nobody.
      if (!XRPL_ADDR_RE.test(msg.from || '')) return bad('bad account');
      if (!Number.isInteger(msg.seq) || msg.seq < 1 || msg.seq > Number.MAX_SAFE_INTEGER) return bad('bad seq');
      if (!Number.isInteger(msg.ack) || msg.ack < 0 || msg.ack > Number.MAX_SAFE_INTEGER) return bad('bad ack');
      if (!msg.m || typeof msg.m !== 'object' || typeof msg.m.t !== 'string') return bad('bad message');
      if (typeof msg.sig !== 'string' || !HEX_RE.test(msg.sig) || msg.sig.length !== 128) return bad('bad signature');
      const out = { t: 'x', from: msg.from, seq: msg.seq, ack: msg.ack, m: msg.m, signature: msg.sig.toUpperCase() };
      if (msg.csig !== undefined && msg.csig !== null) {
        if (typeof msg.csig !== 'string' || !HEX_RE.test(msg.csig) || msg.csig.length !== 128) return bad('bad claim signature');
        out.claimSignature = msg.csig.toUpperCase();
      }
      return { msg: out };
    }
    case 'ack':
      return { msg: { t: 'ack' } }; // a cluster peer's heartbeat: nothing but presence
    case 'mailbox': {
      if (!XRPL_ADDR_RE.test(msg.for || '')) return bad('bad account');
      let after = 0;
      if (msg.after !== undefined && msg.after !== null) { if (!Number.isInteger(msg.after) || msg.after < 0) return bad('bad seq'); after = msg.after; }
      return { msg: { t: 'mailbox', for: msg.for, after } };
    }
    case 'info': case 'balance': case 'channels':
      return { msg: { t: msg.t } };
    case 'pool':
      return { msg: { t: 'pool' } };
    default:
      return { error: 'unknown type' };
  }
}

function ilpOut(id, packetBuf) {
  return { t: 'ilp', id, p: packetBuf.toString('base64') };
}

module.exports = { parseInput, ilpOut, MAX_INPUT_BYTES };
