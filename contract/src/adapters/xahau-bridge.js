'use strict';

// Production bridge: the cluster's agreed view of Xahau and its multisigned actions,
// built on everpocket-nodejs-contract (VoteContext / XrplContext / EvernodeContext /
// ClusterContext / NomadContext) exactly as Evernode's own examples wire them.
//
// Per round (only when there is ledger work to do, see `factsEvery`):
//   observe()  each node queries Xahau itself, the cluster votes on what it saw over NPL,
//              and the majority view becomes this round's facts for the deterministic core.
//   submit()   every intent is multisigned by the signer nodes and submitted; everpocket
//              already runs its own NPL elections so all nodes learn the same result.
//   afterRound() the Nomad context keeps the cluster's membership: prune dead nodes, grow back
//              to the target size — paid from the same multisig account. Lease renewal is NOT
//              left to it: everpocket renews one node per housekeeping round in cluster order
//              and retries a failing one until it succeeds, so one host that will not take the
//              payment starves every node behind it (that is how the second mainnet cluster
//              died). The core decides renewals from the lease fact instead — most urgent node
//              first, backoff per node — as "extend" intents that submit() carries out.
//
// The observation also carries the "lease" fact: until when each node's hosting is paid for,
// computed from everpocket's cluster.json (consensus state), the account's SignerList and
// Evernode's moment clock. The core's renewals and its last will (see connector.js) run on it.
//
// Peering (docs/peering.md) adds, in the same phases: the Domains of accounts the core asked
// about (other clusters' phone books), the pages our neighbours keep for us — read by each node
// from a different node of theirs, as HotPocket users, and voted in with the facts —, and the
// signing of our own pages for them under the cluster's key (submit). Nothing is carried to a
// neighbour: a HotPocket node drops a user's input when the user leaves before a ledger takes
// it, and a contract process lives for one round (the first cross-cluster pair proved it, 7
// September 2026). The one push is a hello — our account, for a neighbour that does not know
// us to read our Domain — for which the node stays as long as it can.
//
// Nothing here is deterministic on its own; that is why every observation goes through a
// vote before it is allowed to touch state, and why the core never calls this module.

const fs = require('fs');
const path = require('path');
const { bftQuorum, quorumMajority, reduceLedgerFacts, reducePeeringVotes, reduceRateVotes, digest } = require('./npl-vote');
const { ThresholdKey } = require('./threshold-key');
const claims = require('../core/claims');
const { signingData: claimSigningData } = claims;
const { intentIdFromMemos, inheritedPeerFromMemos, depositPeerFromMemos } = require('../core/connector');
const { iouValueToUnits, xrplCurrencyCode, decodeXrplCurrencyCode, RATE_SCALE } = require('../core/amounts');

const TIMEOUT_MS = 6000;
const DEFAULT_MOMENT_SEC = 3600;          // Evernode mainnet moment; the live value is cached from the registry
const EVERNODE_CACHE_FILE = 'everlink-evernode.json';
const LEDGER_FACT_CACHE_FILE = 'everlink-ledger-cache.json';
const DEFAULT_FACT_CACHE_MAX_AGE_MS = 15000;
// everpocket stamps a node's createdOnTimestamp minutes after the lease was actually bought (when
// the instance first answered); evdevkit stamps the operator's clock after the acquire response.
// The lease fact assumes the purchase was no longer ago than this before the stamp.
const LEASE_TIMESTAMP_SLACK_SEC = 900;
// A lease renewal is a full multisign election plus the tenant client's own ledger queries; the
// round waits this long for it before calling it failed (the core then backs off and retries).
const EXTEND_TIMEOUT_MS = 90000;
// A payout planned by a round that never recorded its submission is looked for on the ledger; it
// is given up as never submitted once this many ledgers have closed since the ledger the planning
// round had last observed (everpocket sets LastLedgerSequence 30-40 ledgers past submission, and
// that observation may have been a few rounds old). Same window for a submitted transaction that
// everpocket did not record and the ledger does not have. Generous on purpose: a late refund
// costs nothing, an early one pays twice.
// everpocket signs with LastLedgerSequence at most 40 ledgers past the one it saw, and the
// planned ledger is at most a few behind the network: nothing planned can land more than about
// 45 ledgers after it. 80 is that with margin, and short enough (some five minutes) that a
// submission which really never happened is refunded and retried inside a last will's window.
const LEDGERS_UNTIL_LOST = 80;
// Peering: a neighbour's node is given this long to answer a mailbox read or take a message;
// the whole neighbour phase of an observation this long, so that a neighbour that is down never
// costs the ledger's facts. Mainnet HotPocket user connections take a second or two.
const NEIGHBOUR_TIMEOUT_MS = 3000;   // a connection or a read to one node of a neighbour: a node that takes longer is skipped this round (the first mainnet pair stretched every round to the phase budget on one slow node)
const NEIGHBOUR_PHASE_MS = 4000;     // the whole neighbour phase: never more than a round's worth, whatever the neighbours do
const NEIGHBOUR_SKIP_ROUNDS = 10;    // a node of a neighbour's that failed is not tried again by this node for this many rounds (its siblings take the turn)
const ENDPOINTS_FILE = 'everlink-endpoints.json'; // per node, in its cache directory: which of the neighbours' nodes failed lately
const HELLO_STAY_MS = 9000;          // a hello is an input the neighbour's node takes only if we are still there when its ledger closes (some six seconds apart): the node stays this long for it, in the background of the round
const DOMAIN_CACHE_ROUNDS = 20;      // the core asks for an account's Domain at most this often (DOMAIN_ASK_ROUNDS there)
const NETWORK_IDS = { mainnet: 21337, testnet: 21338 };
// evernode-js-client fetches these from GitHub (https.get without a timeout) every time a
// context is initialised; a host without outbound HTTPS would hang the round. Same content as
// EvernodeXRPL/evernode-resources definitions/definitions.json.
const NETWORK_DEFINITIONS = {
  mainnet: { governorAddress: 'rBvKgF3jSZWdJcwSsmoJspoXLLDVLDp6jg', rippledServer: 'wss://xahau.network', stateIndexId: 'evernodeprod', networkID: 21337 },
  testnet: { governorAddress: 'rUZXZuqhjRP2ouHTmBncp2pmntt2WmNo9c', rippledServer: 'wss://hooks-testnet-v3.xrpl-labs.com', stateIndexId: 'evernodeindex', networkID: 21338 },
  devnet: { governorAddress: 'rwBigRmbdi4CwtdS9yV9f7YqaZbzVbnvrt', rippledServer: 'wss://hooks-testnet-v3.xrpl-labs.com', stateIndexId: 'evernodev3devindex', networkID: 21338 },
};
function useOfflineDefinitions() {
  try {
    const { Defaults } = require('evernode-js-client');
    if (Defaults.__everlinkOffline) return;
    const original = Defaults.useNetwork.bind(Defaults);
    Defaults.useNetwork = async (network) => { if (NETWORK_DEFINITIONS[network]) Defaults.set(NETWORK_DEFINITIONS[network]); else await original(network); };
    Defaults.__everlinkOffline = true;
  } catch (e) { /* tests inject a fake everpocket without evernode-js-client */ }
}
// everpocket ClusterMessageType values (models/cluster): messages from cluster nodes, not peers.
const CLUSTER_MESSAGE_TYPES = new Set(['maturity_ack', 'cluster_nodes']);

class XahauBridge {
  constructor({ masterAddress, network = 'mainnet', rippleServer = null, evrIssuer, factsEvery = 5, nomadEvery = 10, nomad = null, minQuorum = null, xrpl = null, assets = null, baseAsset = 'XAH', logger = () => {}, evp = null, cacheDir = null, keyDir = null, momentSec = DEFAULT_MOMENT_SEC, predecessorAddress = null, prefetchFacts = true, maxFactCacheAgeMs = DEFAULT_FACT_CACHE_MAX_AGE_MS }) {
    if (!masterAddress) throw new Error('masterAddress required');
    // `evp` can be injected (tests); by default the real everpocket library is used.
    this.evp = evp || require('everpocket-nodejs-contract');
    if (!evp) useOfflineDefinitions();
    this.nomadEvery = nomadEvery;
    this.master = masterAddress;
    this.network = network;
    this.rippleServer = rippleServer;
    this.evrIssuer = evrIssuer;
    this.predecessor = predecessorAddress || null; // the cluster this one inherits from (its hand-over payments credit peers)
    this.factsEvery = factsEvery;
    this.nomadOptions = nomad;
    this.minQuorum = Number.isInteger(minQuorum) && minQuorum >= 2 ? minQuorum : null;
    this.xrplConfig = xrpl && xrpl.enabled !== false && xrpl.masterAddress
      ? { enabled: true, network: xrpl.network || network, rippleServer: xrpl.rippleServer || null, masterAddress: xrpl.masterAddress }
      : null;
    this.assets = assets || null;
    this.baseAsset = String(baseAsset || 'XAH');
    this.log = logger;
    // Per-node, outside consensus state: where the Evernode moment clock read during the Nomad
    // phase is kept for the lease fact. Falls back to `momentSec` and no moment alignment.
    this.cacheDir = cacheDir;
    this.momentSec = momentSec;
    // The cluster's threshold key (threshold-key.js): its share lives in the same per-node
    // directory. Without one (a local run with no cache directory) the cluster has no key.
    // One holder per node key: a process serves one node, but the tests share a bridge.
    this.keyDir = keyDir || (cacheDir ? () => cacheDir : null);
    this._keys = new Map();
    this._rounds = new WeakMap(); // ctx -> per-execution everpocket contexts
    // Non-blocking background ledger fact cache (outside consensus /state): prefetched in
    // afterRound() for scheduled `factsEvery` rounds so observe() votes in <50ms instead of
    // blocking consensus on WAN WebSockets. Single-use per LCL, with transparent live fallback.
    this.prefetchFacts = prefetchFacts !== false;
    this.maxFactCacheAgeMs = Math.max(0, Number(maxFactCacheAgeMs) || DEFAULT_FACT_CACHE_MAX_AGE_MS);
    this._memFactCache = new Map(); // ctx.publicKey -> { master, forLcl, fetchedAtMs, facts }
  }

  _keyFor(ctx) {
    if (!this.keyDir) return null;
    if (!this._keys.has(ctx.publicKey)) this._keys.set(ctx.publicKey, new ThresholdKey({ dir: this.keyDir(ctx), quorum: this.minQuorum, log: this.log }));
    return this._keys.get(ctx.publicKey);
  }

  // An NPL election in the shape threshold-key.js wants: [{ sender: node public key, data }].
  // With `data` undefined the node only listens (everpocket's subscribe) and casts no vote.
  _voter(ctx) {
    const r = this._contexts(ctx);
    return async (name, data, { expected, timeoutMs }) => {
      const elector = new this.evp.AllVoteElector(expected, timeoutMs);
      const votes = data === undefined ? await r.voteContext.subscribe(name, elector) : await r.voteContext.vote(name, [data], elector);
      return votes.map((v) => ({ sender: v.sender.publicKey, data: v.data }));
    };
  }

  // Signatures under the cluster's key for the bridge's own use (channel claims, messages to
  // other clusters): { id: hex } for what a quorum signed this round.
  async signWithKey(ctx, state, messages) {
    const holder = this._keyFor(ctx);
    if (!holder || !state.thresholdKey) return {};
    return holder.sign(ctx, state.thresholdKey, messages, this._voter(ctx));
  }

  // everpocket contexts live for one contract execution; build them lazily per round.
  _contexts(ctx) {
    if (this._rounds.has(ctx)) return this._rounds.get(ctx);
    const evp = this.evp;
    const voteContext = new evp.VoteContext(ctx);
    const hpContext = new evp.HotPocketContext(ctx, { voteContext });
    if (!ctx.readonly) ctx.unl.onMessage((node, msg) => voteContext.feedUnlMessage(node, msg));
    const xrplOptions = { network: this.network };
    if (this.rippleServer) xrplOptions.rippleServer = this.rippleServer;
    const xrplContext = new evp.XrplContext(hpContext, this.master, null, xrplOptions);
    let evernodeContext = null; let clusterContext = null; let nomadContext = null;
    if (this.nomadOptions) {
      evernodeContext = new evp.EvernodeContext(xrplContext);
      clusterContext = new evp.ClusterContext(evernodeContext);
      nomadContext = new (this._nomadClass())(clusterContext, this.nomadOptions);
    }
    const round = { ctx, voteContext, hpContext, xrplContext, evernodeContext, clusterContext, nomadContext, xrplReady: false };
    this._rounds.set(ctx, round);
    return round;
  }

  async _xrpl(ctx) {
    const r = this._contexts(ctx);
    if (!r.xrplReady) { await r.xrplContext.init(); r.xrplReady = true; }
    return r.xrplContext;
  }

