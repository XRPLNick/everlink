<div align="center">

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/brand/logo-light.svg" />
  <img src="docs/brand/logo-light.svg" width="380" alt="Everlink" />
</picture>

<br />
<br />

**Autonomous Interledger connectors on Evernode — owned and operated by nobody.**

<p>
  <a href="#quickstart">Quickstart</a> &nbsp;·&nbsp;
  <a href="#architecture">Architecture</a> &nbsp;·&nbsp;
  <a href="#capabilities">Capabilities</a> &nbsp;·&nbsp;
  <a href="#packages">Packages</a> &nbsp;·&nbsp;
  <a href="#documentation">Documentation</a> &nbsp;·&nbsp;
  <a href="docs/proof.md">Mainnet Proof</a>
</p>

</div>

---

**Everlink** is an Interledger (`ILP/STREAM`) connector running as a deterministic [HotPocket](https://docs.evernode.org/) smart contract on [Evernode](https://evernode.org/). Independent 5-of-7 host clusters hold liquidity in threshold multisig accounts, route payments across multi-hop and cross-ledger paths (`XRPL`, `Xahau`, and issued IOUs), and pay for their own hosting directly from routing fees — with no operator, coordinator, or admin key.

> [!NOTE]
> **Verified on Xahau Mainnet** — Three autonomous 5-of-7 FROST Everlink clusters across **21 strictly distinct Evernode mainnet hosts** discovered each other on-ledger, opened bilateral 7-signer transit channels (`A ↔ B` and `B ↔ C`, **zero** direct `A ↔ C` channels), and settled live multi-hop `ILP/STREAM` payments (`Alice → A → B → C → Bob`) with verified RFC-39 receipts, 7-signer on-ledger payout to Bob (`B9498EB4…`), and zero drift to the single drop. Inspect all transaction hashes, host rosters, and decoded packet traces in [docs/proof.md](docs/proof.md).

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/brand/architecture-light.svg" />
  <img src="docs/brand/architecture-light.svg" width="100%" alt="Everlink multi-hop cross-ledger architecture: Alice on XRP through 5-of-7 FROST Clusters A, B, and C to Bob on USD IOU across XRPL and Xahau" />
</picture>

<br />

Every cluster runs identical deterministic state across seven independent Evernode hosts. External observations — ledger balances, payment channels, neighbour mailbox pages, and DEX exchange rates — enter consensus only after a 5-of-7 BFT supermajority vote.

## Capabilities

| Capability | Design |
|---|---|
| **Zero-Admin Immutability** | One-way `unlFused` consensus lock permanently disables `activate_unl` after BFT lock, and `enforceVerifiedHeir` blocks succession unless the heir proves `lsfDisableMaster`, threshold `SignerList`, and a FROST `Domain` on-ledger. |
| **Windowed STREAM & Fast Rounds** | Non-blocking `afterRound` ledger prefetch cuts scheduled consensus rounds to `<50 ms`, while `sendStreamPipelined` pipelines `N` concurrent packets per round with coalesced claims and monotonic RFC-39 receipts. |
| **Stateless Edge Gateway** | Zero-custody `EverlinkEdgeGateway` exposes **SPSP v4 (`/.well-known/pay`)**, **Open Payments (`/incoming-payments`)**, **ILP-over-HTTP (`/ilp`)**, and **BTP 2.0 WebSockets (`/btp`)** for Rafiki, Dassie, and standard ILP clients. |
| **5-of-7 Threshold Custody** | Seven independent hosts across distinct operators and `/24` subnets share one FROST Ed25519 key and ledger multisig quorum, with automatic FROST re-keying and 1-round neighbour healing on Nomad host churn. |
| **Zero-Credit Settlement** | Peers prepay via `XAH`/`XRP` payment-channel claims or on-ledger IOU deposits and settle out via multisigned payments or instant threshold-signed claims. |
| **Channel-Bonded Multi-Hop** | Clusters discover neighbours from ledger `Domain` records, exchange FROST-signed mailbox pages, and verify every onward transit channel on-ledger before routing. |
| **Cross-Ledger & Multi-Asset** | Converts natively across `XRP`, `XAH`, and issued currencies (`USD`, `RLUSD`, `EUR`) using a 5-of-7 BFT-median DEX oracle, exact `BigInt` math, and RFC-39 STREAM receipts. |
| **Self-Funding & Last Will** | Renews its own Evernode leases in `EVR` from earned routing fees, automatically refunds every peer if hosting nears expiry, and upgrades only via a 7-day succession notice. |
| **Autonomous Dassie Hub v2** | Byte-exact [Dassie Settlement Hub v2](docs/dassie-hub-evernode.md) prototype (`hub/`) on a 7-host (`3f+1`) Evernode cluster: wire-speed P2P holds, Protocol v2 `Release`/`Dispute`, §8 `reconfigure`, and Last Will → §9 Payout Set. |
| **Passive Liquidity Pool** | Anyone can supply float for pro-rata fee revenue and withdraw against free liquidity without governance or custody privileges. |

## Quickstart

### Install & Test

```bash
npm install --ignore-scripts
npm test
```

Runs the full **106-test suite** covering the deterministic core, Zero-Admin UNL Fuse, Verified-Heir guard, 5-of-7 FROST DKG/re-keying, async ledger prefetch, windowed STREAM pipelining, stateless SPSP/Open Payments/HTTP/BTP gateway, Autonomous Dassie Settlement Hub v2, multi-hop routing, and dual-ledger `XRPL ↔ Xahau` settlement.

### Interactive Simulations

```bash
npm run demo              # Single-cluster ILP/STREAM payment & self-funding cycle
npm run demo:multihop     # 3-cluster multi-hop payment (Alice -> A -> B -> C -> Bob)
npm run demo:crossledger  # 21-node (3x 5-of-7) cross-ledger payment (XRP -> XAH -> USD IOU)
npm run demo:gateway      # Stateless SPSP / Open Payments / ILP-over-HTTP / BTP 2.0 gateway demo
npm run demo:dassie-hub   # 7-host (5-of-7 BFT) Autonomous Dassie Settlement Hub v2 on Evernode
npm run plan:dual-ledger  # Dry-run synchronized 5-of-7 Xahau + XRPL (XRP + RLUSD) vault plan
```

### Deploy

```bash
npm run deploy:local      # Local 3-node HotPocket cluster (Docker + hpdevkit)
npm run deploy:mainnet    # Cross-platform Evernode CLI (default 5-of-7 cluster)
```

## Packages

| Directory | Contents |
|---|---|
| [`contract/`](contract/) | HotPocket smart contract — deterministic core, Xahau/XRPL bridge, FROST threshold key, and `ncc` bundle |
| [`hub/`](hub/) | Autonomous Dassie Settlement Hub v2 — byte-exact `digest`/`promise`, sans-IO state machine, P2P hold sessions, and 7-host Evernode bridge |
| [`plugin/`](plugin/) | `ilp-plugin-hotpocket` — ILP plugin, auto-claim redemption watcher, and RFC-39 STREAM receipt verifier |
| [`sim/`](sim/) | In-process HotPocket cluster simulator, mock Xahau/XRPL ledgers, and runnable end-to-end demos |
| [`deploy/`](deploy/) | Cross-platform Node/Bash deployment kits for local (`hpdevkit`) and Evernode (`evdevkit`) |
| [`test/`](test/) | Unit, simulator, multi-hop, cross-ledger, STREAM E2E, and production-bridge test suites |
| [`docs/`](docs/) | Developer guides, wire protocol, money model, peering design, brand assets, and mainnet proofs |

## Documentation

| Guide | Topics |
|---|---|
| [Getting Started](docs/getting-started.md) · [Docs Index](docs/README.md) | Connect a peer, fund a channel, and send your first STREAM payment |
| [Peer Protocol](docs/peer-protocol.md) · [Plugin API](docs/plugin-api.md) | Wire messages, ILP rejection codes, auto-claim watcher, and RFC-39 receipts |
| [Money & Risk](docs/money.md) | Channels, claims, FX & IOUs, liquidity pool, self-funding, last will, and succession |
| [Peering & Multi-Hop](docs/peering.md) | FROST threshold keys, signed mailbox pages, and channel-bonded routing |
| [Configuration](docs/configuration.md) · [Deploying](deploy/README.md) | `everlink.config.json` reference, 5-of-7 host selection, and deployment walkthrough |
| [Dassie Settlement Hub](docs/dassie-hub-evernode.md) | Running Autonomous Dassie Settlement Hubs v2 on 7-host (`3f+1`) Evernode clusters |
| [Mainnet Proof](docs/proof.md) | Independently verifiable Xahau mainnet transaction hashes and decoded packet traces |

## License

MIT — see [LICENSE](LICENSE).
