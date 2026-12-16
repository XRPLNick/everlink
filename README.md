<div align="center">

<img src="docs/banner.svg" width="100%" alt="Everlink — Autonomous Interledger Connectors on Evernode" />

<br />

[Quickstart](#quickstart) ·
[Architecture](#architecture) ·
[Core Properties](#core-properties) ·
[Packages](#packages) ·
[Documentation](#documentation) ·
[Mainnet Proof](docs/proof.md)

</div>

---

**Everlink** is an Interledger (`ILP/STREAM`) connector that runs as a deterministic [HotPocket](https://docs.evernode.org/) smart contract on [Evernode](https://evernode.org/). Independent host clusters hold funds in 5-of-7 multisig accounts, route across multi-hop and cross-ledger paths (`XRPL`, `Xahau`, and issued IOUs), and pay for their own hosting out of routing fees — with no operator or admin key.

## Architecture

```mermaid
flowchart LR
    Alice["Alice (STREAM · XRP)"] -->|ILP Prepare + Claim| A["Cluster A (5-of-7 BFT)"]
    A -->|XRPL Channel + FROST Page| B["Cluster B (XRPL ↔ Xahau Bridge)"]
    B -->|Xahau Channel + FROST Page| C["Cluster C (5-of-7 BFT)"]
    C -->|ILP Prepare + USD IOU| Bob["Bob (STREAM · USD)"]

    A -.-> XRPL[("XRPL Ledger")]
    B -.-> XRPL
    B -.-> Xahau[("Xahau Ledger")]
    C -.-> Xahau
```

Each cluster runs identical deterministic state across 7 independent hosts. Every external fact — ledger balances, payment channels, neighbour pages, and DEX FX rates — enters consensus only after a BFT supermajority vote.

## Core Properties

| Property | How it works |
|---|---|
| **5-of-7 Threshold Custody** | Seven independent Evernode hosts across distinct operators and `/24` subnets share one FROST Ed25519 key and ledger multisig quorum. |
| **Zero-Credit Settlement** | Peers prepay via `XAH`/`XRP` payment-channel claims or on-ledger IOU deposits and settle out via multisigned payments or instant threshold-signed claims. |
| **Channel-Bonded Multi-Hop** | Clusters discover neighbours from ledger `Domain` records, exchange FROST-signed pages, and verify every onward transit channel on-ledger before routing. |
| **Cross-Ledger & Multi-Asset** | Converts natively across `XRP`, `XAH`, and issued currencies (`USD`, `RLUSD`, `EUR`) using a 5-of-7 BFT-median DEX oracle, exact `BigInt` math, and RFC-39 STREAM receipts. |
| **Self-Funding & Last Will** | Renews its own Evernode leases in EVR from earned fees, refunds every peer automatically if hosting nears expiry, and upgrades only via a 7-day succession notice. |
| **Passive Liquidity Pool** | Anyone can supply float for pro-rata fee revenue and withdraw against free liquidity without governance or custody privileges. |

## Quickstart

### Install & Test

```bash
npm install --ignore-scripts
npm test
```

Runs the full **87-test suite** covering the deterministic core, 5-of-7 FROST DKG & signing, BFT quorum hardening, pipelining, STREAM receipts, multi-hop routing, and dual-ledger `XRPL ↔ Xahau` settlement.

### Run Demos

```bash
npm run demo              # Single-cluster ILP/STREAM payment & self-funding
npm run demo:multihop     # 3-cluster multi-hop payment (Alice -> A -> B -> C -> Bob)
npm run demo:crossledger  # 21-node (3x 5-of-7) cross-ledger payment (XRP -> XAH -> USD IOU)
```

### Deploy

```bash
npm run deploy:local      # Local 3-node HotPocket cluster (Docker + hpdevkit)
npm run deploy:mainnet    # Cross-platform Evernode CLI (default 5-of-7 cluster)
```

## Packages

| Directory | Contents |
|---|---|
| [`contract/`](contract/) | HotPocket smart contract — deterministic core, Xahau/XRPL bridge, FROST key, and `ncc` bundle |
| [`plugin/`](plugin/) | `ilp-plugin-hotpocket` — ILP plugin, auto-claim redemption watcher, and STREAM receipt verifier |
| [`sim/`](sim/) | In-process HotPocket cluster simulator, mock Xahau/XRPL ledgers, and runnable E2E demos |
| [`deploy/`](deploy/) | Cross-platform Node/Bash deployment kits for local (`hpdevkit`) and Evernode (`evdevkit`) |
| [`test/`](test/) | Unit, simulator, multi-hop, cross-ledger, STREAM E2E, and production-bridge tests |
| [`docs/`](docs/) | Developer guides, wire protocol, money model, peering design, and mainnet proofs |

## Documentation

| Guide | Description |
|---|---|
| [Getting Started](docs/getting-started.md) · [Docs Index](docs/README.md) | Connect a peer, fund a channel, and send your first STREAM payment |
| [Peer Protocol](docs/peer-protocol.md) · [Plugin API](docs/plugin-api.md) | Wire messages, ILP rejection codes, auto-claim watcher, and RFC-39 receipts |
| [Money & Risk](docs/money.md) | Channels, claims, FX & IOUs, liquidity pool, self-funding, last will, and succession |
| [Peering & Multi-Hop](docs/peering.md) | FROST threshold keys, signed mailbox pages, and channel-bonded routing |
| [Configuration](docs/configuration.md) · [Deploying](deploy/README.md) | `everlink.config.json` reference, 5-of-7 host selection, and deployment walkthrough |
| [Mainnet Proof](docs/proof.md) | Independently verifiable Xahau mainnet transaction hashes and decoded packet traces |

## License

MIT — see [LICENSE](LICENSE).