  async _xrplSecondary(ctx) {
    if (!this.xrplConfig) return null;
    const r = this._contexts(ctx);
    if (!r.xrplSecondaryContext) {
      const opts = { network: this.xrplConfig.network };
      if (this.xrplConfig.rippleServer) opts.rippleServer = this.xrplConfig.rippleServer;
      r.xrplSecondaryContext = new this.evp.XrplContext(r.hpContext, this.xrplConfig.masterAddress, null, opts);
    }
    if (!r.xrplSecondaryReady) {
      await r.xrplSecondaryContext.init();
      r.xrplSecondaryReady = true;
    }
    return r.xrplSecondaryContext;
  }

  _nonBaseAssets() {
    if (!this.assets || typeof this.assets !== 'object') return [];
    return Object.values(this.assets).filter((a) => a && a.id && a.id !== this.baseAsset);
  }

  // everpocket's Nomad with its lease renewal switched off: the core renews leases (see the
  // file comment). Prune and grow — dropping dead nodes, buying replacements — stay everpocket's,
  // with grow() filtered to preserve operator-domain and /24-subnet diversity across the quorum.
  _nomadClass() {
    if (!this._SelfRenewingNomad) {
      const Base = this.evp.NomadContext;
      const log = this.log;
      this._SelfRenewingNomad = class SelfRenewingNomad extends Base {
        async extend() { /* renewals are the core's "extend" intents */ }
        async grow() {
          if (typeof super.grow !== 'function') return;
          const opts = this.options;
          if (!opts || !Array.isArray(opts.preferredHosts) || !opts.preferredHosts.length) return super.grow();
          const orig = opts.preferredHosts;
          const meta = (opts.hostMetadata && typeof opts.hostMetadata === 'object') ? opts.hostMetadata : {};
          const existing = [
            ...((this.clusterContext && typeof this.clusterContext.getClusterNodes === 'function' ? this.clusterContext.getClusterNodes() : []) || []),
            ...((this.clusterContext && typeof this.clusterContext.getPendingNodes === 'function' ? this.clusterContext.getPendingNodes() : []) || []),
          ];
          const usedHosts = new Set();
          const usedDomains = new Set();
          const usedSubnets = new Set();
          for (const n of existing) {
            if (!n) continue;
            if (n.host) usedHosts.add(n.host);
            const m = (n.host && meta[n.host]) || {};
            const dom = operatorDomainOf(n.domain || m.domain);
            const sub = subnet24Of(n.ip || m.ip);
            if (dom) usedDomains.add(dom);
            if (sub) usedSubnets.add(sub);
          }
          const diverse = orig.filter((addr) => {
            if (usedHosts.has(addr)) return false;
            const m = meta[addr] || {};
            const dom = operatorDomainOf(m.domain);
            const sub = subnet24Of(m.ip);
            if (dom && usedDomains.has(dom)) return false;
            if (sub && usedSubnets.has(sub)) return false;
            return true;
          });
          if (!diverse.length && opts.strictDiversity) {
            log('nomad grow: skipped — no preferred host satisfies operator/subnet diversity');
            return;
          }
          const fallback = orig.filter((addr) => !usedHosts.has(addr));
          opts.preferredHosts = diverse.length ? diverse : (fallback.length ? fallback : orig);
          try {
            return await super.grow();
          } finally {
            opts.preferredHosts = orig;
          }
        }
      };
    }
    return this._SelfRenewingNomad;
  }

  _hasLedgerWork(state, lcl = 0) {
    return Object.keys(state.payouts).length > 0
      || !!state.treasury.domainPending
      || Object.values(state.channels).some((c) => c.redeemPending || c.closePending)
      || Object.values(state.outChannels || {}).some((c) => c.fundPending || c.closePending)
      || Object.values(state.peers).some((p) => p.outChannelPending)
      // a renewal in flight, or one just made whose new expiry the lease fact has yet to show
      || Object.values(state.leases || {}).some((l) => l && (l.pending || (l.extendedLcl && lcl - l.extendedLcl <= 2)))
      || !!state.treasury.offerPending
      || Object.keys(state.routeChannelsWanted || {}).length > 0
      || Object.keys(state.neighbourPayoutsWanted || {}).length > 0
      || !!state.heirWanted
      || this._nonBaseAssets().some((a) => !(state.rates && state.rates[a.id]))
      || !!(state.succession && state.succession.phase === 'handing-over'); // every round counts then
  }

  // Cluster-membership messages (new nodes announcing maturity) share the user channel
  // with peers; hand them to everpocket and keep them away from the connector core.
  async consumeInput(ctx, user, raw) {
    const r = this._contexts(ctx);
    if (!r.clusterContext) return false;
    let obj;
    try { obj = JSON.parse(raw.toString()); } catch (e) { return false; }
    if (!obj || !CLUSTER_MESSAGE_TYPES.has(obj.type)) return false;
    await r.clusterContext.init();
    await r.clusterContext.feedUserMessage(user, raw);
    return true;
  }

  // Read-request helper ({"t":"diag","ledger":true}): can this node reach the ledger through
  // everpocket's XrplContext, and how long does it take? Never used in consensus rounds.
  async probeLedger() {
    // Plain evernode-js-client XrplApi (no everpocket XrplContext: that one writes
    // transactions.json into the state directory, which read requests cannot do).
    const t0 = Date.now(); const out = {};
    let api = null;
    try {
      const evernode = require('evernode-js-client');
      await evernode.Defaults.useNetwork(this.network);
      api = new evernode.XrplApi(this.rippleServer || undefined, { autoReconnect: false });
      await api.connect(); out.connectMs = Date.now() - t0;
      const acc = new evernode.XrplAccount(this.master, null, { xrplApi: api });
      const info = await acc.getInfo(); out.balance = info && info.Balance; out.infoMs = Date.now() - t0;
      out.ledgerIndex = api.ledgerIndex;
      const signers = await acc.getAccountObjects({ type: 'signer_list' }); out.signerList = signers.length ? `${signers[0].SignerEntries.length} signers, quorum ${signers[0].SignerQuorum}` : 'none';
      out.totalMs = Date.now() - t0;
    } catch (e) { out.error = String(e && e.message ? e.message : e); out.failedAfterMs = Date.now() - t0; }
    try { if (api) await api.disconnect(); } catch (e) { /* ignore */ }
    return out;
  }

  // The round's facts: what the ledger says (every factsEvery rounds, or whenever something is
  // in flight there) and what the neighbours say (every round there are any) — observed and
  // voted apart, so that the ledger's facts agree by majority as they always did and a
  // neighbour's page, which differs from node to node (each reads a different node of it),
  // never keeps them from it. Each is agreed among the nodes by everpocket's vote.
  async observe(ctx, state, { stateDir = null } = {}) {
    const ledgerDue = ctx.lclSeqNo % this.factsEvery === 0 || this._hasLedgerWork(state, ctx.lclSeqNo);
    const peeringDue = Object.keys(state.neighbours || {}).length > 0 || Object.keys(state.domainWanted || {}).length > 0;
    if (!ledgerDue && !peeringDue) return null;
    const r = this._contexts(ctx);
    const mark = (t) => this.log(`observe lcl ${ctx.lclSeqNo}: ${t}`);
    const unlList = r.hpContext.getContractUnl() || [];
    const unlKeys = unlList.map((n) => (n && n.publicKey ? n.publicKey : String(n)));
    const unlCount = unlKeys.length;
    const agree = async (name, local, reducer = null) => {
      const votes = await r.voteContext.vote(`${name}-${ctx.lclSeqNo}`, [local], new this.evp.AllVoteElector(unlCount, TIMEOUT_MS));
      mark(`${name}: votes ${votes.length}/${unlCount}`);
      const mapped = votes.map((v) => ({ sender: v.sender && v.sender.publicKey ? v.sender.publicKey : v.sender, data: v.data }));
      return reducer ? reducer(mapped, unlCount, this.minQuorum, unlKeys) : quorumMajority(mapped, unlCount, this.minQuorum, unlKeys);
    };
    const ratesDue = ledgerDue && this._nonBaseAssets().length > 0;
    const observeLedgerWithFallback = async () => {
      const res = await this._observeLedger(ctx, state, stateDir, mark);
      let agreed = await agree('everlink-facts', res.facts, reduceLedgerFacts);
      if (!agreed && this.prefetchFacts) {
        mark('facts vote did not reach quorum; retrying live ledger snapshot');
        const liveFacts = res.fromCache ? await this._queryLedgerSnapshot(ctx, state, stateDir, mark) : res.facts;
        if (res.fromCache && res.thresholdKeyFact) liveFacts.thresholdKey = res.thresholdKeyFact;
        agreed = await agree('everlink-facts-live', liveFacts, reduceLedgerFacts);
      }
      return agreed;
    };
    const [ledger, peering, rates] = await Promise.all([
      ledgerDue ? observeLedgerWithFallback() : Promise.resolve(null),
      peeringDue ? this._observePeering(ctx, state, mark).then((local) => agree('everlink-peering', local, reducePeeringVotes)) : Promise.resolve(null),
      ratesDue ? this._observeRates(ctx, state, mark).then((local) => agree('everlink-rates', local, reduceRateVotes)) : Promise.resolve(null),
    ]);
    if (ledgerDue && !ledger) throw new Error('no facts agreed this round');
    const out = { ...(ledger || {}), ...(peering || {}) };
    if (rates && Object.keys(rates).length) out.rates = rates;
    return out;
  }

  // DEX FX rate quotes per non-base asset, voted via BFT lower-median (`reduceRateVotes`) so
  // minor tick jitter across honest nodes never breaks ledger-fact agreement and up to f lying
  // nodes cannot skew the exchange rate outside the honest band.
  async _observeRates(ctx, state, mark) {
    const local = {};
    const nonBase = this._nonBaseAssets();
    if (!nonBase.length) return local;
    let xahau = null; let xrplSec = null;
    try { xahau = await this._xrpl(ctx); } catch (e) { /* ignore */ }
    if (this.xrplConfig) { try { xrplSec = await this._xrplSecondary(ctx); } catch (e) { /* ignore */ } }
    for (const asset of nonBase) {
      const target = asset.ledger === 'xrpl' && xrplSec ? xrplSec : xahau;
      const fallback = xahau && target !== xahau ? xahau : null;
      let rate = null;
      for (const client of [target, fallback]) {
        if (!client || !client.xrplApi) continue;
        try {
          if (typeof client.xrplApi.getDexRate === 'function') {
            const q = await client.xrplApi.getDexRate(asset.id);
            if (q !== undefined && q !== null) { rate = String(q); break; }
          }
          if (asset.kind === 'iou' && typeof client.xrplApi.request === 'function') {
            const nativeCur = asset.ledger === 'xrpl' ? 'XRP' : 'XAH';
            const resp = await client.xrplApi.request({
              command: 'book_offers',
              taker_gets: { currency: xrplCurrencyCode(asset.currency || asset.code), issuer: asset.issuer },
              taker_pays: { currency: nativeCur },
              limit: 1,
            });
            const offer = resp && resp.offers && resp.offers[0];
            if (offer && offer.TakerGets && offer.TakerPays) {
              const getsUnits = iouValueToUnits(offer.TakerGets.value, 12);
              const paysDrops = BigInt(typeof offer.TakerPays === 'string' ? offer.TakerPays : '0');
              if (getsUnits > 0n && paysDrops > 0n) {
                // paysDrops / 1e6 whole native per (getsUnits / 1e12) whole IOU, scaled by RATE_SCALE (1e12).
                rate = ((paysDrops * 1_000_000n * RATE_SCALE) / getsUnits).toString(10);
                break;
              }
            }
          }
        } catch (e) { mark(`rate ${asset.id}: ${String(e && e.message ? e.message : e).slice(0, 100)}`); }
      }
      if (rate && /^[0-9]{1,30}$/.test(rate) && BigInt(rate) > 0n) local[asset.id] = rate;
    }
    return local;
  }

