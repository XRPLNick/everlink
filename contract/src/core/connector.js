'use strict';

// The deterministic heart of the Everlink.
//
// One call of processRound() is one HotPocket consensus round. It takes the persisted
// state, the agreed inputs of the round (user messages, consensus timestamp, ledger
// facts the cluster has voted on) and returns the new state, the outputs to send to
// peers and the on-ledger "intents" the cluster should multisign. It never reads a
// clock, never touches the network and never uses randomness, so every node of the
// cluster computes byte-identical state — which is what HotPocket consensus needs.
//
// Money model (prepaid, trust-minimised):
//   * A peer funds itself by opening a Xahau payment channel *to* the connector's
//     multisig account and streaming signed claims. Claims are verified here with pure
//     crypto and credited immediately; the cluster redeems them on-ledger in batches.
//   * A peer can only send ILP Prepares up to its credited balance. Nothing is ever
//     lent, so the connector carries no credit risk on peers.
//   * Fulfilled packets move value between peer balances minus the connector's fee.
//   * Peers are paid out by multisigned Payments once their balance crosses a
//     threshold (or on request). A peer's exposure to the connector is bounded by that
//     threshold; the connector's custodial exposure is its float plus unredeemed claims.
//   * Outbound channels: a peer that asks for it (settle_to with channel: true) is paid by
//     claims instead — the cluster opens a payment channel from its account to the peer's
//     address with its threshold key as the channel's key (threshold-key.js), and a payout is
//     a claim the nodes sign together: instant, and no transaction until the peer redeems.
//     The channel is topped up as it is used and closed when idle, orphaned or at the end;
//     what is in it and not yet claimed is the pool's, like an unredeemed claim.
//   * Peering (docs/peering.md): another cluster is a peer under its threshold key. It funds
//     itself here with a channel and claims like anyone. Nothing is pushed between clusters:
//     each keeps a signed page for the other — its packets, claims and answers in one sequence
//     — which the other's nodes read and vote in as facts, acknowledging with their own signed
//     head. We route to it out of our own channel to its account, paying for each packet with a
//     claim that travels in the page ahead of it, and keep at most a capped amount of ours there.
//   * The cluster pays for its own hosting: the voted "lease" fact says until when each node's
//     Evernode lease is paid; the core renews the most urgent one per round (an "extend" intent
//     the bridge carries out), backing off per node when a host will not take the payment, so
//     that one bad host never stops the others from being renewed.
//   * The last will: the cluster's account is controlled only by its nodes' signer keys, so
//     when the nodes' hosting is about to lapse and has not been extended, the connector stops
//     taking money, redeems every claim and pays every peer out to where its money belongs —
//     while it can still sign. Driven by the same lease fact.
//   * Liquidity providers: a peer can turn balance into shares of the pool — the connector's
//     own equity: what is on the ledger and in unredeemed claims, less what it owes and the
//     ledger reserve. Fees raise the value of every share; hosting lowers it. A share is sold
//     back at that value into a balance, paid out like any other — but only as many as the
//     connector could pay out right now without touching its operating reserve; the rest sells
//     later or is cashed out at the end. The cluster holds shares for the float it started with.
//     Providers have withdrawal rights over their share and nothing else: no parameter, no vote,
//     no say in who inherits. In a wind-down or hand-over they are settled after every peer's
//     balance, at whatever the pool is then worth.
//   * Succession: the only change a person can make to a running cluster is to tell it which
//     cluster inherits it. The steward key names an heir; peers get notice, during which
//     anything can be withdrawn; then every balance is handed to the heir as a payment tagged
//     with its peer's key (the heir credits the same identity), the treasury follows, and this
//     cluster stops renewing its leases and dies with them. The steward never touches a
//     peer's money.

const {
  toBig, toPosBig, str, toSigned, sstr, bpsOf, min: bigMin,
  RATE_SCALE, convertAmount, maxInputForOutput, unitsToIouValue, xrplCurrencyCode,
} = require('./amounts');
const ilp = require('./ilp');
const codec = require('./codec');
const claims = require('./claims');

const STATE_VERSION = 1;
// A channel whose PublicKey is the presenting peer's own ed25519 HotPocket key needs no binding
// proof: the key that owns the channel is the identity itself (the form a cluster peer takes).
function channelKeyIsPeer(publicKey, peer) {
  const k = String(publicKey || '');
  return k.length === 66 && /^ED/i.test(k) && `ed${k.slice(2).toLowerCase()}` === String(peer).toLowerCase();
}
const OFFER_BACKOFF_ROUNDS = 20;  // rounds to wait after a failed EVR top-up before retrying
const REDEEM_RETRY_ROUNDS = 200;  // a redemption never confirmed is retried after this many rounds
const PRUNE_EVERY_ROUNDS = 100;
const PAYOUT_BACKOFF_ROUNDS = 20; // after a failed payout: wait this long, doubling per failure ...
const PAYOUT_BACKOFF_MAX_ROUNDS = 2000; // ... up to this (100 minutes at 3 s), until settle_to or a success resets it
const MAX_INTENTS_PER_ROUND = 4;  // each intent is a full multisign over NPL; a round must stay well inside its time limit
const LEASE_RETRY_ROUNDS = 20;    // after a failed lease renewal: wait this long, doubling per failure ...
const LEASE_RETRY_MAX_ROUNDS = 200; // ... up to this (10 minutes at 3 s); a success resets it
const LEASE_PENDING_ROUNDS = 2;   // a renewal's result always arrives in its own round; older "pending" means the round died
const LEASE_FACT_LAG_ROUNDS = 100; // after a renewal, wait this long for the fact to show it before renewing the node again
const DEFAULT_MOMENT_MS = 3600000;
const TF_CLOSE = 0x00020000;      // PaymentChannelClaim flag: close the channel (immediate for the destination)
const OUT_CHANNEL_LOST_LEDGERS = 80; // a channel opened or funded that the channel fact has not shown after this many ledgers was never created (as LEDGERS_UNTIL_LOST in the bridge)
const OUT_CHANNEL_CLAIM_MARGIN_MS = 600000;
const OUT_CHANNEL_OWNER_RESERVE_DROPS = 200000n; // what a channel object adds to the account's reserve on Xahau (0.2 XAH)
const OUT_CHANNEL_MAX_FAILURES = 3;
const ENTRY_MAX_ROUNDS = 400;         // a packet or claim in a neighbour's page unacknowledged this long has long expired: its body becomes a bare ack (the number stays, so the sequence has no hole); also how long a want, or a mismatch, is remembered
const HEARTBEAT_ROUNDS = 4;           // a neighbour that is not reading us yet, or that we want to hear from, gets a freshly signed head this often — the signed word presence is made of
const WIND_DOWN_MARGIN_SEC = 900;     // a wind-down with channels open starts their settle delay plus this before the end
const CLAIM_RETRY_ROUNDS = 2;         // a claim a neighbour refused for a passing reason (its channel fact lags ours) is sent again after this, doubling ...
const CLAIM_RETRY_MAX_ROUNDS = 40;    // ... up to this
const DOMAIN_ASK_ROUNDS = 20;         // an account's Domain is not asked for again within this many rounds (the bridge caches it that long too)
const DOMAIN_REFRESH_ROUNDS = 1000;   // a neighbour's Domain is read again this often even when nothing seems wrong: its nodes move
const DOMAIN_CHECKED_ROUNDS = 1000;   // an account that turned out not to be a cluster is not looked up again for this long
const WITHDRAW_ASK_ROUNDS = 100;      // winding down, our balance at a neighbour is asked for this often until it is paid
const ROUTE_CHANNEL_ASK_ROUNDS = 10;  // minimum rounds between ledger queries for the same transit channel
const ROUTE_CHANNEL_REFRESH_ROUNDS = 100; // re-verify active transit channels on the ledger this often
const MAX_ANNOUNCED_ROUTES = 64;      // cap on routes announced per signed mailbox head
const MAILBOX_READ_LIMIT = 250;       // max signed entries served per mailbox read page
const XRPL_ADDR_RE = /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/;
const HEX64_RE = /^[0-9A-F]{64}$/;
const CLAIM_TRANSIENT_REASONS = new Set(['channel not (yet) observed on ledger', 'claim exceeds channel funding', 'claim must prove the channel key']);
const MEMO_TYPE = Buffer.from('everlink/intent').toString('hex').toUpperCase();
const INHERIT_MEMO_TYPE = Buffer.from('everlink/inherit').toString('hex').toUpperCase();
const BEQUEST_MEMO_TYPE = Buffer.from('everlink/bequest').toString('hex').toUpperCase();
const DEPOSIT_MEMO_TYPE = Buffer.from('everlink/deposit').toString('hex').toUpperCase();
const PEER_KEY_RE = /^ed[0-9a-f]{64}$/;
const BEQUEST_BACKOFF_ROUNDS = 20;  // a bequest the ledger rejected is tried again after this, doubling, up to PAYOUT_BACKOFF_MAX_ROUNDS
const BEQUEST_EVR_ATTEMPTS = 5;     // ... the EVR only this many times; the XAH shrinks by BEQUEST_SHRINK_DROPS per rejection until it goes through or is not worth sending
const BEQUEST_SHRINK_DROPS = 100000n;
const INHERIT_FALLBACK_FAILURES = 3; // an heir that keeps refusing a peer's balance: the peer's own home is tried instead (and the heir again after that fails)
const LAST_WILL_HEIR_GRACE_ROUNDS = 100; // a hand-over forced by the last will: homeless peers get this long after the notice to name an address before their balance goes to the heir
const DEFAULT_SIGNERS = 3;

// Every transaction the cluster submits names the intent it fulfils in a memo, so a round that
// died between submitting and recording can be reconciled against the ledger afterwards.
function memo(type, data) { return { Memo: { MemoType: type, MemoData: Buffer.from(data).toString('hex').toUpperCase() } }; }
function intentMemo(id) { return [memo(MEMO_TYPE, id)]; }
// A hand-over payment: the intent memo, and the key of the peer whose balance it carries, which
// the successor credits to the same key. A bequest carries the treasury and no peer.
function inheritMemo(id, peer) { return [memo(MEMO_TYPE, id), memo(INHERIT_MEMO_TYPE, peer)]; }
function bequestMemo(id) { return [memo(MEMO_TYPE, id), memo(BEQUEST_MEMO_TYPE, 'treasury')]; }
function memoData(memos, type) {
  for (const m of memos || []) {
    const memo = m && m.Memo;
    if (memo && String(memo.MemoType || '').toUpperCase() === type && memo.MemoData) return Buffer.from(memo.MemoData, 'hex').toString('utf8');
  }
  return null;
}
function intentIdFromMemos(memos) { return memoData(memos, MEMO_TYPE); }
function inheritedPeerFromMemos(memos) { const k = memoData(memos, INHERIT_MEMO_TYPE); return k && PEER_KEY_RE.test(k) ? k : null; }
function depositPeerFromMemos(memos) { const k = memoData(memos, DEPOSIT_MEMO_TYPE); return k && PEER_KEY_RE.test(k) ? k : null; }

const DEFAULT_CONFIG = Object.freeze({
  // ILP
  ilpAddress: 'g.everlink',            // peers get `${ilpAddress}.${peerPubkey}`
  assetCode: 'XAH',
  assetScale: 6,                    // drops
  feeBps: 10,                       // 0.10% spread
  feeFlat: '0',                     // extra drops per fulfilled packet
  minExpiryWindowMs: 5000,          // shaved off expiry at each hop; must exceed a round
  maxHoldMs: 120000,                // the longest a packet is held for: a later expiry is cut to this (ilp-connector's maxHoldTime)
  maxPacketAmount: '1000000000',    // 1000 XAH per packet
  maxPendingPerPeer: 500,
  probeCreditDrops: '10000',        // tiny credit line (0.01 XAH) so unfunded peers can probe rates
  probeCreditTotalDrops: '1000000', // ... and 1 XAH of it in all, for the cluster's life: a fulfilled probe-credit packet is a debt written off
  devFaucetDrops: '0',              // DEV ONLY: starting balance for every new peer (local clusters without a ledger)
  maxPeers: 10000,                  // cap on peer records (each HotPocket key is a potential peer)
  idlePeerRounds: 20000,            // forget peers with nothing owed that have been silent this long
  minSettleDelaySec: 3600,          // channels closing faster than this are not accepted for claims
  // Settlement (all drops)
  masterAddress: null,              // the cluster's multisig Xahau account
  redeemThresholdDrops: '10000000', // redeem a channel once 10 XAH of claims are unredeemed
  payoutThresholdDrops: '5000000',  // pay a peer out once it is owed 5 XAH
  minPayoutDrops: '1000000',        // ... or 1 XAH on explicit withdraw
  reserveDrops: '20000000',         // never spend the account below this (reserve + buffer)
  baseFeeDrops: '12',               // per-signer fee; everpocket multiplies by signers+2
  // Outbound channels (see money.md). A peer that asked for it (settle_to with channel: true)
  // is paid by claims on a payment channel the cluster opens to the peer's address, once the
  // cluster has its threshold key: funded in steps of this much, topped up when the unclaimed
  // part falls short of a payout, closed when idle this many rounds, orphaned, or at the end;
  // the settle delay is the peer's window to redeem after a close is asked. '0' drops: never.
  outChannelDrops: '5000000',
  outChannelSettleDelaySec: 1200,   // kept under two thirds of lastWillSec, so a wind-down's closes bring the remainders home before the end
  outChannelIdleRounds: 20000,
  maxOutChannels: 20,               // channels of ours open at once: bounds what a crowd of peers can have the pool lock up
  // Peering (docs/peering.md): other clusters as peers.
  maxClusterPeers: 4,               // neighbours we keep a channel to (our money at them): at most this many
  maxRouteHops: 4,                  // maximum cluster-to-cluster hops (1 = direct neighbours only; 4 = up to 5 clusters)
  neighbourChannelSettleDelaySec: 3600, // the settle delay of our channels to neighbours: at least their minSettleDelaySec (an hour); a wind-down then starts this long plus a margin before the end
  neighbourBalanceCapDrops: '2000000', // the most of ours a neighbour may hold unspent plus in flight: what its lie could cost, and its throughput ceiling
  clusterHopWindowMs: 12000,        // shaved off a packet's expiry towards a neighbour: a window, two rounds of mailbox, and two clocks' disagreement
  clusterPresenceRounds: 12,        // a neighbour heard from within this many rounds is present; beyond, its packets are rejected (T01)
  mailboxMaxEntries: 500,           // the page for a neighbour: past this many entries it has not read, nothing more of its is taken and nothing more of ours goes to it
  // Treasury (EVR keeps the hosts paid)
  evrIssuer: 'rEvernodee8dJLaFsujS6q1EiXvZYmHXr8',
  evrReserve: '20',                 // keep at least this many EVR
  evrTopUpXahDrops: '5000000',      // spend up to 5 XAH per top-up on the Xahau DEX
  evrTopUpMinEvr: '10',             // ask at least this many EVR for it (limit order)
  // Last will (see money.md). The lease fact says when the signer quorum's hosting is paid
  // until; if that is this close and the renewals (above) have not managed it, wind down: no new
  // Prepares or claims, redeem everything, pay every peer's balance to its payout address —
  // or, failing one, back to the account that funded its channel. 0 disables.
  lastWillSec: 1800,
  lastWillMinDrops: '1000',         // balances below this are not worth a transaction and are left behind
  lastWillReserveDrops: '3000000',  // while winding down, keep only this much back (the ledger's own reserve for the account) instead of reserveDrops
  lastWillGraceRounds: 100,         // no wind-down in a cluster's first rounds: the first renewals come first
  // Hosting (see money.md). Each node's Evernode lease is renewed by the cluster itself once
  // it has this many moments left (on the lease fact's pessimistic clock), by this many moments,
  // most urgent node first, one per round. 0 for leaseExtendAheadMoments disables renewals.
  leaseExtendAheadMoments: 2,
  leaseExtendMoments: 24,
  // Liquidity (see money.md): the least a deposit may be, and the most the pool may be worth
  // after one — the custodial exposure this cluster is allowed to carry.
  lpMinDepositDrops: '1000000',
  lpMaxPoolDrops: '100000000',
  // Succession (see money.md). The steward — one HotPocket user key, the deployer's own — can do
  // exactly one thing: name the cluster that inherits this one. Peers get at least this much
  // notice, during which anything can be withdrawn; then every balance is handed to the heir as
  // a payment the heir credits to the same peer key, and the treasury follows. null: no steward,
  // and this cluster cannot be succeeded.
  stewardKey: null,
  successionNoticeSec: 604800,
  // The cluster this one inherited from: its `everlink/inherit` payments credit peers here.
  predecessorAddress: null,
  // Quorum trust hardening: enforce BFT quorum threshold & host/operator diversity.
  minQuorum: null,
  enforceQuorumTrust: false,
  // Verified-heir guard: refuse succession hand-over unless the heir account is proven on-ledger
  // to be autonomous (lsfDisableMaster set, threshold SignerList >= minQuorum, valid Everlink
  // FROST Domain). When null, defaults to !!config.enforceQuorumTrust.
  enforceVerifiedHeir: null,
  // Cross-ledger & multi-asset routing (Xahau XAH <-> XRPL XRP & issued IOUs).
  xrplAddress: null,                // optional secondary XRPL multisig vault address
  xrplReserveDrops: '12000000',     // reserve kept on the XRPL multisig vault
  preferClusterLedger: null,        // 'xrpl' | 'xahau' | null (auto)
  assets: null,                     // optional map of extra assets (e.g. USD/RLUSD IOUs or XRP)
  fxRates: null,                    // optional static/fallback FX rates (scaled by 1e12, whole base per whole asset)
  fxSpreadBps: 25,                  // extra spread (bps) applied on cross-asset conversions
  rateMaxAgeRounds: 60,             // max age in rounds for BFT-voted live FX rates (0 disables staleness check)
});

function requiresVerifiedHeir(config) {
  if (config && config.enforceVerifiedHeir !== null && config.enforceVerifiedHeir !== undefined) {
    return !!config.enforceVerifiedHeir;
  }
  return !!(config && config.enforceQuorumTrust);
}

function evaluateHeirAudit(audit, config, ownPub = null) {
  const issues = [];
  if (!audit || audit.exists === false) {
    issues.push('heir account does not exist on ledger');
    return { ok: false, issues };
  }
  const minQ = Math.max(2, Number(config && config.minQuorum) || 5);
  if (audit.masterDisabled !== true) {
    issues.push('heir master key is not disabled (lsfDisableMaster missing)');
  }
  if ((Number(audit.signerQuorum) || 0) < minQ) {
    issues.push(`heir SignerQuorum ${audit.signerQuorum || 0} below minQuorum ${minQ}`);
  }
  if ((Number(audit.uniqueSigners) || 0) < minQ) {
    issues.push(`heir unique signers ${audit.uniqueSigners || 0} below minQuorum ${minQ}`);
  }
  const parsed = claims.parseEverlinkDomain(audit.domain);
  if (!parsed) {
    issues.push('heir Domain is not a valid Everlink FROST domain');
  } else {
    if (ownPub && parsed.pub === ownPub) {
      issues.push('heir Domain reuses predecessor FROST key');
    }
    const isSim = parsed.endpoints.some((e) => e.startsWith('sim://'));
    if (!isSim && parsed.endpoints.length < minQ) {
      issues.push(`heir Domain publishes only ${parsed.endpoints.length} endpoints (need >= ${minQ})`);
    }
  }
  return { ok: issues.length === 0, issues };
}

function assetCatalog(config) {
  const cfg = config || DEFAULT_CONFIG;
  const baseCode = String(cfg.assetCode || 'XAH');
  const baseLedger = baseCode === 'XRP' ? 'xrpl' : 'xahau';
  const catalog = {};
  catalog[baseCode] = {
    id: baseCode,
    code: baseCode,
    scale: Number.isInteger(cfg.assetScale) ? cfg.assetScale : 6,
    ledger: baseLedger,
    kind: 'native',
    payoutThreshold: str(cfg.payoutThresholdDrops || DEFAULT_CONFIG.payoutThresholdDrops),
    minPayout: str(cfg.minPayoutDrops || DEFAULT_CONFIG.minPayoutDrops),
    reserve: str(baseLedger === 'xrpl' ? (cfg.xrplReserveDrops || cfg.reserveDrops || DEFAULT_CONFIG.reserveDrops) : (cfg.reserveDrops || DEFAULT_CONFIG.reserveDrops)),
  };
  if (cfg.xrplAddress && !catalog.XRP) {
    catalog.XRP = {
      id: 'XRP',
      code: 'XRP',
      scale: 6,
      ledger: 'xrpl',
      kind: 'native',
      payoutThreshold: str(cfg.payoutThresholdDrops || DEFAULT_CONFIG.payoutThresholdDrops),
      minPayout: str(cfg.minPayoutDrops || DEFAULT_CONFIG.minPayoutDrops),
      reserve: str(cfg.xrplReserveDrops || '12000000'),
    };
  }
  if (cfg.masterAddress && !catalog.XAH) {
    catalog.XAH = {
      id: 'XAH',
      code: 'XAH',
      scale: 6,
      ledger: 'xahau',
      kind: 'native',
      payoutThreshold: str(cfg.payoutThresholdDrops || DEFAULT_CONFIG.payoutThresholdDrops),
      minPayout: str(cfg.minPayoutDrops || DEFAULT_CONFIG.minPayoutDrops),
      reserve: str(cfg.reserveDrops || DEFAULT_CONFIG.reserveDrops),
    };
  }
  for (const [id, raw] of Object.entries(cfg.assets || {})) {
    if (!raw || typeof raw !== 'object') continue;
    const ledger = raw.ledger === 'xrpl' ? 'xrpl' : 'xahau';
    const code = String(raw.code || id);
    const isIou = raw.kind === 'iou' || !!raw.issuer;
    const spec = {
      id,
      code,
      scale: Number.isInteger(raw.scale) ? raw.scale : 6,
      ledger,
      kind: isIou ? 'iou' : 'native',
      payoutThreshold: str(raw.payoutThreshold !== undefined ? raw.payoutThreshold : (cfg.payoutThresholdDrops || DEFAULT_CONFIG.payoutThresholdDrops)),
      minPayout: str(raw.minPayout !== undefined ? raw.minPayout : (cfg.minPayoutDrops || DEFAULT_CONFIG.minPayoutDrops)),
      reserve: str(raw.reserve !== undefined ? raw.reserve : (isIou ? '0' : (ledger === 'xrpl' ? (cfg.xrplReserveDrops || '12000000') : (cfg.reserveDrops || DEFAULT_CONFIG.reserveDrops)))),
    };
    if (isIou) {
      spec.currency = String(raw.currency || code);
      spec.issuer = String(raw.issuer);
    }
    catalog[id] = spec;
  }
  return catalog;
}

function makeConfig(overrides = {}) {
  return Object.freeze({ ...DEFAULT_CONFIG, ...overrides });
}

function initialState() {
  return {
    version: STATE_VERSION,
    seq: 0,                 // deterministic id counter
    rounds: 0,
    lastLcl: 0,             // last consensus ledger sequence number processed
    lastTs: 0,              // last consensus timestamp processed
    peers: {},              // pubkey -> peer record
    pending: {},            // outId -> in-flight packet
    channels: {},           // channelId -> observed channel + claim bookkeeping (channels paying in)
    outChannels: {},        // channelId -> a channel of ours paying a peer out by claims: { peer, destination, tag, publicKey, amount, balance, claimed, lastClaimSig, expiration, ... }
    payouts: {},            // intentId -> payout record
    treasury: {
      masterBalance: '0', evrBalance: '0', feesAccrued: '0', assetFees: {},
      ledgerIndex: 0, offerPending: null, offerBackoffUntilLcl: 0,
      evrSpentSinceFact: 0, // EVR paid for renewals since the last observation reported the balance
      lease: null,          // latest voted lease fact: { deadlineMs, quorum, signers, momentMs, ... }
      leaseNote: null,      // why the bridge could not (fully) tell, when it could not
      quorum: null,         // latest voted quorum trust assessment: { trusted, signerCount, signerQuorum, ... }
      clock: null,          // Evernode's moment clock once a vote carried it: { momentSec, baseIdx }
      accountReserve: null, // the ledger's own reserve for the account (base + owner count x increment), when the bridge can tell
      creditWrittenOff: '0', // probe credit that left with pruned peers who never repaid it
    },
    lastWill: null,         // set while winding down: { sinceLcl, sinceTs, deadlineMs }
    leases: {},             // node pubkey -> renewal bookkeeping: { pending, attempts, backoffUntilLcl, lastLcl, extendedLcl, moments }
    pool: { totalShares: '0', ownShares: '0', startedLcl: null }, // liquidity shares: providers' and the cluster's own
    succession: null,       // the heir, once named: { to: { address, nodes, build }, phase, deadlineTs, ... }
    thresholdKey: null,     // the cluster's one key (threshold Ed25519, held in shares by the nodes), once voted: { pub, epoch, members, threshold }
    neighbours: {},         // account -> peer key: the clusters we know (from their accounts' Domain), peers with a `cluster` record
    mailboxes: {},          // account -> { seq, entries: [{ seq, m, sig, id, lcl, req?, claim?, csig?, amt? }], head, headPending }: the page we keep for a neighbour — everything we say to it, signed by the key, read by its nodes (docs/peering.md)
    domainWanted: {},       // account -> lcl: accounts whose Domain the bridge should read (a cluster named in a destination, a channel's owner)
    routeChannels: {},      // channelId -> ledger-verified transit PayChannel fact for multi-hop routes
    routeChannelsWanted: {}, // channelId -> lcl: transit channel IDs the bridge should verify on the ledger
    neighbourPayoutsWanted: {}, // txHash -> { account, amount, lcl, plannedLedger }: neighbour payouts awaiting ledger verification
    pendingInherits: {},    // txHash -> { from, to, amount, lcl, credited }: neighbour inherit hand-over payouts in flight
    endpoints: null,        // our nodes' user endpoints as the bridge last voted them (for our own Domain)
    ownDomain: null,        // our account's Domain as the ledger last showed it
    inheritance: { scannedTo: 0, credited: {} }, // hand-over payments from the predecessor, credited once each (by hash)
    ledgers: {
      xahau: { balance: '0', ledgerIndex: 0, accountReserve: null, ious: {} },
      xrpl: { balance: '0', ledgerIndex: 0, accountReserve: null, ious: {} },
    },
    rates: {},              // assetId -> { rate: "<BigInt scaled by 1e12>", lcl, source }
    deposits: { scannedTo: { xahau: 0, xrpl: 0 }, credited: {} }, // on-ledger IOU/native deposits with everlink/deposit memo
    stats: { prepares: 0, fulfills: 0, rejects: 0, expiries: 0, claims: 0 },
  };
}

function ensurePeer(state, pubkey, lcl, config) {
  let p = state.peers[pubkey];
  if (!p) {
    p = state.peers[pubkey] = {
      balance: str((config && config.devFaucetDrops) || '0'), held: '0', payoutAddress: null, payoutTag: null,
      withdrawRequested: false, inflight: {}, pendingPayout: null, lpShares: '0',
      firstSeenLcl: lcl, lastSeenLcl: lcl,
    };
  }
  p.lastSeenLcl = lcl;
  return p;
}

// A cluster's ILP prefix is <ilpAddress>.<its account>, unique and verifiable on the ledger; its
// peers are <prefix>.<key>. Without an account (a local run) the prefix is <ilpAddress> alone.
function clusterPrefix(config) {
  return config.masterAddress ? `${config.ilpAddress}.${config.masterAddress}` : config.ilpAddress;
}
function peerAddress(config, pubkey) {
  return `${clusterPrefix(config)}.${pubkey}`;
}
// The peer key a cluster is known by: its threshold key in HotPocket's form.
function clusterPeerKey(pub) { return `ed${String(pub).slice(2).toLowerCase()}`; }

