#!/usr/bin/env node
'use strict';
// The nodes' diagnostic events, filtered: every node keeps its own log outside consensus state
// (round timings, submissions and their results, renewals, everpocket's summaries, crashes),
// and answers {"t":"diag","events":N,"filter":"a|b"} with the last N lines containing one of
// the words. Read-only.
//   node deploy/testnet/events.js [filter] [count] [clusterFile]      (default: submissions, 200 lines)
//   EVERLINK_FILTER / EVERLINK_COUNT override the first two arguments.
const fs = require('fs');
const path = require('path');
const HotPocket = require('hotpocket-js-client');
const filter = process.argv[2] || process.env.EVERLINK_FILTER || 'submit done|submit failed|recovered|lost|never confirmed|retrying';
const count = Number(process.argv[3] || process.env.EVERLINK_COUNT || 200);
const clusterFile = process.argv[4] || path.join(__dirname, '..', '..', 'contract', 'dist', 'cluster.json');
const cluster = JSON.parse(fs.readFileSync(clusterFile, 'utf8'));
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${what}: timeout after ${ms} ms`); })]);

(async () => {
  say(`events matching "${filter}" (last ${count}) from ${cluster.nodes.length} nodes of ${clusterFile}`);
  for (const node of cluster.nodes.filter((n) => n.domain && n.userPort)) {
    const keys = await HotPocket.generateKeys();
    const client = await HotPocket.createClient([`wss://${node.domain}:${node.userPort}`], keys, { contractId: node.contractId || undefined, requiredConnectionCount: 1, connectionTimeoutMs: 8000 });
    try {
      if (!(await withTimeout(client.connect(), 15000, 'connect'))) { say(`${node.domain}:${node.userPort} connect FAILED`); continue; }
      const raw = await withTimeout(client.submitContractReadRequest(JSON.stringify({ t: 'diag', events: count, filter })), 30000, 'read');
      const d = raw && typeof raw === 'object' && !Buffer.isBuffer(raw) ? raw : JSON.parse(Buffer.from(raw).toString('utf8'));
      say(`${node.domain}:${node.userPort} (${String(node.pubkey).slice(0, 10)}): ${(d.events || []).length} lines`);
      for (const e of d.events || []) console.log(`    ${e}`);
    } catch (e) { say(`${node.domain}:${node.userPort} FAILED: ${e.message}`); } finally { await client.close().catch(() => {}); }
  }
  process.exit(0);
})().catch((e) => { say('FAILED', e && e.stack ? e.stack : e); process.exit(1); });
