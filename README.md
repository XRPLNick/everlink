# Everlink

An Interledger connector that nobody runs.

The connector is a [HotPocket](https://docs.evernode.org/) smart contract hosted on
[Evernode](https://evernode.org/): every node of the cluster executes the same deterministic
code, the cluster collectively owns a Xahau multisig account (one signer key per node, and a
quorum of them — 2 of 3 on the mainnet run — has to sign every transaction), peers pay for what
they use through ILP fees, and the contract pays for its own hosting by extending its Evernode
leases in EVR from that account.

**Status: running on Evernode mainnet, paying for its own hosting.**

*3 September 2026.* Alice paid Bob 1 XAH through a three-host cluster with the unmodified
`ilp-protocol-stream`; the cluster redeemed her channel, paid Bob out and closed the channel,
every transaction signed 2-of-3 under consensus. A second cluster bought itself nineteen more
hours of hosting unasked, and its master key was retired: nobody controlled its account.

*4 September.* That cluster renewed one lease and not the other two, and died with its account
frozen — nobody's money ([why](docs/proof.md#day-two-how-the-second-cluster-died)). The renewal
loop was rebuilt so one host cannot hold up the others; a new cluster renewed all three of its
leases in its second minute ([hashes](docs/proof.md#day-two-evening-a-new-cluster-renews-its-own-leases-in-its-second-minute)).

*5 and 6 September.* It renewed all three again on each day, with nobody watching
([day three](docs/proof.md#day-three-the-cluster-renews-itself-with-nobody-watching),
[day four](docs/proof.md#day-four-and-again)). Its master key stays in a person's hands for now.

*6 September, evening.* A fourth cluster went up with the code that has a steward and a pool,
renewed its leases in its first minute, took a provider's 1 XAH into the pool and paid her out
at the pool's value, and carried a 1 XAH STREAM payment whose fee was the pool's first income
([hashes](docs/proof.md#day-four-evening-the-twelfth-cluster-and-the-pool-with-real-money)).
That payment caught a bug — the nodes believed a false "failed to submit" report and tried to
redeem a claim twice — so submission reports are now voted and never believed over the ledger
([money.md](docs/money.md#paying-out)); the cluster running tonight predates the fix.

*7 September.* Three more clusters went up on the peering code — a threshold key held in
shares by the nodes, channels the cluster opens itself, and the link between clusters — each
generating its key and publishing it in its account's Domain
([day five](docs/proof.md#day-five-7-september-three-clusters-on-the-peering-code-and-the-carry-that-never-was)).
The first cross-cluster payment did not go through: the first attempt found that neither
cluster spoke first, the second that HotPocket drops the input of a user who leaves before a
ledger takes it — which a one-round contract process always does — so the link's pushing half
had never delivered anything. Pinned by a probe, rebuilt the same night as a page the
neighbour reads ([peering.md](docs/peering.md#the-carry-that-never-was)), and two more clusters
went up on that: **at 07:08 UTC Alice at the seventeenth cluster paid Bob at the sixteenth
0.5 XAH over STREAM** — three packets across the two clusters, each a claim on the channel one
cluster had opened to the other under its threshold key, both clusters' books agreeing after
([the night](docs/proof.md#day-five-night-the-sixteenth-and-seventeenth-clusters-and-the-first-payment-across-two-clusters)).
The payment also caught a rule that gave a fulfilled packet away when a round missed the
receiver's connection; that sweep is gone.

Every mainnet transaction, with hashes and signers, is laid out for independent checking in
[docs/proof.md](docs/proof.md), with a packet-level trace of a payment through the cluster
([docs/proof/stream-trace.txt](docs/proof/stream-trace.txt)); the deployment transcript is in
[deploy/testnet/README.md](deploy/testnet/README.md). 65 tests (`npm test`) cover the core, the
simulator, the plugin with STREAM end-to-end, the production bridge and two clusters peering;
the local `hpdevkit` run is in `deploy/local/`.

```
npm install --ignore-scripts      # blake3 (a hotpocket-js-client dep) tries to download a native build otherwise
npm test                           # core, simulator, plugin + STREAM end-to-end, production bridge, round diagnostics
npm run demo                       # narrated run: pay, settle, pay the hosts
```

**Documentation** for developers connecting a peer — getting started, the peer protocol, the
plugin API, the money model, configuration, troubleshooting — is in [docs/](docs/README.md).
The next shape — clusters as each other's peers, a network instead of a hub, each cluster
signing as one key and funding the other through a payment channel — is designed in
[docs/peering.md](docs/peering.md) and §12 of the design note, and built: two simulated
clusters on one mock ledger carry a payment from Alice at one to Bob at the other, settling
between themselves by claims that ride with the packets. The first mainnet pair to try it
(7 September 2026) found the link's pushing half could not work on HotPocket, and the link
was turned around the same night (§"The carry that never was"); the mainnet proof waits for
two clusters that both run that.

## What it does

```
        Alice (ilp-plugin-hotpocket)                          Bob (ilp-plugin-hotpocket)
             │  {"t":"ilp", id, ILP Prepare}                        ▲
             ▼                                                      │ forwarded Prepare
   ┌──────────────────────── HotPocket user channel ─────────────────────────┐
   │          Everlink — one contract, N nodes, one consensus round          │
   │  facts (voted) ─► process inputs ─► sweep expiries ─► plan settlement   │
   │  balances │ pending packets │ channels & claims │ payouts │ treasury    │
   └────────────────────────────┬────────────────────────────────────────────┘
                                │ multisigned PaymentChannelClaim / Payment / OfferCreate
                                ▼          + lease renewals in EVR, one node per round
                     Xahau: cluster's multisig account   ─► an heir cluster, when one is named
```

* **Routing.** Peers are HotPocket users; their ILP address is `<prefix>.<user public key>`.
  Prepares are forwarded to the addressed peer minus a basis-point fee, replies flow back
  under the same id, expiries are enforced against the consensus timestamp. ILDCP is served so
  unmodified `ilp-protocol-stream` works on both ends.
* **Funding in.** A peer opens a Xahau payment channel *to* the connector's account and streams
  signed claims. Claims are verified in-contract (pure crypto), credited immediately, and
  redeemed on-ledger in batches or the moment the owner starts closing the channel.
* **Paying out.** Once a peer is owed more than a threshold (or asks), the cluster multisigns
  a Payment to the peer's Xahau address — only from funds already on the ledger, never from
  unredeemed claims. A peer that asks (`settle_to` with `channel: true`) is paid by **claims**
  instead, on a channel the cluster opens to its address under its threshold key: the nodes
  sign each payout together in the round that plans it, no transaction, no fee, and the peer
  redeems on the ledger when it likes ([docs/money.md](docs/money.md#paying-out-by-claim-the-connectors-own-channels)).
  Simulator only so far.
* **Self-funding.** Fees accrue in XAH. The treasury keeps an EVR reserve, buying EVR on the
  Xahau DEX from free equity; the contract renews each node's Evernode lease itself — the most
  urgent node first, one per round, a host that refuses the payment backing off on its own so
  it never holds up the others — and everpocket's `NomadContext` replaces dead nodes from the
  same account.
* **Nothing lent.** A peer can only send what it has prepaid (plus a 0.01 XAH probe credit so
  receivers can run STREAM's rate probes — 1 XAH of it in all, ever). A peer's exposure to the
  connector is bounded by the payout threshold; the connector's custodial exposure is its float
  plus unredeemed claims.
* **A last will.** Every ledger observation carries the time at which the signer quorum's
  Evernode leases run out. If that comes within half an hour and the cluster has not managed to
  extend them, it stops taking money, redeems every claim and pays every peer out — to its
  payout address, or back to the account that funded its channel — while its nodes can still
  sign. Not exercised on mainnet; proven in the simulator ([docs/money.md](docs/money.md#if-the-cluster-dies-the-last-will)).
* **An heir, not an admin.** The only change a person can make to a running cluster is to tell
  it which cluster inherits it. One key — the steward's — can send that one message; every peer
  is told and has a week to leave; then the cluster redeems every channel, sends each balance to
  the heir's account under the peer's own key (the heir credits it to the same key, so peers keep
  their balances without doing anything), bequeaths its treasury, and stops renewing its leases.
  The steward never decides where a peer's money goes. Not exercised on mainnet; proven in the
  simulator with two clusters on one ledger ([docs/money.md](docs/money.md#succession-the-heir)).
* **Liquidity providers, without a say.** Any peer can turn balance into shares of the pool —
  the connector's own money: ledger balance and unredeemed claims, less what it owes and the
  ledger reserve — and sell them back at what the pool is then worth. Fees raise every share,
  hosting lowers it; the cluster holds shares for the float it began with, so nobody buys the
  deployer's money. A sale may only turn into balance what the connector could pay out at once
  without touching its operating reserve; in a wind-down or hand-over providers are settled
  last, all at one price. No parameter, no vote, no voice in who inherits. One round trip on
  mainnet (a 1 XAH deposit, sold back and paid out, 6 September); the rest proven in the
  simulator ([docs/money.md](docs/money.md#liquidity-providers-shares-of-the-pool)).
* **One key, held in shares.** The nodes generate a threshold Ed25519 key among themselves
  (FROST, RFC 9591 — the `@noble/curves` implementation the contract already bundles), two of
  three to sign, the public half voted into state and reported by `info`, a fresh key whenever
  the set of nodes changes. Its signatures verify as any Ed25519 signature does, so the cluster
  can sign a Xahau payment-channel claim of its own: a peer that asks is paid by claims on a
  channel the cluster opens to its address, instant and fee-free
  ([docs/money.md](docs/money.md#paying-out-by-claim-the-connectors-own-channels)). Simulator only so far.
* **Clusters as each other's peers.** With the key, another cluster is a peer like anyone:
  known by its account, whose `Domain` names its key and its nodes; funded here by a channel
  from its account and a claim that rides with every packet; everything either says to the
  other in a page its key signs and the other's nodes read and vote in as facts — nothing is
  pushed but a hello, since HotPocket keeps no input from a user that leaves, and a contract
  process leaves every round. Each keeps its own book of its money at the
  other, which the other's signed word can lower and never raise, and what a neighbour holds
  unearned is capped — the most its lie could cost, once. Addresses carry the account
  (`g.everlink.<account>.<key>`); a packet for another account's peers goes to that cluster.
  Proven in the simulator, two clusters on one ledger, Alice at one paying Bob at the other
  ([docs/peering.md](docs/peering.md)); mainnet next.

## Layout

```
contract/            the HotPocket contract (bundled with ncc for deployment)
  src/core/          deterministic core: connector.js (rounds), ilp.js, claims.js, codec.js, state.js
  src/round.js       one consensus round: inputs -> facts -> core -> intents -> outputs -> persist
  src/adapters/      xahau-bridge.js (everpocket: votes, multisig, lease renewals, Nomad prune/grow), npl-vote.js
  src/index.js       HotPocket entry point (hotpocket-nodejs-contract)
  everlink.config.example.json, hp.cfg.override
plugin/              ilp-plugin-hotpocket: the ilp-plugin interface over the HotPocket user channel
sim/                 in-process HotPocket simulator + mock Xahau (channels, multisig, DEX, leases)
test/                unit, simulator, STREAM end-to-end and production-bridge tests
deploy/              local (hpdevkit) and Evernode (evdevkit) kits; deploy/windows/ has the double-click launchers
docs/                documentation (start at docs/README.md), design document, proof.md and the evidence
```

## Peer protocol (JSON over the HotPocket user channel)

| peer → connector | meaning |
|---|---|
| `{"t":"ilp","id":…,"p":<base64 packet>}` | a Prepare to route, or a Fulfill/Reject answering a forwarded Prepare |
| `{"t":"claim","ch":…,"amt":…,"sig":…}` | signed payment-channel claim (cumulative drops) |
| `{"t":"settle_to","addr":"r…","tag":n}` | where to pay this peer out |
| `{"t":"withdraw"}` | pay out now (≥ `minPayoutDrops`) |
| `{"t":"lp","deposit":…}` / `{"t":"lp","withdraw":…}` | balance into shares of the pool, or shares back into balance (`"all"` for everything) |
| read requests `info` / `balance` / `channels` / `pool` | answered from state, no mutation |

Outputs: `ilp`, `claim_ack`, `payout {submitted|validated|failed}`, `last_will`, `successor`, `inherited`, `lp`, `ack`, `err`.

## Design choices worth knowing

* **Determinism first.** `processRound()` is a pure function of `(state, config, round input)`.
  Anything non-deterministic — ledger queries, transaction results — enters only as *facts*
  the cluster has voted on over NPL. The simulator hashes every node's state after every round
  and fails on the first divergence; the tests include a deliberate fork.
* **Two rounds per hop.** A packet crosses the contract in two consensus rounds (Prepare in /
  out, Fulfill in / out). Throughput comes from batching many packets per round, not from
  per-packet speed; `minExpiryWindowMs` must exceed two rounds.
* **Hub, not mesh.** Contracts cannot deterministically dial out, so every peer connects in.
  Routes are the connector's own peers only (no route announcements = no hijacking).
* **Control.** No admin key exists in the protocol: no upgrade message, no privileged peer, no
  parameter change at runtime. Hosts can only co-sign what consensus produced. That maps onto
  the "non-controlling developer or provider" test in the Blockchain Regulatory Certainty Act
  (S.3611 / CLARITY §604) — a design goal, not legal advice.

## Known gaps

* **Staying alive is two days old.** Two earlier mainnet clusters died at a renewal; the rebuilt
  loop has renewed a cluster's three leases three days running, twice with nobody watching. Not
  yet a habit.
* **Succession has run only in the simulator.** It is the upgrade path — the heir inherits the
  balances, the treasury and the homeless — but it has not been exercised on mainnet, and the
  predecessor cannot tell good code from bad: an heir is named by build hash after living on its
  own for days. The third mainnet cluster predates succession and can only end by its last will;
  the fourth has a steward.
* **A fast death is not covered.** The last will pays everyone out while a quorum can still sign,
  which handles leases that cannot be renewed; it cannot handle every node lost inside a half
  hour, or a bug that stalls consensus. With the master key retired, nothing else can move funds.
* **The pool is unaudited and small.** One round trip on mainnet, the rest in the simulator;
  capped at 20 XAH. A share is worth exactly what the pool is, nothing guaranteed.
* **Deployment is not reliable.** One deployment on the hour's best-ranked hosts never formed a
  mesh, for reasons the tooling cannot see; the same procedure on known hosts came up at once
  ([why](deploy/testnet/README.md#tenth-deployment-1730-utc-4-september-the-mesh-never-formed)).
* **Single asset, single channel.** XAH only (multi-asset needs per-asset ledgers and a rate
  source); one channel per peer direction, no channel key rotation.
* **everpocket's own bookkeeping** (`transactions.json`) is written from unvoted ledger queries.
* **Your key is your account.** Lose the HotPocket key, lose the credit; there is no one to ask.

## License

MIT — see [LICENSE](LICENSE).
