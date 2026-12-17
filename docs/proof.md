# Verify the mainnet run yourself

Everything the cluster did on 3 September 2026 is on Xahau mainnet, signed by the three
signer keys that exist only inside the three HotPocket instances. Nothing below needs our
logs; every line can be checked on a public explorer. Times are UTC ledger close times.

## The cluster's account

`r4bFvWNoA8WNhxiN4Ki6yZvvZreH3Y8NwC`

- <https://xahauexplorer.com/account/r4bFvWNoA8WNhxiN4Ki6yZvvZreH3Y8NwC>
- "Account control · multisig": multi-sign enabled, threshold **2**, three signers of weight 1:
  `rDBMkZ5kB6i1VGF9tqgfb4UPZNNSH2RfV`, `rn6nEpGCb8xgaWeM6EbDEBqxV6VnzPuDmL`,
  `rN5vZKscbVZ5hnYRcReMCPocqH9TmFpbKZ`. The three signer accounts are not funded and hold
  nothing; they are only the identities of the keys HotPocket generated on each host.
- Owner objects (25): the EVR trust line, the signer list and 23 Evernode lease URITokens —
  the three leases of this cluster plus the leases of the seven attempts that failed before it
  (see `deploy/testnet/README.md`). That is why the explorer showed 5.98 XAH spendable of 11.98 at the time.
- The account was funded by hand with 10 XAH and 1 EVR; the balance went 9.981223 → 11.984544 XAH
  over the run (+3 redeemed, −0.996499 paid to Bob, −0.00018 in fees for three multisigned
  transactions at 60 drops each), and the nodes' own ledger facts agree (`status.log`:
  `facts ledger 25529548 balance 11984544 EVR 0.999905 channels 0`).

## Transactions of the account, oldest first

| UTC | Ledger | Type | Hash | What it is |
|---|---|---|---|---|
| 04:25–04:26 | — | URITokenBuy ×3 | `D38D1A6023CCEE12CCEC1D02914938B8771D82980C3363BFC2D3549A225A8749`, `71CD505B04B45F1768623B042C99A9F2EE4F33A3D93EA63EFC3269D0D6D39B37`, `714444A6B39B6C105C76678F1472D58A1FA4E74D0F2B7F48F97E4BCC067AF6BB` | Leases bought from hosts `rBF7RNNxJKfxJN5pwa4cWPxQoPRr7cSxkj` (evernode4.kimchigraphics.com), `ra9mwK9wqN7dW3L3K6pizMfCLnQCanJK5t` (evernode12.laurenka.nl), `rM1897uwo8oXYzpuJBVrFvJc56fstebBda` (zeb-a-nodew-01.xahaud.xyz), 0.000001 EVR each; memo `EvnAcquireLease` |
| 04:26 | — | SignerListSet | `91BB358BA7FB558051039577FD7F1B3C43AF1B7662A8CB64F1C274BA55012904` | Installs the three host-held signer keys, quorum 2 of 3 |
| 04:26 | — | Payment ×3 (EVR) | `6B28F620E3F5AEFCA6E10DACFA2B0B42D60C6AE2CAC9AC30050BE8FF0872D44A`, `C55D46BF8F845C3B61BD4B68A9CDEA6CD1294ABF42AC874AB9396FE2B1C9B9C9`, `C14F4D330B7EDAD0E36A6E777710B2DD012B20984401780AAC81966F85BE03F2` | 0.000003 EVR to each host: lease extended from 1 to 4 moments (hours) |
| 04:38:01 | 25,528,727 | PaymentChannelCreate | `A209442816A26236119F59D18FA3C7981DB2823556FA535C8F762655E54494CD` | Alice (`rLwxGWqbvXKo8n8VfgqHDZ1ijKBNUn63rD`) opens a 5 XAH channel to the cluster account, SettleDelay 3600 |
| 04:38:21 | 25,528,733 | PaymentChannelClaim | `E2F5D4FCC24E700010F999FE847DBEEB7F9B018A44A31F92CFD0A0042B22FFFC` | The cluster redeems Alice's signed claim: Balance 3,000,000 drops; **3 signers**, fee 60 drops |
| 04:39:40 | 25,528,756 | Payment | `2BFB084E2ECA77F01F2E9E8C821D84C3303B6EB1D0AB4966076300784498836D` | 0.996499 XAH to Bob (`rpjRMytx1WoHraemK1zGXfxkokY1JaPcit`): the 1 XAH Alice streamed, net of the connector's 0.25 % spread; **3 signers** |
| 04:41:01 | 25,528,780 | PaymentChannelClaim | `B7A1FCC29F1B8D2B00B0A1F2308DB95FB6127234C79FECD043BFC9BD0F8D7E8A` | Flags 131072 (tfClose): the cluster closes the channel after Alice asked; her unspent 2 XAH return to her; **3 signers** |

Open any of them as `https://xahauexplorer.com/tx/<hash>`. The explorer lists the signers on
each cluster transaction; "Raw data" shows `SigningPubKey: ""` (no master-key signature) and
the three `Signers` entries with the signer accounts from the signer list.

