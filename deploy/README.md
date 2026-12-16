# Deploying Everlink

Two cross-platform kits driven by Node.js CLIs (`deploy/local/run.js` and `deploy/testnet/run.js`,
with thin POSIX shell wrappers `run.sh` and `npm run deploy:*` scripts — works identically on
Linux, macOS, and Windows with zero PowerShell or `.cmd` dependencies). Everything a run produces
goes under `deploy/<kit>/out/`, which is git-ignored, as are all key files.

## `deploy/local/` — a 3-node HotPocket cluster on your machine

`npm run deploy:local` (or `node deploy/local/run.js` / `./deploy/local/run.sh`) builds the
contract (`npm run build:local`: ledger disabled, a 10 XAH dev faucet per peer, 1-second rounds),
deploys it to a 3-node `hpdevkit` cluster in Docker and runs `demo-real.js`: Alice's plugin
connects to node 1, Bob's to node 2, and Alice pays Bob 1 XAH with the unmodified
`ilp-protocol-stream`. Observed on a laptop: STREAM handshake (ILDCP + rate probes) 9.0 s, the
1 XAH payment 5.8 s, fee 0.0025 XAH, identical state hashes on all three nodes, clean close.
`node deploy/local/run.js --ledger` deploys the `build:local-ledger` variant instead —
the same contract observing the real Xahau ledger, without signer keys — as a soak test for the
bridge; `diag-local.js` reads each node's round diagnostics.

`hpdevkit` needs Docker. It is run straight through `node node_modules/hpdevkit/index.js`
(installed with `--ignore-scripts`, because its `evernode-js-client` dependency otherwise
tries a native build); `hpdevkit deploy` streams node logs forever unless `HP_DEFAULT_NODE=0`.

The manual equivalent, for a local cluster that signs on a real ledger:

```bash
cd contract
cp everlink.config.example.json everlink.config.json   # set connector.masterAddress, xahau.network
npm run build                                    # ncc bundle -> dist/
hpdevkit deploy dist -m -s <master-account-secret>
#   -m: every node gets its own signer key (kept outside consensus state as ../<master>.key)
#   and the SignerList is written to the master account.
```

## `deploy/testnet/` — an Evernode cluster (Xahau mainnet, testnet or devnet)

This is the kit that ran on mainnet on 3–7 September 2026, now driven by the cross-platform CLI
`node deploy/testnet/run.js` (or `./deploy/testnet/run.sh`, or `npm run deploy:mainnet -- ...` /
`npm run deploy:testnet -- ...`). Stages include `--stage hosts`, `keys`, `deploy` (pass
`--moments 2` or `--prefer-hosts ...`), `demo`, `trace` (pass `--bob-channel`, or
`--bob-cluster <path> --hops <n>`), `status` (pass `--cluster <path>`), `probe`, `pool` (pass
`--read` for read-only), `events`, `withdraw`, `retire`, and succession (`heir-prepare`, `heir`,
`succeed`). Run `node deploy/testnet/run.js --help` for all flags. The full walk-through, the
transcript of the mainnet runs and the lessons from the deployments before them are in
[deploy/testnet/README.md](testnet/README.md); the on-ledger evidence and the packet trace are in
[docs/proof.md](../docs/proof.md).

Underneath it is plain `evdevkit` (defaulting to a **5-of-7** BFT cluster: 7 nodes, 7 signers,
quorum 5, HotPocket `threshold: 66` and `roundtime: 2000`; pass `--size 3` for a 2-of-3 dev
cluster, `--quorum <k>` to override quorum, or `--roundtime <ms>` to tune round latency):

```bash
export EV_NETWORK=mainnet                  # or testnet / devnet
export EV_TENANT_SECRET=<tenant account secret: it becomes the connector's multisig account>
export EV_USER_PRIVATE_KEY=<from evdevkit keygen>
export EV_HP_OVERRIDE_CFG_PATH=$PWD/deploy/testnet/hp.cfg.testnet.override
node deploy/testnet/hosts.js 21            # reachable, reputable, cheap hosts spread across operators + /24 subnets -> hosts.<net>.txt + out/hosts-meta.json
cd contract && npm run build:testnet && cd ..
evdevkit cluster-create 7 $PWD/contract/dist /usr/bin/node deploy/testnet/hosts.mainnet.txt -a index.js \
    --signer-count 7 --signer-quorum 0.7129 -m 4
```

`--signer-count` generates one signer key per node and installs the SignerList on the tenant
account — the multisig layout `everpocket`'s `XrplContext` expects. `--signer-quorum` is a
fraction of the signers, rounded up (`0.7129` of 7 = exact **5-of-7**; `0.6633` of 3 = exact
**2-of-3**). `hosts.js` also writes `out/hosts-meta.json` (domain + IPv4 metadata), which
`patch-config.js` injects as `nomad.hostMetadata` so `SelfRenewingNomad.grow()` and
`assessQuorumTrust` enforce operator-domain and `/24`-subnet diversity automatically. To enable
secondary XRPL settlement, set `EVERLINK_XRPL_ADDRESS` (and optionally `EVERLINK_XRPL_SERVER`)
before running `patch-config.js` / `run.js`.

After the cluster is up: fund the account with XAH (≥ `reserveDrops` + a working float) and
give it an EVR trust line and some EVR (hosts are paid in EVR); peers connect to any node's
user port with `ilp-plugin-hotpocket`, open a payment channel *to* the account and stream
claims. With `nomad` configured, the cluster renews its own leases (the contract's own loop:
most urgent node first, one per round, per-node backoff) and replaces dead nodes from the
account (everpocket `NomadContext`). Retiring the tenant's master key
(`AccountSet asfDisableMaster`, `node deploy/testnet/run.js --network mainnet --stage retire`) once the SignerList is in place and
the cluster is keeping itself alive is what makes the cluster the only signer; it is a
separate launcher a person runs on purpose, because it is irreversible.

## What to watch

* `roundtime` is 2 s by default (overridable via `--roundtime <ms>` on both `deploy/local/run.js`
  and `deploy/testnet/run.js`). Rounds that touch the ledger (every `xahau.factsEvery` rounds, or
  when a settlement is pending) take 0.6–1.3 s longer because each node queries Xahau and the
  cluster votes over NPL; ILP-only rounds take milliseconds.
* `minExpiryWindowMs` must comfortably exceed two rounds; the configs use 8 s.
* Host choice matters more than host price: probe instance ports before leasing, and spread
  nodes across operators *and* networks — two hosts under different domains can share one IP.
* everpocket is labelled work-in-progress by its authors. Its `transactions.json` bookkeeping
  is written from per-node ledger queries without a vote; the connector's own state accepts
  only voted facts, but a divergence in everpocket's files would still desync a node.
