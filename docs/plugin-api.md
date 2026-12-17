# `ilp-plugin-hotpocket` API

The plugin in `plugin/` implements the interface that `ilp-protocol-stream` and the rest of the
Interledger.js tooling expect from an "ILP plugin" — `connect`, `disconnect`, `isConnected`,
`sendData`, `registerDataHandler` — on top of the HotPocket user channel, and adds the
settlement calls the connector's [peer protocol](peer-protocol.md) needs. It has no dependency
on the contract code.

```js
const { HotPocketPlugin, hotPocketClientFactory, signClaim } = require('ilp-plugin-hotpocket');
```

## `new HotPocketPlugin(options)`

| option | type | meaning |
|---|---|---|
| `keys` | `{ privateKey, publicKey }` | Your HotPocket key pair, as returned by `HotPocket.generateKeys()` from `hotpocket-js-client`. This is your identity at the connector; keep the private key. |
| `servers` | `string[]` | Node user endpoints of one cluster, `wss://host:port`. One is enough; more gives the client alternatives to reconnect to. |
| `createClient` | `async ({ servers, keys, contractId, requiredConnectionCount }) => client` | Factory for the HotPocket client. Use `hotPocketClientFactory()` for real nodes; the simulator supplies its own (`new SimClient(cluster, keys)`). Required. |
| `contractId` | `string \| null` | Optional: refuse to talk to a node running a different contract id. |
| `requiredConnectionCount` | `number` | How many of `servers` the client must be connected to (default 1). |
| `log` | `(...args) => void` | Optional diagnostics sink (connection changes, undecodable outputs, connector `err` messages). Silent by default. |

The instance is an `EventEmitter`. `plugin.publicKey` is your identity as a hex string.

## The ilp-plugin interface

### `await plugin.connect()`

Creates the HotPocket client and connects. Resolves once at least `requiredConnectionCount`
nodes are connected; rejects if the client cannot connect at all. Emits `connect`. Calling it
while connected is a no-op.

### `await plugin.disconnect()`

Rejects all of your pending Prepares locally with `T00 plugin disconnected`, waits up to 3 s
for replies your data handler is still producing to go out, closes the client and emits
`disconnect`. Any balance you hold at the connector is unaffected — it is tied to your key, not
to the connection — but Prepares addressed to you while you are away are rejected by the
connector with `T01`.

### `plugin.isConnected()`

`true` between a successful `connect()` and `disconnect()`.

### `await plugin.sendData(buffer) → Buffer`

Sends one ILP Prepare (a serialized packet from `ilp-packet` or produced by STREAM) to the
connector and resolves with the serialized reply — a Fulfill or a Reject. If no reply has
arrived by the packet's own `expiresAt` plus a 2-second grace, resolves with a locally built
`R00 no reply from connector before expiry` (`triggeredBy: local.plugin`). Throws if the buffer
is not a Prepare or the plugin is not connected.

The plugin chooses a random 16-hex id per packet and matches the reply on it, so any number of
Prepares can be in flight. If the HotPocket client is between connections, submission is
retried every 500 ms for up to 10 s before failing with `no connection to the connector
cluster`.

### `plugin.registerDataHandler(handler)` / `plugin.deregisterDataHandler()`

`handler: async (prepareBuffer) => replyBuffer`. Called for every Prepare the connector
forwards to you; whatever it returns (a serialized Fulfill or Reject) is sent back under the
same id. If it throws, the connector gets `F00` with the error message; if no handler is
registered, `F02 no data handler registered`. STREAM's `createServer({ plugin })` registers the
handler for you. Only one handler at a time (registering a second throws).

### `registerMoneyHandler` / `deregisterMoneyHandler` / `sendMoney`

Present for interface compatibility, do nothing. Settlement is explicit (below), not a side
channel of packets.

## Settlement calls

### `await plugin.sendClaim({ channel, amount, privateKey | signature, bind? }) → claim_ack`

Funds your balance with a Xahau payment-channel claim.

- `channel`: the 64-hex channel id of a channel from your account **to** the connector's
  account (`info.masterAddress`).
- `amount`: the **cumulative** amount authorised, in drops (number or string). Each claim must
  exceed the previous one; the difference is credited.