  // What the neighbours say, under its own budget: the Domains the core asked about, and every
  // neighbour's mailbox page for us — signed by its key, verified here before it is proposed.
  async _observePeering(ctx, state, mark) {
    const local = {};
    try {
      const xrplIfWanted = Object.keys(state.domainWanted || {}).length ? await this._xrpl(ctx) : null;
      const peering = await Promise.race([this._observeNeighbours(ctx, xrplIfWanted, state), new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), NEIGHBOUR_PHASE_MS))]);
      if (peering.timedOut) mark('neighbours: phase abandoned at its budget');
      else { if (peering.domains) local.domains = peering.domains; if (peering.mailboxes) local.mailboxes = peering.mailboxes; }
    } catch (e) { mark(`neighbours unavailable: ${String(e && e.message ? e.message : e).slice(0, 160)}`); }
    return local;
  }

  _factCacheDir(stateDir) {
    if (this.cacheDir) return this.cacheDir;
    return stateDir ? path.join(stateDir, '..') : null;
  }

  _canUsePrefetchedLedger(state) {
    if (!this.prefetchFacts || !state) return false;
    if (knownHashes(state).size > 0) return false;
    if (Object.keys(state.routeChannelsWanted || {}).length > 0) return false;
    if (Object.keys(state.neighbourPayoutsWanted || {}).length > 0) return false;
    if (state.heirWanted) return false;
    if (state.succession && state.succession.phase === 'handing-over') return false;
    return true;
  }

  _saveFactCache(ctx, stateDir, entry) {
    const pk = ctx && ctx.publicKey ? String(ctx.publicKey) : '__default__';
    this._memFactCache.set(pk, entry);
    const dir = this._factCacheDir(stateDir);
    if (!dir) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, LEDGER_FACT_CACHE_FILE);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(entry));
      fs.renameSync(tmp, file);
    } catch (e) { /* best-effort per-node cache outside /state */ }
  }

  _consumeFactCache(ctx, stateDir) {
    const pk = ctx && ctx.publicKey ? String(ctx.publicKey) : '__default__';
    let entry = null;
    if (this._memFactCache.has(pk)) {
      entry = this._memFactCache.get(pk);
      this._memFactCache.delete(pk);
    }
    const dir = this._factCacheDir(stateDir);
    if (dir) {
      const file = path.join(dir, LEDGER_FACT_CACHE_FILE);
      try {
        if (!entry && fs.existsSync(file)) entry = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (e) { /* ignore corrupt cache */ }
      try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (e) { /* ignore */ }
    }
    return entry;
  }

  async _observeLedger(ctx, state, stateDir, mark) {
    // Run FROST DKG / key-check FIRST (pure local NPL + CPU) before touching Xahau RPCs so all
    // globally distributed nodes enter everlink-key-${lcl} simultaneously with zero network stagger.
    let thresholdKeyFact = null;
    if (this.keyDir) {
      try {
        const tk = await this._keyFor(ctx).ensure(ctx, state, this._voter(ctx));
        if (tk) { thresholdKeyFact = tk; mark(`threshold key: epoch ${tk.epoch} ${tk.pub.slice(0, 14)}…`); }
      } catch (e) { mark(`threshold key unavailable: ${String(e && e.message ? e.message : e).slice(0, 160)}`); }
    }

    const cached = this.prefetchFacts ? this._consumeFactCache(ctx, stateDir) : null;
    if (
      cached && cached.master === this.master && cached.forLcl === ctx.lclSeqNo
      && cached.facts && typeof cached.facts === 'object'
      && (Date.now() - Number(cached.fetchedAtMs || 0)) <= this.maxFactCacheAgeMs
      && this._canUsePrefetchedLedger(state)
    ) {
      const local = { ...cached.facts };
      if (thresholdKeyFact) local.thresholdKey = thresholdKeyFact;
      mark(`using prefetched ledger snapshot (age ${Math.max(0, Date.now() - Number(cached.fetchedAtMs || 0))} ms)`);
      return { facts: local, fromCache: true, thresholdKeyFact };
    }

    const local = await this._queryLedgerSnapshot(ctx, state, stateDir, mark);
    // Attach the FROST threshold key generated/verified at the top of _observeLedger.
    if (thresholdKeyFact) local.thresholdKey = thresholdKeyFact;
    return { facts: local, fromCache: false, thresholdKeyFact };
  }

  async _queryLedgerSnapshot(ctx, state, stateDir, mark) {
    mark('xrpl init');
    const xrpl = await this._xrpl(ctx);
    const acc = xrpl.xrplAcc;
    mark('xrpl ready');

    // Run independent Xahau read RPCs concurrently so high-RTT hosts across continents finish in
    // one round-trip window instead of stacking 6 sequential WebSocket waits.
    const [leaseRes, reconciled, inheritedRes, info, serverInfo, objects, evrLines] = await Promise.all([
      Promise.resolve().then(() => this._leaseFact(ctx, xrpl, state, stateDir)).catch((e) => {
        mark(`lease fact unavailable: ${String(e && e.message ? e.message : e).slice(0, 160)}`);
        return { lease: null, clock: null, reason: 'unavailable', quorum: null }; // a constant note keeps the votes aligned
      }),
      Promise.resolve().then(() => this._reconcile(ctx, xrpl, state)).catch((e) => {
        mark(`reconciliation unavailable: ${String(e && e.message ? e.message : e).slice(0, 160)}`);
        return [];
      }),
      this.predecessor
        ? Promise.resolve().then(() => this._inherited(xrpl, state)).catch((e) => {
            mark(`inheritance scan unavailable: ${String(e && e.message ? e.message : e).slice(0, 160)}`);
            return { inherited: null, scannedTo: undefined };
          })
        : Promise.resolve({ inherited: null, scannedTo: undefined }),
      acc.getInfo(),
      Promise.resolve().then(() => (xrpl.xrplApi && typeof xrpl.xrplApi.getServerInfo === 'function' ? xrpl.xrplApi.getServerInfo() : null)).catch(() => null),
      acc.getAccountObjects({ type: 'payment_channel' }),
      this.evrIssuer ? Promise.resolve().then(() => acc.getTrustLines('EVR', this.evrIssuer)) : Promise.resolve([]),
    ]);

    const lease = leaseRes.lease;
    const clock = leaseRes.clock;
    const leaseNote = leaseRes.reason || null;
    const quorum = leaseRes.quorum || null;
    if (leaseNote && leaseNote !== 'unavailable') mark(`lease fact: ${leaseNote}`);

    const inherited = inheritedRes.inherited;
    const inheritedScannedTo = inheritedRes.scannedTo;
    if (inherited && inherited.length) mark(`inherited: ${inherited.length} payment(s) from ${this.predecessor}`);

    // The ledger's reserve for this account (base + owner count x increment): what the last will
    // and a hand-over must leave behind, which grows with every lease token and trust line.
    let accountReserve = null;
    const vl = serverInfo && serverInfo.info && serverInfo.info.validated_ledger;
    const base = vl && Number(vl.reserve_base_xrp); const inc = vl && Number(vl.reserve_inc_xrp);
    if (Number.isFinite(base) && Number.isFinite(inc) && Number.isFinite(Number(info.OwnerCount))) accountReserve = String(Math.round((base + inc * Number(info.OwnerCount)) * 1e6));

    // Every channel of the account: the ones paying in (destination) and ours paying out (source).
    const channels = (objects || [])
      .filter((o) => o.LedgerEntryType === 'PayChannel' && (o.Destination === this.master || o.Account === this.master))
      .map((o) => ({
        id: o.index, account: o.Account, destination: o.Destination, destinationTag: o.DestinationTag === undefined ? null : o.DestinationTag,
        publicKey: o.PublicKey, amount: o.Amount, balance: o.Balance || '0',
        settleDelay: o.SettleDelay, expiration: o.Expiration ? rippleToMs(o.Expiration) : null,
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const evrBalance = evrLines && evrLines.length ? String(evrLines[0].balance) : '0';
    const known = knownHashes(state);
    const validated = xrpl.getValidatedTransactions().filter((t) => known.has(t.hash));
    const pending = new Set(xrpl.getPendingTransactions().map((t) => t.hash));
    const validatedTxs = validated.filter((t) => t.resultCode === 'tesSUCCESS').map((t) => ({ hash: t.hash, resultCode: t.resultCode }));
    const failedTxs = validated.filter((t) => t.resultCode !== 'tesSUCCESS').map((t) => ({ hash: t.hash, resultCode: t.resultCode }));
    const ledgerNow = xrpl.xrplApi.ledgerIndex;
    for (const [h, rec] of known) {
      if (pending.has(h) || validated.find((t) => t.hash === h)) continue;
      // Known to us but not to everpocket's records: the round that submitted it died before
      // they were written. The ledger knows; ask it before calling anything failed.
      const info = await txOnLedger(xrpl, h);
      if (info && info.unknown) continue; // the query failed: neither validated nor gone; ask again next time
      if (info) { (info.resultCode === 'tesSUCCESS' ? validatedTxs : failedTxs).push({ hash: h, resultCode: info.resultCode }); continue; }
      // Not there: expired (LastLedgerSequence passed) — once enough ledgers have gone by that
      // it cannot still be on its way.
      const since = rec.ledger > 0 ? ledgerNow - rec.ledger : (ctx.lclSeqNo - rec.lcl);
      if (since > LEDGERS_UNTIL_LOST) failedTxs.push({ hash: h, resultCode: 'expired' });
    }
    validatedTxs.sort((a, b) => (a.hash < b.hash ? -1 : 1));
    failedTxs.sort((a, b) => (a.hash < b.hash ? -1 : 1));
    const local = {
      ledgerIndex: xrpl.xrplApi.ledgerIndex, masterBalance: String(info.Balance), evrBalance,
      channels, channelsComplete: true, validatedTxs, failedTxs, lease, leaseNote, clock, reconciled,
    };
    if (quorum) local.quorum = quorum;
    if (accountReserve !== null) local.accountReserve = accountReserve;
    // Peering: our own Domain and endpoints, for the core to publish and check (the neighbours
    // themselves are observed apart, under their own budget).
    local.ownDomain = info.Domain ? Buffer.from(String(info.Domain), 'hex').toString('utf8') : null;
    const endpoints = this._endpoints(stateDir);
    if (endpoints.length) local.endpoints = endpoints;
    if (inherited) { local.inherited = inherited; local.inheritedScannedTo = inheritedScannedTo; }
    // Multi-hop transit channels requested by the core: verified directly on the ledger (Xahau or
    // XRPL) so a neighbour's route announcement is believed only where real money is locked.
    const wantedRouteEntries = Object.entries(state.routeChannelsWanted || {}).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 32);
    let xrplSec = null;
    if (this.xrplConfig) {
      try { xrplSec = await this._xrplSecondary(ctx); } catch (e) { mark(`xrpl secondary unavailable: ${String(e && e.message ? e.message : e).slice(0, 120)}`); }
    }
    // Observe configured IOU trustlines and incoming everlink/deposit payments on Xahau (and XRPL).
    const allAssets = Object.values(this.assets || {});
    const xahauIous = allAssets.filter((a) => a && a.kind === 'iou' && a.ledger === 'xahau');
    const xrplIous = allAssets.filter((a) => a && a.kind === 'iou' && a.ledger === 'xrpl');
    const ious = {};
    const deposits = [];
    const depositsScannedTo = {};
    if (xahauIous.length) {
      ious.xahau = {};
      for (const a of xahauIous) {
        try {
          const lines = await acc.getTrustLines(xrplCurrencyCode(a.currency || a.code), a.issuer);
          const bal = lines && lines.length ? iouValueToUnits(lines[0].balance, a.scale).toString(10) : '0';
          ious.xahau[a.id] = bal;
        } catch (e) { /* keep omitted */ }
      }
      try {
        const dep = await this._deposits(xrpl, this.master, 'xahau', xahauIous, state);
        deposits.push(...dep.deposits);
        depositsScannedTo.xahau = dep.scannedTo;
      } catch (e) { /* ignore */ }
    }
    if (xrplSec) {
      try {
        const secAcc = xrplSec.xrplAcc;
        const secInfo = await secAcc.getInfo();
        let secReserve = null;
        try {
          const si = await xrplSec.xrplApi.getServerInfo();
          const vl = si && si.info && si.info.validated_ledger;
          const base = vl && Number(vl.reserve_base_xrp); const inc = vl && Number(vl.reserve_inc_xrp);
          if (Number.isFinite(base) && Number.isFinite(inc) && Number.isFinite(Number(secInfo.OwnerCount))) secReserve = String(Math.round((base + inc * Number(secInfo.OwnerCount)) * 1e6));
        } catch (e) { /* optional */ }
        local.xrpl = {
          ledgerIndex: xrplSec.xrplApi.ledgerIndex,
          masterBalance: String(secInfo.Balance),
          ...(secReserve !== null ? { accountReserve: secReserve } : {}),
        };
        const secObjs = (await secAcc.getAccountObjects({ type: 'payment_channel' })) || [];
        const secChannels = secObjs
          .filter((o) => o.LedgerEntryType === 'PayChannel' && (o.Destination === this.xrplConfig.masterAddress || o.Account === this.xrplConfig.masterAddress))
          .map((o) => ({
            id: o.index, ledger: 'xrpl', account: o.Account, destination: o.Destination, destinationTag: o.DestinationTag === undefined ? null : o.DestinationTag,
            publicKey: o.PublicKey, amount: o.Amount, balance: o.Balance || '0',
            settleDelay: o.SettleDelay, expiration: o.Expiration ? rippleToMs(o.Expiration) : null,
          }));
        local.channels = local.channels.concat(secChannels).sort((a, b) => (a.id < b.id ? -1 : 1));
        local.xrplChannelsComplete = true;
        // Merge XRPL validated/failed txs into the agreed sets.
        const secValidated = xrplSec.getValidatedTransactions().filter((t) => known.has(t.hash));
        for (const v of secValidated) {
          const targetArr = v.resultCode === 'tesSUCCESS' ? local.validatedTxs : local.failedTxs;
          if (!targetArr.find((x) => x.hash === v.hash)) targetArr.push({ hash: v.hash, resultCode: v.resultCode });
        }
        local.validatedTxs.sort((a, b) => (a.hash < b.hash ? -1 : 1));
        local.failedTxs.sort((a, b) => (a.hash < b.hash ? -1 : 1));
        if (xrplIous.length) {
          ious.xrpl = {};
          for (const a of xrplIous) {
            try {
              const lines = await secAcc.getTrustLines(xrplCurrencyCode(a.currency || a.code), a.issuer);
              const bal = lines && lines.length ? iouValueToUnits(lines[0].balance, a.scale).toString(10) : '0';
              ious.xrpl[a.id] = bal;
            } catch (e) { /* keep omitted */ }
          }
          try {
            const dep = await this._deposits(xrplSec, this.xrplConfig.masterAddress, 'xrpl', xrplIous, state);
            deposits.push(...dep.deposits);
            depositsScannedTo.xrpl = dep.scannedTo;
          } catch (e) { /* ignore */ }
        }
      } catch (e) { mark(`xrpl observation failed: ${String(e && e.message ? e.message : e).slice(0, 140)}`); }
    }
    if (Object.keys(ious).length) local.ious = ious;
    if (deposits.length) {
      deposits.sort((a, b) => (a.hash < b.hash ? -1 : 1));
      local.deposits = deposits;
    }
    if (Object.keys(depositsScannedTo).length) local.depositsScannedTo = depositsScannedTo;
    if (wantedRouteEntries.length) {
      const routeChannels = {};
      await Promise.all(wantedRouteEntries.map(async ([chId, req]) => {
        const chLedger = (req && typeof req === 'object' && req.ledger === 'xrpl') ? 'xrpl' : 'xahau';
        const client = chLedger === 'xrpl' ? xrplSec : xrpl;
        if (!client) return;
        const entry = await this._routeChannel(client, chId, chLedger);
        if (entry !== undefined) routeChannels[chId] = entry;
      }));
      if (Object.keys(routeChannels).length) {
        local.routeChannels = {};
        for (const k of Object.keys(routeChannels).sort()) local.routeChannels[k] = routeChannels[k];
      }
    }
    // Incoming payouts announced by neighbouring clusters: verified on-ledger before lowering cap exposure.
    const wantedPayouts = Object.entries(state.neighbourPayoutsWanted || {}).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, 20);
    if (wantedPayouts.length) {
      const neighbourPayouts = [];
      await Promise.all(wantedPayouts.map(async ([hash, req]) => {
        const res = await this._verifyNeighbourPayout(xrpl, hash, req, ledgerNow);
        if (res) neighbourPayouts.push(res);
      }));
      if (neighbourPayouts.length) {
        neighbourPayouts.sort((a, b) => (a.hash < b.hash ? -1 : 1));
        local.neighbourPayouts = neighbourPayouts;
      }
    }
    if (state.heirWanted) {
      try {
        const audit = await this._auditHeir(xrpl, state.heirWanted);
        if (audit) local.heirAudit = audit;
      } catch (e) { mark(`heir audit unavailable: ${String(e && e.message ? e.message : e).slice(0, 120)}`); }
    }
    mark(`queried: ledger ${local.ledgerIndex}, balance ${local.masterBalance}, ${channels.length} channels, hosting ${lease ? `${Math.round((lease.deadlineMs - ctx.timestamp) / 60000)} min for ${lease.quorum} of ${lease.signers}` : 'unknown'}; voting`);
    return local;
  }

  // Xahau transactions carry NetworkID (21337/21338); XRPL mainnet/testnet (networkID <= 1024)
  // forbid NetworkID (telNETWORK_ID_MAKES_TX_NON_CANONICAL). Multisigned txs have SigningPubKey "".
  _txEnvelope(tx, ledger = 'xahau') {
    const out = { ...tx, SigningPubKey: '' };
    if (ledger === 'xrpl') {
      delete out.NetworkID;
      return out;
    }
    let networkID = NETWORK_IDS[this.network];
    try { networkID = require('evernode-js-client').Defaults.values.networkID || networkID; } catch (e) { /* tests inject a fake everpocket */ }
    if (networkID && out.NetworkID === undefined) out.NetworkID = networkID;
    return out;
  }

  async submit(ctx, intents, { stateDir = null } = {}) {
    const results = [];
    // Payouts by claim, and messages to neighbours: one signing exchange under the cluster's key
    // for the round's batch. Run BEFORE connecting to Xahau so all global nodes enter FROST
    // signing simultaneously without WebSocket connection stagger (and pure claim/page signing
    // rounds avoid opening a Xahau connection altogether).
    const claims = intents.filter((i) => i.kind === 'claim');
    const signs = intents.filter((i) => i.kind === 'sign');
    if (claims.length || signs.length) {
      let sigs = {};
      const batch = claims.map((c) => ({ id: c.id, msg: Buffer.from(claimSigningData(c.channel, c.amount), 'hex') }))
        .concat(signs.flatMap((sg) => sg.messages.map((mm) => ({ id: `${sg.id}:${mm.id}`, msg: Buffer.from(mm.msg, 'hex') }))));
      try { sigs = await this.signWithKey(ctx, { thresholdKey: (claims[0] || signs[0]).keyFact }, batch); } catch (e) { this.log(`signing lcl ${ctx.lclSeqNo}: failed (${String(e && e.message ? e.message : e).slice(0, 120)})`); }
      for (const c of claims) results.push(sigs[c.id] ? { id: c.id, ok: true, sig: String(sigs[c.id]).toUpperCase() } : { id: c.id, ok: false, error: 'no signature this round' });
      for (const sg of signs) {
        const got = {}; let all = true;
        for (const mm of sg.messages) { const sgn = sigs[`${sg.id}:${mm.id}`]; if (sgn) got[mm.id] = String(sgn).toUpperCase(); else all = false; }
        results.push(all ? { id: sg.id, ok: true, sigs: got } : { id: sg.id, ok: false, error: 'no signature this round' });
      }
    }
    const hasLedgerIntents = intents.some((i) => i.kind !== 'claim' && i.kind !== 'sign');
    const xrpl = hasLedgerIntents ? await this._xrpl(ctx) : null;
    for (const intent of intents) {
      if (intent.kind === 'claim' || intent.kind === 'sign') continue;
      if (intent.kind === 'extend') { results.push(await this._extend(ctx, intent, stateDir)); continue; }
      try {
        // everpocket: decides Sequence/LastLedgerSequence by vote, collects signer
        // signatures over NPL, every node in agreement submits, and the results are voted.
        const targetLedger = intent.ledger === 'xrpl' ? 'xrpl' : 'xahau';
        const targetXrpl = targetLedger === 'xrpl' ? await this._xrplSecondary(ctx) : xrpl;
        if (!targetXrpl) throw new Error('xrpl secondary bridge not configured');
        const res = await targetXrpl.multiSignAndSubmitTransaction(this._txEnvelope(intent.tx, targetLedger));
        const ok = res && (res.resultCode === 'tesSUCCESS' || res.resultCode === 'tefALREADY' || res.resultCode === 'tefPAST_SEQ');
        results.push({ id: intent.id, ok: !!ok, hash: res && res.hash, resultCode: res && res.resultCode });
      } catch (e) {
        results.push({ id: intent.id, ok: false, error: String(e && e.message ? e.message : e) });
      }
    }
    return this._agreeResults(ctx, results);
  }

  // What everpocket hands back is not always the same on every node — on 6 September 2026 one
  // node was told `tefPAST_SEQ` (counted as success) and the other two `terQUEUED` for the same
  // transaction — and the core applies results to consensus state, so they are voted first and
  // the majority's view is what every node applies. No majority (a node cut off from the vote,
  // three different views): every node treats every result as unknown, which the core reads as
  // "the ledger decides" — the safe answer, and the same one everywhere.
  async _agreeResults(ctx, results) {
    if (!results.length) return results;
    const unknown = () => results.map((r) => ({ id: r.id, ok: false, error: 'no agreement on the submission results', unknown: true }));
    let votes;
    try {
      const r = this._contexts(ctx);
      const unlList = r.hpContext.getContractUnl() || [];
      const unlKeys = unlList.map((n) => (n && n.publicKey ? n.publicKey : String(n)));
      const unlCount = unlKeys.length;
      votes = await r.voteContext.vote(`everlink-results-${ctx.lclSeqNo}`, [results], new this.evp.AllVoteElector(unlCount, TIMEOUT_MS));
      const agreed = quorumMajority(votes.map((v) => ({ sender: v.sender && v.sender.publicKey ? v.sender.publicKey : v.sender, data: v.data })), unlCount, this.minQuorum, unlKeys);
      if (!agreed) { this.log(`results lcl ${ctx.lclSeqNo}: no quorum among ${votes.length}/${unlCount} votes; every result unknown`); return unknown(); }
      if (digest(agreed) !== digest(results)) this.log(`results lcl ${ctx.lclSeqNo}: this node's results were outvoted: ${JSON.stringify(results)} -> ${JSON.stringify(agreed)}`);
      return agreed;
    } catch (e) {
      this.log(`results lcl ${ctx.lclSeqNo}: vote failed (${String(e && e.message ? e.message : e).slice(0, 120)}); every result unknown`);
      return unknown();
    }
  }

  // A lease renewal the core asked for: everpocket's own extend flow (lease token lookup, the
  // tenant client's extend-lease Payment with its hook parameters, multisign and submit), then
  // the cluster record is told the node has more life — through the same ClusterManager
  // everpocket will persist at the end of the round, so nothing is overwritten. A failure is
  // reported back and the core backs off for that node alone.
  //
  // An attempt abandoned at the time limit is reported as failed but may still finish on its
  // own — the signature election can conclude late and the Payment land on the ledger. That is
  // harmless: the next lease fact shows the node paid for and the core no longer finds it due
  // (or, if the fact came first, renews it once more — a day of hosting bought twice, never
  // less than intended). The cluster record then stays a renewal behind, which only matters for
  // nodes everpocket bought under its own maximum life. A late submission can also take the
  // account sequence the round's next transaction was signed with; that one then fails with
  // tefPAST_SEQ, which is counted as success here as everpocket does (normally it means the
  // same transaction landed through another node) — a payout wrongly counted that way is
  // caught by the ledger check (`expired` after LEDGERS_UNTIL_LOST ledgers) and paid again.
  async _extend(ctx, intent, stateDir) {
    const r = this._contexts(ctx);
    const t0 = Date.now();
    if (!r.evernodeContext) return { id: intent.id, ok: false, error: 'nomad is off: no lease management' };
    let node = null;
    try {
      const cluster = JSON.parse(fs.readFileSync(path.join(stateDir || process.cwd(), 'cluster.json'), 'utf8'));
      node = (cluster.nodes || []).find((n) => n.pubkey === intent.node) || null;
    } catch (e) { return { id: intent.id, ok: false, error: `cluster.json: ${String(e && e.message ? e.message : e).slice(0, 120)}` }; }
    if (!node || !node.host || !node.name) return { id: intent.id, ok: false, error: 'node is not in cluster.json (any more)' };
    this.log(`lease: renewing ${String(node.pubkey).slice(0, 10)} on ${node.host} by ${intent.moments} moments`);
    try {
      let timer;
      const gate = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`renewal abandoned after ${EXTEND_TIMEOUT_MS} ms`)), EXTEND_TIMEOUT_MS); });
      const submitRoundedExtend = async () => {
        if (r.xrplContext && r.xrplContext.xrplAcc && typeof r.xrplContext.multiSignAndSubmitTransaction === 'function' && typeof r.evernodeContext.decodeLeaseTokenUri === 'function') {
          const evernode = require('evernode-js-client');
          const tokens = (await r.xrplContext.xrplAcc.getURITokens()) || [];
          const leaseToken = tokens.find((t) => t.index === node.name);
          if (!leaseToken) throw new Error('No lease token for given token id');
          const uriInfo = r.evernodeContext.decodeLeaseTokenUri(leaseToken.URI);
          const exactEvr = formatEvrLeaseProduct(uriInfo.leaseAmount, intent.moments);
          const tenantClient = new evernode.TenantClient(r.xrplContext.xrplAcc.address);
          await tenantClient.connect();
          try {
            const prepared = await tenantClient.prepareExtendLeaseTransaction(node.host, exactEvr, node.name);
            return await r.xrplContext.multiSignAndSubmitTransaction(prepared);
          } finally {
            await tenantClient.disconnect().catch(() => {});
          }
        }
        return r.evernodeContext.extendSubmit(node.host, intent.moments, node.name);
      };
      const res = await Promise.race([submitRoundedExtend(), gate]).finally(() => clearTimeout(timer));
      const code = res && res.resultCode;
      const ok = code === 'tesSUCCESS' || code === 'tefALREADY' || code === 'tefPAST_SEQ';
      if (ok) {
        // The record everpocket keeps of the node's life, kept in step — and written now, in
        // case this process does not live to the end of the round.
        const cm = r.clusterContext && r.clusterContext.clusterManager;
        if (cm && typeof cm.increaseLifeMoments === 'function') { cm.increaseLifeMoments(node.pubkey, intent.moments); if (typeof cm.persist === 'function') cm.persist(); }
        this.log(`lease: ${String(node.pubkey).slice(0, 10)} renewed: ${res && res.hash} (${Date.now() - t0} ms)`);
      } else this.log(`lease: ${String(node.pubkey).slice(0, 10)} renewal rejected: ${code} (${Date.now() - t0} ms)`);
      return { id: intent.id, ok, hash: res && res.hash, resultCode: code };
    } catch (e) {
      const msg = String(e && (e.message || e.error || e.reason) ? (e.message || e.error || e.reason) : e).slice(0, 200);
      this.log(`lease: ${String(node.pubkey).slice(0, 10)} renewal failed: ${msg} (${Date.now() - t0} ms)`);
      return { id: intent.id, ok: false, error: msg };
    }
  }

  async afterRound(ctx, state = null, { stateDir = null } = {}) {
    const r = this._contexts(ctx);
    try {
      if (r.nomadContext && !ctx.readonly && ctx.lclSeqNo % this.nomadEvery === 0) {
        // prune / grow / extend — the cluster pays its own hosts from the multisig account.
        // Housekeeping, not per-packet work: every `nomadEvery` rounds is plenty.
        // everpocket reports its decisions ("Extending the node …", "Pruning …") on the
        // console only; capture them for the diagnostics, together with the cluster's leases.
        const t0 = Date.now();
        const cap = captureConsole();
        try {
          await r.nomadContext.init();
          this._cacheEvernodeClock(r);
          this.log(`nomad lcl ${ctx.lclSeqNo}: ${this._leaseSummary(r)} (${Date.now() - t0} ms)`);
        } catch (e) {
          this.log(`nomad lcl ${ctx.lclSeqNo} failed after ${Date.now() - t0} ms: ${String(e && e.message ? e.message : e).slice(0, 300)}`);
          throw e;
        } finally {
          cap.restore();
          for (const line of cap.lines) this.log(`nomad says: ${line}`);
        }
      }
      // Prefetch the next scheduled `factsEvery` ledger snapshot off the consensus critical path
      // (after outputs are sent and state is persisted), so the next observe() votes in <50ms.
      if (
        !ctx.readonly && this.prefetchFacts && state && this.factsEvery > 1
        && ((ctx.lclSeqNo + 1) % this.factsEvery === 0)
        && !this._hasLedgerWork(state, ctx.lclSeqNo + 1)
        && this._canUsePrefetchedLedger(state)
      ) {
        try {
          const mark = (t) => this.log(`prefetch lcl ${ctx.lclSeqNo + 1}: ${t}`);
          const facts = await this._queryLedgerSnapshot(ctx, state, stateDir, mark);
          this._saveFactCache(ctx, stateDir, {
            master: this.master,
            forLcl: ctx.lclSeqNo + 1,
            fetchedAtMs: Date.now(),
            facts,
          });
        } catch (e) {
          this.log(`prefetch lcl ${ctx.lclSeqNo + 1} skipped: ${String(e && e.message ? e.message : e).slice(0, 140)}`);
        }
      }
    } finally {
      if (r.xrplReady) await r.xrplContext.deinit().catch(() => {});
      if (r.xrplSecondaryReady && r.xrplSecondaryContext) await r.xrplSecondaryContext.deinit().catch(() => {});
      if (r.evernodeContext) await r.evernodeContext.deinit().catch(() => {});
      if (r.clusterContext) await r.clusterContext.deinit().catch(() => {});
      if (r.nomadContext) await r.nomadContext.deinit().catch(() => {});
      this._rounds.delete(ctx);
    }
  }
}