Alice's and Bob's accounts tell the same story from the other side: Alice
`rLwxGWqbvXKo8n8VfgqHDZ1ijKBNUn63rD` went 2.999988 → 4.999976 XAH when the channel closed
(her own close request is on her account, seconds before the cluster's close); Bob
`rpjRMytx1WoHraemK1zGXfxkokY1JaPcit` went 2 → 2.996499 XAH.

## The hosts

The three hosts are ordinary registered Evernode hosts, chosen for reputation, open ports and
distinct registrable domains. Their registry entries (reputation 252, lease 0.000001 EVR/moment,
version 0.12.1, countries NL / FR / NL) are visible on the community Evernode dashboard at
<https://xahau.xrplwin.com/evernode> (search the host address).

One honest footnote: `evernode4.kimchigraphics.com` and `evernode12.laurenka.nl` both resolve
to `188.142.46.148` (the nodes' own connectivity probes in `deploy/testnet/out/status.log`
show it), so they are at least co-located and may well be one operator with two domains.
`zeb-a-nodew-01.xahaud.xyz` is `54.37.252.135`, OVH Gravelines, France. With a 2-of-3
signer list, whoever controls those two Dutch machines could in principle sign for the account
outside the contract's consensus. The host picker now spreads by resolved /24 network as well
as by domain (`deploy/testnet/hosts.js`) so the next cluster lands on three networks.

## The ILP/STREAM part: a packet trace

The settlement is on the ledger; the payment itself is not, by design — that is what ILP is
for. So the proof for that layer is the packets. `deploy/testnet/trace-stream.js` ran a second
payment through the live cluster at 05:48–05:51 UTC and recorded every ILP packet the two
peers' plugins saw, decoded with the standard `ilp-packet` library (RFC 27), with the STREAM
frames inside decrypted using the receiver's shared secret (RFC 29) and every fulfillment
hashed against its condition. Nothing in the connector or the peers was modified for it: the
tracer wraps the plugin's `sendData` and data handler and the unmodified `ilp-protocol-stream`
does the rest.

- [`stream-trace.txt`](proof/stream-trace.txt) — the readable trace, 25 Prepares.
- [`stream-trace.json`](proof/stream-trace.json) — the same with the raw packets (base64), so
  anyone can re-decode them with `ilp-packet` and re-check the SHA-256s.

What it shows, in order: both peers ask the connector for their ILP address with ILDCP
(`peer.config`, RFC 31) and get `g.nomad.<their HotPocket public key>` (`g.nomad` was the
prefix this cluster was configured with, before the project was renamed Everlink; new
deployments default to `g.everlink`); Alice's STREAM client
sends its rate probes (1, 1 000, 1 000 000, 10⁹ and 10¹² drops, all with unfulfillable
conditions — the 10⁹ one is refused by the connector as `T04 insufficient prepaid balance`, the
10¹² one as `F08 packet exceeds maximum amount`, the rest reach Bob and come back `F99` with
STREAM's `ConnectionAssetDetails(XAH, 6)` and limits inside); then the money: packet #11,
**1 000 000 drops** from Alice with a `StreamMoney(streamId=1, shares=1000000)` frame, forwarded
to Bob as packet #12 for **997 500 drops** (the 0.25 % spread), fulfilled by Bob with
`00487508…e5d9`, whose SHA-256 is the condition `90b8c6a1…b3ba` Alice put on it; the fulfill
travels back and Alice's `outgoing_money` fires 24 s after she sent the Prepare (two consensus
rounds per hop, plus waiting for the round that observes the ledger). Then Bob's own probes
towards Alice, the `StreamClose` and `ConnectionClose` frames, and the summary line:
fulfilled money leaving senders 1 000 000 drops, reaching receivers 997 500 drops, the
2 500 drops in between being the connector's fee.

That payment settled too, in the same way as the first: channel
`6BC4CFE542C6A6B979CD4E3FAEF4402CC415FAB31A28DBCF9C0B1CF43F9395DD` (Alice, 2 XAH), redeem
`EAC14759657316EDBC983C8788A45898AC82D586A905ED51AA1287D619100CFA` (1 XAH, 3 signers), payout
`9B4C702C07EC3B36ED97E2240033A2701C2D53357D38F2937075C98C3CD46607` (0.996499 XAH to Bob, 3
signers, submitted the moment the fulfill came back), close
`BDB4E2EC7F54AC6071AD8EE9BDDE50BB9EE6D0AE51C1AD20C1DF2D576FCBCDA4` (Alice's unspent 1 XAH
returned). The connector's own counters, readable from any node, went from `claims 1, fulfills 2,
prepares 14, rejects 12` to the new totals at the same time.

## While the lease lasted

The first cluster's lease ran until 08:26 UTC on 3 September 2026. Until then anyone could connect to the
nodes themselves — `wss://evernode4.kimchigraphics.com:26231`, `wss://zeb-a-nodew-01.xahaud.xyz:26203`,
`wss://evernode12.laurenka.nl:26311` — with `hotpocket-js-client` and send `{"t":"info"}`
(`node deploy/testnet/status.js` does exactly that). At 05:29 UTC all three answered with the
same contract state: `rounds 592–596`, `stats {"claims":1,"fulfills":2,"prepares":14,"rejects":12}`,
UNL of the same three public keys, HotPocket ledger 660–665 and advancing.

## Self-funding: the cluster pays its own hosts

That the connector pays for its own hosting is a separate claim, and the first cluster never
had to make it: its four-hour lease was bought up
front, and when the lease ended the hosts burned the lease tokens (the `URITokenBurn`
transactions at 06:21–08:26 UTC on the account's list) and the cluster was gone.

A second cluster was deployed at 20:19–20:21 UTC the same day to test exactly that, on three
new hosts under three domains and three networks, with a **two-hour** lease and the contract's
Nomad settings (`lifeIncrMomentMinLimit` 4) making the first extension due at once. The kit's
own transactions — three `URITokenBuy` acquisitions, the `SignerListSet` installing the three
new signer keys (`rhFnyCHVEi8aMtaJeHKrEGKrtCAhW4J3a3`, `rEez18V1inAmFMNCQJJPgDR6zWhayzsZCf`,
`rLJ3Bf4ZvwuDbnrLZQVaYJ3rwsm1NfSSeB`) and three one-moment extensions — are the ones signed
by the tenant key, at 20:19–20:21. Then, within four minutes of the nodes starting, the
cluster extended its own leases:

| UTC | Ledger | Hash | Host | Amount |
|---|---|---|---|---|
| 20:24:10 | 25,544,448 | `83CDC6D44E5D925150DE279CDA516D112D5B43936A963B5E8246860457444BF1` | `rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs` (evernode.kimchigraphics.com) | 0.000017 EVR |
| 20:25:11 | 25,544,464 | `2A1769AE4D82FD5BD10EDD688ADA3062C92F19BAFBB8E0FCB204EDC8F2562460` | `rLJU57DimMryraUobdL3iiAMhMmHHfCmnf` (zeb-a-nodew-04.xahaud.xyz) | 0.000017 EVR |
| 20:26:20 | 25,544,481 | `CAE5EF17A8835CD049076FB75CC5F6871D8519683D2AD00F14BC768B905D9E8A` | `rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9` (xrp-arnie13.sbs.xrp-arnie1.com) | 0.000017 EVR |

Each is a `Payment` of EVR from the cluster account to the host, with Evernode's
`evnExtendLease` hook parameter (`65766E457874656E644C65617365`) and the node's lease-token
id, `SigningPubKey` empty and **three `Signers` entries — the three new signer accounts** —
and a fee of 600 drops, the multisigned price of a hook-triggering transaction. Seventeen
moments each, chosen at random by everpocket's Nomad loop, so the cluster bought itself about
nineteen hours of hosting for 0.000051 EVR. Nobody asked for it: the contract decided in its
housekeeping round (its diagnostics read `nomad lcl 120: 3 nodes [… life 19/19 1133 min
left …]`), the nodes co-signed it, and one of them submitted it.

For honesty: the first cluster, whose settings would have extended in its last hour, did not
— and its diagnostics did not yet record the Nomad phase, so the reason is unknown. The
second cluster's contract records every housekeeping decision, which is how the lines above
were read. What it did on its second day is below.

## The key is gone

With the second cluster keeping itself alive, the person who had funded the account gave up
control of it at 20:43:37 UTC:

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| 20:43:37 | 25,544,790 | `F008B4708261BC55A67505004B246181661D89B0CA9040BE765BE2DD23D3C6B0` | `AccountSet` with `SetFlag` 4 (`asfDisableMaster`), signed by the master key — the last thing it ever signed |

The account's flags now include `lsfDisableMaster` (0x00100000; the explorer's account page
shows the master key as disabled). From here on the only way to sign for
`r4bFvWNoA8WNhxiN4Ki6yZvvZreH3Y8NwC` is its signer list: quorum 2 of the three keys
`rhFnyCHVEi8aMtaJeHKrEGKrtCAhW4J3a3`, `rEez18V1inAmFMNCQJJPgDR6zWhayzsZCf`,
`rLJ3Bf4ZvwuDbnrLZQVaYJ3rwsm1NfSSeB`, each of which exists only inside one host's HotPocket
instance and only signs what the contract's consensus produced. The ~12 XAH and ~1 EVR in the
account are the connector's float now; nobody can sweep them.

`deploy/testnet/retire-master.js` did it, and it refuses to unless the signer list on the
ledger is exactly the running cluster's and at least a quorum of its nodes answers — with the
key gone, a dead cluster would mean a dead account.

## Day two: how the second cluster died

The nineteen hours ran out on 4 September. Nobody was watching, which was the point, and the
account's transaction list tells what happened:

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| 13:22:00 | 25,561,397 | `DDE117FB44B2AE46D422CC64ABDC3D252F7FAC095E1594900636067E5BC65709` | `Payment` of 0.000022 EVR to `rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs` (evernode.kimchigraphics.com), `evnExtendLease` for that node's token, **three signers** — 22 more moments for node 1, with no one asking |
| 15:20 | | `5B0FC2DD27BA0548C7761A9022471EA38F3B336566C3DD699DBFC38A51B4B327` | `URITokenBurn` by `rLJU57DimMryraUobdL3iiAMhMmHHfCmnf` (zeb-a-nodew-04.xahaud.xyz): node 2's lease ended, the host reclaimed the instance |
| 15:20 | | `A55939FBF98747B9A4B335C040C16CD0F10A94F428409C3D614E8177BBEDBB32` | `URITokenBurn` by `rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9` (xrp-arnie13.sbs.xrp-arnie1.com): node 3's lease ended likewise |

So the cluster renewed one node unattended, on schedule, and never renewed the other two.
At 15:20 UTC, when their nineteen moments ran out, their hosts destroyed them — and with them
two of the three signer keys. The status check at 15:30 reached node 1 alone: its last
consensus round was 11265 at 15:20:40, its facts vote that round got one answer out of three,
and its ledger has not advanced since. One node of three can neither close ledgers nor sign
(quorum 2), so `r4bFvWNoA8WNhxiN4Ki6yZvvZreH3Y8NwC` is frozen for good with 11.98 XAH and 1 EVR
in it. Nobody's money: the account had no peers, no channels and no balances, only the float
that was sunk the day the key was retired. Node 1's own renewed lease runs out on 5 September.

Why the other two were not renewed is **not on record**, and that is a defect of this
project's own making: the node keeps only its last sixty diagnostic lines, which by 15:30
covered one minute, and the ledger shows one renewal and then silence. Two mechanisms fit the
facts, neither proven. everpocket's Nomad loop renews one node per housekeeping round, in
cluster order, and retries a failing one until it succeeds, so a renewal that kept failing
for node 2 — its tenant client refuses to prepare a payment to a host the Evernode registry
lists as inactive ("Host is not active."), and a host can be inactive on the registry while
its instances run on — would have held node 3 behind it until both were gone. And the
contract cut its housekeeping phase off after thirty seconds, while a renewal is a multisign
election of up to four ten-second votes plus the tenant client's own ledger queries, so a slow
one may have been abandoned every time it was tried.

Both are gone from the code that came after (the contract now renews each node itself, most
urgent first, one per round, backing off per node, in the submission phase that nothing cuts
short, and keeps its housekeeping history), but that code never ran on this cluster, which
had no upgrade path by design. What this day proves is narrower than the day before: a
cluster renewed one of its leases with nobody watching, and a cluster that fails to renew the
others dies exactly as the design says it will, account and all.

## Day two, evening: a new cluster renews its own leases in its second minute

The code written after the death — the last will and the contract's own renewals — went out
the same evening on a new tenant account, `rKJFVrTc3wcnZfVvDDJcB1qo28VJjvNZgA`, funded by
hand with 10 XAH and 1 EVR. The first attempt (17:30 UTC, three best-ranked hosts) never
formed a mesh — evdevkit's bootstrap handoff from the primary to the other two nodes did not
happen, cost 0.000006 EVR, cause unknown, details in the
[deploy README](../deploy/testnet/README.md#tenth-deployment-1730-utc-4-september-the-mesh-never-formed).
The second (17:50 UTC), on the three hosts of the 3 September cluster, came up at once and did
what cluster 9 could not. Two-moment leases, so every node was due for renewal the moment the
contract read its first lease fact:

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| ~17:54:04 | — | — | first attempt, node 1: everpocket's `No enough signatures: Total weight: 1, Quorum: 2` after 20 s — the other signers were not in the mesh yet; recorded in the node's diagnostics, retried after the per-node backoff of 20 rounds |
| 17:54:52 | 25,565,969 | `3B0709064FF392D38B3B70A14B1F7B220675316DA6BBC48B2CFBB73F563C02E2` | `Payment` of 0.000024 EVR to `rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs` (evernode.kimchigraphics.com), `evnExtendLease` for node 1's token `8376DEC2…`, two signers — 24 more moments |
| 17:55:11 | 25,565,974 | `537CE61D0E89307DE21247DEC547D04DF36E4B68FEE7504D76F7EFE418C94AFF` | the same for node 2, `rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9` (xrp-arnie13.sbs.xrp-arnie1.com), three signers |
| 17:55:21 | 25,565,976 | `10F6C92ACCD530994F12DFFF9CC36656CE21F0D6763D84A165D014840C057344` | the same for node 3, `rLJU57DimMryraUobdL3iiAMhMmHHfCmnf` (zeb-a-nodew-04.xahaud.xyz), three signers |

Three renewals in three consecutive rounds, most urgent first, one per round, 600 drops of fee
each — the shape the [money page](money.md#keeping-the-hosts-paid) describes, on the ledger.
The status check at 17:58 read every node as paid until 19:31 UTC on 5 September, with the
round of its last renewal. The master key of this account is not retired: until the cluster
has renewed all its nodes twice with nobody watching (the next renewals fall due about 17:31
UTC on 5 September), a person can still sweep it.

## Day three: the cluster renews itself with nobody watching

The leases bought on the evening of 4 September ran to 19:31 UTC on 5 September. The
contract renews a node once two moments or less of its hosting remain, so the renewals were
due at 17:31 UTC, and at 17:31 UTC, with nobody watching and nothing asked, the account's
transaction list shows:

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| 17:31:12 | 25,589,511 | `5CEC3B11870533155C9B71055A8C645970E886DFF7832253A1E58F33FB83DAAB` | `Payment` of 0.000024 EVR to `rLJU57DimMryraUobdL3iiAMhMmHHfCmnf` (zeb-a-nodew-04.xahaud.xyz), `evnExtendLease`, three signers — 24 more moments for node 3 |
| 17:31:21 | 25,589,513 | `FE18131D9D7A216F3F18E000755D7A0FF3048EB61F90732C84D1DE0F9DF07C7C` | the same for node 2, `rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9` (xrp-arnie13.sbs.xrp-arnie1.com), three signers |
| 17:31:30 | 25,589,516 | `5C26F049670BC0ECD6BAE5AC18D9C8CDD75C1233D2A041ED830B2798E1BD8658` | the same for node 1, `rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs` (evernode.kimchigraphics.com), three signers |

Three consecutive rounds, nine seconds apart, 600 drops of fee each. The order is the core's:
the three leases ended at the same moment, so the tie is broken by node id, and
`ed3c1718…` (zeb-a-nodew-04) comes before `ed9888c2…` and `eddb59e8…`. Between the two
renewal rounds the account did nothing else, and the day before, at 19:30–19:31 UTC, the three
hosts of the abandoned tenth deployment burned their lease tokens on schedule
(`2CA07B6C…`, `D955BCE8…`, `D0C54520…`), as the ninth cluster's hosts had.

This is the first time a cluster of this project has renewed all of its nodes unattended.
The next renewals fall due about 17:31 UTC on 6 September; the master key stays with a
person until they too have happened.

## Day four: and again

They happened. At 17:31 UTC on 6 September, with nobody watching for the second day running,
the account's transaction list shows the same three payments once more:

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| 17:31:12 | 25,613,535 | `E7824BBAC235945E380079FBC84C75D73D90BB6780C252FE958425486AD962E1` | `Payment` of 0.000024 EVR to `rLJU57DimMryraUobdL3iiAMhMmHHfCmnf` (zeb-a-nodew-04.xahaud.xyz), `evnExtendLease`, three signers — 24 more moments for node 3 |
| 17:31:20 | 25,613,537 | `12D0B98B783A18A02C30B2BEF7A5576FB44FBEF2F27E29EE7F0048952C68EA20` | the same for node 2, `rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9` (xrp-arnie13.sbs.xrp-arnie1.com), three signers |
| 17:31:22 | 25,613,539 | `93D026AE3283B96880E2A14B8DE851833420965403AE926FDEBD9CEA963901AD` | the same for node 1, `rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs` (evernode.kimchigraphics.com), three signers |

Sequences 841857703–705, 600 drops of fee each, the same order as the day before (the leases
end together, the tie is broken by node id), and nothing else on the account in between; it
holds 9.990038 XAH after them. That makes three renewal rounds in three days, two of them
unattended — the condition set for retiring this account's master key. Whether to retire it
is a decision for its owner, not the cluster; nothing in the code depends on it.

## Day four, evening: the twelfth cluster, and the pool with real money

The code with succession and the pool — the build whose SHA-256 the contract reports as
`56c3332be8fef0116e20fac0230a7936783bd4f6df6cdd1996c06041a989d7fa` — went out on a fourth
account, `rwGj7C3979JNbemvgbQCfVdBXWH6ngt8a8`, funded by hand with 10 XAH and 1 EVR; its
master key is kept. `cluster-create` ran 20:49–20:52 UTC on `evernode.kimchigraphics.com`,
`zeb-a-nodew-04.xahaud.xyz` and `xrp-arnie15.monster.xrp-arnie1.com` (signers
`rLLn5VeniRafYGUg9kJRNwJREjsMGCWYPU`, `rBKkY3wWrFR2xeHjSFam6yWtdxVxJXJgtE`,
`r32zdcPQ1uAWSAGAoskWp5TMMKvPL4Pjn5`; SignerListSet `45B6636D…`), with two-moment leases, and
the contract renewed all three within a minute of its first lease fact:

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| 20:53:02 | 25,616,935 | `4B17998E79CEB98D2ECC21745ACC0E59ECB348EBD1236F5152DB42812CD16377` | 0.000024 EVR to `rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs` (evernode.kimchigraphics.com), `evnExtendLease`, two signers (the third had not joined the mesh yet) — 24 moments for node 1 |
| 20:53:22 | 25,616,940 | `1174C928EF416F2AFE795E9E068645218137FA1A23DB7EDE11F1BDBA7CC2DE54` | the same for node 2, `rLJU57DimMryraUobdL3iiAMhMmHHfCmnf` (zeb-a-nodew-04.xahaud.xyz), three signers |
| 20:53:31 | 25,616,942 | `039E1CFAF0E4A38E9E39DB3A450075FD471F969DFC1186109D9C4B35C610C287` | the same for node 3, `rBZYysfou3T4cYDFpqdotHtFG8FDRVAi1B` (xrp-arnie15.monster.xrp-arnie1.com), three signers |

Then the [pool](money.md#liquidity-providers-shares-of-the-pool) was used for the first time
with real money, from Alice's account `rLwxGWqbvXKo8n8VfgqHDZ1ijKBNUn63rD`, in one hundred
seconds (`deploy/testnet/pool.js`; `out/pool.json` keeps the figures):

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| 20:57:43 | — | `D788B8496E59D5642E58ADB35CFF8363FD9C51C701DCA47D8B6E068379CC9B0F` | Alice's `PaymentChannelCreate`: a 2 XAH channel `F764B0A3…` to the cluster's account. Her claim for all 2 XAH was accepted by the contract at 20:57:56 |
| 20:57:52 | 25,617,020 | `3D601BD43B592A6C0E1D44EA227316D3B8ED8017C1227E074D4CF0D4F6275771` | the cluster's multisigned `PaymentChannelClaim` redeeming her 2 XAH claim in the round that accepted it (memo `everlink/intent: r4`, three signers, fee 60 drops) |
| 20:58:14 | (contract) | — | Alice's `lp` deposit of 1 XAH: the pool begins — 6,995,849 shares to the cluster for its float of 6.995849 XAH (the 12 XAH then on the ledger less the 2 XAH owed to her, the 3 XAH ledger floor and the redemption's fee), 1,000,000 to her, one drop each; pool worth 7.995849 XAH |
| 20:58:32 | (contract) | — | Alice sells all 1,000,000 shares for 1,000,000 drops — the price unchanged, no fee having accrued in between; her balance 2 XAH, the pool 6.995849 XAH of the cluster's own shares |
| 20:58:51 | 25,617,036 | `01865C00C6F5762E57624E41BDC7B13000EEFAF1EE22B1FA905F762AD08FED95` | the cluster's multisigned `Payment` of 2 XAH to Alice (`everlink/intent: p5`, three signers, 60 drops) |
| 20:59:02 | 25,617,040 | `8814841D45A7CC26CC2F85A6A267CF769E52FF65BCBA3041DF6DCCB188184CF9` | Alice's own `PaymentChannelClaim` with `tfClose`: nothing was left in the channel, so the ledger closed it at once |

Alice's account: 3.999952 XAH before, 3.999928 after (her two fees). The cluster's account:
9.995909 before, 9.995789 after (its two fees). The pool afterwards: worth 6.995789 XAH, all of
it the cluster's own 6,995,849 shares — a share is worth a hair less than a drop now, the two
fees having been the cluster's costs, which is how it is meant to be.

Then a 1 XAH STREAM payment through the same cluster, 21:13–21:17 UTC (the trace, as on day one):

| UTC | Ledger | Hash | What it is |
|---|---|---|---|
| 21:13 | — | `B75CDA93434B813396700C363CB16D0A7BAEF357148D77E0B38A2B1A3EC6DDBC` | Alice's `PaymentChannelCreate`, a 2 XAH channel; her 1 XAH claim was accepted at 21:13:5x |
| 21:14 | — | `2C5ECC7E0DFB9421C576B7DE98A3BC476404BB964B1848BFEB763118A7516D19` | the cluster's redemption of that claim (intent `r6`, 60 drops) — reported to every node as "not a valid submission", validated all the same |
| 21:14 | — | `4F05F7D8FACAF3CC7B7207C039346D1D26F20E9EC6FE7D2AC17FC2F566E23898` | the redemption planned in its place (intent `r8`): `tecUNFUNDED_PAYMENT`, the claim already redeemed; 60 drops of fee for believing a report. See the [deploy README](../deploy/testnet/README.md#day-four-6-september-unattended-again-and-the-twelfth-deployment) for what changed because of it |
| 21:15 | — | (STREAM) | 25 ILP packets between Alice, the cluster and Bob; 6 fulfilled, 1,000,000 drops sent, 997,500 delivered, 2,500 the pool's — `deploy/testnet/out/stream-trace.txt` |
| 21:15 | — | `BC741398AB38DDD2DD4AB3C0EEDAE9C67E9E2728F053F1201C1BC7A4785A682B` | the cluster's `Payment` of 0.996499 XAH to Bob (`rpjRMytx1WoHraemK1zGXfxkokY1JaPcit`, intent `p15`, three signers): his balance at the moment his payout was planned, two probe packets of 1 and 1,000 drops still in flight |
| 21:17 | — | `C7F622F703A9C147CF04B6CBED1534270B80BF3CAA4918555ADDC84D914F16B8` | the cluster's close of Alice's channel on her request (intent `c19`, `tfClose` as the destination), returning her unspent 1 XAH |

The pool afterwards: worth 6.998049 XAH on the same 6,995,849 shares — its first income.

## Day five (7 September): three clusters on the peering code, and the carry that never was

Three clusters went out on the [peering](peering.md) code in one night, all from the same
machine, all with their master keys kept (the deploy README has the
[account](../deploy/testnet/README.md#day-five-7-september-the-thirteenth-fourteenth-and-fifteenth-clusters-and-the-carry-that-never-was)
of each deployment):

| Cluster | Account | Build (`info.build`) | Nodes (`cluster-create`, UTC) | Key |
|---|---|---|---|---|
| thirteenth, the twelfth's heir | `rHosX9rFLAPMVzB2D35DoBoueRThCmRfNU` | `f2c41bdd1a39ff3325c7d5013258ccd477b35eb567c8eed7eeeaee2a32c92f07` | 03:06–03:07: `evernode.kimchigraphics.com:26202`, `zeb-a-nodew-04.xahaud.xyz:26210`, `xrp-arnie15.monster.xrp-arnie1.com:26203` (signers `rHy7uLN1…`, `r3rRhZ4Y…`, `rJenf7iJ…`) | `EDD3ED77CB2CF0F763BDDE3DB2A4BA4A1014A35D4C5CA77BD04D453400A4B4767C`, epoch 1, 2 of 3 |
| fourteenth | `rBUYSo1HD4pdddfFZ6BGJNkAXeyWjfvdZs` | the same code with a greeting rule that waited for the other side | 03:27: `hillsboro-or.evernode.solonation.io:26201`, `node1.evernode-nl.info:26406`, `xrp-arnie1.com:26201` | `ED4C9A26F34953BFAC3C83D7EE21066D7550DE4EB87FBBB08671D5B8786675B84C` |
| fifteenth | `rE5JrSvuc6QGU9e8uLAMZRB7uKF6NJ7aRX` | `f3f112ed959d4316ef93f004fabd941c75138cf1a107b94343de77813a59e80f` | 04:11–04:12: `xrp-arnie13.sbs.xrp-arnie1.com:26201`, `evernode14.laurenka.nl:26332`, `zeb-b-nodew-16.xahaud.xyz:26246` (signers `rfahYfdR…`, `rpJcSZeC…`, `rsnQb3Ug…`) | `ED1B7DAB4CC0CBA5B190D4E0C75E2DD18631EDA0439C3C59EAE1FA6734EFC42D86`, epoch 1, 2 of 3 |

Each generated its threshold key among its nodes within its first hundred rounds, renewed its
three leases by 24 moments (the fifteenth: `8DBDDB93…` at 04:16:11 UTC, then `F0335F58…` and
`72419E46…` in the next two rounds, after every first attempt at 04:14 had been refused by the
ledger node with "Could not consider as a valid submission" and retried by the core's backoff),
and published its phone book — `everlink:<key>;<three endpoints>` — in its account's `Domain`
(the fifteenth's `AccountSet`, intent `d8`, reported `terQUEUED` at 04:24:26 and on the ledger
by 04:26, ten minutes after a first attempt had been refused with the renewals; the wait
before that retry is twenty rounds now, not a hundred). Anyone can read the three Domains.

Then the cross-cluster trace, twice — Alice at one cluster paying Bob at the thirteenth,
`run-mainnet-trace-cross.cmd`, 0.5 XAH — and it did not go through, twice, for two different
reasons that are the day's result:

| UTC | What happened |
|---|---|
| 03:39–03:43 | Alice at the fourteenth: her 1.5 XAH channel `6337EBEC…` to its account (`F7E6705B…`), her 0.5 XAH claim accepted in 48 s. Her cluster looked the thirteenth up by its Domain in one round (`T01 no route to that cluster yet: looking it up`), then answered `T01 neighbour is not present` for every probe: neither cluster sent the first signed word, each waiting for the other's. Found in the log, fixed in the code that night (the greeting rule, `docs/peering.md` §"Presence"), and the fifteenth deployed with the fix. |
| 04:30–04:47 | Alice at the fifteenth: her 1.5 XAH channel `653FC619…` (`4861F2B2…`), her claim accepted in ten seconds. The fifteenth looked the thirteenth up in one round again, signed its greeting (`s9`, 04:31:27) and had its nodes carry it to the thirteenth's every round — and the thirteenth never received it: thirty-seven probes of `neighbour is not present`, and the thirteenth's own diagnostics showing zero inputs in every round, while its nodes told the fifteenth's *does not know us yet* forty times. |
| 04:48:00 | The probe that explains it, against `evernode.kimchigraphics.com:26202` (`run-mainnet-carry-probe.cmd`): an input submitted the way the bridge carried — connect, submit, close at once — and no round of the thirteenth collected it. |
| 04:48:13–04:48:22 | The same input, the user staying: accepted, in ledger 1,048 of the thirteenth, after 9.2 s. |
| 04:48:27–04:48:40 | And once more in the client's plain form: accepted, ledger 1,050, after 13.7 s. The thirteenth's diagnostics show exactly those two rounds collecting one input each and the rounds between collecting none. |

HotPocket keeps a user's pending inputs with the user's session and drops them when the
session ends before a ledger has taken them; a contract process lives for one round and cannot
stay. So the link's pushing half was rebuilt the same night as a page the neighbour reads
(peering.md §"The carry that never was"); the mainnet proof of the link waits for two clusters
that both run that, the sixteenth and seventeenth. What this day proves is narrower and worth
having: three clusters on the peering code renewed themselves and published their keys; the
first cross-cluster contact found two bugs — one in the design's first word, one in HotPocket's
rules for a user who leaves — in the only place they could have been found, and the second
was pinned by a probe anyone can rerun against any cluster. Alice's two channels (1.5 XAH each,
0.5 XAH claimed by each cluster) stay open until those clusters go quiet or close them; the
fourteenth's and fifteenth's accounts keep their master keys and their 9.99 XAH each.

## Day five, night: the sixteenth and seventeenth clusters, and the first payment across two clusters

The link turned around (peering.md §"The carry that never was") went out on two more clusters
from the same machine, an hour after the probe, each with 10 XAH and 1 EVR and its master key
kept, build `164b3af62f121b3cbebd4a229a0ff25eb89e176917925d91c7a9896ea809d2c1`:

| Cluster | Account | Nodes (`cluster-create`, UTC) | Key |
|---|---|---|---|
| sixteenth (Bob's) | `rLEd1JbPcAMPzXnBKMj5hztx43kt7fVL8S` | 06:12–06:16: `evernode13.laurenka.nl:26322`, `xrp-arnie1.com:26202`, `zeb-b-nodew-09.xahaud.xyz:26225` | `ED094F19461622B97069ABDBADE7EBD6521C3A6A32D47C1BF48CEFFFB984A6DFE8`, epoch 1, 2 of 3; Domain published by 06:18 |
| seventeenth (Alice's) | `rpJRzugW4XjGhc1m8QANBSXUa1MEovyJyw` | 06:29–06:32: `xrp-arnie14.monster.xrp-arnie1.com:26203`, `evernode11.laurenka.nl:26301`, `ashburn-va.evernode.solonation.io:26202` | `EDCE4649EC7816154CB8D9060FB3905A1005683F726872FC901138CA7B56982D49`, epoch 1, 2 of 3; Domain published by 06:35 |

Then `run-mainnet-trace-cross.cmd`, three times, Alice at the seventeenth paying Bob at the
sixteenth, 0.5 XAH:

| UTC | What happened |
|---|---|
| 06:43:04–06:43:48 | Alice's 1.5 XAH channel `7178F29B…` to the seventeenth's account (`1E18019F768087FC9AF708921EEBDF32C4D3973B496A579EAF559608AB4ED88E`); her 0.5 XAH claim accepted on the second try (the first came before the cluster's ledger fact had the channel). |
| 06:44:15 | Probe 1: `T01 no route to that cluster yet: looking it up` — the seventeenth read the sixteenth's Domain in one round. |
| 06:44:42 | Probe 2: `T01 neighbour is not present` — the seventeenth's node said hello to the sixteenth, which read the seventeenth's Domain and its page and signed a head for it. |
| 06:45:09 | Probe 3: `T04 no float at the neighbour yet: a channel to it is being opened` — present; the seventeenth's multisigned `PaymentChannelCreate` of 2 XAH to the sixteenth's account under its threshold key, channel `7B0117AA0F56980DB4959F8C5B1CB8C0492361E3E0DCA9CD3FC07C3B64BBD3CA`. |
| 06:45:45 | Probe 4: a claim of 99 drops on that channel, written into the seventeenth's page, read and taken by the sixteenth (its head acknowledged it: "theirs here 0.000099 XAH"), and the probe packet refused `R02 insufficient timeout` by the sixteenth — a 40-second packet had 6 seconds left when it got there. The first money to cross the link. |
| 06:46–06:48 | STREAM could not connect: its test packets time out at thirty seconds, a reply from the other cluster takes fifty, and its packet sizes met the 0.2 XAH neighbour cap one round trip at a time (`T04 the cap on what the neighbour may hold of ours is reached`, twice). The trace script was changed, not the clusters: sixty-second packets, a sender-side maximum of 195,000 drops answered F08 by Alice's own plugin, and the exchange rate given to STREAM (XAH to XAH less two fees) instead of found. |
| 07:03:35–07:04:30 | The third run. Probe 1: `F02 no data handler registered` from Bob's plugin — across both clusters and back in 55 s, before Bob's STREAM server was up. |
| 07:05:12 | STREAM connected in 22 s (ILDCP each side). |
| 07:05:12–07:06:12 | Packet 1, 195,000 drops: forwarded to the sixteenth for 194,512 with a claim, delivered to Bob for 194,025 at 07:05:44, **fulfilled by Bob within 2 ms** — and rejected to Alice `T01 peer disconnected` sixty seconds after she sent it: the sixteenth's round at 07:05:55 listed no users at all for one round, its disconnected-peer sweep refunded the packet, and Bob's Fulfill arrived in the round after ("no such pending packet"). Bob's application counted the money; the connector never credited him; nobody paid. The sweep is gone from the code that night (below). |
| 07:06:12–07:07:00 | Packet 2, 195,000 drops: fulfilled in 47.9 s. |
| 07:07:00–07:07:45 | Packet 3, 195,000 drops: fulfilled in 45.0 s. |
| 07:07:45–07:08:30 | Packet 4, 110,000 drops: fulfilled in 45.0 s. **Alice paid Bob 0.5 XAH in 198 s.** |
| 07:08:43 | The books: the seventeenth's record of its money at the sixteenth — usable 0, held 0, spent 498,749, signed 498,749, unearned 0, the channel 2 XAH funded, 498,749 claimed, 498,749 acknowledged; the sixteenth's record of the seventeenth's money — 0, and its own signed word to the seventeenth: 0 free. Fees: 1,251 drops to the seventeenth's pool, 1,246 to the sixteenth's; Bob's balance at the sixteenth 497,503 drops, under his payout threshold, his to withdraw. |
| 07:08:44–07:10 | Bob's STREAM server, closing, sent its own test packets towards Alice: the sixteenth looked the seventeenth up (already a neighbour), and opened a 2 XAH channel of its own to the seventeenth (`7B057EAF…`) — the design's symmetry, unasked. |

What is on the ledger: Alice's channel `7178F29B…` (1.5 XAH, 0.5 claimed), the seventeenth's
channel `7B0117AA…` to the sixteenth (2 XAH; 0.498749 claimed and acknowledged, redeemable by the
sixteenth whenever it likes), the sixteenth's channel `7B057EAF…` to the seventeenth (2 XAH,
unused). What is in the two contracts' pages: nothing waiting — the seventeenth had taken 28
entries of the sixteenth's page, the sixteenth the seventeenth's claim and its four packets.

The sweep that gave a packet away: a packet forwarded to a peer was rejected and refunded the
moment the peer was missing from a round's list of users, to free the sender's hold early. A
Fulfill arrives the round after its packet, and HotPocket's list can miss a connected peer for
a round (the sixteenth's round 491 had none, with Bob's plugin connected throughout). The rule
is gone: a packet forwarded is held until the expiry the receiver was given, whatever the
receiver's connection does in between — the promise a connector makes when it forwards. The
sixteenth and seventeenth run without the fix; the next clusters will have it.

## What this does and does not prove

It proves that a HotPocket contract running on three Evernode hosts observed the ledger,
verified an off-ledger payment-channel claim, routed an ILP/STREAM payment, produced valid
multisigned Xahau transactions under 2-of-3 consensus, paid for its own hosting from its own
account — sixteen times across three clusters, seven of them with no one watching — took a
provider's deposit into its pool and paid her out again at the pool's value, carried a
second STREAM payment on a fourth cluster, generated a threshold key and published it on five
more, and — the sixteenth and seventeenth — carried a STREAM payment from a peer of one
cluster to a peer of the other, settled between the clusters by claims on a channel one had
opened to the other under its threshold key, with both clusters' books agreeing afterwards — and
that no person could sign for the first cluster's account after 20:43 UTC on 3 September: no
operator process anywhere, no human signing anything after the cluster was created, and no
key left that could. (The second cluster's account still has its master key, on purpose, until
it has renewed itself unattended twice.)

What it does not prove is that the hosts cannot collude: two of the three could, in
principle, sign outside consensus. That is the custodial risk the design note's §5 and §9
describe, and why the float is pocket money. And it proves only the beginning of staying
alive: the first self-funding cluster died at its second round of renewals and took its
account with it; its successor renewed all three of its leases in its second minute, with the
retry that the death taught, and again a day later with nobody watching. One unattended
renewal is a day, not a habit — the account's transaction list will show whether the habit
holds, and nothing but the cluster can add to it.

---

## December 2026: three 5-of-7 FROST clusters (21 hosts) and the first channel-bonded multi-hop payment

On 17 December 2026 (`04:25–07:01 UTC`), Everlink was deployed on Xahau mainnet and Evernode mainnet across **three autonomous 5-of-7 FROST BFT clusters spanning 21 strictly distinct Evernode hosts** (7 independent hosts and 7 distinct operator domains per cluster, `enforceQuorumTrust: true`, `maxOperatorWeight: 1`) and executed a live, channel-bonded multi-hop `ILP/STREAM` payment with **zero direct `A ↔ C` channels** on the ledger:

```text
Alice (rMs8mAc47QKF7V5H99Gk5iwWnqiAy7DNQz)
  └─▶ Cluster A (rp8s4HcyVxwgj7BUqg1aBivb7qWzoKEtnT · 5-of-7 FROST · maxClusterPeers=1)
        └─▶ Cluster B (rUAkeK74pPLVtJhSnc25GEkQ6Zya2xVde4 · 5-of-7 FROST · maxClusterPeers=2)
              └─▶ Cluster C (rU4dNSPyCz3pwyqAT4tUNBwUPP1Tu2yU6e · 5-of-7 FROST · maxClusterPeers=1)
                    └─▶ Bob (r47XieYAj2YTEwPSwa4EBYjRGXGa7bEa2t)
```

Cluster A and Cluster C were each constrained to `maxClusterPeers: 1` (each may maintain at most one neighbour channel — to Cluster B), while Cluster B ran with `maxClusterPeers: 2`. Cluster A learned Cluster C's reachability solely from Cluster B's FROST-signed mailbox head and verified Cluster B's `1.5 XAH` onward channel to Cluster C directly on Xahau mainnet (`57E7E26820939AF65FCCC4ACF825008E374E5E23E1905ADB76E0805EB1B36B9E`) before routing a single drop. Every cluster account kept its master key active for post-test fund recovery while every cluster action below was executed strictly by the hosts' 5-of-7 multisig quorum (`SigningPubKey: ""`, 5–7 independent host signers on each transaction).

### The three 5-of-7 FROST clusters

| Cluster | Xahau Account | 5-of-7 FROST Threshold Public Key | Quorum Audit | `SignerListSet` | `AccountSet` (`Domain`, 7 signers) |
|---|---|---|---|---|---|
| **Cluster A** (`maxClusterPeers=1`) | [`rp8s4HcyVxwgj7BUqg1aBivb7qWzoKEtnT`](https://xahauexplorer.com/account/rp8s4HcyVxwgj7BUqg1aBivb7qWzoKEtnT) | `ED90678C07004D87895EF487EDA1C1BFDDC63752A0E11E576DAF518A21CD195B0A` | `trusted: true` (7 hosts / 7 operators / quorum 5) | [`9CDFDAC7…`](https://xahauexplorer.com/tx/9CDFDAC71FCF8398E70764C69ACDCDE648A1944B5601DE30C766AF1102A05AFF) (L 27,898,050) | [`0931E2C4…`](https://xahauexplorer.com/tx/0931E2C45FFAF6E5E9C18DC1FD720A1D03D318C5E8066437919AC181F9780863) (L 27,898,177) |
| **Cluster B** (`maxClusterPeers=2`) | [`rUAkeK74pPLVtJhSnc25GEkQ6Zya2xVde4`](https://xahauexplorer.com/account/rUAkeK74pPLVtJhSnc25GEkQ6Zya2xVde4) | `ED0B6696A4C95BE6F9B1298C01834FED38C7A45F065676DC6E45D00A5EAAF95712` | `trusted: true` (7 hosts / 7 operators / quorum 5) | [`3CB11DDF…`](https://xahauexplorer.com/tx/3CB11DDF25893396459C7125BA6AE3DA7564744379305DBBB990EB9DA1CE4DBD) (L 27,898,799) | [`224709D2…`](https://xahauexplorer.com/tx/224709D22B4176EA529C6AC2BADA18D5211FFD3F22A6E0CA3ADF2E0F685D6766) (L 27,898,898) |
| **Cluster C** (`maxClusterPeers=1`) | [`rU4dNSPyCz3pwyqAT4tUNBwUPP1Tu2yU6e`](https://xahauexplorer.com/account/rU4dNSPyCz3pwyqAT4tUNBwUPP1Tu2yU6e) | `ED16F35EDCE7D515714EC01F78D4A383BE98A2B2221083FBA5F5305E97168939FA` | `trusted: true` (7 hosts / 7 operators / quorum 5) | [`2168B23A…`](https://xahauexplorer.com/tx/2168B23A78E0491B3CA4B9BB1A06F5501EB0454C9D4FDBBB063B7CB19C4A9B3A) (L 27,899,499) | [`C429628B…`](https://xahauexplorer.com/tx/C429628BABC1E90C7A16C25CF87FC919C059D8D5397F5F73CA16F115BE1D51EC) (L 27,899,599) |

### All 21 strictly distinct Evernode mainnet hosts

| Cluster | Node | Endpoint | Evernode Host Account | Host-Generated Signer Account |
|---|---|---|---|---|
| Cluster A | `n0` | `evernode24.kimchinodes.online:26431` | `rBqcrACjUjrjSctsKcZrHjMwTgLEcYwB7C` | `rGjP5rRhGAaW2wSstV4Tg4J9aJFGEcpGp3` |
| Cluster A | `n1` | `hillsboro-or.evernode.solonation.io:26203` | `rwHhoZRHj1m66a5Yzpe4SCc8zBvuceo4UQ` | `rsggj55cgiNu1ie33RCboFUfpPzmDxFGbP` |
| Cluster A | `n2` | `node4.evernode-nl.info:26472` | `rJAj7XE7UDSQ3ctjsbvRqWtQE7ZYGw4mBf` | `raZ4igQzjvG2Er9pKyxsy4U7iSvP99A1Kn` |
| Cluster A | `n3` | `dapps-dev16.geveo.com:26205` | `rNpEx2BKr3oqbNnvLTCZf2MBJTSvEA5vGR` | `rHP3E3Q3uaWypkAbRGDythtGNZZJbATqKp` |
| Cluster A | `n4` | `evernd4.everxrpl.com:26202` | `r45bQ6zHpPdCySvS9YCRXYB3FxyUztwjGA` | `raA3h85a1xBioex5LVZQttZDbEvV4LYYbJ` |
| Cluster A | `n5` | `lemniscate.redlava.org:26203` | `r4zfEW1rt9vSAb6VRb5WQz5C2p241cLA8M` | `rpGF7wAbpBoKmmiYL19LCzRa2tMMfhrsgX` |
| Cluster A | `n6` | `www.fro956.xyz:26201` | `rUHqW9jZgjNqT8tteC8Cwq2DKdNgK8igdU` | `rTrHkdhmf6XU7NutXQCQZTBaYPWg63Vzj` |
| Cluster B | `n0` | `evernode-nl.info:26384` | `r4sjZewh2UuBM1PP9bKq28YUKq4a2D7yns` | `r3dYNAydKMn9AkF9jiCyXtBSnWEm4dtq8j` |
| Cluster B | `n1` | `host1.evrnode.fun:26206` | `rKZpesqJSzqs4SsoAB1rz4quWNGdcbDUYy` | `rHDcQTJZ6JnBePGVCRX8xtDTUsnYo5mv9n` |
| Cluster B | `n2` | `www.nvevernodez.com:26203` | `rN9uXWVjcB6qUckKeGYz7kkK2Q4zHKkjMm` | `r4EVyjr5GxXjZcpxcgt9NbRb4AM82QE64R` |
| Cluster B | `n3` | `aleph-null.redlava.org:26203` | `rhj2R2Ho18ipMeS8euyuMWVgPjXsgnD52q` | `rPBV9UWg792X5QBFyJccjx4PdiRuhitEzA` |
| Cluster B | `n4` | `evernd2.everxrpl.com:26201` | `r3HJHT8zQXdaR874K4MjNbyUTLPxrdvvWB` | `rHp8cYs767oYE3TtJzAF7TjbM9ERcVTgpR` |
| Cluster B | `n5` | `evernode35.cosecant.info:26203` | `rPXf6xyJ3Hf6RNnH2AWUV6MxjyBg4HoLr8` | `rPpbE4ptCDSB4Br3uv2pX2r7x37gBLwxX1` |
| Cluster B | `n6` | `evernode4.theflow123.store:26210` | `rK3CRg3CpUiw7H8w1pfpd4DsNYHDAWbNP` | `rHzSZEyNaBkcesExhY3zTCzeBep1kyeJ5m` |
| Cluster C | `n0` | `host33.evrnode.fun:26230` | `rhoJBzHQgbjoBv3LnL43wr46bk8SCaUd6c` | `rnoWnrt7z4LRuBRDv7N76LfNwvbjDgQiAv` |
| Cluster C | `n1` | `www.nvevernodey.com:26202` | `r3zNeUucYnyRsBKo2ZtHtX4wuv5tx97Jfu` | `rwSx5GJHCyjtRxBrGhm9GYFjmhYD9c3kk7` |
| Cluster C | `n2` | `mobius.redlava.org:26201` | `rsfpEG7yUYf8F4B91jQuoNg8ehjGZVeuP6` | `rHCjUURoTgmCAKd5TKQDzaug58CCMyvcMB` |
| Cluster C | `n3` | `validchain.xyz:26201` | `raiTdGaoDj9NSpnMgqdkaLFUsNZ6GAQqn5` | `rHjbmYxkUQU6xrqT2REpYh1eFB3UfojKjh` |
| Cluster C | `n4` | `evernode10.cosecant.info:26201` | `rMWLADBcGAAh4VhQbRwWT7cRwWp4SvuQVR` | `rBax3LsAo2rYwuG62Bboj2fmj2cFuc59AE` |
| Cluster C | `n5` | `evernode2.theflow123.store:26205` | `rfoGY3NB7DqVAUKPxw3z98PNW1LosAENEG` | `rKSueqc7hwPQCKxBkaXYqKTJZY38mRk2mw` |
| Cluster C | `n6` | `ipa2.evirtuall.com:26202` | `rG7SRaPFoeFEgn4T8DFct27wrdqiC1fxic` | `rBWu5Zx9KDVQTC6gqVYNHWnLkEqkc9oPNy` |

### Verifiable Xahau mainnet transactions (bilateral transit channels & multi-hop settlement)

All four bilateral transit channels were opened autonomously under each cluster's 5-of-7 FROST key with **7 host signers** each; **zero direct `A ↔ C` channels** existed on Xahau mainnet (`directACChannels: 0`):

| Ledger | Type | Signers | Hash | What it is |
|---|---|---|---|---|
| 27,899,617 | `PaymentChannelCreate` | **7** (Cluster A) | [`DFA6D509…`](https://xahauexplorer.com/tx/DFA6D509B5770B4AE0BEF5BB404E202B446F41742211AA037AF018419CD13C1E) | Cluster A → Cluster B `1.5 XAH` transit channel `B020C122425CC7A60B0B90F65DDA63FACD5A7193D287613529E4A3754B05A4DB` under FROST key `ED90678C…` |
| 27,899,619 | `PaymentChannelCreate` | **7** (Cluster C) | [`A06C7637…`](https://xahauexplorer.com/tx/A06C763753F9C436E56ECD530ADDB3322C37268417CDC7D410BCC8751A16EEBE) | Cluster C → Cluster B `1.5 XAH` transit channel `5DD0296E4A0B0691C5D3839186C1EC8777CDCF09B187CA038BC869BCC005E77F` under FROST key `ED16F35E…` |
| 27,899,621 | `PaymentChannelCreate` | **7** (Cluster B) | [`EB238B65…`](https://xahauexplorer.com/tx/EB238B6571DEC3E9140C574C5A8AED6D7C3B02E0B8E0D7D77334B802EDD826BC) | Cluster B → Cluster C `1.5 XAH` transit channel `57E7E26820939AF65FCCC4ACF825008E374E5E23E1905ADB76E0805EB1B36B9E` under FROST key `ED0B6696…` (ledger-verified by A before routing) |
| 27,899,698 | `PaymentChannelCreate` | **7** (Cluster B) | [`B777ACBF…`](https://xahauexplorer.com/tx/B777ACBF21DAD24503E8D3C223AD95886AE5A7677E0FCD17DA895223031768DC) | Cluster B → Cluster A `1.5 XAH` transit channel `9608A43D5974E9B616F545FA09E6096E728C54F10780F33E0F64B4B46240812F` under FROST key `ED0B6696…` (ledger-verified by C before routing) |
| 27,899,712 | `PaymentChannelCreate` | Alice | [`BE651861…`](https://xahauexplorer.com/tx/BE65186145CAD0A1F95022039025A1C6F5B65E5141A84F5CA41C1A81180B19AC) | Alice (`rMs8mAc47QKF7V5H99Gk5iwWnqiAy7DNQz`) opens `1.6 XAH` channel `3EFF3B0430D344581619803AE26ADCA64CFF83F952185672D9116E49446959DE` to Cluster A (`SettleDelay` 3600) |
| 27,899,864 | `Payment` | **7** (Cluster C) | [`B9498EB4…`](https://xahauexplorer.com/tx/B9498EB4C0EE6D84E7DE19BC03B0F1556972902703401343A407C5890F146DBC) | Cluster C autonomously pays **`0.595507 XAH`** to Bob (`r47XieYAj2YTEwPSwa4EBYjRGXGa7bEa2t`, balance `2.014609 → 2.610116 XAH`), net of `3 × 0.25%` per-hop fees |
| 27,899,953 | `PaymentChannelClaim` (`tfClose`) | Alice | [`A737DB2F…`](https://xahauexplorer.com/tx/A737DB2F4B4E12F0FF1BB164876771A95FCD1A2BB98E40F80D85B0E80E1B52D7) | Alice requests close on channel `3EFF3B04…` |
| 27,899,965 | `PaymentChannelClaim` (`tfClose`) | **5** (Cluster A) | [`97B1FF41…`](https://xahauexplorer.com/tx/97B1FF411508B5C51A4880D4CD141A1C1E7857ED1C848AF3EE0DD83036F7086A) | Cluster A redeems Alice's `0.600000 XAH` claim (`Flags: 131072`) and immediately returns Alice's unspent **`1.000000 XAH`** (`finalXah: 2.499976 XAH`) |

### Decoded 3-hop ILP/STREAM trace, RFC-39 receipts & exact accounting

- [`stream-trace-multihop.txt`](proof/stream-trace-multihop.txt) — readable trace of all 29 ILP Prepares (`Alice → A → B → C → Bob`) decoded with `ilp-packet` (RFC 27) and decrypted with the STREAM shared secret (RFC 29).
- [`stream-trace-multihop.json`](proof/stream-trace-multihop.json) — complete JSON packet log with raw base64 packets for independent re-verification.

Unmodified `ilp-protocol-stream` connected across all three 5-of-7 clusters in `59.7 s` (`06:44:16 UTC`) and delivered **`0.600000 XAH`** (`600,000` drops) in three consecutive fulfilled packets (`240,000` + `240,000` + `120,000` drops) with **zero packet expiries**, **zero retries**, and **every fulfillment hashing to its SHA-256 condition** (`allFulfillmentsValid: true`), accompanied by HMAC-verified RFC-39 STREAM receipts (`version: 1`, `ok: true` on every packet):

- **Alice sent:** `600,000` drops (`0.600000 XAH`)
- **Cluster A → Cluster B (`B020C122…`):** `598,500` drops claimed, `598,500` spent, `598,500` acknowledged, `0` unearned, `0` written down, `mismatch: null` (`1,500` drops fee to Cluster A)
- **Cluster B → Cluster C (`57E7E268…`):** `597,002` drops claimed, `597,002` spent, `597,002` acknowledged, `0` unearned, `0` written down, `mismatch: null` (`1,498` drops fee to Cluster B)
- **Bob received & settled on Xahau mainnet (`B9498EB4…`):** `595,507` drops (`0.595507 XAH`; `1,495` drops fee to Cluster C; `1,500 + 1,498 + 1,495 = 4,493 = 600,000 − 595,507`, zero drift)

### Mainnet bugs surfaced and fixed during the 21-host rollout

In the same spirit as the September 2026 notes above, live 21-host mainnet operation surfaced three real-world bugs that simulators never hit, all now fixed in the repository with regression tests:

1. **IEEE-754 floating-point EVR dust in lease renewals (`contract/src/adapters/xahau-bridge.js`):** `everpocket`'s `extendLease` multiplied `leaseAmount * moments` in IEEE-754 float (e.g., `0.00001 * 24 === "0.00024000000000000003"`), which Xahau rejects on IOU amounts; fixed via `formatEvrLeaseProduct()` rounding before transaction preparation.
2. **HotPocket multi-node output delivery & late non-Prepare outputs (`plugin/src/index.js`):** Single-node HotPocket clients (`requiredConnectionCount: 1`) can be omitted from `ctx.users` on an output round if their single connected node misses user-list gossip, dropping replies; `HotPocketPlugin` now supports `requiredConnectionCount > 1` with `ledgerSeqNo` output deduplication, array read unwrapping, and safe ignoring of late non-Prepare ILP outputs.
3. **Two-Books `laggingHeld` reconciliation under expiry skew (`contract/src/core/connector.js`):** When Cluster A swept an expired multi-hop packet one round before Cluster B's signed mailbox head reflected Cluster B's own sweep, Cluster A compared `head.balance` alone (ignoring `head.held`) against its locally refunded book and falsely wrote down funds that were still held in flight at Cluster B. During an earlier trial run (`03:38–04:09 UTC`), that skew triggered a false cap disconnect and automatic failover (after already validating a separate `0.714609 XAH` 5-of-7 payout `36CD0A30B8CC9E0A3323FA026D98F07EC9FCA3E6152C41E88762DEFC804E0C08` and 5-of-7 transit redemptions `F7B22573…`, `7559AB0F…`, `A538735D…`). Accounting for `reportedHeld - localHeld` during 1-round expiry skew — while still writing down immediately if funds actually disappear (`head.held === 0`) — plus raising cluster `maxHoldMs` to `300 s` eliminated the issue completely on the clean 21-host run above.
