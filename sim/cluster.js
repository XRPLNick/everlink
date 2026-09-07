'use strict';

// Convenience: a simulated Everlink cluster wired to a mock Xahau ledger.
// Returns everything a test or demo needs to act as peers of the connector.

const { SimCluster, SimClient, edKeys } = require('./hotpocket-sim');
const { MockXahau } = require('./mock-xahau');
const { MockBridge } = require('./mock-bridge');
const { runRound } = require('../contract/src/round');
const { makeConfig } = require('../contract/src/core/connector');

const MASTER = 'rEverlinkMultisigAccount1234567890'; // the cluster's multisig account (mock)

// `mock` and `masterAddress` let two clusters share one ledger (a predecessor and its heir).
// `clock` is the consensus clock and the mock ledger's (channel expiries): a test can move it.
function createSimConnector({ nodeCount = 3, roundTimeMs = 40, config = {}, factsEvery = 1, leases = true, logger = null, mock = null, masterAddress = MASTER, fund = true, clock = null, startLcl = 0 } = {}) {
  const cfg = makeConfig({ masterAddress, ...config });
  mock = mock || new MockXahau();
  if (fund) {
    mock.fund(masterAddress, 50_000_000n); // 50 XAH float: covers the reserve and a little liquidity
    mock.fundEvr(masterAddress, 30);
  }

  const bridge = new MockBridge(mock, { masterAddress, factsEvery, predecessorAddress: cfg.predecessorAddress || null });
  const handler = (ctx) => runRound(ctx, { stateDir: ctx.sim.stateDir, config: cfg, bridge, logger });
  const cluster = new SimCluster({ nodeCount, roundTimeMs, handler, startLcl, ...(clock ? { clock } : {}) });
  if (clock) mock.clock = clock;

  if (leases) {
    const now = Date.now();
    for (const n of cluster.nodes) mock.addLease(n.publicKey, { host: `rHost${n.index}`, expiresAt: now + 3 * 3600000, evrPerMoment: 2 });
  }

  const peerClient = (keys) => new SimClient(cluster, keys || edKeys());
  mock.clusters.set(masterAddress, cluster); // reachable by other clusters on this ledger as sim://<account>

  return { cluster, mock, bridge, config: cfg, master: masterAddress, peerClient };
}

module.exports = { createSimConnector, MASTER };
