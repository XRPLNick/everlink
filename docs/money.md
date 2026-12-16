# Money: funding, fees, settlement and risk

Everything below is enforced by the contract's deterministic core (`contract/src/core/connector.js`),
identically on every node. Amounts are in drops (1 XAH = 1 000 000 drops).

## Your balance at the connector

Each peer has a `balance` (spendable) and a `held` amount (locked behind in-flight Prepares).
Both live under your HotPocket public key. The connector **lends nothing**: a Prepare is
accepted only if its amount is at most `balance + probe credit`, where the probe credit is a
fixed 0.01 XAH extended to every peer so that STREAM receivers who never funded anything can
still send the rate-probe packets both ends of a STREAM connection open with. Those probes
carry random conditions and cannot be fulfilled, so the credit is normally never spent; a
packet that *is* fulfilled on credit leaves the sender in debt (a negative balance, repaid by
its next claim) and the connector writes the debt off if the sender never returns. So the
credit is a budget for the cluster's whole life — `probeCreditTotalDrops`, 1 XAH — never a
loan of any size: every negative balance and every written-off debt counts against it, and
once it is used up an unfunded peer gets `T04` like anyone else, until debts are repaid. The
budget is shared, so it can be exhausted by others: for good by write-offs, and for at most a
minute at a time by credit held in flight, since no packet is held longer than `maxHoldMs`.
Everything else has to be prepaid.

## Funding in: payment channels and claims

1. Open a Xahau payment channel from your account **to** the connector's account
   (`masterAddress` in the `info` read request), with a `PublicKey` you control and a
   `SettleDelay` of at least `minSettleDelaySec`.
2. The cluster observes the ledger every `factsEvery` rounds and votes on what it saw; once the
   channel is in the agreed facts, claims on it are accepted.
3. Send a signed claim: the cumulative number of drops you authorise the connector to draw.
   The contract verifies the signature against the channel's public key with pure
   cryptography — no node has to ask the ledger, so all nodes reach the same verdict — and
   credits the difference to the previous claim **immediately**.
4. The channel is **bound** to the first identity that proves it holds the channel's key —
   the first claim carries the channel key's signature over your HotPocket key — and other
   identities cannot claim on it afterwards, so nobody can spend a channel you funded: not
   another peer, and not the operator of the node your claim crossed, who sees it in the clear
   and could otherwise have presented it first under a key of his own.

Rules enforced on claims: strictly increasing amounts; never above the channel's funding;
channel not expired; settle delay at least `minSettleDelaySec` (a channel that could be
closed faster than the connector redeems it would let a claim be pulled out from under it);
valid signature.

