# Everlink

**An Interledger (ILP/STREAM) connector that nobody runs.**

Everlink is a deterministic [HotPocket](https://docs.evernode.org/) smart contract hosted on [Evernode](https://evernode.org/). A cluster of independent hosts shares a 5-of-7 multisig account on Xahau (and optionally XRPL) plus a 5-of-7 FROST threshold key, routes multi-hop and cross-ledger payments (`XRPL XRP ↔ Xahau XAH ↔ Issued IOUs`), and pays for its own Evernode hosting from routing fees — with no operator or admin key.

## Quickstart

```bash
npm install --ignore-scripts   # avoids optional blake3 native download
npm test                       # 87 tests (core, FROST 5-of-7, pipelining, multi-hop, cross-ledger)

npm run demo                   # single-cluster ILP/STREAM payment & self-funding demo
npm run demo:multihop          # 3-cluster channel-bonded multi-hop demo (Alice -> A -> B -> C -> Bob)
npm run demo:crossledger       # 21-node (3x 5-of-7) cross-ledger demo (XRP -> XAH -> USD IOU + receipt)

npm run deploy:local           # local 3-node HotPocket cluster (Docker + hpdevkit)
npm run deploy:mainnet         # cross-platform Evernode deployment CLI (--size 7 --stage hosts|keys|deploy|...)
```

## How It Works

```
        Alice (ilp-plugin-hotpocket / STREAM)                 Bob (ilp-plugin-hotpocket / STREAM)
              │  ILP Prepare + signed claims                         ▲
              ▼                                                      │ forwarded Prepare / Fulfill
   ┌────────────────────────── Everlink Cluster (5-of-7 BFT) ──────────────────────────┐
   │  HotPocket consensus: voted facts ─► deterministic core ─► threshold/multisig     │
   │  peers & balances │ FROST mailbox pages │ BFT-median FX oracle │ lease renewals   │
   └──────────────────┬──────────────────────────────────────────────┬─────────────────┘
                      │ multisigned channels, claims & IOU payments  │ FROST-signed pages
                      ▼                                              ▼
            Xahau & XRPL Ledgers                         Neighbour Everlink Clusters
```

- **5-of-7 BFT Quorum & One FROST Key.** Seven independent Evernode hosts (spread across distinct operators and `/24` subnets) share a 5-of-7 FROST Ed25519 key (RFC 9591) and 5-of-7 ledger `SignerList`. NPL elections enforce per-sender BFT quorum, and `enforceQuorumTrust` halts new LP deposits and neighbour channel opens if operator diversity degrades.
- **Prepaid, Zero-Credit Settlement.** Peers fund inbound via `XAH`/`XRP` payment-channel claims (or `everlink/deposit` memos for issued IOUs) and settle outbound via multisigned `Payment`s or instant FROST-signed outbound channel claims. Nothing is lent.
- **Channel-Bonded Multi-Hop Routing.** Clusters discover each other via Xahau `Domain` records (`everlink:<pub>;<endpoints>[;xrpl=<addr>]`) and exchange FROST-signed mailbox pages (`Alice → A → B → C → D → Bob`). Every transit channel in an announced route is verified open and funded on-ledger before packets flow.
- **Cross-Ledger & Multi-Asset FX.** Bridges native `XRP` (XRPL, omitting `NetworkID`), native `XAH` (Xahau), and issued IOUs (`USD`, `RLUSD`, `EUR`) using a 5-of-7 BFT lower-median DEX rate oracle, pure `BigInt` conversion, destination inventory guards (`F08`/`T04`), and RFC-39 STREAM receipts.
- **Self-Funding, Last Will & Succession.** Buys EVR from earned ILP fees to renew its own Evernode host leases one node per round. If leases ever approach expiry, a `lastWill` wind-down automatically redeems channels and refunds peers; upgrades occur only via a steward-announced `heir` cluster after a 7-day notice period.
- **Passive Liquidity Pool.** Anyone can deposit balance into the cluster's float pool for pro-rata fee revenue and withdraw against free liquidity, with no governance or custody control.

## Repository Layout

```
contract/   HotPocket smart contract (deterministic core, Xahau/XRPL bridge, FROST key, ncc build)
plugin/     ilp-plugin-hotpocket (ILP plugin, auto-claim watcher, RFC-39 STREAM receipt verifier)
sim/        In-process HotPocket simulator, mock Xahau/XRPL ledgers, and runnable demos
test/       Unit, simulator, multi-hop, cross-ledger, STREAM E2E, and bridge tests (87 total)
deploy/     Cross-platform Node/Bash deployment kits for local (hpdevkit) and Evernode (evdevkit)
docs/       Protocol reference, money model, peering design, configuration, and mainnet proofs
```

## Documentation & Proof

| Guide | Covers |
|---|---|
| [Getting Started](docs/getting-started.md) & [Docs Index](docs/README.md) | Connecting a peer, funding a channel, and running your first STREAM payment |
| [Peer Protocol](docs/peer-protocol.md) & [Plugin API](docs/plugin-api.md) | JSON wire messages, ILP error codes, auto-claim watcher, and STREAM receipts |
| [Money & Risk](docs/money.md) | Channels, claims, IOU/FX settlement, LP pool, self-funding, last will, and succession |
| [Peering & Multi-Hop](docs/peering.md) | FROST threshold keys, signed mailbox pages, and channel-bonded routing |
| [Configuration](docs/configuration.md) & [Deploying](deploy/README.md) | `everlink.config.json` options, 5-of-7 host selection, local & Evernode deployment |
| [Mainnet Proof](docs/proof.md) | Verifiable Xahau mainnet transaction hashes and decoded STREAM traces |

## License

MIT — see [LICENSE](LICENSE).