// ---- The lease fact -------------------------------------------------------------------------
//
// cluster.json is everpocket's record of the cluster (in the consensus state directory, so the
// same on every node): per node the moment its lease started and how many moments were bought.
// The SignerList says whose signatures move money. The fact is the consensus time at which the
// signer quorum can no longer be formed from nodes whose hosting is paid — after that the account
// is frozen for good — and it is what the core's last will counts down to.
//
// Evernode's moment clock (moment length and the unix second moments are counted from) makes the
// fact exact; it is read from the registry during the Nomad phase, cached per node, and — once any
// vote carried it into the core's state — taken from there, so every node computes the same fact.
XahauBridge.prototype._leaseFact = async function leaseFact(ctx, xrpl, state, stateDir) {
  const file = path.join(stateDir || process.cwd(), 'cluster.json');
  if (!fs.existsSync(file)) return { lease: null, clock: null, reason: null };
  const cluster = JSON.parse(fs.readFileSync(file, 'utf8'));
  // The list everpocket itself signs with, loaded at XrplContext.init(); the ledger otherwise.
  let signerList = null;
  if (xrpl.signerListInfo && Array.isArray(xrpl.signerListInfo.signerList)) {
    signerList = { SignerQuorum: xrpl.signerListInfo.signerQuorum, SignerEntries: xrpl.signerListInfo.signerList.map((s) => ({ SignerEntry: { Account: s.account, SignerWeight: s.weight } })) };
  } else {
    const lists = (await xrpl.xrplAcc.getAccountObjects({ type: 'signer_list' })) || [];
    signerList = lists.find((o) => !o.LedgerEntryType || o.LedgerEntryType === 'SignerList') || null;
  }
  // The clock this node read from the registry, else the one a vote already carried into the
  // agreed state, else the configured moment length without a base.
  const cached = this._evernodeClock();
  const agreed = state && state.treasury && state.treasury.clock;
  const clock = cached.baseIdx !== null ? cached : (agreed && agreed.momentSec > 0 ? { momentSec: agreed.momentSec, baseIdx: agreed.baseIdx } : cached);
  // What a moment costs per node, from the lease token's URI (the same decode everpocket's
  // extend flow does), so the core can size a renewal to the EVR on hand. Best effort.
  const leaseAmounts = new Map();
  const r0 = this._contexts(ctx);
  if (r0.evernodeContext && typeof r0.evernodeContext.decodeLeaseTokenUri === 'function' && typeof xrpl.xrplAcc.getURITokens === 'function') {
    try {
      for (const t of (await xrpl.xrplAcc.getURITokens()) || []) {
        try { const info = r0.evernodeContext.decodeLeaseTokenUri(t.URI); if (info && Number(info.leaseAmount) > 0) leaseAmounts.set(t.index, Number(info.leaseAmount)); } catch (e) { /* not a lease token */ }
      }
    } catch (e) { /* the fact does without */ }
  }
  const r = leaseDeadline({ nodes: cluster.nodes || [], signerList, momentSec: clock.momentSec, baseIdx: clock.baseIdx, nowMs: ctx.timestamp, leaseAmounts });
  const quorum = assessQuorumTrust({
    nodes: cluster.nodes || [],
    signerList,
    minQuorum: this.minQuorum,
    hostMeta: this.nomadOptions && this.nomadOptions.hostMetadata ? this.nomadOptions.hostMetadata : null,
  });
  // Without everpocket's Nomad there is nothing to renew leases with: the deadline still
  // drives the last will, but no node is offered for renewal.
  if (r.lease && !this.nomadOptions) r.lease.nodes = [];
  return { lease: r.lease, clock: clock.baseIdx !== null && clock.baseIdx !== undefined ? clock : null, reason: r.reason, quorum };
};