// Where a peer's money goes when it is paid out without asking: the address it registered with
// settle_to, or else the account that owned the first channel it funded itself from (remembered
// on the peer record when the channel was bound, so it survives the channel closing). Null when
// neither exists.
function payoutHome(state, pubkey) {
  const p = state.peers[pubkey];
  if (!p) return null;
  if (p.payoutAddress) return { address: p.payoutAddress, tag: p.payoutTag, source: 'settle_to' };
  if (p.channelOwner) return { address: p.channelOwner, tag: null, source: 'channel' };
  const mine = Object.entries(state.channels).filter(([, c]) => c.peer === pubkey && c.owner).sort(([a], [b]) => (a < b ? -1 : 1));
  if (mine.length) return { address: mine[0][1].owner, tag: null, source: 'channel' };
  return null;
}

// Rounds to wait before retrying a peer's payout after it failed n times in a row.
function payoutBackoff(failures) {
  return Math.min(PAYOUT_BACKOFF_ROUNDS * 2 ** Math.max(0, failures - 1), PAYOUT_BACKOFF_MAX_ROUNDS);
}
// Rounds to wait before renewing a node's lease again after n failures in a row.
function leaseBackoff(failures) {
  return Math.min(LEASE_RETRY_ROUNDS * 2 ** Math.max(0, failures - 1), LEASE_RETRY_MAX_ROUNDS);
}

function nextId(state, prefix) {
  state.seq += 1;
  return `${prefix}${state.seq}`;
}

// F08 data per RFC-27: receivedAmount (uint64) + maximumAmount (uint64).
function amountTooLargeData(received, maximum) {
  const b = Buffer.alloc(16);
  b.writeBigUInt64BE(received, 0);
  b.writeBigUInt64BE(maximum, 8);
  return b;
}

// Largest input amount whose post-fee output does not exceed `maxOut` (exact BigInt inverse of bpsOf + feeFlat).
function maxInputForFee(maxOut, feeBps, feeFlat) {
  const mo = toBig(maxOut);
  if (mo <= 0n) return 0n;
  const bps = BigInt(feeBps || 0);
  const flat = toBig(feeFlat || '0');
  if (bps >= 10000n) return 0n;
  const outOf = (inp) => {
    if (inp <= 0n) return 0n;
    const fee = bpsOf(inp, Number(bps)) + flat;
    return inp > fee ? inp - fee : 0n;
  };
  let est = ((mo + flat) * 10000n) / (10000n - bps);
  while (outOf(est + 1n) <= mo) est += 1n;
  while (est > 0n && outOf(est) > mo) est -= 1n;
  return est;
}

class RoundContext {
  constructor(state, config, { timestamp, lclSeqNo, connected }) {
    this.state = state;
    this.config = config;
    this.ts = timestamp;
    this.lcl = lclSeqNo;
    this.connected = connected || new Set();
    this.outputs = [];
    this.intents = [];
    this.log = [];
  }

  out(peer, msg) {
    const p = this.state.peers[peer];
    if (p && p.cluster) return this.mailboxPush(p.cluster.account, msg);
    this.outputs.push({ peer, msg });
  }

  // ---- Multi-asset & dual-ledger helpers ---------------------------------------------------

  catalog() {
    if (!this._catalog) this._catalog = assetCatalog(this.config);
    return this._catalog;
  }
  baseAsset() { return String(this.config.assetCode || 'XAH'); }
  baseLedger() { return this.baseAsset() === 'XRP' ? 'xrpl' : 'xahau'; }
  peerAsset(p) {
    const cat = this.catalog();
    return (p && p.asset && cat[p.asset]) ? p.asset : this.baseAsset();
  }
  peerAssetSpec(p) {
    const cat = this.catalog();
    return cat[this.peerAsset(p)] || cat[this.baseAsset()];
  }
  isPeerFlat(p) {
    if (!p) return true;
    return toSigned(p.balance) === 0n && toBig(p.held) === 0n && !p.pendingPayout && Object.keys(p.inflight || {}).length === 0 && this.lpShares(p) === 0n;
  }
  ledgerState(ledger) {
    const { state } = this;
    if (!state.ledgers) {
      state.ledgers = {
        xahau: { balance: state.treasury.masterBalance || '0', ledgerIndex: state.treasury.ledgerIndex || 0, accountReserve: state.treasury.accountReserve || null, ious: {} },
        xrpl: { balance: '0', ledgerIndex: 0, accountReserve: null, ious: {} },
      };
    }
    const key = ledger === 'xrpl' ? 'xrpl' : 'xahau';
    if (!state.ledgers[key]) state.ledgers[key] = { balance: '0', ledgerIndex: 0, accountReserve: null, ious: {} };
    if (!state.ledgers[key].ious) state.ledgers[key].ious = {};
    return state.ledgers[key];
  }
  ledgerAccount(ledger) {
    return ledger === 'xrpl' ? (this.config.xrplAddress || null) : (this.config.masterAddress || null);
  }
  // Which ledger and native asset a channel to neighbour `p` uses: XRPL when both sides publish
  // an XRPL multisig vault and this cluster prefers XRPL (or is XRP-native / peer uses XRP),
  // otherwise Xahau.
  neighbourLink(p) {
    const c = p && p.cluster;
    const bothXrpl = !!(this.config.xrplAddress && c && c.xrpl);
    const useXrpl = bothXrpl && (
      this.config.preferClusterLedger === 'xrpl'
      || (this.config.preferClusterLedger !== 'xahau' && (this.baseAsset() === 'XRP' || (p && p.asset === 'XRP')))
    );
    if (useXrpl) {
      return { ledger: 'xrpl', asset: 'XRP', sourceAccount: this.config.xrplAddress, destAccount: c.xrpl };
    }
    return { ledger: 'xahau', asset: 'XAH', sourceAccount: this.config.masterAddress, destAccount: c ? c.account : null };
  }
  resolveRate(assetId) {
    const base = this.baseAsset();
    if (assetId === base) return { rate: RATE_SCALE, source: 'base', lcl: this.lcl };
    const live = this.state.rates && this.state.rates[assetId];
    const maxAge = Number(this.config.rateMaxAgeRounds);
    if (live && live.rate) {
      const age = this.lcl - (live.lcl || 0);
      if (!(maxAge > 0) || age <= maxAge) {
        try { return { rate: toPosBig(live.rate), source: 'voted', lcl: live.lcl }; } catch (e) { /* ignore invalid */ }
      }
      // A live rate was voted earlier and is now stale: refuse rather than silently reverting to config.
      if (maxAge > 0) return null;
    }
    const cfgRates = this.config.fxRates;
    if (cfgRates && cfgRates[assetId] !== undefined && cfgRates[assetId] !== null) {
      try { return { rate: toPosBig(cfgRates[assetId]), source: 'config', lcl: this.lcl }; } catch (e) { /* ignore */ }
    }
    return null;
  }
  assetReserveFloor(assetId, winding) {
    const spec = this.catalog()[assetId];
    if (!spec) return 0n;
    if (spec.kind === 'iou') return toBig(spec.reserve || '0');
    if (spec.ledger === 'xahau') return this.reserveFloor(winding);
    let floor = winding ? bigMin(toBig(spec.reserve || this.config.xrplReserveDrops || '12000000'), toBig(this.config.lastWillReserveDrops)) : toBig(spec.reserve || this.config.xrplReserveDrops || '12000000');
    const ls = this.ledgerState('xrpl');
    if (ls.accountReserve) {
      const seen = toBig(ls.accountReserve);
      if (seen > floor) floor = seen;
    }
    return floor;
  }
  assetLiabilities(assetId) {
    const base = this.baseAsset();
    let sum = 0n;
    for (const p of Object.values(this.state.peers)) {
      if (this.peerAsset(p) !== assetId) continue;
      const b = toSigned(p.balance);
      sum += (b > 0n ? b : 0n) + toBig(p.held);
    }
    for (const pend of Object.values(this.state.pending)) {
      const toA = pend.toAsset || base;
      const fromA = pend.fromAsset || base;
      if (!pend.cluster && toA === assetId && fromA !== assetId) sum += toBig(pend.outAmount);
    }
    for (const po of Object.values(this.state.payouts)) {
      if (!po.bequest && (po.asset || base) === assetId) sum += toBig(po.amount);
    }
    return sum;
  }
  freeAssetInventory(assetId) {
    const spec = this.catalog()[assetId];
    if (!spec) return 0n;
    const ls = this.ledgerState(spec.ledger);
    if (spec.kind === 'iou') {
      const bal = toBig((ls.ious && ls.ious[assetId]) || '0');
      return bal - this.assetReserveFloor(assetId, false) - this.assetLiabilities(assetId);
    }
    let assets = spec.ledger === 'xahau' ? toBig(this.state.treasury.masterBalance) : toBig(ls.balance || '0');
    for (const ch of Object.values(this.state.channels)) {
      if ((ch.ledger || 'xahau') !== spec.ledger) continue;
      const un = toBig(ch.lastClaimAmount) - toBig(ch.ledgerBalance);
      if (un > 0n) assets += un;
    }
    for (const oc of Object.values(this.state.outChannels || {})) {
      if ((oc.ledger || 'xahau') !== spec.ledger) continue;
      const rem = toBig(oc.amount) - toBig(oc.claimed);
      if (rem > 0n) assets += rem;
    }
    return assets - this.assetReserveFloor(assetId, false) - this.assetLiabilities(assetId);
  }
  availableForLedgerNative(ledger, winding) {
    const assetId = ledger === 'xrpl' ? 'XRP' : 'XAH';
    const bal = ledger === 'xahau' ? toBig(this.state.treasury.masterBalance) : toBig(this.ledgerState('xrpl').balance || '0');
    let avail = bal - this.assetReserveFloor(assetId, winding);
    for (const po of Object.values(this.state.payouts)) {
      if (po.bequest === 'evr' || po.channel) continue;
      const poLedger = po.ledger || 'xahau';
      const poAsset = po.asset || this.baseAsset();
      const spec = this.catalog()[poAsset];
      if (poLedger === ledger && (!spec || spec.kind === 'native')) avail -= toBig(po.amount);
    }
    for (const p of Object.values(this.state.peers)) {
      if (p.outChannelPending && (p.outChannelPending.ledger || 'xahau') === ledger) avail -= toBig(p.outChannelPending.amount);
    }
    for (const oc of Object.values(this.state.outChannels || {})) {
      if (oc.fundPending && (oc.ledger || 'xahau') === ledger) avail -= toBig(oc.fundPending.amount);
    }
    return avail;
  }
  availableForIou(assetId) {
    const spec = this.catalog()[assetId];
    if (!spec || spec.kind !== 'iou') return 0n;
    const ls = this.ledgerState(spec.ledger);
    let avail = toBig((ls.ious && ls.ious[assetId]) || '0') - toBig(spec.reserve || '0');
    for (const po of Object.values(this.state.payouts)) {
      if (!po.bequest && po.asset === assetId) avail -= toBig(po.amount);
    }
    return avail;
  }

  // ---- Peering: the link between two contracts (docs/peering.md) --------------------------

  // Everything we say to a neighbour waits in the page we keep for it, in one sequence: our
  // packets and claims to it (`req`), our answers to its. Its nodes read the page (the `mailbox`
  // read request) and its signed head acknowledges how far it has taken it (applyMailbox);
  // nothing is dropped before that — a Fulfill lost here would be money spent on one book and
  // refunded on the other. What is not signed yet (a `sign` intent in the bridge phase) is not
  // served. A `claim` ({ channel, amount }) rides along under a second signature (`csig`); `amt`
  // is what the packet in the entry will debit of ours there once the neighbour takes it.
  mailboxPush(account, m, { claim = null, amt = null, req = false } = {}) {
    const { state } = this;
    if (!state.mailboxes) state.mailboxes = {};
    const mb = state.mailboxes[account] || (state.mailboxes[account] = { seq: 0, entries: [], head: null, headPending: null });
    mb.seq += 1;
    const entry = { seq: mb.seq, m, sig: null, id: nextId(state, 'm'), lcl: this.lcl };
    if (req) entry.req = true;
    if (claim) entry.claim = claim;
    if (amt !== null) entry.amt = str(amt);
    mb.entries.push(entry);
    return entry;
  }
  mailboxPrune(account, upTo) {
    const mb = this.state.mailboxes && this.state.mailboxes[account];
    if (!mb) return;
    mb.entries = mb.entries.filter((e) => e.seq > upTo);
  }
  // A page full of what the neighbour has not read takes no more of its messages that need an
  // answer (applyMailbox), which keeps it bounded; our own packets to it are refused past the
  // same size (forwardToCluster).
  mailboxFull(account) {
    const mb = this.state.mailboxes && this.state.mailboxes[account];
    return !!mb && mb.entries.length >= this.config.mailboxMaxEntries;
  }
  pageEntries(account) {
    const mb = this.state.mailboxes && this.state.mailboxes[account];
    return mb ? mb.entries : [];
  }

  // The bridge is asked to read an account's Domain — once, and not again within
  // DOMAIN_ASK_ROUNDS: the bridge caches it that long, and a neighbour whose messages we cannot
  // verify would otherwise have us read the ledger every round.
  askDomain(account) {
    const { state } = this;
    if (!state.domainAsked) state.domainAsked = {};
    if (state.domainWanted[account]) return false;
    if (this.lcl - (state.domainAsked[account] || -1e9) < DOMAIN_ASK_ROUNDS) return false;
    if (Object.keys(state.domainWanted).length >= 100) return false;
    state.domainAsked[account] = this.lcl;
    state.domainWanted[account] = this.lcl;
    return true;
  }

  // Known as a cluster: a peer record under its key with the account, the endpoints, and the
  // two books — what it holds of ours (`at`) and what we hold of it (the balance, like anyone's).
  ensureNeighbour(account, domain) {
    const { state } = this;
    const key = domain.key;
    if (state.thresholdKey && domain.pub === state.thresholdKey.pub) return null; // our own key: not a neighbour
    // A key names one cluster. An account whose Domain names a key another account is known by
    // is refused while that account has proved the key (a signed page head); before
    // that the newer claimant takes it — a Domain is cheap and anyone can copy a key into one,
    // but only the cluster itself can sign with it, and its signature settles the question.
    const holder = state.peers[key];
    if (holder && holder.cluster && holder.cluster.account !== account) {
      if (holder.cluster.confirmedLcl) {
        if (!state.domainChecked) state.domainChecked = {};
        state.domainChecked[account] = this.lcl;
        this.note(`${account}: its Domain names the key of ${holder.cluster.account}; ignored`);
        return null;
      }
      this.note(`${account}: takes the key ${key.slice(0, 10)}… from ${holder.cluster.account}, which never signed with it`);
      delete state.neighbours[holder.cluster.account];
      holder.cluster.account = account;
      holder.payoutAddress = account;
    }
    const before = state.neighbours[account];
    if (before && before !== key) {
      // The neighbour signs with a new key now (a node of its was replaced): the record is the
      // same cluster's — its money, its packets in flight, its channels — and moves to the new
      // key whole, so that nothing in flight is stranded under the old one.
      const old = state.peers[before];
      if (old && old.cluster) {
        this.renamePeer(before, key);
        this.note(`neighbour ${account}: new key ${key.slice(0, 10)}…`);
      }
    }
    const p = ensurePeer(state, key, this.lcl, this.config);
    if (!p.cluster) {
      p.cluster = {
        account, pub: domain.pub, endpoints: domain.endpoints, xrpl: domain.xrpl || null, inSeq: 0, lastSeenLcl: 0, mailboxRound: 0,
        // Our money there, by our own book (docs/peering.md, "Two books"): free (`balance`, as
        // the neighbour will see it once it has taken what we sent, counting only the claims it
        // acknowledged), in flight (`held`), earned by it over the whole peering (`spent`),
        // signed for over the whole peering (`claimed`), paid back to our account (`paidOut`).
        // `claimed - spent` is what it holds of ours unearned, whatever it says.
        at: { balance: '0', held: '0', spent: '0', claimed: '0', paidOut: '0', verifiedPaidOut: '0' },
        acked: {},      // channel -> the claim total it acknowledged on that channel
        announcedRoutes: [], // routes beyond this neighbour announced in its signed head (verified against the ledger before use)
        successor: null, // heir notice from this neighbour, if any
        verifiedPayouts: {}, // txHash -> delivered drops verified on-ledger
        reported: null, wantChannel: 0, since: this.lcl, domainLcl: this.lcl,
      };
      this.note(`neighbour ${account}: cluster ${key.slice(0, 10)}… at ${domain.endpoints.join(', ')}${domain.xrpl ? ` (xrpl ${domain.xrpl})` : ''}`);
    } else {
      p.cluster.endpoints = domain.endpoints; p.cluster.pub = domain.pub; p.cluster.domainLcl = this.lcl;
      if (domain.xrpl !== undefined) p.cluster.xrpl = domain.xrpl || null;
    }
    p.payoutAddress = account; p.payoutTag = null; // its home is its account
    state.neighbours[account] = key;
    // Its mailbox here exists from now on, empty, so that its head can be signed and its nodes
    // find a signed word of ours when they read — which is how we become present to it.
    if (!state.mailboxes) state.mailboxes = {};
    if (!state.mailboxes[account]) state.mailboxes[account] = { seq: 0, entries: [], head: null, headPending: null };
    // If we already inherited a balance for this cluster's key from our predecessor before we knew
    // its Domain, push the `inherited` notice into its mailbox now so its books follow.
    if (state.inheritance && state.inheritance.credited) {
      for (const [txHash, rec] of Object.entries(state.inheritance.credited).sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (rec && rec.peer === key && !rec.notified) {
          rec.notified = true;
          this.mailboxPush(account, { t: 'inherited', amt: rec.amount, tx: txHash, from: this.config.predecessorAddress, balance: p.balance });
        }
      }
    }
    return p;
  }
  // A peer record under a new key: everything that names the old key names the new one.
  renamePeer(before, key) {
    const { state } = this;
    const old = state.peers[before];
    if (!old || before === key) return;
    const existing = state.peers[key];
    if (existing) {
      // Money under the new key already (an inherited credit, say) joins the record.
      old.balance = sstr(toSigned(old.balance) + toSigned(existing.balance));
      old.held = str(toBig(old.held) + toBig(existing.held));
      old.lpShares = str(toBig(old.lpShares || '0') + toBig(existing.lpShares || '0'));
      Object.assign(old.inflight, existing.inflight || {});
    }
    state.peers[key] = old;
    delete state.peers[before];
    if (old.cluster) old.cluster.key = key;
    for (const pend of Object.values(state.pending)) { if (pend.from === before) pend.from = key; if (pend.to === before) pend.to = key; }
    for (const po of Object.values(state.payouts)) if (po.peer === before) po.peer = key;
    for (const ch of Object.values(state.channels)) if (ch.peer === before) ch.peer = key;
    for (const oc of Object.values(state.outChannels || {})) if (oc.peer === before) oc.peer = key;
    for (const rec of Object.values((state.inheritance && state.inheritance.credited) || {})) if (rec.peer === before) rec.peer = key;
    for (const o of this.outputs) if (o.peer === before) o.peer = key;
  }
  // What a neighbour holds of ours unearned, by our count alone: signed for, less earned by the
  // packets we honoured, less what it kept against our book (a loss, written down), less what the
  // ledger itself verified it paid back to our account. The cap is on this; a neighbour's lie is
  // worth at most the cap, and it kept at most the cap before it is done with (applyMailbox).
  unearnedAt(c) {
    const at = c.at || {};
    const u = toBig(at.claimed || '0') - toBig(at.spent || '0') - toBig(at.writtenDown || '0') - toBig(at.verifiedPaidOut || '0');
    return u > 0n ? u : 0n;
  }

