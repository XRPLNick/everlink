# Peer protocol

Peers and the connector exchange small JSON messages over the HotPocket user channel. You
normally never build them yourself — `ilp-plugin-hotpocket` does — but this is the contract
the plugin implements, and anything that can speak to a HotPocket node can implement it too.

## Transport and identity

- A peer connects to any node of the cluster with `hotpocket-js-client` (`wss://<host>:<userPort>`),
  authenticated by its ed25519 key. HotPocket signs every input with that key and delivers
  every output to exactly that user, so the connector never authenticates anything itself:
  **the peer's identity is its HotPocket public key** — `ed` followed by 64 hex characters —
  and everything the connector keeps for a peer (balance, in-flight packets, payout address)
  hangs off that key.
- Three kinds of exchange exist. **Inputs** are submitted to the contract, agreed by consensus
  and processed in the next round; they can change state. **Outputs** are what the contract
  sends back to a user, also per round. **Read requests** are answered by the node you are
  connected to, from the agreed state, without a round; they never change anything.
- Input nonces must be strictly increasing per user (a HotPocket rule); the plugin keeps a
  monotonic one so that packets fired in the same millisecond do not collide.
- Every message is a JSON object with a string field `t` (type). Inputs larger than 64 KiB are
  refused with `bad size`.
