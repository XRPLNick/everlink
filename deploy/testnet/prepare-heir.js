#!/usr/bin/env node
'use strict';
// Step one of a succession (docs/money.md, "Succession"): set the running cluster aside as
// the predecessor so that the next deployment becomes its heir. Moves, never deletes:
//   contract/dist/cluster.json          -> deploy/testnet/predecessor.cluster.json
//   deploy/testnet/tenant.<net>.json    -> deploy/testnet/tenant.predecessor.json (the old
//                                          account's key, kept for you; the heir gets a new one)
//   and writes the old account's address to deploy/testnet/predecessor.address.txt, which
//   `node deploy/testnet/run.js --stage heir` hands to patch-config as EVERLINK_PREDECESSOR.
// Refuses to overwrite an earlier predecessor's files: finish or clean up that succession first.
const fs = require('fs');
const path = require('path');
const NETWORK = (process.env.EV_NETWORK || 'mainnet').toLowerCase();
const root = path.join(__dirname, '..', '..');
const clusterFile = path.join(root, 'contract', 'dist', 'cluster.json');
const tenantFile = path.join(__dirname, `tenant.${NETWORK}.json`);
const predCluster = path.join(__dirname, 'predecessor.cluster.json');
const predTenant = path.join(__dirname, 'tenant.predecessor.json');
const predAddress = path.join(__dirname, 'predecessor.address.txt');
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

if (!fs.existsSync(clusterFile)) { say(`no ${clusterFile}: nothing is running to be succeeded`); process.exit(2); }
if (!fs.existsSync(tenantFile)) { say(`no ${tenantFile}`); process.exit(2); }
for (const f of [predCluster, predTenant, predAddress]) if (fs.existsSync(f)) { say(`${f} exists: a succession is already prepared; remove or rename it first`); process.exit(3); }
const address = JSON.parse(fs.readFileSync(tenantFile, 'utf8')).address;
if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(address || '')) { say('the tenant file has no address'); process.exit(2); }
fs.renameSync(clusterFile, predCluster);
fs.renameSync(tenantFile, predTenant);
fs.writeFileSync(predAddress, `${address}\n`);
const nodes = JSON.parse(fs.readFileSync(predCluster, 'utf8')).nodes || [];
say(`predecessor set aside: ${address}, ${nodes.length} nodes (${nodes.map((n) => n.domain).join(', ')})`);
say(`next: run 'npm run deploy:mainnet -- --stage keys' to generate the heir's tenant; fund it; run 'npm run deploy:mainnet -- --stage heir' to deploy the heir with predecessor ${address}; when it has proven itself, run 'npm run deploy:mainnet -- --stage succeed' to name it`);
