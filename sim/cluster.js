'use strict';

// Convenience: a simulated Everlink cluster wired to a mock Xahau ledger.
// Returns everything a test or demo needs to act as peers of the connector.

const { SimCluster, SimClient, edKeys } = require('./hotpocket-sim');
const { MockXahau } = require('./mock-xahau');
const { MockBridge } = require('./mock-bridge');
const { runRound } = require('../contract/src/round');
const { makeConfig, assetCatalog } = require('../contract/src/core/connector');

const MASTER = 'rEverlinkMultisigAccount1234567890'; // the cluster's multisig account (mock)

// `mock` and `masterAddress` let two clusters share one ledger (a predecessor and its heir).
// `mockXrpl` and `xrplAddress` attach a secondary XRPL ledger for cross-ledger XRP / IOU routing.
// `clock` is the consensus clock and the mock ledger's (channel expiries): a test can move it.
function createSimConnector({
  nodeCount = 3, roundTimeMs = 40, config = {}, factsEvery = 1, leases = true, logger = null,
  mock = null, masterAddress = MASTER, fund = true, clock = null, startLcl = 0, hostMeta = null,
  mockXrpl = null, xrplAddress = null, fundXrpl = true, rateJitterFn = null,
} = {}) {
  const cfg = makeConfig({ masterAddress, ...(xrplAddress ? { xrplAddress } : {}), ...config });
  mock = mock || new MockXahau();
  if (fund) {
    mock.fund(masterAddress, 50_000_000n); // 50 XAH float: covers the reserve and a little liquidity
    mock.fundEvr(masterAddress, 30);
  }
  if (mockXrpl && cfg.xrplAddress && fundXrpl) {
    mockXrpl.fund(cfg.xrplAddress, 50_000_000n); // 50 XRP float on XRPL vault
  }

  const bridge = new MockBridge(mock, {
    masterAddress,
    factsEvery,
    predecessorAddress: cfg.predecessorAddress || null,
    minQuorum: cfg.minQuorum || null,
    hostMeta,
    mockXrpl,
    xrplAddress: cfg.xrplAddress || null,
    assets: assetCatalog(cfg),
    baseAsset: cfg.assetCode,
    rateJitterFn,
  });
  const handler = (ctx) => runRound(ctx, { stateDir: ctx.sim.stateDir, config: cfg, bridge, logger });
  const cluster = new SimCluster({ nodeCount, roundTimeMs, handler, startLcl, ...(clock ? { clock } : {}) });
  if (clock) {
    mock.clock = clock;
    if (mockXrpl) mockXrpl.clock = clock;
  }

  if (leases) {
    const now = Date.now();
    for (const n of cluster.nodes) {
      mock.addLease(n.publicKey, {
        host: `rHost${n.index}`,
        domain: `node${n.index}.op${n.index}.evernode.example`,
        ip: `10.${n.index + 1}.0.10`,
        expiresAt: now + 3 * 3600000,
        evrPerMoment: 2,
      });
    }
  }

  const peerClient = (keys) => new SimClient(cluster, keys || edKeys());
  mock.clusters.set(masterAddress, cluster); // reachable by other clusters on this ledger as sim://<account>

  return { cluster, mock, mockXrpl, bridge, config: cfg, master: masterAddress, xrplAddress: cfg.xrplAddress || null, peerClient };
}

module.exports = { createSimConnector, MASTER };