- Every peer gets an ILP address `<connector prefix>.<public key>`, where the prefix is
  `<ilpAddress>.<the cluster's account>` — e.g. `g.everlink.rwGj7C…t8a8.ed7c667b…01ff3e` —
  since the account is unique and verifiable on the ledger. Anything after a further dot
  (`<prefix>.<key>.<anything>`) is delivered to that peer unchanged — STREAM uses that for its
  connection tokens. A packet for `<ilpAddress>.<another account>.…` is routed to the cluster
  with that account, if it is a neighbour of this one ([peering](#peering-another-cluster-as-a-peer));
  ILDCP tells you your address, so a client never needs to know any of this.
- **Another cluster is a peer too**, under its threshold key, and speaks through the same
  messages, written into a signed page that this cluster's nodes read from its; the section
  at the end says how.

## Inputs (peer → connector)

### `ilp` — route a packet, or answer one

```json
{"t":"ilp","id":"<peer-chosen id>","p":"<base64 ILP packet>"}
```

- `id`: 1–64 characters of `A-Z a-z 0-9 _ -`. For a Prepare you send, choose it yourself (the
  plugin uses 16 random hex characters); the reply comes back under the same `id`. For a
  Fulfill or Reject answering a Prepare the connector forwarded to you, reuse the `id` the
  connector sent it under.
- `p`: an ILP packet per RFC 27 (Prepare, Fulfill or Reject), OER-encoded, base64; at most
  48 KiB of base64. `ilp-packet` produces these.

A Prepare is checked in this order, and the first failure is returned as an ILP Reject under the
same `id` (see the table of codes below): connector winding down (its
[last will](money.md#if-the-cluster-dies-the-last-will)) → `F02`; duplicate `id` for this peer → `F00`; malformed
destination → `F00`; destination outside the connector's prefix → `F02`; unknown peer → `F02`;
addressed to yourself → `F02`; destination peer not currently connected → `T01`; amount
above `maxPacketAmount` → `F08`; `expiresAt` not later than *now + 2 × minExpiryWindowMs*
→ `R02`; amount above your balance plus the probe credit → `T04`; more than
`maxPendingPerPeer` packets already in flight → `T03`.

A Prepare to `peer.config` is an **ILDCP** request (RFC 31) and is answered at once from
configuration with your address, asset code and scale; it costs nothing and needs no balance.

If the Prepare passes, the amount is moved from your balance into a hold, the fee is computed
(`ceil(amount × feeBps / 10000) + feeFlat` drops), and the packet is forwarded to the
destination peer with the amount minus the fee, the same condition and data, and an expiry one
`minExpiryWindowMs` earlier than yours. When the destination answers:

- **Fulfill** whose SHA-256 matches the condition: the hold is released, the destination is
  credited the forwarded amount, the fee stays in the treasury, and the Fulfill is relayed to
  you under your `id`.
- **Fulfill** that does not match: ignored (an `err` output tells the destination); the packet
  stays pending until it expires, exactly as `ilp-connector` behaves.
- **Reject**: the hold is refunded and the Reject relayed to you, with `triggeredBy` set to the
  connector's address if the destination left it empty.
- Nothing before the outgoing expiry: at the start of the round after it, the hold is refunded
  and you receive `R00 transfer timed out`.
- The destination disconnects while the packet is pending: nothing, until the outgoing
  expiry — its Fulfill may be on its way (it arrives the round after the packet), and a round
  can miss a connected peer. Then `R00` as above. (Until 7 September 2026 the packet was
  rejected `T01 peer disconnected` in the round the peer was missing; the sixteenth mainnet
  cluster did that to a packet its receiver had just fulfilled.)

### `claim` — fund your balance

```json
{"t":"claim","ch":"<64 hex channel id>","amt":"<cumulative drops>","sig":"<hex signature>","bind":"<hex signature>"}
```

A Xahau payment-channel claim on a channel whose **destination** is the connector's account.
`amt` is the cumulative amount in drops (digits only), `sig` the channel owner's signature over
the standard claim signing data (`CLM\0` + channel id + amount as uint64) made with the key
whose public key is on the channel — what `ripple-binary-codec`'s `encodeForSigningClaim` plus
`ripple-keypairs`' `sign` produce, and what `signClaim` in the plugin does.

`bind` is the **binding proof**, required on the first claim you make on a channel and ignored
after: the same channel key's signature over `EVLB` + channel id + your 32-byte HotPocket
public key (`signBind` in the plugin; `bindingData` gives the bytes). It is what binds the
channel to you. Without it a claim would bind the channel to whoever presented it first, and a
claim crosses a node in the clear on its way in: the operator of that node could present it
before you under a key of his own and be credited your money. A channel whose `PublicKey` is
your own ed25519 HotPocket key needs no proof — the key that owns the channel is the identity.

Answered with a `claim_ack` output. The checks, in order, and the `reason` you get if one
fails:

| reason | meaning |
|---|---|
| `connector has handed over to its successor` | The connector has been [succeeded](money.md#succession-the-heir): fund the heir (`successor` is returned) instead; the channel to this account can be closed. |
| `connector is winding down` | The connector's [last will](money.md#if-the-cluster-dies-the-last-will) is executing: it takes no new money; `deadline` (ms since the epoch) says when its hosting ends. |
| `channel not (yet) observed on ledger` | The cluster has not seen the channel in its last ledger observation. It looks every `factsEvery` rounds; retry in ~10 s. Also what you get if the channel's destination is not the connector's account. |
| `channel is bound to another peer` | A channel is bound to the peer that first proved the channel's key with a claim and cannot be used by another identity afterwards. |
| `claim amount must exceed previous claim` | `amt` must be larger than the last accepted claim (`last` is returned). |
| `claim exceeds channel funding` | `amt` is more than the channel holds (`funded` is returned). |
| `channel is expired` | The channel's expiration has passed. |
| `settle delay too short` | The channel's `SettleDelay` is below `minSettleDelaySec` (returned). |
| `bad signature` | The signature does not verify against the channel's `PublicKey`. |
| `claim must prove the channel key` | The first claim on this channel carried no `bind`. Sign `EVLB` + channel id + your HotPocket key with the channel key and send it as `bind`. |
| `bad binding` | `bind` does not verify against the channel's `PublicKey` for *your* key — a proof made for another peer's key, or a copied one. |

On success: `{"t":"claim_ack","ch":…,"amt":…,"ok":true,"credited":"<drops>","balance":"<drops>"}`
— `credited` is `amt` minus the previous claim, and is added to your balance immediately.

### `settle_to` — where to pay you out (and optional asset)

```json
{"t":"settle_to","addr":"r…","tag":12345,"channel":true,"asset":"USD"}
```

A Xahau or XRPL classic address, an optional destination tag (0…2³²−1, or `null`), an optional
`channel: true` flag (native `XAH`/`XRP` only; refused for IOUs), and an optional `asset` ID
from `info.assets` (e.g. `"XAH"`, `"XRP"`, `"USD"`). Changing `asset` requires a zero balance,
zero holds, no pending payout, and no LP shares; once set, ILDCP advertises that asset's code and
scale to your STREAM client/server. Answered with
`{"t":"ack","of":"settle_to","addr":…,"tag":…,"channel":…,"asset":…}`. Can be changed at any time; a payout
already planned keeps the address it was planned with. `channel: true` asks to be paid by
**claims** on a payment channel the connector opens from its account to that address, instead
of by Payments — see [money.md](money.md#paying-out-by-claim-the-connectors-own-channels);
asked for each time (a `settle_to` without it goes back to Payments, and closes the channel).
Redeem what you hold on the channel before you change address or tag: a claim on a channel
the connector has closed is worth nothing. A different address or tag also resets the retry
backoff of a payout that failed. It is where the connector's last will pays you — without it, the
last will falls back to the account that owned the first channel you funded from, and if there is
none it cannot pay you at all (`balance` shows the answer as `lastWillTo`).

### `withdraw` — pay me out now

```json
{"t":"withdraw"}
```

Marks your balance for payout in the next planning step if it is at least `minPayoutDrops`
and the account has the funds on-ledger. Requires a payout address (`err` otherwise). Answered
with `{"t":"ack","of":"withdraw"}`; the payout itself is reported by `payout` outputs.

### `lp` — buy into the pool, or sell out of it

```json
{"t":"lp","deposit":"1000000"}
{"t":"lp","deposit":"all"}
{"t":"lp","withdraw":"500000"}
{"t":"lp","withdraw":"all"}
```

`deposit` moves that many drops of your balance into shares of the connector's pool (`all`:
the whole balance); `withdraw` sells that many shares back into balance at what the pool is
worth (`all`: every share that can be sold now). One of the two, not both; amounts are decimal
strings of drops or shares. An optional `id` (1–64 of `A-Za-z0-9_-`) is echoed in the answer.
Answered with one `lp` output (below) — or an `err` whose `ref` is the `id` (or `lp`) when the
message was malformed. The rules —
minimum, cap, pricing, the liquidity limit on sales, and what happens to shares in a wind-down
or a hand-over — are in [money.md](money.md#liquidity-providers-shares-of-the-pool).

### `succeed` — name the heir (the steward only)

```json
{"t":"succeed","addr":"rHeir…","nodes":[{"domain":"host.example","userPort":26203,"contractId":"…"}],"build":"<sha256 hex>","noticeSec":604800}
{"t":"succeed","cancel":true}
```

Accepted only from the HotPocket key configured as `stewardKey` (`err: not the steward`
otherwise; `err: no steward: this connector cannot be succeeded` when none is configured).
Names the cluster that inherits this one — its Xahau account, one to sixteen node endpoints
(`domain`, `userPort`, optional `contractId`), the SHA-256 of its code (optional, 64 hex) — and
asks for a notice of `noticeSec` seconds, which is raised to the configured minimum when
shorter. Answered with `{"t":"ack","of":"succeed","addr":…,"deadline":…,"noticeSec":…}` and
a `successor` output to every connected peer. `cancel` withdraws the name (`ack … cancelled:
true`). Refused (`err: too late: …`) once a payment has reached the heir or is on its way, and
(`err: the last will is running …`) while the last will executes. What follows is described in
[money.md](money.md#succession-the-heir).

## Read requests (peer → node, answered immediately)

Sent with the HotPocket client's read-request call, not as inputs. Sending one as an input
returns `err: read-only request sent as input`.

| request | answer |
|---|---|
| `{"t":"info"}` | `ilpAddress` (yours), `connectorAddress` (the prefix), `assetCode`, `assetScale`, `feeBps`, `feeFlat`, `maxPacketAmount`, `minExpiryWindowMs`, `masterAddress` (the account to open channels to), `redeemThresholdDrops`, `payoutThresholdDrops`, `minPayoutDrops`, `lastWillSec`, `rounds` (rounds the contract has run), `stats` (`prepares`, `fulfills`, `rejects`, `expiries`, `claims`), `winding` (`true` while the last will executes), `lastWill` (`{ sinceLcl, sinceTs, deadlineMs }` or `null`), `lease` (the latest lease fact: `deadlineMs` when the signer quorum's hosting ends, `quorum`, `signers`, `momentMs`, `expiries` per signer node, latest first; `null` until observed), `leaseNote` (why the fact is missing or partial, e.g. a signer node without lease data; `null` when all is well), `leases` (per node, the renewal bookkeeping: `pending` intent, `attempts`, `backoffUntilLcl`, `extendedLcl`, `lastHash`), `stewardKey` (the key that may name an heir, or `null`), `successionNoticeSec`, `successor` (`null`, or the heir: `address`, `nodes`, `build`, `phase` `announced` / `handing-over` / `done`, `deadline` (ms) when the hand-over starts, `announced`, `bequest` (the treasury's three payments and their status)), `predecessorAddress` (the cluster this one inherits from, or `null`), `inherited` (how many hand-over payments it has credited), `thresholdKey` (the cluster's one key — threshold Ed25519 held in shares by the nodes, generated among themselves and voted in: `pub` in the ledger's `ED…` form, `epoch`, which grows whenever the set of nodes changes and a fresh key is made, `threshold` and `nodes`; `null` until the nodes have made one), `outChannels` (the connector's own channels to peers: `count`, `unclaimed` drops in them beyond the claims signed, the funding `step` and `settleDelaySec`), `build` (the SHA-256 of the code this node runs), `pool` (`poolValue`, `liquidValue`, `totalShares`, `ownShares`, `minDeposit`, `cap`), `probeCredit` (`perPeer`, `total`, `used`), `maxHoldMs` |
| `{"t":"balance"}` | `balance` (drops available), `held` (drops in flight), `payoutAddress`, `pendingPayout` (the payout record in progress, or `null`), `lastWillTo` (`{ address, tag, source: "settle_to" \| "channel" }` — where the last will would pay you — or `null`), `inherited` (the hand-over payments from the predecessor credited to you: `tx`, `amt`), `lpShares` (your shares of the pool), `channelPayouts` (whether you asked to be paid by claim), `outChannel` (the connector's channel to your address, or `null`: `id`, `publicKey`, `amount` funded, `claimed` — the cumulative total signed for you —, `redeemed` on the ledger, `sig` — the latest claim's signature, in case you lost the output —, `expiration`, `settleDelay`) |
| `{"t":"pool"}` | the [pool](money.md#liquidity-providers-shares-of-the-pool): `poolValue` (drops the pool is worth: ledger balance plus unredeemed claims, less what is owed and the ledger reserve), `liquidValue` (what could be paid out now beyond everything owed, keeping the operating reserve: the most a sale may turn into balance), `totalShares`, `ownShares` (the cluster's own, for the float it began with), `providerShares`, `yourShares`, `yourValue` (what they are worth now), `sellableShares` (how many of yours would sell now), `minDeposit`, `cap`, `startedLcl` (the round the pool began, or `null`), `open` (`false` once a wind-down or hand-over has begun: no deposits, no sales, a cash-out to come) |
| `{"t":"channels"}` | the channels bound to you — `id`, `owner`, `publicKey`, `fundedAmount`, `ledgerBalance` (already redeemed on-ledger), `lastClaimAmount`, `expiration`, `settleDelay`, `redeemPending`, `closePending` |
| `{"t":"mailbox","for":"r…","after":k}` | The page this cluster keeps for the cluster with account `for` ([peering](#peering-another-cluster-as-a-peer)) — everything it has to say to it: `head` (`round`, `acked` — how far this cluster has taken that cluster's page —, `seq` of the newest entry, that cluster's `balance` and `held` here, optional `routes` — channel-bonded multi-hop route announcements `{ target, path, channels, ledgers? }` when onward routes exist —, and `sig`, this cluster's key's signature over it all; `null` until the key has signed one), `entries` (up to 250 signed entries with `seq` > `after` and ≤ `head.seq`, each `{ seq, m, sig }` and, for a claim, `csig`, the claim's own signature), `known` (whether that cluster is a neighbour here). Public, like a balance read: nothing in it moves money, and everything in it is signed. |

Amounts are decimal strings of drops throughout. `balance` can dip below zero by at most the
probe credit (0.01 XAH) while a probe packet is in flight; it is never charged beyond what you
prepaid.

## Outputs (connector → peer)

| output | meaning |
|---|---|
| `{"t":"ilp","id":…,"p":…}` | Either the reply (Fulfill/Reject) to a Prepare you sent under that `id`, or a Prepare forwarded to you, which you must answer under that `id`. |
| `{"t":"claim_ack",…}` | Result of a `claim` (above). |
| `{"t":"payout","status":"submitted","amt":…,"tx":…}` | A Payment to your payout address has been co-signed and submitted; `tx` is its hash. Every transaction the cluster submits carries a memo of type `everlink/intent` naming the intent it fulfils (`p<n>` for payouts). |
| `{"t":"payout","status":"validated","amt":…,"tx":…}` | The ledger validated it. |
| `{"t":"payout","status":"claim","amt":…,"ch":…,"total":…,"sig":…,"publicKey":…}` | A payout by claim (you asked with `settle_to … channel: true`): `amt` was debited from your balance and `sig` is the connector's signature, under its threshold key `publicKey`, on a claim for the cumulative `total` on its channel `ch` to your address. Redeem it on the ledger with your own account when you like: a `PaymentChannelClaim` with `Balance` and `Amount` `total`, `Signature` `sig`, `PublicKey` `publicKey` (the plugin's `claimRedemptionTx` builds it). Each claim covers all before it. |
| `{"t":"payout","status":"channel_open","ch":…,"amount":…,"publicKey":…,"settleDelay":…}` | The connector opened a channel to your address for its claim payouts. |
| `{"t":"payout","status":"channel_closing","ch":…,"why":…,"unredeemed":…,"settleDelay":…}` | The connector is closing that channel (`why`: `idle`, `orphan` — you changed address or went back to Payments —, `key` — the connector's key changed —, `wind-down`): its expiry is set `settleDelay` seconds out. **Redeem the `unredeemed` drops you hold before then.** |
| `{"t":"payout","status":"channel_closed","ch":…,"unredeemed":…}` | The channel is gone; `unredeemed` is what you held and never redeemed — lost, and already counted as paid. |
| `{"t":"payout","status":"channel_refused","reason":…,"failures":…}` | Three channels to your address never appeared on the ledger (an account that does not exist, a required tag, deposit authorisation): the connector pays you by Payment from now on. |
| `{"t":"payout","status":"failed","amt":…,"tx":…,"reason":…,"retryAfterRounds":…}` | It was rejected, never validated, or (`reason: submission lost`) planned by a round that died before submitting it; the amount is back in your balance and will be tried again after `retryAfterRounds` rounds (20, doubling per failure, at most 2 000; 0 for a lost submission, which is nobody's fault). |
| `{"t":"last_will","active":true,"deadline":…,"balance":…,"payoutTo":…,"payoutSource":…}` | The connector is winding down: its hosting ends at `deadline` (ms since the epoch) and your `balance` is being paid to `payoutTo` (`payoutSource` `settle_to` or `channel`). With no known home, `payoutTo` is `null` and a `hint` asks for a `settle_to`. Payouts made this way carry `"lastWill":true`. Sent to every connected peer when the wind-down starts. |
| `{"t":"last_will","active":false,"deadline":…}` | The hosting was extended after all; normal operation has resumed. |
| `{"t":"successor","phase":"announced"\|"handing-over"\|"done"\|"none","addr":…,"nodes":[…],"build":…,"deadline":…,"announced":…}` | The steward named an heir (`announced`: normal operation continues until `deadline`, ms since the epoch; withdraw before then if you do not want to follow), the hand-over has begun (`handing-over`: nothing more is accepted; your balance is on its way to the heir's account under your key, or to your address if you asked to withdraw), it is complete (`done`), or the name was taken back (`none`). Reconnect to one of `nodes` with the same key: the heir credits what it receives to it. Payouts made to the heir carry `"inherit":true` and `"to"`. Sent to every connected peer at each change; `info` shows the current state to anyone. |
| `{"t":"inherited","amt":…,"tx":…,"from":…,"balance":…}` | This connector inherited a balance for your key from its predecessor `from` (the Payment `tx`); `balance` is your new balance here. |
| `{"t":"lp","id":…,"ok":true,"deposited":…,"shares":…,"yourShares":…,"totalShares":…,"poolValue":…,"balance":…}` | Your deposit bought `shares` shares; `poolValue` is the pool's value after it. `id` is the one you sent, when you sent one. |
| `{"t":"lp","ok":true,"withdrawn":…,"credited":…,"balance":…,"yourShares":…,"totalShares":…,"poolValue":…}` | You sold `withdrawn` shares for `credited` drops, now in your `balance`. With `"cashedOut":true`, the connector sold them for you: it is winding down or handing over and every peer was settled first; the proceeds go out with the rest (in a hand-over, to the heir under your key). |
| `{"t":"lp","ok":false,"reason":…}` | Refused: `below the minimum deposit` (`minDeposit`), `insufficient balance`, `the pool has no value now` (`poolValue`), `the pool is full` (`cap`), `too small for a share`, `no shares`, `not that many shares` (`yourShares`), `the pool is not that liquid now` (`sellableShares`, `liquidValue`: sell that many, or later), `too small for a drop`, `connector is winding down: providers are cashed out last`, `connector has handed over to its successor`. |
| `{"t":"deposit_ack","asset":…,"ledger":…,"amt":…,"tx":…,"balance":…}` | An on-ledger issued-currency (IOU) `Payment` carrying your `everlink/deposit` memo was observed and credited to your balance (once per ledger + tx hash). |
| `{"t":"ack","of":"settle_to"\|"withdraw"\|"succeed",…}` | Acknowledgement of a setting. |
| `{"t":"err","reason":…,"ref":…}` | Something malformed or impossible (`ref`: the offending message's `id` when it had a well-formed one, else its type, or the packet id it concerns): `not json`, `missing type`, `bad id`, `bad packet`, `bad channel`, `bad amount`, `bad signature`, `bad address`, `bad tag`, `unknown type`, `bad size`, `connector is full`, `undecodable ILP packet`, `no such pending packet`, `fulfillment does not match condition`, `set a payout address first (settle_to)`, `read-only request sent as input`, `bad nodes`, `bad build`, `bad notice`, `not the steward`, `no steward: …`, `no heir is named`, `too late: …`, `the last will is running: …`, `the heir cannot be this cluster`, `deposit or withdraw` / `deposit or withdraw, not both`. |

## ILP rejection codes the connector emits

| code | message | when |
|---|---|---|
| `F00` | `duplicate packet id` / `invalid destination address` / `invalid amount` | Malformed or repeated Prepare. |
| `F02` | `destination not reachable through this connector` / `unknown peer` / `cannot route to self` | The destination is not one of the connector's peers. |
| `F02` | `connector is winding down: its hosting ends soon and balances are being paid out` | The connector's last will is executing; it routes nothing any more. Final, so STREAM stops rather than retrying; your balance is on its way to your payout address. |
| `F02` | `connector has handed over to its successor at r…: reconnect there (see the info read request)` | This connector has been succeeded ([money.md](money.md#succession-the-heir)); your balance is with the heir under the same key. `info` has its address and node endpoints. |
| `F08` | `packet exceeds maximum amount` / `packet exceeds neighbour balance cap (…)` / `packet exceeds available <asset> inventory` | Amount above `maxPacketAmount`, structurally larger than `neighbourBalanceCapDrops`, or exceeding free destination-asset inventory; the 16-byte RFC-27 `F08` data carries `(receivedAmount, maximumAmount)` so STREAM locks onto the exact link/inventory MTU in 1 RTT. |
| `T01` | `missing or stale FX rate for <from>/<to>` | Cross-asset Prepare when no fresh BFT-voted FX rate exists within `rateMaxAgeRounds`. |
| `R00` | `transfer timed out` | The forwarded packet expired without a reply. |
| `R02` | `insufficient timeout` | Your `expiresAt` leaves less than two expiry windows (towards another cluster: `routeHops × clusterHopWindowMs + minExpiryWindowMs`). |
| `T01` | `peer is not connected` | The destination peer has no connection to the cluster in this round. |
| `T01` | `no route to that cluster yet: looking it up` / `no route to that cluster yet: verifying channel path on ledger` / `neighbour is not present` | The destination is another cluster: this one is reading its account's `Domain`, verifying an announced multi-hop path's transit channels on the ledger, or has not heard from the neighbour lately. |
| `F02` | `that account is not a cluster this connector can reach` | The account in the destination has no Everlink `Domain` (checked within the last thousand rounds). |
| `T03` | `too many packets in flight` | More than `maxPendingPerPeer` (500) of your Prepares are pending. |
| `T03` | `too many messages waiting for the neighbour` | Five hundred messages to that cluster await its acknowledgement; it is slow or away. |
| `T04` | `insufficient prepaid balance; send a payment-channel claim` | Amount exceeds your balance plus the 0.01 XAH probe credit. |
| `T04` | `insufficient prepaid balance and the probe credit is used up; send a payment-channel claim` | The cluster's lifetime probe-credit budget is spent (`info.probeCredit`); fund a balance. |
| `T04` | `no float at the neighbour yet: …` / `the float at the neighbour is being topped up` / `the cap on what the neighbour may hold of ours is reached` / `neighbour's books do not match ours (…)` | The packet's next hop is another cluster and this one cannot pay for it there right now: it is opening or funding its channel to that cluster (retry in a few rounds), the cap on what it lets that cluster hold of its money is reached (`info.peering.caps`), or the two clusters' books disagree and nothing goes through until they are reconciled ([money.md](money.md#peering-money-at-a-neighbour)). |
| `T04` | `insufficient balance here for that cluster; a claim must precede the packet` | Sent to a neighbouring cluster whose packet outran its claim; never to a person. |

Rejects generated by the *destination* (for example STREAM's `F99` on its rate probes, or `T99`
when a server shuts down) are relayed as they are, `triggeredBy` filled in if empty. The
plugin itself produces two local rejects that never went through the cluster: `R00 no reply
from connector before expiry` (from `local.plugin`) when a reply has not arrived by the
packet's expiry plus a 2-second grace, and `T00 plugin disconnected` for packets pending when
you disconnect.

## Peering: another cluster as a peer

Another Everlink cluster is a peer of this one under its threshold key (`info.thresholdKey`,
in HotPocket's form: `ed` + the hex of the `ED…` key), identified by its Xahau account. It is
found by its account's `Domain` field, `everlink:<ED key>;<endpoint>,<endpoint>…` — the key
it signs with and its nodes' user endpoints — which this cluster reads when a packet names
the account, when a channel from the account appears under an ed25519 key, or when a node of
it says hello. The whole of it is in [peering.md](peering.md); on the wire it is three things:

- **The page** (the read request above), one per direction: everything a cluster has to say
  to a neighbour, in one numbered sequence — its packets to it (`ilp` with a Prepare), its
  claims on its channel to it (`claim`, with `csig`, the claim's signature, beside the entry),
  a `withdraw`, a bare `ack`, and its answers to the neighbour's packets and claims (`ilp` with
  a Fulfill or Reject, `claim_ack`, `payout`, `err`). Each entry is signed by the cluster's key
  over `EVLM` ‖ its account ‖ `>` ‖ the reader's account ‖ `seq` (8 bytes) ‖ SHA-256 of `m`'s
  canonical JSON, and the head over `EVLH` ‖ owner ‖ `>` ‖ reader ‖ SHA-256 of the head's
  fields. The neighbour's nodes read the page every round, each from a different node, verify
  it under the key the account's `Domain` names, and vote it in as a fact; its core takes the
  entries once and in order (`seq` must be the next) and its own head's `acked` says how far
  it got, which is what the owner prunes by. A page that does not verify has the account's
  `Domain` read again, at most once in twenty rounds. Nothing unacknowledged is ever dropped:
  a page that is full (`mailboxMaxEntries`) takes no new entry of the neighbour's that needs
  an answer until the neighbour reads — the entry waits in the neighbour's own page.
- **The hello** — `{"t":"x","from":"r…"}`, submitted as an input by *any* HotPocket user
  (the sender's nodes, as throwaway users; the sender is nobody): "the cluster with this
  account has a page for you". This cluster reads the account's `Domain` (at most once in
  twenty rounds per account, and not for a thousand if it named no cluster) and, finding a
  cluster, reads its page from then on. The one thing pushed between clusters: HotPocket
  drops a user's input if the user leaves before a ledger takes it, so the node saying hello
  stays until it has been taken, which a node cannot do for every message.
- **`{"t":"ack"}`** — presence and nothing else; a signed head is the same word, and the
  usual one. An input from a cluster's key that is not a hello is refused (`err: a cluster
  speaks through its signed page`).

Both clusters keep a channel to the other's account for their own packets, claim on it with
every packet (the claim precedes the packet in the sequence), and keep two books of the money
each holds of the other's ([money.md](money.md#peering-money-at-a-neighbour)). `info.peering`
shows this cluster's `domain`, `endpoints`, `neighbours` (`account`, `key`, `endpoints`,
`present`, `theirBalanceHere`, `oursThere` — `balance` usable there, `held`, `spent`,
`claimed`, `paidOut`, `verifiedPaidOut`, `unearned`, `writtenDown` —, `channel` — this cluster's
channel to it: `id`, `amount`, `claimed`, `acked` —, `reported` — its last signed word about our
money there —, `mismatch`, `successor`), `routes` (ledger-verified multi-hop routes: `target`,
`nextHop`, `hops`, `path`, `channels`, `funded`), and `caps` (including `maxRouteHops`).

## Limits and timing

- Round time: 3 s on the deployed configuration (about 6 s between ledgers on mainnet, the
  ledger and the neighbours being observed each round); a Prepare and its reply take two
  rounds each way, so a payment costs four rounds end to end, plus the time until the round
  that carries it — and, across two clusters, a round of each per direction on top.
- `minExpiryWindowMs` (8 s deployed): a Prepare must expire more than two windows after the
  consensus timestamp, and is forwarded with one window less — or with `maxHoldMs` (60 s) if
  that is sooner: a packet is never held longer than that. STREAM's 30-second default is fine.
- `maxPacketAmount`: 1 000 XAH by default and as deployed.
- `maxPendingPerPeer`: 500 packets in flight per peer.
- Probe credit: 0.01 XAH per peer, so receivers with no balance can send rate probes; 1 XAH in
  all for the cluster's life (`probeCreditTotalDrops`), past which `T04 … the probe credit is
  used up`. `info.probeCredit` shows `perPeer`, `total` and `used`.
- Peers that owe nothing, hold nothing and have been silent for `idlePeerRounds` (20 000 rounds
  ≈ 17 hours at 3 s) are forgotten; a channel bound to a peer keeps its record alive.