If you push funds on-ledger yourself (a `PaymentChannelClaim` from the channel's owner), the
connector notices at its next observation, fast-forwards its claim watermark and credits the
bound peer once — the same money is never counted twice.

## Redemption: turning claims into ledger balance

Claims are IOUs until the cluster redeems them. It does so with a multisigned
`PaymentChannelClaim` when the unredeemed part of a channel reaches `redeemThresholdDrops`
(1 XAH on the deployed configuration; 10 XAH by default), or **immediately** when the channel's
owner asks to close it — an unredeemed claim on a closed channel would be a loss. In the
mainnet run the redemption landed one second after the claim was credited, because the
channel's first claim already cleared the threshold. A redemption whose submission is reported
failed is not believed: it stays pending until the channel fact shows it done, or the ledger
(asked by its memo) shows it failed or never made — then it is retried; one that simply never
confirms is retried after 200 rounds.

Redemption is invisible to you except for the ledger: it does not change your balance.

## Paying: what a packet costs

For a Prepare of `A` drops, the fee is `ceil(A × feeBps / 10 000) + feeFlat`, computed per
packet and rounded up. The destination receives `A − fee`; the fee accrues to the connector's
treasury. Deployed values: `feeBps` 25 (0.25 %), `feeFlat` 0 — so a 1 XAH payment delivered
0.9975 XAH. Defaults in the code: 10 bps, 0.

While the packet is in flight, `A` is moved from your `balance` into `held`. It returns to
`balance` on a Reject, on expiry (`R00`), or when the destination disconnects (`T01`); on a
valid Fulfill the hold is released and the destination is credited. Nothing is charged for
rejected or expired packets.

## Paying out

You name a Xahau address (and optional tag) with `settle_to`. The cluster then plans a
multisigned `Payment` to it:

- automatically, when your balance reaches `payoutThresholdDrops` (0.5 XAH deployed; 5 XAH
  default), or
- on request (`withdraw`), when your balance is at least `minPayoutDrops` (0.1 XAH deployed;
  1 XAH default).

Payouts are paid **only from funds already on the ledger**: the account's balance minus its
reserve (`reserveDrops`, 5 XAH deployed) minus payouts already planned. If that is short —
typically because a redemption is still in flight — your payout is deferred a few rounds, not
lost. The amount is debited from your balance when the payout is planned, so it cannot be
spent twice; if the ledger rejects the transaction, the amount is refunded and you get a
`payout … failed` message. You see `submitted` (with the transaction hash) when the cluster's
nodes have co-signed and submitted it, and `validated` when the ledger confirms it.

What the submission itself reports is **not believed**, only what the ledger shows. A
submission that comes back "failed" may still be queued, or may have landed through another
node while this one heard otherwise — on 6 September 2026 the fourth mainnet cluster was told
its redemption was "not a valid submission" and the ledger validated it seconds later, and the
copy planned in its place failed for a fee. So a payout whose submission is reported failed is
neither refunded nor retried on that word: it stays planned, and the next observations look for
it on the ledger by its memo (below). Found, it is settled by its result; absent after its
window, it was never submitted and is refunded then. The submission results of every node are
voted before the core sees them, so that the one node told something different (`tefPAST_SEQ`
against the others' `terQUEUED`, that evening) applies the same outcome as the rest.

A payout that fails is not retried every round — the ledger charges its fee even for a
rejected Payment, so an address that cannot receive (an account that does not exist, say) would
otherwise drain the connector three seconds at a time. The retry waits 20 rounds after the first
failure and doubles each time, up to 2 000 rounds (about 100 minutes); `retryAfterRounds` in the
`failed` message says how long. A `settle_to` naming a different address or tag resets the wait,
and so does a payout that succeeds.

Every transaction the cluster submits names the intent behind it in a memo (`everlink/intent`,
e.g. `p12`). The state is saved before the transactions of a round go out, so if a node's process
dies while they are in flight — a hung ledger connection, HotPocket's execution limit — or its
submission is reported failed, the next round finds the payouts still "planned" with no hash
and asks the ledger whether they went out:
a Payment from the connector's account to exactly the planned destination and amount, carrying
that memo, is recorded as the payout's transaction; nothing of the kind after 80 ledgers (about five minutes) means it
was never submitted, and the balance is refunded (`payout … failed`, reason `submission lost`, no
backoff — the address did nothing wrong). A transaction whose hash the cluster recorded but the
ledger library did not is likewise looked up on the ledger before it is ever called `expired`.
At most four transactions are submitted per round, closing channels first; anything further waits
a round, in the same order on every node. Redemptions and closes are looked after the same
way: one reported failed stays pending until the channel fact shows it done, the ledger shows
it failed (then it is retried at once), or its window passes with nothing (retried too).

The mainnet run's payout: 0.996499 XAH to Bob, 3 signers, fee 60 drops, ledger 25,528,756 —
see [proof.md](proof.md).

A withdrawal that the ledger rejects (a wrong address, an account below its reserve) is refunded
and tried again after the backoff without a new `withdraw`; a new `settle_to` resets the backoff.

## Paying out by claim: the connector's own channels

Ask for it — `settle_to` with `channel: true` — and, once the cluster has its
[threshold key](glossary.md#threshold-key), your payouts come as **claims** instead of
Payments: the cluster opens a payment channel from its account to your address (its threshold
key is the channel's `PublicKey`, so a claim on it needs a quorum of the nodes to sign), and
each payout is a claim the nodes sign together for the cumulative total. No transaction, no
fee, and nothing to wait for beyond the round that plans it: your balance is debited and the
claim is in your hands in the same round (`payout` with status `claim`: the channel, your
running total, the signature, the key). You redeem it on the ledger when you like, with your
own account — a `PaymentChannelClaim` for the total, which the plugin's `claimRedemptionTx`
builds — paying that transaction's fee yourself. Only the latest claim matters: each one
covers everything before it.

The channel is opened on your first payout, for `outChannelDrops` (2 XAH on the mainnet
deployments; 5 XAH default) or the payout if larger, and topped up by the same step whenever
what is unclaimed in it falls short of a payout; the payout waits the round or two the ledger
takes and is a Payment instead if the account cannot afford a channel just then. What the
channel holds beyond your claims is the pool's — money of the connector's held on the ledger,
like an unredeemed claim — and comes back to the account when the channel closes. The cluster
closes its channel to you when it has been idle for `outChannelIdleRounds` (about sixteen
hours at three-second rounds), when you name another address or go back to Payments, when its
key changes (a fresh key is made whenever a node is replaced; what you hold under the old one
stays redeemable), and at a wind-down or hand-over. A close from the cluster's side does not
take anything from you: it sets the channel's expiry a settle delay out
(`outChannelSettleDelaySec`, 20 minutes), and you are told (`payout` with status
`channel_closing`, with the delay and what you hold unredeemed). **Redeem what you hold
before that expiry**, and before you change your `settle_to`: a claim on a channel that has
closed is worth nothing, and the connector has already counted it as paid.

The other way round, nothing can be paid twice. A claim is cumulative, so a round that dies
after handing you a signature and before recording it signs the same total again next round;
and should you redeem a signature the cluster has no record of, the channel's ledger balance
says so at the next observation and settles the payout. A home that will not take a channel
(an account not yet created, one requiring a destination tag or deposit authorisation) is paid
by Payment; after three openings that never appeared the connector stops trying for that
address and tells you (`channel_refused`). At most `maxOutChannels` channels of the
connector's are open at once (three on the mainnet deployments), and each holds 0.2 XAH of
the account's ledger reserve while it lives.

## Peering: money at a neighbour

Another cluster is a peer of this one, and pays its way the same way — but in both directions
at once, and with no person on either side, so the rules are written down here in full
([peering.md](peering.md) says why they are what they are). Call the two clusters A and B.

**A's money at B is in A's channel.** When A first has a packet for B, it opens a payment
channel from its account to B's — `outChannelDrops`, under its threshold key — and pays for
each packet with a claim on it that rides in the same batch of messages as the packet, for
the cumulative total. B credits the claim as it credits anyone's, debits the packet, forwards
it, and redeems on the ledger at its threshold. A packet B rejects is refunded to A's balance
at B, which the next packet spends before any new claim. The channel is topped up by the step
when it runs short, closed when idle, at a wind-down, when A's key changes, or when the two
books disagree, and its unclaimed remainder comes home to A's account by the ledger's rule,
whatever B does. Nobody lends: B holds only what A signed, and A's signatures are money B
must still redeem.

**Two books.** A keeps its own record of its money at B: what it has *signed for* on its
channels to B over the whole peering, what B has *earned* by the Fulfills A honoured, what is
*in flight*, and what is *free* at B — the last counting a claim only once B has acknowledged
it, though a claim on its way counts as usable, since it precedes the packet that needs it
and B takes messages in order. B's own book of A's money is a balance and a hold, like any
peer's, and B signs it into the head of the page it keeps for A every round. A reads that
head, and it **lowers A's record and never raises it**: lower means B kept something A
counts — a Fulfill B honoured after A's own expiry had refunded the sender, which the window
A shaves off a packet towards B (`clusterHopWindowMs`) makes rare, or a lie — and is written
down as a loss; higher means nothing, since what B will not corroborate A does not spend, and
what B says it holds beyond A's record it can only ever give back. The one thing B's word
raises is A's record of the claims B took, up to what A signed. A claim B refuses because its
view of the ledger lags A's is sent again a few rounds later; one B refuses for good is a
mismatch, and A closes the channel and routes nothing more through B for a long while.

**The cap.** What B holds of A's *unearned* — signed for, less earned, less written down —
is counted by A alone and never exceeds `neighbourBalanceCapDrops`: A makes no claim that
would take it past that. It is at once the most B's lie can be worth and the most that can be
free and in flight at B, so it is B's throughput ceiling too. The losses written down count
against it, and a neighbour whose losses reach the cap is done with for good: the books are
marked mismatched, the channel closes, and nothing goes through it again. A's loss to a lying
neighbour is therefore at most the cap, once — the honest-quorum assumption a peer makes about
a cluster's nodes, made by a cluster about its neighbour's, to that amount.

**Coming home & succession.** When A winds down it asks each neighbour for whatever it holds of
A's free (`withdraw`, every hundred rounds until paid); B pays it to A's account as it pays any
peer that asks, and B's word that it paid names that fall of B's book a payment rather than a
loss — which takes the money off the pool's count of A's money at B, and never off the cap's on
its own. A's bridge verifies the reported payment hash against the ledger (`neighbourPayoutsWanted`
via `xrplApi.getTxnInfo`): confirmed payments credit `verifiedPaidOut` and restore cap headroom
(without double-subtracting from `poolValue`), while unconfirmed or fake hashes are written down
as losses after `LEDGERS_UNTIL_LOST` and trigger a permanent hard mismatch once losses reach the
cap. When B hands over to an heir B', B's `successor` and `inherit` payout notices arrive in B's
signed page; A closes its channel to B (`why: 'succeeded'`), discovers B', receives B''s signed
`inherited` notice, credits its book at B', and spends that balance there first. A's balance at a
neighbour that stays quiet is simply left there, spent by the next packet through it.

**The pool.** Its assets gain two lines (`info.outChannels`, `info.peering`): the unclaimed
remainders of the cluster's channels, at the ledger's word, and its money at neighbours at its
own — signed for, less earned, kept, or paid back. Neither is liquid, so the limit on what
providers may sell at once is untouched; and the providers bear one new bounded risk, a
neighbour that lies, at most the cap per neighbour and `maxClusterPeers` neighbours. A cluster
that wants none of it sets `maxClusterPeers` to `0`: it opens no channel, keeps no money
anywhere, and still delivers for any cluster that opens a channel to it.

## Closing a channel

Ask Xahau to close (`PaymentChannelClaim` with `tfClose` from your side). The connector, as the
channel's destination, sees the pending expiration at its next observation and closes the
channel at once with its own `tfClose` — redeeming any outstanding claim first — so your
unclaimed remainder comes back without waiting out the settle delay. Credit you claimed but
did not spend stays on your balance; `withdraw` it when it is at least `minPayoutDrops`.

## What can go wrong, and for whom

**Your exposure to the connector** is the balance it holds for you: at most what accrues
between payouts (the payout threshold plus one round of receipts), or whatever you leave
there on purpose. Claims you have signed but the connector has not redeemed are *its* risk,
not yours — the money is still in your channel until it redeems.

**The connector's exposure** is custodial: its ledger float plus claims it has credited but
not yet redeemed. Those funds are controlled by the cluster's signer quorum — defaulting to
**5-of-7** BFT supermajority on 7-node clusters (tolerating up to 2 faulty or colluding hosts
without losing safety or liveness), verified every observation by `assessQuorumTrust` across
unique hosts, registrable operator domains, and `/24` IPv4 subnets. When `enforceQuorumTrust`
is enabled, an untrusted quorum halts new LP deposits and neighbour channel opens while keeping
LP withdrawals open. Mitigations remain economic too — small float, early redemption, a reserve,
and payout thresholds.

## Cross-ledger & multi-asset routing (XRPL, Xahau, and issued IOUs)

A cluster may operate across **both Xahau (`XAH`) and XRPL (`XRP`)** as well as issued currency
IOUs (`USD`, `RLUSD`, `EUR`, etc. on either ledger):

- **Native assets (`XAH` on Xahau, `XRP` on XRPL)** fund inbound via payment channels and signed
  claims and settle outbound via multisigned `Payment`s or FROST-signed outbound channel claims
  (omitting `NetworkID` on XRPL transactions).
- **Issued IOUs (`USD`, `RLUSD`, …)** cannot use native `PayChannel`; instead, peers fund inbound
  by sending an on-ledger IOU `Payment` to the cluster carrying an `everlink/deposit` memo naming
  their HotPocket public key (`depositMemo(peerPublicKey)` in `ilp-plugin-hotpocket`), credited
  once per `(ledger, txHash)`, and settle outbound via multisigned IOU `Payment`s
  (`{ currency, issuer, value }`, with 4–20-character codes like `RLUSD` encoded as 40-char hex).
- **Deterministic BigInt FX & BFT-median rate oracle.** Each node observes DEX quotes and votes
  them in a dedicated NPL election reduced by `reduceRateVotes` (BFT lower-median requiring at
  least `ceil(2n/3)` distinct UNL quotes — 5-of-7 on a 7-node cluster, resisting up to 2 lying
  nodes and honest tick jitter). Cross-asset conversion uses pure `BigInt` scaled by `10¹²`
  (`feeBps + fxSpreadBps`, floored in favor of the connector). Missing or stale rates beyond
  `rateMaxAgeRounds` reject with `T01`; destination-asset inventory is guarded on every Prepare
  against free on-ledger inventory minus reserves and liabilities (`F08` with exact `maximumAmount`,
  or `T04` when empty).

**A liquidity provider's exposure** is its share of the pool, which is exposed to all of the
above and to the connector's costs: a share is worth what the pool is worth, no more (see
[Liquidity providers](#liquidity-providers-shares-of-the-pool)); the cap on the pool's value
(`lpMaxPoolDrops`) bounds how much can be at stake in one cluster.

**Loss of your key** loses your balance: there is no recovery path, because there is no
administrator to appeal to. Persist the HotPocket private key with the same care as a wallet
seed.

**A cluster outage longer than a channel's settle delay** could let a channel close with claims
unredeemed. The connector refuses channels with short settle delays and redeems the moment a
close starts, but cannot redeem while it is down.

**The cluster dying** is covered by its last will, below — provided it dies slowly enough to
notice. Every node lost inside a single half hour, or a bug that stalls consensus, would leave
the account frozen with whatever it held, because nothing but the nodes' signer keys can move it.

## If the cluster dies: the last will

Nobody holds a key to the connector's account: after the master key was disabled, only the
cluster's signer quorum (2 of the 3 nodes on the mainnet run) can sign for it. The nodes are
leased Evernode instances, paid for a number of *moments* (hours) at a time from that same
account, and the cluster extends its own leases as they run down. Should it stop being able to
— no EVR left and no XAH to buy some, no host answering, no ledger connection — the leases end,
the nodes are destroyed, and the account is frozen for good with everyone's balances in it.

So the contract carries a last will, executed by the cluster itself while it can still sign:

1. Every observation of the ledger carries a **lease fact**: the consensus time at which the
   signer quorum's hosting is no longer paid for, computed on every node from everpocket's
   cluster record (part of the consensus state), the account's SignerList, and Evernode's
   moment clock — and voted on like every other fact. It is deliberately pessimistic. A lease
   bought in moment *m* for *n* moments is taken to end when moment *m + n* begins, which is
   when a host may act and up to an hour before everpocket's own estimate; and because the
   record's timestamp is written minutes after the purchase (when the instance first answered),
   the purchase is placed a quarter of an hour before it, which can move a node's expiry another
   moment earlier. The one assumption: that gap is never more than fifteen minutes. Until a vote
   has carried the moment clock, a cruder bound is used (everpocket's estimate less a moment and
   the slack); a record with a signer node whose lease data is missing gives no fact at all,
   and the last known one stands.
2. The cluster renews each node's lease itself once the fact shows `leaseExtendAheadMoments`
   (two) of hosting left for it — see [Keeping the hosts paid](#keeping-the-hosts-paid). If the
   fact still shows **`lastWillSec` or less** (30 minutes by default) for the signer quorum —
   meaning the renewals have been failing for an hour and a half — the connector **winds
   down**, except in a cluster's first `lastWillGraceRounds` (100 rounds, five minutes), when
   short leases are normal and the first renewals are still to come:
   - new Prepares are rejected with `F02 connector is winding down …`, new claims with
     `claim_ack … reason: connector is winding down` (ILDCP still answers, `settle_to` still works);
   - every channel with claims not yet redeemed is redeemed, whatever the amount;
   - every peer's balance is paid out, whatever the amount above `lastWillMinDrops` (0.001 XAH:
     smaller balances would cost more in fees than they deliver), as funds arrive on the ledger,
     keeping back only the ledger's own reserve for the account (`lastWillReserveDrops`, 3 XAH)
     rather than the operating reserve — to the address the peer registered with `settle_to`,
     or, if it never did, **back to the account that owned the channel it first funded itself
     from** (remembered when the channel was bound, so a closed channel still counts). Payouts
     made this way carry `lastWill: true`. A peer with neither keeps its balance in the account
     until it sends a `settle_to`, which is honoured in the same round. Four transactions per
     round, so a busy connector takes a few rounds to pay everyone; the order is by peer key and
     the same on every node.
   - every connected peer gets a `last_will` output saying so, with the deadline, its balance and
     where the money is going; `info` shows `winding: true` and the lease fact to anyone who asks.
     A peer that wants its money somewhere other than the channel it funded from should have
     said so beforehand: the notice and the first payouts go out in the same round.
3. Should the hosting be paid for again after all — a top-up, a host coming back — normal
   operation resumes once a full moment more than `lastWillSec` is paid for (peers hear
   `last_will … active: false`); nothing already paid out is asked back, and peers simply fund
   again.

   - once every claim is redeemed, nothing is in flight and no peer is left with a balance that
     can still be paid, the [liquidity providers](#liquidity-providers-shares-of-the-pool) are
     cashed out — their shares sold at what the pool is then worth, all at one price, and paid
     out like any balance.

What the last will does not do: it leaves the cluster's own share of the pool (the deployer's
float and the fees on it, and the ledger reserve) in the account, since no one owns it; it
cannot help a peer whose money it never knew
where to send; it cannot pay out more than is on the ledger (a shortfall is deferred, and dies
with the cluster if nothing arrives); and it cannot run if the cluster dies faster than its clock
can see. Set a payout address early — it is where your money goes when the connector cannot ask
you.

## Succession: the heir

A running cluster cannot be upgraded — there is no admin key, and the code every node executes
is the code it was deployed with. What it can do is be **succeeded**: hand everything it holds
to a newer cluster, in a way that never puts a peer's money anywhere a person chose. The whole
mechanism is one message, from one key, and its effect is deferred by a notice period.

The **steward** is a HotPocket user key named in the cluster's configuration (`stewardKey`; on
the mainnet deployments, the key the deployer uploaded the contract with). It can send the
cluster exactly one thing: `succeed`, naming the **heir** — the heir's Xahau account, the
endpoints of its nodes, and the SHA-256 of the code it runs (which the heir reports itself in
its `info`). Nothing else the steward sends is any different from any other peer's message: it
cannot move money, change a parameter, or shorten what follows. Without a `stewardKey` the
cluster cannot be succeeded at all, and its end is the last will.

1. **Notice.** The cluster tells every connected peer (`successor … phase: "announced"`), shows
   the heir in `info`, and carries on exactly as before for at least `successionNoticeSec`
   (seven days by default; the steward may ask for longer, never for less). Anyone who does not
   want to follow withdraws (`settle_to` + `withdraw`) in that time; anyone who does need do
   nothing. The steward may take the name back (`succeed … cancel: true`) or name a different
   heir, which starts the notice again. Naming is refused while the last will is running: the
   notice has to be given while all is well.
2. **Hand-over.** When the notice has been served, the cluster stops taking money in (Prepares
   get `F02 connector has handed over to its successor at …`, claims `claim_ack … reason:
   connector has handed over`), redeems every channel whatever the amount, and then pays:
   - every peer's balance above `lastWillMinDrops` **to the heir's account**, as a Payment
     carrying that peer's public key in an `everlink/inherit` memo — the heir credits it to the
     same key, so a peer keeps its balance without lifting a finger (see below);
   - a peer that asked to `withdraw` and named an address, **to that address**, as it asked
     (four transactions per round, peers in key order; payouts made this way say `inherit: true`
     and `to`);
   - a peer the heir keeps refusing (three rejected payments in a row) is tried at its own
     payout address or channel owner instead, and the heir again after that; none of these
     failures counts against the address's ordinary payout record.
   Then the treasury follows, in three payments tagged `everlink/bequest`: the EVR, less a few
   moments of hosting for every node (the renewals keep running until the XAH is through), the
   XAH down to the ledger's own reserve for the account and the fee, and finally the EVR that
   was held back. Should the ledger want more kept than the configured reserve, the XAH is sent
   for a little less each attempt (0.1 XAH) rather than for ever; should the heir be unable to
   receive EVR (no trust line), it is left behind after five tries. Then the hand-over is
   **done**: nothing more is renewed, the leases run out, and the cluster answers `info` with
   the heir's address until its hosts reclaim it. Money that arrives after that — a channel
   pushed on-ledger, a late payment — is handed over the same way, the fee coming out of it.
   While nothing has yet reached the heir, the steward can still take the name back, and the
   cluster returns to normal with the balances refunded; once a single payment has, it cannot.
3. **If the last will fires first** — the hosting lapsing while an heir is named — the
   hand-over starts at once rather than at the end of the notice, but with the last will's
   promise kept: a peer with a payout address or a channel owner is paid **there**, as the last
   will would have; only a peer with neither, whose money the last will could not have
   delivered, goes to the heir, and it is given a hundred rounds after the notice to name an
   address first. The steward gains nothing on this path that the peers would otherwise have
   kept.

On the heir's side, the configuration names the **predecessor** (`predecessorAddress`). Every
observation of the ledger looks for that account's successful XAH Payments to the heir that
carry an `everlink/inherit` memo, votes them as facts like everything else, and credits each
transaction hash exactly once to the key in its memo — whether or not that peer has ever
connected. The peer hears `inherited` when it is online, `balance` lists what it inherited,
and `info` counts the payments. Payments from anyone else, payments without a valid key, and
the treasury's own bequests are not credits. The scan is bounded (a thousand transactions per
observation, one ledger read whole when that fills a page) so that a flood of dust to the
heir's account slows it down but never stops it.

What succession does not do: it does not move state — no channel bookkeeping, no payout
addresses, no fee history — only balances, which is why a peer that wants payouts from the heir
sends it a `settle_to` of its own; it does not let the steward choose where any peer's money
goes, only where the cluster's fees end up; and it does not protect the treasury against an
heir that runs bad code, which is why an heir is meant to have run for days on its own account
before it is named, and why its build hash travels with the name.

## Where the fees go

Fees accrue in XAH in the connector's account and are the only income of the cluster — the
income of the **pool** (below), which is what the cluster's equity is called once anyone else
holds a share of it. When the account's EVR balance falls under `evrReserve`, and there is free
equity (ledger balance minus reserve minus everything owed to peers), the treasury places an
immediate-or-cancel offer on the Xahau DEX to buy EVR with up to `evrTopUpXahDrops` of XAH,
asking at least `evrTopUpMinEvr` for it; if the book cannot fill it, it waits twenty rounds and
tries again. That EVR is what the lease renewals below are paid with. On the mainnet runs the
leases cost millionths of an EVR per hour, so no DEX purchase was ever needed.

## Liquidity providers: shares of the pool

A connector needs float: a payment is forwarded on the strength of the connector's balance
before the fee ever comes in, and a peer's payout is a Payment from the account. The float of
the mainnet clusters was the deployer's few XAH. Anyone can add to it — and be paid for it —
by turning balance into **shares of the pool**, and back.

**The pool** is the connector's own money: what its account holds on the ledger, plus what
its unredeemed claims will bring in, plus what its own channels to peers hold beyond the claims
it has signed on them, **less** everything it owes its peers (balances, holds,
payouts in flight) and the ledger's own reserve for the account (the smaller of `reserveDrops`
and `lastWillReserveDrops`, or the reserve the ledger was last seen to require, whichever is
higher). EVR bought for hosting is not counted: it is spent, not held. `pool` (a read request)
and `info.pool` report the value in drops.

**Shares** are a claim on that value, pro rata. `lp` with `deposit` moves drops out of your
balance into shares; the first deposit ever made is the pool's beginning, and at that moment
the float the cluster already has becomes **its own shares**, one per drop, so the first
provider buys in at the same price as every later one and never owns the cluster's float.
A deposit of `d` drops into a pool worth `V` with `S` shares outstanding buys `d × S ÷ V`
shares, rounded down. Rules: at least `lpMinDepositDrops` (1 XAH); no more than your balance
(`deposit: "all"` puts it all in); the pool may not be worth more than `lpMaxPoolDrops` after
it (100 XAH by default; 20 XAH on the mainnet deployments); a pool worth nothing or less takes
no deposit (it would eat part of it); none during a wind-down or a hand-over.

**Value.** Every fee raises the pool's value and so every share's, the cluster's own included;
every cost lowers it — the EVR the treasury buys for hosting, the fee of every transaction it
signs, probe credit written off with a peer that never repaid it (at most 1 XAH, ever), and a
claim the connector credited but could not redeem (a channel that closed during an outage
longer than its settle delay: the peer keeps its balance, the pool bears the loss). A share is
worth `V ÷ S`; `pool` tells you `yourValue`. There is no other return: no token, no interest,
nothing a person decides.

**Selling.** `lp` with `withdraw` sells shares back at that value into your balance, which is
then paid out like any balance (`settle_to` and `withdraw`, or the payout threshold). One
limit: a sale may only turn into balance what the connector could pay out **right now** beyond
everything it already owes while keeping its operating reserve (`reserveDrops`) — its
**liquidity**, `liquidValue` in `pool`. Claims not yet redeemed and the operating buffer are
pool value but not liquidity. `withdraw: "all"` sells every share that can be sold now
(`sellableShares`); a number is sold whole or refused (`the pool is not that liquid now`, with
the number that would sell). What does not sell today sells as fees come in, or is cashed out
at the end. Shares worth less than a drop do not sell.

**At the end.** Providers hold the residual — that is what a share is — so in a
[wind-down](#if-the-cluster-dies-the-last-will) or a [hand-over](#succession-the-heir) they
come **last**: no deposit and no sale is taken from the moment either begins, and once every
claim is redeemed, nothing is in flight and no peer holds a balance that can still be paid,
every provider's shares are sold at once, all at the same price, each less the fee of the
provider's own payout, into balances that go out with the rest — home, or to the heir under the
provider's key, where it is a balance again (deposit it there if you want shares there). In a
last will a balance with nowhere to go stays a liability the pool does not own; the providers
are cashed out of what is left after it. `lp … cashedOut: true` tells a provider it happened.

**What a provider does not get:** any say. No parameter, no vote, no voice in who inherits, no
way to pull the cluster's own shares. The bargain is the fee income of a machine nobody
controls, against its costs and its bugs, for as long as one wants to leave money in it. A
provider is never forgotten by the peer bookkeeping, however long it stays silent.

On mainnet the pool has made one round trip so far (6 September 2026, the fourth cluster): a
2 XAH claim, a 1 XAH deposit that began the pool with 6,995,849 shares of the cluster's own,
a sale at the unchanged price, a payout — a hundred seconds, every step on the ledger
([proof.md](proof.md#day-four-evening-the-twelfth-cluster-and-the-pool-with-real-money)).

## Keeping the hosts paid

Every node of the cluster is a leased Evernode instance, paid for in moments (hours) from the
connector's account, and a lease that is not renewed ends with the instance. The lease fact
(above) lists every node with the time its hosting is paid until, on the same pessimistic clock
the last will uses. From that the core plans renewals like any other settlement:

- a node is due once it has `leaseExtendAheadMoments` (two) of hosting left; the one closest
  to running out goes first, and **one node is renewed per round** — each renewal is a
  multisigned EVR payment to the host, carried out in the submission phase like a payout,
  never cut short by the housekeeping phase's time limit;
- each renewal buys `leaseExtendMoments` (24) more moments;
- a host that will not take the payment — inactive on the Evernode registry, out of reach,
  its hook rejecting — is that node's problem alone: the node waits out a backoff of its own
  (20 rounds, doubling per failure, at most 200 — ten minutes) while the others are renewed
  on their turn, and a success resets it. `info` shows the bookkeeping as `leases`, and the
  node's `diag` events (`{"t":"diag","events":500,"filter":"lease"}`) show every attempt;
- nodes everpocket is still bringing up (their initial life) and nodes at their maximum life
  are left to everpocket, which also keeps pruning dead nodes and buying replacements.

This replaces everpocket's own renewal loop, which renews one node per housekeeping round in
cluster order and retries a failing one until it succeeds — so one host that would not take
the payment held every node behind it in the queue until their leases ran out. That is how the
second mainnet cluster died (see [proof.md](proof.md#day-two-how-the-second-cluster-died)).
