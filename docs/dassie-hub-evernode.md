# Autonomous Dassie Settlement Hubs on Evernode

> **Design note for [`justmoon/dassie`](https://github.com/justmoon/dassie):** Combining Dassie's zero-trust peer-to-peer ILP routing with Everlink's self-funding, nobody-operated $3f + 1$ Evernode cluster runtime to run **Dassie Settlement Hubs v2** without human server operators or sponsor custody.

---

## 1. Why Put the *Settlement Hub* (Not the ILP Node) on Evernode

In Dassie, individual Interledger nodes are **zero-trust** — peers exchange `ILP/STREAM` packets directly at wire speed backed by off-hub cryptographic holds, so decentralizing the ILP forwarding node itself adds consensus latency without improving trust.

A **Dassie Settlement Hub**, by contrast, *is* a shared custody and settlement boundary:
- It runs a deterministic $n = 3f + 1$ BFT replicated state machine (`crates/dassie-hub`) holding pooled member balances and holds (`spec/designs/settlement-hubs.md`).
- It controls an **XRPL Escrow account** (`lsfDisableMaster`, `lsfRequireDest`, no `RegularKey`, $q = 2f + 1$ `SignerList`) for `XRP` or issued tokens (`RLUSD`, `DSUSD`, etc.).
- Today, running a Settlement Hub requires recruiting $n$ human validator operators, coordinating server hosting bills, rotating keys manually when a server dies, and trusting operators to stay online long enough to execute an orderly shutdown.

Running the Settlement Hub on **Evernode** using Everlink's autonomous cluster architecture solves the operational and legal custody problem cleanly:
- **Zero-operator hosting:** $n = 7$ ($f = 2, q = 5$) independent Evernode hosts across distinct operators and `/24` subnets run the Hub deterministically.
- **Self-funding via Xahau `EVR`:** The Hub pays its own Evernode host leases autonomously from hub reserve/fee revenue (`extend` intents on Xahau).
- **Autonomous Nomad churn handling:** Evernode host replacement maps directly onto Dassie's existing **§8 `reconfigure`** (notice period with fee-free withdrawals $\rightarrow$ multisigned `SignerListSet` on XRPL).
- **Graceful Exit via Last Will:** If `EVR` hosting runway ever drops below `lastWillSec`, Everlink's **Last Will** automatically triggers Dassie's existing **§9 Orderly Shutdown Payout Set**, unwinding every hold and returning 100% of member funds on XRPL before hosts expire.

---

## 2. Architecture Split

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│  DATA PLANE — Zero-Trust Dassie Nodes (Wire Speed, 0 Hub Consensus Rounds)   │
│                                                                              │
│   Dassie Node A ── IlpPrepare + Signed<Commitment> (128 B) ──► Dassie Node B │
│   Dassie Node A ◄── IlpFulfill / Signed<Claim> (88 B) ─────── Dassie Node B │
│   Dassie Node A ◄── IlpReject  + Signed<Release> (88 B) ───── Dassie Node B │
└───────────────────────────────────────┬──────────────────────────────────────┘
                                        │ Periodic `redeem` (or `claim`/`dispute`)
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  SETTLEMENT PLANE — Autonomous Evernode Hub Cluster (n = 3f + 1 = 7, q = 5)  │
│                                                                              │
│   7 Diverse Evernode Hosts (HotPocket BFT / Simplex + NPL Quorum Votes)      │
│   • Deterministic sans-IO Hub v2 State Machine (`hub/src/ledger.js`)         │
│   • Deadlines-first execution (`claim`, `redeem`, `dispute` before ops)      │
│   • Unconditional Supply Invariant assertion after every block               │
│   • Dual-Ledger Bridge: XRPL Escrow observer/signer + Xahau EVR lease keeper │
└──────────────────┬────────────────────────────────────────┬──────────────────┘
                   │ 5-of-7 Multisigned XRPL Txs            │ Xahau EVR Leases
                   ▼                                        ▼
┌─────────────────────────────────────┐   ┌────────────────────────────────────┐
│  XRPL Mainnet (Custody Escrow)      │   │  Xahau Mainnet (Evernode Hosting)  │
│  • lsfDisableMaster + lsfRequireDest│   │  • 7 Self-Renewing Host Leases     │
│  • No RegularKey, 5-of-7 SignerList │   │  • Autonomous `EVR` lease extends  │
│  • Tag-0 `.../hub/open/v1` deposits │   │  • Last Will → §9 Shutdown Payout  │
│  • `withdraw`, `close`, §9 payouts  │   │  • Nomad churn → §8 `reconfigure`  │
└─────────────────────────────────────┘   └────────────────────────────────────┘
```

---

## 3. Byte-Exact Upstream Compatibility (`justmoon/dassie`)

This repository's `hub/` package implements the **Dassie Settlement Hub v2** wire encodings and state-machine invariants modeled directly on `justmoon/dassie`:

| Upstream Dassie Spec / Rust Module | Everlink Prototype (`hub/src/`) | Exact Wire / Invariant Match |
|---|---|---|
| `crates/dassie-hub/src/digest.rs` | [`hub/src/digest.js`](../hub/src/digest.js) | All 16 `Domain` tags (`dassie-hub/rules`, `dassie-hub/commitment`, `dassie-hub/claim`, `dassie-hub/release`, `dassie-hub/operation`, etc.) using `SHA-256([tag.len] \|\| tag \|\| parts)` + raw 32-byte Ed25519 keys |
| `crates/dassie-hub/src/promise.rs` | [`hub/src/promise.js`](../hub/src/promise.js) | `Commitment` (`64 B`, big-endian `u64` fields + 32B condition), `Signed<Commitment>` (`128 B`), `Claim` (`24 B`), `Signed<Claim>` (`88 B`), `Release` (`24 B`), `Signed<Release>` (`88 B`), `Fulfilled` (`160 B`) |
| `spec/designs/settlement-hubs.md` §4–5 | [`hub/src/ledger.js`](../hub/src/ledger.js) | `n = 3f + 1`, `q = 2f + 1`, `Terms::check`, XRPL Escrow audit (`lsfDisableMaster`, `lsfRequireDest`, no `RegularKey`, exact `SignerList`, par un-frozen token trustline for `RLUSD`/`DSUSD`), tag-0 `https://dassie.land/hub/open/v1` deposit memo, `setDisbursal` first-op gate |
| `spec/designs/settlement-hubs.md` §6–7 & `spec/decisions/signed-rejects.md` | [`hub/src/peer-session.js`](../hub/src/peer-session.js) & [`hub/src/ledger.js`](../hub/src/ledger.js) | Wire-speed P2P `HubPayerSession` / `HubPayeeSession`, deadlines-first block ordering (`claim`/`redeem`/`dispute` before ordinary ops), Protocol v2 `waiting` hold window + `dispute` with payee `Signed<Release>`, superseding `redeem` without double-pay |
| `spec/designs/settlement-hubs.md` §8–9 | [`hub/src/ledger.js`](../hub/src/ledger.js) & [`hub/src/round.js`](../hub/src/round.js) | Validator quorum `reconfigure` (notice period with fee-free `withdraw`/`close` $\rightarrow$ `SignerListSet`), orderly `shutdown` + deterministic §9 Payout Set, unconditional `assertSupplyInvariant` |
| Everlink Dual-Ledger Hosting | [`hub/src/round.js`](../hub/src/round.js) | 7-node HotPocket NPL 5-of-7 BFT votes over XRPL Escrow + Xahau `EVR` lease deadlines, autonomous `extend` renewals, and **Last Will $\rightarrow$ §9 Shutdown** |

---

## 4. Two Production Paths to Run `crates/dassie-hub` on Evernode

Because upstream `crates/dassie-hub` is already pure **`#![no_std]` sans-IO Rust** (zero clocks, zero RNG, zero sockets), there are two clean production deployment paths on Evernode Sashimono:

### Path A: Upstream `crates/dassie-hub` (`wasm32` / Native Binary) Inside HotPocket *(Fastest to Mainnet)*
1. Compile `crates/dassie-hub` unchanged to `wasm32-unknown-unknown` (or a static Linux binary) exposing `apply_block(state_bytes, block_bytes) -> (new_state_bytes, xrpl_intents)`.
2. Run it inside Everlink's HotPocket round harness (already proven across 21 distinct Evernode mainnet hosts in [docs/proof.md](proof.md)), replacing only the JS state machine in `hub/src/round.js` with the WASM call to `crates/dassie-hub`.
3. Reuse Everlink's existing dual-ledger adapter (`XRPL` multisig escrow + `Xahau` `EVR` lease keeper + `unlFused` one-way zero-admin lock + `deploy/testnet/dual-ledger.js`).
- **Pros:** Zero changes to `crates/dassie-hub`, immediate deterministic state hashing across all 7 Evernode hosts via HotPocket, built-in NPL messaging, and zero NAT/mesh setup overhead.
- **Trade-offs:** Block time follows HotPocket's configured round time (e.g., `1–2 s` with Everlink's non-blocking `afterRound` prefetch) — completely fine for Settlement Hub ops (`holdOpen`, `redeem`, `withdraw`) since 100% of packet forwarding happens off-hub P2P!

