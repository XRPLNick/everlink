# Troubleshooting

What you will see, what it means, what to do. Messages are quoted as the plugin surfaces them
(ILP reject code and message, `claim_ack.reason`, or `err.reason`).

## Connecting

**`could not connect to the connector cluster`** — none of the `servers` accepted a WebSocket.
Check the endpoint is a *user* port (`wss://host:userPort`, from `cluster.json`), that the lease
has not expired (an Evernode instance disappears with its lease; the mainnet demo cluster lived
four hours), and that nothing between you and the host blocks the port. Hosts that are up on the
ledger but unreachable on their instance ports exist; the Evernode kit's `hosts.js` probes for
exactly that before leasing.

**`submit: client had no connection, waiting for it to reconnect`** (in your `log`) — the
client is between connections; submissions are retried for up to 10 s. Harmless if it clears;
if it repeats, the node is flapping — connect to another node of the same cluster.

**Read requests hang or time out** — the node is up but the contract is not answering read
requests, which happens when the cluster is not closing ledgers (consensus stalled, or the
contract is stuck in a round). Ask the operator to run the status check
(`node deploy/testnet/run.js --network mainnet --stage status`), which shows each node's ledger height and the contract's
diagnostics.

## Funding

**`channel not (yet) observed on ledger`** — the cluster observes the ledger every `factsEvery`
rounds (every 9 s as deployed); your channel was created after its last look. Retry for up to
a minute. If it never clears: the channel's `Destination` must be exactly the connector's
`masterAddress` (from `getInfo()`), on the same network the cluster watches.

