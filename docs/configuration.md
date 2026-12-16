# Configuration reference

The contract reads `everlink.config.json` from its own directory at start-up (the build copies
it into `dist/`; the Evernode kit's `patch-config.js` fills in the tenant-specific fields).
Three sections: `connector` (the deterministic core), `xahau` (the ledger bridge) and `nomad`
(everpocket's cluster self-management). Every node of a cluster must run the same file — the
configuration is part of what makes rounds deterministic.

Peers can read the values that matter to them with the `info` read request; they are marked
*info* below. Amounts are strings of drops unless stated otherwise.

## `connector`

| key | default | deployed on mainnet | meaning |
|---|---|---|---|
| `ilpAddress` *info* | `g.everlink` | `g.everlink` (the run itself used `g.nomad`) | The connector's ILP prefix; peers are `<ilpAddress>.<public key>`. |
| `assetCode` *info* | `XAH` | `XAH` | Asset code reported by ILDCP. |
| `assetScale` *info* | `6` | `6` | Asset scale reported by ILDCP (drops). |
| `feeBps` *info* | `10` | `25` | Spread taken from every fulfilled packet, in basis points, rounded up per packet. |
| `feeFlat` *info* | `"0"` | `"0"` | Extra drops taken per fulfilled packet. |
| `minExpiryWindowMs` *info* | `5000` | `8000` | Shaved off the expiry at each hop; a Prepare must expire more than two windows after the consensus timestamp. Must exceed a round comfortably. |
| `maxHoldMs` *info* | `120000` | `120000` | The longest a packet is held: a Prepare whose expiry (less one window) is further away is forwarded with an expiry this far off instead, and refunded (`R00`) when that passes — giving multi-hop cross-cluster STREAM paths ample hold headroom while still preventing indefinite lockups. |
| `maxPacketAmount` *info* | `"1000000000"` | same | Largest Prepare accepted (1 000 XAH); larger ones get `F08` with the limit in the data. |
| `maxPendingPerPeer` | `500` | `500` | Prepares one peer may have in flight (`T03` beyond). |
| `probeCreditDrops` | `"10000"` | `"10000"` | Credit every peer gets on top of its balance so unfunded receivers can send STREAM's rate probes. |
| `probeCreditTotalDrops` | `"1000000"` | `"1000000"` | All the probe credit the cluster will ever extend (1 XAH): every negative balance and every debt written off with a pruned peer counts against it; past it, unfunded peers get `T04`. A fulfilled packet on credit is the one loan the connector can be made to give, and this bounds it for good. |
| `devFaucetDrops` | `"0"` | `"0"` | **Development only**: starting balance handed to every new peer on clusters without a ledger. Never set on a real deployment. |
| `maxPeers` | `10000` | `10000` | Cap on peer records (`err: connector is full` beyond). |
| `idlePeerRounds` | `20000` | `20000` | Peers that owe nothing, hold nothing and have been silent this many rounds are forgotten (checked every 100 rounds). |
| `minSettleDelaySec` | `3600` | `600` | Channels with a shorter `SettleDelay` are refused for claims. |
| `masterAddress` *info* | `null` | the tenant account | The cluster's multisig Xahau account: peers open channels to it, payouts come from it. Required when `xahau.enabled`; with `null` the core routes packets but plans no settlement. |
| `redeemThresholdDrops` *info* | `"10000000"` | `"1000000"` | Redeem a channel once this much is claimed but unredeemed (and always when the owner starts closing). |
| `payoutThresholdDrops` *info* | `"5000000"` | `"500000"` | Pay a peer out automatically once it is owed this much. |
| `minPayoutDrops` *info* | `"1000000"` | `"100000"` | Smallest payout on an explicit `withdraw`. |
| `reserveDrops` | `"20000000"` | `"5000000"` | Never spend the account below this (Xahau reserve plus a buffer). |
| `baseFeeDrops` | `"12"` | `"12"` | Per-signer transaction fee; everpocket multiplies it by signers + 2 (60 drops on the 3-node cluster). |
| `evrIssuer` | Evernode's EVR issuer | same | Issuer of the EVR trust line the treasury watches. |
| `evrReserve` | `"20"` | `"0.01"` | Keep at least this many EVR for lease payments; below it the treasury buys more. |
| `evrTopUpXahDrops` | `"5000000"` | `"1000000"` | Most XAH to spend per DEX top-up. |
| `evrTopUpMinEvr` | `"10"` | `"1"` | Least EVR to accept for it (limit price of the immediate-or-cancel offer). |
| `lastWillSec` *info* | `1800` | `1800` | The [last will](money.md#if-the-cluster-dies-the-last-will): when the signer quorum's hosting is paid for this many seconds or less and has not been renewed, stop accepting Prepares and claims, redeem every channel and pay every peer out. Normal operation resumes once a full moment more than this is paid for again. `0` disables. Must stay well below `leaseExtendAheadMoments` × moment (7 200 s), the point at which renewals start: 1 800 s gives the renewals an hour and a half of attempts before the last will steps in. |
| `lastWillMinDrops` | `"1000"` | `"1000"` | Balances below this (0.001 XAH) are left in the account by the last will rather than paid out at a loss to the fee. |
| `lastWillReserveDrops` | `"3000000"` | `"3000000"` | What the last will keeps back instead of `reserveDrops`: the ledger's own reserve for the account (on Xahau 1 XAH plus 0.2 XAH per owned object — SignerList, EVR trust line, lease tokens). Set it too low and the final payouts fail (`tecUNFUNDED_PAYMENT`, refunded and retried with backoff); too high and that much of the peers' money stays behind. |
| `lastWillGraceRounds` | `100` | `100` | No wind-down in a cluster's first this-many rounds: a fresh deployment's leases are short by design and the first renewals come within minutes. |
| `leaseExtendAheadMoments` | `2` | `2` | Renew a node's Evernode lease once the lease fact shows this many moments of hosting left for it (on its pessimistic clock). The most urgent node first, one per round. `0` leaves renewals to nobody — the cluster then dies with its leases. |
| `leaseExtendMoments` | `24` | `24` | Moments (hours) each renewal buys. At 0.000001 EVR per moment on the mainnet hosts, a day costs 0.000024 EVR per node. |
| `stewardKey` *info* | `null` | the deploy's user key (from the twelfth cluster on) | The HotPocket user key that may name this cluster's [heir](money.md#succession-the-heir) — and do nothing else. `null`: the cluster cannot be succeeded. The deploy kit fills in `user.mainnet.keys.json`'s public key unless `EVERLINK_STEWARD` says otherwise (`none` disables). |
| `successionNoticeSec` *info* | `604800` | `604800` | The least notice between naming the heir and the hand-over (seven days); the steward may ask for more. `EVERLINK_NOTICE_SEC` overrides it at deployment. |
| `predecessorAddress` *info* | `null` | the account inherited from, or `null` | The cluster this one inherits from: its `everlink/inherit` payments credit peers here. `EVERLINK_PREDECESSOR` at deployment (`node deploy/testnet/run.js --network mainnet --stage heir` reads it from `predecessor.address.txt`). |
| `lpMinDepositDrops` *info* | `"1000000"` | `"1000000"` | The least a [liquidity provider](money.md#liquidity-providers-shares-of-the-pool) may deposit at a time (1 XAH): keeps share dust out. |
| `outChannelDrops` | `"5000000"` | `"2000000"` | Payouts by claim ([money.md](money.md#paying-out-by-claim-the-connectors-own-channels)): the connector's channel to a peer that asked for them is opened for this much (or the payout, if larger) and topped up by this much when what is unclaimed falls short of a payout. `"0"`: never. `EVERLINK_OUT_CHANNEL` at deployment. |
| `outChannelSettleDelaySec` | `1200` | `1200` | The settle delay of those channels: the peer's window to redeem after the connector asks to close one. Kept under two thirds of `lastWillSec` (the connector clamps it), so a wind-down's closes bring the remainders home before the end. |
| `outChannelIdleRounds` | `20000` | `20000` | A channel of the connector's with no claim for this many rounds is closed (the peer is told, and has the settle delay to redeem). |
| `maxOutChannels` | `20` | `3` | Channels of the connector's open at once: bounds what a crowd of peers can have the pool lock up (each holds `outChannelDrops` and 0.2 XAH of ledger reserve). |
| `lpMaxPoolDrops` *info* | `"100000000"` | `"20000000"` | The most the pool may be worth after a deposit (100 XAH; 20 XAH on the mainnet deployments): bounds what is at stake in one cluster while this is new. `EVERLINK_LP_CAP` at deployment; `"0"` takes no deposits at all. |
| `maxClusterPeers` *info* | `4` | `4` | [Peering](money.md#peering-money-at-a-neighbour): neighbouring clusters the connector keeps a channel to (its own money at them) — at most this many, opened on demand (idle channels may be evicted when a new neighbour needs a slot). `0`: no channel to any cluster, no money anywhere, and any cluster that opens a channel here is still served. |
| `maxRouteHops` *info* | `4` | `4` | Maximum cluster hops for channel-bonded multi-hop routing ([peering.md](peering.md#beyond-neighbours-built)). `1` restricts routing to direct neighbours only; `4` allows up to 4-hop cluster paths (`Alice → A → B → C → D → Bob`) once every transit channel is verified open and funded on the ledger. |
| `neighbourChannelSettleDelaySec` | `3600` | `3600` | The settle delay of the connector's channels to neighbours: at least their `minSettleDelaySec` (an hour, the default), or they refuse the claims. A wind-down with such a channel open begins this long plus fifteen minutes before the hosting ends, so that the remainder comes home while the cluster can still sign. |
| `neighbourBalanceCapDrops` *info* | `"2000000"` | `"200000"` | The most of the connector's money a neighbour may hold unearned — signed for less earned, by the connector's own count — before no more is claimed on the channel to it: what a lying neighbour can cost, once, and that neighbour's throughput ceiling. Single packets structurally larger than the cap receive instant RFC-27 `F08` feedback; in-flight saturation returns `T04`. |
| `minQuorum` *info* | `null` (auto `ceil(2n/3)`) | `5` (on 7-node clusters) | Explicit BFT supermajority quorum for FROST threshold signing, NPL fact/result/rate voting, and quorum trust checks (`null` derives `ceil(2n/3)`: 5-of-7 for 7 nodes, 2-of-3 for 3 nodes). |
| `enforceQuorumTrust` *info* | `false` (default) / `true` (templates) | `true` | When `true`, refuses new LP deposits and skips opening new neighbour channels if `treasury.quorum.trusted === false` (host/domain/`/24`-subnet concentration or insufficient BFT quorum). LP withdrawals remain open so providers can always exit. |
| `xrplAddress` *info* | `null` | optional | Secondary XRPL multisig vault address for cross-ledger `XRP` / XRPL-IOU settlement; published in Xahau `Domain` as `;xrpl=<address>`. |
| `xrplReserveDrops` | `"12000000"` | `"12000000"` | Operating reserve kept on the secondary XRPL multisig vault (drops). |
| `preferClusterLedger` | `null` | `null` | Optional `'xrpl'` or `'xahau'` preference for cluster-to-cluster channels when both sides publish an XRPL vault (`null` auto-selects XRPL if base asset or peer asset is `XRP`). |
| `assets` *info* | `null` | optional | Extra asset catalog entries keyed by asset ID (e.g., `USD`, `RLUSD`, `EUR` with `{ code, scale, ledger, currency, issuer, payoutThreshold, minPayout, reserve }`). |
| `fxRates` | `null` | optional | Optional static/fallback FX rates (`{ [assetId]: "<BigInt scaled by 1e12>" }`: whole base asset per whole quoted asset). |
| `fxSpreadBps` | `25` | `25` | Additional spread (bps) applied on cross-asset conversions on top of `feeBps`. |
| `rateMaxAgeRounds` | `60` | `60` | Maximum age (in consensus rounds) for BFT-voted live FX rates before cross-asset Prepares reject with `T01` (`0` disables staleness expiry). |
| `clusterHopWindowMs` *info* | `12000` | `12000` | Shaved off a packet's expiry towards a neighbour in place of `minExpiryWindowMs`: a window, two rounds for the answer to travel (a neighbour's page is read once a round), and an allowance for two consensus clocks. A packet must leave more than this plus one ordinary window (`R02` otherwise: 17 s with the defaults), so STREAM's thirty-second packets cross two clusters and no more. |
| `clusterPresenceRounds` | `12` | `12` | A neighbour heard from — a signed page head of its — within this many rounds is present; beyond, and before the first word, its packets are refused (`T01`) until it is heard. A neighbour's head is signed for it every round while it is present, every four rounds while it is wanted — just learnt, named by a packet, or heard lately — and every twenty otherwise. |
| `mailboxMaxEntries` | `500` | `500` | The page kept for a neighbour: entries it has not read yet — this cluster's packets and claims to it, and its answers to the neighbour's. Nothing unacknowledged is dropped: past this, no new entry of that neighbour's that needs an answer is taken until it reads (the entry waits in the neighbour's page), and no new packet of this cluster's goes to it (`T03`). |

Failed payouts back off: 20 rounds after the first failure, doubling per failure, at most 2 000
rounds; a `settle_to` with a different address or tag, or a successful payout, resets it. A
failed lease renewal backs off per node: 20 rounds, doubling, at most 200. At most four
transactions are submitted per round, lease renewals first, then closing channels. A
transaction the cluster submitted but cannot find on the ledger is given up after 80 ledgers (about five minutes; nothing everpocket signs can land later than about 45 after its planning).
A lease renewal that has not returned after 90 s counts as failed. In a hand-over, a payment
the heir refuses backs off the same way (per peer, counted apart from the peer's own address's
failures) and is tried at the peer's own address after three refusals; a homeless peer handed
over because the last will fired gets 100 rounds to name an address first; the treasury's EVR
is given up after five rejected bequests, the XAH is sent for 0.1 XAH less each attempt, twenty
rounds apart, until it lands or is not worth sending. None of this is configurable.

## `xahau`

| key | default | meaning |
|---|---|---|
| `enabled` | `true` | `false` runs the connector without a ledger: no facts, no settlement, `masterAddress` forced to `null`. Used by the local development cluster together with `devFaucetDrops`. |
| `network` | `mainnet` | `mainnet` or `testnet` (`devnet` is accepted but has no network id yet): selects the Xahau network id (21337 / 21338) and the built-in ledger definitions. |
| `rippleServer` | `null` (network default) | WebSocket endpoint the nodes query, e.g. `wss://xahau.network`. |
| `factsEvery` | `5` | Observe the ledger (balances, channels, EVR line, transaction results, the lease fact) and vote on it every this many rounds; also whenever a settlement is pending. Deployed: 3. |
| `nomadEvery` | `10` | Run everpocket's Nomad housekeeping (prune, grow) every this many rounds. |
| `momentSec` | `3600` | Length of an Evernode moment, used for the lease fact only until the Nomad phase has read the live value (and the moment clock's base) from the Evernode registry. Each node caches that next to its diagnostics file, outside consensus state, votes it with the facts, and the core keeps the agreed value in state (`clock`), which nodes without a cache of their own then use — so every node derives the same fact. |

## `xrpl` (optional secondary ledger)

Enable alongside `xahau` on cross-ledger bridge clusters to settle native `XRP` channels/payments and XRPL IOUs (omitting `NetworkID` on XRPL transaction envelopes as required by XRPL mainnet/testnet):

| key | default | meaning |
|---|---|---|
| `enabled` | `false` | `true` enables the secondary XRPL `XrplContext` in `XahauBridge`. |
| `network` | `testnet` | `mainnet` or `testnet`. |
| `rippleServer` | `null` | XRPL WebSocket endpoint (e.g. `wss://xrplcluster.com` or `wss://s.altnet.rippletest.net:51233`). |
| `masterAddress` | `null` | The cluster's XRPL multisig vault address (propagated to `connector.xrplAddress`). |

## `nomad`

Passed to everpocket's `NomadContext`, which keeps the cluster's membership from the master
account: prunes dead nodes and acquires replacements from `preferredHosts`. Its own lease
renewal is switched off — the contract renews leases itself (`leaseExtendAheadMoments`,
`leaseExtendMoments` above), because everpocket's renews one node per housekeeping round in
cluster order and lets one host that will not take the payment block all the others. The keys
are everpocket's own:

| key | example | meaning |
|---|---|---|
| `targetNodeCount` | `7` | Cluster size to maintain (also the number of signers; 7 = 5-of-7 BFT quorum). |
| `hostMetadata` | `{ "rHost1…": { "domain": "…", "ip": "…" } }` | Optional host operator/IP metadata written by `deploy/testnet/hosts.js` (`out/hosts-meta.json`), used by `SelfRenewingNomad.grow()` to enforce operator-domain and `/24`-subnet diversity when acquiring replacement nodes, and by `assessQuorumTrust`. |
| `strictDiversity` | `false` | When `true`, `Nomad.grow()` skips acquiring a replacement if no preferred host satisfies operator/subnet diversity rather than falling back. |
| `lifeIncrMomentMinLimit` | `4` | Only used for nodes everpocket acquires itself: the least initial life they are bought (a random amount between this and `maxLifeMomentLimit`). Renewals of running nodes no longer depend on it. |
| `maxLifeMomentLimit` | `12` | Maximum life, in moments, for nodes the cluster acquires itself; nodes created by evdevkit carry no maximum. |
| `preferredHosts` | `["rHost1…", …]` | Host accounts to acquire from, in order; the Evernode kit fills this from `hosts.<network>.txt`. |
| `instanceCfg` | `{ "config": { "log": { "log_level": "inf" } } }` | HotPocket instance configuration for newly acquired nodes. |

Set `nomad` to `null` to run without self-management (the local ledger soak test does this).

## HotPocket settings that matter to peers

Not in this file but in the HotPocket override (`hp.cfg.override`, `deploy/testnet/hp.cfg.testnet.override`):
`consensus.roundtime` 2000 ms (overridable via `--roundtime <ms>`), `consensus.threshold`
66 (exact **5-of-7** on 7-node clusters — `5/7 = 71.4% ≥ 66%`, `4/7 = 57.1% < 66%` — while also
preserving **2-of-3** on 3-node clusters — `2/3 = 66.7% ≥ 66%`), `round_limits` (4 MiB caps on
user input, user output and NPL output per round; the wire protocol's own 64 KiB per-input cap
is stricter), and `mesh.msg_forwarding` / `peer_discovery` so nodes that cannot reach each
other directly still form a mesh. HotPocket's own `round_limits.exec_timeout` (5 minutes on the
hosts) is how long one round may run before the node gives up on the contract — a round that
hits it is a fault, and the diagnostics exist to find why.
