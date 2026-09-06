#!/usr/bin/env node
'use strict';
// Names the heir: tells the running (predecessor) cluster, as its steward, which cluster
// inherits it — see docs/money.md, "Succession". The steward is the HotPocket user key this
// machine deployed the predecessor with (user.<network>.keys.json). The heir must already be
// running: its build hash is read from its own `info` read request, never typed by hand.
//
//   node deploy/testnet/succeed.js [predecessorClusterJson] [heirClusterJson] [heirAddress] [noticeSec]
//   node deploy/testnet/succeed.js --cancel [predecessorClusterJson]
//
// Defaults: the predecessor is deploy/testnet/predecessor.cluster.json (the old cluster.json,
// moved there before the heir was deployed), the heir is contract/dist/cluster.json, the heir's
// address is the tenant's in tenant.<network>.json, and the notice is the predecessor's minimum.
const fs = require('fs');
const path = require('path');
const HotPocket = require('hotpocket-js-client');
const NETWORK = (process.env.EV_NETWORK || 'mainnet').toLowerCase();
const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`${what}: timeout after ${ms} ms`); })]);

const args = process.argv.slice(2);
const cancel = args.includes('--cancel');
const pos = args.filter((a) => !a.startsWith('--'));
const predecessorFile = pos[0] || path.join(__dirname, 'predecessor.cluster.json');
const heirFile = pos[1] || path.join(__dirname, '..', '..', 'contract', 'dist', 'cluster.json');
const heirAddress = pos[2] || JSON.parse(fs.readFileSync(path.join(__dirname, `tenant.${NETWORK}.json`), 'utf8')).address;
const noticeSec = pos[3] !== undefined ? Number(pos[3]) : (process.env.EVERLINK_NOTICE_SEC ? Number(process.env.EVERLINK_NOTICE_SEC) : null);

async function client(node, keys) {
  const c = await HotPocket.createClient([`wss://${node.domain}:${node.userPort}`], keys, { contractId: node.contractId || undefined, requiredConnectionCount: 1, connectionTimeoutMs: 8000 });
  if (!(await withTimeout(c.connect(), 20000, 'connect'))) throw new Error(`could not connect to ${node.domain}:${node.userPort}`);
  return c;
}
async function read(c, req) {
  const raw = await withTimeout(c.submitContractReadRequest(JSON.stringify(req)), 15000, 'read');
  return raw && typeof raw === 'object' && !Buffer.isBuffer(raw) ? raw : JSON.parse(Buffer.from(raw).toString('utf8'));
}