// Evernode's moment clock as the registry publishes it, read during the Nomad phase (the only
// time the registry client is connected) and kept per node outside consensus state.
XahauBridge.prototype._cacheEvernodeClock = function cacheEvernodeClock(r) {
  if (!this.cacheDir || !r.evernodeContext) return;
  try {
    const c = r.evernodeContext.getEvernodeConfig();
    if (!c || !c.momentSize) return;
    const baseIdx = c.momentBaseInfo && Number.isFinite(Number(c.momentBaseInfo.baseIdx)) ? Number(c.momentBaseInfo.baseIdx) : null;
    fs.writeFileSync(path.join(this.cacheDir, EVERNODE_CACHE_FILE), JSON.stringify({ momentSec: Number(c.momentSize), baseIdx, at: new Date().toISOString() }));
  } catch (e) { this.log(`evernode clock not cached: ${String(e && e.message ? e.message : e).slice(0, 120)}`); }
};
XahauBridge.prototype._evernodeClock = function evernodeClock() {
  if (this.cacheDir) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(this.cacheDir, EVERNODE_CACHE_FILE), 'utf8'));
      if (c && c.momentSec > 0) return { momentSec: c.momentSec, baseIdx: Number.isFinite(c.baseIdx) ? c.baseIdx : null };
    } catch (e) { /* not cached yet */ }
  }
  return { momentSec: this.momentSec, baseIdx: null };
};

// When a node's hosting ends. Evernode counts a lease in whole moments from the one the instance
// was bought in, and the host lets it go when the current moment reaches createdMoment +
// lifeMoments — up to a whole moment before everpocket's own estimate (createdOnTimestamp +
// lifeMoments × moment), which is what its Nomad loop extends against. The stamp itself is late
// by an unknown few minutes, so the purchase is placed LEASE_TIMESTAMP_SLACK_SEC earlier than the
// stamp says: with the moment clock known, the exact boundary that follows from that; without it,
// everpocket's estimate less one moment and the slack. Neither says "later" than the host will,
// as long as the stamp is not more than the slack behind the purchase.
function nodeExpiryMs(node, momentSec, baseIdx, slackSec = LEASE_TIMESTAMP_SLACK_SEC) {
  const boughtSec = Math.floor(node.createdOnTimestamp / 1000) - slackSec;
  if (baseIdx !== null && baseIdx !== undefined) {
    const createdMoment = Math.floor((boughtSec - baseIdx) / momentSec);
    return (baseIdx + (createdMoment + node.lifeMoments) * momentSec) * 1000;
  }
  return (boughtSec + (node.lifeMoments - 1) * momentSec) * 1000;
}

// Pure: the deadline of the signer quorum, or null with a reason when it cannot be told. Signer
// nodes are the cluster nodes that carry a signer address; their weight comes from the SignerList
// (weight 1 each, all of them needed, when no list is known). Sorted by expiry, latest first, the
// deadline is the expiry of the node at which the accumulated weight reaches the quorum. A signer
// node whose lease data is missing is not counted — pessimistic: fewer nodes counted can only
// bring the deadline forward — and noted; only a quorum the counted nodes cannot reach at all
// leaves the answer "unknown", never a guess: the core then keeps the last known value.
function leaseDeadline({ nodes, signerList, momentSec, baseIdx = null, nowMs, leaseAmounts = null }) {
  const weights = new Map();
  let quorum = 0;
  if (signerList && Array.isArray(signerList.SignerEntries)) {
    for (const e of signerList.SignerEntries) { const s = e.SignerEntry || e; weights.set(s.Account, Number(s.SignerWeight || 1)); }
    quorum = Number(signerList.SignerQuorum) || 0;
  }
  // Every node with lease data, for the core's renewals; signer nodes also count for the deadline.
  const all = []; const counted = []; const notes = [];
  for (const n of (nodes || []).filter((x) => x && x.pubkey)) {
    const hasData = Number(n.createdOnTimestamp) > 0 && Number(n.lifeMoments) > 0;
    const weight = n.signerAddress ? (weights.size ? (weights.get(n.signerAddress) || 0) : 1) : 0;
    if (!hasData) { if (weight) notes.push(`signer node ${String(n.pubkey).slice(0, 10)} has no lease data and is not counted`); continue; }
    const expiresAt = nodeExpiryMs({ createdOnTimestamp: Number(n.createdOnTimestamp), lifeMoments: Number(n.lifeMoments) }, momentSec, baseIdx);
    const life = Number(n.lifeMoments); const target = Number(n.targetLifeMoments) || 0; const max = Number(n.maxLifeMoments) || 0;
    const leaseAmount = leaseAmounts && n.name && leaseAmounts.has(n.name) ? leaseAmounts.get(n.name) : 0;
    all.push({ id: String(n.pubkey), expiresAt, signer: weight > 0, nomadPending: target > life, maxReached: max > 0 && life >= max, life, maxLife: max, leaseAmount });
    if (weight) counted.push({ expiresAt, weight });
  }
  all.sort((a, b) => a.expiresAt - b.expiresAt || (a.id < b.id ? -1 : 1));
  const reason = notes.length ? notes.join('; ') : null;
  if (!counted.length) return { lease: null, reason: reason || 'no signer nodes in cluster.json' };
  if (!quorum) quorum = counted.reduce((s, c) => s + c.weight, 0);
  counted.sort((a, b) => b.expiresAt - a.expiresAt);
  let acc = 0; let deadlineMs = null;
  for (const c of counted) { acc += c.weight; if (acc >= quorum) { deadlineMs = c.expiresAt; break; } }
  if (deadlineMs === null) return { lease: null, reason: `${reason ? reason + '; ' : ''}the ${counted.length} signer nodes counted cannot reach the quorum of ${quorum}` };
  const signerCount = signerList && Array.isArray(signerList.SignerEntries) && signerList.SignerEntries.length ? signerList.SignerEntries.length : counted.length;
  return { lease: { deadlineMs, quorum, signers: counted.length, signerCount, momentMs: momentSec * 1000, aligned: baseIdx !== null && baseIdx !== undefined, expiries: counted.map((c) => c.expiresAt), nodes: all, asOf: nowMs }, reason };
}