### Path B: Native Simplex `dassie-node` Hub Validators on Evernode Sashimono
1. Package `dassie-node` (running Dassie's native Simplex consensus) as an Evernode Sashimono tenant bundle deployed to 7 independent Evernode hosts using Everlink's diversity filter (distinct operators + `/24` subnets).
2. Run a tiny deterministic Xahau `EVR` lease-renewal sidecar sharing the hub's Xahau hosting treasury multisig account.
3. Wire two lifecycle hooks:
   - **Host replacement (Nomad churn):** When a host goes inactive or hits max lease duration, the remaining validators provision a fresh Evernode instance and execute Dassie's native **§8 `reconfigure`** (notice window $\rightarrow$ `SignerListSet` on XRPL).
   - **Hosting exhaustion:** When `EVR` runway drops inside `lastWillSec`, the sidecar proposes Dassie's native **§9 `shutdown`**, producing the deterministic Payout Set and returning all funds on XRPL.
- **Pros:** Native Simplex finality (`< 500 ms`), zero HotPocket runtime dependency, 100% native `dassie-node` wire protocol.
- **Trade-offs:** Requires configuring Sashimono public TCP/UDP port mapping for Simplex validator peering and coordinating XRPL fee-to-Xahau `EVR` replenishment (either via a dedicated `EVR` reserve funded at launch, an Xahau DEX `XAH -> EVR` keeper, or a cross-ledger bridge swap).

---

## 5. Run the Prototype Locally

```bash
# Run the interactive 7-host (5-of-7 BFT) Dassie Settlement Hub v2 simulation:
#   XRPL Escrow audit -> Tag-0 onboarding -> 100 P2P ILP packets (0 hub rounds!)
#   -> single Redeem -> Protocol v2 Claim + Dispute -> EVR lease renewal -> Last Will §9 Shutdown
npm run demo:dassie-hub

# Run the dedicated Dassie Settlement Hub unit + 7-node cluster E2E test suite:
npm run test:dassie-hub
```
