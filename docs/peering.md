# Peering: from a hub to a network

*Written on 6–7 September 2026, while the fourth mainnet cluster waited for its unattended
renewals, and revised twice as it was written: once after a review of the first draft found
that its money model lent, and again after a review of the second found four ways in which the
remaining exposure was larger than it claimed. Built on 7 September, in four stages — the
claim-binding rule, the key, outbound channels, the link — on top of the code as it was,
changing as little as possible of what peers already do; and rebuilt in a fifth that night,
when the first two mainnet clusters to try the link showed that its A → B half could not work
on HotPocket at all (§"The carry that never was"). Where the built thing differs from the
design as written, the section "Built" says how, and the paragraphs below say what the code
does. Proved on mainnet at 07:08 UTC on 7 September 2026: Alice at the seventeenth cluster
paid Bob at the sixteenth 0.5 XAH over STREAM, three packets across the two clusters, settled
by claims on the channel the seventeenth had opened to the sixteenth, both books agreeing
after ([proof.md](proof.md#day-five-night-the-sixteenth-and-seventeenth-clusters-and-the-first-payment-across-two-clusters)).*

## Built

Everything in this note is now built in code and covered by the test suite, including the three
pieces that were deferred in the initial 7 September release:

1. **Multi-hop routes beyond direct neighbours (`Alice → A → B → C → … → Bob`):** each cluster
   advertises its reachable targets (direct funded neighbours plus already-verified routes up to
   `maxRouteHops`, default 4) in its FROST-signed mailbox `head.routes`, naming the exact Xahau
   payment channel ID for every hop. A receiving cluster asks the ledger (`routeChannelsWanted`,
   via `xrplApi.getLedgerEntry` in `XahauBridge`) to verify every transit channel is open,
   unexpired, funded (`amount > balance`), and owned by the claimed hop pair before routing any
   packet along it, refreshes transit channels periodically, picks the shortest verified path
   with loop prevention, and automatically fails over if a transit channel closes.
2. **Automatic neighbour succession carry-over:** when a neighbour `B` announces and hands over to
   an heir `B'`, `B`'s `successor` and `payout { inherit: true }` notices flow through `B`'s
   signed page to `A`. `A` closes its outbound channel to `B` (`why: 'succeeded'`), discovers `B'`
   from the ledger, receives `B'`'s signed `inherited` confirmation, credits its own book at `B'`,
   and spends the inherited balance there first.
3. **Ledger-verified neighbour payouts:** when a neighbour reports paying `A` back on-ledger,
   `A`'s bridge verifies the transaction hash (`neighbourPayoutsWanted`, via `xrplApi.getTxnInfo`)
   against Xahau. Confirmed payments credit `verifiedPaidOut` and restore `unearnedAt` cap
   headroom without double-subtracting from `poolValue`; fake or unconfirmed payout hashes are
   reclassified into `writtenDown` after `LEDGERS_UNTIL_LOST` and permanently sever the neighbour
   (`mismatch.hard`) once losses reach the cap.
4. **5-of-7 BFT quorum hardening, pipelining & cross-ledger peering:** clusters default to 5-of-7
   BFT supermajority (`bftQuorum`, `quorumMajority`, 5-of-7 FROST, operator-domain and `/24`-subnet
   diversity verified by `assessQuorumTrust` and `SelfRenewingNomad.grow()`). Mailbox pages serve
   up to 250 entries/page, same-round claims to a neighbour coalesce into one cumulative claim
   preceding the batch, single packets structurally larger than `neighbourBalanceCapDrops` get
   instant RFC-27 `F08` path-MTU feedback (preserving `T04` when in-flight holds saturate the cap),
   and clusters with a secondary XRPL vault advertise `;xrpl=<rAddress>` in their Xahau `Domain`
   (and optional `ledgers` in `head.routes`), settling XRPL-to-XRPL cluster hops in `XRP` and
   bridging `XRP ↔ XAH ↔ Issued IOUs` across autonomous 5-of-7 clusters (`npm run demo:crossledger`).

The simulator runs 2-, 3- and 4-cluster topologies on a shared mock ledger (including full-duplex
unmodified `ilp-protocol-stream` across `Alice → A ↔ B ↔ C → Bob` in `sim/demo-multihop.js` and
`test/multihop.test.js`); the production bridge is exercised over 2- and 3-cluster topologies
through an in-process HotPocket client (`test/peering.test.js`, `test/xahau-bridge.test.js`,
`test/multihop.test.js`), and the rules of the link are pinned one by one on a single core
(`test/peering-rules.test.js`). Two reviews of the built code, on the day, changed it in ways
the design had not foreseen, and those are the paragraphs below marked *built*:

- The page is signed per entry and per head, not as one digest, so that a page of it can be
  served and verified whole (one signature per entry and one per neighbour per round, all in
  the round's one signing batch), and the bridges verify a page under the neighbour's key
  before proposing it; the ledger's facts and the neighbours' pages are voted apart, so that
  pages, which differ from node to node, never keep the ledger's facts from their majority.
- A cluster's own record of its money at a neighbour counts a claim only once the neighbour
  has acknowledged it; the neighbour's signed head lowers that record and never raises it;
  what is written down is a loss counted against the cap, and past the cap the neighbour is
  done with. The design's "no drift is ever accepted" was too strong for one honest case — a
  Fulfill that arrives after our own expiry — and this is the rule that bounds the dishonest
  ones the same way.
- A key names one cluster: an account whose Domain copies a neighbour's key is ignored once
  that neighbour has signed anything to us, and displaces it only before.
- A packet towards a neighbour is held for the whole of the window shaved off it, and a
  neighbour that goes quiet keeps its packets until they expire; a packet or claim in the page
  that grew stale becomes a bare acknowledgement under the same number, so the sequence has no
  hole; a page that is full takes nothing that needs an answer instead of dropping one.
- *Stage 5, the same night:* nothing is pushed between clusters. The design's A → B half — an
  outbox carried into B's consensus as inputs by A's nodes — cannot work on HotPocket, which
  drops a user's input when the user leaves before a ledger takes it, and A's nodes cannot
  stay (§"The carry that never was"). Everything A says to B is in the one signed page B's
  nodes read; the only push is a hello. A neighbour's answer to a packet is proof it took it,
  whatever its head acknowledges (a review found the packet otherwise counted twice against
  our book by a neighbour acknowledging less than it answered, and the cap slipping by that).

## Why

Everlink today is a hub: one cluster, its peers, its account. Ryan Fugger's Ripple (2004) was
the opposite shape — value moving along chains of bilateral relationships, nobody holding the
whole thing — and Interledger kept that shape when it generalised it: connectors settle with
each other bilaterally, packets cross many of them, each hop knows only its neighbours. A hub
is where a network starts, not where it stops. The question is how two Everlink clusters — on
different hosts, with different accounts, nobody holding a key to either — become each other's
peers, so that Alice, who peers with cluster A, can pay Bob, who peers with cluster B, and A and
B settle between themselves on Xahau by the same rules everything else already follows.

The answer is short: **a cluster is just another peer, once it can sign as one key.** The
design is one new primitive — a key held in shares by the nodes — one new mechanism between
contracts — the link — and a payment channel where the first draft had a Payment.

## A cluster as a peer: one key

A peer today is an ed25519 key with a balance. It funds itself with claims on a payment
channel it opened to the cluster's account, and it is paid out to a Xahau address. The one
thing a cluster lacks in order to be exactly that is the key. The design note (§5) says why:
the cluster deliberately has no single key, which is why its payouts are multisigned Payments
rather than channel claims — and why the first draft of this design funded a cluster's
balance at its neighbour with a Payment too. A Payment to another machine is a loan to it,
though, and the section on settlement says why no rule can make it otherwise. So the design
takes the step the note already named: **threshold Ed25519** — FROST, RFC 9591 — one public
key whose signatures need a quorum of the nodes' shares, and verify under any Ed25519
verifier: HotPocket, Xahau's payment channels, another cluster's core.

- The shares live where each node's signer key already lives: on the node, outside consensus
  state, never on the ledger. The nodes generate them among themselves (a distributed key
  generation over NPL, each share encrypted to its node's signer key), and vote the public
  key into state as a fact. Two of three nodes sign; one cannot, exactly as one cannot sign
  for the account. Two nodes lost at once lose the key — and the account, which is the same
  event.
- The key is **replaced, not re-dealt, whenever a node leaves.** Shares cannot be revoked the
  way a signer is struck from the signer list on the ledger: a host that once held a share
  holds it for ever, and two hosts that held shares of one key at any time — one of them long
  since replaced by Nomad — would be a quorum of that key for as long as it was accepted. So
  every replacement makes a new key by a fresh generation, and what was signed with the old
  one is retired with it (its channels close; below). The identity a neighbour keeps is the
  cluster's *account*; the key is whatever the account's newest channel names, and a departed
  host's share is a share of a key nobody accepts any more.
- One key signs two things: **claims** on the channels the cluster opens to its neighbours,
  and the **page** it keeps for each neighbour — every entry once, its head each round the
  neighbour is there to read it. A host that reads its node's share holds one of three; two
  hosts that collude are the cluster, on the ledger as here.
- *Built, 7 September 2026* (`contract/src/adapters/threshold-key.js`): the FROST
  implementation is `@noble/curves`', which the contract already bundled; the key generation
  is its Pedersen-style DKG, three exchanges over NPL in one round, round-two shares encrypted
  to ephemeral X25519 keys announced in round one; every facts round the nodes poll whether
  each holds the key for the current set of nodes, and make a fresh one when any does not
  (generation needs every node; a failed attempt is retried on an agreed schedule, every
  twentieth ledger, so the nodes never fall out of step); signing is the two exchanges with
  nonces never written down, the signers being the quorum with the lowest identifiers among
  the nodes that committed. The simulator's clusters make their key in their first round and
  sign claims with it; the mainnet proof comes with the next cluster. *Also built, the same
  day:* outbound channels to ordinary peers — a peer that asks is paid by claims on a channel
  the cluster opens to its address under the key ([money.md](money.md#paying-out-by-claim-the-connectors-own-channels)),
  which is the channel-and-claims mechanism a cluster peer will use, exercised first on people.

With the key, the substitutions of the first draft collapse into the ordinary peer model:

1. **Identity is the account, signing with the key.** Cluster A is a peer of cluster B under
   A's current threshold key — one peer record like any other, kept by B under A's account
   across the key's replacements, and the same at every neighbour.
2. **Funding is a channel and its claims.** A opens a payment channel from its account to
   B's — a multisigned `PaymentChannelCreate`, its `PublicKey` A's threshold key — and pays
   for each packet with a claim signed by the key, cumulative, riding in the same message as
   the Prepare. B's core credits it as it credits Alice's: the channel is in the channel fact
   B already votes, the claim is verified against the channel's `PublicKey`, the difference
   over the last claim is credited, and B redeems on the ledger at its threshold with the
   multisigned `PaymentChannelClaim` it uses for everyone. One rule changes for everyone: a
   channel is bound to the identity its `PublicKey` names when the channel fact first shows
   it, and never to whoever presents its first claim. Until this design's review the first
   presenter bound a channel and was credited, so a claim seen in passing — by the operator of
   the node it crosses, in the clear — could be re-submitted under a smaller key in the same
   round and taken. That is fixed in the code now: a channel's first claim carries the channel
   key's signature over the presenter's HotPocket key, and a channel whose `PublicKey` *is* the
   presenter's ed25519 key needs none — which is exactly the form a cluster peer takes, so its
   claims need no proof beyond the entries they travel in, signed by the key that owns the
   channel.
3. **Payout is to the account.** What B owes A beyond A's claims — the refunds of packets B
   rejected — is A's balance at B, paid out to A's account like any peer's to its address,
   which A names with the `settle_to` every peer sends and which is the source of its channel
   in any case. A cluster's withdrawal is paid whatever its size above the fee: a neighbour's
   `minPayoutDrops` is a rule for people, and a cap set below it would otherwise wait for ever.

Everything else is untouched: balances and holds, the fee, the payout threshold, pruning (a
peer with money is never pruned), the last will (A's balance at B comes back to A's account),
the hand-over (it goes to B's heir under A's key, which the heir's `everlink/inherit` scan
accepts as it stands, a key being a key), the pool. Four things are not untouched: presence,
the two limits meant for strangers, the booking of a neighbour's payout when it lands, and the
timing of a wind-down — each is listed where it arises below.

## The link between two contracts

The one genuinely new mechanism is how a message gets from one contract to another. A
HotPocket contract cannot deterministically open a connection; only users can talk to it. And
a contract does not stay up between rounds: HotPocket starts the contract process for each
round and ends it after, which is why the bridge connects to Xahau afresh every round (about
350 ms) rather than keeping a socket — and why a node cannot sit on a connection waiting for
another cluster's outputs. So the link is built from the primitives the design already trusts
— **inputs from users**, **read requests answered from state**, **facts voted by nodes** —
and from the key.

- **Each way: a page, signed by the key, read by the other's nodes.** A's core puts
  everything it has to say to B — a Prepare with its claim ahead of it, an acknowledgement, a
  `withdraw`, and the Fulfill or Reject for each of B's packets, the acknowledgements of B's
  claims, the status of a payment to B — into one *page* for B in its state, numbered in one
  sequence, and keeps a *head* for it: A's round, how far A has taken B's page, the number of
  the newest entry, and B's balance and hold at A as A sees them. Each entry is signed by A's
  key once, when it is written (a claim in it under a second signature, the claim's own), and
  the head is signed each round B is present, every few rounds while A wants B to hear it — a
  neighbour just learnt from its Domain, or one somebody wants to route through, or one heard
  lately — and now and then otherwise, all in the round's one signing batch; the signed head is
  the word presence is made of, and the first word has to come from somewhere. Any node of A
  answers a read request with the head and a page of the entries after the number B names,
  and serves nothing the key has not signed. Every round, B's nodes read it — each from a
  different node of A, by rotation — verify the head and the entries under A's key, propose
  what verified, and vote it into B's next round as a fact (a vote of its own, apart from the
  ledger's facts, which the pages — different at every node — must never hold up), the newest
  validly signed head winning. B's core takes the entries once and in order: A's packets,
  claims and acknowledgements as A's own inputs, A's answers to B's packets as the replies they
  are. A node of A can serve a stale page; it cannot invent one, or one for another cluster,
  since both accounts are under the signature. B's own head says how far it has taken A's
  page, and A prunes by that — up to what A's last signed head had served, and never
  otherwise: an entry unacknowledged is money on one book that would be refunded on the other,
  so a page that is full takes no new message of the other's that needs an answer until the
  other reads, and the other, whose own copy waits until it is taken, loses nothing. A
  neighbour's answer to a packet is proof it took the packet, whatever its head acknowledges.
- **The hello: the one push.** B reads A's page only once it knows A — from A's Domain, which
  it reads when a packet names A's account, when a channel of A's to B's account shows on the
  ledger, or when a node of A says hello: one input, `{t:"x",from:<A's account>}`, from a
  throwaway user, that makes B read that Domain (rate-limited per account, as a packet naming
  it is; the sender is nobody). A's bridge says it when its read of A's page at B comes back
  "does not know us yet", one node per round, and that node stays connected until B's ledger
  has taken the input or a budget runs out — a HotPocket node drops the input of a user who
  has left, so the stay is the whole point — in the background of A's round.

What leaves a cluster is an agreed, signed output; what enters is a signed, voted fact. No
node of either cluster can invent a message; forging one takes a quorum of the other cluster,
which is to say the other cluster. That is the property the whole design is built around, and
it costs one round of latency per direction per cluster: an entry written in A's round is
signed in that round's batch, read by B's nodes in B's next round and taken then, and B's
answer comes back the same way. On mainnet, where a cluster's rounds are some seven seconds
apart and an input takes two of them to become an output, a packet from Alice at A to Bob at
B and back took 45–48 seconds on the night of the proof: STREAM's thirty-second packets
cannot cross two clusters there, sixty-second ones can (`maxHoldMs`), and a sender is well
advised to size its packets to the neighbour cap itself rather than find it by halving.

### The carry that never was

The design as first built pushed A's messages: after every round A's bridge signed the
outbox, every node of A connected to a node of B as a throwaway user, submitted the entries
as contract inputs, and disconnected — the carrier being transport, B's core checking the
entry's own signature. On 7 September 2026 the first two mainnet clusters to run it, the
fifteenth and the thirteenth, sat through forty probes with B never receiving a single input.
A probe against B's node settled it (`deploy/testnet/carry-probe.js`): an input submitted the
way the carry did — connect, submit, close at once — was never collected by any round; the same
input with the user staying connected was accepted, nine to fourteen seconds later, in the
ledger that closed with it. HotPocket keeps a user's pending inputs with the user's session
and drops them when the session ends before a ledger takes them; the status the client waits
for is that ledger's. A's contract process lives for one round, and a node that stayed the
neighbour's round for every message would make every round of A's that much longer. So the
outbox is gone: a page is read, a read needs no consensus and no session, and the one input
that remains — the hello — is rare enough that a node can afford to stay for it. The
simulator has followed: a user that leaves with inputs queued loses them there too.

Signing has its own rules, because the process dies every round. A FROST signature takes two
exchanges among the signers — commitments, then shares — or one, when each node has sent
commitments for later use a round ahead, which is how the batch of a round is signed in one.
A commitment's nonce is used once or the share leaks, so each node marks a nonce spent on its
own disk before the commitment leaves it. The signatures themselves are kept beside the
shares, outside consensus state: a node that missed an exchange signs nothing that round and
forks nothing, and a node of B serves its page's signatures from its own files, as the
diagnostics are served today. The vote on what A's nodes read is reduced per field, in a fixed
order, from the votes received, under the timeout rule of the facts vote — a node that misses
the vote takes nothing that round, as today.

Two books. A's own record of its money at B is A's, kept by A's core as it forwards and as
B's answers arrive, in four numbers per neighbour: what it has *signed for* on its channels
to B over the whole peering, what B has *earned* by the Fulfills A honoured, what is *in
flight*, and what is *free* at B — the last counting a claim only once B has acknowledged it
(a claim on its way counts as usable, since it precedes the packet that needs it and B takes
the page in order, and no more). B's signed head, read with the page, carries B's round and
is applied only when newer than the last; its word about what it holds of A's free is compared
with A's record once every answer up to that head is in, and **lowers A's record and never
raises it**. Lower means B kept something A counts: a Fulfill B honoured after A's own expiry
had refunded Alice — the one honest case, which the shave makes rare — or a lie; either is
written down as a loss, and the losses count against the cap (below) as money B holds
unearned. Higher means nothing: what B will not corroborate A does not spend, and what B says
it holds beyond A's record it can only ever give back. The one thing B's word raises is the
record of the claims B took, up to what A signed — that is B's word about A's own signature.
A claim B refuses because its channel fact lags A's is sent again a few rounds later, for the
channel's whole watermark (a claim is cumulative); one B refuses for good, or a loss past the
cap, is a mismatch: A routes nothing more through B, closes the channel — the remainder comes
home — and, for the loss, for good. *(Built as here; the design said no lower balance would
ever be accepted, which the honest late Fulfill made impossible, and this rule bounds the
dishonest ones the same way.)*

## Addresses

A cluster's ILP prefix becomes `g.everlink.<account>` — its master account, unique and
verifiable on the ledger — and its peers' addresses `g.everlink.<account>.<key>`. ILDCP tells
every peer its own address, so clients adapt without being told. Routing is by prefix: a
packet for `g.everlink.<X>.…` goes to our own peer with that key if X is us, to direct neighbour
X if we have a healthy channel to it, otherwise along the shortest ledger-verified multi-hop
route to X (up to `maxRouteHops`), or triggers direct Domain discovery if a peer slot is free, and
is rejected `F02` otherwise.

## Settlement: a channel per neighbour, a claim with every packet

A can forward to B only what A has paid for at B, the rule every peer lives under, and it
pays the way every peer pays: by claim. The channel A opens to B holds A's **float** —
`outChannelDrops`, 2 XAH on the mainnet deployments — on the ledger, in A's channel, in A's name. Each Prepare A
forwards carries a claim for as much of the channel as A has spent so far; the money reaches
B's account only when B redeems, and only up to what A's key signed. A tops the channel up
with a multisigned `PaymentChannelFund` when less than half of it is unclaimed, and opens it
in the first place only when it first has a packet for B — an intent like a lease renewal,
voted and co-signed, paid from the pool's liquid value and never below the operating reserve.
A neighbour nobody sends anything through costs nothing, not even a channel.

What this does to the risk is the point of the revision. Money in a channel is not at the
neighbour's mercy: B can take what A's claims say and nothing more, and when A closes the
channel — on a wind-down, a hand-over, an idle eviction, a mismatch — the unclaimed remainder
returns to A's account after the settle delay by the ledger's rule, whether B is alive, dead
or lying. A neighbour that dies fast, the one case the first draft could not cover, takes
nothing of the float. What remains exposed is smaller, and named:

- **What B holds of A's unearned.** A claim is money the moment it is signed: a lying B can
  deliver a packet, keep the claim that paid for it, and show A a Reject, so that A refunds
  Alice and believes B still holds the money as A's balance. What B holds of A's that it has
  not earned — signed for, less earned by the Fulfills A honoured, less what B kept and A
  wrote down — is counted by A alone, never by B's word, and A bounds it *before* signing: no
  claim is made that would take it past `neighbourBalanceCapDrops` (a quarter of the float,
  say). The cap is at once the most a neighbour's lie can be worth and the most that can be
  free and in flight at it — the cap every three rounds or so, which is the throughput ceiling
  of a neighbour, and the operator's to set. *(Built: the losses written down count against
  the cap, so an honest neighbour's late Fulfill costs headroom once and not for ever; a
  neighbour whose losses reach the cap is done with, for good.)*
- **A's balance at B** — the refunds of packets B rejected, which B holds against A's next
  claim. In honest operation the next packet spends it and it stays near zero. It comes home
  when A winds down: a `withdraw` in A's page for B, B's ordinary payout to A's account, asked for
  every hundred rounds until B's head shows it paid. B's word that it paid names that fall of
  its book a payment rather than a loss, and takes the money off the pool's count of A's money
  at B; it never lowers the cap's count on its own. Instead, A's bridge verifies the reported
  payment transaction hash on the ledger (`neighbourPayoutsWanted` / `xrplApi.getTxnInfo`): once
  confirmed as a validated `Payment` from B to A, `verifiedPaidOut` is credited and restores cap
  headroom; if it fails or never lands after `LEDGERS_UNTIL_LOST`, it is reclassified into
  `writtenDown` and trips a permanent hard mismatch at the cap. The honest-quorum assumption that
  peers make about a cluster's nodes, a cluster now makes about its neighbour's nodes, to the
  amount of the cap.
- **B's unredeemed claims** — the mirror image, B's exposure to A, bounded by B's
  `redeemThresholdDrops` and backed by the channel: an owner closing a channel must wait the
  settle delay, and B accepts claims only from channels with `minSettleDelaySec` or more, as
  from anyone.

The pool's accounting gains two lines, shown by `pool` and `info`: the channels' unclaimed
remainders, taken from the channel fact — money on the ledger, as hard as the account's — and
the balances at neighbours, at A's own record, capped, the soft part. Neither counts as
liquid, so the limit on what providers may sell at once is untouched. The intents that open,
fund and close channels carry the intent memo and are reconciled like payouts, with the
channel fact as the final word on whether they landed; they move an asset and settle no
liability, and are excluded from the liabilities as a bequest is. The money page would gain
one paragraph: floats are paid from the liquid value, never from peers' money; the pool's
assets include the channels at the ledger's word and the balances at neighbours at the
cluster's own, up to the cap; and the providers' new risk is a neighbour that lies, at most
the cap per neighbour, at most `maxClusterPeers` neighbours.

There is no reciprocity and no bond. B's channel to A is B's own affair, opened when B first
has a packet for A, and the two directions do not depend on each other. A cluster that wants
no exposure at all sets `maxClusterPeers` to `0`: it opens no channels, keeps no balance
anywhere, and still delivers for any cluster that opens a channel to it — riskless, since the
money is in the channel and the claims are signed.

**Why not a Payment.** The first draft prepaid a float by Payment and made floats reciprocal,
so that a neighbour who vanished with ours left its own behind. That cannot be made to work,
and the reason is worth a sentence: money at a neighbour that the neighbour may spend is a
loan to the neighbour, however it is labelled, and the only money of theirs that covers our
loan is money of theirs we forbid them to spend — so if both sides are to be covered, neither
can spend, and if either can spend, the other lends. Collateral, netting and lazy reciprocity
move the loan around; only the ledger holding the money removes it, and a channel is the
ledger holding it. The price is the key.

## Peering: declared by the channel, nobody's permission

Two clusters become peers with one transaction and no person. A's channel to B is A's
declaration: its `Account` is A's account, and so A's identity, A's prefix and A's home; its
`PublicKey` is the key A signs with. The endpoints of A's nodes are in A's account's `Domain` field — set by a
multisigned `AccountSet` when the cluster starts and again when Nomad replaces a node, a
cluster's phone book, readable by anyone from `account_info`. B sees the new channel in the
channel fact it already votes, reads the source's account once, and, finding a `Domain` that
names an Everlink key and endpoints, records the account as a cluster peer under that key — a
later `Domain` from the same account with a new key moves the record, whole, to the new key,
packets in flight included. From then on B reads A's page under A's key and A reads B's. B
opens no channel in return; it opens one when it has something to send. A declaration from an
account is as authentic as the account, and a cluster's channel is as authentic as its
signers. *(Built:)* a `Domain` is read again when a page from the account fails to verify
under the key we know, when a channel of the account's appears under another key, and every
thousand rounds regardless — at most once in twenty rounds per account, whoever asks; and **a
key names one cluster**: an account whose `Domain` copies a neighbour's key is ignored once
that neighbour has signed a page head to us, and displaces it only before, since a `Domain` is
cheap and anyone can copy a key into one, but only the cluster can sign with it, and both
accounts are under every signature it makes.

**Presence.** Three places in the core equate a peer with a HotPocket user connection, and a
cluster peer is never connected: its nodes read and leave. So a cluster peer is *present*
while a signed head of its arrived within `clusterPresenceRounds`, and never before the
first; and since a cluster that waited for the other to speak first would wait for ever (the
first mainnet pair did, for a round of probes, until this was written), a neighbour just
learnt from its Domain, or one somebody wants to route through, or one heard lately, has its
head signed afresh every few rounds until it answers — a fresh round in the head is a fresh
word — and answers the same way; a packet towards it is never swept for its absence (quiet
is not gone: it may still be fulfilling, and its answer is money on both books) but expires on
its own clock, at the sender's expiry or the window after its own; its outputs go to its page
instead of a connection; and the limits meant for a stranger who is one person —
`maxPendingPerPeer`, the probe credit — do not apply to a neighbour, which has prepaid by
claim and carries the packets of many. A neighbour's limit is its channel, and the page its
answers wait in.

**Admission.** Anyone may open a channel to a cluster and be its neighbour inbound. That costs
the cluster a peer record, bounded by `maxPeers` and pruned by idleness like any other, and
nothing else, since inbound traffic is paid for by claim. Outbound — the cluster's own money —
is opened only on demand, at most `maxClusterPeers` channels, and the idlest is closed when a
new neighbour is wanted and the slots are full, its remainder coming home after the settle
delay. A wallet with a WebSocket server can pretend to be a cluster and gains from it nothing
but a slot: the channel to it stays the cluster's, and what such a fake could take is the cap,
once, by lying about packets that the cluster's own peers sent to the fake's. A
cluster that wants more than that before it opens a channel can ask the ledger for what a
wallet cannot fake cheaply — a signer list of three or more, Evernode lease tokens owned by the
account — and the rule is worth adding the day a stranger asks.

The steward is not involved; the steward's one message stays the heir. Closing a peering is an
act of the rule — idleness, a mismatch, a wind-down — not of a person, and no defensive
`unpeer` message is needed, since a cluster's channel is closed by the cluster and its
neighbour's balance is capped. Nobody chooses a cluster's neighbours; demand does, on both
sides.

A neighbour's succession is meant to carry over by itself: B's `successor` notice arrives in
its page and enters as a fact with the heir's account; A's balance at B goes to the heir
under A's key by the hand-over that exists; A closes its channel to B — the heir is not its
destination — and opens one to the heir when it next has a packet for it. *(Not built: the
notice is noted and nothing more; a neighbour that hands over is, for now, one that goes
quiet, and its channel closes when idle.)* A's own succession does the reverse in the notice
period: A closes its channels, their remainders come home, its balances at neighbours are
asked back, and A's bequest carries them to its heir with the rest. The heir has its own key
and its own account and declares itself afresh, as it does to every peer through ILDCP.

Closing a channel has a clock, and the clock is the fourth thing that changes. The owner of a
channel cannot take its money back at once: its close sets an expiry one settle delay out —
an hour, the neighbour's `minSettleDelaySec`, since a shorter delay would not be accepted —
and the money returns to the owner's account when the expired channel is closed after that,
by anyone. An honest neighbour does not make us wait: told of our wind-down or hand-over in
our page, its rule closes the channel from the destination's side at once, for 60 drops,
and the remainder is home in a round. The delay is for the other kind of neighbour, and it
means a cluster with open channels must begin a wind-down at least a settle delay and a
margin before its hosting ends — `lastWillSec` rises from half an hour to ninety minutes when
any channel is open, taking an hour from the renewals' window of attempts — and closes its
channels as the first intents of a wind-down, before anything is paid out, so that a
remainder never comes home to an account that can no longer sign. The notice period of a
hand-over is already an hour, and needs the same margin. A key's replacement closes channels
the same way, and opens the new ones from the pool as the old remainders return: a node's
replacement costs a neighbour pair an hour of double float, or an hour without the route,
whichever the pool can afford.

## A payment across two clusters

Alice peers with A, Bob with B, and A has a channel to B.

| Round | Where | What happens |
|---|---|---|
| *n* | A | Alice's Prepare arrives. A holds her funds, takes its fee, and puts a smaller Prepare with an earlier expiry in its page for B, with a claim ahead of it. A's nodes sign the batch. |
| *n+1* | B | B's nodes have read A's page; the entries enter as a voted fact. B credits the claim, deducts the packet from A's balance, takes its fee, and forwards to Bob. |
| *n+2* | B | Bob's Fulfill arrives. B credits Bob and puts the Fulfill in its page for A; B's nodes sign it. |
| *n+3* | A | A's nodes have read B's page; the Fulfill enters as a voted fact. A releases Alice's hold, keeps its fee, and answers Alice. |

Four rounds — about twelve seconds at three-second rounds, per packet, and about twice that
at the six-second rounds mainnet clusters actually turn — against two inside one cluster. The
expiry a cluster shaves off a packet bound for a neighbour must cover the pages:
not one window but a window plus two rounds and an allowance for the two clusters' clocks,
which are two consensus clocks and agree only roughly — `clusterHopWindowMs`, twelve seconds
say, in place of `minExpiryWindowMs`. B stops honouring Bob's Fulfill at the expiry A gave it,
by B's clock; A honours the page's Fulfill until Alice's expiry, by A's; the shave makes the
second later than the first, so a Fulfill B accepted always reaches A in time, and is never
both charged to A's float and refunded to Alice. STREAM's default thirty-second packet timeout
holds two clusters and no more; clients that expect to cross more should send sixty-second
packets, the longest the connector holds anything (`maxHoldMs`). A STREAM payment is many
packets, so a payment across two clusters takes minutes, not seconds; each cluster keeps its
own fee, and the amount shrinks at every hop, as Interledger intends.

## Beyond neighbours (built)

Longer paths (`Alice → A → B → C → … → Bob`) require B to tell A what lies beyond B — route
announcements — and announcements are cheap to fake. The damage is bounded (a false route cannot
fulfil, since the fulfilment needs the receiver's preimage; it can only swallow packets until they
expire, a denial of service), but it is damage. The honest bond is the channel: B may announce C
to A only while B keeps an open channel to C, and A believes the announcement only as far as the
ledger shows that channel — a route exists exactly where money already does, along the whole path,
and anyone can ask the ledger whether it does. That is Fugger's picture, and it falls out of the
same rule.

*Built:* each cluster includes up to 32 reachable onward routes in `head.routes` (covered by the
cluster's FROST `EVLH` head signature, omitted when empty for full backwards compatibility with
2-cluster heads): `{ target, path, channels }`, built from its direct funded neighbours and its
own verified multi-hop routes up to `maxRouteHops - 1`. A cluster receiving `head.routes` rejects
loops and paths exceeding `maxRouteHops`, queues every transit channel ID in
`routeChannelsWanted` for on-ledger verification (`xrplApi.getLedgerEntry`), checks that each
channel exists, matches the consecutive `(from, to)` accounts, is unexpired, and has remaining
unclaimed capacity (`amount > balance`), and re-verifies every 100 rounds. When forwarding, a
cluster prefers a direct funded neighbour, then the shortest verified multi-hop route via an
already-funded neighbour, shaves `clusterHopWindowMs` and requires
`routeHops * clusterHopWindowMs + minExpiryWindowMs` of remaining packet expiry (`R02` otherwise),
and excludes the upstream neighbour's account to prevent loops. Active verified routes are exposed
in `info.peering.routes`.

## What it does to the control posture

Nothing anyone would have to explain to a regulator changes. No party can move a user's
funds; the clusters move only their own money, and even that only into channels in their own
name, spent by claims and returned by the ledger. Nobody lends: not the connector to a peer,
not a cluster to a cluster. The one exposure is the capped balance at a neighbour, and it
belongs in the money page next to the probe credit as the second bounded amount the connector
can be made to lose. Nobody chooses a cluster's neighbours. The providers of a pool bear one
new risk — a neighbour that lies, capped per neighbour and in number, visible in the
configuration and in `pool`. One correction to §8 of the design note came out of reviewing
this and is not about peering: its table said there is no admin message in the protocol, and
there is one, the steward's naming of an heir; the note now says so.

## Costs and open questions

- The key: threshold Ed25519 among the nodes — generation, signing with nonces that survive a
  process that dies every round, a fresh key on every replacement, tests against RFC 9591's
  vectors — is a thousand lines of careful cryptography and as many of tests, and the largest
  single piece of work in this design. It pays twice: the same key signs claims on channels to
  ordinary peers, making their payouts instant and fee-free (the note's open item on outbound
  channels), and it is what makes a cluster an ordinary peer rather than a special case. Five
  nodes and a threshold of three would raise the price of collusion; the key's rules are the
  same.
- Latency: two rounds per cluster per direction; a packet across *k* clusters takes 2*k*
  rounds each way, and each cluster hop shaves twelve seconds off its expiry.
- Resources: every round, every node reads one page from one node of each neighbour — at
  most `maxClusterPeers` connections, in parallel with each other and with the ledger, under
  their own budget, so a neighbour that does not answer costs that neighbour's facts for the
  round and never the ledger's. A vote carries the page's bodies (one neighbour's packets,
  claims, Fulfills and Rejects for a round, kilobytes), bounded per neighbour per round; what
  does not fit waits a round (a page is at most a hundred entries, and a quarter of a
  megabyte). Signing is two exchanges over NPL per round for the round's batch — every new
  entry of every page, and a head per present neighbour. The hello is the one connection
  that stays, up to nine seconds, in the background of a round, and only while a neighbour
  does not know us.
- Liveness: a neighbour that cannot be reached gets its packets rejected (`T01`); its channel
  waits. A cluster with one node down still speaks and signs (2 of 3); with two down it can do
  neither, which is consistent.
- Discovery: the ledger is the registry — a cluster is an account whose `Domain` names
  Everlink endpoints, its neighbours are the channels to and from that account, and a client
  that wants to know which clusters peer with which can read them; a cluster's `info` lists
  its neighbours and their endpoints.
- Assets: floats are XAH; a neighbour on another asset is the multi-asset question, not this
  one.
- Fees and reserve: a channel costs 60 drops to open, to fund and to close, holds 0.2 XAH of
  the account's reserve while it is open, and the neighbour's redemptions cost it 60 drops at
  its threshold; a busy neighbour pair costs each side a few hundredths of a XAH a day, paid
  from the pool like every transaction of the cluster's own. Claims are free. A neighbour can
  close our channel to it whenever it likes, for 60 drops, and our remainder comes home at
  once — a cheap way to drop our route, which a neighbour that keeps doing it earns for good:
  we stop opening channels to it.
- The prefix change (`g.everlink.<account>.<key>`) is the only thing existing peers would
  notice, and ILDCP hands it to them.
- Open: whether a page should carry packet data at all, or only preimages and codes with
  the data fetched by the side that acknowledges; and how much of a neighbour's `info` to
  believe before its channel is on the ledger (nothing that moves money).

What would prove it: threshold signing in the simulator first, then a mainnet cluster paying
an ordinary peer through an outbound channel, which is worth having on its own; then two
clusters on one mock ledger in the simulator, Alice at one paying Bob at the other, a channel
opening on demand, claims riding with packets, a rejection refunding both books — *done, 7
September 2026, and the rules of the link pinned one by one besides* — then on mainnet
between two clusters that both run it — the heir of the present one and one more.