// ---- Reconciliation ---------------------------------------------------------------------------
//
// The core debits a payout when it plans it and records the transaction hash when the submission
// returns. A process that dies in between leaves the payout "planned" with no hash — and the
// Payment may or may not be on the ledger. Every intent carries its id in a memo, so the answer
// is on the ledger: found → here is its hash and result; not found after its ledger window →
// it was never submitted and the core refunds it.
// ---- Peering: the link between two contracts (docs/peering.md) ----------------------------

// Our nodes' user endpoints, from everpocket's cluster record: wss://<domain>:<userPort>, UNL
// nodes only, sorted — what goes into our account's Domain for other clusters to find us.
XahauBridge.prototype._endpoints = function endpoints(stateDir) {
  try {
    const cluster = JSON.parse(fs.readFileSync(path.join(stateDir || process.cwd(), 'cluster.json'), 'utf8'));
    return (cluster.nodes || []).filter((n) => n.isUnl !== false && n.domain && n.userPort).map((n) => `wss://${n.domain}:${n.userPort}`).sort().slice(0, 16);
  } catch (e) { return []; }
};

// Which of our nodes we are, in the order the core uses: to read a different node of the
// neighbour than the others do.
XahauBridge.prototype._nodeIndex = function nodeIndex(ctx) {
  const members = ctx.unl.list().map((n) => n.publicKey).sort();
  const i = members.indexOf(ctx.publicKey);
  return i < 0 ? 0 : i;
};

// account_info's Domain for another account, decoded; null when the account has none or is not
// there. Cached per node for a few rounds (the core never asks for one more often than that).
XahauBridge.prototype._accountDomain = async function accountDomain(ctx, xrpl, address) {
  if (!this._domainCache) this._domainCache = new Map();
  const cached = this._domainCache.get(address);
  if (cached && ctx.lclSeqNo - cached.lcl < DOMAIN_CACHE_ROUNDS) return cached.domain;
  // No Domain (or no account) is an answer; a query that failed is none — the account stays
  // wanted and is asked again next round, rather than taken for no cluster.
  let domain;
  try {
    const Account = xrpl.xrplAcc && xrpl.xrplAcc.constructor;
    const acc = Account && Account !== Object ? new Account(address, null, { xrplApi: xrpl.xrplApi }) : null;
    if (acc && typeof acc.getInfo === 'function') {
      let info = null;
      try { info = await acc.getInfo(); } catch (e) { if (!/actNotFound|Account not found/i.test(String(e && (e.message || e.data && e.data.error || e)))) throw e; }
      domain = info && info.Domain ? Buffer.from(String(info.Domain), 'hex').toString('utf8') : null;
    } else if (xrpl.xrplApi && typeof xrpl.xrplApi.accountDomain === 'function') domain = await xrpl.xrplApi.accountDomain(address); // tests
    else return undefined;
  } catch (e) { return undefined; }
  this._domainCache.set(address, { domain, lcl: ctx.lclSeqNo });
  return domain;
};

// Which of the neighbours' nodes failed this node lately: per node, outside consensus, kept in the
// cache directory since the process lives for one round. A failed endpoint is skipped for a while
// and the neighbour's next node takes the turn, so one dead node never costs a round each round.
XahauBridge.prototype._endpointMemory = function endpointMemory() {
  if (this._endpointFails) return this._endpointFails;
  this._endpointFails = new Map();
  if (this.cacheDir) { try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(this.cacheDir, ENDPOINTS_FILE), 'utf8')))) if (Number.isInteger(v)) this._endpointFails.set(k, v); } catch (e) { /* none yet */ } }
  return this._endpointFails;
};
XahauBridge.prototype._endpointFailed = function endpointFailed(endpoint, lcl) {
  this._endpointMemory().set(endpoint, lcl);
  if (this.cacheDir) { try { fs.writeFileSync(path.join(this.cacheDir, ENDPOINTS_FILE), JSON.stringify(Object.fromEntries(this._endpointFails))); } catch (e) { /* remembered for this process only */ } }
};
// The neighbour's node for this node this round: the one the rotation names, unless it failed
// lately, in which case the next that did not; when all did, the rotation's own.
XahauBridge.prototype._pickEndpoint = function pickEndpoint(endpoints, lcl, offset) {
  const fails = this._endpointMemory();
  const n = endpoints.length;
  for (let i = 0; i < n; i++) {
    const e = endpoints[(lcl + offset + i) % n];
    const failed = fails.get(e);
    if (failed === undefined || lcl - failed > NEIGHBOUR_SKIP_ROUNDS) return e;
  }
  return endpoints[(lcl + offset) % n];
};

// A HotPocket client to one endpoint of a neighbour, as a throwaway user; null when it cannot connect.
XahauBridge.prototype._neighbourClient = async function neighbourClient(endpoint) {
  const HotPocket = require('hotpocket-js-client');
  const keys = await HotPocket.generateKeys();
  const client = await HotPocket.createClient([endpoint], keys, { connectionTimeoutMs: NEIGHBOUR_TIMEOUT_MS });
  const ok = await Promise.race([client.connect(), new Promise((resolve) => setTimeout(() => resolve(false), NEIGHBOUR_TIMEOUT_MS))]);
  if (!ok) { try { await client.close(); } catch (e) { /* ignore */ } return null; }
  return client;
};

// The Domains the core asked about, and every neighbour's mailbox for us — each node reading a
// different node of the neighbour, in parallel, each under its own timeout.
XahauBridge.prototype._observeNeighbours = async function observeNeighbours(ctx, xrpl, state) {
  const out = {};
  const wanted = Object.keys(state.domainWanted || {}).sort().slice(0, 20);
  if (wanted.length && xrpl) {
    const domains = {};
    await Promise.all(wanted.map(async (a) => { const d = await this._accountDomain(ctx, xrpl, a); if (d !== undefined) domains[a] = d; }));
    // Sorted, so that honest observations of the same accounts are the same bytes.
    if (Object.keys(domains).length) { out.domains = {}; for (const a of Object.keys(domains).sort()) out.domains[a] = domains[a]; }
  }
  const neighbours = Object.entries(state.neighbours || {}).filter(([, k]) => state.peers[k] && state.peers[k].cluster && state.peers[k].cluster.endpoints && state.peers[k].cluster.endpoints.length).sort(([a], [b]) => (a < b ? -1 : 1));
  if (neighbours.length) {
    const mailboxes = {};
    const rotatedAccounts = [];
    const me = this._nodeIndex(ctx);
    let hello = null;
    await Promise.all(neighbours.map(async ([account, k]) => {
      const c = state.peers[k].cluster;
      const endpoint = this._pickEndpoint(c.endpoints, ctx.lclSeqNo, me);
      let client = null;
      try {
        client = await this._neighbourClient(endpoint);
        if (!client) { this._endpointFailed(endpoint, ctx.lclSeqNo); this.log(`neighbour ${account} via ${endpoint}: no connection; skipped for a while`); return; }
        const res = await Promise.race([client.submitContractReadRequest(JSON.stringify({ t: 'mailbox', for: this.master, after: c.inSeq || 0 })), new Promise((resolve) => setTimeout(() => resolve(null), NEIGHBOUR_TIMEOUT_MS))]);
        if (!res) { this._endpointFailed(endpoint, ctx.lclSeqNo); this.log(`neighbour ${account} via ${endpoint}: no answer in time; skipped for a while`); return; }
        const page = verifiedMailboxPage(res, { owner: account, reader: this.master, publicKey: c.pub });
        if (page) mailboxes[account] = page;
        else {
          const raw = pageObject(res);
          if (raw && raw.t === 'mailbox' && !raw.head) {
            this.log(`neighbour ${account} via ${endpoint}: ${raw.known ? 'no signed head yet' : 'does not know us yet'}`);
            // It does not know us: told our account, it reads our Domain and then our page. The
            // input is taken only if this node is still connected when its ledger closes, so the
            // node stays (in the background of the round, up to HELLO_STAY_MS); one node of ours
            // per round says it, the others' turns come if this one's hello is dropped.
            if (raw.known === false && ctx.lclSeqNo % Math.max(1, ctx.unl.list().length) === me) { const stay = client; client = null; hello = this._hello(ctx, stay, account, endpoint); }
          } else if (raw && raw.t === 'mailbox' && raw.head && typeof raw.head.sig === 'string') {
            this.log(`neighbour ${account} via ${endpoint}: signed head did not verify under cached key; refreshing Domain on-ledger`);
            rotatedAccounts.push(account);
          } else this.log(`neighbour ${account} via ${endpoint}: page not signed by its key, or oversized; ignored`);
        }
      } catch (e) { this._endpointFailed(endpoint, ctx.lclSeqNo); this.log(`neighbour ${account} via ${endpoint}: ${String(e && e.message ? e.message : e).slice(0, 120)}`); }
      finally { if (client) { try { await client.close(); } catch (e) { /* ignore */ } } }
    }));
    if (rotatedAccounts.length) {
      const xrplClient = xrpl || await this._xrpl(ctx).catch(() => null);
      if (xrplClient) {
        const refreshed = { ...(out.domains || {}) };
        await Promise.all(Array.from(new Set(rotatedAccounts)).sort().map(async (a) => {
          if (this._domainCache) this._domainCache.delete(a);
          const d = await this._accountDomain(ctx, xrplClient, a);
          if (d !== undefined) refreshed[a] = d;
        }));
        if (Object.keys(refreshed).length) {
          out.domains = {};
          for (const a of Object.keys(refreshed).sort()) out.domains[a] = refreshed[a];
        }
      }
    }
    if (hello) this._pendingHello = hello; // finishes on its own; the round does not wait for it
    if (Object.keys(mailboxes).length) { out.mailboxes = {}; for (const a of Object.keys(mailboxes).sort()) out.mailboxes[a] = mailboxes[a]; }
  }
  return out;
};

// A neighbour's page as read from one of its nodes: kept only if its head and every entry
// verify under the neighbour's key (the core checks again; this keeps a lying node's page out
// of the vote), and only up to a size — it rides in an NPL vote.
const MAILBOX_PAGE_MAX_BYTES = 262144;
const MAILBOX_READ_LIMIT = 250;
function pageObject(res) {
  if (!res) return null;
  let raw = res;
  if (Buffer.isBuffer(raw)) raw = raw.toString();
  if (typeof raw === 'string') { if (raw.length > MAILBOX_PAGE_MAX_BYTES) return null; try { raw = JSON.parse(raw); } catch (e) { return null; } }
  return raw && typeof raw === 'object' ? raw : null;
}
// Audit a proposed succession heir on-ledger: lsfDisableMaster, SignerList quorum/diversity, Domain.
XahauBridge.prototype._auditHeir = async function auditHeir(xrpl, address) {
  try {
    const Account = xrpl.xrplAcc && xrpl.xrplAcc.constructor;
    const acc = Account && Account !== Object ? new Account(address, null, { xrplApi: xrpl.xrplApi }) : null;
    let info = null;
    let signerList = null;
    if (acc && typeof acc.getInfo === 'function') {
      try {
        info = await acc.getInfo();
      } catch (e) {
        if (/actNotFound|Account not found/i.test(String(e && (e.message || (e.data && e.data.error) || e)))) {
          return { address, exists: false, masterDisabled: false, signerQuorum: 0, signerCount: 0, uniqueSigners: 0, domain: null };
        }
        throw e;
      }
      if (typeof acc.getAccountObjects === 'function') {
        const objs = (await acc.getAccountObjects({ type: 'signer_list' })) || [];
        signerList = objs.find((o) => !o.LedgerEntryType || o.LedgerEntryType === 'SignerList') || null;
      }
    } else if (xrpl.xrplApi && typeof xrpl.xrplApi.request === 'function') {
      try {
        const rInfo = await xrpl.xrplApi.request({ command: 'account_info', account: address, ledger_index: 'validated' });
        info = (rInfo && (rInfo.account_data || (rInfo.result && rInfo.result.account_data))) || null;
      } catch (e) {
        if (/actNotFound|Account not found/i.test(String(e && (e.message || (e.data && e.data.error) || e)))) {
          return { address, exists: false, masterDisabled: false, signerQuorum: 0, signerCount: 0, uniqueSigners: 0, domain: null };
        }
        throw e;
      }
      const rObjs = await xrpl.xrplApi.request({ command: 'account_objects', account: address, type: 'signer_list', ledger_index: 'validated' }).catch(() => null);
      const objs = (rObjs && (rObjs.account_objects || (rObjs.result && rObjs.result.account_objects))) || [];
      signerList = objs.find((o) => !o.LedgerEntryType || o.LedgerEntryType === 'SignerList') || null;
    } else {
      return null;
    }
    if (!info) return { address, exists: false, masterDisabled: false, signerQuorum: 0, signerCount: 0, uniqueSigners: 0, domain: null };
    const entries = (signerList && Array.isArray(signerList.SignerEntries)) ? signerList.SignerEntries : [];
    const uniqueSigners = new Set(entries.map((e) => (e && e.SignerEntry ? e.SignerEntry.Account : (e && e.Account))).filter(Boolean)).size;
    return {
      address,
      exists: true,
      masterDisabled: !!(Number(info.Flags || 0) & 0x00100000),
      signerQuorum: Number(signerList && signerList.SignerQuorum) || 0,
      signerCount: entries.length,
      uniqueSigners,
      domain: info.Domain ? Buffer.from(String(info.Domain), 'hex').toString('utf8') : null,
    };
  } catch (e) {
    return null;
  }
};

