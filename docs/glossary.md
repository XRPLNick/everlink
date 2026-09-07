# Glossary

**Bequest** — The last act of a hand-over: the predecessor's own treasury (its EVR and its XAH
above the ledger reserve) sent to the heir's account with an `everlink/bequest` memo, after every
peer's balance has gone. Nobody's money but the cluster's.

**Build hash** — The SHA-256 of the contract code a node runs, reported in `info` as `build`;
what a steward names an heir by and what a peer compares with a published release.

**Claim (payment-channel claim)** — A signature by a Xahau payment channel's owner authorising the
channel's destination to draw a cumulative amount. Off-ledger until redeemed. Everlink peers fund
their balance by sending claims to the connector; the connector redeems them with
`PaymentChannelClaim` transactions.

**Cluster** — The set of HotPocket nodes running one contract instance in consensus. For Everlink,
three Evernode hosts on the mainnet run; every node runs the same code on the same inputs and
co-signs the same transactions.

**Condition / fulfillment** — ILP's hashlock: a Prepare carries a 32-byte condition; the packet is
paid only if the receiver returns the 32-byte preimage whose SHA-256 equals it. The connector
checks this on every Fulfill.

**Consensus round** — HotPocket's unit of time: the nodes agree on the set of user inputs, run
the contract on them, and agree on the outputs and the resulting state hash. 3 s on the deployed
configuration. A packet crossing the connector costs two rounds per direction.

**Drops** — The smallest unit of XAH: 1 XAH = 1 000 000 drops. All amounts in the protocol are
drops, as decimal strings.

**Evernode** — The hosting network on Xahau: hosts lease HotPocket instances for EVR per moment.
Everlink's cluster is such a set of leased instances, chosen for reputation, reachability and
operator diversity.

**everpocket** — Evernode's contract library for Xahau-aware clusters: voting over NPL
(`VoteContext`), multisign-and-submit (`XrplContext`), and self-managing cluster models
(`ClusterContext`, `NomadContext`). Everlink's bridge is built on it.

**EVR** — Evernode's token, in which hosts are paid. The connector's treasury keeps a reserve
of it and buys more on the Xahau DEX from fees when it runs low.

**Facts** — What the connector's core is allowed to know about the outside world: account balance,
channels, EVR balance, transaction results. Each node observes them, the cluster votes, and only
the agreed values enter the deterministic core.

**Heir (successor)** — The cluster a running cluster hands everything to when its steward names
it: peers' balances under their own keys, then the treasury. See [money.md](money.md#succession-the-heir).

**HotPocket** — Evernode's consensus engine for smart contracts written in ordinary languages
(here Node.js). Contracts run per round on agreed inputs; users connect over WebSocket
("user channel") and are identified by ed25519 keys.

**HotPocket user / user key** — A client of a HotPocket contract, identified by its ed25519 public
key. An Everlink peer *is* a HotPocket user; its key is its identity, ILP address suffix and the
owner of its balance.

**ILDCP** — Interledger Dynamic Configuration Protocol (RFC 31): a packet to `peer.config` that
asks a connector for one's ILP address, asset code and scale. Answered from configuration.

**ILP / Interledger Protocol** — The packetised value-transfer protocol (RFC 27): Prepare (with
amount, destination, condition, expiry, data) answered by Fulfill (with the preimage) or Reject
(with a code). Everlink is an ILP connector: it forwards Prepares between its peers and relays
the answers.

**ILP address** — Hierarchical name of an ILP node, e.g. `g.everlink.<account>.<public key>`. The
connector's prefix — `g.everlink` plus its own Xahau account, unique and verifiable on the ledger —
plus the peer's HotPocket public key; anything after a further dot is passed through. A packet
for another account's prefix goes to the cluster with that account, if it is a neighbour.

**Inheritance** — A hand-over payment: XAH from the predecessor's account to the heir's carrying a
peer's public key in an `everlink/inherit` memo, which the heir credits to that key once.

**Intent** — A transaction the connector's core wants signed (a redemption, a payout, a close, an
EVR top-up). The bridge has the cluster multisign and submit it; the result comes back as a fact.