  // ---- Multi-hop channel-bonded routing (docs/peering.md, "Beyond neighbours") ------------
  // B may announce C to A only while B keeps an open channel to C, and A believes it only as far
  // as the ledger shows every channel along the path open and funded: a route exists exactly where
  // money already does.
  askRouteChannel(chId, ledger = 'xahau') {
    const { state } = this;
    const id = String(chId || '').toUpperCase();
    if (!HEX64_RE.test(id)) return false;
    if (!state.routeChannelsWanted) state.routeChannelsWanted = {};
    if (!state.routeChannelAsked) state.routeChannelAsked = {};
    if (state.routeChannelsWanted[id]) return false;
    if (this.lcl - (state.routeChannelAsked[id] || -1e9) < ROUTE_CHANNEL_ASK_ROUNDS) return false;
    if (Object.keys(state.routeChannelsWanted).length >= 100) return false;
    state.routeChannelAsked[id] = this.lcl;
    state.routeChannelsWanted[id] = ledger === 'xrpl' ? { lcl: this.lcl, ledger: 'xrpl' } : this.lcl;
    return true;
  }
  isRouteVerified(neighbourAccount, r) {
    const { state, config } = this;
    if (!r || !Array.isArray(r.path) || !Array.isArray(r.channels)) return false;
    if (!r.path.length || r.path.length !== r.channels.length) return false;
    if (1 + r.path.length > config.maxRouteHops) return false;
    if (r.path[r.path.length - 1] !== r.target) return false;
    const chain = [config.masterAddress, neighbourAccount, ...r.path];
    if (new Set(chain).size !== chain.length) return false;
    for (let i = 0; i < r.path.length; i++) {
      const expectedSrc = chain[i + 1];
      const expectedDst = chain[i + 2];
      const chId = r.channels[i];
      const hopLedger = (Array.isArray(r.ledgers) && r.ledgers[i] === 'xrpl') ? 'xrpl' : 'xahau';
      const rc = (state.routeChannels && state.routeChannels[chId]) || (expectedSrc === config.masterAddress && state.outChannels && state.outChannels[chId]);
      if (!rc || rc.missing) return false;
      if (hopLedger === 'xrpl') {
        if ((rc.ledger || 'xahau') !== 'xrpl') return false;
        if (!XRPL_ADDR_RE.test(rc.account || '') || !XRPL_ADDR_RE.test(rc.destination || '')) return false;
        const srcKnown = expectedSrc === config.masterAddress ? config.xrplAddress : (state.neighbours[expectedSrc] && state.peers[state.neighbours[expectedSrc]] && state.peers[state.neighbours[expectedSrc]].cluster && state.peers[state.neighbours[expectedSrc]].cluster.xrpl);
        const dstKnown = expectedDst === config.masterAddress ? config.xrplAddress : (state.neighbours[expectedDst] && state.peers[state.neighbours[expectedDst]] && state.peers[state.neighbours[expectedDst]].cluster && state.peers[state.neighbours[expectedDst]].cluster.xrpl);
        if (srcKnown && rc.account !== srcKnown) return false;
        if (dstKnown && rc.destination !== dstKnown) return false;
      } else {
        if (rc.account !== expectedSrc || rc.destination !== expectedDst) return false;
      }
      if (rc.expiration && rc.expiration <= this.ts) return false;
      try { if (toBig(rc.amount) <= toBig(rc.balance || '0')) return false; } catch (e) { return false; }
    }
    return true;
  }
  routesForNeighbour(readerAccount) {
    const { state, config } = this;
    if (!config.masterAddress || config.maxRouteHops <= 1) return [];
    if (state.lastWill || (state.succession && state.succession.phase !== 'announced')) return [];
    const best = new Map(); // target -> { target, path, channels, ledgers? }
    const consider = (cand) => {
      const prev = best.get(cand.target);
      if (!prev || cand.path.length < prev.path.length || (cand.path.length === prev.path.length && cand.path.join(',') < prev.path.join(','))) {
        best.set(cand.target, cand);
      }
    };
    for (const [acc, k] of Object.entries(state.neighbours || {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (acc === readerAccount || acc === config.masterAddress) continue;
      const np = state.peers[k];
      const nc = np && np.cluster;
      if (!nc || !this.isPresent(k) || this.mismatched(nc)) continue;
      if (nc.successor && nc.successor.phase !== 'announced') continue;
      const oc = this.channelTo(k);
      if (!oc || toBig(oc.amount) <= toBig(oc.balance || '0')) continue;
      const ocLedger = oc.ledger === 'xrpl' ? 'xrpl' : 'xahau';
      // 1 hop beyond us: our own open channel to `acc`.
      consider(ocLedger === 'xrpl'
        ? { target: acc, path: [acc], channels: [oc.id], ledgers: ['xrpl'] }
        : { target: acc, path: [acc], channels: [oc.id] });
      // Transitive verified routes through `acc` (still within maxRouteHops when readerAccount adds 1 hop).
      for (const r of nc.announcedRoutes || []) {
        if (1 + r.path.length > config.maxRouteHops - 1) continue;
        if (r.target === readerAccount || r.path.includes(readerAccount) || r.path.includes(config.masterAddress)) continue;
        if (!this.isRouteVerified(acc, r)) continue;
        const subLedgers = Array.isArray(r.ledgers) && r.ledgers.length === r.path.length ? r.ledgers : r.path.map(() => 'xahau');
        const ledgers = [ocLedger, ...subLedgers];
        consider({
          target: r.target,
          path: [acc, ...r.path],
          channels: [oc.id, ...r.channels],
          ...(ledgers.some((l) => l !== 'xahau') ? { ledgers } : {}),
        });
      }
    }
    return [...best.values()].sort((a, b) => (a.target < b.target ? -1 : 1)).slice(0, MAX_ANNOUNCED_ROUTES);
  }
  activeRoutes(excludeAccount = null) {
    const { state, config } = this;
    if (!config.masterAddress || config.maxRouteHops <= 1) return [];
    const byTarget = new Map();
    for (const [viaAcc, viaKey] of Object.entries(state.neighbours || {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (viaAcc === excludeAccount) continue;
      const vp = state.peers[viaKey];
      const vc = vp && vp.cluster;
      if (!vc || !this.isPresent(viaKey) || this.mismatched(vc)) continue;
      if (vc.successor && vc.successor.phase !== 'announced') continue;
      const funded = !!this.channelTo(viaKey);
      for (const r of vc.announcedRoutes || []) {
        if (excludeAccount && (r.target === excludeAccount || r.path.includes(excludeAccount))) continue;
        if (!this.isRouteVerified(viaAcc, r)) continue;
        const cand = { target: r.target, nextHopAccount: viaAcc, nextHopKey: viaKey, hops: 1 + r.path.length, path: [viaAcc, ...r.path], channels: r.channels.slice(), funded };
        const prev = byTarget.get(cand.target);
        const better = !prev
          || (cand.funded && !prev.funded)
          || (cand.funded === prev.funded && cand.hops < prev.hops)
          || (cand.funded === prev.funded && cand.hops === prev.hops && cand.nextHopAccount < prev.nextHopAccount);
        if (better) byTarget.set(cand.target, cand);
      }
    }
    return [...byTarget.values()].sort((a, b) => (a.target < b.target ? -1 : 1));
  }
  withClusterChannelCount() {
    const { state } = this;
    let n = 0;
    for (const k of Object.values(state.neighbours || {})) {
      const p = state.peers[k];
      if (p && p.cluster && (this.channelTo(k) || p.outChannelPending)) n += 1;
    }
    return n;
  }
  // The books disagree: for good (it kept the cap), or for a long while.
  mismatched(c) {
    return !!(c.mismatch && (c.mismatch.hard || this.lcl - c.mismatch.lcl <= ENTRY_MAX_ROUNDS));
  }
  // What we can pay for at a neighbour right now: its free balance of ours by our book, plus the
  // claims in our page for it that it has not acknowledged yet (they precede the packets that
  // need them, and it takes the page in order).
  usableAt(p) {
    const c = p.cluster;
    let sum = toSigned(c.at.balance);
    const pending = {};
    for (const e of this.pageEntries(c.account)) if (e.claim) { const a = toBig(e.claim.amount); if (!pending[e.claim.channel] || a > pending[e.claim.channel]) pending[e.claim.channel] = a; }
    for (const [ch, a] of Object.entries(pending)) { const acked = toBig((c.acked || {})[ch] || '0'); if (a > acked) sum += a - acked; }
    return sum;
  }
  isPresent(peer) {
    const p = this.state.peers[peer];
    if (!p || !p.cluster) return this.connected.has(peer);
    if (!p.cluster.lastSeenLcl) return false; // never heard from: not present, however young the cluster
    return this.lcl - p.cluster.lastSeenLcl <= this.config.clusterPresenceRounds;
  }
  // Our channel to a neighbour, under the key we sign with, open and not closing.
  channelTo(peer) {
    const { state } = this;
    const key = state.thresholdKey;
    const p = state.peers[peer];
    if (!key || !p || !p.outChannel || !p.cluster) return null;
    const oc = state.outChannels[p.outChannel];
    if (!oc || oc.publicKey !== key.pub || oc.expiration) return null;
    const link = this.neighbourLink(p);
    return (oc.ledger || 'xahau') === link.ledger && oc.destination === link.destAccount ? oc : null;
  }

  // Another cluster's hello: an account whose Domain to read, so that we start reading its
  // page — the only thing ever pushed between clusters, since a node of ours can neither stay
  // for a HotPocket input to be taken nor sign for the cluster. Rate-limited: anyone can name
  // an account, and an account found to be no cluster is not read again for a while.
  handleHello(carrier, account) {
    const { state } = this;
    if (account === this.config.masterAddress) return;
    const key = state.neighbours[account];
    if (key && state.peers[key] && state.peers[key].cluster) return; // known: its page is read every round
    if (state.domainChecked && this.lcl - (state.domainChecked[account] || -1e9) < DOMAIN_CHECKED_ROUNDS) return; // looked up lately and no cluster: as for a packet naming it
    if (this.askDomain(account)) this.note(`hello from ${account}: reading its Domain`);
  }

  // What a neighbour's page told us, voted in as a fact: its head (how far it has taken our
  // page, its newest entry, our own money there as it sees it) and its entries — its packets
  // and claims to us, handled as its own inputs, and its answers to ours — each signed by its
  // key, so a node of its can serve a stale page and cannot invent one. Taken once and in order.
  applyMailbox(account, mb) {
    const { state, config } = this;
    const key = state.neighbours[account];
    const p = key && state.peers[key];
    if (!p || !p.cluster || !mb || !mb.head || typeof mb.head !== 'object') return;
    const c = p.cluster;
    const head = mb.head;
    if (!Number.isInteger(head.round) || !Number.isInteger(head.acked) || !Number.isInteger(head.seq) || head.acked < 0 || head.seq < 0) return;
    if (head.round <= c.mailboxRound) return; // older than what we have
    if (!claims.verifyMailboxHead({ ownerAccount: account, readerAccount: config.masterAddress, head, signature: head.sig, publicKey: c.pub })) {
      if (this.askDomain(account)) this.note(`neighbour ${account}: its page head does not verify under the key we know; reading its Domain again`);
      return;
    }
    c.mailboxRound = head.round;
    c.lastSeenLcl = this.lcl; c.confirmedLcl = this.lcl; p.lastSeenLcl = this.lcl; // it signs with the key its Domain names: the key is its
    // Multi-hop routes beyond this neighbour, carried in its signed head. We record only
    // well-formed, loop-free announcements and ask the ledger to verify every channel they name
    // before any packet is routed along them (docs/peering.md, "Beyond neighbours").
    const announced = [];
    if (Array.isArray(head.routes) && config.maxRouteHops > 1) {
      for (const r of head.routes.slice(0, MAX_ANNOUNCED_ROUTES)) {
        if (!r || typeof r !== 'object' || !XRPL_ADDR_RE.test(r.target || '')) continue;
        if (!Array.isArray(r.path) || !Array.isArray(r.channels) || !r.path.length || r.path.length !== r.channels.length) continue;
        if (1 + r.path.length > config.maxRouteHops) continue;
        if (r.path[r.path.length - 1] !== r.target) continue;
        if (!r.path.every((a) => XRPL_ADDR_RE.test(a || ''))) continue;
        const channels = r.channels.map((id) => String(id || '').toUpperCase());
        if (!channels.every((id) => HEX64_RE.test(id))) continue;
        const chain = [config.masterAddress, account, ...r.path];
        if (new Set(chain).size !== chain.length) continue;
        const ledgers = Array.isArray(r.ledgers) && r.ledgers.length === r.path.length && r.ledgers.every((l) => l === 'xahau' || l === 'xrpl') && r.ledgers.some((l) => l !== 'xahau')
          ? r.ledgers.slice() : null;
        announced.push({ target: r.target, path: r.path.slice(), channels, ...(ledgers ? { ledgers } : {}) });
        for (let i = 0; i < channels.length; i++) {
          const chId = channels[i];
          const chLedger = ledgers ? ledgers[i] : 'xahau';
          const cached = state.routeChannels && state.routeChannels[chId];
          if (!cached || this.lcl - (cached.lcl || 0) >= ROUTE_CHANNEL_REFRESH_ROUNDS) this.askRouteChannel(chId, chLedger);
        }
      }
    }
    c.announcedRoutes = announced;
    // What it has taken of ours is done with — up to what our last signed head served it: past
    // that it cannot have taken anything, whatever its head says.
    const served = state.mailboxes[account] && state.mailboxes[account].head ? state.mailboxes[account].head.seq : 0;
    this.mailboxPrune(account, Math.min(head.acked, served));
    for (const e of (mb.entries || []).slice().sort((a, b) => a.seq - b.seq)) {
      if (!e || !Number.isInteger(e.seq) || e.seq <= c.inSeq || !e.m || typeof e.m !== 'object' || typeof e.m.t !== 'string' || e.seq > head.seq) continue;
      if (e.seq !== c.inSeq + 1) break; // a gap: nothing past it (they are taken in order)
      if (!claims.verifyMailboxEntry({ ownerAccount: account, readerAccount: config.masterAddress, seq: e.seq, m: e.m, signature: e.sig, publicKey: c.pub })) break;
      if (e.m.t !== 'ack' && this.mailboxFull(account)) {
        // Our page for it is full of what it has not read: nothing that needs an answer is
        // taken until it reads — it keeps the entry (a packet in it expires there).
        if (this.lcl - (c.fullNotedLcl || -1e9) >= DOMAIN_ASK_ROUNDS) { c.fullNotedLcl = this.lcl; this.note(`neighbour ${account}: our page for it is full (${config.mailboxMaxEntries}); its messages wait until it reads`); }
        break;
      }
      c.inSeq = e.seq;
      this.applyPageEntry(key, e);
    }
    let reported;
    try { reported = toBig(head.balance); } catch (e) { return; }
    let reportedHeld = 0n;
    try { reportedHeld = toBig(head.held || '0'); } catch (e) { reportedHeld = 0n; }
    c.reported = { balance: str(reported), held: str(reportedHeld), round: head.round, lcl: this.lcl };
    // Its book against ours, once every entry up to its head is in (a read returns a page; the
    // last page has them all): what it holds of ours free should be our record less the
    // packets still in our page for it. Lower means it kept something we count — a Fulfill
    // after our expiry, a lie — and our record follows it down; never up, since a neighbour's
    // word raises nothing (docs/peering.md, "Two books"): what it will not corroborate we do
    // not spend, and what it says it holds beyond our record it can only ever give back. What
    // is written down is a loss, counted against the cap: past it, the neighbour is done with.
    // Any excess of `reportedHeld` above our local `c.at.held` is a packet whose hold we just
    // released on expiry 1 round before the neighbour's head reflected its own expiry sweep:
    // those drops are still held in flight there, not stolen.
    if (c.inSeq < head.seq) return;
    let unseen = 0n;
    for (const e of this.pageEntries(account)) if (e.amt) unseen += toBig(e.amt);
    const ours = toSigned(c.at.balance) + unseen;
    const localHeld = toBig(c.at.held || '0');
    const laggingHeld = reportedHeld > localHeld ? (reportedHeld - localHeld) : 0n;
    const effectiveReported = reported + laggingHeld;
    if (effectiveReported < ours) {
      const down = ours - effectiveReported;
      c.at.balance = sstr(toSigned(c.at.balance) - down);
      // A payment to us it announced accounts for that much of the fall; the rest is a loss.
      const pending = toBig(c.payoutPending || '0');
      const paid = pending < down ? pending : down;
      c.payoutPending = str(pending - paid);
      c.at.paidOut = str(toBig(c.at.paidOut || '0') + paid);
      c.at.writtenDown = str(toBig(c.at.writtenDown || '0') + (down - paid));
      this.note(`neighbour ${account}: holds ${reported} drops of ours free, our book said ${ours}: ${paid ? `${paid} drops on their way to our account, ` : ''}${down - paid} drops written down`);
      if (toBig(c.at.writtenDown) >= toBig(config.neighbourBalanceCapDrops) && !(c.mismatch && c.mismatch.hard)) {
        c.mismatch = { reason: `kept ${c.at.writtenDown} drops of ours, the cap`, lcl: this.lcl, hard: true };
        this.note(`neighbour ${account}: has kept the cap; no more through it`);
      }
    }
  }
  // One entry of a neighbour's page: its packet, claim, ack or withdrawal is its own input
  // here (a claim under the signature that rode with it); its answer to ours is applied.
  applyPageEntry(key, e) {
    const m = e.m;
    switch (m.t) {
      case 'ilp': {
        let pkt;
        try { pkt = ilp.decode(Buffer.from(String(m.p), 'base64')); } catch (e2) { return; }
        if (pkt.type === 'prepare') return this.handleInput(key, JSON.stringify(m), { fromCluster: true });
        if (typeof m.id === 'string') this.handleReply(key, m.id, pkt);
        return;
      }
      case 'claim': {
        const withSig = { ...m };
        if (typeof e.csig === 'string') withSig.sig = e.csig;
        return this.handleInput(key, JSON.stringify(withSig), { fromCluster: true });
      }
      case 'ack': return; // presence: noted on the way in
      case 'withdraw': return this.handleInput(key, JSON.stringify(m), { fromCluster: true });
      default: return this.applyMailboxEntry(key, m);
    }
  }
  applyMailboxEntry(key, m) {
    const { state } = this;
    const p = state.peers[key];
    const c = p.cluster;
    switch (m.t) {
      case 'claim_ack': {
        // The neighbour took (or refused) a claim of ours on a channel to it. Taken: the money
        // is ours there now, by its word about our own signature — the one thing it says that
        // raises our book, and only up to what we signed. Refused for a passing reason (its
        // channel fact is behind ours): sent again after a short wait. Refused for good: the
        // books disagree and nothing more is routed through it for a long while.
        const ch = String(m.ch); let amt;
        try { amt = toBig(m.amt); } catch (e) { return; }
        const oc = state.outChannels[ch];
        const gone = c.signedGone && c.signedGone[ch] !== undefined ? toBig(c.signedGone[ch]) : null;
        const signed = oc ? toBig(oc.claimed) : gone;
        if (signed === null) return; // not a channel of ours to it: nothing it says about one counts
        const credit = (total) => {
          const known = toBig((c.acked || (c.acked = {}))[ch] || '0');
          const t = total > signed ? signed : total;
          if (t <= known) return;
          c.acked[ch] = str(t);
          c.at.balance = sstr(toSigned(c.at.balance) + (t - known));
          c.claimRetries = 0; c.claimRetryLcl = 0;
        };
        if (m.ok === true) { credit(amt); c.mismatch = null; return; }
        if (m.ok !== false) return;
        const reason = String(m.reason || '');
        if (reason === 'claim amount must exceed previous claim' && m.last !== undefined) {
          // It holds this much or more of that channel already: an acknowledgement in disguise.
          let last; try { last = toBig(m.last); } catch (e) { return; }
          credit(last);
          return;
        }
        this.note(`neighbour ${c.account} refused our claim ${m.amt} on ${ch.slice(0, 8)}: ${reason}`);
        if (CLAIM_TRANSIENT_REASONS.has(reason)) {
          c.claimRetries = (c.claimRetries || 0) + 1;
          c.claimRetryLcl = this.lcl + Math.min(CLAIM_RETRY_ROUNDS * 2 ** (c.claimRetries - 1), CLAIM_RETRY_MAX_ROUNDS);
        } else c.mismatch = { reason: `claim refused: ${reason}`, lcl: this.lcl };
        return;
      }
      case 'payout': {
        // Our balance there, paid to our account (asked for in a wind-down) or handed over to its
        // heir (succession). Its book of ours fell by that much when it planned the payment, and
        // ours follows it down through the head as ever; what it says it paid only names that fall
        // a payout rather than a loss (the pool's count of our money at it drops). For payouts to
        // our account, we verify the transaction on the ledger before restoring cap headroom (and
        // write it down as a loss if it never lands); for heir hand-overs we track it in
        // pendingInherits until the heir confirms receipt under our key.
        if (!m.tx || typeof m.tx !== 'string') return;
        let amt; try { amt = toBig(m.amt); } catch (e) { return; }
        if (!c.payouts) c.payouts = {};
        if ((m.status === 'submitted' || m.status === 'validated') && !c.payouts[m.tx]) {
          const isInherit = m.inherit === true && XRPL_ADDR_RE.test(m.to || '') && m.to !== this.config.masterAddress;
          c.payouts[m.tx] = { amount: str(amt), lcl: this.lcl, ...(isInherit ? { inherit: true, to: m.to } : {}) };
          for (const k of Object.keys(c.payouts).slice(0, -20)) delete c.payouts[k];
          const written = toBig(c.at.writtenDown || '0');
          const explained = written < amt ? written : amt; // a fall already on our book, now explained
          c.at.writtenDown = str(written - explained);
          c.at.paidOut = str(toBig(c.at.paidOut || '0') + explained);
          if (amt > explained) c.payoutPending = str(toBig(c.payoutPending || '0') + (amt - explained)); // the rest falls with this head or a later one
          if (isInherit) {
            if (!state.pendingInherits) state.pendingInherits = {};
            state.pendingInherits[m.tx] = { from: c.account, to: m.to, amount: str(amt), lcl: this.lcl, credited: false };
            this.askDomain(m.to);
            this.note(`neighbour ${c.account}: handing our ${amt} drops over to heir ${m.to} (${m.tx})`);
          } else {
            if (!(c.verifiedPayouts && c.verifiedPayouts[m.tx])) {
              if (!state.neighbourPayoutsWanted) state.neighbourPayoutsWanted = {};
              state.neighbourPayoutsWanted[m.tx] = { account: c.account, amount: str(amt), lcl: this.lcl, plannedLedger: state.treasury.ledgerIndex || 0 };
            }
            this.note(`neighbour ${c.account}: paying us ${amt} drops (${m.tx})`);
          }
        } else if (m.status === 'failed' && c.payouts[m.tx] && !c.payouts[m.tx].failed) {
          if (c.verifiedPayouts && c.verifiedPayouts[m.tx]) return; // already confirmed on-ledger: cannot be taken back
          // The payment did not go through: the money is its book of ours again, and ours.
          c.payouts[m.tx].failed = true;
          if (state.neighbourPayoutsWanted) delete state.neighbourPayoutsWanted[m.tx];
          if (state.pendingInherits && state.pendingInherits[m.tx] && !state.pendingInherits[m.tx].credited) delete state.pendingInherits[m.tx];
          const pending = toBig(c.payoutPending || '0');
          const unfallen = pending < amt ? pending : amt;
          c.payoutPending = str(pending - unfallen);
          const back = amt - unfallen;
          c.at.paidOut = str(toBig(c.at.paidOut || '0') > back ? toBig(c.at.paidOut) - back : 0n);
          c.at.balance = sstr(toSigned(c.at.balance) + back);
          this.note(`neighbour ${c.account}: its payment of ${amt} drops to us failed (${m.reason || '?'}); ours there again`);
        }
        return;
      }
      case 'successor': {
        // The neighbour named an heir, started handing over, finished, or withdrew the name.
        if (m.phase === 'none') {
          c.successor = null;
          this.note(`neighbour ${c.account}: withdrew its successor`);
          return;
        }
        if (!['announced', 'handing-over', 'done'].includes(m.phase)) return;
        if (!XRPL_ADDR_RE.test(m.addr || '') || m.addr === this.config.masterAddress) return;
        c.successor = { address: m.addr, phase: m.phase, deadline: m.deadline || null, build: m.build || null, lcl: this.lcl };
        this.askDomain(m.addr);
        this.note(`neighbour ${c.account}: successor ${m.addr} (${m.phase})`);
        return;
      }
      case 'inherited': {
        // An heir neighbour confirms it credited our handed-over balance from its predecessor under
        // our threshold key; bounded strictly by what the predecessor handed over in pendingInherits.
        if (!m.tx || typeof m.tx !== 'string' || !XRPL_ADDR_RE.test(m.from || '')) return;
        let amt; try { amt = toBig(m.amt); } catch (e) { return; }
        const pend = state.pendingInherits && state.pendingInherits[m.tx];
        if (!pend || pend.credited || pend.to !== c.account || pend.from !== m.from) return;
        const credit = bigMin(amt, toBig(pend.amount));
        if (credit <= 0n) return;
        pend.credited = true;
        c.at.balance = sstr(toSigned(c.at.balance) + credit);
        c.at.claimed = str(toBig(c.at.claimed || '0') + credit);
        this.note(`neighbour ${c.account}: inherited ${credit} drops of ours from ${m.from} (${m.tx})`);
        return;
      }
      case 'err':
        this.note(`neighbour ${c.account}: ${m.reason}${m.ref ? ` (${m.ref})` : ''}`);
        return;
      default:
        return; // last_will, lp: noted by nobody yet
    }
  }

  // A packet on its way to a neighbour is paid for out of our money at that neighbour — what
  // we can use there, and past that a claim on our channel to its account, made in the same
  // batch of messages (the claim precedes the packet; the neighbour takes them in order). The
  // cap bounds what it holds of ours unearned by our own count of what we signed and what it
  // earned — never by its word — which is the most its lie can cost.
  forwardToCluster(hop, outId, outAmount, prepareBuf, rej, sizing = null) {
    const { state, config } = this;
    const p = state.peers[hop];
    const c = p.cluster;
    const at = c.at;
    const account = c.account;
    if (!this.isPresent(hop)) { c.wanted = this.lcl; return rej('T01', 'neighbour is not present'); } // our head is signed for it (planPeering) until it answers
    if (this.mismatched(c)) return rej('T04', `neighbour's books do not match ours (${c.mismatch.reason})`);
    if (this.pageEntries(account).length + 2 > config.mailboxMaxEntries) return rej('T03', 'too many messages waiting for the neighbour');
    let claim = null;
    const usable = this.usableAt(p);
    if (usable < outAmount) {
      const oc = this.channelTo(hop);
      if (!oc) { c.wantChannel = this.lcl; return rej('T04', 'no float at the neighbour yet: a channel to it is being opened'); }
      const cap = toBig(config.neighbourBalanceCapDrops);
      const maxSingleOut = cap + (usable > 0n ? usable : 0n);
      // Instant RFC-27 F08 path-MTU feedback when a single packet structurally exceeds the
      // neighbour balance cap (even at zero held), so STREAM locks onto the exact cap in 1 RTT.
      if (outAmount > maxSingleOut) {
        const maxIn = sizing && typeof sizing.maxInputForOut === 'function' ? sizing.maxInputForOut(maxSingleOut) : maxSingleOut;
        const recIn = sizing && sizing.inAmount !== undefined ? sizing.inAmount : outAmount;
        return rej('F08', `packet exceeds neighbour balance cap (${cap})`, amountTooLargeData(recIn, maxIn));
      }
      const shortfall = outAmount - (usable > 0n ? usable : 0n);
      const unclaimed = toBig(oc.amount) - toBig(oc.claimed);
      if (unclaimed < shortfall) { c.wantFund = this.lcl; return rej('T04', 'the float at the neighbour is being topped up'); }
      if (this.unearnedAt(c) + shortfall > cap) return rej('T04', 'the cap on what the neighbour may hold of ours is reached');
      const total = str(toBig(oc.claimed) + shortfall);
      oc.claimed = total; oc.lastClaimLcl = this.lcl;
      at.claimed = str(toBig(at.claimed) + shortfall);
      claim = { channel: oc.id, amount: total };
    }
    at.balance = sstr(toSigned(at.balance) - outAmount);
    at.held = str(toBig(at.held) + outAmount);
    if (claim) {
      // Coalesce cumulative claims within the same consensus round: an unsigned claim entry
      // pushed earlier this round already precedes all packets from this round, so raising its
      // cumulative amount avoids redundant FROST signing batches and halves mailbox overhead.
      const coalesced = this.pageEntries(account).find(
        (e) => !e.sig && e.lcl === this.lcl && e.claim && e.claim.channel === claim.channel && e.m && e.m.t === 'claim',
      );
      if (coalesced) {
        coalesced.claim.amount = claim.amount;
        coalesced.m.amt = claim.amount;
      } else {
        this.mailboxPush(account, { t: 'claim', ch: claim.channel, amt: claim.amount }, { claim, req: true });
      }
    }
    this.mailboxPush(account, codec.ilpOut(outId, prepareBuf), { amt: outAmount, req: true });
    return true;
  }
  // The neighbour answered (or never did): what was in flight there is spent or back. Its
  // answer proves it took the packet, whatever its head says of how far it took our page: the
  // entry no longer counts as a debit on its way there (a neighbour acknowledging less than it
  // answered would otherwise have the packet counted twice against our book — once as spent,
  // once as unseen when its word is weighed — and the cap on what it may hold of ours unearned
  // would slip by that much).
  settleAtCluster(outId, pend, fulfilled) {
    const p = this.state.peers[pend.to];
    if (!p || !p.cluster) return;
    const at = p.cluster.at;
    const amt = toBig(pend.outAmount);
    at.held = str(toBig(at.held) - amt);
    if (fulfilled) at.spent = str(toBig(at.spent) + amt);
    else at.balance = sstr(toSigned(at.balance) + amt);
    for (const e of this.pageEntries(p.cluster.account)) if (e.req && e.m && e.m.t === 'ilp' && e.m.id === outId) delete e.amt;
  }
  // A packet towards a neighbour is held past its own expiry there for the whole of the window
  // shaved off it: the Fulfill the neighbour honoured in its last seconds needs a round of its
  // and one of ours to arrive, and the sender's expiry is what the shave was taken from.
  holdUntil(pend) {
    if (!pend.cluster) return pend.outExpiresAt;
    return Math.min(pend.inExpiresAt, pend.outExpiresAt + this.config.clusterHopWindowMs);
  }
  // A packet towards a neighbour that expired before the neighbour took it: its entry becomes
  // a bare ack under the same number (the neighbour could only reject it), signed afresh, and
  // no longer counts as a debit on its way there.
  retirePagePacket(outId, pend) {
    const { state } = this;
    const p = state.peers[pend.to];
    if (!p || !p.cluster) return;
    for (const e of this.pageEntries(p.cluster.account)) {
      if (!e.req || !e.m || e.m.t !== 'ilp' || e.m.id !== outId) continue;
      this.retireEntry(e);
    }
  }
  retireEntry(e) {
    e.m = { t: 'ack' }; delete e.claim; delete e.csig; delete e.amt; e.sig = null; e.lcl = this.lcl; e.id = nextId(this.state, 'm');
  }

  // Housekeeping for neighbours: claims to send again, stale entries, our balance asked back
  // while winding down, a Domain to read again, the sign intents for what is not yet signed
  // and for the page's head — the signed word presence is made of —, and our own Domain.
  planPeering(room, available, winding) {
    const { state, config } = this;
    const key = state.thresholdKey;
    let spent = 0n;
    if (!state.mailboxes) state.mailboxes = {};
    for (const [account, k] of Object.entries(state.neighbours || {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const p = state.peers[k];
      if (!p || !p.cluster) continue;
      const c = p.cluster;
      if (!c.at.spent) { c.at.spent = '0'; c.at.claimed = '0'; c.at.paidOut = '0'; c.acked = {}; } // a record from before these books
      // A claim signed but never taken — refused for a passing reason, or in an entry that grew
      // stale — is sent again for the channel's whole watermark (a claim is cumulative), unless
      // one is on its way or the books disagree.
      const oc = this.channelTo(k);
      if (oc && !this.mismatched(c) && this.lcl >= (c.claimRetryLcl || 0)) {
        let covered = toBig((c.acked || {})[oc.id] || '0'); let onItsWay = false;
        for (const e of this.pageEntries(account)) if (e.claim && e.claim.channel === oc.id) { onItsWay = true; const a = toBig(e.claim.amount); if (a > covered) covered = a; }
        if (!onItsWay && toBig(oc.claimed) > covered) this.mailboxPush(account, { t: 'claim', ch: oc.id, amt: oc.claimed }, { claim: { channel: oc.id, amount: oc.claimed }, req: true });
      }
      // Winding down: whatever it holds of ours free — by our book or by its word — comes home
      // to our account, asked for until it is paid (its payout to us is its ordinary one).
      const reportedFree = c.reported ? toSigned(c.reported.balance) : 0n;
      if (winding && (this.usableAt(p) >= toBig(config.lastWillMinDrops) || reportedFree >= toBig(config.lastWillMinDrops)) && this.lcl - (c.withdrawLcl || -1e9) >= WITHDRAW_ASK_ROUNDS) { this.mailboxPush(account, { t: 'withdraw' }, { req: true }); c.withdrawLcl = this.lcl; }
      // A packet or claim nobody took for ages has long expired (a claim is sent again above):
      // its body becomes a bare ack under the same number, signed afresh — the number stays,
      // so the neighbour never waits for an entry that will not come. Answers are never
      // retired: a Fulfill is money on both books until it is read.
      for (const e of this.pageEntries(account)) if (e.req && this.lcl - e.lcl > ENTRY_MAX_ROUNDS && e.m.t !== 'ack') this.retireEntry(e);
      // Its phone book, read again now and then: its nodes move, its key changes when they do.
      if (this.lcl - (c.domainLcl || c.since || 0) >= DOMAIN_REFRESH_ROUNDS) { if (this.askDomain(account)) c.domainLcl = this.lcl; }
      // Transit channels this neighbour announced: re-verify periodically on the ledger so a closed
      // or drained channel drops the route promptly.
      for (const r of c.announcedRoutes || []) {
        const chs = r.channels || [];
        for (let i = 0; i < chs.length; i++) {
          const chId = chs[i];
          const chLedger = Array.isArray(r.ledgers) && r.ledgers[i] === 'xrpl' ? 'xrpl' : 'xahau';
          const cached = state.routeChannels && state.routeChannels[chId];
          if (!cached || this.lcl - (cached.lcl || 0) >= ROUTE_CHANNEL_REFRESH_ROUNDS) this.askRouteChannel(chId, chLedger);
        }
      }
      // Its page here: every entry not yet signed, and the head — round, how far we have taken
      // its page, the newest entry, its money here, and the channel-bonded routes beyond us.
      const mb = state.mailboxes[account];
      if (mb && key) {
        for (const e of mb.entries) {
          if (e.sig) continue;
          const messages = [{ id: 'env', msg: claims.mailboxEntryData(config.masterAddress, account, e.seq, e.m).toString('hex') }];
          if (e.claim && !e.csig) messages.push({ id: 'claim', msg: claims.signingData(e.claim.channel, e.claim.amount) });
          this.intents.push({ id: e.id, kind: 'sign', account, seq: e.seq, messages, keyFact: key });
        }
        const routes = this.routesForNeighbour(account);
        const prevRoutes = (mb.head && mb.head.routes) || [];
        const routesChanged = claims.stableJson(routes) !== claims.stableJson(prevRoutes);
        const heard = this.lcl - (c.lastSeenLcl || 0) <= config.clusterPresenceRounds * 4;
        const reason = c.wantChannel || this.lcl - (c.wanted || -1e9) <= config.clusterPresenceRounds * 4 || this.lcl - (c.since || 0) <= config.clusterPresenceRounds * 4;
        const age = this.lcl - (mb.head ? mb.head.lcl || 0 : -1e9);
        const wantHead = this.isPresent(k) || routesChanged || mb.entries.some((e) => !e.sig) || !mb.head || ((heard || reason) && age >= HEARTBEAT_ROUNDS) || age >= DOMAIN_ASK_ROUNDS;
        if (wantHead) {
          const head = { round: state.rounds, acked: c.inSeq, seq: mb.seq, balance: p.balance, held: p.held, ...(routes.length ? { routes } : {}) };
          const id = nextId(state, 'h');
          mb.headPending = { id, head, lcl: this.lcl };
          this.intents.push({ id, kind: 'sign', account, messages: [{ id: 'env', msg: claims.mailboxHeadData(config.masterAddress, account, head).toString('hex') }], keyFact: key });
        }
      }
    }
    // Accounts looked up and found to be no cluster, route channel caches, and asks: forgotten after
    // a while and bounded in size.
    if (this.lcl % 10 === 0) {
      for (const m of [state.domainChecked, state.domainAsked, state.routeChannelAsked]) {
        if (!m) continue;
        for (const a of Object.keys(m)) if (this.lcl - m[a] > DOMAIN_CHECKED_ROUNDS) delete m[a];
        const keys = Object.keys(m);
        if (keys.length > 1000) for (const a of keys.sort((x, y) => m[x] - m[y] || (x < y ? -1 : 1)).slice(0, keys.length - 1000)) delete m[a];
      }
      if (state.routeChannels) {
        const referenced = new Set();
        for (const k of Object.values(state.neighbours || {})) {
          const np = state.peers[k];
          for (const r of (np && np.cluster && np.cluster.announcedRoutes) || []) for (const cid of r.channels || []) referenced.add(cid);
        }
        for (const [cid, rc] of Object.entries(state.routeChannels)) {
          if (!referenced.has(cid) && this.lcl - (rc.lcl || 0) > DOMAIN_CHECKED_ROUNDS) delete state.routeChannels[cid];
        }
      }
    }
    // Our own Domain: the key we sign with, our nodes' endpoints (as many as fit the field),
    // and optionally our secondary XRPL vault address, for other clusters to find us.
    if (key && Array.isArray(state.endpoints) && state.endpoints.length && config.masterAddress && room()) {
      const domainOpts = config.xrplAddress ? { xrplAddress: config.xrplAddress } : null;
      let endpoints = state.endpoints.slice();
      let want = claims.formatEverlinkDomain(key.pub, endpoints, domainOpts);
      while (Buffer.byteLength(want) > 256 && endpoints.length > 1) { endpoints = endpoints.slice(0, -1); want = claims.formatEverlinkDomain(key.pub, endpoints, domainOpts); }
      const t = state.treasury;
      // Submitted and not yet on the ledger: wait a long while. Reported failed at submission
      // (a ledger node refusing for a moment, as happens): try again soon — the AccountSet is
      // the same either way, and the ledger showing the Domain clears the wait in any case.
      if (t.domainPending && this.lcl - (t.domainPending.lcl || 0) > (t.domainPending.reported ? OFFER_BACKOFF_ROUNDS : OFFER_BACKOFF_ROUNDS * 5)) t.domainPending = null;
      if (state.ownDomain !== want && !t.domainPending && Buffer.byteLength(want) <= 256 && available - spent >= this.txFee()) {
        const intentId = nextId(state, 'd');
        t.domainPending = { intentId, lcl: this.lcl, domain: want };
        this.intents.push({ id: intentId, kind: 'domain', tx: { TransactionType: 'AccountSet', Account: config.masterAddress, Domain: Buffer.from(want, 'utf8').toString('hex').toUpperCase(), Fee: config.baseFeeDrops, Memos: intentMemo(intentId) } });
        spent += this.txFee();
      }
    }
    return spent;
  }
  note(s) { this.log.push(s); }

  applyFacts(facts) {
    if (!facts) return;
    const { state } = this;
    const t = state.treasury;
    if (facts.ledgerIndex !== undefined) { t.ledgerIndex = facts.ledgerIndex; this.ledgerState('xahau').ledgerIndex = facts.ledgerIndex; }
    if (facts.masterBalance !== undefined) { t.masterBalance = str(facts.masterBalance); this.ledgerState('xahau').balance = t.masterBalance; }
    if (facts.evrBalance !== undefined) { t.evrBalance = String(facts.evrBalance); t.evrSpentSinceFact = 0; }
    // Secondary XRPL vault observation (when cross-ledger XRPL settlement is enabled).
    if (facts.xrpl && typeof facts.xrpl === 'object') {
      const xl = this.ledgerState('xrpl');
      if (facts.xrpl.ledgerIndex !== undefined) xl.ledgerIndex = facts.xrpl.ledgerIndex;
      if (facts.xrpl.masterBalance !== undefined) { try { xl.balance = str(facts.xrpl.masterBalance); } catch (e) { /* ignore */ } }
      if (facts.xrpl.accountReserve !== undefined && facts.xrpl.accountReserve !== null) { try { xl.accountReserve = str(facts.xrpl.accountReserve); } catch (e) { /* ignore */ } }
    }
    // Observed issued-currency (IOU) trustline balances per ledger, keyed by catalog assetId.
    if (facts.ious && typeof facts.ious === 'object') {
      const cat = this.catalog();
      for (const ldg of ['xahau', 'xrpl']) {
        const map = facts.ious[ldg];
        if (!map || typeof map !== 'object') continue;
        const ls = this.ledgerState(ldg);
        for (const [assetId, units] of Object.entries(map)) {
          if (!cat[assetId] || cat[assetId].ledger !== ldg) continue;
          try { ls.ious[assetId] = str(units); } catch (e) { /* ignore */ }
        }
      }
    }
    // BFT-median voted DEX FX rates (BigInt scaled by 1e12, whole base asset per whole asset).
    if (facts.rates && typeof facts.rates === 'object') {
      if (!state.rates) state.rates = {};
      const cat = this.catalog();
      for (const [assetId, rawRate] of Object.entries(facts.rates)) {
        if (!cat[assetId] || assetId === this.baseAsset()) continue;
        try {
          const b = toPosBig(rawRate);
          state.rates[assetId] = { rate: b.toString(10), lcl: this.lcl, source: 'voted' };
        } catch (e) { /* ignore invalid rate */ }
      }
    }
    // On-ledger IOU (or native) deposits carrying an `everlink/deposit` memo with a peer key.
    if (Array.isArray(facts.deposits) || (facts.depositsScannedTo && typeof facts.depositsScannedTo === 'object')) {
      if (!state.deposits) state.deposits = { scannedTo: { xahau: 0, xrpl: 0 }, credited: {} };
      const dep = state.deposits;
      const cat = this.catalog();
      for (const d of facts.deposits || []) {
        if (!d || !d.hash || !PEER_KEY_RE.test(String(d.peer || '')) || !cat[d.asset]) continue;
        const ldg = d.ledger === 'xrpl' ? 'xrpl' : 'xahau';
        const dedupeKey = `${ldg}:${d.hash}`;
        if (dep.credited[dedupeKey]) continue;
        let amount;
        try { amount = toBig(d.amount); } catch (e) { continue; }
        if (amount <= 0n) continue;
        const p = ensurePeer(state, d.peer, this.lcl, this.config);
        if (!p.asset && this.isPeerFlat(p)) p.asset = d.asset;
        if (this.peerAsset(p) !== d.asset) {
          this.note(`deposit ${dedupeKey}: ignored (${d.asset} does not match peer ${d.peer.slice(0, 10)} asset ${this.peerAsset(p)})`);
          continue;
        }
        p.balance = sstr(toSigned(p.balance) + amount);
        dep.credited[dedupeKey] = { peer: d.peer, asset: d.asset, ledger: ldg, amount: str(amount), lcl: this.lcl };
        this.note(`deposit ${d.asset} (${ldg}): +${amount} for ${d.peer.slice(0, 10)} (${d.hash})`);
        this.out(d.peer, { t: 'deposit_ack', asset: d.asset, ledger: ldg, amt: str(amount), tx: d.hash, balance: p.balance });
      }
      if (facts.depositsScannedTo && typeof facts.depositsScannedTo === 'object') {
        for (const ldg of ['xahau', 'xrpl']) {
          if (Number(facts.depositsScannedTo[ldg]) > (dep.scannedTo[ldg] || 0)) dep.scannedTo[ldg] = Number(facts.depositsScannedTo[ldg]);
        }
      }
    }
    // The cluster's own hosting: until when the signer quorum's leases are paid (null = unknown
    // this round; the last known value is kept, so an unknown never changes the wind-down state).
    if (facts.lease && typeof facts.lease.deadlineMs === 'number') t.lease = facts.lease;
    // Evernode's moment clock, once any vote carried it: from then on every node derives the
    // lease fact from this agreed value rather than from what it cached itself.
    if (facts.clock && facts.clock.momentSec > 0 && Number.isFinite(facts.clock.baseIdx)) t.clock = { momentSec: facts.clock.momentSec, baseIdx: facts.clock.baseIdx };
    // The cluster's threshold key, generated by the nodes among themselves (threshold-key.js) and
    // voted in once every node holds it; a newer epoch replaces an older one (the set of nodes
    // changed, or a node had lost its share), and what was signed under the old key is retired.
    const tk = facts.thresholdKey;
    if (tk && /^ED[0-9A-F]{64}$/.test(String(tk.pub)) && Number.isInteger(tk.epoch) && Array.isArray(tk.members) && Number.isInteger(tk.threshold)
      && (!state.thresholdKey || tk.epoch > state.thresholdKey.epoch)) {
      const prevPub = state.thresholdKey ? state.thresholdKey.pub : null;
      state.thresholdKey = { pub: tk.pub, epoch: tk.epoch, members: tk.members.slice(), threshold: tk.threshold };
      this.note(`threshold key: epoch ${tk.epoch}, ${tk.threshold} of ${tk.members.length} nodes, ${tk.pub.slice(0, 14)}…`);
      if (prevPub && prevPub !== tk.pub) {
        // Key rotated (e.g. Nomad replaced a node): clear cached mailbox heads and schedule
        // fresh envelope signatures under the new FROST key so neighbours never stall on old-key
        // unread entries. Already-signed channel claims (`e.csig`) remain valid against their
        // on-ledger channel's PublicKey; unsigned old-key claims are retired to bare acks.
        for (const mb of Object.values(state.mailboxes || {})) {
          mb.head = null;
          mb.headPending = null;
          for (const e of mb.entries || []) {
            if (e.claim && !e.csig) {
              const oc = state.outChannels && state.outChannels[e.claim.channel];
              if (!oc || oc.publicKey !== tk.pub) {
                this.retireEntry(e);
                continue;
              }
            }
            e.sig = null;
            e.id = nextId(state, 'm');
          }
        }
      }
    }
    if (facts.accountReserve !== undefined && facts.accountReserve !== null) { try { t.accountReserve = str(facts.accountReserve); this.ledgerState('xahau').accountReserve = t.accountReserve; } catch (e) { /* not a number: ignored */ } }

    // Payouts (and redemptions, closes) whose submission was never recorded — the process died
    // between submitting and saving, or the submission was reported failed: the bridge looked
    // for them on the ledger by their memo.
    for (const r of facts.reconciled || []) {
      const po = state.payouts[r.id];
      if (!po) {
        for (const [id, ch] of Object.entries(state.channels)) {
          for (const key of ['redeemPending', 'closePending']) {
            const pend = ch[key];
            if (!pend || pend.intentId !== r.id || pend.hash) continue;
            const what = key === 'redeemPending' ? 'redemption' : 'close';
            if (r.hash && r.resultCode === 'tesSUCCESS') { pend.hash = r.hash; this.note(`channel ${id}: ${what} ${r.id} found on the ledger as ${r.hash}`); }
            else if (r.hash) { ch[key] = null; this.note(`channel ${id}: ${what} ${r.id} failed on the ledger (${r.resultCode}); retrying`); }
            else if (r.lost) { ch[key] = null; this.note(`channel ${id}: ${what} ${r.id} was never submitted; retrying`); }
          }
        }
        continue;
      }
      if (po.status !== 'planned') continue;
      if (r.hash) {
        po.status = 'submitted'; po.txHash = r.hash;
        if (po.bequest) { const b = state.succession && state.succession.bequest && state.succession.bequest[po.bequest]; if (b) { b.status = 'submitted'; b.hash = r.hash; } }
        else this.out(po.peer, this.payoutMsg(po, { status: 'submitted', tx: r.hash }));
        this.note(`payout ${r.id} recovered from the ledger as ${r.hash}`);
        if (r.resultCode) this.settleTx(r.hash, r.resultCode === 'tesSUCCESS', r.resultCode);
      } else if (r.lost) {
        this.note(`payout ${r.id} was never submitted; refunding`);
        this.payoutFailed(r.id, po, 'submission lost', null, { countsAsFailure: false });
      }
    }
    if (facts.heirAudit && typeof facts.heirAudit === 'object') {
      if (state.heirWanted && facts.heirAudit.address === state.heirWanted) delete state.heirWanted;
      if (state.succession && state.succession.to && state.succession.to.address === facts.heirAudit.address) {
        const ownPub = state.thresholdKey ? state.thresholdKey.pub : null;
        const verdict = evaluateHeirAudit(facts.heirAudit, this.config, ownPub);
        state.succession.verified = verdict.ok;
        state.succession.audit = { ...facts.heirAudit, ok: verdict.ok, issues: verdict.issues, lcl: this.lcl };
        this.note(verdict.ok
          ? `succession: heir ${facts.heirAudit.address} verified autonomous on-ledger`
          : `succession: heir ${facts.heirAudit.address} rejected by autonomous audit (${verdict.issues.join('; ')})`);
      }
    }
    if (facts.leaseNote !== undefined) t.leaseNote = facts.leaseNote || null;
    if (facts.quorum && typeof facts.quorum === 'object') {
      const wasTrusted = !t.quorum || t.quorum.trusted !== false;
      t.quorum = facts.quorum;
      if (facts.quorum.trusted === false && wasTrusted) {
        this.note(`quorum trust warning: ${(facts.quorum.issues || ['untrusted quorum']).join('; ')}`);
      }
    }

    // Balances handed over by the predecessor cluster: a Payment from its account carrying a
    // peer's key credits that key here, once per transaction hash, whoever's fact carried it.
    if (facts.inherited || facts.inheritedScannedTo !== undefined) {
      if (!state.inheritance) state.inheritance = { scannedTo: 0, credited: {} };
      const inh = state.inheritance;
      for (const h of facts.inherited || []) {
        if (!h || !h.hash || inh.credited[h.hash] || !PEER_KEY_RE.test(String(h.peer || ''))) continue;
        let amount;
        try { amount = toBig(h.amount); } catch (e) { continue; }
        if (amount <= 0n) continue;
        const p = ensurePeer(state, h.peer, this.lcl, this.config);
        p.balance = sstr(toSigned(p.balance) + amount);
        inh.credited[h.hash] = { peer: h.peer, amount: str(amount), lcl: this.lcl, notified: !!p.cluster };
        this.note(`inherited ${amount} drops for ${h.peer.slice(0, 10)} from ${this.config.predecessorAddress} (${h.hash})`);
        this.out(h.peer, { t: 'inherited', amt: str(amount), tx: h.hash, from: this.config.predecessorAddress, balance: p.balance });
      }
      if (Number(facts.inheritedScannedTo) > (inh.scannedTo || 0)) inh.scannedTo = Number(facts.inheritedScannedTo);
    }

    // Peering (docs/peering.md): the Domains the bridge read for us — a cluster's phone book or
    // nothing —, our neighbours' mailboxes, our own endpoints and Domain.
    if (!state.neighbours) { state.neighbours = {}; state.mailboxes = {}; state.domainWanted = {}; }
    if (state.outboxes) delete state.outboxes; // a state from before the page carried everything (nothing in it was ever taken: docs/peering.md, "The carry that never was")
    for (const [account, domain] of Object.entries(facts.domains || {})) {
      delete state.domainWanted[account];
      const parsed = claims.parseEverlinkDomain(domain);
      if (parsed && account !== this.config.masterAddress) this.ensureNeighbour(account, parsed);
      else { if (!state.domainChecked) state.domainChecked = {}; state.domainChecked[account] = this.lcl; }
    }
    for (const [account, mb] of Object.entries(facts.mailboxes || {})) this.applyMailbox(account, mb);
    // Multi-hop transit channels verified against the ledger (docs/peering.md, "Beyond neighbours").
    if (facts.routeChannels && typeof facts.routeChannels === 'object') {
      if (!state.routeChannels) state.routeChannels = {};
      if (!state.routeChannelsWanted) state.routeChannelsWanted = {};
      for (const [chId, rc] of Object.entries(facts.routeChannels)) {
        const id = String(chId).toUpperCase();
        delete state.routeChannelsWanted[id];
        if (!rc || typeof rc !== 'object') continue;
        if (rc.missing) {
          state.routeChannels[id] = { id, missing: true, lcl: this.lcl };
        } else if (rc.account && rc.destination) {
          state.routeChannels[id] = {
            id, account: rc.account, destination: rc.destination,
            ledger: rc.ledger === 'xrpl' ? 'xrpl' : 'xahau',
            amount: str(rc.amount || '0'), balance: str(rc.balance || '0'),
            settleDelay: rc.settleDelay || 0, expiration: rc.expiration || null,
            lcl: this.lcl,
          };
        }
      }
    }
    // Neighbour payouts to our account verified against the ledger: confirmed payments restore cap
    // headroom (verifiedPaidOut); unconfirmed/fake hashes are written down as losses against the cap.
    if (Array.isArray(facts.neighbourPayouts) && facts.neighbourPayouts.length) {
      if (!state.neighbourPayoutsWanted) state.neighbourPayoutsWanted = {};
      for (const np of facts.neighbourPayouts) {
        if (!np || !np.hash) continue;
        delete state.neighbourPayoutsWanted[np.hash];
        const nk = state.neighbours && state.neighbours[np.account];
        const nPeer = nk && state.peers[nk];
        const nc = nPeer && nPeer.cluster;
        if (!nc) continue;
        if (!nc.verifiedPayouts) nc.verifiedPayouts = {};
        if (np.ok && np.amount) {
          if (nc.verifiedPayouts[np.hash]) continue;
          let amt; try { amt = toBig(np.amount); } catch (e) { continue; }
          if (amt <= 0n) continue;
          nc.verifiedPayouts[np.hash] = str(amt);
          nc.at.verifiedPaidOut = str(toBig(nc.at.verifiedPaidOut || '0') + amt);
          this.note(`neighbour ${np.account}: payout ${np.hash} (${amt} drops) verified on ledger`);
        } else if (nc.payouts && nc.payouts[np.hash] && !nc.payouts[np.hash].failed && !nc.verifiedPayouts[np.hash]) {
          // The neighbour claimed it paid us, but the ledger shows it failed or never existed.
          const amt = toBig(nc.payouts[np.hash].amount);
          nc.payouts[np.hash].failed = true;
          const pending = toBig(nc.payoutPending || '0');
          const unfallen = pending < amt ? pending : amt;
          nc.payoutPending = str(pending - unfallen);
          const fallen = amt - unfallen;
          nc.at.paidOut = str(toBig(nc.at.paidOut || '0') > fallen ? toBig(nc.at.paidOut) - fallen : 0n);
          nc.at.writtenDown = str(toBig(nc.at.writtenDown || '0') + fallen);
          this.note(`neighbour ${np.account}: payout ${np.hash} not confirmed on ledger (${np.lost ? 'never landed' : (np.reason || 'failed')}); ${fallen} drops written down`);
          if (toBig(nc.at.writtenDown) >= toBig(this.config.neighbourBalanceCapDrops) && !(nc.mismatch && nc.mismatch.hard)) {
            nc.mismatch = { reason: `kept ${nc.at.writtenDown} drops of ours, the cap`, lcl: this.lcl, hard: true };
            this.note(`neighbour ${np.account}: has kept the cap; no more through it`);
          }
        }
      }
    }
    if (Array.isArray(facts.endpoints) && facts.endpoints.length) state.endpoints = facts.endpoints.slice(0, 16);
    if (facts.ownDomain !== undefined) { state.ownDomain = facts.ownDomain; if (state.treasury.domainPending && state.ownDomain === state.treasury.domainPending.domain) state.treasury.domainPending = null; }

    // Channels paying into the connector — and, since the channel fact lists every channel of
    // our account(s) on Xahau and XRPL, the ones paying out of them (ours: source === our vault).
    const seen = new Set();
    const seenOut = new Set();
    for (const c of facts.channels || []) {
      const chLedger = c.ledger === 'xrpl' ? 'xrpl' : 'xahau';
      const ownAccount = this.ledgerAccount(chLedger);
      if (ownAccount && c.account === ownAccount) { seenOut.add(c.id); this.applyOutChannelFact(c); continue; }
      seen.add(c.id);
      if (/^ED/i.test(String(c.publicKey || '')) && c.account) {
        let matchedPeer = null;
        if (chLedger === 'xrpl') {
          const matchKey = Object.values(state.neighbours || {}).find((k) => state.peers[k] && state.peers[k].cluster && state.peers[k].cluster.xrpl === c.account);
          matchedPeer = matchKey ? state.peers[matchKey] : null;
        } else {
          const nk = state.neighbours[c.account];
          matchedPeer = nk && state.peers[nk];
        }
        if (matchedPeer && matchedPeer.cluster) {
          // A neighbour's channel under a key that is not the one we know it by: it may sign
          // with a new key now (a node replaced), and its Domain will say so.
          if (String(c.publicKey).toUpperCase() !== String(matchedPeer.cluster.pub).toUpperCase() && this.askDomain(matchedPeer.cluster.account)) this.note(`neighbour ${matchedPeer.cluster.account}: a channel of its under another key; reading its Domain again`);
        } else if (chLedger === 'xahau' && !(state.domainChecked && this.lcl - (state.domainChecked[c.account] || -1e9) < DOMAIN_CHECKED_ROUNDS)) {
          // A channel under an ed25519 key from an account we do not know: perhaps another
          // cluster's (its Domain says). Asked once, and again after a long while.
          this.askDomain(c.account);
        }
      }
      const ch = state.channels[c.id] || {
        peer: null, lastClaimAmount: '0', lastClaimSig: null, redeemPending: null,
      };
      ch.ledger = chLedger;
      ch.asset = chLedger === 'xrpl' ? 'XRP' : 'XAH';
      ch.owner = c.account;
      ch.publicKey = c.publicKey;
      ch.fundedAmount = str(c.amount);        // total ever funded
      ch.ledgerBalance = str(c.balance || 0); // total already redeemed on-ledger
      ch.expiration = c.expiration || null;   // ms epoch, set when the owner is closing
      ch.settleDelay = c.settleDelay;
      // A redemption is done once the ledger balance caught up with it.
      if (ch.redeemPending && toBig(ch.ledgerBalance) >= toBig(ch.redeemPending.amount)) ch.redeemPending = null;
      // The owner can also push funds on-ledger (PaymentChannelClaim by the source account).
      // Never double-count: fast-forward our claim watermark and credit the bound peer.
      if (toBig(ch.ledgerBalance) > toBig(ch.lastClaimAmount)) {
        const pushed = toBig(ch.ledgerBalance) - toBig(ch.lastClaimAmount);
        ch.lastClaimAmount = ch.ledgerBalance;
        if (ch.peer && state.peers[ch.peer]) {
          state.peers[ch.peer].balance = sstr(toSigned(state.peers[ch.peer].balance) + pushed);
          this.out(ch.peer, { t: 'claim_ack', ch: c.id, amt: ch.ledgerBalance, ok: true, credited: str(pushed), balance: state.peers[ch.peer].balance, onLedger: true });
        } else {
          this.note(`channel ${c.id}: ${pushed} drops delivered on-ledger before any claim; unattributed`);
        }
      }
      state.channels[c.id] = ch;
    }
    const xahauComplete = !!facts.channelsComplete;
    const xrplComplete = !!(facts.xrplChannelsComplete || (facts.channelsComplete && facts.xrpl !== undefined));
    if (xahauComplete || xrplComplete) {
      for (const id of Object.keys(state.channels)) {
        const ch = state.channels[id];
        const chLedger = ch.ledger || 'xahau';
        if ((chLedger === 'xrpl' && !xrplComplete) || (chLedger === 'xahau' && !xahauComplete)) continue;
        if (!seen.has(id)) {
          const lost = toBig(ch.lastClaimAmount) - toBig(ch.ledgerBalance);
          if (lost > 0n) this.note(`channel ${id} closed with ${lost} drops of claims unredeemed`);
          delete state.channels[id];
        }
      }
      for (const id of Object.keys(state.outChannels || {})) {
        const oc = state.outChannels[id];
        const ocLedger = oc.ledger || 'xahau';
        if ((ocLedger === 'xrpl' && !xrplComplete) || (ocLedger === 'xahau' && !xahauComplete)) continue;
        if (seenOut.has(id)) continue;
        const unredeemed = toBig(oc.claimed) - toBig(oc.balance);
        this.note(`out channel ${id} to ${oc.destination} is gone: ${str(toBig(oc.amount) - toBig(oc.claimed))} drops returned${unredeemed > 0n ? `, ${unredeemed} drops of the peer's claims never redeemed` : ''}`);
        const p = oc.peer && state.peers[oc.peer];
        if (p && p.outChannel === id) { p.outChannel = null; if (!p.cluster) this.out(oc.peer, { t: 'payout', status: 'channel_closed', ch: id, unredeemed: str(unredeemed > 0n ? unredeemed : 0n) }); }
        if (p && p.cluster) {
          const c = p.cluster;
          // What was signed on it stays the bound for a late acknowledgement of the neighbour's.
          if (!c.signedGone) c.signedGone = {};
          c.signedGone[id] = oc.claimed;
          for (const k of Object.keys(c.signedGone).slice(0, -20)) delete c.signedGone[k]; // the oldest go first
          // What we signed on it that the neighbour neither acknowledged nor redeemed came home
          // with the remainder: it is not money at the neighbour any more.
          const acked = toBig((c.acked || {})[id] || '0');
          const redeemed = toBig(oc.balance) > acked ? toBig(oc.balance) : acked;
          const home = toBig(oc.claimed) - redeemed;
          if (home > 0n && c.at && c.at.claimed) { c.at.claimed = str(toBig(c.at.claimed) > home ? toBig(c.at.claimed) - home : 0n); this.note(`neighbour ${oc.destination}: ${home} drops signed on ${id.slice(0, 8)} never taken; home with the remainder`); }
        }
        delete state.outChannels[id];
      }
    }

    // Transactions the cluster submitted earlier.
    for (const v of facts.validatedTxs || []) this.settleTx(v.hash, true, v.resultCode);
    for (const f of facts.failedTxs || []) this.settleTx(f.hash, false, f.resultCode);
  }

  // The last will. `lease.deadlineMs` is when the signer quorum's hosting runs out unless the
  // renewals extend it — which start two moments before this point, so being this close means
  // they could not (no EVR, no host answering, no ledger). Enter the wind-down with `lastWillSec` of
  // hosting left; leave it once a full moment more than that is paid for again (hysteresis).
  windDown() {
    const { state, config } = this;
    const lease = state.treasury.lease;
    const peersToNotify = () => [...new Set([
      ...[...this.connected].filter((pub) => state.peers[pub]),
      ...Object.values(state.neighbours || {}).filter((k) => state.peers[k] && state.peers[k].cluster),
    ])].sort();
    if (state.succession && state.succession.phase === 'done') return; // everything has gone to the heir
    if (!config.lastWillSec) {
      if (state.lastWill) { state.lastWill = null; this.note('last will disabled by configuration; back to normal operation'); }
      return;
    }
    if (!lease) return;
    const left = lease.deadlineMs - this.ts;
    // With a channel of ours open whose settle delay is longer than the last will's lead, the
    // wind-down starts that much earlier (plus a margin), so that the close it asks for brings
    // the remainder home while the cluster can still sign.
    let lead = config.lastWillSec;
    for (const oc of Object.values(state.outChannels || {})) if (Number(oc.settleDelay) > 0) lead = Math.max(lead, Number(oc.settleDelay) + WIND_DOWN_MARGIN_SEC);
    if (!state.lastWill) {
      // A cluster's first rounds: its leases may be short by design (a fresh deployment) and
      // the first renewals are still to come.
      if (state.rounds < config.lastWillGraceRounds) return;
      if (left > lead * 1000) return;
      state.lastWill = { sinceLcl: this.lcl, sinceTs: this.ts, deadlineMs: lease.deadlineMs };
      this.note(`last will: the signer quorum's hosting ends in ${Math.max(0, Math.round(left / 60000))} min and was not extended; winding down`);
      for (const pub of peersToNotify()) this.out(pub, this.lastWillNotice(pub));
    } else if (left >= lead * 1000 + (lease.momentMs || DEFAULT_MOMENT_MS)) {
      state.lastWill = null;
      this.note('last will: hosting extended again; back to normal operation');
      for (const pub of peersToNotify()) this.out(pub, { t: 'last_will', active: false, deadline: lease.deadlineMs });
    } else {
      state.lastWill.deadlineMs = lease.deadlineMs; // keep telling peers the current deadline
    }
  }

  // Succession, phase two. The notice has been served — or the hosting is lapsing anyway and
  // the last will would otherwise pay everyone out to their own accounts: with an heir named,
  // the balances go there instead, which also serves the peers who never gave an address.
  handOver() {
    const { state, config } = this;
    const s = state.succession;
    if (!s) return;
    if (s.phase === 'done') {
      // Money that turns up after everything went to the heir (a late inheritance from an older
      // predecessor, a channel pushed on-ledger, a late payment) is handed over too — measured
      // against the lowest balance seen since, so what the ledger insisted on keeping is not
      // mistaken for new money and sent again and again.
      const balance = toBig(state.treasury.masterBalance);
      // (only balances observed after the bequest can say what was left)
      if ((state.treasury.ledgerIndex || 0) > (s.doneLedger || 0) && (s.settledBalance === undefined || s.settledBalance === null || balance < toBig(s.settledBalance))) s.settledBalance = str(balance);
      const peerMoney = Object.values(state.peers).some((p) => toSigned(p.balance) >= toBig(config.lastWillMinDrops));
      const fresh = s.settledBalance !== undefined && s.settledBalance !== null ? balance - toBig(s.settledBalance) : 0n;
      if (!peerMoney && fresh < toBig(config.lastWillMinDrops) + this.txFee()) return;
      s.phase = 'handing-over'; s.sinceLcl = this.lcl; s.sinceTs = this.ts; s.reentries = (s.reentries || 0) + 1;
      if (s.bequest) { s.bequest.xah = { status: 'pending', attempts: 0, backoffUntilLcl: 0, hash: null }; s.bequest.evr2 = { status: 'pending', attempts: 0, backoffUntilLcl: 0, hash: null }; }
      this.note(`succession: money arrived after the hand-over; handing it over to ${s.to.address}`);
      this.broadcastSuccessor();
      return;
    }
    if (s.phase !== 'announced') return;
    const byNotice = this.ts >= s.deadlineTs;
    if (!byNotice && !state.lastWill) return;
    if (requiresVerifiedHeir(config) && s.verified !== true) {
      if (!state.heirWanted && this.lcl - (state.heirAskedLcl || -1e9) >= DOMAIN_ASK_ROUNDS) {
        state.heirWanted = s.to.address;
        state.heirAskedLcl = this.lcl;
        this.note(`succession: holding hand-over to ${s.to.address} — heir is not verified autonomous on-ledger`);
      }
      return;
    }
    s.phase = 'handing-over'; s.sinceLcl = this.lcl; s.sinceTs = this.ts; s.reason = byNotice ? 'notice served' : 'last will';
    this.note(`succession: handing over to ${s.to.address} (${s.reason})`);
    this.broadcastSuccessor();
  }

  successorNotice() {
    const s = this.state.succession;
    if (!s) return { t: 'successor', phase: 'none' };
    const msg = { t: 'successor', phase: s.phase, addr: s.to.address, nodes: s.to.nodes, build: s.to.build, deadline: s.deadlineTs, announced: s.announcedTs };
    if (requiresVerifiedHeir(this.config)) {
      msg.verified = s.verified === true;
      msg.audit = s.audit || null;
    }
    return msg;
  }
  broadcastSuccessor() {
    const msg = this.successorNotice();
    const targets = [...new Set([
      ...[...this.connected].filter((p) => this.state.peers[p]),
      ...Object.values(this.state.neighbours || {}).filter((k) => this.state.peers[k] && this.state.peers[k].cluster),
    ])].sort();
    for (const pub of targets) this.out(pub, msg);
  }

  lastWillNotice(pub) {
    const p = this.state.peers[pub];
    const home = payoutHome(this.state, pub);
    const msg = { t: 'last_will', active: true, deadline: this.state.lastWill.deadlineMs, balance: p ? p.balance : '0', payoutTo: home ? home.address : null, payoutSource: home ? home.source : null };
    const heir = this.state.succession && this.state.succession.to.address;
    if (heir) msg.heir = heir;
    if (!home) msg.hint = heir ? `no payout address and no channel of yours is known: your balance goes to the heir ${heir}` : 'no payout address and no channel of yours is known: send settle_to to be paid out';
    return msg;
  }

  // What a multisigned transaction really costs: everpocket submits with the base fee times
  // the number of signers plus two. The signer count comes from the lease fact or threshold key.
  txFee() {
    const lease = this.state.treasury.lease;
    const tk = this.state.thresholdKey;
    const signers = lease && Number(lease.signerCount) > 0 ? Number(lease.signerCount)
      : (lease && Number(lease.signers) > 0 ? Number(lease.signers)
        : (tk && Array.isArray(tk.members) && tk.members.length > 0 ? tk.members.length : DEFAULT_SIGNERS));
    return toBig(this.config.baseFeeDrops) * BigInt(signers + 2);
  }

  quorumUntrustedReason() {
    if (!this.config.enforceQuorumTrust) return null;
    const q = this.state.treasury.quorum;
    if (q && q.trusted === false) {
      return `quorum trust check failed: ${(q.issues || ['untrusted quorum']).join('; ')}`;
    }
    if (this.config.minQuorum && this.state.thresholdKey && this.state.thresholdKey.threshold < this.config.minQuorum) {
      return `threshold key quorum ${this.state.thresholdKey.threshold} below minQuorum ${this.config.minQuorum}`;
    }
    return null;
  }

  // What must stay in the account: the operating reserve normally; while winding down or
  // handing over, only the ledger's own reserve — the configured figure, or the observed one
  // when the bridge could tell and it is higher (owner count grows with every lease token).
  reserveFloor(winding) {
    const { config, state } = this;
    let floor = winding ? bigMin(toBig(config.reserveDrops), toBig(config.lastWillReserveDrops)) : toBig(config.reserveDrops);
    if (state.treasury.accountReserve) { const seen = toBig(state.treasury.accountReserve); if (seen > floor) floor = seen; }
    return floor;
  }

  payoutMsg(po, fields) {
    const msg = { t: 'payout', amt: po.amount, ...fields };
    if (po.lastWill) msg.lastWill = true;
    if (po.inherit) { msg.inherit = true; msg.to = po.destination; }
    if (po.asset && po.asset !== this.baseAsset()) msg.asset = po.asset;
    if (po.ledger === 'xrpl') msg.ledger = 'xrpl';
    return msg;
  }

  // A bequest (the treasury's own hand-over) has no peer to refund or tell; its record is kept
  // on the succession so the next attempt waits out a backoff.
  bequestResult(po, ok, hash, reason, countsAsFailure = true) {
    const s = this.state.succession;
    const b = s && s.bequest && s.bequest[po.bequest];
    if (!b) return;
    if (ok) { b.status = 'validated'; b.hash = hash || b.hash; if (po.destination === s.to.address) s.delivered = (s.delivered || 0) + 1; this.note(`succession: ${po.bequest} bequest validated (${b.hash})`); return; }
    if (!countsAsFailure) { b.status = 'pending'; b.hash = null; this.note(`succession: ${po.bequest} bequest was never submitted; again`); return; }
    b.status = 'failed'; b.attempts = (b.attempts || 0) + 1; b.lastError = String(reason || 'unknown').slice(0, 120);
    // The XAH is sent for a little less each time, so there is nothing to wait for (and a real
    // submission reports no tec code, only that it was not accepted). The EVR, which cannot
    // change, backs off like a payout.
    b.backoffUntilLcl = this.lcl + (po.bequest === 'xah' ? BEQUEST_BACKOFF_ROUNDS : Math.min(BEQUEST_BACKOFF_ROUNDS * 2 ** Math.max(0, b.attempts - 1), PAYOUT_BACKOFF_MAX_ROUNDS));
    this.note(`succession: ${po.bequest} bequest failed (${b.lastError}); attempt ${b.attempts}, next in ${b.backoffUntilLcl - this.lcl} rounds`);
  }

  payoutFailed(id, po, reason, hash, { countsAsFailure = true } = {}) {
    const { state } = this;
    if (po.bequest) { delete state.payouts[id]; this.bequestResult(po, false, hash, reason, countsAsFailure); return; }
    const peer = state.peers[po.peer];
    if (peer) {
      // Money never left: give it back, and do not try again every round (fees are charged even
      // for a rejected Payment — a destination that does not exist would drain the account).
      // A submission that never happened cost nothing and is not the address's fault.
      peer.balance = sstr(toSigned(peer.balance) + toBig(po.amount));
      if (peer.pendingPayout === id) peer.pendingPayout = null;
      if (po.withdraw) peer.withdrawRequested = true; // what the peer asked for still stands
      if (countsAsFailure && po.inherit) {
        // The heir would not take it: counted apart from the peer's own address's failures, so
        // that neither history decides the other's fate.
        peer.inheritFailures = (peer.inheritFailures || 0) + 1;
        peer.payoutBackoffUntilLcl = this.lcl + payoutBackoff(peer.inheritFailures);
      } else if (countsAsFailure) {
        peer.payoutFailures = (peer.payoutFailures || 0) + 1;
        peer.payoutBackoffUntilLcl = this.lcl + payoutBackoff(peer.payoutFailures);
        if (po.lastWill && this.state.succession) peer.inheritFailures = 0; // home failed too: the heir gets another turn
      }
    }
    delete state.payouts[id];
    const msg = this.payoutMsg(po, { status: 'failed', reason });
    if (hash) msg.tx = hash;
    if (peer) msg.retryAfterRounds = Math.max(0, (peer.payoutBackoffUntilLcl || 0) - this.lcl);
    this.out(po.peer, msg);
  }

  settleTx(hash, ok, resultCode) {
    const { state } = this;
    for (const [id, p] of Object.entries(state.payouts)) {
      if (p.txHash !== hash || p.status !== 'submitted') continue;
      const peer = state.peers[p.peer];
      if (ok) {
        p.status = 'validated';
        if (p.bequest) { delete state.payouts[id]; this.bequestResult(p, true, hash); continue; }
        if (p.inherit && state.succession && p.destination === state.succession.to.address) state.succession.delivered = (state.succession.delivered || 0) + 1;
        if (peer) { peer.payoutFailures = 0; peer.payoutBackoffUntilLcl = 0; if (peer.pendingPayout === id) peer.pendingPayout = null; }
        this.out(p.peer, this.payoutMsg(p, { status: 'validated', tx: hash }));
        delete state.payouts[id];
      } else {
        this.payoutFailed(id, p, resultCode, hash);
      }
    }
    for (const ch of Object.values(state.channels)) {
      if (ch.redeemPending && ch.redeemPending.hash === hash && !ok) ch.redeemPending = null;
      if (ch.closePending && ch.closePending.hash === hash && !ok) ch.closePending = null;
    }
    const t = state.treasury;
    if (t.offerPending && t.offerPending.hash === hash) {
      t.offerPending = null;
      if (!ok) t.offerBackoffUntilLcl = this.lcl + OFFER_BACKOFF_ROUNDS;
    }
  }

  // ---- Expiry sweep (runs before inputs so late fulfills are rejected) -------------

  sweepExpired() {
    const { state } = this;
    for (const [outId, pend] of Object.entries(state.pending)) {
      if (this.ts <= this.holdUntil(pend)) continue;
      this.releaseHold(pend, true);
      if (pend.cluster) { this.settleAtCluster(outId, pend, false); this.retirePagePacket(outId, pend); }
      delete state.pending[outId];
      state.stats.expiries += 1;
      this.out(pend.from, codec.ilpOut(pend.inId,
        ilp.reject('R00', 'transfer timed out', clusterPrefix(this.config))));
    }
  }

  // A packet whose next hop went away is NOT swept: it expires on its own clock, like one at a
  // neighbour. It used to be rejected and refunded in the round the peer was missing from,
  // which freed the sender's hold a few seconds early — and gave a receiver's Fulfill away:
  // a Fulfill arrives the round after its packet, and HotPocket's list of a round's users can
  // miss a connected peer for one round (the sixteenth mainnet cluster, 7 September 2026, swept
  // a packet its receiver had fulfilled a second earlier; the receiver's application counted
  // the money, the connector refunded the sender, and STREAM sent the packet again). A packet
  // forwarded is a promise to the receiver until the expiry the receiver was given.

  releaseHold(pend, refund) {
    const from = this.state.peers[pend.from];
    if (!from) return;
    from.held = str(toBig(from.held) - toBig(pend.inAmount));
    if (refund) from.balance = sstr(toSigned(from.balance) + toBig(pend.inAmount));
    delete from.inflight[pend.inId];
  }

  // ---- Peer inputs -------------------------------------------------------------------

  handleInput(peer, raw, { fromCluster = false } = {}) {
    const parsed = codec.parseInput(raw);
    if (parsed.error) { this.out(peer, parsed.ref ? { t: 'err', reason: parsed.error, ref: parsed.ref } : { t: 'err', reason: parsed.error }); return; }
    const msg = parsed.msg;
    // Another cluster's hello, from one of its nodes: the sender is nobody here.
    if (msg.t === 'x') return this.handleHello(peer, msg.from);
    if (!this.state.peers[peer] && peer !== this.config.stewardKey && Object.keys(this.state.peers).length >= this.config.maxPeers) {
      return this.out(peer, { t: 'err', reason: 'connector is full', ref: msg.id || msg.t });
    }
    const p = ensurePeer(this.state, peer, this.lcl, this.config);
    if (p.cluster && !fromCluster && msg.t !== 'ack') return this.out(peer, { t: 'err', reason: 'a cluster speaks through its signed page', ref: msg.id || msg.t });
    switch (msg.t) {
      case 'ack': return; // presence, noted on the way in
      case 'ilp': return this.handleIlp(peer, msg.id, msg.packet);
      case 'claim': return this.handleClaim(peer, msg);
      case 'settle_to': return this.handleSettleTo(peer, msg);
      case 'withdraw': return this.handleWithdraw(peer);
      case 'lp': return this.handleLp(peer, msg);
      case 'succeed': return this.handleSucceed(peer, msg);
      default: return this.out(peer, { t: 'err', reason: 'read-only request sent as input', ref: msg.t });
    }
  }

  handleIlp(peer, id, packet) {
    let pkt;
    try { pkt = ilp.decode(packet); } catch (e) {
      return this.out(peer, { t: 'err', reason: 'undecodable ILP packet', ref: id });
    }
    if (pkt.type === 'prepare') return this.handlePrepare(peer, id, pkt.data);
    return this.handleReply(peer, id, pkt);
  }

  handlePrepare(peer, id, prepare) {
    const { state, config } = this;
    const me = clusterPrefix(config);
    const reply = (buf) => this.out(peer, codec.ilpOut(id, buf));
    const rej = (code, message, data) => { state.stats.rejects += 1; reply(ilp.reject(code, message, me, data)); };

    // ILDCP: "who am I?" — free and answered with the peer's active asset (defaults to connector base asset).
    if (ilp.isIldcpRequest(prepare)) {
      const spec = this.peerAssetSpec(state.peers[peer]);
      return reply(ilp.ildcpResponse({
        clientAddress: peerAddress(config, peer), assetCode: spec.code, assetScale: spec.scale,
      }));
    }

    state.stats.prepares += 1;
    const succ = state.succession;
    if (succ && succ.phase !== 'announced') return rej('F02', `connector has handed over to its successor at ${succ.to.address}: reconnect there (see the info read request)`);
    if (state.lastWill) return rej('F02', 'connector is winding down: its hosting ends soon and balances are being paid out');
    const from = state.peers[peer];
    if (from.inflight[id]) return rej('F00', 'duplicate packet id');
    if (!ilp.isValidAddress(prepare.destination)) return rej('F00', 'invalid destination address');

    // Routing: our own peers, addressed as <prefix>.<pubkey>[.suffix] where the prefix is
    // <ilpAddress>.<our account>; and, for <ilpAddress>.<another account>.…, either that direct
    // neighbour or a ledger-verified channel-bonded multi-hop route to it (docs/peering.md).
    const ownPrefix = `${clusterPrefix(config)}.`;
    let hop; let cluster = false; let routeHops = 1;
    if (prepare.destination.startsWith(ownPrefix)) {
      hop = prepare.destination.slice(ownPrefix.length).split('.')[0];
      if (!state.peers[hop]) return rej('F02', 'unknown peer');
    } else if (config.masterAddress && prepare.destination.startsWith(`${config.ilpAddress}.`)) {
      const account = prepare.destination.slice(config.ilpAddress.length + 1).split('.')[0];
      const excludeAccount = from.cluster ? from.cluster.account : null;
      const directKey = state.neighbours[account];
      const directPeer = directKey && state.peers[directKey];
      const directSucceeded = !!(directPeer && directPeer.cluster && directPeer.cluster.successor && directPeer.cluster.successor.phase !== 'announced');
      const withChannelCount = this.withClusterChannelCount();
      const canOpenDirect = withChannelCount < config.maxClusterPeers && toBig(config.outChannelDrops) > 0n;
      const multi = config.maxRouteHops > 1 ? this.activeRoutes(excludeAccount).find((r) => r.target === account && r.nextHopKey !== peer) : null;

      if (directPeer && directPeer.cluster && !directSucceeded && directKey !== peer && this.channelTo(directKey) && this.isPresent(directKey) && !this.mismatched(directPeer.cluster)) {
        // Priority 1: direct neighbour with an open, healthy channel (1 cluster hop).
        hop = directKey; cluster = true; routeHops = 1;
      } else if (multi && multi.funded) {
        // Priority 2: ledger-verified multi-hop route through an already-funded neighbour (money already exists along the path).
        hop = multi.nextHopKey; cluster = true; routeHops = multi.hops;
      } else if (directPeer && directPeer.cluster && !directSucceeded && (this.channelTo(directKey) || directPeer.outChannelPending || canOpenDirect || this.usableAt(directPeer) > 0n)) {
        // Priority 3: known direct neighbour (open channel on demand, or spend existing balance there).
        hop = directKey; cluster = true; routeHops = 1;
      } else if (multi && (state.peers[multi.nextHopKey].outChannelPending || canOpenDirect || this.usableAt(state.peers[multi.nextHopKey]) > 0n)) {
        // Priority 4: verified multi-hop route via a neighbour we can fund/open a channel to.
        hop = multi.nextHopKey; cluster = true; routeHops = multi.hops;
      } else {
        // Priority 5: is a present neighbour announcing a route to `account` whose channels are currently awaiting ledger verification?
        let verifying = false;
        if (config.maxRouteHops > 1) {
          for (const [viaAcc, viaKey] of Object.entries(state.neighbours || {})) {
            if (viaKey === peer || viaAcc === excludeAccount) continue;
            const vp = state.peers[viaKey];
            const vc = vp && vp.cluster;
            if (!vc || !this.isPresent(viaKey) || this.mismatched(vc)) continue;
            for (const r of vc.announcedRoutes || []) {
              if (r.target !== account || (excludeAccount && r.path.includes(excludeAccount))) continue;
              const anyWanted = r.channels.some((cid) => state.routeChannelsWanted && state.routeChannelsWanted[cid]);
              const anyFailed = r.channels.some((cid) => {
                const rc = state.routeChannels && state.routeChannels[cid];
                return rc && (rc.missing || (rc.expiration && rc.expiration <= this.ts) || toBig(rc.amount || '0') <= toBig(rc.balance || '0'));
              });
              if (anyWanted && !anyFailed) { verifying = true; break; }
            }
            if (verifying) break;
          }
        }
        if (verifying) return rej('T01', 'no route to that cluster yet: verifying channel path on ledger');
        // Priority 6: destination cluster handed over to an heir.
        if (directSucceeded) {
          this.askDomain(directPeer.cluster.successor.address);
          return rej('F02', `destination cluster has handed over to ${directPeer.cluster.successor.address}`);
        }
        // Priority 7: direct Domain discovery if we can still open a channel to a new neighbour.
        if (canOpenDirect) {
          if (state.domainChecked && this.lcl - (state.domainChecked[account] || -1e9) < DOMAIN_CHECKED_ROUNDS) return rej('F02', 'that account is not a cluster this connector can reach');
          if (XRPL_ADDR_RE.test(account) && (state.domainWanted[account] || this.askDomain(account))) return rej('T01', 'no route to that cluster yet: looking it up');
        }
        return rej('F02', 'destination not reachable through this connector');
      }
    } else return rej('F02', 'destination not reachable through this connector');
    if (hop === peer) return rej('F02', 'cannot route to self');
    if (!cluster && !this.isPresent(hop)) return rej('T01', state.peers[hop].cluster ? 'neighbour is not present' : 'peer is not connected');

    let amount;
    try { amount = toBig(prepare.amount); } catch (e) { return rej('F00', 'invalid amount'); }
    const maxPacket = toBig(config.maxPacketAmount);
    if (amount > maxPacket) return rej('F08', 'packet exceeds maximum amount', amountTooLargeData(amount, maxPacket));

    const inExpiresAt = prepare.expiresAt.getTime();
    const window = cluster ? config.clusterHopWindowMs : config.minExpiryWindowMs;
    // Enough time left for every cluster hop's shave along the route plus one ordinary window at the destination.
    const requiredMs = cluster ? routeHops * config.clusterHopWindowMs + config.minExpiryWindowMs : 2 * config.minExpiryWindowMs;
    if (!(inExpiresAt > this.ts + requiredMs)) return rej('R02', 'insufficient timeout');
    // A packet is held for at most maxHoldMs whatever its expiry says (as ilp-connector does):
    // the destination sees the shorter expiry, and the sender's funds — or credit — are back
    // by then. Otherwise a sender could park holds for a year.
    const outExpiresAt = Math.min(inExpiresAt - window, this.ts + config.maxHoldMs);

    // Liquidity is the sender's own prepaid balance, plus a probe credit of probeCreditDrops so
    // that STREAM's exchange-rate probes from unfunded receivers get answered (their conditions
    // are random: nobody can fulfil them). A packet that is fulfilled on credit all the same
    // leaves a debt the sender may never repay, so credit is a budget for the cluster's whole
    // life (probeCreditTotalDrops) and never a loan of any size: past the budget, an unfunded
    // peer gets T04 like anyone else.
    const bal = toSigned(from.balance);
    const shortfall = amount > bal ? amount - (bal > 0n ? bal : 0n) : 0n;
    if (from.cluster) {
      // A neighbour is a cluster of senders, not one: no probe credit (its claims ride with its
      // packets, so it never needs one) and no per-peer cap on packets in flight (its limit is
      // its money here, and the mailbox its answers wait in).
      if (amount > bal) return rej('T04', 'insufficient balance here for that cluster; a claim must precede the packet');
    } else {
      if (amount > bal) {
        if (amount > bal + toBig(config.probeCreditDrops)) return rej('T04', 'insufficient prepaid balance; send a payment-channel claim');
        if (this.creditUsed() + shortfall > toBig(config.probeCreditTotalDrops)) return rej('T04', 'insufficient prepaid balance and the probe credit is used up; send a payment-channel claim');
      }
      if (Object.keys(from.inflight).length >= config.maxPendingPerPeer) return rej('T03', 'too many packets in flight');
      if (shortfall > 0n) this._creditUsed += shortfall;
    }

    const fromAsset = this.peerAsset(from);
    const toPeer = state.peers[hop];
    const toAsset = cluster ? this.neighbourLink(toPeer).asset : this.peerAsset(toPeer);
    const cat = this.catalog();
    const fromSpec = cat[fromAsset];
    const toSpec = cat[toAsset];
    if (!fromSpec || !toSpec) return rej('F02', `unsupported asset route ${fromAsset} -> ${toAsset}`);

    let fee; let outAmount; let maxInputForOutFn;
    if (fromAsset === toAsset) {
      fee = amount > 0n ? bpsOf(amount, config.feeBps) + toBig(config.feeFlat) : 0n;
      outAmount = amount > fee ? amount - fee : 0n;
      maxInputForOutFn = (maxOut) => bigMin(maxPacket, maxInputForFee(maxOut, config.feeBps, config.feeFlat));
    } else {
      const fromRate = this.resolveRate(fromAsset);
      const toRate = this.resolveRate(toAsset);
      if (!fromRate || !toRate) return rej('T01', `missing or stale FX rate for ${fromAsset}/${toAsset}`);
      const totalBps = (Number(config.feeBps) || 0) + (Number(config.fxSpreadBps) || 0);
      let conv;
      try {
        conv = convertAmount({
          amount,
          fromScale: fromSpec.scale,
          toScale: toSpec.scale,
          fromRate: fromRate.rate,
          toRate: toRate.rate,
          feeBps: totalBps,
          feeFlat: toBig(config.feeFlat),
        });
      } catch (e) {
        return rej('F08', 'converted amount exceeds maximum packet size');
      }
      fee = conv.fee;
      outAmount = conv.outAmount;
      if (amount > 0n && outAmount <= 0n) return rej('F03', `amount too small after ${fromAsset}->${toAsset} conversion`);
      maxInputForOutFn = (maxOut) => maxInputForOutput({
        maxOut,
        fromScale: fromSpec.scale,
        toScale: toSpec.scale,
        fromRate: fromRate.rate,
        toRate: toRate.rate,
        feeBps: totalBps,
        feeFlat: toBig(config.feeFlat),
        maxCap: maxPacket,
      });
      // Destination-asset inventory guard: never promise a local destination peer more of
      // `toAsset` than the connector actually holds free on-ledger (excluding reserves & liabilities).
      if (!cluster && (config.masterAddress || config.xrplAddress) && outAmount > 0n) {
        const freeInv = this.freeAssetInventory(toAsset);
        if (outAmount > freeInv) {
          if (freeInv <= 0n) return rej('T04', `insufficient ${toAsset} inventory for conversion`);
          const maxIn = maxInputForOutFn(freeInv);
          if (maxIn > 0n) return rej('F08', `packet exceeds available ${toAsset} inventory`, amountTooLargeData(amount, maxIn));
          return rej('T04', `insufficient ${toAsset} inventory for conversion`);
        }
      }
    }

    const outId = nextId(state, 'n');
    const prepareBuf = ilp.encodePrepare({
      amount: str(outAmount),
      executionCondition: prepare.executionCondition,
      expiresAt: new Date(outExpiresAt),
      destination: prepare.destination,
      data: prepare.data,
    });
    // Towards a neighbour, the packet is paid for from our money there first; a refusal there
    // is the sender's rejection, and nothing of the sender's has moved yet.
    const sizing = { inAmount: amount, maxInputForOut: maxInputForOutFn };
    if (cluster && this.forwardToCluster(hop, outId, outAmount, prepareBuf, rej, sizing) !== true) return;

    // Hold the sender's funds and forward.
    from.balance = sstr(toSigned(from.balance) - amount);
    from.held = str(toBig(from.held) + amount);
    from.inflight[id] = outId;
    const pendRec = {
      from: peer, inId: id, to: hop,
      inAmount: str(amount), outAmount: str(outAmount),
      condition: prepare.executionCondition.toString('hex'),
      inExpiresAt, outExpiresAt, lcl: this.lcl,
    };
    if (fromAsset !== this.baseAsset() || toAsset !== this.baseAsset()) {
      pendRec.fromAsset = fromAsset;
      pendRec.toAsset = toAsset;
      pendRec.feeAmount = str(fee);
    }
    state.pending[outId] = pendRec;
    if (cluster) state.pending[outId].cluster = true;
    else this.out(hop, codec.ilpOut(outId, prepareBuf));
  }

  handleReply(peer, outId, pkt) {
    const { state, config } = this;
    const pend = state.pending[outId];
    if (!pend || pend.to !== peer) {
      // Unknown, already expired, or not this peer's packet. Nothing to do.
      return this.out(peer, { t: 'err', reason: 'no such pending packet', ref: outId });
    }
    const from = state.peers[pend.from];
    const to = state.peers[peer];
    if (pkt.type === 'fulfill') {
      const condition = Buffer.from(pend.condition, 'hex');
      if (!ilp.conditionMatches(pkt.data.fulfillment, condition)) {
        // Wrong fulfillment: the packet stays pending until it expires (as ilp-connector does).
        return this.out(peer, { t: 'err', reason: 'fulfillment does not match condition', ref: outId });
      }
      const inAmount = toBig(pend.inAmount);
      const outAmount = toBig(pend.outAmount);
      const fromAsset = pend.fromAsset || this.baseAsset();
      const feeEarned = pend.feeAmount !== undefined ? toBig(pend.feeAmount) : (inAmount - outAmount);
      from.held = str(toBig(from.held) - inAmount);
      if (pend.cluster) this.settleAtCluster(outId, pend, true); // paid out of our money at the neighbour
      else to.balance = sstr(toSigned(to.balance) + outAmount);
      if (!state.treasury.assetFees) state.treasury.assetFees = {};
      state.treasury.assetFees[fromAsset] = str(toBig(state.treasury.assetFees[fromAsset] || '0') + feeEarned);
      if (fromAsset === this.baseAsset()) state.treasury.feesAccrued = str(toBig(state.treasury.feesAccrued) + feeEarned);
      delete from.inflight[pend.inId];
      delete state.pending[outId];
      state.stats.fulfills += 1;
      this.out(pend.from, codec.ilpOut(pend.inId, ilp.encodeFulfill({
        fulfillment: pkt.data.fulfillment, data: pkt.data.data,
      })));
    } else {
      this.releaseHold(pend, true);
      if (pend.cluster) this.settleAtCluster(outId, pend, false);
      delete state.pending[outId];
      state.stats.rejects += 1;
      const r = pkt.data;
      this.out(pend.from, codec.ilpOut(pend.inId, ilp.encodeReject({
        code: r.code, triggeredBy: r.triggeredBy || clusterPrefix(config), message: r.message, data: r.data,
      })));
    }
  }

  handleClaim(peer, { channel, amount, signature, bind }) {
    const { state } = this;
    const ack = (ok, extra) => this.out(peer, { t: 'claim_ack', ch: channel, amt: amount, ok, ...extra });
    const succ = state.succession;
    if (succ && succ.phase !== 'announced') return ack(false, { reason: 'connector has handed over to its successor', successor: succ.to.address });
    if (state.lastWill) return ack(false, { reason: 'connector is winding down', deadline: state.lastWill.deadlineMs });
    const ch = state.channels[channel];
    if (!ch) return ack(false, { reason: 'channel not (yet) observed on ledger' });
    if (ch.peer && ch.peer !== peer) return ack(false, { reason: 'channel is bound to another peer' });
    const chLedger = ch.ledger === 'xrpl' ? 'xrpl' : 'xahau';
    const chAsset = ch.asset || (chLedger === 'xrpl' ? 'XRP' : 'XAH');
    if (!this.catalog()[chAsset]) return ack(false, { reason: `unsupported channel asset ${chAsset}` });
    const pCheck = state.peers[peer];
    if (pCheck && this.peerAsset(pCheck) !== chAsset && !(this.isPeerFlat(pCheck) && (!pCheck.asset || pCheck.cluster))) {
      return ack(false, { reason: `channel asset ${chAsset} does not match peer asset ${this.peerAsset(pCheck)}` });
    }
    const amt = toBig(amount);
    const last = toBig(ch.lastClaimAmount);
    if (amt <= last) return ack(false, { reason: 'claim amount must exceed previous claim', last: ch.lastClaimAmount });
    if (amt > toBig(ch.fundedAmount)) return ack(false, { reason: 'claim exceeds channel funding', funded: ch.fundedAmount });
    if (ch.expiration && ch.expiration <= this.ts) return ack(false, { reason: 'channel is expired' });
    if (ch.settleDelay !== undefined && ch.settleDelay !== null && ch.settleDelay < this.config.minSettleDelaySec) return ack(false, { reason: 'settle delay too short', minSettleDelaySec: this.config.minSettleDelaySec });
    if (!claims.verifyClaim({ channel, amount, signature, publicKey: ch.publicKey })) return ack(false, { reason: 'bad signature' });
    if (!ch.peer && !channelKeyIsPeer(ch.publicKey, peer)) {
      // A channel is bound to the peer that proves it holds the channel's key, never to whoever
      // presents its first claim: a claim crosses a node in the clear, and the operator of that
      // node could otherwise present it first under a key of his own (claims.js, bindingData).
      if (!bind) return ack(false, { reason: 'claim must prove the channel key', hint: 'sign "EVLB" + channel + your key with the channel key and send it as bind' });
      if (!claims.verifyBind({ channel, peerKey: peer, signature: bind, publicKey: ch.publicKey })) return ack(false, { reason: 'bad binding' });
    }

    const credit = amt - last;
    const p = state.peers[peer];
    if ((!p.asset || p.cluster) && this.isPeerFlat(p) && chAsset !== this.baseAsset()) p.asset = chAsset;
    if (!ch.peer) {
      ch.peer = peer;
      // The account this peer's money came from: where it goes back to if the peer never names a
      // payout address and the connector has to wind down. Remembered here because the channel
      // itself may be closed and gone from state by then.
      if (!p.channelOwner && ch.owner) p.channelOwner = ch.owner;
    }
    ch.lastClaimAmount = str(amt);
    ch.lastClaimSig = signature;
    p.balance = sstr(toSigned(p.balance) + credit);
    state.stats.claims += 1;
    ack(true, { credited: str(credit), balance: p.balance });
  }

  // A channel of ours, as the ledger shows it. Known: its funding, what the peer has redeemed and
  // whether it is closing are taken from the fact (the fact is the truth about a channel; the
  // intents that open, fund and close one are only asked for). New: the one a peer is waiting
  // for — its home and our key match — or an orphan (a peer pruned meanwhile, a home changed),
  // which is closed to bring its money back.
  applyOutChannelFact(c) {
    const { state } = this;
    if (!state.outChannels) state.outChannels = {};
    const oc = state.outChannels[c.id];
    if (oc) {
      oc.amount = str(c.amount); oc.balance = str(c.balance || 0);
      oc.expiration = c.expiration || null; oc.settleDelay = c.settleDelay;
      if (toBig(oc.balance) > toBig(oc.claimed)) {
        // The peer redeemed more than is on record: a claim signed by a round that died before
        // recording it. The payouts it covered are settled by the ledger, not paid again.
        for (const [id, po] of Object.entries(state.payouts)) {
          if (po.channel !== c.id || toBig(po.claimTotal) > toBig(oc.balance)) continue;
          const p = state.peers[po.peer];
          if (p && p.pendingPayout === id) p.pendingPayout = null;
          delete state.payouts[id];
          this.note(`out channel ${c.id}: payout ${id} was redeemed on the ledger before its signature was recorded`);
        }
        oc.claimed = oc.balance;
      }
      if (oc.fundPending && toBig(oc.amount) >= toBig(oc.fundPending.target)) { oc.fundPending = null; oc.fundFailures = 0; }
      if (oc.closePending && oc.expiration && !oc.closePending.final) oc.closePending = null; // the close request is on the ledger: the expiry is set
      return;
    }
    const tag = c.destinationTag === undefined ? null : c.destinationTag;
    const chLedger = c.ledger === 'xrpl' ? 'xrpl' : 'xahau';
    const chAsset = chLedger === 'xrpl' ? 'XRP' : 'XAH';
    const key = state.thresholdKey && state.thresholdKey.pub;
    const pub = Object.keys(state.peers).sort().find((k) => {
      const p = state.peers[k];
      const held = p.outChannel && state.outChannels[p.outChannel];
      const replaceable = !held || held.publicKey !== key || !!held.expiration; // a channel under an old key, or closing, gives way to the new one
      if (!(p.channelPayouts || p.cluster) || !replaceable || c.publicKey !== key) return false;
      if (p.cluster) {
        const link = this.neighbourLink(p);
        return link.ledger === chLedger && link.destAccount === c.destination && tag === null;
      }
      const spec = this.peerAssetSpec(p);
      return spec.kind === 'native' && spec.ledger === chLedger && p.payoutAddress === c.destination && (p.payoutTag === undefined || p.payoutTag === null ? tag === null : p.payoutTag === tag);
    }) || null;
    state.outChannels[c.id] = {
      id: c.id, peer: pub, destination: c.destination, tag, publicKey: c.publicKey,
      ledger: chLedger, asset: chAsset,
      amount: str(c.amount), balance: str(c.balance || 0), claimed: str(c.balance || 0), lastClaimSig: null,
      expiration: c.expiration || null, settleDelay: c.settleDelay, openedLcl: this.lcl, lastClaimLcl: this.lcl, fundPending: null, closePending: null,
    };
    if (pub) {
      const p = state.peers[pub];
      p.outChannel = c.id; p.outChannelPending = null; p.outChannelFailures = 0; p.outChannelBackoffUntilLcl = 0;
      if (p.cluster) { p.cluster.wantChannel = 0; p.cluster.wantFund = 0; }
      this.note(`out channel ${c.id}: ${c.amount} drops to ${c.destination} for ${pub.slice(0, 10)}${p.cluster ? ' (a neighbour: our float there)' : ''}`);
      if (!p.cluster) this.out(pub, { t: 'payout', status: 'channel_open', ch: c.id, amount: str(c.amount), publicKey: c.publicKey, settleDelay: c.settleDelay });
    } else this.note(`out channel ${c.id} to ${c.destination}: nobody's; it will be closed`);
  }

  // The unclaimed part of every channel of ours on the base ledger: the pool's, like an unredeemed claim.
  outChannelRemainder() {
    const baseLedger = this.baseLedger();
    let sum = 0n;
    for (const oc of Object.values(this.state.outChannels || {})) {
      if ((oc.ledger || 'xahau') !== baseLedger) continue;
      const r = toBig(oc.amount) - toBig(oc.claimed);
      if (r > 0n) sum += r;
    }
    return sum;
  }

  handleSettleTo(peer, { address, tag, channel, asset }) {
    const p = this.state.peers[peer];
    if (asset !== undefined && asset !== null) {
      const spec = this.catalog()[asset];
      if (!spec) return this.out(peer, { t: 'err', reason: `unknown asset: ${asset}`, ref: 'settle_to' });
      const currentAsset = this.peerAsset(p);
      if (currentAsset !== spec.id && !this.isPeerFlat(p)) {
        return this.out(peer, { t: 'err', reason: 'cannot change asset while balance, holds, or payouts are non-zero', ref: 'settle_to' });
      }
      if (channel && spec.kind === 'iou') {
        return this.out(peer, { t: 'err', reason: 'outbound payment channels are only supported for native assets', ref: 'settle_to' });
      }
      p.asset = spec.id;
    } else if (channel && this.peerAssetSpec(p).kind === 'iou') {
      return this.out(peer, { t: 'err', reason: 'outbound payment channels are only supported for native assets', ref: 'settle_to' });
    }
    const sameTag = (p.payoutTag === null || p.payoutTag === undefined) ? (tag === null || tag === undefined) : p.payoutTag === tag;
    if (p.payoutAddress !== address || !sameTag) {
      p.payoutFailures = 0; p.payoutBackoffUntilLcl = 0; // a new address deserves a fresh attempt; the same one does not
    }
    p.payoutAddress = address;
    p.payoutTag = tag;
    // Paid by claims on a channel of ours to that address (money.md): asked for each time.
    p.channelPayouts = !!channel;
    const ack = { t: 'ack', of: 'settle_to', addr: address, tag, channel: p.channelPayouts };
    if (p.asset) ack.asset = p.asset;
    this.out(peer, ack);
  }

  handleWithdraw(peer) {
    const p = this.state.peers[peer];
    if (!p.payoutAddress) return this.out(peer, { t: 'err', reason: 'set a payout address first (settle_to)' });
    p.withdrawRequested = true;
    this.out(peer, { t: 'ack', of: 'withdraw' });
  }

  // ---- Liquidity ----------------------------------------------------------------------
  //
  // The pool is the connector's equity: what is on the ledger plus what its claims will bring
  // in, less what it owes its peers and the ledger's reserve. Shares are a claim on that value;
  // the cluster itself holds shares for the float it had when the pool began, so the first
  // provider buys in at the same price as every later one.
  poolAssets() {
    const { state } = this;
    const baseLedger = this.baseLedger();
    let a = baseLedger === 'xahau' ? toBig(state.treasury.masterBalance) : toBig(this.ledgerState('xrpl').balance || '0');
    for (const ch of Object.values(state.channels)) {
      if ((ch.ledger || 'xahau') !== baseLedger) continue;
      const un = toBig(ch.lastClaimAmount) - toBig(ch.ledgerBalance);
      if (un > 0n) a += un;
    }
    return a + this.outChannelRemainder() + this.atNeighbours();
  }
  // Our money at neighbours, at our own record (base asset only for LP pool valuation): what we
  // signed for on channels to them, less what they earned, kept against our book, or paid back.
  atNeighbours() {
    const baseAsset = this.baseAsset();
    let sum = 0n;
    for (const p of Object.values(this.state.peers)) {
      if (!p.cluster || !p.cluster.at) continue;
      if (this.neighbourLink(p).asset !== baseAsset) continue;
      const at = p.cluster.at;
      const paid = toBig(at.paidOut || '0') > toBig(at.verifiedPaidOut || '0') ? toBig(at.paidOut || '0') : toBig(at.verifiedPaidOut || '0');
      const there = toBig(at.claimed || '0') - toBig(at.spent || '0') - toBig(at.writtenDown || '0') - paid;
      if (there > 0n) sum += there;
    }
    return sum;
  }
  poolValue() { return this.poolAssets() - this.liabilities() - this.reserveFloor(true); }
  // What could be paid out right now beyond everything already owed, keeping the operating
  // reserve: the most a sale of shares may turn into balance. Claims not yet redeemed are pool
  // value but not liquidity; neither is the operating buffer, until the wind-down releases it.
  liquidValue() { return toBig(this.state.treasury.masterBalance) - this.reserveFloor(false) - this.liabilities(); }
  pool() { if (!this.state.pool) this.state.pool = { totalShares: '0', ownShares: '0', startedLcl: null }; return this.state.pool; }
  lpShares(p) { return toBig(p.lpShares || '0'); }
  // How many of a holder's shares could be sold now: their value must fit the liquidity.
  sellableShares(p, V, S) {
    const mine = this.lpShares(p);
    if (mine <= 0n || V <= 0n || S <= 0n) return 0n;
    const liquid = this.liquidValue();
    const sh = liquid > 0n ? bigMin(mine, (liquid * S) / V) : 0n;
    return (sh * V) / S > 0n ? sh : 0n; // shares worth less than a drop do not sell
  }

  handleLp(peer, msg) {
    const { state, config } = this;
    const p = state.peers[peer];
    const pool = this.pool();
    const tagged = (m) => (msg.id !== undefined ? { t: 'lp', id: msg.id, ...m } : { t: 'lp', ...m });
    const refuse = (reason, extra) => this.out(peer, tagged({ ok: false, reason, ...extra }));
    const succ = state.succession;
    // Winding down or handing over, providers are cashed out together, all at one price, once
    // every peer is settled — nobody buys in, and nobody sells ahead of the others.
    if (state.lastWill || (succ && succ.phase !== 'announced')) return refuse(state.lastWill ? 'connector is winding down: providers are cashed out last' : 'connector has handed over to its successor');
    const V = this.poolValue();
    let S = toBig(pool.totalShares);
    if (msg.deposit !== undefined) {
      const qErr = this.quorumUntrustedReason();
      if (qErr) return refuse(qErr, { quorum: state.treasury.quorum || null });
      const bal = toSigned(p.balance);
      const d = msg.deposit === 'all' ? bal : toBig(msg.deposit);
      if (d < toBig(config.lpMinDepositDrops)) return refuse('below the minimum deposit', { minDeposit: config.lpMinDepositDrops });
      if (d > bal) return refuse('insufficient balance', { balance: p.balance });
      // A pool worth nothing (or less: the connector owes more than it has above the reserve)
      // would eat part of the deposit; nobody buys into that.
      if (V < 0n || (S > 0n && V === 0n)) return refuse('the pool has no value now', { poolValue: sstr(V) });
      if (V + d > toBig(config.lpMaxPoolDrops)) return refuse('the pool is full', { poolValue: sstr(V), cap: config.lpMaxPoolDrops });
      if (S === 0n) {
        // The pool begins: the float the cluster already has becomes its own shares, one per drop.
        if (V > 0n) { pool.ownShares = str(V); S = V; }
        pool.startedLcl = this.lcl;
      }
      const shares = S === 0n ? d : (d * S) / V;
      if (shares <= 0n) return refuse('too small for a share');
      p.balance = sstr(bal - d);
      p.lpShares = str(this.lpShares(p) + shares);
      pool.totalShares = str(S + shares);
      this.note(`lp: ${peer.slice(0, 10)} deposited ${d} drops for ${shares} shares`);
      return this.out(peer, tagged({ ok: true, deposited: str(d), shares: str(shares), yourShares: p.lpShares, totalShares: pool.totalShares, poolValue: sstr(V + d), balance: p.balance }));
    }
    const mine = this.lpShares(p);
    if (mine <= 0n) return refuse('no shares', { yourShares: '0' });
    if (V <= 0n || S <= 0n) return refuse('the pool has no value now', { poolValue: sstr(V) });
    // 'all' sells what can be sold now; a number is sold whole or not at all.
    const sellable = this.sellableShares(p, V, S);
    const sh = msg.withdraw === 'all' ? sellable : toBig(msg.withdraw);
    if (msg.withdraw !== 'all' && (sh <= 0n || sh > mine)) return refuse('not that many shares', { yourShares: str(mine), sellableShares: str(sellable) });
    if (sh <= 0n || sh > sellable) return refuse('the pool is not that liquid now', { yourShares: str(mine), sellableShares: str(sellable), liquidValue: sstr(this.liquidValue()) });
    const value = (sh * V) / S;
    if (value <= 0n) return refuse('too small for a drop', { yourShares: str(mine) });
    p.lpShares = str(mine - sh);
    pool.totalShares = str(S - sh);
    p.balance = sstr(toSigned(p.balance) + value);
    this.note(`lp: ${peer.slice(0, 10)} sold ${sh} shares for ${value} drops`);
    return this.out(peer, tagged({ ok: true, withdrawn: str(sh), credited: str(value), balance: p.balance, yourShares: p.lpShares, totalShares: pool.totalShares, poolValue: sstr(V - value) }));
  }

  // Winding down or handing over, once every balance is settled and every claim redeemed: every
  // provider's shares are sold at the pool's value then, all at the same price, less the fee of
  // each provider's own payout (and the fees of `deferred` peer payouts still to come, kept back
  // from the pool), and the proceeds go out like any balance. Providers come last because they
  // hold the residual — that is what a share is.
  cashOutProviders(deferred = 0) {
    const { state } = this;
    const pool = this.pool();
    const holders = Object.keys(state.peers).filter((pub) => this.lpShares(state.peers[pub]) > 0n).sort();
    if (!holders.length) return;
    const S = toBig(pool.totalShares);
    if (S <= 0n) return;
    const fee = this.txFee();
    const V = this.poolValue() - fee * BigInt(deferred);
    for (const pub of holders) {
      const p = state.peers[pub];
      const sh = this.lpShares(p);
      const gross = V > 0n ? (sh * V) / S : 0n;
      const value = gross > fee ? gross - fee : 0n;
      p.lpShares = '0';
      p.balance = sstr(toSigned(p.balance) + value);
      this.out(pub, { t: 'lp', ok: true, withdrawn: str(sh), credited: str(value), balance: p.balance, yourShares: '0', cashedOut: true });
      this.note(`lp: ${pub.slice(0, 10)} cashed out ${sh} shares for ${value} drops`);
    }
    pool.totalShares = pool.ownShares; // the providers' shares are gone; the cluster's own remain
  }

  // The steward names the heir (or takes the name back while the notice still runs). The
  // notice can be made longer than the configured minimum, never shorter.
  handleSucceed(peer, msg) {
    const { state, config } = this;
    if (!config.stewardKey) return this.out(peer, { t: 'err', reason: 'no steward: this connector cannot be succeeded' });
    if (peer !== config.stewardKey) return this.out(peer, { t: 'err', reason: 'not the steward' });
    const s = state.succession;
    // A hand-over that has delivered nothing yet can still be taken back (the heir turned out
    // unable to receive); one that has cannot, and neither can a finished one.
    const inFlight = Object.values(state.payouts).some((po) => po.inherit || po.bequest);
    const revocable = !s || s.phase === 'announced' || (s.phase === 'handing-over' && !(s.delivered > 0) && !inFlight);
    const why = s && (s.delivered > 0 ? `${s.delivered} payment(s) have reached the heir` : inFlight ? 'payments to the heir are in flight (try again in a round or two)' : `the hand-over is ${s.phase}`);
    if (msg.cancel) {
      if (!s) return this.out(peer, { t: 'err', reason: 'no heir is named' });
      if (!revocable) return this.out(peer, { t: 'err', reason: `too late: ${why}` });
      state.succession = null;
      delete state.heirWanted;
      for (const p of Object.values(state.peers)) { if (p.inheritFailures) { p.inheritFailures = 0; p.payoutBackoffUntilLcl = 0; } }
      this.note(`succession: the steward withdrew the heir ${s.to.address}${s.phase === 'handing-over' ? ' during the hand-over (nothing had reached it)' : ''}`);
      this.broadcastSuccessor();
      return this.out(peer, { t: 'ack', of: 'succeed', cancelled: true });
    }
    if (!revocable) return this.out(peer, { t: 'err', reason: `too late: ${why}` });
    if (state.lastWill) return this.out(peer, { t: 'err', reason: 'the last will is running: an heir has to be named before the hosting lapses' });
    if (msg.address === config.masterAddress) return this.out(peer, { t: 'err', reason: 'the heir cannot be this cluster' });
    const needAudit = requiresVerifiedHeir(config);
    if (needAudit && !XRPL_ADDR_RE.test(String(msg.address || ''))) return this.out(peer, { t: 'err', reason: 'invalid heir address' });
    const noticeSec = Math.max(Number(config.successionNoticeSec) || 0, Number(msg.noticeSec) || 0);
    state.succession = {
      to: { address: msg.address, nodes: msg.nodes, build: msg.build || null },
      phase: 'announced', announcedLcl: this.lcl, announcedTs: this.ts, deadlineTs: this.ts + noticeSec * 1000, noticeSec,
      bequest: null, delivered: 0, verified: !needAudit, audit: null,
    };
    if (needAudit) {
      state.heirWanted = msg.address;
      state.heirAskedLcl = this.lcl;
    } else {
      delete state.heirWanted;
    }
    for (const p of Object.values(state.peers)) { if (p.inheritFailures) { p.inheritFailures = 0; p.payoutBackoffUntilLcl = 0; } }
    this.note(`succession: heir ${msg.address} named by the steward; hand-over after ${noticeSec} s`);
    this.broadcastSuccessor();
    this.out(peer, { t: 'ack', of: 'succeed', addr: msg.address, deadline: state.succession.deadlineTs, noticeSec });
  }

  // ---- Settlement & treasury planning -------------------------------------------------

  // What is owed to peers in the connector's base asset. A negative balance — probe credit spent
  // on a fulfilled packet — is a debt to the connector, not an asset.
  liabilities() {
    const base = this.baseAsset();
    let sum = 0n;
    for (const p of Object.values(this.state.peers)) {
      if (this.peerAsset(p) !== base) continue;
      const b = toSigned(p.balance);
      sum += (b > 0n ? b : 0n) + toBig(p.held);
    }
    for (const po of Object.values(this.state.payouts)) {
      if (!po.bequest && (po.asset || base) === base) sum += toBig(po.amount);
    }
    return sum;
  }

  // Probe credit in use: every negative balance (in flight or spent), plus what left with
  // pruned peers. Computed once per round, then kept up with the packets this round accepts.
  creditUsed() {
    if (this._creditUsed === undefined) {
      let used = toBig(this.state.treasury.creditWrittenOff || '0');
      for (const p of Object.values(this.state.peers)) { const b = toSigned(p.balance); if (b < 0n) used -= b; }
      this._creditUsed = used;
    }
    return this._creditUsed;
  }

  prunePeers() {
    const { state, config } = this;
    if (this.lcl % PRUNE_EVERY_ROUNDS !== 0) return;
    const bound = new Set(Object.values(state.channels).map((c) => c.peer));
    for (const [pub, p] of Object.entries(state.peers)) {
      const idle = this.lcl - (p.lastSeenLcl || 0) > config.idlePeerRounds;
      const bal = toSigned(p.balance);
      const empty = bal <= 0n && toBig(p.held) === 0n && !p.pendingPayout && Object.keys(p.inflight).length === 0 && this.lpShares(p) === 0n;
      if (idle && empty && !bound.has(pub) && !p.cluster) {
        // A debt that leaves with its peer stays counted against the credit budget for good.
        if (bal < 0n) state.treasury.creditWrittenOff = str(toBig(state.treasury.creditWrittenOff || '0') - bal);
        delete state.peers[pub];
      }
    }
  }

  planRenewals() {
    const { state, config } = this;
    if (!state.leases) state.leases = {}; // state written before renewals existed
    const lease = state.treasury.lease;
    const nodes = lease && Array.isArray(lease.nodes) ? lease.nodes : [];
    // Bookkeeping for nodes that are gone (pruned, replaced) goes with them.
    const known = new Set(nodes.map((n) => n.id));
    for (const id of Object.keys(state.leases)) if (!known.has(id)) delete state.leases[id];
    if (!config.leaseExtendAheadMoments || !nodes.length) return;
    const succ = state.succession;
    if (succ && succ.phase === 'done') return; // the heir has everything: let the leases run out
    // The XAH is on its way or through: the EVR that is left is for the heir, not for hosting.
    if (succ && succ.phase === 'handing-over' && succ.bequest && (succ.bequest.xah.status === 'validated' || succ.bequest.xah.status === 'skipped')) return;
    const ahead = config.leaseExtendAheadMoments * (lease.momentMs || DEFAULT_MOMENT_MS);
    const due = nodes
      .filter((n) => typeof n.expiresAt === 'number' && !n.nomadPending && !n.maxReached && n.expiresAt - this.ts <= ahead)
      .sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : 1));
    for (const n of due) {
      const rec = state.leases[n.id] || { pending: null, attempts: 0, backoffUntilLcl: 0, lastLcl: 0, extendedLcl: 0, moments: 0, expiresAt: null };
      // A renewal whose result never came back: the round that submitted it died. Whether the
      // payment went out is unknown; count it as failed and try again after a backoff (a second
      // payment only buys the node more life, and the fact then underestimates it, which is safe).
      if (rec.pending && this.lcl - rec.lastLcl >= LEASE_PENDING_ROUNDS) {
        rec.pending = null; rec.attempts += 1; rec.backoffUntilLcl = this.lcl + leaseBackoff(rec.attempts);
        this.note(`lease: renewal of ${n.id.slice(0, 10)} planned at lcl ${rec.lastLcl} never reported back; retrying after ${rec.backoffUntilLcl - this.lcl} rounds`);
        state.leases[n.id] = rec;
      }
      if (rec.pending || rec.backoffUntilLcl > this.lcl) continue;
      // Just renewed, and the fact has not caught up with the ledger yet: not again — unless it
      // never catches up, in which case one more purchase beats a lapsed lease.
      if (rec.extendedLcl && rec.expiresAt === n.expiresAt && this.lcl - rec.extendedLcl < LEASE_FACT_LAG_ROUNDS) continue;
      if (this.intents.length >= MAX_INTENTS_PER_ROUND) return;
      // How much to buy: the configured amount, within the node's maximum life, and — when the
      // fact says what a moment costs — within the EVR on hand (never less than one moment).
      let moments = config.leaseExtendMoments;
      // Handing over: the EVR kept back is a few moments for every node, so no node takes more.
      if (succ && succ.phase === 'handing-over') moments = Math.min(moments, config.leaseExtendAheadMoments + 1);
      if (n.maxLife > 0 && n.life >= 0) moments = Math.min(moments, n.maxLife - n.life);
      if (n.leaseAmount > 0) {
        const evr = Number(state.treasury.evrBalance) - (Number(state.treasury.evrSpentSinceFact) || 0);
        if (Number.isFinite(evr)) moments = Math.min(moments, Math.floor(evr / n.leaseAmount + 1e-9));
      }
      if (moments < 1) { this.note(`lease: cannot afford a moment for ${n.id.slice(0, 10)} (EVR ${state.treasury.evrBalance})`); continue; }
      const intentId = nextId(state, 'x');
      rec.pending = intentId; rec.lastLcl = this.lcl; rec.moments = moments; rec.expiresAt = n.expiresAt;
      state.leases[n.id] = rec;
      this.note(`lease: renewing ${n.id.slice(0, 10)} by ${moments} moments (${Math.max(0, Math.round((n.expiresAt - this.ts) / 60000))} min left${rec.attempts ? `, attempt ${rec.attempts + 1}` : ''})`);
      this.intents.push({ id: intentId, kind: 'extend', node: n.id, moments });
      return; // one renewal per round: each is a multisign election of its own
    }
  }

  plan() {
    const { state, config } = this;
    this.prunePeers();
    if (!config.masterAddress && !config.xrplAddress) return;
    const master = config.masterAddress;
    const fee = config.baseFeeDrops;
    const succ = state.succession;
    const handingOver = !!(succ && succ.phase === 'handing-over');
    const winding = !!state.lastWill || handingOver;
    // Each intent is a multisign election over NPL and a ledger submission; a round that tries
    // to do dozens would hit HotPocket's execution limit and die with its submissions
    // unrecorded. Whatever does not fit is planned in the next round — the order is
    // deterministic, so every node defers the same ones.
    const room = () => this.intents.length < MAX_INTENTS_PER_ROUND;

    const ledger = state.treasury.ledgerIndex || 0;

    // 0. Keep the hosts paid. The lease fact lists every node with the time its hosting is paid
    //    until; the one closest to running out is renewed first, one per round, and a node whose
    //    host would not take the payment waits out a backoff of its own so the others get their
    //    turn. Nodes everpocket is still buying initial life for, and nodes at their maximum, are
    //    left to it. This comes before everything else: a cluster that dies can do nothing else.
    if (master) this.planRenewals();

    // 1. Redeem channels: on threshold, as soon as the owner starts closing them — and all of
    //    them, whatever the amount, while winding down (a claim not on the ledger dies with us).
    //    Closing channels first: their claims die with the settle delay, the others can wait.
    const channels = Object.entries(state.channels).sort(([a], [b]) => (a < b ? -1 : 1));
    const bareCloses = [];
    for (const closingFirst of [true, false]) {
      for (const [id, ch] of channels) {
        const chLedger = ch.ledger === 'xrpl' ? 'xrpl' : 'xahau';
        const chAccount = this.ledgerAccount(chLedger);
        if (!chAccount) continue;
        if (ch.redeemPending && this.lcl - (ch.redeemPending.lcl || this.lcl) > REDEEM_RETRY_ROUNDS) {
          this.note(`channel ${id}: redemption ${ch.redeemPending.intentId} never confirmed; retrying`);
          ch.redeemPending = null;
        }
        if (ch.redeemPending) continue;
        const unredeemed = toBig(ch.lastClaimAmount) - toBig(ch.ledgerBalance);
        const closing = !!ch.expiration;
        if (closing !== closingFirst) continue;
        if (unredeemed <= 0n) {
          // Nothing left to redeem but the owner wants out: close it for them right away (the
          // destination's tfClose is immediate) instead of making them wait out the settle delay.
          if (ch.closePending && this.lcl - (ch.closePending.lcl || this.lcl) > REDEEM_RETRY_ROUNDS) ch.closePending = null;
          if (closing && !ch.closePending) bareCloses.push([id, ch]);
          continue;
        }
        if (!closing && !winding && unredeemed < toBig(config.redeemThresholdDrops)) continue;
        if (!room()) continue;
        const intentId = nextId(state, 'r');
        const chLedgerIdx = chLedger === 'xrpl' ? (this.ledgerState('xrpl').ledgerIndex || ledger) : ledger;
        ch.redeemPending = { intentId, amount: ch.lastClaimAmount, hash: null, lcl: this.lcl, ledger: chLedgerIdx, ...(chLedger === 'xrpl' ? { ledgerName: 'xrpl' } : {}) };
        const tx = {
          TransactionType: 'PaymentChannelClaim', Account: chAccount, Channel: id,
          Balance: ch.lastClaimAmount, Amount: ch.lastClaimAmount,
          Signature: ch.lastClaimSig, PublicKey: ch.publicKey, Fee: fee, Memos: intentMemo(intentId),
        };
        // The owner asked to close: as the destination we can close it at once (tfClose), which
        // returns the unclaimed remainder to the owner without waiting out the settle delay.
        if (closing) tx.Flags = TF_CLOSE;
        this.intents.push({ id: intentId, kind: 'redeem', channel: id, ...(chLedger === 'xrpl' ? { ledger: 'xrpl' } : {}), tx });
      }
    }

    // 2. Pay peers out, but only from funds that are really on the ledger (Xahau XAH, XRPL XRP,
    //    or issued IOUs). Normally on the threshold or on request, to the registered address;
    //    while winding down, everyone with a known home, whatever the amount (above dust).
    const claimsOpen = Object.values(state.channels).some((ch) => ch.redeemPending || ch.closePending || toBig(ch.lastClaimAmount) > toBig(ch.ledgerBalance));
    const outChannelsOpen = Object.keys(state.outChannels || {}).length > 0;
    if (winding && !claimsOpen && !outChannelsOpen && !Object.values(state.payouts).some((po) => !po.bequest)) {
      let blocking = false; let deferred = 0;
      for (const [pub, p] of Object.entries(state.peers)) {
        if (p.pendingPayout || toBig(p.held) > 0n) { blocking = true; break; }
        if (toSigned(p.balance) < toBig(config.lastWillMinDrops)) continue;
        if (!(handingOver || p.payoutAddress || payoutHome(state, pub))) continue;
        if ((p.payoutBackoffUntilLcl || 0) > this.lcl) deferred += 1; else { blocking = true; break; }
      }
      if (!blocking) this.cashOutProviders(deferred);
    }
    const reserve = this.reserveFloor(winding);
    const availNative = {
      xahau: master ? this.availableForLedgerNative('xahau', winding) : 0n,
      xrpl: config.xrplAddress ? this.availableForLedgerNative('xrpl', winding) : 0n,
    };
    const availIou = {};
    const getAvailIou = (assetId) => {
      if (availIou[assetId] === undefined) availIou[assetId] = this.availableForIou(assetId);
      return availIou[assetId];
    };
    const key = state.thresholdKey || null;
    const channelStep = toBig(config.outChannelDrops);
    const claimsAllowed = key && channelStep > 0n;
    // A payout by claim is settled in the round that planned it, when its signature comes back
    // with the submissions. One still planned from an earlier round belongs to a round that died
    // in between — after handing the signature out, perhaps — so it is signed again for the same
    // cumulative total, which a claim makes harmless, for as long as its channel exists; only a
    // channel that is gone makes a refund right.
    for (const [id, po] of Object.entries(state.payouts)) {
      if (!po.channel || po.status !== 'planned' || po.lcl >= this.lcl) continue;
      const oc = state.outChannels[po.channel];
      if (!oc) { this.payoutFailed(id, po, 'channel is gone', null, { countsAsFailure: false }); continue; }
      if (key && oc.publicKey === key.pub) { po.lcl = this.lcl; this.intents.push({ id, kind: 'claim', peer: po.peer, channel: po.channel, amount: po.claimTotal, keyFact: key }); }
    }
    const openOutChannels = Object.keys(state.outChannels || {}).length + Object.values(state.peers).filter((p) => p.outChannelPending).length;
    let outChannelsLeft = config.maxOutChannels - openOutChannels;
    const peers = Object.keys(state.peers).sort(); // deterministic order
    let unsettled = 0; // balances still to hand over (dust and deferred ones included)
    for (const pub of peers) {
      const p = state.peers[pub];
      const bal = toSigned(p.balance);
      if (handingOver && (bal >= toBig(config.lastWillMinDrops) || p.pendingPayout || toBig(p.held) > 0n)) unsettled += 1;
      if (!room()) continue;
      if (p.pendingPayout || (p.payoutBackoffUntilLcl || 0) > this.lcl) continue;
      const assetId = this.peerAsset(p);
      const spec = this.catalog()[assetId];
      if (!spec) continue;
      const payLedger = spec.ledger;
      const payAccount = this.ledgerAccount(payLedger);
      if (!payAccount) continue;
      const payLedgerIdx = payLedger === 'xrpl' ? (this.ledgerState('xrpl').ledgerIndex || ledger) : ledger;
      let home = p.payoutAddress ? { address: p.payoutAddress, tag: p.payoutTag } : null;
      let inherit = false;
      const asked = !!(p.withdrawRequested && home);
      if (handingOver && spec.ledger === 'xahau' && spec.kind === 'native') {
        if (bal < toBig(config.lastWillMinDrops)) continue;
        const own = asked ? home
          : succ.reason === 'last will' ? (home || payoutHome(state, pub))
            : (p.inheritFailures || 0) >= INHERIT_FALLBACK_FAILURES ? (home || payoutHome(state, pub)) : null;
        if (own) home = own; else {
          // Forced by the last will, a homeless peer was just told to name an address: give it time.
          if (succ.reason === 'last will' && this.lcl - (succ.sinceLcl || 0) < LAST_WILL_HEIR_GRACE_ROUNDS) continue;
          home = { address: succ.to.address, tag: null }; inherit = true;
        }
      } else if (winding) {
        home = home || payoutHome(state, pub);
        if (!home || bal < toBig(config.lastWillMinDrops)) continue;
      } else if (p.cluster) {
        // A neighbour's balance here is its float for its packets: paid out only when it asks
        // (which it does while winding down), and never for less than a transaction is worth.
        if (!home || !p.withdrawRequested || bal < toBig(config.lastWillMinDrops)) continue;
      } else {
        const due = bal >= toBig(spec.payoutThreshold) || (p.withdrawRequested && bal >= toBig(spec.minPayout));
        if (!home || !due) continue;
      }
      const tag = home.tag !== null && home.tag !== undefined ? home.tag : null;
      const assetTag = assetId !== this.baseAsset() ? { asset: assetId } : {};
      const ledgerTag = payLedger === 'xrpl' ? { ledger: 'xrpl' } : {};
      // By claim, for a peer that asked (native assets only: XAH on Xahau, XRP on XRPL).
      if (spec.kind === 'native' && claimsAllowed && p.channelPayouts && !inherit && (p.outChannelBackoffUntilLcl || 0) <= this.lcl) {
        const oc = p.outChannel ? state.outChannels[p.outChannel] : null;
        const current = oc && (oc.ledger || 'xahau') === payLedger && oc.publicKey === key.pub && oc.destination === home.address && (oc.tag === null || oc.tag === undefined ? tag === null : oc.tag === tag);
        if (current) {
          const usable = !oc.expiration || oc.expiration - this.ts > OUT_CHANNEL_CLAIM_MARGIN_MS;
          const unclaimed = toBig(oc.amount) - toBig(oc.claimed);
          if (usable && unclaimed >= bal) {
            const intentId = nextId(state, 'k');
            const total = str(toBig(oc.claimed) + bal);
            p.balance = '0'; p.withdrawRequested = false; p.pendingPayout = intentId;
            state.payouts[intentId] = { peer: pub, amount: str(bal), ...assetTag, ...ledgerTag, destination: home.address, tag, status: 'planned', txHash: null, lcl: this.lcl, plannedLedger: payLedgerIdx, lastWill: winding, inherit: false, withdraw: asked, channel: oc.id, claimTotal: total };
            this.intents.push({ id: intentId, kind: 'claim', peer: pub, channel: oc.id, amount: total, keyFact: key });
            continue;
          }
          if (usable && oc.fundPending) {
            if (payLedgerIdx - (oc.fundPending.ledger || 0) <= OUT_CHANNEL_LOST_LEDGERS) continue; // the top-up should show in the fact soon
            this.note(`out channel ${oc.id}: top-up ${oc.fundPending.intentId} never landed`);
            oc.fundPending = null; oc.fundFailures = (oc.fundFailures || 0) + 1;
          } else if (usable && !oc.closePending && (oc.fundFailures || 0) < OUT_CHANNEL_MAX_FAILURES && room()) {
            // Not enough unclaimed for this payout: top the channel up by at least the shortfall.
            let topUp = channelStep; if (bal - unclaimed > topUp) topUp = bal - unclaimed;
            if (availNative[payLedger] >= topUp + this.txFee()) {
              const intentId = nextId(state, 'f');
              oc.fundPending = { intentId, amount: str(topUp), target: str(toBig(oc.amount) + topUp), lcl: this.lcl, ledger: payLedgerIdx, hash: null };
              availNative[payLedger] -= topUp;
              this.intents.push({ id: intentId, kind: 'fundChannel', channel: oc.id, ...ledgerTag, tx: { TransactionType: 'PaymentChannelFund', Account: payAccount, Channel: oc.id, Amount: str(topUp), Fee: fee, Memos: intentMemo(intentId) } });
              continue;
            }
          }
          // a top-up that failed, or no room for one: a Payment this time, below
        } else {
          if (p.outChannelPending) {
            if (payLedgerIdx - (p.outChannelPending.ledger || 0) <= OUT_CHANNEL_LOST_LEDGERS) continue; // the channel should show in the fact soon
            p.outChannelPending = null;
            p.outChannelFailures = (p.outChannelFailures || 0) + 1;
            p.outChannelBackoffUntilLcl = this.lcl + payoutBackoff(p.outChannelFailures);
            if (p.outChannelFailures >= OUT_CHANNEL_MAX_FAILURES) { p.channelPayouts = false; this.note(`out channel for ${pub.slice(0, 10)}: ${p.outChannelFailures} openings never appeared; back to Payments`); this.out(pub, { t: 'payout', status: 'channel_refused', reason: 'a channel to your address could not be opened', failures: p.outChannelFailures }); }
            else this.note(`out channel for ${pub.slice(0, 10)} never appeared; a Payment this time, another try in ${p.outChannelBackoffUntilLcl - this.lcl} rounds`);
          } else if (outChannelsLeft > 0) {
            let open = channelStep; if (bal > open) open = bal;
            if (room() && availNative[payLedger] >= open + this.txFee() + OUT_CHANNEL_OWNER_RESERVE_DROPS) {
              const intentId = nextId(state, 'n');
              const settle = config.lastWillSec > 0 ? Math.min(config.outChannelSettleDelaySec, Math.floor((config.lastWillSec * 2) / 3)) : config.outChannelSettleDelaySec;
              p.outChannelPending = { intentId, destination: home.address, tag, amount: str(open), lcl: this.lcl, ledger: payLedgerIdx, ...ledgerTag, hash: null };
              availNative[payLedger] -= open; outChannelsLeft -= 1;
              const tx = { TransactionType: 'PaymentChannelCreate', Account: payAccount, Destination: home.address, Amount: str(open), SettleDelay: settle, PublicKey: key.pub, Fee: fee, Memos: intentMemo(intentId) };
              if (tag !== null) tx.DestinationTag = tag;
              this.intents.push({ id: intentId, kind: 'openChannel', peer: pub, ...ledgerTag, tx });
              continue;
            }
          }
          // no room for a channel: a Payment, below
        }
      }
      if (spec.kind === 'iou') {
        const iouAvail = getAvailIou(assetId);
        if (bal > iouAvail || availNative[payLedger] < this.txFee()) {
          this.note(`IOU payout (${assetId}) to ${pub} deferred: insufficient ${assetId} balance or ${payLedger} fee reserve`);
          continue;
        }
        const intentId = nextId(state, 'p');
        const txAmount = { currency: xrplCurrencyCode(spec.currency || spec.code), issuer: spec.issuer, value: unitsToIouValue(bal, spec.scale) };
        p.balance = '0';
        p.withdrawRequested = false;
        p.pendingPayout = intentId;
        state.payouts[intentId] = { peer: pub, amount: str(bal), txAmount, asset: assetId, ...ledgerTag, destination: home.address, tag, status: 'planned', txHash: null, lcl: this.lcl, plannedLedger: payLedgerIdx, lastWill: winding, inherit: false, withdraw: asked };
        availIou[assetId] -= bal;
        availNative[payLedger] -= this.txFee();
        const tx = { TransactionType: 'Payment', Account: payAccount, Destination: home.address, Amount: txAmount, Fee: fee, Memos: intentMemo(intentId) };
        if (tag !== null) tx.DestinationTag = tag;
        this.intents.push({ id: intentId, kind: 'payout', peer: pub, ...ledgerTag, tx });
        continue;
      }
      let pay = bal;
      if (bal > availNative[payLedger]) {
        // A late arrival after the hand-over: the account sits at its floor, so the fee has to
        // come out of the money itself — the peer keeps the difference as dust.
        if (payLedger === 'xahau' && handingOver && succ.reentries > 0 && availNative.xahau >= toBig(config.lastWillMinDrops) && bal - availNative.xahau <= this.txFee()) pay = availNative.xahau;
        else { this.note(`payout to ${pub} deferred: waiting for redemptions`); continue; }
      }
      const intentId = nextId(state, 'p');
      p.balance = str(bal - pay);
      p.withdrawRequested = false;
      p.pendingPayout = intentId;
      state.payouts[intentId] = { peer: pub, amount: str(pay), ...assetTag, ...ledgerTag, destination: home.address, tag, status: 'planned', txHash: null, lcl: this.lcl, plannedLedger: payLedgerIdx, lastWill: winding, inherit, withdraw: asked };
      availNative[payLedger] -= pay;
      const tx = { TransactionType: 'Payment', Account: payAccount, Destination: home.address, Amount: str(pay), Fee: fee, Memos: inherit ? inheritMemo(intentId, pub) : intentMemo(intentId) };
      if (tag !== null) tx.DestinationTag = tag;
      this.intents.push({ id: intentId, kind: 'payout', peer: pub, ...ledgerTag, tx });
    }

    //    The bequest: once every peer is settled and every claim redeemed, the treasury follows —
    //    the EVR first, less a few moments of every node's hosting so the cluster outlives the
    //    XAH's journey; then the XAH, down to the ledger's own reserve less the real fee; then
    //    the EVR that was held back. Then the hand-over is done and nothing more is renewed.
    if (master && handingOver && unsettled === 0 && !claimsOpen && !outChannelsOpen && !Object.values(state.payouts).some((po) => !po.bequest)) {
      const record = () => ({ status: 'pending', attempts: 0, backoffUntilLcl: 0, hash: null });
      if (!succ.bequest) succ.bequest = { evr: record(), xah: record(), evr2: record() };
      const b = succ.bequest;
      if (!b.evr2) b.evr2 = record();
      const settled = (r) => r.status === 'validated' || r.status === 'skipped';
      const planned = (kind) => Object.values(state.payouts).some((po) => po.bequest === kind);
      const ready = (r, kind) => !settled(r) && !planned(kind) && (r.backoffUntilLcl || 0) <= this.lcl && room();
      const lease = state.treasury.lease;
      const evrOnHand = () => Number(state.treasury.evrBalance) - (Number(state.treasury.evrSpentSinceFact) || 0);
      const bequeath = (kind, r, amount) => {
        const intentId = nextId(state, 'b');
        state.payouts[intentId] = { peer: null, bequest: kind, amount, destination: succ.to.address, tag: null, status: 'planned', txHash: null, lcl: this.lcl, plannedLedger: ledger, lastWill: false, inherit: false };
        r.status = 'planned';
        this.intents.push({ id: intentId, kind: 'bequest', tx: { TransactionType: 'Payment', Account: master, Destination: succ.to.address, Amount: amount, Fee: fee, Memos: bequestMemo(intentId) } });
      };
      const evrAmount = (x) => ({ currency: 'EVR', issuer: config.evrIssuer, value: (Math.floor(x * 1e6) / 1e6).toFixed(6).replace(/\.?0+$/, '') });
      // EVR is handed over to the millionth, rounded down (a value the ledger takes without
      // complaint). An heir that cannot receive it (no trust line) does not hold the XAH up for
      // ever: after a few rejections the EVR stays.
      for (const kind of ['evr', 'evr2']) {
        const r = b[kind];
        if (r.status === 'failed' && r.attempts >= BEQUEST_EVR_ATTEMPTS) { r.status = 'skipped'; this.note(`succession: leaving the EVR behind after ${r.attempts} rejected bequests (${r.lastError})`); }
      }
      const renewing = this.intents.some((i) => i.kind === 'extend'); // spends EVR this very round: no EVR bequest beside it
      if (ready(b.evr, 'evr') && !renewing) {
        // Keep enough for every node to be renewed by the moments the renewals look ahead, plus one.
        const keep = ((lease && lease.nodes) || []).reduce((sum, n) => sum + (n.leaseAmount > 0 ? n.leaseAmount * (config.leaseExtendAheadMoments + 1) : 0), 0);
        const evr = Math.floor((evrOnHand() - keep) * 1e6) / 1e6;
        if (!(evr > 0)) b.evr.status = 'skipped'; else bequeath('evr', b.evr, evrAmount(evr));
      }
      if (settled(b.evr) && ready(b.xah, 'xah')) {
        // Down to the ledger reserve less the real multisig fee; should the ledger still say no
        // (a reserve higher than known), a little less each time rather than the same for ever.
        // (and the fee of the EVR that follows, when there is any, so the account ends exactly
        // at its reserve)
        const evrFollows = evrOnHand() > 0 && !settled(b.evr2);
        // After a hand-over the ledger may have kept more than the reserve known here; what it
        // kept is the floor for anything that arrives later.
        let floor = reserve;
        if (succ.reentries > 0 && succ.settledBalance && toBig(succ.settledBalance) > floor) floor = toBig(succ.settledBalance);
        const amount = toBig(state.treasury.masterBalance) - floor - this.txFee() * (evrFollows ? 2n : 1n) - BigInt(b.xah.attempts || 0) * BEQUEST_SHRINK_DROPS;
        if (amount < toBig(config.lastWillMinDrops)) b.xah.status = 'skipped'; else bequeath('xah', b.xah, str(amount));
      }
      if (settled(b.evr) && settled(b.xah) && ready(b.evr2, 'evr2') && !renewing) {
        // The XAH is through: the EVR that was held back goes too. Nothing is renewed after this.
        const evr = Math.floor(evrOnHand() * 1e6) / 1e6;
        if (!(evr > 0)) b.evr2.status = 'skipped'; else bequeath('evr2', b.evr2, evrAmount(evr));
      }
      if (settled(b.evr) && settled(b.xah) && settled(b.evr2)) {
        succ.phase = 'done'; succ.doneLcl = this.lcl; succ.doneTs = this.ts; succ.settledBalance = null; succ.doneLedger = state.treasury.ledgerIndex || 0;
        state.lastWill = null; // nothing left to wind down
        this.note(`succession: done; everything is with ${succ.to.address}, the leases will not be renewed`);
        this.broadcastSuccessor();
      }
    }

    // 3. Channels with nothing left to redeem whose owners want out: close them (immediate for
    //    the destination). Last among the channel work: nothing is at stake but the owner's wait.
    for (const [id, ch] of bareCloses) {
      if (!room()) break;
      const chLedger = ch.ledger === 'xrpl' ? 'xrpl' : 'xahau';
      const chAccount = this.ledgerAccount(chLedger);
      if (!chAccount) continue;
      const chLedgerIdx = chLedger === 'xrpl' ? (this.ledgerState('xrpl').ledgerIndex || ledger) : ledger;
      const intentId = nextId(state, 'c');
      ch.closePending = { intentId, hash: null, lcl: this.lcl, ledger: chLedgerIdx };
      this.intents.push({ id: intentId, kind: 'close', channel: id, ...(chLedger === 'xrpl' ? { ledger: 'xrpl' } : {}), tx: { TransactionType: 'PaymentChannelClaim', Account: chAccount, Channel: id, Flags: TF_CLOSE, Fee: fee, Memos: intentMemo(intentId) } });
    }

    // 3a. Neighbours we route to: a channel to a neighbour's account (on Xahau or XRPL) when a
    //     packet wanted one, a top-up when one wanted more — our float there, capped in number.
    if (claimsAllowed && !winding) this.planNeighbourChannels(room, availNative, outChannelsLeft);
    // 3b. Channels of ours: close the ones nobody's, the idle ones, and all of them at the end —
    //     a close from the source sets the expiry a settle delay out (the peer's window to redeem
    //     what it holds), and the same transaction after the expiry brings the remainder home; a
    //     channel with nothing left to claim closes at once.
    this.planOutChannelCloses(winding, room);
    // 3c. Peering: heartbeats, the sign intents for the messages waiting, our own Domain.
    if (master) availNative.xahau -= this.planPeering(room, availNative.xahau, winding);

    // 4. Treasury: keep enough EVR to pay the hosts, bought with earned XAH on the DEX.
    if (!master) return;
    const t = state.treasury;
    // An offer planned by a round that died before recording its submission: let it go after a while.
    if (t.offerPending && !t.offerPending.hash && this.lcl - (t.offerPending.lcl || this.lcl) > OFFER_BACKOFF_ROUNDS) t.offerPending = null;
    const offerAllowed = !t.offerPending && (t.offerBackoffUntilLcl || 0) <= this.lcl && room() && !(succ && succ.phase !== 'announced'); // no buying for a cluster that is handing over
    if (offerAllowed && Number(t.evrBalance) < Number(config.evrReserve)) {
      const equity = toBig(t.masterBalance) - toBig(config.reserveDrops) - this.liabilities();
      const spend = toBig(config.evrTopUpXahDrops);
      if (equity >= spend) {
        const intentId = nextId(state, 'o');
        t.offerPending = { intentId, hash: null, spend: str(spend), lcl: this.lcl, ledger };
        this.intents.push({
          id: intentId, kind: 'evr-topup',
          tx: {
            TransactionType: 'OfferCreate', Account: master, Fee: fee,
            TakerGets: str(spend), // we give XAH
            TakerPays: { currency: 'EVR', issuer: config.evrIssuer, value: String(config.evrTopUpMinEvr) },
            Flags: 0x00080000, // tfImmediateOrCancel: fill what the book has, never rest an order
            Memos: intentMemo(intentId),
          },
        });
      } else {
        this.note('EVR low but no free equity to buy more');
      }
    }
  }

  planNeighbourChannels(room, availNative, outChannelsLeft) {
    const { state, config } = this;
    const key = state.thresholdKey;
    const fee = config.baseFeeDrops;
    const step = toBig(config.outChannelDrops);
    let left = outChannelsLeft;
    const routing = Object.entries(state.neighbours || {}).filter(([, k]) => state.peers[k] && state.peers[k].cluster).sort(([a], [b]) => (a < b ? -1 : 1));
    let withChannel = routing.filter(([, k]) => this.channelTo(k) || state.peers[k].outChannelPending).length;
    for (const [account, k] of routing) {
      const p = state.peers[k]; const c = p.cluster;
      const link = this.neighbourLink(p);
      if (!link.sourceAccount || !link.destAccount) continue;
      const ledgerIdx = link.ledger === 'xrpl' ? (this.ledgerState('xrpl').ledgerIndex || state.treasury.ledgerIndex || 0) : (state.treasury.ledgerIndex || 0);
      const ledgerTag = link.ledger === 'xrpl' ? { ledger: 'xrpl' } : {};
      const oc = this.channelTo(k);
      if (!oc) {
        if (!c.wantChannel || this.lcl - c.wantChannel > ENTRY_MAX_ROUNDS || this.mismatched(c)) continue; // nobody asked lately, or nothing goes through it
        const qErr = this.quorumUntrustedReason();
        if (qErr) { this.note(`neighbour ${account}: skipping channel open (${qErr})`); continue; }
        if (p.outChannelPending) {
          if (ledgerIdx - (p.outChannelPending.ledger || 0) <= OUT_CHANNEL_LOST_LEDGERS) continue;
          p.outChannelPending = null; p.outChannelFailures = (p.outChannelFailures || 0) + 1;
          withChannel = Math.max(0, withChannel - 1);
          this.note(`neighbour ${account}: the channel to it never appeared (${p.outChannelFailures})`);
        }
        if (withChannel >= config.maxClusterPeers) {
          // Slots full: if an existing neighbour channel is idle with nothing in flight, evict
          // the idlest one so this slot frees up once its close lands (docs/peering.md).
          let victim = null;
          for (const [otherAcc, otherK] of routing) {
            if (otherAcc === account) continue;
            const otherPeer = state.peers[otherK];
            const otherOc = this.channelTo(otherK);
            if (!otherOc || otherOc.evict || otherOc.closePending) continue;
            if (toBig(otherPeer.cluster.at.held || '0') > 0n) continue;
            if (this.pageEntries(otherAcc).some((e) => e.req && e.m && e.m.t !== 'ack')) continue;
            const isIdle = this.lcl - (otherOc.lastClaimLcl || 0) > config.clusterPresenceRounds * 10 || !this.isPresent(otherK);
            if (!isIdle) continue;
            if (!victim || (otherOc.lastClaimLcl || 0) < (victim.oc.lastClaimLcl || 0)) victim = { acc: otherAcc, oc: otherOc };
          }
          if (victim) {
            victim.oc.evict = true;
            this.note(`neighbour ${account}: slots full (${config.maxClusterPeers}); evicting idle channel to ${victim.acc}`);
          } else {
            this.note(`neighbour ${account}: no channel — ${config.maxClusterPeers} neighbours already have one`);
            c.wantChannel = 0;
          }
          continue;
        }
        if (left <= 0 || !room() || (p.outChannelFailures || 0) >= OUT_CHANNEL_MAX_FAILURES * 3) continue;
        if (availNative[link.ledger] < step + this.txFee() + OUT_CHANNEL_OWNER_RESERVE_DROPS) continue;
        const intentId = nextId(state, 'n');
        const settle = config.neighbourChannelSettleDelaySec; // what the neighbour will accept claims on; the wind-down lead follows it
        p.outChannelPending = { intentId, destination: link.destAccount, tag: null, amount: str(step), lcl: this.lcl, ledger: ledgerIdx, ...ledgerTag, hash: null };
        availNative[link.ledger] -= step; left -= 1; withChannel += 1;
        this.intents.push({ id: intentId, kind: 'openChannel', peer: k, ...ledgerTag, tx: { TransactionType: 'PaymentChannelCreate', Account: link.sourceAccount, Destination: link.destAccount, Amount: str(step), SettleDelay: settle, PublicKey: key.pub, Fee: fee, Memos: intentMemo(intentId) } });
        continue;
      }
      if (c.wantFund && this.lcl - c.wantFund <= ENTRY_MAX_ROUNDS && !oc.fundPending && !oc.closePending && room() && availNative[link.ledger] >= step + this.txFee()) {
        const intentId = nextId(state, 'f');
        oc.fundPending = { intentId, amount: str(step), target: str(toBig(oc.amount) + step), lcl: this.lcl, ledger: ledgerIdx, hash: null };
        availNative[link.ledger] -= step; c.wantFund = 0;
        this.intents.push({ id: intentId, kind: 'fundChannel', channel: oc.id, ...ledgerTag, tx: { TransactionType: 'PaymentChannelFund', Account: link.sourceAccount, Channel: oc.id, Amount: str(step), Fee: fee, Memos: intentMemo(intentId) } });
      } else if (oc.fundPending && ledgerIdx - (oc.fundPending.ledger || 0) > OUT_CHANNEL_LOST_LEDGERS) { oc.fundPending = null; oc.fundFailures = (oc.fundFailures || 0) + 1; }
    }
  }

  planOutChannelCloses(winding, room) {
    const { state, config } = this;
    const fee = config.baseFeeDrops;
    for (const [id, oc] of Object.entries(state.outChannels || {}).sort(([a], [b]) => (a < b ? -1 : 1))) {
      const ocLedger = oc.ledger === 'xrpl' ? 'xrpl' : 'xahau';
      const ocAccount = this.ledgerAccount(ocLedger);
      if (!ocAccount) continue;
      const ledgerIdx = ocLedger === 'xrpl' ? (this.ledgerState('xrpl').ledgerIndex || state.treasury.ledgerIndex || 0) : (state.treasury.ledgerIndex || 0);
      if (oc.closePending && this.lcl - (oc.closePending.lcl || this.lcl) > REDEEM_RETRY_ROUNDS) { this.note(`out channel ${id}: close ${oc.closePending.intentId} never confirmed; retrying`); oc.closePending = null; }
      if (oc.closePending) continue;
      const p = oc.peer ? state.peers[oc.peer] : null;
      let orphan;
      if (!p || p.outChannel !== id || !(p.channelPayouts || p.cluster)) {
        orphan = true;
      } else if (p.cluster) {
        const link = this.neighbourLink(p);
        orphan = link.ledger !== ocLedger || link.destAccount !== oc.destination || oc.tag !== null;
      } else {
        const spec = this.peerAssetSpec(p);
        orphan = spec.kind !== 'native' || spec.ledger !== ocLedger || p.payoutAddress !== oc.destination || (p.payoutTag === undefined || p.payoutTag === null ? oc.tag !== null : p.payoutTag !== oc.tag);
      }
      const oldKey = !!(state.thresholdKey && oc.publicKey !== state.thresholdKey.pub); // a key nobody signs with any more: what is claimed stays redeemable until the expiry
      const idle = this.lcl - (oc.lastClaimLcl || 0) > config.outChannelIdleRounds; // on time alone: the peer is told, and has the settle delay to redeem
      const mismatch = !!(p && p.cluster && this.mismatched(p.cluster)); // a neighbour whose books disagree with ours: nothing more goes through it, and the float comes home
      const succeeded = !!(p && p.cluster && p.cluster.successor && (p.cluster.successor.phase === 'handing-over' || p.cluster.successor.phase === 'done'));
      const evicted = !!oc.evict;
      const expired = !!oc.expiration && oc.expiration <= this.ts;
      let why = null;
      if (expired) why = 'expired';
      else if (!oc.expiration && (orphan || oldKey || winding || idle || mismatch || succeeded || evicted)) why = orphan ? 'orphan' : oldKey ? 'key' : winding ? 'wind-down' : idle ? 'idle' : mismatch ? 'mismatch' : succeeded ? 'succeeded' : 'evicted';
      if (!why || !room()) continue;
      const intentId = nextId(state, 'x');
      oc.closePending = { intentId, lcl: this.lcl, ledger: ledgerIdx, hash: null, final: expired, why };
      if (why !== 'expired' && p && p.outChannel === id) this.out(oc.peer, { t: 'payout', status: 'channel_closing', ch: id, ...(ocLedger === 'xrpl' ? { ledger: 'xrpl' } : {}), why, unredeemed: str(toBig(oc.claimed) - toBig(oc.balance)), settleDelay: oc.settleDelay });
      this.intents.push({ id: intentId, kind: 'closeChannel', channel: id, ...(ocLedger === 'xrpl' ? { ledger: 'xrpl' } : {}), tx: { TransactionType: 'PaymentChannelClaim', Account: ocAccount, Channel: id, Flags: TF_CLOSE, Fee: fee, Memos: intentMemo(intentId) } });
    }
  }

  // Results of this round's multisig submissions (agreed by everpocket's own votes).
  applyIntentResults(results) {
    const { state } = this;
    for (const r of results || []) {
      const leaseNode = Object.keys(state.leases || {}).find((id) => state.leases[id].pending === r.id);
      if (leaseNode) {
        const rec = state.leases[leaseNode];
        rec.pending = null;
        if (r.ok) {
          rec.attempts = 0; rec.backoffUntilLcl = 0; rec.extendedLcl = this.lcl; rec.lastHash = r.hash || null;
          const node = ((state.treasury.lease && state.treasury.lease.nodes) || []).find((n) => n.id === leaseNode);
          if (node && node.leaseAmount > 0) state.treasury.evrSpentSinceFact = (Number(state.treasury.evrSpentSinceFact) || 0) + node.leaseAmount * rec.moments;
          this.note(`lease: ${leaseNode.slice(0, 10)} renewed by ${rec.moments} moments (${r.hash || 'no hash'})`);
        } else {
          rec.attempts += 1;
          rec.backoffUntilLcl = this.lcl + leaseBackoff(rec.attempts);
          this.note(`lease: ${leaseNode.slice(0, 10)} renewal failed (${String(r.error || r.resultCode || 'unknown').slice(0, 120)}); attempt ${rec.attempts}, next in ${rec.backoffUntilLcl - this.lcl} rounds`);
        }
        continue;
      }
      // A submission's result is advisory. A success names the hash the ledger is then watched
      // for; a failure proves nothing — the transaction may be queued, or landed through another
      // node while this one heard "failed" (it happened on mainnet: a redemption reported as
      // "not a valid submission" was validated seconds later, and the copy planned in its place
      // failed for a fee). So a payout reported failed stays planned, with no refund, until the
      // ledger has been asked: found by its memo, it is settled by its result; absent after its
      // window, it was never submitted and is refunded then. Redemptions and closes likewise
      // stay pending until the channel fact or the ledger says otherwise.
      const po = state.payouts[r.id];
      if (po && po.channel) {
        // A payout by claim: the signature is the payout. No ledger to ask; without one this
        // round, the money goes back and the next round asks again for the same total.
        const oc = state.outChannels[po.channel];
        const peer = state.peers[po.peer];
        if (r.ok && r.sig && oc) {
          if (toBig(po.claimTotal) > toBig(oc.claimed)) { oc.claimed = po.claimTotal; oc.lastClaimSig = r.sig; }
          oc.lastClaimLcl = this.lcl;
          if (peer) { peer.payoutFailures = 0; peer.payoutBackoffUntilLcl = 0; if (peer.pendingPayout === r.id) peer.pendingPayout = null; }
          delete state.payouts[r.id];
          this.out(po.peer, this.payoutMsg(po, { status: 'claim', ch: po.channel, total: po.claimTotal, sig: r.sig, publicKey: oc.publicKey }));
        } else if (!oc) this.payoutFailed(r.id, po, 'channel is gone', null, { countsAsFailure: false });
        else { po.reported = String(r.error || 'no signature this round').slice(0, 120); this.note(`payout ${r.id}: ${po.reported}; signed again next round`); }
        continue;
      }
      if (String(r.id).startsWith('m') || String(r.id).startsWith('h')) {
        // A signing in a neighbour's page here: an entry (and the claim riding in it), or the
        // head. Served only once signed; without the signature it waits for the next batch.
        let done = false;
        for (const mb of Object.values(state.mailboxes || {})) {
          const e = mb.entries.find((x) => x.id === r.id);
          if (e) {
            done = true;
            if (r.ok && r.sigs && r.sigs.env && (!e.claim || e.csig || r.sigs.claim)) {
              e.sig = String(r.sigs.env).toUpperCase();
              if (e.claim && r.sigs.claim) e.csig = String(r.sigs.claim).toUpperCase();
            }
          }
          if (mb.headPending && mb.headPending.id === r.id) {
            done = true;
            if (r.ok && r.sigs && r.sigs.env) mb.head = { ...mb.headPending.head, sig: String(r.sigs.env).toUpperCase(), lcl: mb.headPending.lcl };
            mb.headPending = null;
          }
        }
        if (done) continue;
      }
      const t0 = state.treasury;
      if (t0.domainPending && t0.domainPending.intentId === r.id) {
        if (r.ok && r.hash) t0.domainPending.hash = r.hash;
        else { t0.domainPending.reported = String(r.error || r.resultCode || 'unknown').slice(0, 120); this.note(`domain ${r.id}: submission reported failed (${t0.domainPending.reported}); trying again in ${OFFER_BACKOFF_ROUNDS} rounds unless the ledger shows it`); }
        continue;
      }
      const pending = Object.values(state.peers).find((p) => p.outChannelPending && p.outChannelPending.intentId === r.id);
      if (pending) { if (r.ok && r.hash) pending.outChannelPending.hash = r.hash; else pending.outChannelPending.reported = String(r.error || r.resultCode || 'unknown').slice(0, 120); continue; }
      const funded = Object.values(state.outChannels || {}).find((oc) => oc.fundPending && oc.fundPending.intentId === r.id);
      if (funded) { if (r.ok && r.hash) funded.fundPending.hash = r.hash; else funded.fundPending.reported = String(r.error || r.resultCode || 'unknown').slice(0, 120); continue; }
      const closing = Object.values(state.outChannels || {}).find((oc) => oc.closePending && oc.closePending.intentId === r.id);
      if (closing) { if (r.ok && r.hash) closing.closePending.hash = r.hash; else closing.closePending.reported = String(r.error || r.resultCode || 'unknown').slice(0, 120); continue; }
      if (po) {
        if (r.ok && r.hash) {
          po.status = 'submitted'; po.txHash = r.hash;
          if (po.bequest) { const b = state.succession && state.succession.bequest && state.succession.bequest[po.bequest]; if (b) { b.status = 'submitted'; b.hash = r.hash; } }
          else this.out(po.peer, this.payoutMsg(po, { status: 'submitted', tx: r.hash }));
        } else {
          po.reported = String(r.error || r.resultCode || 'unknown').slice(0, 120);
          this.note(`payout ${r.id}: submission reported failed (${po.reported}); the ledger decides`);
        }
        continue;
      }
      for (const ch of Object.values(state.channels)) {
        if (ch.redeemPending && ch.redeemPending.intentId === r.id) {
          if (r.ok && r.hash) ch.redeemPending.hash = r.hash; else { ch.redeemPending.reported = String(r.error || r.resultCode || 'unknown').slice(0, 120); this.note(`redemption ${r.id}: submission reported failed (${ch.redeemPending.reported}); the ledger decides`); }
        }
        if (ch.closePending && ch.closePending.intentId === r.id) {
          if (r.ok && r.hash) ch.closePending.hash = r.hash; else { ch.closePending.reported = String(r.error || r.resultCode || 'unknown').slice(0, 120); this.note(`close ${r.id}: submission reported failed (${ch.closePending.reported}); the ledger decides`); }
        }
      }
      const t = state.treasury;
      if (t.offerPending && t.offerPending.intentId === r.id) {
        // An offer reported failed keeps its record: it ages out after OFFER_BACKOFF_ROUNDS —
        // the same wait a failure earns — so the report changes nothing on any node.
        if (r.ok && r.hash) t.offerPending.hash = r.hash;
      }
    }
  }
}

// Run one consensus round. Mutates `state` and returns { state, outputs, intents, log, ctx }.
// `input` = { timestamp, lclSeqNo, connected: Set<pubkey>, inputs: [{ peer, raw }], facts }
function processRound(state, config, input) {
  const rc = new RoundContext(state, config, input);
  state.rounds += 1;
  state.lastLcl = input.lclSeqNo;
  state.lastTs = input.timestamp;
  rc.applyFacts(input.facts);
  rc.windDown();
  rc.handOver();
  rc.sweepExpired();
  for (const { peer, raw } of input.inputs || []) rc.handleInput(peer, raw);
  rc.plan();
  return rc;
}

// Read-only request (HotPocket readonly mode): pure function of state, no mutation.
function handleReadRequest(state, config, peer, raw) {
  const parsed = codec.parseInput(raw);
  if (parsed.error) return { t: 'err', reason: parsed.error };
  const p = state.peers[peer];
  switch (parsed.msg.t) {
    case 'info':
      return {
        t: 'info',
        ilpAddress: peerAddress(config, peer), connectorAddress: clusterPrefix(config),
        assetCode: config.assetCode, assetScale: config.assetScale,
        feeBps: config.feeBps, feeFlat: config.feeFlat, maxPacketAmount: config.maxPacketAmount,
        minExpiryWindowMs: config.minExpiryWindowMs, maxHoldMs: config.maxHoldMs, masterAddress: config.masterAddress,
        xrplAddress: config.xrplAddress || null,
        assets: assetCatalog(config),
        rates: state.rates || {},
        ledgers: state.ledgers || null,
        assetFees: (state.treasury && state.treasury.assetFees) || {},
        redeemThresholdDrops: config.redeemThresholdDrops, payoutThresholdDrops: config.payoutThresholdDrops,
        minPayoutDrops: config.minPayoutDrops, rounds: state.rounds, stats: state.stats,
        lastWillSec: config.lastWillSec, winding: !!state.lastWill, lastWill: state.lastWill || null,
        lease: state.treasury.lease || null, leaseNote: state.treasury.leaseNote || null,
        quorum: state.treasury.quorum || null, minQuorum: config.minQuorum || null, enforceQuorumTrust: !!config.enforceQuorumTrust,
        enforceVerifiedHeir: requiresVerifiedHeir(config),
        unlFused: !!state.unlFused, unlFusedAtLcl: state.unlFusedAtLcl || null,
        leases: state.leases || {},
        stewardKey: config.stewardKey || null, successionNoticeSec: config.successionNoticeSec,
        successor: state.succession ? { ...state.succession.to, phase: state.succession.phase, deadline: state.succession.deadlineTs, announced: state.succession.announcedTs, bequest: state.succession.bequest || null, verified: state.succession.verified !== false, audit: state.succession.audit || null } : null,
        predecessorAddress: config.predecessorAddress || null,
        inherited: state.inheritance ? Object.keys(state.inheritance.credited || {}).length : 0,
        build: config.build || null,
        thresholdKey: state.thresholdKey ? { pub: state.thresholdKey.pub, epoch: state.thresholdKey.epoch, threshold: state.thresholdKey.threshold, nodes: state.thresholdKey.members.length } : null,
        outChannels: { count: Object.keys(state.outChannels || {}).length, unclaimed: str(new RoundContext(state, config, { timestamp: 0, lclSeqNo: 0 }).outChannelRemainder()), step: config.outChannelDrops, settleDelaySec: config.outChannelSettleDelaySec },
        peering: {
          domain: state.ownDomain || null, endpoints: state.endpoints || null,
          neighbours: Object.entries(state.neighbours || {}).filter(([, k]) => state.peers[k] && state.peers[k].cluster).map(([account, k]) => {
            const p = state.peers[k]; const c = p.cluster; const oc = p.outChannel && state.outChannels[p.outChannel];
            const refLcl = state.lastLcl || state.rounds;
            const rc = new RoundContext(state, config, { timestamp: state.lastTs || 0, lclSeqNo: refLcl });
            const at = c.at || {};
            return {
              account, key: k, endpoints: c.endpoints, present: rc.isPresent(k), theirBalanceHere: p.balance,
              // Ours there, by our book: usable now (acknowledged claims and those on their way,
              // less what is in flight), in flight, earned by it, signed for, paid back, and
              // what it holds of ours unearned — which the cap is on.
              oursThere: { balance: sstr(rc.usableAt(p)), held: at.held || '0', spent: at.spent || '0', claimed: at.claimed || '0', paidOut: at.paidOut || '0', verifiedPaidOut: at.verifiedPaidOut || '0', unearned: sstr(rc.unearnedAt(c)), writtenDown: at.writtenDown || '0' },
              channel: oc ? { id: oc.id, amount: oc.amount, claimed: oc.claimed, acked: (c.acked || {})[oc.id] || '0' } : null,
              reported: c.reported || null, mismatch: c.mismatch ? c.mismatch.reason : null,
              successor: c.successor || null,
              // Our page for it: what waits to be read, of which how much is not signed yet; the
              // round of the head its nodes read; how far we have taken its page.
              page: (() => { const mb = (state.mailboxes || {})[account]; return mb ? { entries: mb.entries.length, unsigned: mb.entries.filter((e) => !e.sig).length, headRound: mb.head ? mb.head.round : null, taken: c.inSeq || 0 } : null; })(),
            };
          }),
          routes: (() => {
            const refLcl = state.lastLcl || state.rounds;
            const rc = new RoundContext(state, config, { timestamp: state.lastTs || 0, lclSeqNo: refLcl });
            return rc.activeRoutes().map(({ target, nextHopAccount, hops, path, channels, funded }) => ({ target, nextHop: nextHopAccount, hops, path, channels, funded }));
          })(),
          caps: { maxClusterPeers: config.maxClusterPeers, maxRouteHops: config.maxRouteHops, neighbourBalanceCapDrops: config.neighbourBalanceCapDrops, clusterHopWindowMs: config.clusterHopWindowMs },
        },
        pool: (() => { const rc = new RoundContext(state, config, { timestamp: 0, lclSeqNo: 0 }); const pool = state.pool || { totalShares: '0', ownShares: '0' }; return { poolValue: sstr(rc.poolValue()), liquidValue: sstr(rc.liquidValue()), totalShares: pool.totalShares, ownShares: pool.ownShares, minDeposit: config.lpMinDepositDrops, cap: config.lpMaxPoolDrops }; })(),
        probeCredit: { perPeer: config.probeCreditDrops, total: config.probeCreditTotalDrops, used: str(new RoundContext(state, config, { timestamp: 0, lclSeqNo: 0 }).creditUsed()) },
      };
    case 'balance': {
      const cat = assetCatalog(config);
      const assetId = (p && p.asset && cat[p.asset]) ? p.asset : String(config.assetCode || 'XAH');
      const spec = cat[assetId] || cat[String(config.assetCode || 'XAH')];
      return {
        t: 'balance', balance: p ? p.balance : '0', held: p ? p.held : '0',
        asset: assetId, assetScale: spec.scale, ledger: spec.ledger,
        payoutAddress: p ? p.payoutAddress : null, pendingPayout: p && p.pendingPayout ? state.payouts[p.pendingPayout] : null,
        lastWillTo: payoutHome(state, peer),
        lpShares: p ? (p.lpShares || '0') : '0',
        inherited: Object.entries((state.inheritance && state.inheritance.credited) || {}).filter(([, c]) => c.peer === peer).map(([hash, c]) => ({ tx: hash, amt: c.amount })),
        channelPayouts: !!(p && p.channelPayouts),
        outChannel: (() => {
          const oc = p && p.outChannel && state.outChannels && state.outChannels[p.outChannel];
          if (!oc) return null;
          return { id: p.outChannel, ledger: oc.ledger || 'xahau', publicKey: oc.publicKey, amount: oc.amount, claimed: oc.claimed, redeemed: oc.balance, sig: oc.lastClaimSig, expiration: oc.expiration, settleDelay: oc.settleDelay };
        })(),
      };
    }
    case 'channels': {
      const mine = Object.entries(state.channels).filter(([, c]) => c.peer === peer || (!c.peer && c.owner === (p && p.payoutAddress)));
      return { t: 'channels', channels: mine.map(([id, c]) => ({ id, ...c })) };
    }
    case 'mailbox': {
      // A neighbour's nodes read the page we keep for it (docs/peering.md): everything we have
      // to say to it, how far we have read its page, and its money here as we see it. Public,
      // like a balance read: nothing in it moves money (a claim in it is ours to give).
      const account = parsed.msg.for;
      const key = (state.neighbours || {})[account];
      const n = key && state.peers[key] && state.peers[key].cluster ? state.peers[key] : null;
      const mb = (state.mailboxes || {})[account] || { seq: 0, entries: [], head: null };
      // Only what the key has signed is served: the head as of its signing, and the entries up
      // to the head's newest — a page of them from `after`; the reader asks again for the rest.
      const head = mb.head ? { round: mb.head.round, acked: mb.head.acked, seq: mb.head.seq, balance: mb.head.balance, held: mb.head.held, ...(mb.head.routes ? { routes: mb.head.routes } : {}), sig: mb.head.sig } : null;
      return {
        t: 'mailbox', for: account, head,
        entries: head ? mb.entries.filter((e) => e.sig && e.seq > parsed.msg.after && e.seq <= head.seq).slice(0, MAILBOX_READ_LIMIT).map((e) => (e.csig ? { seq: e.seq, m: e.m, sig: e.sig, csig: e.csig } : { seq: e.seq, m: e.m, sig: e.sig })) : [],
        known: !!n,
      };
    }
    case 'pool': {
      const rc = new RoundContext(state, config, { timestamp: 0, lclSeqNo: 0 });
      const pool = state.pool || { totalShares: '0', ownShares: '0', startedLcl: null };
      const V = rc.poolValue(); const S = toBig(pool.totalShares);
      const mine = p ? toBig(p.lpShares || '0') : 0n;
      const winding = !!state.lastWill || !!(state.succession && state.succession.phase !== 'announced');
      return {
        t: 'pool', poolValue: sstr(V), liquidValue: sstr(rc.liquidValue()), totalShares: pool.totalShares, ownShares: pool.ownShares, providerShares: str(S - toBig(pool.ownShares)),
        yourShares: str(mine), yourValue: str(S > 0n && V > 0n ? (mine * V) / S : 0n), sellableShares: str(p && !winding ? rc.sellableShares(p, V, S) : 0n),
        minDeposit: config.lpMinDepositDrops, cap: config.lpMaxPoolDrops, startedLcl: pool.startedLcl, open: !winding,
      };
    }
    default:
      return { t: 'err', reason: 'not a read request', ref: parsed.msg.t };
  }
}

module.exports = {
  DEFAULT_CONFIG, makeConfig, assetCatalog, initialState, processRound, handleReadRequest, peerAddress, clusterPrefix, clusterPeerKey, payoutHome,
  requiresVerifiedHeir, evaluateHeirAudit,
  intentMemo, intentIdFromMemos, inheritedPeerFromMemos, depositPeerFromMemos,
  MEMO_TYPE, INHERIT_MEMO_TYPE, BEQUEST_MEMO_TYPE, DEPOSIT_MEMO_TYPE, STATE_VERSION,
};