// Look up a transit PayChannel entry on Xahau or XRPL by channel ID (multi-hop route verification).
XahauBridge.prototype._routeChannel = async function routeChannel(xrpl, chId, ledger = 'xahau') {
  try {
    let o = null;
    if (xrpl.xrplApi && typeof xrpl.xrplApi.getLedgerEntry === 'function') {
      o = await xrpl.xrplApi.getLedgerEntry(chId);
    } else if (xrpl.xrplApi && typeof xrpl.xrplApi.getChannel === 'function') {
      o = await xrpl.xrplApi.getChannel(chId);
    } else {
      return undefined;
    }
    if (!o || o.LedgerEntryType !== 'PayChannel') return { id: chId, missing: true };
    return {
      id: chId, ledger, account: o.Account, destination: o.Destination,
      amount: String(o.Amount), balance: String(o.Balance || '0'),
      settleDelay: o.SettleDelay, expiration: o.Expiration ? rippleToMs(o.Expiration) : null,
    };
  } catch (e) {
    const text = String((e && e.data && e.data.error) || (e && e.message) || e);
    if (/entryNotFound/i.test(text)) return { id: chId, missing: true };
    return undefined;
  }
};

// Scan incoming issued-currency (IOU) Payments carrying an `everlink/deposit` memo with a peer key.
XahauBridge.prototype._deposits = async function deposits(xrpl, account, ledger, iouSpecs, state) {
  const scannedTo = Number((state.deposits && state.deposits.scannedTo && state.deposits.scannedTo[ledger]) || 0);
  const from = scannedTo > INHERIT_RESCAN_LEDGERS ? scannedTo - INHERIT_RESCAN_LEDGERS : -1;
  const ledgerNow = xrpl.xrplApi.ledgerIndex;
  const api = xrpl.xrplApi;
  const txs = (api && typeof api.getAccountTrx === 'function'
    ? await api.getAccountTrx(account, { ledger_index_min: from, ledger_index_max: -1, forward: true, limit: INHERIT_SCAN_LIMIT })
    : await xrpl.xrplAcc.getAccountTrx(from, -1, true)) || [];
  const byKey = new Map();
  for (const spec of iouSpecs) {
    const cur = decodeXrplCurrencyCode(spec.currency || spec.code);
    byKey.set(`${cur}:${spec.issuer}`, spec);
  }
  const out = [];
  for (const t of txs) {
    const tx = t.tx || t.tx_json || t;
    if (!tx || t.validated === false) continue;
    if (tx.TransactionType !== 'Payment' || tx.Destination !== account) continue;
    const meta = t.meta || tx.meta || {};
    if (meta.TransactionResult !== 'tesSUCCESS') continue;
    const peer = depositPeerFromMemos(tx.Memos);
    if (!peer) continue;
    const delivered = meta.delivered_amount !== undefined ? meta.delivered_amount : (tx.Amount !== undefined ? tx.Amount : tx.DeliverMax);
    if (!delivered || typeof delivered !== 'object' || !delivered.currency || !delivered.issuer || !delivered.value) continue;
    const spec = byKey.get(`${decodeXrplCurrencyCode(delivered.currency)}:${delivered.issuer}`);
    if (!spec) continue;
    let units;
    try { units = iouValueToUnits(delivered.value, spec.scale); } catch (e) { continue; }
    if (units <= 0n) continue;
    out.push({ ledger, hash: tx.hash || t.hash, peer, asset: spec.id, amount: units.toString(10) });
  }
  return { deposits: out, scannedTo: Math.max(scannedTo, ledgerNow) };
};

// Verify a neighbour's announced payout transaction on Xahau before restoring cap headroom.
XahauBridge.prototype._verifyNeighbourPayout = async function verifyNeighbourPayout(xrpl, hash, req, ledgerNow) {
  if (!xrpl.xrplApi || typeof xrpl.xrplApi.getTxnInfo !== 'function') return null;
  try {
    const info = await xrpl.xrplApi.getTxnInfo(hash, {});
    if (!info || !info.validated) return null;
    const tx = info.tx_json || info.tx || info;
    const meta = info.meta || info.meta_data || {};
    const code = meta.TransactionResult || null;
    if (code === 'tesSUCCESS' && tx.TransactionType === 'Payment' && tx.Account === req.account && tx.Destination === this.master) {
      const delivered = meta.delivered_amount !== undefined ? meta.delivered_amount : (tx.Amount !== undefined ? tx.Amount : tx.DeliverMax);
      if (typeof delivered === 'string' && /^[0-9]+$/.test(delivered)) {
        return { hash, account: req.account, ok: true, amount: delivered };
      }
    }
    return { hash, account: req.account, ok: false, reason: code || 'invalid payment' };
  } catch (e) {
    const text = String((e && e.data && e.data.error) || (e && e.message) || e);
    if (/txnNotFound/i.test(text) && !(e && e.data && e.data.searched_all === false)) {
      if (ledgerNow - (Number(req.plannedLedger) || 0) > LEDGERS_UNTIL_LOST) {
        return { hash, account: req.account, ok: false, lost: true };
      }
    }
    return null;
  }
};

function verifiedMailboxPage(res, { owner, reader, publicKey }) {
  const raw = pageObject(res);
  if (!raw || raw.t !== 'mailbox' || !raw.head || typeof raw.head !== 'object') return null;
  const head = {
    round: raw.head.round, acked: raw.head.acked, seq: raw.head.seq,
    balance: raw.head.balance, held: raw.head.held,
    ...(Array.isArray(raw.head.routes) && raw.head.routes.length ? { routes: raw.head.routes } : {}),
    sig: raw.head.sig,
  };
  if (!claims.verifyMailboxHead({ ownerAccount: owner, readerAccount: reader, head, signature: head.sig, publicKey })) return null;
  const entries = [];
  for (const e of Array.isArray(raw.entries) ? raw.entries.slice(0, MAILBOX_READ_LIMIT) : []) {
    if (!e || !Number.isInteger(e.seq) || !e.m || typeof e.m !== 'object') continue;
    if (!claims.verifyMailboxEntry({ ownerAccount: owner, readerAccount: reader, seq: e.seq, m: e.m, signature: e.sig, publicKey })) continue;
    const entry = { seq: e.seq, m: e.m, sig: String(e.sig).toUpperCase() };
    // A claim's own signature rides with the entry (the core verifies it against the channel).
    if (typeof e.csig === 'string' && /^[0-9A-Fa-f]{128}$/.test(e.csig)) entry.csig = e.csig.toUpperCase();
    entries.push(entry);
  }
  entries.sort((a, b) => a.seq - b.seq);
  const page = { head, entries };
  if (JSON.stringify(page).length > MAILBOX_PAGE_MAX_BYTES) return null;
  return page;
}

// The hello: our account, as an input to a node of a neighbour that does not know us, so that
// it reads our Domain and then our page (the core's handleHello). The node stays connected
// until the neighbour's ledger has taken it — HotPocket drops the input of a user who has
// left — or HELLO_STAY_MS, whichever is first; a hello that is dropped is said again by
// another node next round. Rare: a neighbour knows us for good once it has read our Domain.
XahauBridge.prototype._hello = async function hello(ctx, client, account, endpoint) {
  const t0 = Date.now();
  try {
    const sub = await client.submitContractInput(JSON.stringify({ t: 'x', from: this.master }));
    const status = await Promise.race([sub.submissionStatus, new Promise((resolve) => setTimeout(() => resolve(null), HELLO_STAY_MS))]);
    if (status && status.status === 'accepted') this.log(`hello to ${account} via ${endpoint}: taken in its ledger ${status.ledgerSeqNo} after ${Date.now() - t0} ms`);
    else this.log(`hello to ${account} via ${endpoint}: ${status ? `${status.status} (${status.reason || '?'})` : `not taken within ${HELLO_STAY_MS} ms`}; said again next round`);
  } catch (e) { this.log(`hello to ${account} via ${endpoint}: ${String(e && e.message ? e.message : e).slice(0, 120)}`); }
  finally { try { await client.close(); } catch (e) { /* ignore */ } }
};

