# Everlink on Evernode (testnet or mainnet)

One PowerShell script, `deploy/testnet/run.ps1`, driven by the launchers in `deploy/windows/` (double-click them, or set the same variables and run the script from any shell).
`EV_NETWORK` picks the network (testnet, devnet, mainnet), `EVERLINK_STAGE` the stage
(`hosts`, `keys`, `status`, `deploy`, `demo`, `trace`, `withdraw`). Everything is logged under `deploy/testnet/out/`; when a
stage fails, the `DONE` file names the reason (`no-tenant`, `no-xah`, `no-evr`, `no-hosts`,
`no-cluster`, ...). Fix the cause and run again: finished stages are skipped.

## Mainnet, step by step (real XAH and EVR)

Nothing here moves money on its own. You fund three addresses from your own wallet; the
scripts only ever spend from the tenant account when *you* launch the deploy or the demo.

| launcher | what it does | spends |
|---|---|---|
| `run-mainnet-hosts.cmd` | lists active hosts with free slots and their lease prices (`out/hosts.log`, `hosts.mainnet.txt`) | nothing (read-only) |
| `run-mainnet-keys.cmd` | generates the tenant (= the connector's multisig account), Alice and Bob key pairs into git-ignored files on this machine and prints the addresses to fund | nothing |
| *you* | send **10 XAH** to the tenant, **8 XAH** to Alice, **2 XAH** to Bob | 20 XAH stay yours, minus fees |
| `run-mainnet.cmd` | adds an EVR trust line to the tenant if missing (fee only) and stops with `no-evr` until the tenant holds EVR; then `evdevkit cluster-create`: buys 3 leases for 4 moments (about 0.000012 EVR on the cheapest reputable hosts, capped by `EVERLINK_EVR_LIMIT`, default: the whole EVR balance), installs a 3-signer SignerList (2-of-3) on the tenant account and uploads the contract | lease EVR + fees; ~2 XAH of reserve gets locked (SignerList, trust line, 3 lease tokens) |
| *you* | send **1 EVR** to the tenant once the trust line exists (any amount works; the leases cost microscopic sums) | 1 EVR |
| `run-mainnet-demo.cmd` | Alice opens a 5 XAH channel to the cluster account, claims 3 XAH, pays Bob 1 XAH over STREAM; the cluster redeems the claim and pays Bob out with multisigned transactions; Alice then asks to close and the cluster closes the channel, returning her unspent 2 XAH | 1 XAH goes Alice -> Bob (fee 0.0025 XAH stays in the cluster account) |
| `run-mainnet-trace.cmd` | the same payment again (2 XAH channel, 1 XAH claim, 1 XAH over STREAM) with every ILP packet recorded and decoded into `out/stream-trace.txt` / `.json`; Bob is paid out and Alice's channel closed as in the demo | 1 XAH Alice -> Bob (fee 0.0025 XAH) |
| `run-mainnet-trace-channel.cmd` | the trace with Bob paid **by claim** (`EVERLINK_BOB_CHANNEL=1`): the cluster opens a channel to Bob's address under its threshold key, signs him a claim in the round of the payout, and the script redeems it with Bob's account; records `out/bob-claim.json`. Needs a cluster that has its key (`info.thresholdKey`) | the same 1 XAH; the cluster locks 2 XAH in its channel to Bob until it is idle (16 h) |
| `run-mainnet-trace-cross.cmd` | the trace **across two clusters** ([peering](../../docs/peering.md)): Bob connects to another cluster whose `cluster.json` is at `deploy\testnet\other.cluster.json` (or `EVERLINK_BOB_CLUSTER`), Alice's cluster looks it up by its account's Domain, opens a channel to it and pays for each packet with a claim; both clusters' books of each other are printed before and after. Needs both clusters on this code, each with its key and its Domain published (`run-mainnet-status.cmd` shows `peering`); `EVERLINK_AMOUNT` defaults to 500,000 drops here, and Alice needs the amount plus 2.4 XAH on the ledger | the same 0.5 XAH; Alice's cluster locks 2 XAH in its channel to Bob's until it is idle |
| `run-mainnet-2h.cmd` | `run-mainnet.cmd` with `EVERLINK_MOMENTS=2`: two-moment leases, so the contract's own renewals (`leaseExtendAheadMoments` 2) fall due the moment it starts — the self-funding test | lease EVR + what the cluster then spends on renewals (0.000024 EVR per host: 24 moments) |
| `run-mainnet-2h-known-hosts.cmd` | the same, with `EVERLINK_PREFER_HOSTS` set to hosts known to form a mesh (the three of the 3 September cluster, plus a second host of one of those operators for when one is full), which are put first in `hosts.mainnet.txt` if they are active with a free slot (the ranked list follows) — used after the tenth deployment's hosts never formed a mesh | as above |
| `run-mainnet-probe.cmd` | from this machine: TCP and WebSocket probes of every node's peer port and user port (`out/probe-peers.log`) — the first thing to run when the nodes report no peers | nothing (read-only) |
| `run-mainnet-heir-prepare.cmd` | [succession](../../docs/money.md#succession-the-heir), step one: sets the running cluster aside as the predecessor (`cluster.json` → `predecessor.cluster.json`, `tenant.mainnet.json` → `tenant.predecessor.json`, the old address → `predecessor.address.txt`; moved, never deleted) and generates the heir's tenant key pair, printing the address to fund | nothing |
| *you* | send **10 XAH**, then (after the trust line) **1 EVR** to the heir's tenant | as for any cluster |
| `run-mainnet-heir.cmd` | step two: `run-mainnet-2h.cmd` with `EVERLINK_PREDECESSOR` read from `predecessor.address.txt`, so the heir credits the predecessor's hand-over payments to the same peer keys; the heir's steward is this machine's user key | lease EVR + fees |
| `run-mainnet-succeed.cmd` | step three, once the heir has lived on its own: connects to the predecessor as its steward, checks the heir is alive, runs code with a build hash and expects this very predecessor, and names it — the notice (7 days, or `EVERLINK_NOTICE_SEC` if longer) starts; `EVERLINK_CANCEL=1` takes the name back | one round of the predecessor's time; the hand-over itself later costs a fee per peer and three for the treasury |
| `run-mainnet-retire.cmd` | **irreversible**: disables the tenant's master key (`AccountSet asfDisableMaster`) so the cluster's signer list is the only control of the account; refuses unless the ledger's signer list is the running cluster's and a quorum of nodes answers | one fee; the account's balance is the connector's from then on |
| `run-mainnet-status.cmd` | asks every node for its ledger height, UNL, contract counters and diagnostics (`out/status.log`) | nothing (read-only) |
| `run-mainnet-status-11.cmd`, `-12`, `-13`, `-14` | the same for the clusters whose files were set aside in `clusters/` (or as the predecessor) when a later one was deployed; they live on, and are still checked. The status prints, per node, the last peering events too (the reads of the neighbours' pages, the hellos; `EVERLINK_PEER_FILTER`, `EVERLINK_PEER_EVENTS`) | nothing (read-only) |
| `run-mainnet-status-13-inputs.cmd` | the thirteenth's status with the rounds that collected inputs among the events — how the carry was shown to deliver nothing | nothing (read-only) |
| `run-mainnet-carry-probe.cmd` | the probe of 7 September against the other cluster's first node (`other.cluster.json`): the same harmless input submitted three ways — closing at once, staying for its status, and in the client's plain form — and what its ledger did with each (`out/carry-probe.log`). HotPocket keeps the input of a user who stays and drops the input of one who leaves | nothing (the input is one the connector answers with an error and forgets) |
| `run-mainnet-pool.cmd` | the [pool](../../docs/money.md#liquidity-providers-shares-of-the-pool), with real money: Alice opens a 2 XAH channel to the cluster's account and claims it, buys into the pool with 1 XAH (the cluster's own float becomes its own shares the first time), reads what her shares are worth, sells them back, is paid out and closes the channel; every hash into `out/pool.json` | Alice's 2 XAH make the round trip (her two fees); the cluster pays the fees of its redemption and her payout |
| `run-mainnet-pool-read.cmd` | the pool's value, liquidity and shares, and Alice's holding (`out/pool-read.log`) | nothing (read-only) |
| `run-mainnet-events.cmd` | every node's own diagnostic events, filtered — by default every submission and its result as that node heard it (`out/events.log`; `EVERLINK_FILTER=word^|word`, `EVERLINK_COUNT=n` for something else) | nothing (read-only) |
| `run-mainnet-withdraw.cmd` | a saved demo peer names its payout address and asks for its unspent connector credit back (`EVERLINK_PEER`, default alice) | nothing beyond the cluster's own fee |

After the demo the tenant account holds its 10 XAH plus the 3 XAH redeemed minus the ~1 XAH
paid to Bob and a few drops of fees; while the master key still controls it you can sweep it
whenever you like. Retiring that key (so no person controls the connector) is a separate,
deliberate launcher because it is irreversible.

Knobs: `EVERLINK_SIZE` (nodes = signers, default 3), `EVERLINK_MOMENTS` (lease length, default 4 =
4 hours on mainnet), `EVERLINK_EVR_LIMIT`. Mainnet-only config patches applied by `run.ps1`:
`reserveDrops` 5 XAH (never paid out), `evrReserve` 0.01 EVR (no DEX top-ups during the demo).

## Testnet

`run-testnet.cmd`: the same stages, but the tenant and the demo peers come from the network
faucet (`tenant.js`, `lib.js`) and the EVR is requested from the foundation's gift account.

1. **tenant.js** - creates a Xahau testnet account, funds it from the faucet, sets an EVR trust
   line and asks for the test EVR gift. Writes `tenant.testnet.json` (git-ignored).
2. **user keys** - `evdevkit keygen` -> `user.testnet.keys.json` (the tenant's HotPocket user identity).
3. **hosts.js** - hosts with free slots -> `hosts.testnet.txt` (best candidates first).
4. **config** - patches `contract/dist/everlink.config.json` with the tenant address, EVR issuer,
   Xahau server and preferred hosts (build the dist first: `npm run build:testnet --workspace contract`).
5. **cluster-create** - `evdevkit cluster-create 3 ... --signer-count 3 --signer-quorum 0.6 -m 4`:
   acquires 3 instances, generates one signer key per node, sets the SignerList on the tenant
   account, uploads the contract. Writes `contract/dist/cluster.json`.
6. **demo-testnet.js** - Alice and Bob get faucet accounts; Alice opens a 5 XAH payment channel
   to the master account and streams a 3 XAH claim; she pays Bob 1 XAH with `ilp-protocol-stream`
   through the cluster; the script then watches Xahau for the cluster's multisigned
   `PaymentChannelClaim` (channel redeemed) and `Payment` (Bob paid out), and finally has Alice
   close the channel.

## Status (3 September 2026): settled on Xahau mainnet

Eighth deployment, cluster `evernode4.kimchigraphics.com` / `zeb-a-nodew-01.xahaud.xyz` /
`evernode12.laurenka.nl`, tenant `r4bFvWNoA8WNhxiN4Ki6yZvvZreH3Y8NwC` (10 XAH + 1 EVR):

```
04:38:02 channel 34EE69A2... (Alice -> cluster, 5 XAH)
04:38:20 claim_ack ok, credited 3 XAH               (cluster observed the channel on-ledger)
04:39:14 STREAM connection established in 35857 ms
04:39:38 Alice paid Bob 1.000000 XAH in 23990 ms; Bob received 0.997500 XAH
04:39:53 payout validated: 0.996499 XAH tx 2BFB084E2ECA77F01F2E9E8C821D84C3303B6EB1D0AB4966076300784498836D
04:40:55 channel redeemed 3 XAH, Bob on-ledger 2.996499 XAH (was 2); master 11.984604 XAH
04:41:11 channel closed by the cluster; Alice on-ledger 4.999976 XAH (was 2.999988)
```

The payout is a Payment in ledger 25,528,756 multi-signed by the three signer accounts evdevkit
generated (one key file per host, outside consensus state). Alice's unspent 2 XAH of connector
credit stayed under her (then ephemeral) HotPocket identity; the demo now saves the peers'
identities in `peers.mainnet.json` and withdraws leftover credit at the end
(`run-mainnet-withdraw.cmd` does it on its own for a saved peer).

`run-mainnet-trace.cmd` (`trace-stream.js`) repeats a 1 XAH payment and records every ILP
packet both peers see — decoded with `ilp-packet`, STREAM frames decrypted with the receiver's
secret, fulfillments checked against conditions — into `out/stream-trace.txt` / `.json`. The
trace of the 05:48 UTC run is in `docs/proof/`; `docs/proof.md` walks through it.

What the seven failed deployments before it found, all fixed in this kit:

* Windows PowerShell 5.1 read em dashes in `run.ps1` as quotes (ASCII + BOM now) and its
  `ConvertTo-Json` threw `OutOfMemoryException` on the config (patched by node now).
* evdevkit `cluster-create` stops if a host's extend-lease acknowledgement times out; the
  `--recover` flag changes the argv hash its cache is keyed on, so `recover-cluster.js` copies
  the partial cluster file to the name the recovery run will look for.
* Hosts that answer on the ledger but not on their instance ports, and same-operator instances
  that cannot reach each other's peer ports: `hosts.js` probes a window of instance ports and
  spreads the list across operators; the HotPocket override sets `threshold` 60 so 2-of-3
  keeps closing ledgers (evdevkit's 0.8 quorum on three signers is 3-of-3; 0.6 is 2-of-3).
  Spreading by domain alone was not enough: `evernode4.kimchigraphics.com` and
  `evernode12.laurenka.nl`, two of the three hosts of the successful run, resolve to the same
  IP (the nodes' own probes show it), so one operator may hold two of the three signer keys.
  `hosts.js` now also treats hosts in the same /24 as one operator.
* The one that cost the most time: `ncc` copies prebuilt native add-ons from several packages
  under colliding names, `ws` loaded the wrong one as `bufferutil`, and every WebSocket frame
  to Xahau longer than 48 bytes crashed the node process. From outside that looks like a round
  that takes HotPocket's whole 5-minute `exec_timeout`. `index.js` now forces `ws` onto its
  JavaScript implementations and the build externalizes those add-ons. It was found with the
  contract's own diagnostics: `{"t":"diag","probe":true,"layers":true}` (read request) returns
  per-node round timings, crash traces and a DNS/TCP/TLS/WebSocket/xrpl/evernode probe run in a
  child process; `run-mainnet-status.cmd` prints it.
* xrpl.js 4 derives an ed25519 key from a seed unless told `ecdsa-secp256k1`.

### Ninth deployment (20:19 UTC): the cluster pays for its own hosting

`run-mainnet-2h.cmd` on three new hosts (`evernode.kimchigraphics.com`, `zeb-a-nodew-04.xahaud.xyz`,
`xrp-arnie13.sbs.xrp-arnie1.com` — three domains, three networks this time). Two-hour leases; the
contract's Nomad settings make the first extension due at once. Within four minutes of the nodes
starting, the cluster multisigned three EVR payments of 0.000017 to its hosts (`evnExtendLease`
hook parameter, three signers, 600-drop fee) — hashes in `docs/proof.md` — and its diagnostics
read `nomad lcl 120: 3 nodes [… life 19/19 1133 min left …]`: nineteen hours of hosting bought by
the contract itself. The bridge now records every Nomad decision (`nomad lcl N: …` and
`nomad says: …` marks in the diag events), which is what `run-mainnet-status.cmd` shows.

At 20:43 UTC, with all three nodes answering, `run-mainnet-retire.cmd` disabled the master key
(`AccountSet` `F008B4708261BC55A67505004B246181661D89B0CA9040BE765BE2DD23D3C6B0`, ledger
25,544,790). The tenant secret in `tenant.mainnet.json` can no longer sign anything; the stages
that need it (`deploy`, `keys`) are finished for this account, and `demo`, `trace`, `withdraw`
and `status` never needed it.

### Day two (4 September): the ninth cluster died

At 13:22 UTC it renewed one node's lease with nobody watching (`DDE117FB…`, 0.000022 EVR, three
signers); it never renewed the other two, and at 15:20 UTC their hosts burned the lease tokens
and reclaimed the instances. `run-mainnet-status.cmd` at 15:30 reached one node of three, ledger
stuck at 11265, facts vote 1/3. With two signer keys gone the account is frozen for good (11.98
XAH, 1 EVR, no peers). The full account is in [docs/proof.md](../../docs/proof.md#day-two-how-the-second-cluster-died).
The cause is not on record — the diagnostics kept a minute of history — and two mechanisms fit:
everpocket's serial renewal queue blocked by a host its tenant client would not pay ("Host is
not active."), and the contract's 30-second cap on the housekeeping phase.

### Since then: the last will and the contract's own renewals

The contract now carries a [last will](../../docs/money.md#if-the-cluster-dies-the-last-will)
— when the lease fact shows the signer quorum's hosting ending within `lastWillSec` (30 minutes)
unrenewed, the cluster stops taking money, redeems every claim and pays every peer out while it
can still sign — and [renews its own leases](../../docs/money.md#keeping-the-hosts-paid): most
urgent node first, one per round, per-node backoff, in the submission phase that no timeout cuts
short; everpocket's Nomad keeps prune and grow only. `{"t":"diag","events":500,"filter":"lease"}`
returns a node's whole renewal history, and `run-mainnet-status.cmd` prints each node's lease and
renewal bookkeeping. The dead cluster ran the code from before any of this and had no upgrade
path, so the same evening the new code went out on a **new tenant account**
(`rKJFVrTc3wcnZfVvDDJcB1qo28VJjvNZgA`, funded by hand with 10 XAH and, once `run-mainnet.cmd`
had set the trust line, 1 EVR).

### Tenth deployment (17:30 UTC, 4 September): the mesh never formed

`run-mainnet-2h.cmd` on the three best-ranked hosts of the hour (`zeb-a-nodew-01.xahaud.xyz`,
`evernode2.kimchigraphics.com`, `xrp-arnie14.monster.xrp-arnie1.com`; three operators, three
countries). `cluster-create` finished normally at 17:32 — acquires, extensions, signer list,
bundle uploaded — and the cluster never came to life. Sixteen minutes later the primary had the
contract (it ran one round, lcl 65, then waited for votes that never came), the two secondaries
were still running evdevkit's bootstrap contract with a UNL of one node (the primary), their
ledgers stuck at 27 and 24, and no node reported a peer. From this machine every peer port
answered TCP (`run-mainnet-probe.cmd`, written for the occasion), so it was not a firewall.
evdevkit's handoff is: secondaries follow the primary for thirty seconds, then the bundle goes to
the primary alone and reaches the others through consensus; on these hosts the secondaries never
caught the primary, and the user keys evdevkit gives them are discarded once the create is
over, so the bundle cannot be pushed to them by hand afterwards. Cost: 0.000006 EVR and a few
fees; the instances expire with their two-moment leases. Cause unknown; the same procedure had
worked the day before.

### Eleventh deployment (17:50 UTC): the contract renews its own leases in its second minute

`run-mainnet-2h-known-hosts.cmd`: the same run on the three hosts of the ninth cluster
(`evernode.kimchigraphics.com` as primary, `xrp-arnie13.sbs.xrp-arnie1.com`,
`zeb-a-nodew-04.xahaud.xyz`), all active with a free slot. `cluster-create` ran 17:50–17:53;
the contract's first rounds followed within a minute. Its first renewal attempt, node 1's lease
at about 17:54:04, failed after twenty seconds with everpocket's `No enough signatures: Total
weight: 1, Quorum: 2` — the other two signers had not joined the mesh yet — and the per-node
backoff (20 rounds) did what it was built for: at lcl 72, 73 and 74 the three renewals went
through, 24 moments each, 0.000024 EVR per host, 600-drop fee, `evnExtendLease` hook parameter:

| UTC | Ledger | Hash | Host | Signers |
|---|---|---|---|---|
| 17:54:52 | 25,565,969 | `3B0709064FF392D38B3B70A14B1F7B220675316DA6BBC48B2CFBB73F563C02E2` | `rfW86DFVRKUCc53pKdWTyGFMTfeYNNERhs` evernode.kimchigraphics.com | 2 |
| 17:55:11 | 25,565,974 | `537CE61D0E89307DE21247DEC547D04DF36E4B68FEE7504D76F7EFE418C94AFF` | `rfHECp4mtFnc6Y3jTsknjJocCisCVjtjf9` xrp-arnie13.sbs.xrp-arnie1.com | 3 |
| 17:55:21 | 25,565,976 | `10F6C92ACCD530994F12DFFF9CC36656CE21F0D6763D84A165D014840C057344` | `rLJU57DimMryraUobdL3iiAMhMmHHfCmnf` zeb-a-nodew-04.xahaud.xyz | 3 |

`run-mainnet-status.cmd` at 17:58: three of three nodes reachable and in consensus, every node
`paid until 2026-09-05T19:31:02Z`, each with its `last renewed lcl`. One
reading to distrust: HotPocket's `peers` count in the status line — the primary reported
`peers 0` while voting in step with the other two, so a zero there is not by itself the
tenth deployment's symptom; stuck ledgers and a one-node UNL on the secondaries are.

### Day three (5 September): the first unattended renewals

Due at 17:31 UTC, two moments before the leases' end at 19:31; done at 17:31:12, 17:31:21 and
17:31:30 UTC (ledgers 25,589,511 / 513 / 516; `5CEC3B11…`, `FE18131D…`, `5C26F049…`; 0.000024
EVR each, three signers, 600 drops) — zeb-a-nodew-04 first, then xrp-arnie13, then
evernode.kimchigraphics.com, which is the core's tie-break by node id when the leases end
together. `run-mainnet-status.cmd` at 17:59: 3/3 nodes advancing and vote-synced at round
19,770, each node `paid until 2026-09-06T19:31:02Z`, `last renewed lcl` 19392 / 19393 / 19394,
account 9.991838 XAH and 0.999844 EVR, no errors in the recorded rounds. everpocket's record
reads `life 50/2` per node: two moments bought by evdevkit, two renewals of 24 by the contract.
The abandoned tenth cluster's hosts burned their tokens at 19:30–19:31 UTC the evening before.

The master key is **not** retired. The next renewals fall due about 17:31 UTC on 6 September;
the order that the ninth run taught stands: let the cluster renew all its nodes unattended
at least twice (two days) before `run-mainnet-retire.cmd`, and let it live a week alone
before inviting a peer. Still to check
on the first day with money: that the first redemption and payout — every one of the
contract's own transactions carries an `everlink/intent` memo — are accepted at the usual
multisig fee (a `telINSUF_FEE_P` in the diagnostics would mean `baseFeeDrops` needs raising).

### Day four (6 September): unattended again, and the twelfth deployment

The eleventh cluster renewed all three leases again at 17:31:12 / 17:31:20 / 17:31:22 UTC
(ledgers 25,613,535 / 537 / 539; `E7824BBA…`, `12D0B98B…`, `93D026AE…`; same order, three
signers), the second unattended day — the condition set for retiring its master key, which
stays a person's decision. Its files were then set aside in `deploy/testnet/clusters/` (with
`run-mainnet-status-11.cmd` to keep checking it) and the code with succession and the pool
went out as the **twelfth cluster** on a fresh tenant, `rwGj7C3979JNbemvgbQCfVdBXWH6ngt8a8`
(10 XAH, then 1 EVR once the trust line was set), with `run-mainnet-2h-known-hosts.cmd`:

- The read-only host check first: xrp-arnie13 had no free slot (the eleventh cluster holds
  one of its three), so a second host of that operator, `xrp-arnie15.monster.xrp-arnie1.com`,
  was added fourth to `EVERLINK_PREFER_HOSTS`; the deploy took kimchigraphics, zeb-a-nodew-04
  and arnie15 — the same three operators as before.
- The first deploy pass failed at step 4: `patch-config.js` read `user.mainnet.keys.json` as
  UTF-8 to fill in the steward key, and Windows PowerShell had written that file as UTF-16
  with a byte-order mark (the steward code had never run on this machine). `read-json.js`
  now reads either; `succeed.js` had the same read and the same fix.
- `cluster-create` 20:49–20:52 UTC (contract id `321faffa-6d00-4ecb-8aa4-3701cfdfc624`;
  nodes `ed6f9df4…` kimchigraphics:26201, `ed57d487…` zeb-a-nodew-04:26212, `eda20d10…`
  arnie15:26201; signers `rLLn5VeniRafYGUg9kJRNwJREjsMGCWYPU`,
  `rBKkY3wWrFR2xeHjSFam6yWtdxVxJXJgtE`, `r32zdcPQ1uAWSAGAoskWp5TMMKvPL4Pjn5`). The first lease
  fact came at 20:52:31 and the three renewals followed inside a minute: `4B17998E…`
  (20:53:02, ledger 25,616,935, kimchigraphics, two signers — the submission took 40 s while
  the mesh was still forming), `1174C928…` (20:53:22, 25,616,940, zeb), `039E1CFA…` (20:53:31,
  25,616,942, arnie15), 24 moments each, paid until 22:31 UTC on 7 September.
- `run-mainnet-status.cmd` at 20:55: 3/3 reachable and advancing, votes 3/3, `info` reporting
  build `56c3332be8fef0116e20fac0230a7936783bd4f6df6cdd1996c06041a989d7fa` (the SHA-256 of
  `contract/dist/index.js` as built here), steward `ed09235e…` (this machine's user key), no
  heir, no predecessor; pool worth 6.995909 XAH, 4.995909 liquid, no shares.

Then `run-mainnet-pool.cmd`, the pool with real money, 20:57–20:59 UTC, one hundred seconds
end to end ([proof.md](../../docs/proof.md#day-four-evening-the-twelfth-cluster-and-the-pool-with-real-money)
has the table): Alice's 2 XAH channel (`D788B849…`), her claim credited in thirteen seconds,
her deposit of 1 XAH beginning the pool — 6,995,849 shares to the cluster for its float,
1,000,000 to her, one drop each — the cluster's redemption of her claim (`3D601BD4…`, intent
`r4`), her sale of all 1,000,000 shares for 1,000,000 drops, her payout of 2 XAH (`01865C00…`,
intent `p5`), and the close of her channel on her own request (nothing was left in it, so the
ledger closed it at once). Alice ended with her 4 XAH less her own two fees; the cluster
account paid two fees of 60 drops. `run-mainnet-pool-read.cmd` reads the pool any time.

Then `run-mainnet-trace.cmd`, 21:13–21:17 UTC: the 1 XAH STREAM payment from Alice to Bob
through the twelfth cluster — 25 packets, 6 fulfilled, 997,500 drops delivered, the 2,500-drop
fee the pool's first income (worth 6.998049 XAH afterwards: a share a third of a thousandth
more than a drop). Bob paid out (`BC741398…`, intent `p15`, 0.996499 XAH: the two probe packets
his STREAM server had in flight, 1 and 1,000 drops, were held when the payout was planned and
stay his balance), Alice's channel closed by the cluster (`C7F622F7…`, intent `c19`). And a
lesson in the middle. The round that accepted Alice's claim planned two transactions, the
redemption `r6` and — her balance being over the payout threshold and her `settle_to` still set
from the pool run — an automatic payout `p7` of the same 1 XAH; everpocket reported both as
"Could not consider as a valid submission", the core took it at its word (refunded `p7`,
re-planned the redemption as `r8`), and the ledger then showed `r6` validated all the same
(`2C5ECC7E…`) and `r8` failing with `tecUNFUNDED_PAYMENT` for a 60-drop fee (`4F05F7D8…`) —
with the nodes disagreeing about `r8` itself: `tefPAST_SEQ` on one (a success, to everpocket),
`terQUEUED` on the other two. Had `p7` landed the way `r6` did, Alice would have been paid 1 XAH
and refunded 1 XAH. `run-mainnet-events.cmd` was written to see this, and the code changed the
same night ([money.md](../../docs/money.md#paying-out)): the bridge votes the nodes' submission
results and hands the core the majority's, and the core treats a failure report as nothing —
a payout, redemption or close reported failed stays planned until the ledger, asked by memo,
says it landed, failed, or never was. The twelfth cluster runs the older code; the fix goes out
with the thirteenth.

### Day five (7 September): the thirteenth, fourteenth and fifteenth clusters, and the carry that never was

The twelfth cluster renewed its leases on its own through the day. In the evening the code
with the [link](../../docs/peering.md) — the threshold key, outbound channels, cluster peering
— went out three times, each time on a fresh tenant with 10 XAH and 1 EVR
([proof.md](../../docs/proof.md#day-five-7-september-three-clusters-on-the-peering-code-and-the-carry-that-never-was)
has the accounts, hosts, keys and hashes):

- **The thirteenth**, 03:06–03:07 UTC, with `run-mainnet-heir.cmd`: the twelfth's heir,
  `rHosX9rFLAPMVzB2D35DoBoueRThCmRfNU`, on the same three operators as the twelfth (the
  twelfth's files set aside as `predecessor.*`, with `run-mainnet-status-12.cmd`). Build
  `f2c41bdd…`. Its key came at epoch 1 and its Domain followed; the succession itself waits
  for the twelfth's second unattended day.
- **The fourteenth**, 03:27 UTC, `rBUYSo1HD4pdddfFZ6BGJNkAXeyWjfvdZs`, on three operators the
  project had not used (hillsboro-or.evernode.solonation.io, node1.evernode-nl.info,
  xrp-arnie1.com), as the other side of the first cross-cluster trace. `run-mainnet-trace-cross.cmd`
  at 03:39, Alice at the fourteenth paying Bob at the thirteenth (`other.cluster.json` =
  the thirteenth's `cluster.json`; the trace needs the amount plus 2.4 XAH on Alice's account,
  hence `EVERLINK_AMOUNT=500000`): the lookup by Domain took one round, and then every probe
  was `T01 neighbour is not present` — each cluster waited for a signed word of the other's
  before sending its own. The greeting rule was fixed that hour (`docs/peering.md`
  §"Presence"; the simulator now starts its clusters at ledger 1000 and 2000, where the young
  ledgers had hidden it), together with the neighbour reads taking 13–22 s (a per-node budget
  of 3 s now, the phase 4 s) and an expiry rule that wanted 24 s of a 30-s packet (17 s now).
  The fourteenth was set aside (`clusters/cluster14.json`, `run-mainnet-status-14.cmd`); its
  master key was never retired.
- **The fifteenth**, 04:11–04:12 UTC, `rE5JrSvuc6QGU9e8uLAMZRB7uKF6NJ7aRX`, on
  xrp-arnie13.sbs.xrp-arnie1.com, evernode14.laurenka.nl and zeb-b-nodew-16.xahaud.xyz, build
  `f3f112ed…`, with the fixes. The ledger node refused its first renewals and its `AccountSet`
  at 04:14 ("Could not consider as a valid submission"); the renewals were retried two minutes
  later by the core's backoff and landed (`8DBDDB93…`, `F0335F58…`, `72419E46…`, 24 moments
  each), the Domain ten minutes later — a wait of a hundred rounds for a submission reported
  failed, which is twenty rounds now. The trace again at 04:30, Alice at the fifteenth (2 XAH
  more to her, her first channel being locked at the fourteenth): the lookup in one round, the
  greeting signed at 04:31:27 and carried by the fifteenth's nodes to the thirteenth's every
  round — and thirty-seven probes of `neighbour is not present`, while the thirteenth's own
  diagnostics (`run-mainnet-status-13-inputs.cmd`) showed no round collecting an input and its
  nodes answered the fifteenth's *does not know us yet* forty times.
- **The probe**, 04:48 UTC, `run-mainnet-carry-probe.cmd` against the thirteenth's first
  node: an input submitted the way the bridge carried — connect, submit, close — was collected
  by no round; the same input with the user staying was accepted in ledger 1,048 after 9.2 s,
  and once more in ledger 1,050 after 13.7 s. HotPocket keeps a user's pending inputs with the
  user's session and drops them when the session ends before a ledger takes them, and a
  contract process lives for one round. The link's pushing half — every node carrying signed
  envelopes into the neighbour's consensus — could never have delivered a message, and the
  simulator had assumed the opposite. It was turned around the same night
  ([peering.md](../../docs/peering.md#the-carry-that-never-was)): everything a cluster says
  to a neighbour is in the one signed page the neighbour's nodes read, and the one push left
  is a hello, for which a node stays connected up to nine seconds in the background of its
  round. The simulator drops a leaving user's inputs now, as HotPocket does.

None of the three clusters runs the turned-around link. The fourteenth's and fifteenth's
accounts keep their master keys and about 9.99 XAH each; Alice's two 1.5 XAH channels (0.5 XAH
claimed by each cluster) close when those clusters go quiet or on her own request.

### Day five, night: the sixteenth and seventeenth, and the payment across two clusters

An hour after the probe the turned-around link went out twice more, on the build of that hour
(`164b3af6…`): the **sixteenth**, 06:12–06:16 UTC, `rLEd1JbPcAMPzXnBKMj5hztx43kt7fVL8S`
(evernode13.laurenka.nl, xrp-arnie1.com, zeb-b-nodew-09), set aside at once as Bob's side
(`clusters/cluster16.json`, `other.cluster.json`, `run-mainnet-status-16.cmd`); the
**seventeenth**, 06:29–06:32, `rpJRzugW4XjGhc1m8QANBSXUa1MEovyJyw` (xrp-arnie14,
evernode11.laurenka.nl, ashburn-va.evernode.solonation.io), Alice's. Each had its key and its
Domain within six minutes of its deploy. Then `run-mainnet-trace-cross.cmd`, three times
([proof.md](../../docs/proof.md#day-five-night-the-sixteenth-and-seventeenth-clusters-and-the-first-payment-across-two-clusters)
has the table):

- 06:43: the link came up by itself — the lookup by Domain in one round, the hello, presence,
  the seventeenth's 2 XAH channel to the sixteenth (`7B0117AA…`) and a first claim taken — and
  STREAM could not connect through it: its test packets time out after thirty seconds, a reply
  from the other cluster takes fifty (six consensus rounds and back, each some seven seconds),
  and its packet sizes found the 0.2 XAH neighbour cap by halving, a round trip at a time.
- The trace script changed, not the clusters (`trace-stream.js`): across two clusters the
  packets are given sixty seconds (`maxHoldMs`), Alice's own plugin answers F08 for any packet
  above `EVERLINK_MAX_PACKET` (195,000 drops, under the cap after the fee) so STREAM sizes its
  packets at once, and STREAM is given the exchange rate (0.995: XAH to XAH less two fees of
  25 bps) instead of finding it with test packets; and Alice's ledger balance is checked only
  when she needs a new channel.
- 07:03–07:08: **Alice at the seventeenth paid Bob at the sixteenth 0.5 XAH in 198 s** — three
  packets fulfilled in 45–48 s each, one more that the sixteenth swept as "peer disconnected"
  eleven seconds after Bob had fulfilled it (its round had listed no users for one round; the
  sweep is gone from the core since, and the next clusters will carry the fix), settled by
  claims on the seventeenth's channel, the two books agreeing afterwards. Bob's balance at the
  sixteenth (0.497503 XAH) is under his payout threshold and stays his; the sixteenth opened a
  channel of its own to the seventeenth (`7B057EAF…`, 2 XAH) when Bob's closing STREAM server
  sent packets the other way.

Both clusters keep their master keys; their accounts hold about 8 XAH each with 2 XAH more in
each one's channel to the other.

### Succession: replacing a running cluster without a key to it

Clusters from the twelfth on carry a [steward](../../docs/money.md#succession-the-heir): the
HotPocket user key this machine deploys with (`user.mainnet.keys.json`, patched in by
`patch-config.js` as `stewardKey`; `EVERLINK_STEWARD=none` leaves it out). The eleventh cluster
runs code from before it existed and has no steward, so it cannot be succeeded — its end is its
last will, or the retired-key question above; it still serves as the test of staying alive. The
twelfth has one.

To replace a cluster that has a steward: `run-mainnet-heir-prepare.cmd` (the old cluster's files
move aside, the heir's tenant is generated), fund the new tenant, `run-mainnet-heir.cmd` (the
heir deploys, told which account it inherits from), let the heir live on its own for at least the
two unattended renewals the ninth run taught, then `run-mainnet-succeed.cmd`. The predecessor
announces the heir to every peer, carries on for the notice period (seven days by default), then
redeems every channel, sends each peer's balance to the heir under the peer's own key, bequeaths
its treasury and stops renewing; the heir credits the balances as they arrive. Nothing in this
touches a key of the predecessor's account, whose master key may be retired long before.
`run-mainnet-status.cmd` shows each cluster's build hash, steward, heir and predecessor; a
cancelled succession leaves the `predecessor.*` files in place for a retry — remove them by hand
to start over with a different cluster.

### Liquidity: the pool's cap

Clusters from the twelfth on take [liquidity providers](../../docs/money.md#liquidity-providers-shares-of-the-pool):
any peer may turn balance into shares of the pool and back. `patch-config.js` caps the pool at
20 XAH of value on mainnet (`lpMaxPoolDrops`; `EVERLINK_LP_CAP=<drops>` sets another figure,
`0` closes the pool) and keeps the 1 XAH minimum deposit. The deployer's own float becomes the
cluster's own shares when the first provider buys in, so it is never sold to anyone.
`run-mainnet-status.cmd` prints the pool's value, its liquidity and the shares outstanding.

### Peering: the neighbour cap

Clusters from the thirteenth on peer with each other ([docs/peering.md](../../docs/peering.md)):
each publishes its threshold key and its nodes' endpoints in its account's `Domain` (an
`AccountSet` a few rounds after the key exists; `run-mainnet-status.cmd` shows it under
`peering`), and opens a channel to a neighbour's account on the first packet for it, of
`outChannelDrops` (2 XAH here). `patch-config.js` caps what a neighbour may hold of the
cluster's money unearned at 0.2 XAH on mainnet (`neighbourBalanceCapDrops`;
`EVERLINK_NEIGHBOUR_CAP=<drops>` sets another figure) — the most a lying neighbour could
cost, once — and `maxClusterPeers` (4) bounds how many such channels there are. Two clusters
that both run this code meet by themselves: a peer of one pays a peer of the other by its
address (`g.everlink.<that cluster's account>.<key>`), and the first packet makes the two
neighbours. The status script lists each neighbour with its books, its channel and its page
(entries waiting to be read, unsigned ones, the head's round, how far its page has been taken).
Nothing is pushed between clusters but a hello (day five, above): a cluster that does not know
us is told our account and reads our Domain.

Testnet (`wss://hooks-testnet-v3.xrpl-labs.com`) is blocked at `no-evr`: the foundation's
`giftBetaEvr` requests are answered by hand. Devnet is not live.