- `privateKey`: hex private key of the channel's `PublicKey` — the plugin signs for you with
  `signClaim`, and signs the binding proof (below) too — or `signature`: a ready hex signature
  if you sign elsewhere (hardware key, another process), with `bind` alongside it at least
  once per channel.
- `bind`: the binding proof — the channel key's signature over `EVLB` + channel id + your
  HotPocket public key (`signBind`). The connector requires it on your first claim on a channel
  and ignores it after; it is what binds the channel to your key rather than to whoever
  presented the claim first. Made for you when `privateKey` is given.

Resolves with the connector's answer: `{ ok: true, credited, balance }` or
`{ ok: false, reason, … }` (reasons in [peer-protocol.md](peer-protocol.md#claim--fund-your-balance)).
The promise resolves when the ack arrives, typically one round after submission; there is no
timeout, so wrap it if the cluster might be unreachable. Also emitted as a `claim_ack` event.

### `await plugin.setPayoutAddress(address, tag = null, { channel = false } = {})`

Tells the connector where to send your payouts: a Xahau classic address and an optional
destination tag. Resolves when the input is accepted by the node (not when the round has run);
the connector's `ack` arrives as an `ack` event.

With `channel: true` you ask to be paid by **claims** on a payment channel the connector opens
from its account to that address, instead of by Payments ([money.md](money.md#paying-out-by-claim-the-connectors-own-channels)):
instant, no fee for the connector, and yours to redeem on the ledger when you like. `payout`
events with status `claim` carry the cumulative claim (`ch`, `total`, `sig`, `publicKey`);
`channel_open`, `channel_closing` and `channel_closed` tell you about the channel itself, and
`channel_refused` that the connector gave up opening one to your address. Asked for each time:
a `setPayoutAddress` without the flag goes back to Payments and closes the channel. **Redeem
what you hold before an expiry you are told about, and before you change address or tag.**

### `claimRedemptionTx({ account, ch, total, sig, publicKey, close = false }) → tx`

The transaction that redeems a claim payout on the ledger, for you to sign with your own
account and submit with any XRPL client: a `PaymentChannelClaim` by the channel's destination
(`account`, your address) for the cumulative `total` the connector signed, with its `sig` and
`publicKey` — the fields of the `payout` event with status `claim`. Each claim covers all
before it, so redeem the latest. `close: true` adds `tfClose`, which closes the channel at once
and returns the rest to the connector.

### `await plugin.withdraw()`

Asks for your whole balance to be paid out now (if it is at least the connector's
`minPayoutDrops` and it has the funds on-ledger). Same resolution semantics as
`setPayoutAddress`. Progress arrives as `payout` events.

### `await plugin.getInfo()` / `await plugin.getBalance()`

Read requests, answered by the connected node without a consensus round. `getInfo()` returns
your ILP address, the connector's prefix and account, fees, limits and counters — and, under
`peering`, the clusters this one is a neighbour of; `getBalance()` returns
`{ balance, held, payoutAddress, pendingPayout, lpShares, … }`. Field lists are in
[peer-protocol.md](peer-protocol.md#read-requests-peer--node-answered-immediately). Amounts are
strings of drops. Your ILP address carries the cluster's account
(`g.everlink.<account>.<your key>`); the plugin learns it by ILDCP, so nothing changes for you
when you pay a peer of another cluster — its address carries that cluster's account, and the
packet is routed there if the two clusters are neighbours ([money.md](money.md#peering-money-at-a-neighbour)).

## Liquidity calls

The connector's float can be yours: balance turned into shares of its pool earns the fees and
bears the costs, pro rata, and is sold back at what the pool is then worth — the rules are in
[money.md](money.md#liquidity-providers-shares-of-the-pool). Nothing in the ILP interface
changes for a provider; these are extra.

### `await plugin.depositLiquidity(drops = 'all') → lp`

Moves `drops` of your balance (`'all'`: the whole balance) into shares. Resolves with the
connector's `lp` answer: `{ ok: true, deposited, shares, yourShares, totalShares, poolValue,
balance }`, or `{ ok: false, reason, … }` (refusals do not reject the promise; a malformed
request refused at the door resolves the same way). Rejects only when the input could not be
submitted, when no answer came within 30 s, or when the plugin was disconnected before the
answer came — in which case the outcome is unknown: check `getPool()` before repeating a
deposit. Requests are matched to answers by an id the plugin adds.

### `await plugin.withdrawLiquidity(shares = 'all') → lp`

Sells `shares` of yours back into balance at the pool's value (`'all'`: every share that can be
sold now — a sale is limited to what the connector could pay out at once without touching its
operating reserve; a number is sold whole or refused with `sellableShares`). Resolves with
`{ ok: true, withdrawn, credited, balance, yourShares, totalShares, poolValue }` or `{ ok: false,
reason, … }`. The balance is then paid out like any other (`setPayoutAddress`, `withdraw`).

### `await plugin.getPool()`

The `pool` read request: `poolValue`, `liquidValue`, `totalShares`, `ownShares`,
`providerShares`, `yourShares`, `yourValue`, `sellableShares`, `minDeposit`, `cap`,
`startedLcl`, `open`.

## Events

| event | payload | when |
|---|---|---|
| `connect` / `disconnect` | — | Connection state changed by your own calls. |
| `payout` | `{ status: 'submitted' \| 'validated' \| 'failed', amt, tx?, reason?, retryAfterRounds?, lastWill? }` | The connector reports on a payout to you. `lastWill: true` marks a payout made by the connector's last will. |
| `payout` | `{ status: 'claim', amt, ch, total, sig, publicKey }` and `{ status: 'channel_open' \| 'channel_closing' \| 'channel_closed' \| 'channel_refused', ch?, … }` | A payout by claim on the connector's channel to you (`claimRedemptionTx` turns it into the redeeming transaction), and the channel's life: opened; closing — `why`, `settleDelay` and the `unredeemed` drops you must redeem before the expiry; gone; or never to be opened. |
| `claim_ack` | `{ ch, amt, ok, credited?, balance?, reason?, … }` | Result of a claim (also resolves the `sendClaim` promise). |
| `last_will` | `{ active, deadline, balance?, payoutTo?, payoutSource?, hint?, heir? }` | The connector is winding down (`active: true`: its hosting ends at `deadline` and your balance is being paid to `payoutTo`; with an heir named, a homeless balance goes to `heir`) or has recovered (`active: false`). See [money.md](money.md#if-the-cluster-dies-the-last-will). |
| `successor` | `{ phase, addr?, nodes?, build?, deadline?, announced? }` | The connector has an heir (`announced`: it keeps working until `deadline`; withdraw before then if you do not want to follow), is handing over (`handing-over`: your balance is going to the heir under your key), is done, or the name was withdrawn (`none`). Reconnect to the heir's `nodes` with the same keys; nothing else is needed. See [money.md](money.md#succession-the-heir). |
| `inherited` | `{ amt, tx, from, balance }` | This connector credited you a balance handed over by its predecessor `from`. |
| `lp` | `{ ok, deposited?, withdrawn?, credited?, shares?, yourShares?, totalShares?, poolValue?, balance?, reason?, cashedOut? }` | Every `lp` answer, whether or not it resolves one of your calls. `cashedOut: true` is the connector's own doing: it is winding down or handing over, every peer was settled, and your shares were sold at the pool's value into your balance, which goes out with the rest. |
| `ack` | `{ of: 'settle_to' \| 'withdraw', … }` | A setting was applied. |
| `connector_error` | `{ reason, ref? }` | The connector answered one of your inputs with `err` (also passed to `log`). |
| `message` | any other output | Forward-compatibility hook. |

## Helpers

### `hotPocketClientFactory()`

Returns the `createClient` function for real nodes: `HotPocket.createClient(servers, keys,
{ contractId, requiredConnectionCount })` from `hotpocket-js-client`.

### `signClaim({ channel, amount, privateKey }) → hex signature`

Signs a payment-channel claim (`ripple-binary-codec` `encodeForSigningClaim` + `ripple-keypairs`
`sign`). Exposed so a payer can pre-sign claims offline and hand them to a process that only
holds the HotPocket key.

### `signBind({ channel, peerKey, privateKey }) → hex signature`

Signs the binding proof for a channel: `EVLB` + channel id + the 32 bytes of `peerKey` (your
HotPocket public key, with or without the `ed` prefix), with the channel's key. Pre-sign it with
the claims when the channel key lives elsewhere; the connector wants it on the first claim.

## Behaviour worth knowing

- **Two rounds per hop.** A `sendData` round trip through the cluster takes at least two
  consensus rounds (Prepare in one, the reply in a later one) — about 6–12 s on the deployed
  3-second rounds, 24 s observed for the money packet when a ledger-observing round sits in
  between. STREAM's 30-second packet expiry accommodates this; do not shorten it.
- **STREAM disconnects the plugin.** `ilp-protocol-stream` calls `plugin.disconnect()` when a
  client connection closes (`conn.end()`, or the remote closing) and when `server.close()`
  runs. Your balance is unaffected; call `connect()` again before further claims, withdrawals
  or read requests. End the payer's connection before closing the receiver's server.
- **Reconnects are the client's job.** `hotpocket-js-client` reconnects on its own; the plugin
  logs connection changes and holds submissions briefly while that happens. A `disconnect` event
  from the plugin only ever follows your own `disconnect()` call.
- **Outputs arrive already parsed.** Real HotPocket nodes deliver contract outputs as objects,
  the simulator as strings; the plugin accepts both.
- **Identity is money.** Whatever the connector owes you sits under `plugin.publicKey`. Persist
  the key; a peer that reconnects with a new key starts from zero and the old credit is
  unreachable.

## Windowed Pipelined STREAM

Standard `ilp-protocol-stream` sends one packet per round-trip inside `Connection.startSendLoop()`.
Because Everlink accepts hundreds of concurrent in-flight Prepares per peer and coalesces
inter-cluster channel claims within a single consensus round, `plugin/` exports sliding-window
pipelining helpers:

```js
const { sendStreamPipelined, enableConnectionPipelining, verifyStreamReceipt } = require('ilp-plugin-hotpocket');

const res = await sendStreamPipelined({
  plugin,
  destinationAccount,
  sharedSecret,
  amount: '800000',
  concurrency: 4,
  maximumPacketAmount: '200000',
});
const check = verifyStreamReceipt({ receipt: res.receipt, seed: receiptSeed });
```

- `enableConnectionPipelining(connection, { concurrency = 4 })`: enables up to `concurrency`
  concurrent `loadAndSendPacket()` workers on an existing STREAM `Connection` and patches
  `stream._setReceipt` via `patchMonotonicStreamReceipts(stream)` so out-of-order replies never
  overwrite a higher cumulative RFC-39 receipt.
- `sendStreamPipelined(opts)`: opens a STREAM connection, enables pipelining, sends `amount`,
  and returns `{ totalSent, totalDelivered, receipt, concurrency, maximumPacketAmount }`.

## Stateless Edge Gateway (SPSP, Open Payments, ILP-over-HTTP & BTP 2.0)

`EverlinkEdgeGateway` is a **zero-custody, stateless protocol bridge** that exposes standard
Interledger edge protocols in front of any Everlink cluster — holding zero wallet seeds, zero
channel private keys, and zero user funds:

```js
const { EverlinkEdgeGateway, HttpIlpClientPlugin, BtpClientPlugin } = require('ilp-plugin-hotpocket');

const gw = new EverlinkEdgeGateway({
  senderPlugin,
  receiverPlugin,
  bearerTokens: ['edge-token'],
  requireTrustedQuorum: true, // refuses traffic (HTTP 503 / ILP T01) if cluster quorum is untrusted or winding down
});
const { baseUrl, btpUrl } = await gw.start();
```

| Endpoint | Standard | Purpose |
|---|---|---|
| `GET /health` | Everlink | Reports `custody: "none"`, `quorum`, `thresholdKey`, `unlFused`, and `winding` |
| `GET /.well-known/pay` · `GET /spsp/:tag` | SPSP v4 (`application/spsp4+json`) | Returns STREAM credentials with RFC-39 receipts enabled |
| `POST /incoming-payments` · `GET /incoming-payments/:id` | Open Payments | Creates and tracks incoming payment invoices over STREAM |
| `POST /ilp` | RFC-35 ILP-over-HTTP | Bearer-authenticated binary `IlpPrepare` forwarding + ILDCP (`peer.config`) |
| `WS /btp` | RFC-23 BTP 2.0 over WebSocket | BTP `auth` + `ilp` framing for Dassie, Rafiki, and `moneyd` peers |

`HttpIlpClientPlugin` and `BtpClientPlugin` implement the standard `ilp-plugin` interface so
clients can connect and stream payments with zero HotPocket SDK dependencies.