**`bad signature`** — the claim was signed with a key other than the channel's `PublicKey`, or
over the wrong data. `sendClaim` signs correctly when given the private key that matches the
channel's public key; if you sign elsewhere, the signing data is `encodeForSigningClaim({ channel,
amount })` from `ripple-binary-codec`, amount as a string of drops.

**`claim amount must exceed previous claim`** — claims are cumulative. Read
`getBalance()`/`channels` or the `last` field in the ack and claim more than that.

**`claim exceeds channel funding`** — you asked for more than the channel holds. Fund the
channel further with `PaymentChannelFund` first.

**`settle delay too short`** — recreate the channel with `SettleDelay ≥ minSettleDelaySec`
(returned in the ack; 3600 by default).

**`channel is bound to another peer`** — someone (perhaps you, under a different HotPocket key)
already claimed on this channel. Use that key, or open a new channel.

**`claim must prove the channel key`** / **`bad binding`** — the first claim on a channel must
carry `bind`, the channel key's signature over your own HotPocket key. The plugin makes it when
you give `sendClaim` the `privateKey`; if you sign claims elsewhere, sign the binding data too
(`signBind`) and pass it as `bind` at least once. `bad binding` means the proof was made for a
different key than the one you are connected with.

**The claim was accepted but `getBalance()` still shows `0`** — you connected `getBalance()`
with a different plugin/key than the one that sent the claim. Balances hang off the HotPocket
key, not the Xahau account.

## Paying

**`T04 insufficient prepaid balance; send a payment-channel claim`** — the packet amount exceeds
your balance plus the 0.01 XAH probe credit. Expected for STREAM's large rate probes (10⁹
drops) — the library takes it in stride; for real packets, claim more. With `… and the probe
credit is used up`, the cluster's lifetime budget for that credit (1 XAH) is spent: an unfunded
peer cannot even probe until debts are repaid — fund a small balance with a claim.

**`F08 packet exceeds maximum amount`** — above `maxPacketAmount` (1 000 XAH). Also expected for
STREAM's largest probe (10¹² drops); STREAM reads the limit from the reject and sizes its
packets accordingly.

**`R02 insufficient timeout`** — the Prepare expires less than two `minExpiryWindowMs` after the
consensus timestamp (16 s as deployed). Use expiries of 30 s or more (STREAM's default), and
make sure your clock is roughly right: expiry is judged against the cluster's agreed time.

**`T01 no route to that cluster yet: looking it up`** — the destination names another
cluster's account (`g.everlink.<account>.…`) that this cluster has not met: it is reading the
account's `Domain` for its key and endpoints, which takes a round or two. STREAM retries by
itself. **`F02 that account is not a cluster this connector can reach`** — the account has no
Everlink `Domain` (or the lookup found none; it is tried again after a thousand rounds).
**`T01 neighbour is not present`** — the cluster is known but has not been heard from within
`clusterPresenceRounds`: its nodes are down, unreachable, or it has not read this cluster's
mailbox for it lately. Right after a lookup this is normal for a few rounds: the two clusters
greet each other with signed heartbeats and each becomes present to the other when its greeting
verifies (about ten rounds in all); STREAM retries by itself. **`T04 no float at the neighbour yet …`** / **`… being topped up`** —
this cluster is opening or funding its channel to that cluster, a ledger transaction away:
retry in a few rounds. **`T04 the cap on what the neighbour may hold of ours is reached`** —
`neighbourBalanceCapDrops` of this cluster's money is free or in flight at that cluster (or
was kept by it); smaller packets, or wait for the ones in flight. **`T04 neighbour's books do
not match ours (…)`** — that cluster refused a claim for good, or kept more of this cluster's
money than the cap allows: nothing goes through it for four hundred rounds, or ever. `info`'s
`peering.neighbours` shows each neighbour's books, channel and any mismatch
([money.md](money.md#peering-money-at-a-neighbour)).

**`R00 transfer timed out`** (from the connector) — the destination never answered before the
outgoing expiry. Usually the receiver's data handler was slow or its connection dropped; nothing
was charged.

**`R00 no reply from connector before expiry`** (from `local.plugin`) — the plugin gave up
waiting for the cluster's reply. The round carrying your packet did not complete in time —
the cluster is slow or stalled. Nothing was charged; check the cluster's status.

**`T01 peer is not connected`** — the destination peer had no connection to the cluster in
the round your packet arrived. The receiver must be connected to be paid; a packet already
forwarded to it is held until its expiry whatever its connection does in between.

**`F02 destination not reachable through this connector` / `unknown peer`** — the destination
address does not start with the connector's prefix, or names a public key the connector has
never seen. A receiver becomes known on its first input (a STREAM server sends an ILDCP request
on start-up, which is enough).

**`F99` rejects with no message, in bursts** — STREAM's exchange-rate probes, answered by the
receiving library on purpose (its conditions are deliberately unfulfillable). Not an error.

**`T99 Shutting down server`** — the receiver's STREAM server was closed while packets were in
flight. Normal at the end of a payment.

**A payment of `N` delivered less than `N`** — the connector's fee (`feeBps`, rounded up per
packet, plus `feeFlat`); STREAM's `slippage` setting must allow for it (0.02 is ample).

**Everything takes ~10–30 s** — by design: two consensus rounds per hop at 3 s per round, and a
round that also observes the ledger takes a second longer. Throughput comes from many packets per
round, not from per-packet latency.

## Getting paid out

**No payout although the balance is above the threshold** — set a payout address
(`setPayoutAddress`); without one nothing is planned. Then check `getBalance().pendingPayout`.

**`err: set a payout address first (settle_to)`** on `withdraw` — same fix.

**`withdraw()` acknowledged but nothing happens** — the balance is below `minPayoutDrops`, or
the account has no free funds on the ledger yet ("payout … deferred: waiting for redemptions"
in the node's notes); the payout is planned as soon as a redemption lands. Wait a few rounds.

**I asked for claim payouts (`channel: true`) and got a Payment** — the connector has no
threshold key yet (`getInfo().thresholdKey` is `null`: its nodes make one in their first
rounds), or the account cannot afford a channel just now (it opens one for `outChannelDrops`
plus fee and reserve), or the channel is on its way (a round or two: `getBalance().outChannel`
appears when it is), or three channels to your address never appeared on the ledger and the
connector gave up (`channel_refused`: an account that does not exist yet, one that requires a
destination tag, deposit authorisation).

**A `claim` payout came, but my ledger balance did not change** — a claim is yours to redeem:
submit `claimRedemptionTx(...)` with your own account (each claim covers all before it, so the
latest is enough). Do it before any expiry you are told about (`channel_closing`), and before
you change your payout address or go back to Payments — the connector closes the channel then,
and a claim on a closed channel is worth nothing, while the connector has counted it as paid.

**`channel_closed` with `unredeemed` above zero** — that is what you held and never redeemed.
It is gone: the channel expired a settle delay after the connector asked to close it.

**`payout failed` with a `tec…` or `tem…` code** — the Xahau transaction was rejected (for
example an unfunded destination below reserve, `tecNO_DST_INSUF_XRP`); the amount is back in
your balance. The connector waits before trying again (`retryAfterRounds`: 20 rounds, doubling
per failure); `setPayoutAddress` with a different address clears the wait. Fix the destination and
`withdraw()` again. `reason: submission lost` means the round that planned it died before the
transaction went out — or its submission was reported failed and the ledger never showed it
within its window (80 ledgers, about five minutes); nothing was sent, the balance is back, and it is planned
again at once (no backoff). A payout can therefore sit `planned` for some minutes with neither
`submitted` nor `failed`: the cluster is asking the ledger before it believes a failure report.

**`withdraw()` acknowledged, then nothing for a few minutes** — see the previous entry: a
submission the nodes reported as failed is checked against the ledger before anything is
refunded or retried. `getBalance().pendingPayout` shows the payout still planned; the node's
events (`node deploy/testnet/run.js --network mainnet --stage events`) show the report and, later, what the ledger said.

**`F02 connector is winding down` / `claim_ack … connector is winding down` / a `last_will`
event** — the cluster's hosting is about to lapse and it could not extend it, so it is executing
its [last will](money.md#if-the-cluster-dies-the-last-will): no new packets or claims, every
balance paid out. Yours goes to your payout address, or to the account that owns the channel you
funded from; if you have neither, set a payout address now — it is honoured within a round for
as long as the cluster can still sign. `getInfo()` shows `winding`, the `lease` deadline and, once
it is over, `winding: false`.

**A `successor` event / `F02 connector has handed over to its successor at r…` / `claim_ack …
connector has handed over to its successor`** — the cluster has an [heir](money.md#succession-the-heir).
While the event says `announced`, nothing changes yet: you have until `deadline` to withdraw if
you do not want to follow; do nothing to follow. Once it says `handing-over` or `done`, this
connector takes no more money, your balance is on its way to the heir's account under your own
key (or to your address, if you had asked to withdraw), and you reconnect to one of the heir's
`nodes` with the same keys — `getInfo()` there shows `predecessorAddress`, `getBalance()` lists
what you `inherited`. Channels to the old account can be closed; the heir needs a channel of its
own and a `settle_to` of its own. If you missed the event, `getInfo()` on the old cluster shows
`successor` for as long as its hosts keep it alive.

## Providing liquidity

**`lp … reason: the pool is not that liquid now`** — a sale may only turn into balance what the
connector could pay out at once beyond everything it owes, keeping its operating reserve;
`sellableShares` says how many of your shares would sell right now. Sell that many
(`withdrawLiquidity('all')` does), and the rest later — the pool's liquidity grows with every
fee and every redemption — or leave them for the cash-out at the end. Your shares are worth
what `getPool().yourValue` says either way.

**`lp … reason: the pool is full`** — the cluster's cap (`lpMaxPoolDrops`, 20 XAH on the
mainnet deployments) would be exceeded; a smaller deposit may fit (`cap` less `poolValue`).

**`lp … reason: the pool has no value now`** — the connector owes more than it holds above the
ledger reserve, or holds exactly that; a deposit would be eaten by the deficit and a sale has
nothing to sell for. Wait for fees or redemptions, and look at `getPool()` first.

**An `lp` event with `cashedOut: true`** — the cluster is winding down or handing over; every
peer's balance was settled and your shares were then sold at the pool's value into your
balance, which is going out with the rest: to your payout address (or the account that funded
your channel) in a wind-down, to the heir under your key in a hand-over. Nothing to do.

**`depositLiquidity` / `withdrawLiquidity` rejected with `no answer from the connector`** — the
input was accepted but no `lp` output came back within 30 s: the cluster is stalled or your
connection dropped mid-way. `getPool()` and `getBalance()` show whether it went through; do not
repeat a deposit blindly.

**`plugin is disconnected` / `plugin not connected` right after a payment** — `ilp-protocol-stream`
disconnects the plugin when the connection ends (`conn.end()`) or the server closes. Call
`plugin.connect()` again; nothing was lost.

**`conn.end()` never resolves** — the receiver's server was closed first, so the close handshake
has nobody to answer it. End the connection before closing the server.

## Identity and keys

**"My balance vanished"** — you are connecting with a different HotPocket key. Balances are
keyed by the ed25519 public key; a regenerated key is a new, empty peer. Restore the old key
(`HotPocket.generateKeys(hexPrivateKey)`) and the balance is where you left it. There is no
recovery without the key.

## For operators

**Is the cluster renewing its own leases?** `node deploy/testnet/run.js --network mainnet --stage status` prints, per node, until
when its hosting is paid and the renewal bookkeeping (attempts, backoff). The node's own
history of every renewal is in its diagnostics: the read request
`{"t":"diag","events":500,"filter":"lease|nomad"}` returns the last 500 matching event lines
(default 60 lines, all events; at most 2 000). A host that keeps refusing shows as `renewal
failed: Host is not active.` (the Evernode registry has it inactive) or `renewal rejected:
tec…`; the other nodes are renewed regardless. A `renewal failed: … No enough signatures`
in a cluster's first minutes is the multisign election running before the other nodes have
joined the mesh; the backoff retries it.

**The cluster never came to life after `cluster-create`** — the primary node ran a round or
two and stopped, the other nodes answer no read request and report a UNL of one node (the
primary), ledgers do not move. evdevkit hands the contract to the primary alone and expects
the others to have synced with it in the thirty seconds before; when they have not, nothing
can push the bundle to them afterwards (their user keys are discarded). Run
`node deploy/testnet/run.js --network mainnet --stage probe`: if every peer port answers, it is not a firewall, and the only cure
found so far is to deploy again — passing `--prefer-hosts` puts hosts known to have
formed a mesh first. Do not read much into HotPocket's `peers` count in the status line: a
node in consensus with the other two has reported `peers 0`.

**Naming an heir** (`node deploy/testnet/run.js --network mainnet --stage succeed`, `deploy/testnet/succeed.js`) refuses to send
anything when the heir does not answer for the expected account, reports no build hash (code
from before succession), expects a different predecessor (`EVERLINK_PREDECESSOR` was wrong at
its deployment — redeploy it, nothing can be undone on the heir's side later), or when the
predecessor's steward is not this machine's user key. `not the steward` from the cluster means
the same. `too late: payments to the heir are in flight` on a cancel: wait a round or two and
try again; `too late: N payment(s) have reached the heir` means the hand-over is past undoing.
The status script prints each cluster's build, steward, heir and predecessor.

**Two clusters do not find each other** — each publishes `everlink:<ED key>;<endpoints>` in
its account's `Domain` (`info.peering.domain`; `null` until the threshold key exists, the
endpoints are known from `cluster.json` and the `AccountSet` has landed, a few rounds after
the key). A neighbour is looked up when a packet names its account, when a channel from it
appears, or when a node of it says hello; `info.peering.neighbours` lists what was found,
with `present` — false while no signed page head of its has arrived within
`clusterPresenceRounds` — and `page`: how many entries wait for it to read, how many are not
signed yet, the round of the head its nodes read, how far its page has been taken. Endpoints
must be reachable from the other cluster's hosts (`wss://<domain>:<userPort>`, the same
ports peers use); a neighbour whose nodes have moved is read again when its page fails to
verify, when a channel of its appears under another key, and every thousand rounds. A page
head or entry that does not verify is dropped by the bridge before the vote and by the core
after it, so a lying node of a neighbour's costs a round, never a fact. Each node's
diagnostics (`{"t":"diag","events":200,"filter":"neighbour|hello|peering"}`; the status
launchers print them) show the reads, the hellos and why they failed: "does not know us yet"
means the neighbour has not read our Domain — a hello is on its way, one node per round,
each staying up to nine seconds for the neighbour's ledger to take it (`hello to … taken in
its ledger N`); "no signed head yet" that it knows us and its key is signing.

**A neighbour never receives what this cluster sends** — it does not, and it is not meant to:
nothing is carried between clusters since 7 September 2026, when a probe against the
thirteenth mainnet cluster (`deploy/testnet/carry-probe.js`, `--stage carry-probe`)
showed that HotPocket drops the input of a user who disconnects before a ledger takes it,
which a one-round contract process always does. The neighbour reads this cluster's page
instead; if its nodes cannot reach ours (`page` entries growing, `headRound` still, their
`present` false), it is our endpoints in the Domain that are wrong or unreachable.

The contract keeps per-node diagnostics outside consensus state and answers a read request
`{"t":"diag","probe":true,"layers":true}` with the last rounds' timings and phases, crash
traces, a DNS/TCP/TLS/WebSocket/xrpl/evernode connectivity probe run in a child process, the
node's process and directory information and its `patch.cfg`. `deploy/testnet/status.js`
(`node deploy/testnet/run.js --network mainnet --stage status`) collects it from every node; `deploy/local/diag-local.js` does the
same for the local cluster. Common findings, from the seven deployments that failed before the
one that worked, are written up in [deploy/testnet/README.md](../deploy/testnet/README.md).