**Last will** — What the connector does when the cluster's own hosting is about to lapse and
could not be extended: stop taking Prepares and claims, redeem every channel, pay every peer's
balance to its payout address or back to the account that funded its channel — while the nodes
can still sign. Driven by the lease fact; see [money.md](money.md#if-the-cluster-dies-the-last-will).

**Lease fact** — Part of every ledger observation: every node with the time its Evernode lease
is paid until, and the consensus time at which the signer quorum's hosting runs out, computed
from everpocket's cluster record, the account's SignerList and Evernode's moment clock, and
voted on like every other fact. The core renews leases from it (most urgent node first, one per
round) and runs its last will on it. Shown as `lease` in the `info` read request.

**Liquidity provider** — A peer holding shares of the pool: it deposited balance into the
connector's float, earns the fees and bears the costs pro rata, and sells back at the pool's
value — as much as the connector's liquidity allows at the time. No say in anything; settled
last when the cluster winds down or hands over. See
[money.md](money.md#liquidity-providers-shares-of-the-pool).

**Master account / cluster account** — The Xahau account the cluster controls through its
SignerList: destination of peers' channels, source of payouts and lease payments. `masterAddress`
in the configuration and in the `info` read request.

**Moment** — Evernode's billing period for leases, 3600 seconds (an hour) on mainnet. Leases
are counted in whole moments from the one the instance was created in; the moment clock's base
and length come from the Evernode registry.

**Nomad** — everpocket's self-managing cluster model: the contract itself replaces failed
nodes and adds new signers from the master account. Everlink uses it for that, but renews
leases itself (see *Lease fact*); the `nomad` configuration section is its settings.

**NPL (node party line)** — HotPocket's node-to-node message channel within a round, used by the
cluster to vote on facts and to collect signatures for multisigned transactions.

**Payment channel** — A Xahau ledger object locking XAH from an owner to a destination; the
destination redeems signed claims against it. Everlink's inbound funding mechanism.

**Payout** — A multisigned `Payment` from the master account to a peer's registered address,
made when the peer's balance reaches the payout threshold or on `withdraw` — or, for a peer
that asked (`settle_to` with `channel: true`), a claim on an outbound channel.

**Outbound channel** — A payment channel from the master account to a peer's address whose
`PublicKey` is the cluster's threshold key: the cluster pays that peer by signing claims on it
(a quorum of the nodes signs each one), instant and without a transaction; the peer redeems
on the ledger when it likes. Opened on the first payout, topped up as it is used, closed when
idle, orphaned, under a retired key, or at the end. What it holds beyond the claims signed is
the pool's. The channel to a neighbouring cluster is one of these: it holds the cluster's
float there, spent by a claim with every packet.

**Neighbour (cluster peer)** — Another Everlink cluster that is a peer of this one: known by
its Xahau account, whose `Domain` field names the key it signs with and its nodes' endpoints;
a peer record under that key like anyone's, funded by the claims that ride with its packets on
its channel to this account. Everything it says to this cluster — its packets, its claims,
its answers — waits, signed, in the **page** it keeps for this cluster, which this cluster's
nodes read and vote in as facts, taken once and in order; and everything this cluster says to
it waits in the page this cluster keeps for it, the same way. Nothing is pushed but a
**hello** (`x`): its account, for a cluster that has never heard of it to read its `Domain`. What
this cluster holds of a neighbour's, and what a neighbour holds of this cluster's, are two
books that the neighbour's signed word can lower and never raise; what a neighbour holds of
this cluster's unearned is capped (`neighbourBalanceCapDrops`), which is what its lie could
cost, once. [peering.md](peering.md).

**Peer** — Anyone connected to the connector with a HotPocket key: payer, receiver or both.

**Pool** — The connector's own money, valued: its ledger balance plus its unredeemed claims,
less everything it owes its peers and the ledger's reserve for the account. Divided into shares
once a liquidity provider buys in; the cluster holds shares for the float it began with.

**Predecessor** — The cluster an heir inherits from, named in its configuration; only that
account's tagged payments credit peers.

**Probe credit** — 0.01 XAH the connector extends to every peer beyond its balance so receivers
that never funded anything can send STREAM's (unfulfillable) rate probes; 1 XAH in all over the
cluster's life, after which unfunded peers wait for debts to be repaid.

**Read request** — A HotPocket query answered by one node from agreed state without a consensus
round (`info`, `balance`, `channels`, `diag`).

**Redemption** — The connector turning a claim into ledger balance with a multisigned
`PaymentChannelClaim`.

**Share** — A pro-rata claim on the pool's value, bought with a deposit at the price of the
moment (`deposit × shares ÷ value`) and sold back the same way. Reported in `balance` as
`lpShares` and in `pool`.

**Signer list / quorum** — Xahau's native multisig: the master account lists the nodes' signer
keys with weights and a quorum; a transaction is valid when enough signers sign it (2 of 3 on
the mainnet cluster). evdevkit generates one signer key per node at cluster creation.

**Steward** — The one HotPocket user key allowed to name a cluster's heir, and to do nothing
else; on the mainnet deployments the key the contract was uploaded with.

**Threshold key** — The cluster's one Ed25519 key, held in shares by its nodes (FROST, RFC 9591):
a signature needs a quorum of them, the same 2 of 3 that sign for the account, and verifies
under any Ed25519 verifier — a Xahau payment channel's `PublicKey`, another cluster. The nodes
generate it among themselves over NPL; the public half is voted into state (`info` reports it as
`thresholdKey`); a fresh key is made whenever the set of nodes changes, since a share cannot be
struck off the way a signer can. It is what lets the cluster sign channel claims of its own —
outbound channels — and speak as one peer to another cluster: the entries and heads of the
pages it keeps for its neighbours ([peering](peering.md)). In HotPocket's form (`ed` + the hex of the `ED…`
key) it is the peer key a neighbour knows the cluster by.

**STREAM** — The Interledger transport protocol (RFC 29) used by `ilp-protocol-stream`: connection
set-up, rate probing, splitting a payment into packets, encrypted frames inside the ILP packet
data. Works unmodified over Everlink.

**Tenant** — Evernode's term for the account that leases instances. In the Evernode kit the
tenant account *is* the cluster's master account.

**Xahau** — The ledger Everlink settles on: an XRPL-family network with payment channels,
native multisig and hooks; network id 21337 on mainnet.
