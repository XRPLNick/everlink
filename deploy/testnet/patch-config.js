#!/usr/bin/env node
'use strict';
// Writes contract/dist/everlink.config.json for this tenant and network from the template in
// deploy/testnet/everlink.config.testnet.json (Windows PowerShell 5.1's ConvertTo-Json is not
// reliable enough for this: it threw OutOfMemoryException on the same object).
//   node deploy/testnet/patch-config.js        (EV_NETWORK, EVERLINK_SIZE)
const fs = require('fs');
const path = require('path');

const NETWORK = (process.env.EV_NETWORK || 'testnet').toLowerCase();
const SIZE = Number(process.env.EVERLINK_SIZE || 7);
const root = path.join(__dirname, '..', '..');
const cfgPath = path.join(root, 'contract', 'dist', 'everlink.config.json');
const tenant = JSON.parse(fs.readFileSync(path.join(__dirname, `tenant.${NETWORK}.json`), 'utf8'));
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'everlink.config.testnet.json'), 'utf8'));
const hostsFile = path.join(__dirname, `hosts.${NETWORK}.txt`);
const maxHosts = Math.max(21, SIZE * 3);
const hosts = fs.existsSync(hostsFile) ? fs.readFileSync(hostsFile, 'utf8').split(/\r?\n/).filter((l) => /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(l)).slice(0, maxHosts) : [];
const hostsMetaFile = path.join(__dirname, 'out', 'hosts-meta.json');
const hostMetadata = fs.existsSync(hostsMetaFile) ? JSON.parse(fs.readFileSync(hostsMetaFile, 'utf8')) : null;

