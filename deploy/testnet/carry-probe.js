#!/usr/bin/env node
'use strict';
// How a cluster's node takes an input from a user who does not stay: the way the bridge carries
// an envelope to a neighbour (connect, submit, close) against staying for the input's status.
// Read-only in effect: the input is one the connector answers with an error and forgets.
//   node deploy/testnet/carry-probe.js [clusterFile]
const fs = require('fs');
const path = require('path');
const HotPocket = require('hotpocket-js-client');

const clusterFile = process.argv[2] || path.join(__dirname, 'other.cluster.json');
const cluster = JSON.parse(fs.readFileSync(clusterFile, 'utf8'));
const node = cluster.nodes[Number(process.env.EVERLINK_NODE || 0)];
const server = `wss://${node.domain}:${node.userPort}`;
const say = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => ({ status: `${what}: no answer in ${ms} ms` }))]);

async function connect(tag) {
  const keys = await HotPocket.generateKeys();
  const client = await HotPocket.createClient([server], keys, { connectionTimeoutMs: 8000 });
  client.on(HotPocket.events.contractOutput, (r) => { for (const o of r.outputs) say(`${tag}: the contract answered (ledger ${r.ledgerSeqNo}):`, Buffer.isBuffer(o) ? o.toString('utf8').slice(0, 200) : typeof o === 'string' ? o.slice(0, 200) : JSON.stringify(o).slice(0, 200)); });
  const t0 = Date.now();
  if (!await client.connect()) throw new Error(`connect to ${server} failed`);
  say(`${tag}: connected to ${server} in ${Date.now() - t0} ms as ${Buffer.from(keys.publicKey).toString('hex').slice(0, 12)}…`);
  return client;
}
const input = (tag) => JSON.stringify({ t: 'noop', probe: tag, at: new Date().toISOString() });

(async () => {
  say(`probing ${server} (${node.host})`);
  // A: as the bridge carries — submit under a nonce and an absolute max ledger, then close at once.
  let c = await connect('A');
  let lcl = await c.getLcl();
  say('A: lcl', JSON.stringify(lcl));
  const a = await c.submitContractInput(input('A'), 1, lcl.ledgerSeqNo + 10, false);
  say('A: sent', a.hash, '- closing at once');
  await c.close();
  say('A: closed');
  await sleep(12000);
  // B: the same, staying for the status.
  c = await connect('B');
  lcl = await c.getLcl();
  let t0 = Date.now();
  const b = await c.submitContractInput(input('B'), 1, lcl.ledgerSeqNo + 10, false);
  say('B: sent', b.hash, '- waiting for the status');
  say('B: status', JSON.stringify(await withTimeout(b.submissionStatus, 30000, 'status')), `after ${Date.now() - t0} ms`);
  await sleep(3000); // the answer, if any, comes with the round
  await c.close();
  // C: the plain form (nonce from the clock, max ledger as an offset), staying for the status.
  c = await connect('C');
  t0 = Date.now();
  const cc = await c.submitContractInput(input('C'));
  say('C: sent', cc.hash, '- waiting for the status');
  say('C: status', JSON.stringify(await withTimeout(cc.submissionStatus, 30000, 'status')), `after ${Date.now() - t0} ms`);
  await sleep(3000);
  await c.close();
  say('done: the node\'s diag events say which of A, B, C the contract collected ("inputs collected: 1 from …")');
  process.exit(0);
})().catch((e) => { say('FAILED', e && e.message ? e.message : e); process.exit(1); });