(async () => {
  const predecessor = JSON.parse(fs.readFileSync(predecessorFile, 'utf8'));
  const steward = require('./read-json')(path.join(__dirname, `user.${NETWORK}.keys.json`)); // (PowerShell wrote it: UTF-16)
  const keys = await HotPocket.generateKeys(steward.privateKey);
  const pNode = predecessor.nodes.find((n) => n.domain && n.userPort);
  say(`predecessor: ${predecessor.nodes.length} nodes (${predecessorFile}); steward ${steward.publicKey.slice(0, 12)}…`);

  let message;
  if (cancel) {
    message = { t: 'succeed', cancel: true };
  } else {
    const heir = JSON.parse(fs.readFileSync(heirFile, 'utf8'));
    const nodes = heir.nodes.filter((n) => n.domain && n.userPort).map((n) => ({ domain: n.domain, userPort: Number(n.userPort), contractId: n.contractId || undefined }));
    if (!nodes.length) throw new Error(`no nodes with a domain in ${heirFile}`);
    // The heir must be alive and running the code it claims: ask it.
    const hc = await client(nodes[0], await HotPocket.generateKeys());
    let heirInfo;
    try { heirInfo = await read(hc, { t: 'info' }); } finally { await hc.close().catch(() => {}); }
    if (!heirInfo || heirInfo.masterAddress !== heirAddress) throw new Error(`the heir at ${nodes[0].domain} answers for ${heirInfo && heirInfo.masterAddress}, not ${heirAddress}`);
    if (!heirInfo.build) throw new Error('the heir reports no build hash: it runs code from before succession existed');
    say(`heir: ${heirAddress}, ${nodes.length} nodes, build ${heirInfo.build}, predecessor it expects: ${heirInfo.predecessorAddress}`);
    message = { t: 'succeed', addr: heirAddress, nodes, build: heirInfo.build, expectsPredecessor: heirInfo.predecessorAddress };
    if (noticeSec !== null && Number.isFinite(noticeSec)) message.noticeSec = noticeSec;
  }

  const pc = await client(pNode, keys);
  try {
    const before = await read(pc, { t: 'info' });
    say(`predecessor ${before.masterAddress}: build ${before.build || 'unknown'}, steward ${before.stewardKey ? before.stewardKey.slice(0, 12) + '…' : 'NONE (cannot be succeeded)'}, minimum notice ${before.successionNoticeSec} s, current heir ${before.successor ? `${before.successor.address} (${before.successor.phase})` : 'none'}`);
    if (before.predecessorAddress === undefined) throw new Error('the predecessor runs code from before succession existed: it cannot name an heir');
    if (!before.stewardKey) throw new Error('the predecessor has no steward: nobody can name its heir');
    if (before.stewardKey !== steward.publicKey.toLowerCase()) throw new Error(`the predecessor's steward is ${before.stewardKey}, not this machine's user key ${steward.publicKey}`);
    const recorded = fs.existsSync(path.join(__dirname, 'predecessor.address.txt')) ? fs.readFileSync(path.join(__dirname, 'predecessor.address.txt'), 'utf8').trim() : null;
    if (recorded && recorded !== before.masterAddress) throw new Error(`predecessor.address.txt says ${recorded} but the cluster at ${pNode.domain} is ${before.masterAddress}: wrong predecessor file`);
    if (!cancel) {
      // The heir must expect this very predecessor, or it would keep every hand-over payment in
      // its treasury and credit nobody — and nothing can undo that.
      if (message.expectsPredecessor !== before.masterAddress) throw new Error(`the heir expects to inherit from ${message.expectsPredecessor || 'nobody'}, not from ${before.masterAddress}: redeploy it with EVERLINK_PREDECESSOR=${before.masterAddress}`);
      delete message.expectsPredecessor;
    }
    const outputs = [];
    // A real node hands outputs over already parsed (JSON protocol); accept bytes too.
    pc.on(HotPocket.events.contractOutput, (o) => { for (const x of (o && o.outputs) || []) { try { outputs.push(x && typeof x === 'object' && !Buffer.isBuffer(x) && !(x instanceof Uint8Array) ? x : JSON.parse(Buffer.from(x).toString('utf8'))); } catch (e) { /* ignore */ } } });
    say(`sending ${JSON.stringify(message)}`);
    const { submissionStatus } = await withTimeout(pc.submitContractInput(JSON.stringify(message)), 30000, 'submit');
    say(`submission: ${submissionStatus}`);
    for (let i = 0; i < 20 && !outputs.some((m) => m.t === 'ack' || m.t === 'err'); i++) await sleep(1000);
    for (const m of outputs) say(`  ${JSON.stringify(m)}`);
    const after = await read(pc, { t: 'info' });
    say(`predecessor now: heir ${after.successor ? `${after.successor.address} (${after.successor.phase}), hand-over at ${new Date(after.successor.deadline).toISOString()}` : 'none'}`);
    fs.mkdirSync(path.join(__dirname, 'out'), { recursive: true });
    fs.writeFileSync(path.join(__dirname, 'out', 'succeed.json'), JSON.stringify({ at: new Date().toISOString(), message, outputs, successor: after.successor }, null, 2));
    process.exit(outputs.some((m) => m.t === 'ack') ? 0 : 2);
  } finally { await pc.close().catch(() => {}); }
})().catch((e) => { say('FAILED', e && e.stack ? e.stack : e); process.exit(1); });