cfg.connector.masterAddress = tenant.address;
cfg.connector.evrIssuer = tenant.evrIssuer;
// Succession (docs/money.md): the steward is this machine's HotPocket user key — the one that
// deploys the cluster — unless EVERLINK_STEWARD names another public key or says "none";
// EVERLINK_PREDECESSOR is the account of the cluster this one inherits from (its hand-over
// payments credit peers here); EVERLINK_NOTICE_SEC overrides the minimum notice (7 days).
const keysFile = path.join(__dirname, `user.${NETWORK}.keys.json`);
const stewardEnv = (process.env.EVERLINK_STEWARD || '').trim();
if (stewardEnv.toLowerCase() === 'none') cfg.connector.stewardKey = null;
else if (stewardEnv) cfg.connector.stewardKey = stewardEnv.toLowerCase();
else if (fs.existsSync(keysFile)) cfg.connector.stewardKey = String(require('./read-json')(keysFile).publicKey || '').toLowerCase() || null; // (PowerShell wrote it: UTF-16)
if (cfg.connector.stewardKey && !/^ed[0-9a-f]{64}$/.test(cfg.connector.stewardKey)) throw new Error(`steward key is not a HotPocket public key: ${cfg.connector.stewardKey}`);
const predecessor = (process.env.EVERLINK_PREDECESSOR || '').trim();
cfg.connector.predecessorAddress = predecessor && /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(predecessor) ? predecessor : null;
if (predecessor && !cfg.connector.predecessorAddress) throw new Error(`EVERLINK_PREDECESSOR is not an address: ${predecessor}`);
if (process.env.EVERLINK_NOTICE_SEC) cfg.connector.successionNoticeSec = Number(process.env.EVERLINK_NOTICE_SEC);
// Liquidity (docs/money.md): the most the pool may be worth, in drops — EVERLINK_LP_CAP; 0 closes it.
if (process.env.EVERLINK_LP_CAP !== undefined && process.env.EVERLINK_LP_CAP !== '') {
  if (!/^\d+$/.test(process.env.EVERLINK_LP_CAP)) throw new Error(`EVERLINK_LP_CAP is not a number of drops: ${process.env.EVERLINK_LP_CAP}`);
  cfg.connector.lpMaxPoolDrops = process.env.EVERLINK_LP_CAP;
}
cfg.xahau.rippleServer = tenant.server;
cfg.xahau.network = NETWORK;
cfg.nomad.preferredHosts = hosts;
cfg.nomad.targetNodeCount = SIZE;
if (hostMetadata) cfg.nomad.hostMetadata = hostMetadata;
if (process.env.EVERLINK_QUORUM) {
  const q = Number(process.env.EVERLINK_QUORUM);
  if (!Number.isInteger(q) || q < 2) throw new Error(`EVERLINK_QUORUM must be an integer >= 2: ${process.env.EVERLINK_QUORUM}`);
  cfg.connector.minQuorum = q;
} else {
  cfg.connector.minQuorum = Math.max(2, Math.ceil((2 * SIZE) / 3));
}
if (process.env.EVERLINK_XRPL_ADDRESS) {
  const xrplAddr = process.env.EVERLINK_XRPL_ADDRESS.trim();
  if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(xrplAddr)) throw new Error(`EVERLINK_XRPL_ADDRESS is not an address: ${xrplAddr}`);
  cfg.xrpl = {
    enabled: true,
    network: NETWORK,
    rippleServer: process.env.EVERLINK_XRPL_SERVER || (NETWORK === 'mainnet' ? 'wss://xrplcluster.com' : 'wss://s.altnet.rippletest.net:51233'),
    masterAddress: xrplAddr,
  };
  cfg.connector.xrplAddress = xrplAddr;
}
if (NETWORK === 'mainnet') {
  // Real money: 5 XAH never leaves the account (Xahau reserve is ~2 XAH with the SignerList,
  // trust line and lease tokens); EVR reserve tiny so the treasury never buys EVR on the DEX
  // during the demo (leases on the chosen hosts cost ~0.000001 EVR per moment).
  cfg.connector.ilpAddress = 'g.everlink';
  cfg.connector.reserveDrops = '5000000';
  cfg.connector.evrReserve = '0.01';
  cfg.connector.evrTopUpXahDrops = '1000000';
  cfg.connector.evrTopUpMinEvr = '1';
  // A small pool while this is new: 20 XAH of pool value at most, unless EVERLINK_LP_CAP says otherwise.
  if (process.env.EVERLINK_LP_CAP === undefined || process.env.EVERLINK_LP_CAP === '') cfg.connector.lpMaxPoolDrops = '20000000';
  // Channels of the cluster's own (docs/money.md, "Paying out by claim"): small on a small
  // account — 2 XAH steps, three at once; EVERLINK_OUT_CHANNEL (drops) sets the step, 0 turns them off.
  cfg.connector.outChannelDrops = '2000000';
  cfg.connector.maxOutChannels = 3;
  // Peering (docs/peering.md): what a neighbouring cluster may hold of ours unearned — the most
  // its lie can cost — 0.2 XAH while this is new; EVERLINK_NEIGHBOUR_CAP (drops) overrides.
  cfg.connector.neighbourBalanceCapDrops = '200000';
}
if (process.env.EVERLINK_NEIGHBOUR_CAP !== undefined && process.env.EVERLINK_NEIGHBOUR_CAP !== '') {
  if (!/^\d+$/.test(process.env.EVERLINK_NEIGHBOUR_CAP)) throw new Error(`EVERLINK_NEIGHBOUR_CAP is not a number of drops: ${process.env.EVERLINK_NEIGHBOUR_CAP}`);
  cfg.connector.neighbourBalanceCapDrops = process.env.EVERLINK_NEIGHBOUR_CAP;
}
if (process.env.EVERLINK_OUT_CHANNEL !== undefined && process.env.EVERLINK_OUT_CHANNEL !== '') {
  if (!/^\d+$/.test(process.env.EVERLINK_OUT_CHANNEL)) throw new Error(`EVERLINK_OUT_CHANNEL is not a number of drops: ${process.env.EVERLINK_OUT_CHANNEL}`);
  cfg.connector.outChannelDrops = process.env.EVERLINK_OUT_CHANNEL;
}
if (process.env.EVERLINK_MAX_CLUSTER_PEERS !== undefined && process.env.EVERLINK_MAX_CLUSTER_PEERS !== '') {
  const mcp = Number(process.env.EVERLINK_MAX_CLUSTER_PEERS);
  if (!Number.isInteger(mcp) || mcp < 1) throw new Error(`EVERLINK_MAX_CLUSTER_PEERS must be an integer >= 1: ${process.env.EVERLINK_MAX_CLUSTER_PEERS}`);
  cfg.connector.maxClusterPeers = mcp;
}
fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
console.log(`wrote ${cfgPath}`);
console.log(JSON.stringify(cfg, null, 2));