XahauBridge.prototype._reconcile = async function reconcile(ctx, xrpl, state) {
  // (payouts by claim never touch the ledger: the core settles them in their own round)
  const stale = Object.entries(state.payouts || {}).filter(([, p]) => !p.channel && (p.status === 'planned' || p.status === 'submitted') && !p.txHash && p.lcl < ctx.lclSeqNo);
  // Redemptions and closes whose submission was never recorded, or was reported failed: the
  // same question, answered by the same lookup (a PaymentChannelClaim of ours on that channel).
  const channelIntents = new Map(); // intent id -> { channel, pending }
  for (const [id, ch] of Object.entries(state.channels || {})) {
    for (const key of ['redeemPending', 'closePending']) {
      const pend = ch[key];
      if (pend && pend.intentId && !pend.hash && (pend.lcl || 0) < ctx.lclSeqNo) { channelIntents.set(pend.intentId, { channel: id, pend }); stale.push([pend.intentId, { plannedLedger: pend.ledger, channel: id }]); }
    }
  }
  if (!stale.length) return [];
  const ledgerNow = xrpl.xrplApi.ledgerIndex;
  const oldest = Math.min(...stale.map(([, p]) => Number(p.plannedLedger) || 0));
  const from = oldest > 0 ? oldest - 2 : Math.max(1, ledgerNow - 200);
  // Up to the last ledger any of them could still land in: keeps the query small and "lost" decidable.
  const newest = Math.max(...stale.map(([, p]) => Number(p.plannedLedger) || 0));
  const to = newest > 0 ? Math.min(ledgerNow, newest + LEDGERS_UNTIL_LOST + 2) : -1;
  const api = xrpl.xrplApi;
  const txs = (api && typeof api.getAccountTrx === 'function'
    ? await api.getAccountTrx(this.master, { ledger_index_min: from, ledger_index_max: to, forward: true, limit: RECONCILE_SCAN_LIMIT })
    : await xrpl.xrplAcc.getAccountTrx(from, to, true)) || [];
  const truncated = txs.length >= RECONCILE_SCAN_LIMIT; // too much to be sure of an absence
  // Only the connector's own Payment with exactly the planned destination, amount and tag can
  // settle a planned payout: account_tx lists incoming transactions too, and a memo is just text
  // anyone can write. The earliest validated match wins; a success beats a failure.
  const byIntent = new Map();
  for (const t of txs) {
    const tx = t.tx || t.tx_json || t;
    if (!tx || t.validated === false) continue;
    const id = intentIdFromMemos(tx.Memos);
    if (!id) continue;
    const ci = channelIntents.get(id);
    if (ci) {
      if (tx.Account !== this.master || tx.TransactionType !== 'PaymentChannelClaim' || tx.Channel !== ci.channel) continue;
      const hit = { hash: tx.hash || t.hash, resultCode: (t.meta && t.meta.TransactionResult) || (tx.meta && tx.meta.TransactionResult) || null, ledger: Number(t.ledger_index || tx.ledger_index) || 0 };
      const prev = byIntent.get(id);
      if (!prev || (hit.resultCode === 'tesSUCCESS' && prev.resultCode !== 'tesSUCCESS') || (hit.resultCode === prev.resultCode && hit.ledger < prev.ledger)) byIntent.set(id, hit);
      continue;
    }
    const p = state.payouts[id];
    if (!p) continue; // an offer, a payout long settled — or anyone's memo
    const amount = tx.Amount !== undefined ? tx.Amount : tx.DeliverMax; // rippled API v2 reports DeliverMax
    const sameAmount = typeof p.amount === 'object' && p.amount ? JSON.stringify(amount) === JSON.stringify(p.amount) : String(amount) === String(p.amount);
    if (tx.Account !== this.master || tx.TransactionType !== 'Payment' || tx.Destination !== p.destination || !sameAmount) continue;
    const tag = tx.DestinationTag === undefined ? null : tx.DestinationTag;
    if ((p.tag === null || p.tag === undefined ? null : p.tag) !== tag) continue;
    const hit = { hash: tx.hash || t.hash, resultCode: (t.meta && t.meta.TransactionResult) || (tx.meta && tx.meta.TransactionResult) || null, ledger: Number(t.ledger_index || tx.ledger_index) || 0 };
    const prev = byIntent.get(id);
    const better = !prev || (hit.resultCode === 'tesSUCCESS' && prev.resultCode !== 'tesSUCCESS') || (hit.resultCode === prev.resultCode && hit.ledger < prev.ledger);
    if (better) byIntent.set(id, hit);
  }
  const out = [];
  for (const [id, p] of stale) {
    const hit = byIntent.get(id);
    if (hit && hit.hash) out.push({ id, hash: hit.hash, resultCode: hit.resultCode });
    else if (!truncated && ledgerNow - (Number(p.plannedLedger) || 0) > LEDGERS_UNTIL_LOST) out.push({ id, lost: true });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
};

// The predecessor's hand-over payments to this account: validated XAH Payments from its address
// carrying an `everlink/inherit` memo with a peer key. `scannedTo` is this node's validated
// ledger; the next scan starts a little before the agreed one, so a payment no node had seen
// yet is picked up later, and one seen twice is credited once (the core keys them by hash).
const INHERIT_RESCAN_LEDGERS = 10;
const INHERIT_SCAN_LIMIT = 1000;  // transactions per observation: a busy (or dust-flooded) account does not stall the round ...
const RECONCILE_SCAN_LIMIT = 2000;
XahauBridge.prototype._inherited = async function inherited(xrpl, state) {
  const scannedTo = Number((state.inheritance && state.inheritance.scannedTo) || 0);
  const from = scannedTo > INHERIT_RESCAN_LEDGERS ? scannedTo - INHERIT_RESCAN_LEDGERS : -1;
  const ledgerNow = xrpl.xrplApi.ledgerIndex;
  const api = xrpl.xrplApi;
  const query = async (min, max, limit) => (api && typeof api.getAccountTrx === 'function'
    ? await api.getAccountTrx(this.master, { ledger_index_min: min, ledger_index_max: max, forward: true, ...(limit ? { limit } : {}) })
    : await xrpl.xrplAcc.getAccountTrx(min, max, true)) || [];
  const ledgerOf = (t) => Number((t && t.ledger_index) || (t && t.tx && t.tx.ledger_index) || (t && t.tx_json && t.tx_json.ledger_index)) || 0;
  let txs = await query(from, -1, INHERIT_SCAN_LIMIT);
  let upTo = ledgerNow;
  if (txs.length >= INHERIT_SCAN_LIMIT) {
    // ... and a truncated page vouches only for the ledgers it holds in full: the last ledger
    // on it may go on beyond the page, so it is left for next time. When that leaves nothing
    // new (one ledger fills a page), the next unread ledger is read whole — a ledger is finite —
    // so the scan always moves on by at least one ledger and never skips a payment.
    const first = ledgerOf(txs[0]); const last = ledgerOf(txs[txs.length - 1]);
    if (last > first && last - 1 > scannedTo) { txs = txs.filter((t) => ledgerOf(t) < last); upTo = last - 1; }
    else { const one = Math.max(first, scannedTo + 1); txs = await query(one, one, null); upTo = one; }
  }
  const out = [];
  for (const t of txs) {
    const tx = t.tx || t.tx_json || t;
    if (!tx || t.validated === false) continue;
    if (tx.TransactionType !== 'Payment' || tx.Account !== this.predecessor || tx.Destination !== this.master) continue;
    const meta = t.meta || tx.meta || {};
    if (meta.TransactionResult !== 'tesSUCCESS') continue;
    const peer = inheritedPeerFromMemos(tx.Memos);
    if (!peer) continue;
    const delivered = meta.delivered_amount !== undefined ? meta.delivered_amount : (tx.Amount !== undefined ? tx.Amount : tx.DeliverMax);
    if (typeof delivered !== 'string' || !/^[0-9]+$/.test(delivered)) continue; // XAH only
    out.push({ hash: tx.hash || t.hash, peer, amount: delivered, ledger: ledgerOf(t) });
  }
  out.sort((a, b) => (a.hash < b.hash ? -1 : 1));
  return { inherited: out, scannedTo: Math.max(scannedTo, Math.min(upTo, ledgerNow)) };
};

// One line per node: life bought, life targeted, minutes until the lease ends; plus the
// operations everpocket still has queued (extends, acquires, removals).
XahauBridge.prototype._leaseSummary = function leaseSummary(r) {
  try {
    const momentSize = r.evernodeContext.getEvernodeConfig().momentSize;
    const nodes = r.clusterContext.getClusterNodes();
    const now = r.hpContext.timestamp;
    const parts = nodes.map((n) => {
      const expiry = (n.createdOnTimestamp || 0) + n.lifeMoments * momentSize * 1000;
      const left = n.createdOnTimestamp ? Math.round((expiry - now) / 60000) : null;
      return `${String(n.pubkey).slice(0, 10)} life ${n.lifeMoments}/${n.targetLifeMoments}${n.maxLifeMoments ? `/${n.maxLifeMoments}` : ''} ${left === null ? 'no timestamp' : `${left} min left`}${n.isUnl ? '' : ' (not in UNL)'}`;
    });
    const ops = r.clusterContext.operationData && r.clusterContext.operationData.operations ? r.clusterContext.operationData.operations.map((o) => o.type).join(',') : '?';
    const pending = r.clusterContext.getPendingNodes ? r.clusterContext.getPendingNodes().length : 0;
    return `${nodes.length} nodes [${parts.join('; ')}], queued ops [${ops}], pending acquires ${pending}, moment ${momentSize}s`;
  } catch (e) { return `summary unavailable: ${String(e && e.message ? e.message : e).slice(0, 120)}`; }
};

// Temporarily tee console output (everpocket's logger) into a list, stripped of ANSI colour.
function captureConsole(max = 40) {
  const util = require('util');
  const lines = [];
  const names = ['log', 'info', 'warn', 'error'];
  const originals = {};
  for (const n of names) {
    originals[n] = console[n];
    console[n] = (...a) => {
      try { if (lines.length < max) lines.push(util.format(...a).replace(/\x1b\[[0-9;]*m/g, '').replace(/^\d{8} \d\d:\d\d:\d\d: /, '').slice(0, 240)); } catch (e) { /* ignore */ }
      originals[n](...a);
    };
  }
  return { lines, restore() { for (const n of names) console[n] = originals[n]; } };
}

// Every transaction hash the core is waiting on, with the ledger (and round) its intent was planned in.
function knownHashes(state) {
  const m = new Map();
  const add = (hash, rec) => { if (hash) m.set(hash, { ledger: Number(rec.ledger || rec.plannedLedger) || 0, lcl: Number(rec.lcl) || 0 }); };
  for (const p of Object.values(state.payouts)) add(p.txHash, p);
  for (const c of Object.values(state.channels)) {
    if (c.redeemPending) add(c.redeemPending.hash, c.redeemPending);
    if (c.closePending) add(c.closePending.hash, c.closePending);
  }
  if (state.treasury.offerPending) add(state.treasury.offerPending.hash, state.treasury.offerPending);
  return m;
}

// The ledger's own word on a transaction: { resultCode } once validated, null when the ledger
// has no such transaction, { unknown: true } when the question could not be asked (a failed
// query is not evidence of anything — the caller waits rather than concludes).
async function txOnLedger(xrpl, hash) {
  try {
    const info = await xrpl.xrplApi.getTxnInfo(hash, {});
    if (!info || !info.validated) return null;
    const code = (info.meta && info.meta.TransactionResult) || (info.meta_data && info.meta_data.TransactionResult) || null;
    return code ? { resultCode: code } : null;
  } catch (e) {
    const text = String((e && e.data && e.data.error) || (e && e.message) || e);
    // "not found" from a server that has not searched every ledger is no answer either.
    if (/txnNotFound/i.test(text) && !(e && e.data && e.data.searched_all === false)) return null;
    return { unknown: true };
  }
}

// ---- Quorum trust & host diversity ------------------------------------------------------------
//
// Two-part BFT quorum safety & liveness verification:
//   1. Quorum size meets the BFT supermajority threshold (e.g. 5-of-7, 2-of-3).
//   2. Every signer runs on a distinct host, and no single operator (registrable domain or /24
//      IPv4 subnet) holds enough signer weight to either forge a quorum (safety: max < quorum)
//      or unilaterally halt consensus (liveness: totalWeight - max >= quorum).
const MULTI_PART_SLDS = new Set(['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'ne', 'or']);
function operatorDomainOf(domainOrHost) {
  if (!domainOrHost || typeof domainOrHost !== 'string') return null;
  let s = domainOrHost.trim().toLowerCase();
  if (!s || /\s|\(/.test(s)) return null;
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0].replace(/:\d+$/, '').replace(/\.$/, '');
  if (!s || /^\d{1,3}(\.\d{1,3}){3}$/.test(s) || s.includes(':')) return null;
  const parts = s.split('.').filter(Boolean);
  if (parts.length < 2) return s;
  if (parts.length >= 3 && parts[parts.length - 1].length === 2 && MULTI_PART_SLDS.has(parts[parts.length - 2])) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

function subnet24Of(ip) {
  if (!ip || typeof ip !== 'string') return null;
  const s = ip.trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const octets = m.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return null;
  return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
}

function assessQuorumTrust({ nodes = [], signerList = null, minQuorum = null, hostMeta = null } = {}) {
  const meta = (hostMeta && typeof hostMeta === 'object') ? hostMeta : {};
  const weights = new Map();
  let signerQuorum = 0;
  if (signerList && Array.isArray(signerList.SignerEntries) && signerList.SignerEntries.length) {
    for (const e of signerList.SignerEntries) {
      const s = e.SignerEntry || e;
      if (s && s.Account) weights.set(s.Account, Number(s.SignerWeight || 1));
    }
    signerQuorum = Number(signerList.SignerQuorum) || 0;
  }
  const activeNodes = (nodes || []).filter((n) => n && (n.pubkey || n.signerAddress || n.host));
  const signerNodes = weights.size
    ? activeNodes.filter((n) => n.signerAddress && weights.has(n.signerAddress))
    : activeNodes;
  const signerCount = weights.size || signerNodes.length;
  const requiredQuorum = Number.isInteger(minQuorum) && minQuorum >= 2 ? minQuorum : bftQuorum(signerCount);
  if (!signerQuorum && signerCount > 0) signerQuorum = bftQuorum(signerCount);

  const hostWeights = new Map();
  const domainWeights = new Map();
  const subnetWeights = new Map();
  const operatorKeys = new Set();
  let totalWeight = 0;

  if (signerNodes.length) {
    for (const n of signerNodes) {
      const w = (n.signerAddress && weights.has(n.signerAddress)) ? weights.get(n.signerAddress) : 1;
      totalWeight += w;
      const hostKey = n.host || n.signerAddress || n.pubkey;
      hostWeights.set(hostKey, (hostWeights.get(hostKey) || 0) + w);
      const m = (n.host && meta[n.host]) || {};
      const dom = operatorDomainOf(n.domain || m.domain);
      const sub = subnet24Of(n.ip || m.ip);
      if (dom) domainWeights.set(dom, (domainWeights.get(dom) || 0) + w);
      if (sub) subnetWeights.set(sub, (subnetWeights.get(sub) || 0) + w);
      operatorKeys.add(dom || sub || hostKey);
    }
  } else if (weights.size) {
    for (const [acct, w] of weights.entries()) {
      totalWeight += w;
      hostWeights.set(acct, w);
      operatorKeys.add(acct);
    }
  }

  const maxOf = (m) => (m.size ? Math.max(...m.values()) : 0);
  const maxHostWeight = maxOf(hostWeights);
  const maxDomainWeight = maxOf(domainWeights);
  const maxSubnetWeight = maxOf(subnetWeights);
  const maxOperatorWeight = Math.max(maxHostWeight, maxDomainWeight, maxSubnetWeight);
  const uniqueHosts = hostWeights.size;
  const uniqueOperators = operatorKeys.size;

  const issues = [];
  if (signerCount < 2) issues.push(`fewer than 2 signers (${signerCount})`);
  if (signerQuorum < requiredQuorum) issues.push(`signer quorum ${signerQuorum} below BFT minimum ${requiredQuorum}`);
  if (signerNodes.length && uniqueHosts < signerNodes.length) issues.push(`duplicate hosts: ${uniqueHosts} unique hosts for ${signerNodes.length} signers`);
  if (signerQuorum > 0 && maxOperatorWeight >= signerQuorum) issues.push(`single operator controls weight ${maxOperatorWeight} >= quorum ${signerQuorum} (safety violation)`);
  if (signerQuorum > 0 && totalWeight > 0 && (totalWeight - maxOperatorWeight) < signerQuorum) issues.push(`single operator controls weight ${maxOperatorWeight} of ${totalWeight} (liveness violation: remaining ${totalWeight - maxOperatorWeight} < quorum ${signerQuorum})`);

  return {
    trusted: issues.length === 0,
    signerCount,
    signerQuorum,
    requiredQuorum,
    totalWeight,
    uniqueHosts,
    uniqueOperators,
    maxOperatorWeight,
    issues,
  };
}

function formatEvrLeaseProduct(leaseAmount, moments) {
  const prod = Number(leaseAmount) * Number(moments);
  if (!Number.isFinite(prod) || prod <= 0) throw new Error(`invalid EVR lease product: ${leaseAmount} * ${moments}`);
  return Number(prod.toFixed(8)).toString();
}

const RIPPLE_EPOCH_MS = 946684800000;
function rippleToMs(rippleSeconds) { return RIPPLE_EPOCH_MS + rippleSeconds * 1000; }

module.exports = {
  XahauBridge, leaseDeadline, nodeExpiryMs, operatorDomainOf, subnet24Of, assessQuorumTrust, formatEvrLeaseProduct,
  EVERNODE_CACHE_FILE, LEASE_TIMESTAMP_SLACK_SEC, LEDGERS_UNTIL_LOST,
};
